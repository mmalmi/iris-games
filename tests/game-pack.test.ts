import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { dataProject, sandboxProject } from '../scripts/game-pack.ts'

const i32 = 0x7f
const f32 = 0x7d
const sized = (xs: number[]) => [
  ...(xs.length < 128 ? [xs.length] : [128 | (xs.length & 127), xs.length >> 7]),
  ...xs,
]
const name = (s: string) => sized([...new TextEncoder().encode(s)])

function minimalSandboxWasm(maxPages = [2]) {
  const fns: [string, number[], number][] = [
    ['init', [i32, i32], i32],
    ['step', [f32], i32],
  ]
  const sections: Record<number, number[]> = {
    1: [fns.length, ...fns.flatMap(([, args, res]) => [0x60, ...sized(args), 1, res])],
    3: [fns.length, ...fns.map((_, i) => i)],
    5: [1, 1, 1, ...maxPages],
    7: [
      fns.length + 1,
      ...fns.flatMap(([n], i) => [...name(n), 0, i]),
      ...name('memory'),
      2,
      0,
    ],
    10: [fns.length, ...fns.flatMap(() => sized([0, 0, 0x0b]))],
  }
  return new Uint8Array([
    0,
    97,
    115,
    109,
    1,
    0,
    0,
    0,
    ...Object.entries(sections).flatMap(([id, bytes]) => [+id, ...sized(bytes)]),
  ])
}

function cli(...args: string[]) {
  return spawnSync(process.execPath, ['--experimental-strip-types', 'scripts/games.ts', ...args], {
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
  assert.deepEqual(readdirSync(dir).sort(), ['game.json', 'haps.toml'])
  return dir
}

test('CLI scaffolds Pond projects, preserves existing folders, and exports canonical runtime files', (t) => {
  const dir = project(t)
  const raw = readFileSync('examples/pond-hop/game.json', 'utf8')
  assert.equal(readFileSync(join(dir, 'game.json'), 'utf8'), raw)
  writeFileSync(join(dir, 'game.json'), JSON.stringify({ ...JSON.parse(raw), title: 'Custom Pond' }))
  assert.notEqual(cli('new', dir).status, 0)
  assert.equal(JSON.parse(readFileSync(join(dir, 'game.json'), 'utf8')).title, 'Custom Pond')

  const output = join(dir, 'runtime')
  const checked = cli('check', dir)
  assert.equal(checked.status, 0, checked.stderr)
  assert.ok(checked.stdout.includes('Custom Pond · pond-v1'))
  const exported = cli('export', dir, output)
  assert.equal(exported.status, 0, exported.stderr)
  assert.deepEqual(readdirSync(output), ['game.json'])
  assert.ok(dataProject(dir)!.files['game.json'].equals(readFileSync(join(output, 'game.json'))))
  assert.notEqual(cli('export', dir, output).status, 0)

  writeFileSync(join(dir, 'game.json'), JSON.stringify({ ...JSON.parse(raw), script: 'blocked' }))
  assert.notEqual(cli('check', dir).status, 0)
})

test('CLI checks and exports wasm-v1 sandbox projects and rejects invalid modules or manifests', (t) => {
  mkdirSync('.work/cli', { recursive: true })
  const tmp = mkdtempSync('.work/cli/sandbox-')
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const dir = join(tmp, 'arena')
  mkdirSync(join(dir, 'assets'), { recursive: true })
  const manifest = {
    engine: 'wasm-v1',
    title: 'Arena',
    objective: 'Score points.',
    assets: ['assets/level.pak'],
  }
  const wasm = minimalSandboxWasm()
  const asset = new Uint8Array([1, 2, 3, 4])
  writeFileSync(join(dir, 'game.json'), JSON.stringify(manifest))
  writeFileSync(join(dir, 'game.wasm'), wasm)
  writeFileSync(join(dir, 'assets/level.pak'), asset)
  writeFileSync(join(dir, 'notes.txt'), 'private')

  const built = sandboxProject(dir)
  assert.ok(built)
  assert.deepEqual(Object.keys(built.files).sort(), ['assets/level.pak', 'game.json', 'game.wasm'])
  assert.equal(cli('check', dir).status, 0)
  const out = join(tmp, 'exported')
  const exported = cli('export', dir, out)
  assert.equal(exported.status, 0, exported.stderr)
  assert.ok(exported.stdout.includes('Arena · wasm-v1'))
  assert.deepEqual(readdirSync(out).sort(), ['assets', 'game.json', 'game.wasm'])
  assert.deepEqual(readFileSync(join(out, 'assets/level.pak')), Buffer.from(asset))

  assert.equal(Object.hasOwn(JSON.parse(readFileSync(join(out, 'game.json'), 'utf8')), 'memoryMiB'), false)
  writeFileSync(join(dir, 'game.wasm'), minimalSandboxWasm([128, 32])) // 4096 pages
  assert.throws(() => sandboxProject(dir), /memory or table limit/)
  writeFileSync(join(dir, 'game.json'), JSON.stringify({ ...manifest, memoryMiB: 256 }))
  const large = sandboxProject(dir)!
  assert.equal(JSON.parse(new TextDecoder().decode(large.files['game.json'])).memoryMiB, 256)

  writeFileSync(join(dir, 'game.wasm'), 'not wasm')
  assert.throws(() => sandboxProject(dir), /game\.wasm/)
  assert.notEqual(cli('check', dir).status, 0)
})
