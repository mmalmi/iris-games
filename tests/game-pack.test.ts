import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { sandboxProject } from '../scripts/game-pack.ts'
import { buildTestWasm } from './wasm-fixture.ts'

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
  assert.deepEqual(readdirSync(dir).sort(), ['game.rs', 'haps.toml', 'stage'])
  return dir
}

test('CLI scaffolds Star Catch wasm-v1 projects and preserves existing folders', (t) => {
  const dir = project(t)
  assert.equal(readFileSync(join(dir, 'game.rs'), 'utf8'), readFileSync('examples/star-catch/game.rs', 'utf8'))
  assert.equal(
    readFileSync(join(dir, 'stage', 'game.json'), 'utf8'),
    readFileSync('examples/star-catch/game.json', 'utf8'),
  )
  assert.notEqual(cli('new', dir).status, 0)
  // Rejects non-wasm-v1 manifests (including legacy pond-v1)
  writeFileSync(join(dir, 'stage', 'game.json'), JSON.stringify({ version: 1, engine: 'pond-v1', title: 'Old' }))
  assert.equal(sandboxProject(join(dir, 'stage')), undefined)
  assert.notEqual(cli('check', join(dir, 'stage')).status, 0)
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
  const wasm = buildTestWasm()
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
  assert.notEqual(cli('export', dir, out).status, 0)

  assert.equal(Object.hasOwn(JSON.parse(readFileSync(join(out, 'game.json'), 'utf8')), 'memoryMiB'), false)
  writeFileSync(join(dir, 'game.wasm'), buildTestWasm({ maxPages: 4096 }))
  assert.throws(() => sandboxProject(dir), /memory or table limit/)
  writeFileSync(join(dir, 'game.json'), JSON.stringify({ ...manifest, memoryMiB: 256 }))
  const large = sandboxProject(dir)!
  assert.equal(JSON.parse(new TextDecoder().decode(large.files['game.json'])).memoryMiB, 256)

  // Lazy .pak assets can exceed memoryMiB because they support byte-range streaming via host I/O.
  const lazyPak = new Uint8Array(2 * 1024 * 1024)
  lazyPak[0] = 7
  writeFileSync(join(dir, 'assets/hd_tier.pak'), lazyPak)
  writeFileSync(join(dir, 'game.wasm'), buildTestWasm({ maxPages: 16 }))
  writeFileSync(
    join(dir, 'game.json'),
    JSON.stringify({ ...manifest, memoryMiB: 1, lazyAssets: ['assets/hd_tier.pak'] }),
  )
  const tiered = sandboxProject(dir)!
  assert.equal(tiered.files['assets/hd_tier.pak'].byteLength, lazyPak.byteLength)

  writeFileSync(join(dir, 'game.wasm'), 'not wasm')
  assert.throws(() => sandboxProject(dir), /game\.wasm/)
  assert.notEqual(cli('check', dir).status, 0)
})

test('CLI prints package format and full reference markdown and rejects extra args', () => {
  const format = cli('format')
  assert.equal(format.status, 0, format.stderr)
  assert.ok(format.stdout.includes('# Iris Games package format'))
  assert.ok(format.stdout.includes('## Files and limits'))
  assert.ok(format.stdout.includes('## Store listing and images'))
  assert.ok(format.stdout.includes('haps.listing.v1'))
  assert.equal(format.stdout.includes('## Required exports'), false)

  const reference = cli('reference')
  assert.equal(reference.status, 0, reference.stderr)
  assert.ok(reference.stdout.includes('# Create and publish a game on Iris Games'))
  assert.ok(reference.stdout.includes('### Store listing and images'))
  assert.ok(reference.stdout.includes('## Required exports'))

  assert.notEqual(cli('format', 'extra').status, 0)
  assert.notEqual(cli('reference', 'extra').status, 0)
})
