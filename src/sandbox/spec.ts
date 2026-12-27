import { encryptionMode, nhashDecode, nhashEncode, toHex } from '@hashtree/core'

export const MAX_MEMORY_MIB = 2048

export const sandboxLimits = {
  'game.json': 256 * 1024,
  'game.wasm': 64 * 1024 * 1024,
  image: 64 * 1024 * 1024,
  pack: 1024 * 1024 * 1024,
  total: 4096 * 1024 * 1024,
  assets: 256,
  lazyAssets: 1024,
} as const

export function memoryLimitMiB(value: unknown = 128): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_MEMORY_MIB) {
    throw Error(`Expected memoryMiB to be an integer from 1 to ${MAX_MEMORY_MIB}.`)
  }
  return value
}

export const MAX_GAME_PLAYERS = 64
export const MAX_MESH_GAME_PLAYERS = 9

export function maxPlayersLimit(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 2 || value > MAX_GAME_PLAYERS) {
    throw Error(`Expected maxPlayers to be an integer from 2 to ${MAX_GAME_PLAYERS}.`)
  }
  return value
}

export function effectiveMaxPlayers(spec: Pick<SandboxSpec, 'netMode' | 'maxPlayers'>): number {
  const ceiling = spec.netMode === 'mesh' ? MAX_MESH_GAME_PLAYERS : MAX_GAME_PLAYERS
  return Math.min(ceiling, spec.maxPlayers ?? ceiling)
}

export type TouchMode = 'fps' | 'dpad' | 'none'
export type NetMode = 'host' | 'mesh' | 'elected'
export type ControlBinding = { action: string; key: string }

export interface ShooterTouchButtons {
  secondaryLabel: string
  secondaryAria: string
  secondaryKey: 'Space' | 'KeyE'
  mapsLabel: string
  mapsAria: string
  tabLabel: string
  tabAria: string
}

function shortTouchLabel(action: string, fallback: string): string {
  const token = action
    .trim()
    .split(/[\s/&,+()-]+/)
    .find((part) => part.length > 0)
  if (!token) return fallback
  const clean = token.slice(0, 6)
  return clean[0].toUpperCase() + clean.slice(1)
}

/**
 * Derive mobile shooter touch button labels and key bindings from `game.json` controls:
 * - Games with a `Space` Jump binding keep `Jump` (`Space`); classic shooters without Jump
 *   that bind `Use / Open Door` on `KeyE` (e.g. Doom) show `Use` (`KeyE`).
 * - `KeyM` and `Tab` labels adapt so Doom shows `Menu` / `Map` while Quake/Wolfenberg keep `Maps` / `Map` / `Score`.
 */
export function resolveShooterTouchButtons(controls: readonly ControlBinding[]): ShooterTouchButtons {
  const spaceAction = controls.find((c) => c.key === 'Space')?.action
  const useAction = controls.find((c) => c.key === 'KeyE' && /\b(use|open|interact|door)\b/i.test(c.action))?.action

  let secondaryLabel = 'Jump'
  let secondaryAria = 'Jump'
  let secondaryKey: 'Space' | 'KeyE' = 'Space'
  if (spaceAction && /\bjump\b/i.test(spaceAction)) {
    secondaryLabel = 'Jump'
    secondaryAria = spaceAction
    secondaryKey = 'Space'
  } else if (spaceAction) {
    secondaryLabel = shortTouchLabel(spaceAction, 'Use')
    secondaryAria = spaceAction
    secondaryKey = 'Space'
  } else if (useAction) {
    secondaryLabel = shortTouchLabel(useAction, 'Use')
    secondaryAria = useAction
    secondaryKey = 'KeyE'
  }

  const mAction = controls.find((c) => c.key === 'KeyM')?.action
  let mapsLabel = 'Maps'
  let mapsAria = 'Maps'
  if (mAction) {
    mapsAria = mAction
    if (/\bmenu\b/i.test(mAction)) {
      mapsLabel = 'Menu'
    } else if (/\bmaps\b/i.test(mAction)) {
      mapsLabel = 'Maps'
    } else if (/\bmap\b/i.test(mAction)) {
      mapsLabel = 'Map'
    } else {
      mapsLabel = shortTouchLabel(mAction, 'Maps')
    }
  }

  const tabAction = controls.find((c) => c.key === 'Tab')?.action
  let tabLabel = 'Score'
  let tabAria = 'Scoreboard'
  if (tabAction) {
    tabAria = tabAction
    if (/\b(auto)?map\b/i.test(tabAction) && !/\bscore/i.test(tabAction)) {
      tabLabel = 'Map'
    } else if (/\bscore/i.test(tabAction)) {
      tabLabel = 'Score'
    } else {
      tabLabel = shortTouchLabel(tabAction, 'Score')
    }
  }

  return { secondaryLabel, secondaryAria, secondaryKey, mapsLabel, mapsAria, tabLabel, tabAria }
}

export type AssetSource = { url: string; size: number }
export type ParsedAssetSourceUrl = {
  url: string
  cid: { hash: Uint8Array; key: Uint8Array }
  rawCid: string
}

export type SandboxSpec = {
  engine: 'wasm-v1'
  title: string
  objective: string
  memoryMiB: number
  multiplayer: boolean
  netMode: NetMode
  maxPlayers?: number
  pointerLock: boolean
  touchControls: TouchMode
  saveFormat?: string
  assets: string[]
  lazyAssets: string[]
  assetSources?: Record<string, AssetSource>
  controls: ControlBinding[]
}

const unsafe = /[\p{Cc}\p{Cs}\p{Bidi_Control}]/u
const assetPattern = /^assets\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.(?:png|webp|pak)$/
const keyCodePattern = /^[A-Za-z0-9]{1,24}$/
const saveFormatPattern = /^[a-z0-9][a-z0-9._/-]{0,63}$/
const allowedKeys = new Set([
  'engine',
  'title',
  'objective',
  'memoryMiB',
  'multiplayer',
  'netMode',
  'maxPlayers',
  'pointerLock',
  'touchControls',
  'saveFormat',
  'assets',
  'lazyAssets',
  'assetSources',
  'controls',
])

/**
 * Validate an external content-addressed Hashtree asset reference (`htree://nhash1…`).
 * Requires a canonical CHK-encrypted object (no paths, server hints, or randomized keys).
 */
export function parseAssetSourceUrl(value: unknown): ParsedAssetSourceUrl | undefined {
  if (typeof value !== 'string' || value.length > 140 || !value.startsWith('htree://nhash1')) {
    return undefined
  }
  const hash = value.slice('htree://'.length)
  try {
    const cid = nhashDecode(hash)
    if (!cid.key || encryptionMode(cid.key)?.startsWith('rnd-') || nhashEncode(cid) !== hash) {
      return undefined
    }
    return {
      url: value,
      cid: { hash: cid.hash, key: cid.key },
      rawCid: `${toHex(cid.hash)}:${toHex(cid.key)}`,
    }
  } catch {
    return undefined
  }
}

export function isSandboxAsset(path: string): boolean {
  return path.length <= 256 && assetPattern.test(path)
}

// Eager packs are copied into linear memory in one piece, so they stay bounded
// by memoryMiB. Lazy packs can be streamed in byte ranges via host I/O and use
// the full pack limit. Images are decoded by the host instead.
export function sandboxFileLimit(path: string, memoryMiB = MAX_MEMORY_MIB, lazy = false): number {
  if (path === 'game.json' || path === 'game.wasm') return sandboxLimits[path]
  if (!isSandboxAsset(path)) return 0
  if (!path.endsWith('.pak')) return sandboxLimits.image
  return lazy ? sandboxLimits.pack : Math.min(sandboxLimits.pack, memoryMiB * 1024 * 1024)
}

export function parseSandbox(json: string): SandboxSpec {
  if (new TextEncoder().encode(json).length > sandboxLimits['game.json']) {
    throw Error('Game manifest too large.')
  }
  const raw: unknown = JSON.parse(json)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('Invalid game manifest.')
  const spec = raw as Record<string, unknown>
  if (Object.keys(spec).some((k) => !allowedKeys.has(k))) {
    throw Error('Unsupported field in wasm-v1 manifest.')
  }
  if (spec.engine !== 'wasm-v1') throw Error('Expected engine wasm-v1.')
  if (
    typeof spec.title !== 'string' ||
    !spec.title.trim() ||
    spec.title.length > 48 ||
    unsafe.test(spec.title)
  ) {
    throw Error('Invalid game title.')
  }
  if (
    typeof spec.objective !== 'string' ||
    !spec.objective.trim() ||
    spec.objective.length > 120 ||
    unsafe.test(spec.objective)
  ) {
    throw Error('Invalid game objective.')
  }
  if (spec.multiplayer !== undefined && typeof spec.multiplayer !== 'boolean') {
    throw Error('Invalid multiplayer flag.')
  }
  const netMode = spec.netMode ?? 'host'
  if (netMode !== 'host' && netMode !== 'mesh' && netMode !== 'elected') {
    throw Error('Invalid netMode value.')
  }
  if (spec.pointerLock !== undefined && typeof spec.pointerLock !== 'boolean') {
    throw Error('Invalid pointerLock flag.')
  }
  const touch = spec.touchControls ?? 'none'
  if (touch !== 'fps' && touch !== 'dpad' && touch !== 'none') {
    throw Error('Invalid touchControls mode.')
  }
  let saveFormat: string | undefined
  if (spec.saveFormat !== undefined) {
    if (
      typeof spec.saveFormat !== 'string' ||
      !saveFormatPattern.test(spec.saveFormat) ||
      spec.saveFormat.endsWith('/') ||
      spec.saveFormat.endsWith('.') ||
      spec.saveFormat.includes('//') ||
      spec.saveFormat.includes('..')
    ) {
      throw Error('Invalid saveFormat identifier.')
    }
    saveFormat = spec.saveFormat
  }
  const assets: string[] = []
  const seenAssets = new Set<string>()
  if (spec.assets !== undefined) {
    if (!Array.isArray(spec.assets) || spec.assets.length > sandboxLimits.assets) {
      throw Error('Invalid game assets list.')
    }
    for (const item of spec.assets) {
      if (typeof item !== 'string' || !isSandboxAsset(item) || seenAssets.has(item)) {
        throw Error('Invalid game asset path.')
      }
      seenAssets.add(item)
      assets.push(item)
    }
  }
  const lazyAssets: string[] = []
  if (spec.lazyAssets !== undefined) {
    if (!Array.isArray(spec.lazyAssets) || spec.lazyAssets.length > sandboxLimits.lazyAssets) {
      throw Error('Invalid lazy game assets list.')
    }
    for (const item of spec.lazyAssets) {
      if (typeof item !== 'string' || !isSandboxAsset(item) || seenAssets.has(item)) {
        throw Error('Invalid lazy game asset path.')
      }
      seenAssets.add(item)
      lazyAssets.push(item)
    }
  }
  const memoryMiB = memoryLimitMiB(spec.memoryMiB)
  let assetSources: Record<string, AssetSource> | undefined
  if (spec.assetSources !== undefined) {
    if (!spec.assetSources || typeof spec.assetSources !== 'object' || Array.isArray(spec.assetSources)) {
      throw Error('Invalid assetSources map.')
    }
    const eagerSet = new Set(assets)
    const lazySet = new Set(lazyAssets)
    const entries = Object.entries(spec.assetSources as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )
    let totalRefBytes = 0
    const parsedSources: Record<string, AssetSource> = {}
    for (const [path, rawEntry] of entries) {
      if (!eagerSet.has(path) && !lazySet.has(path)) {
        throw Error('Asset source must match a declared asset: ' + path)
      }
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
        throw Error('Invalid asset source entry: ' + path)
      }
      const rec = rawEntry as Record<string, unknown>
      for (const key of Object.keys(rec)) {
        if (key !== 'url' && key !== 'size') {
          throw Error('Unsupported field in asset source: ' + key)
        }
      }
      const parsedUrl = parseAssetSourceUrl(rec.url)
      if (!parsedUrl) {
        throw Error('Invalid asset source URL: ' + path)
      }
      const size = rec.size
      const limit = sandboxFileLimit(path, memoryMiB, lazySet.has(path))
      if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > limit) {
        throw Error('Invalid asset source size: ' + path)
      }
      totalRefBytes += size
      if (totalRefBytes > sandboxLimits.total) {
        throw Error('Game package exceeds size limit.')
      }
      parsedSources[path] = { url: parsedUrl.url, size }
    }
    if (entries.length > 0) assetSources = parsedSources
  }
  const controls: ControlBinding[] = []
  if (spec.controls !== undefined) {
    if (!Array.isArray(spec.controls) || spec.controls.length > 256) {
      throw Error('Invalid game controls list.')
    }
    const seenActions = new Set<string>()
    for (const item of spec.controls) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw Error('Invalid control entry.')
      const row = item as Record<string, unknown>
      if (
        typeof row.action !== 'string' ||
        !row.action.trim() ||
        row.action.length > 32 ||
        unsafe.test(row.action) ||
        typeof row.key !== 'string' ||
        !keyCodePattern.test(row.key) ||
        seenActions.has(row.action.trim())
      ) {
        throw Error('Invalid control binding.')
      }
      seenActions.add(row.action.trim())
      controls.push({ action: row.action.trim(), key: row.key })
    }
  }
  const maxPlayers = maxPlayersLimit(spec.maxPlayers)
  return {
    engine: 'wasm-v1',
    title: spec.title.trim(),
    objective: spec.objective.trim(),
    memoryMiB,
    multiplayer: spec.multiplayer ?? false,
    netMode,
    ...(maxPlayers !== undefined ? { maxPlayers } : {}),
    pointerLock: spec.pointerLock ?? false,
    touchControls: touch,
    ...(saveFormat !== undefined ? { saveFormat } : {}),
    assets,
    lazyAssets,
    ...(assetSources ? { assetSources } : {}),
    controls,
  }
}
