import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { test } from 'node:test'
import * as abi from '../src/sandbox/abi.ts'
import { MAX_GAME_SETTINGS } from '../src/sandbox/game-settings.ts'
import { MAX_MEMORY_MIB, MAX_GAME_PLAYERS, MAX_MESH_GAME_PLAYERS, sandboxLimits } from '../src/sandbox/spec.ts'
import { GLB_LIMIT, MODEL_LIMIT } from '../src/items/glb.ts'
import { limits as itemLimits } from '../src/items/catalog.ts'

const wasmDoc = readFileSync('docs/wasm-v1.md', 'utf8')
const gamesDoc = readFileSync('docs/games.md', 'utf8')
const itemsDoc = readFileSync('docs/items.md', 'utf8')

function fmtInt(n: number): string {
  return n.toLocaleString('en-US')
}

function hasInt(doc: string, n: number): boolean {
  return doc.includes(String(n)) || doc.includes(fmtInt(n))
}

function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replaceAll(/`([^`]+)`/g, '$1')
    .replaceAll(/[^\w\s-]/g, '')
    .trim()
    .replaceAll(/\s+/g, '-')
}

function headingSlugs(markdown: string): Set<string> {
  const slugs = new Set<string>()
  let inFence = false
  for (const line of markdown.split('\n')) {
    const trimmed = line.trim()
    if (/^```|^~~~/.test(trimmed)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const m = /^#{1,6}\s+(.+)$/.exec(trimmed)
    if (m) slugs.add(slugifyHeading(m[1]!))
  }
  return slugs
}

test('docs/wasm-v1.md stays in sync with web and native package, ABI, and shader specs', () => {
  // Package & memory limits match src/sandbox/spec.ts.
  assert.ok(wasmDoc.includes(`${sandboxLimits['game.json'] / 1024} KiB`), 'game.json limit')
  assert.ok(wasmDoc.includes(`${sandboxLimits['game.wasm'] / (1024 * 1024)} MiB`), 'game.wasm limit')
  assert.ok(wasmDoc.includes(`${sandboxLimits.image / (1024 * 1024)} MiB`), 'image limit')
  assert.ok(wasmDoc.includes(`${sandboxLimits.pack / (1024 * 1024 * 1024)} GiB`), '.pak limit')
  assert.ok(wasmDoc.includes(`${sandboxLimits.total / (1024 * 1024 * 1024)} GiB`), 'total package limit')
  assert.ok(hasInt(wasmDoc, sandboxLimits.assets), 'assets count limit')
  assert.ok(hasInt(wasmDoc, sandboxLimits.lazyAssets), 'lazyAssets count limit')
  assert.ok(wasmDoc.includes(`1\`–\`${MAX_MEMORY_MIB}`), 'memoryMiB max')
  assert.ok(wasmDoc.includes(`2\`–\`${MAX_GAME_PLAYERS}`), 'maxPlayers max')
  assert.ok(wasmDoc.includes(`≤ ${MAX_MESH_GAME_PLAYERS}`), 'mesh maxPlayers')

  // Native package/runtime/world-tree constants match web spec.ts / abi.ts.
  const nativePkg = readFileSync('native/src/package.rs', 'utf8')
  const nativeRuntime = readFileSync('native/src/runtime.rs', 'utf8')
  const nativeWorldTree = readFileSync('native/src/app/world_tree.rs', 'utf8')
  assert.match(nativePkg, new RegExp(`MAX_TOTAL: u64 = ${sandboxLimits.total / (1024 * 1024)} \\* MB`))
  assert.match(nativePkg, new RegExp(`MAX_PACK: usize = ${sandboxLimits.pack / (1024 * 1024)} \\* MB`))
  assert.match(nativePkg, new RegExp(`MAX_LAZY_ASSETS: usize = ${sandboxLimits.lazyAssets};`))
  assert.match(nativeRuntime, new RegExp(`MAX_MEMORY_MIB: u16 = ${MAX_MEMORY_MIB};`))
  assert.match(nativeWorldTree, new RegExp(`MAX_WORLD_FILES: usize = 65_536;`))

  // ABI constants match docs/wasm-v1.md & docs/games.md.
  assert.ok(hasInt(wasmDoc, abi.MAX_DRAWS), 'MAX_DRAWS')
  assert.ok(hasInt(wasmDoc, abi.MAX_MESHES), 'MAX_MESHES')
  assert.ok(hasInt(wasmDoc, abi.MAX_TEXTURES), 'MAX_TEXTURES')
  assert.ok(hasInt(wasmDoc, abi.MAX_HUD_TEXT_BYTES), 'MAX_HUD_TEXT_BYTES')
  assert.ok(hasInt(wasmDoc, abi.MAX_AUDIO_CUES), 'MAX_AUDIO_CUES')
  assert.ok(hasInt(wasmDoc, abi.MAX_PCM_FRAMES), 'MAX_PCM_FRAMES')
  assert.ok(wasmDoc.includes(`${abi.MAX_SAVE_BYTES / (1024 * 1024)} MiB`), 'MAX_SAVE_BYTES')
  assert.ok(wasmDoc.includes(`${abi.MAX_IO_PAYLOAD / 1024} KiB`), 'MAX_IO_PAYLOAD')
  assert.ok(wasmDoc.includes(`${abi.MAX_WORLD_TREE_BYTES / (1024 * 1024 * 1024)} GiB`), 'MAX_WORLD_TREE_BYTES')
  assert.ok(gamesDoc.includes(`${abi.MAX_WORLD_TREE_BYTES / (1024 * 1024 * 1024)} GiB`), 'docs/games.md World Tree GiB')
  assert.ok(wasmDoc.includes(`${abi.MAX_WORLD_FILE_BYTES / (1024 * 1024)} MiB`), 'MAX_WORLD_FILE_BYTES')
  assert.ok(hasInt(wasmDoc, abi.MAX_WORLD_FILES), 'MAX_WORLD_FILES')
  assert.ok(hasInt(wasmDoc, MAX_GAME_SETTINGS), 'MAX_GAME_SETTINGS')

  // Every IO_OP_* constant and INPUT_* capability mask in src/sandbox/abi.ts is documented.
  for (const [name, value] of Object.entries(abi)) {
    if (name.startsWith('IO_OP_') && typeof value === 'number') {
      assert.ok(wasmDoc.includes(`\`${value}\``), `docs/wasm-v1.md missing ${name} (${value})`)
    }
    if (name.startsWith('INPUT_') && typeof value === 'number') {
      assert.ok(wasmDoc.includes(`\`${value}\``), `docs/wasm-v1.md missing ${name} (${value})`)
    }
  }

  // Every field on GameShaders in src/sandbox/lighting.ts is documented.
  const lightingSrc = readFileSync('src/sandbox/lighting.ts', 'utf8')
  const iface = lightingSrc.match(/export interface GameShaders \{([\s\S]*?)\n\}/)?.[1]
  assert.ok(iface, 'GameShaders interface found')
  for (const m of iface.matchAll(/^\s+([a-zA-Z0-9_]+)\??:/gm)) {
    assert.ok(wasmDoc.includes(m[1]!), `docs/wasm-v1.md missing GameShaders.${m[1]}`)
  }
})

test('docs/items.md stays in sync with item GLB and catalog limits', () => {
  assert.ok(itemsDoc.includes(`${GLB_LIMIT / (1024 * 1024)} MiB`), 'GLB_LIMIT')
  assert.ok(itemsDoc.includes(`${MODEL_LIMIT / 1024} KiB`), 'MODEL_LIMIT')
  assert.ok(itemsDoc.includes(`${itemLimits.blend / (1024 * 1024)} MiB`), 'blend limit')
  assert.ok(itemsDoc.includes(`${itemLimits.png / (1024 * 1024)} MiB`), 'render limit')
  assert.ok(itemsDoc.includes(`${itemLimits.index / 1024} KiB`), 'index limit')
})

test('all relative markdown file and heading anchor links resolve', () => {
  const docs = [
    'README.md',
    'AGENTS.md',
    'docs/games.md',
    'docs/items.md',
    'docs/wasm-v1.md',
    'native/README.md',
    'native/desktop/README.md',
    'native/linux/README.md',
    'native/android/README.md',
    'native/windows/README.md',
  ]
  const slugCache = new Map<string, Set<string>>()
  const getSlugs = (absPath: string) => {
    let set = slugCache.get(absPath)
    if (!set) {
      set = headingSlugs(readFileSync(absPath, 'utf8'))
      slugCache.set(absPath, set)
    }
    return set
  }

  for (const file of docs) {
    const content = readFileSync(file, 'utf8')
    for (const m of content.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)) {
      const href = m[1]!
      if (/^(https?:\/\/|htree:\/\/|mailto:)/.test(href)) continue
      const [rawPath, anchor] = href.split('#')
      const target = rawPath ? resolve(dirname(file), rawPath) : resolve(file)
      assert.ok(existsSync(target), `${file}: broken relative link target ${href}`)
      if (anchor && target.endsWith('.md')) {
        assert.ok(getSlugs(target).has(anchor), `${file}: broken anchor #${anchor} in ${href}`)
      }
    }
  }
})
