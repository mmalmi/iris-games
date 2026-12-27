import { sandboxFileLimit, parseSandbox, sandboxLimits, type SandboxSpec } from './sandbox/spec.ts'
import type { Listing } from './haps-listing.ts'
import {
  attachLazyAssets,
  createExternalAssetSource,
  getLazyAssets,
  readExternalAssetBytes,
  type HapsBlockRead,
  type LazyAssetSource,
} from './haps-files.ts'
import { bytesToHex } from '@noble/hashes/utils.js'
import { sha256 } from '@noble/hashes/sha2.js'

export type { LazyAssetSource }
export type GameInput = File[] | Map<string, Uint8Array>
export type PrepareOptions = {
  externalRead?: HapsBlockRead
  signal?: AbortSignal
}
export type LaunchMeta = {
  listing?: Listing
  pinnedVersion?: boolean
}
export type Launch = (input: GameInput, query?: string, meta?: LaunchMeta) => Promise<void>
export type PreparedSandbox = {
  spec: SandboxSpec
  wasm: Uint8Array
  assets: Map<string, Uint8Array | Blob>
  lazyAssets?: Map<string, LazyAssetSource>
  gameId: string
}

async function sandboxGameId(entries: [string, Uint8Array][], lazy?: Map<string, LazyAssetSource>) {
  const enc = new TextEncoder()
  const items: Array<[string, Uint8Array | string]> = [...entries]
  if (lazy) {
    for (const [name, src] of lazy) items.push([name, src.digest])
  }
  const sorted = items.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const parts: Uint8Array[] = []
  for (const [name, data] of sorted) {
    parts.push(enc.encode(name + '\0'))
    if (typeof data === 'string') {
      parts.push(sha256(enc.encode(data)))
    } else if (data.length >= 1024 * 1024 && globalThis.crypto?.subtle) {
      // Let the browser hash large packs off the main thread, one file at a time.
      parts.push(new Uint8Array(await crypto.subtle.digest('SHA-256', data as BufferSource)))
    } else {
      parts.push(sha256(data))
    }
  }
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0)
  const buf = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    buf.set(p, off)
    off += p.byteLength
  }
  return bytesToHex(sha256(buf))
}

async function defaultExternalRead(): Promise<HapsBlockRead> {
  const { remoteBlock } = await import('./pack.ts')
  return remoteBlock
}

async function buildSandbox(map: Map<string, Uint8Array>, options?: PrepareOptions): Promise<PreparedSandbox> {
  const manifestBytes = map.get('game.json')
  const wasm = map.get('game.wasm')
  if (!manifestBytes || manifestBytes.byteLength > sandboxLimits['game.json']) {
    throw Error('Missing or oversized game.json.')
  }
  if (!wasm || !wasm.byteLength || wasm.byteLength > sandboxLimits['game.wasm']) {
    throw Error('Missing or oversized game.wasm.')
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)
  const spec = parseSandbox(text)
  const registeredLazy = getLazyAssets(map)
  const lazyAssets = new Map<string, LazyAssetSource>()
  const eagerExpected = new Set(['game.json', 'game.wasm', ...spec.assets])
  const allExpected = new Set([...eagerExpected, ...spec.lazyAssets])
  for (const key of map.keys()) {
    if (!allExpected.has(key)) throw Error('Unexpected files in wasm-v1 package.')
  }
  const assets = new Map<string, Uint8Array | Blob>()
  let totalBytes = manifestBytes.byteLength + wasm.byteLength
  let extRead: HapsBlockRead | undefined = options?.externalRead
  const getExtRead = async () => (extRead ??= await defaultExternalRead())
  const eagerBytesByPath = new Map<string, Uint8Array>()
  for (const asset of spec.assets) {
    let bytes = map.get(asset)
    if (!bytes) {
      const ref = spec.assetSources?.[asset]
      if (!ref) throw Error('Missing or oversized asset: ' + asset)
      const limit = sandboxFileLimit(asset, spec.memoryMiB)
      if (ref.size < 1 || ref.size > limit) throw Error('Missing or oversized asset: ' + asset)
      if (totalBytes + ref.size > sandboxLimits.total) throw Error('Game package exceeds size limit.')
      bytes = await readExternalAssetBytes(ref, await getExtRead(), options?.signal ?? AbortSignal.timeout(120_000))
    }
    if (!bytes.byteLength || bytes.byteLength > sandboxFileLimit(asset, spec.memoryMiB)) {
      throw Error('Missing or oversized asset: ' + asset)
    }
    totalBytes += bytes.byteLength
    if (totalBytes > sandboxLimits.total) throw Error('Game package exceeds size limit.')
    eagerBytesByPath.set(asset, bytes)
  }
  for (const asset of spec.lazyAssets) {
    const limit = sandboxFileLimit(asset, spec.memoryMiB, true)
    const direct = map.get(asset)
    if (direct) {
      if (!direct.byteLength || direct.byteLength > limit) {
        throw Error('Missing or oversized asset: ' + asset)
      }
      totalBytes += direct.byteLength
      if (totalBytes > sandboxLimits.total) throw Error('Game package exceeds size limit.')
      lazyAssets.set(asset, {
        size: direct.byteLength,
        digest: bytesToHex(sha256(direct)),
        async read(offset?: number, length?: number) {
          if (offset === undefined && length === undefined) return direct
          const start = offset ?? 0
          const len = length ?? direct.byteLength - start
          if (start < 0 || len < 0 || start + len > direct.byteLength) throw Error('Out-of-bounds package read.')
          return direct.slice(start, start + len)
        },
      })
    } else {
      let src = registeredLazy?.get(asset)
      if (!src && spec.assetSources?.[asset]) {
        src = createExternalAssetSource(spec.assetSources[asset], await getExtRead())
      }
      if (!src || src.size < 1 || src.size > limit) {
        throw Error('Missing or oversized asset: ' + asset)
      }
      totalBytes += src.size
      if (totalBytes > sandboxLimits.total) throw Error('Game package exceeds size limit.')
      lazyAssets.set(asset, src)
    }
  }
  const idEntries: [string, Uint8Array][] = [
    ['game.json', manifestBytes],
    ['game.wasm', wasm],
    ...eagerBytesByPath.entries(),
  ]
  const lazyForId = new Map<string, LazyAssetSource>()
  for (const [k, src] of lazyAssets.entries()) {
    if (!map.has(k)) lazyForId.set(k, src)
    else idEntries.push([k, map.get(k)!])
  }
  const gameId = await sandboxGameId(idEntries, lazyForId.size ? lazyForId : undefined)
  // An immutable pack can be shared across worker restarts without making
  // a fresh copy of the entire game on every launch.
  for (const asset of spec.assets) {
    const bytes = eagerBytesByPath.get(asset)!
    assets.set(asset, asset.endsWith('.pak') ? new Blob([bytes as BlobPart]) : bytes)
  }
  return { spec, wasm, assets, ...(lazyAssets.size ? { lazyAssets } : {}), gameId }
}

// The browser never loads a script, native command or endpoint from a game.
// Only host-defined payload layouts are eligible for play.
export async function prepare(input: GameInput, options?: PrepareOptions) {
  let payload = input
  if (Array.isArray(input)) {
    if (input.some((f) => /^[^/]+\/catalog\.json$/.test(f.webkitRelativePath))) {
      const { openHapsFolder } = await import('./haps-files')
      const extRead = options?.externalRead ?? (await defaultExternalRead())
      payload = await openHapsFolder(input, options?.signal ?? AbortSignal.timeout(120_000), extRead)
    } else {
      const files = input.filter((f) => !/^([^/]+)\/(haps\.toml|\.DS_Store)$/.test(f.webkitRelativePath))
      const manifestFile = files.find((f) => /^[^/]+\/game\.json$/.test(f.webkitRelativePath))
      if (
        manifestFile &&
        manifestFile.size <= sandboxLimits['game.json'] &&
        files.some((f) => /^[^/]+\/game\.wasm$/.test(f.webkitRelativePath))
      ) {
        const base = manifestFile.webkitRelativePath.slice(0, -'game.json'.length)
        const byName = new Map<string, File>()
        let total = 0
        for (const f of files) {
          if (!f.webkitRelativePath.startsWith(base)) throw Error('Invalid game folder layout.')
          const rel = f.webkitRelativePath.slice(base.length)
          const limit = sandboxFileLimit(rel)
          if (!limit || byName.has(rel)) throw Error('Unsupported file in wasm-v1 folder: ' + rel)
          if (f.size < 1 || f.size > limit) throw Error('Oversized file in wasm-v1 folder.')
          total += f.size
          if (total > sandboxLimits.total) throw Error('Game folder exceeds size limit.')
          byName.set(rel, f)
        }
        const json = new Uint8Array(await manifestFile.arrayBuffer())
        const spec = parseSandbox(new TextDecoder('utf-8', { fatal: true }).decode(json))
        const allowedFiles = new Set(['game.json', 'game.wasm', ...spec.assets, ...spec.lazyAssets])
        for (const rel of byName.keys()) {
          if (!allowedFiles.has(rel)) throw Error('Unexpected files in wasm-v1 package.')
        }
        const map = new Map<string, Uint8Array>([['game.json', json]])
        const wasmFile = byName.get('game.wasm')
        if (!wasmFile || wasmFile.size > sandboxFileLimit('game.wasm', spec.memoryMiB)) {
          throw Error('Missing or oversized file: game.wasm')
        }
        map.set('game.wasm', new Uint8Array(await wasmFile.arrayBuffer()))
        let extRead: HapsBlockRead | undefined = options?.externalRead
        const getExtRead = async () => (extRead ??= await defaultExternalRead())
        for (const rel of spec.assets) {
          const file = byName.get(rel)
          if (file) {
            if (file.size > sandboxFileLimit(rel, spec.memoryMiB)) {
              throw Error('Missing or oversized file: ' + rel)
            }
            map.set(rel, new Uint8Array(await file.arrayBuffer()))
          } else {
            const ref = spec.assetSources?.[rel]
            if (!ref || ref.size > sandboxFileLimit(rel, spec.memoryMiB)) {
              throw Error('Missing or oversized file: ' + rel)
            }
            total += ref.size
            if (total > sandboxLimits.total) throw Error('Game folder exceeds size limit.')
            map.set(
              rel,
              await readExternalAssetBytes(ref, await getExtRead(), options?.signal ?? AbortSignal.timeout(120_000)),
            )
          }
        }
        const lazy = new Map<string, LazyAssetSource>()
        for (const rel of spec.lazyAssets) {
          const file = byName.get(rel)
          if (file) {
            if (file.size > sandboxFileLimit(rel, spec.memoryMiB, true)) {
              throw Error('Missing or oversized file: ' + rel)
            }
            lazy.set(rel, {
              size: file.size,
              digest: `local:${rel}:${file.size}:${file.lastModified}`,
              async read(offset?: number, length?: number) {
                if (offset === undefined && length === undefined) return new Uint8Array(await file.arrayBuffer())
                const start = offset ?? 0
                const len = length ?? file.size - start
                if (start < 0 || len < 0 || start + len > file.size) throw Error('Out-of-bounds package read.')
                return new Uint8Array(await file.slice(start, start + len).arrayBuffer())
              },
            })
          } else {
            const ref = spec.assetSources?.[rel]
            if (!ref || ref.size > sandboxFileLimit(rel, spec.memoryMiB, true)) {
              throw Error('Missing or oversized file: ' + rel)
            }
            total += ref.size
            if (total > sandboxLimits.total) throw Error('Game folder exceeds size limit.')
            lazy.set(rel, createExternalAssetSource(ref, await getExtRead()))
          }
        }
        payload = attachLazyAssets(map, lazy)
      } else {
        payload = files
      }
    }
  }
  if (payload instanceof Map && payload.has('game.json') && payload.has('game.wasm')) {
    return { sandbox: await buildSandbox(payload, options) }
  }
  throw Error('Unsupported game folder. Expected a wasm-v1 game.')
}
