import { HashTree, MemoryStore, fromHex, nhashDecode, toHex } from '@hashtree/core'
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { buildGame } from '../scripts/game-pack.ts'
import { parseGame } from '../src/game-spec.ts'
import { parseWorld } from '../src/world.ts'
import { mockPhysics } from './mock-physics.ts'

const physics = Buffer.from(mockPhysics())

test('game objectives allow bounded targets and cannot request host permissions', () => {
  const spec = { version: 1, objective: 'Walk north', goal: 3 }
  const read = (extra: object) => parseGame(JSON.stringify({ ...spec, ...extra }))
  assert.deepEqual(read({ targets: [] }), { ...spec, targets: [] })
  assert.deepEqual(read({ targets: [[-40, 40]] }).targets, [[-40, 40]])
  for (const targets of [null, {}, [[41, 0]], [['0', 0]], [[0, 0, 1]], Array(25).fill([0, 0])])
    assert.throws(() => read({ targets }))
  assert.throws(() => read({ endpoint: 'https://invalid.example' }))
})

function cli(...args: string[]) {
  return spawnSync(process.execPath, ['--experimental-strip-types', 'scripts/worlds.ts', ...args], {
    encoding: 'utf8',
    timeout: 60000,
  })
}

function project(t: TestContext) {
  mkdirSync('.work/cli', { recursive: true })
  const tmp = mkdtempSync('.work/cli/pack-')
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const dir = join(tmp, 'my game')
  const result = cli('new', dir)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(readdirSync(dir).sort(), ['game.json', 'haps.toml', 'rules.rs', 'world.json'])
  return dir
}

test('source builds canonical public blocks, and precompiled inputs reproduce the same root', async (t) => {
  const dir = project(t)
  // Prefer edited source over a stale binary. Project files outside the allowlist stay private.
  writeFileSync(join(dir, 'rules.wasm'), 'stale')
  writeFileSync(join(dir, 'extra.txt'), 'private')
  const fallback = join(dir, '..', 'default-physics.wasm')
  writeFileSync(fallback, physics)
  const { nhash, outputs } = await buildGame(dir, fallback)
  assert.equal((await buildGame(dir, fallback)).nhash, nhash)
  const root = nhashDecode(nhash)
  assert.equal(root.key, undefined)
  assert.ok(outputs.has('blocks/' + toHex(root.hash)))
  const store = new MemoryStore()
  for (const [file, bytes] of outputs) {
    const hash = createHash('sha256').update(bytes).digest('hex')
    assert.equal(file, 'blocks/' + hash)
    await store.put(fromHex(hash), bytes)
  }
  const tree = new HashTree({ store })
  const files = await tree.listDirectory(root)
  assert.deepEqual(files.map((entry) => entry.name).sort(), [
    'game.json',
    'physics.wasm',
    'rules.wasm',
    'world.json',
  ])
  for (const file of files) {
    assert.equal(file.cid.key, undefined)
    const bytes = await tree.readFile(file.cid)
    assert.ok(bytes)
    if (file.name.endsWith('.json')) {
      const parse = file.name === 'world.json' ? parseWorld : parseGame
      const input = readFileSync(join(dir, file.name), 'utf8')
      assert.equal(Buffer.from(bytes).toString(), JSON.stringify(parse(input)))
    } else {
      if (file.name === 'physics.wasm') assert.ok(physics.equals(bytes))
      writeFileSync(join(dir, file.name), bytes)
    }
  }
  rmSync(join(dir, 'rules.rs'))
  assert.equal((await buildGame(dir, 'unused-default.wasm')).nhash, nhash)
  const check = cli('check', dir)
  assert.equal(check.status, 0, check.stderr)
  assert.ok(check.stdout.includes(nhash))
  const folder = join(dir, 'folder')
  const exported = cli('export', dir, folder)
  assert.equal(exported.status, 0, exported.stderr)
  assert.ok(exported.stdout.includes('#game=' + nhash))
  assert.deepEqual(readdirSync(folder).sort(), files.map((item) => item.name).sort())
  for (const file of files) {
    assert.ok(readFileSync(join(folder, file.name)).equals((await tree.readFile(file.cid))!))
  }
  assert.notEqual(cli('export', dir, folder).status, 0)
  assert.equal((await buildGame(folder, 'unused-default.wasm')).nhash, nhash)
  const output = join(dir, 'release')
  const build = cli('build', dir, output)
  assert.equal(build.status, 0, build.stderr)
  assert.ok(build.stdout.includes('#game=' + nhash))
  assert.deepEqual(JSON.parse(readFileSync(join(output, 'game.json'), 'utf8')), {
    nhash,
    blocks: './blocks/',
  })
  for (const [file, bytes] of outputs) assert.ok(readFileSync(join(output, file)).equals(bytes))
  assert.notEqual(cli('build', dir, output).status, 0)
  const dense = JSON.stringify({
    version: 1,
    objective: 'a'.repeat(60),
    goal: 1,
    targets: Array(24).fill([0.000001, 0.000001]),
  })
  assert.ok(dense.length > 512)
  writeFileSync(join(dir, 'game.json'), dense.replaceAll('0.000001', '1e-6'))
  await assert.rejects(buildGame(dir), /game.json.*after encoding/)
})

test('the CLI preserves existing projects and refuses malformed game inputs', async (t) => {
  const dir = project(t)
  const rules = join(dir, 'rules.rs')
  writeFileSync(rules, 'edited')
  assert.notEqual(cli('new', dir).status, 0)
  assert.equal(readFileSync(rules, 'utf8'), 'edited')
  await assert.rejects(buildGame(dir, join(dir, 'missing.wasm')), /pnpm physics/)
  rmSync(rules)
  writeFileSync(join(dir, 'physics.wasm'), physics)
  writeFileSync(join(dir, 'rules.wasm'), 'bad')
  await assert.rejects(buildGame(dir), /rules/i)
  writeFileSync(join(dir, 'physics.wasm'), 'bad')
  await assert.rejects(buildGame(dir), /physics/i)
  writeFileSync(join(dir, 'game.json'), '{}')
  await assert.rejects(buildGame(dir), /game.json/)
  writeFileSync(join(dir, 'world.json'), '{')
  await assert.rejects(buildGame(dir), /world/i)
})

test('Pond check and export use canonical game data without a physics build or project source', (t) => {
  const dir = project(t)
  const raw = readFileSync('examples/pond-hop/game.json', 'utf8')
  writeFileSync(join(dir, 'game.json'), raw)
  writeFileSync(join(dir, 'rules.rs'), 'invalid source, never compiled')
  const output = join(dir, 'runtime')
  assert.equal(cli('check', dir).status, 0)
  assert.equal(cli('export', dir, output).status, 0)
  assert.deepEqual(readdirSync(output), ['game.json'])
  const bytes = readFileSync(join(output, 'game.json'), 'utf8')
  assert.equal(bytes, JSON.stringify(JSON.parse(raw)))
  assert.notEqual(cli('export', dir, output).status, 0)
  writeFileSync(join(dir, 'game.json'), JSON.stringify({ ...JSON.parse(raw), script: 'blocked' }))
  assert.notEqual(cli('check', dir).status, 0)
})
