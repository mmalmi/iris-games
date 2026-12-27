import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { HashTree, MemoryStore, nhashEncode } from '@hashtree/core'
import { parseHtreeAddOutput, uploadProjectAssets } from '../scripts/asset-sources.ts'
import { bundleSandboxProject, sandboxProject } from '../scripts/game-pack.ts'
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
  assert.deepEqual(readdirSync(dir).sort(), ['.gitignore', 'game.rs', 'haps.toml', 'stage'])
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

test('CLI upload-assets, check, preferExternal pack, and --bundle fallback round-trip cleanly', async (t) => {
  mkdirSync('.work/cli', { recursive: true })
  const tmp = mkdtempSync('.work/cli/ext-')
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const dir = join(tmp, 'game')
  mkdirSync(join(dir, 'assets'), { recursive: true })

  const wasm = buildTestWasm()
  const corePak = new Uint8Array([1, 2, 3, 4, 5])
  const lazyPak = new Uint8Array([9, 8, 7, 6, 5, 4])
  writeFileSync(
    join(dir, 'game.json'),
    JSON.stringify({
      engine: 'wasm-v1',
      title: 'Cloud Assets',
      objective: 'Keep Git lean.',
      assets: ['assets/core.pak'],
      lazyAssets: ['assets/hd.pak'],
    }),
  )
  writeFileSync(join(dir, 'game.wasm'), wasm)
  writeFileSync(join(dir, 'assets/core.pak'), corePak)
  writeFileSync(join(dir, 'assets/hd.pak'), lazyPak)

  // Verify parseHtreeAddOutput handles 32-byte legacy, 33-byte CHK, and 33-byte compressed CHK keys, and rejects RND.
  const store = new MemoryStore()
  const tree = new HashTree({ store, chunkSize: 2 * 1024 * 1024 })
  const parsedCompressed = parseHtreeAddOutput(
    'added /tmp/a.bin\n  url: nhash1foo/a.bin\n  hash: 44073c254c2064a2dcff47e43b15af6d3e34ec50d18bbcaa2949ddcdc6c94a9b\n  key:  030c9d07492be228fd5a5d519c368cb82b3105780ec6457689df87e6811d069690\n',
  )
  assert.ok(parsedCompressed.url.startsWith('htree://nhash1'))
  assert.equal(parsedCompressed.url.includes('/'), true)
  assert.equal(parsedCompressed.url.slice('htree://'.length).includes('/'), false)
  assert.throws(() =>
    parseHtreeAddOutput(
      'hash: 44073c254c2064a2dcff47e43b15af6d3e34ec50d18bbcaa2949ddcdc6c94a9b\nkey:  020c9d07492be228fd5a5d519c368cb82b3105780ec6457689df87e6811d069690\n',
    ),
  )

  // Upload assets into mock store without pruning first.
  const uploadResult = await uploadProjectAssets(dir, {
    uploadFile: async (_absPath, bytes) => 'htree://' + nhashEncode((await tree.putFile(bytes)).cid),
  })
  assert.equal(uploadResult.uploaded.length, 2)
  assert.equal(uploadResult.pruned.length, 0)
  assert.equal(existsSync(join(dir, 'assets/core.pak')), true)

  // preferExternal pack omits files already covered by assetSources and rejects local size drift.
  const leanWithLocal = sandboxProject(dir, { preferExternal: true })!
  assert.deepEqual(Object.keys(leanWithLocal.files).sort(), ['game.json', 'game.wasm'])
  assert.deepEqual(leanWithLocal.externalAssets.sort(), ['assets/core.pak', 'assets/hd.pak'])

  writeFileSync(join(dir, 'assets/core.pak'), new Uint8Array([1, 2]))
  assert.throws(() => sandboxProject(dir, { preferExternal: true }), /differs from assetSources/)
  writeFileSync(join(dir, 'assets/core.pak'), corePak)

  // Re-upload with --prune removes local binary assets and empty assets/ dir.
  const pruned = await uploadProjectAssets(dir, {
    prune: true,
    uploadFile: async (_absPath, bytes) => 'htree://' + nhashEncode((await tree.putFile(bytes)).cid),
  })
  assert.deepEqual(pruned.pruned.sort(), ['assets/core.pak', 'assets/hd.pak'])
  assert.equal(existsSync(join(dir, 'assets')), false)

  // CLI check passes with zero local binary assets on disk.
  const checked = cli('check', dir)
  assert.equal(checked.status, 0, checked.stderr)
  assert.ok(checked.stdout.includes('Cloud Assets · wasm-v1 · 2 external asset(s)'))

  // --bundle materializes external assets and strips assetSources for legacy native clients.
  const bundled = await bundleSandboxProject(dir, {
    externalRead: async (hash) => {
      const bytes = await store.get(hash)
      assert.ok(bytes)
      return bytes
    },
  })
  assert.ok(bundled)
  assert.deepEqual(Object.keys(bundled.files).sort(), ['assets/core.pak', 'assets/hd.pak', 'game.json', 'game.wasm'])
  assert.deepEqual(bundled.files['assets/core.pak'], corePak)
  assert.deepEqual(bundled.files['assets/hd.pak'], lazyPak)
  assert.equal(bundled.spec.assetSources, undefined)
  assert.equal(Object.hasOwn(JSON.parse(new TextDecoder().decode(bundled.files['game.json'])), 'assetSources'), false)
})
