import { sandboxFileLimit, parseSandbox, sandboxLimits, type SandboxSpec } from './sandbox/spec.ts'
import type { Listing } from './haps-listing.ts'
import { bytesToHex } from '@noble/hashes/utils.js'
import { sha256 } from '@noble/hashes/sha2.js'

export type GameInput = File[] | Map<string, Uint8Array>
export type LaunchMeta = {
  listing?: Listing
  pinnedVersion?: boolean
}
export type Launch = (input: GameInput, query?: string, meta?: LaunchMeta) => Promise<void>
export type PreparedSandbox = {
  spec: SandboxSpec
  wasm: Uint8Array
  assets: Map<string, Uint8Array | Blob>
  gameId: string
}

async function sandboxGameId(entries: [string, Uint8Array][]) {
  const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const parts: Uint8Array[] = []
  const enc = new TextEncoder()
  for (const [name, bytes] of sorted) {
    parts.push(enc.encode(name + '\0'))
    // Let the browser hash large packs off the main thread, one file at a time.
    if (bytes.length >= 1024 * 1024 && globalThis.crypto?.subtle) {
      parts.push(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource)))
    } else {
      parts.push(sha256(bytes))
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

async function buildSandbox(map: Map<string, Uint8Array>): Promise<PreparedSandbox> {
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
  const expected = new Set(['game.json', 'game.wasm', ...spec.assets])
  if (map.size !== expected.size) throw Error('Unexpected files in wasm-v1 package.')
  const assets = new Map<string, Uint8Array | Blob>()
  let totalBytes = manifestBytes.byteLength + wasm.byteLength
  for (const asset of spec.assets) {
    const bytes = map.get(asset)
    if (!bytes || !bytes.byteLength || bytes.byteLength > sandboxFileLimit(asset, spec.memoryMiB)) {
      throw Error('Missing or oversized asset: ' + asset)
    }
    totalBytes += bytes.byteLength
    if (totalBytes > sandboxLimits.total) throw Error('Game package exceeds size limit.')
  }
  const gameId = await sandboxGameId([...map.entries()])
  // An immutable pack can be shared across worker restarts without making
  // a fresh copy of the entire game on every launch.
  for (const asset of spec.assets) {
    const bytes = map.get(asset)!
    assets.set(asset, asset.endsWith('.pak') ? new Blob([bytes as BlobPart]) : bytes)
  }
  return { spec, wasm, assets, gameId }
}

// The browser never loads a script, native command or endpoint from a game.
// Only host-defined payload layouts are eligible for play.
export async function prepare(input: GameInput) {
  let payload = input
  if (Array.isArray(input)) {
    if (input.some((f) => /^[^/]+\/catalog\.json$/.test(f.webkitRelativePath))) {
      const { openHapsFolder } = await import('./haps-files')
      payload = await openHapsFolder(input, AbortSignal.timeout(120_000))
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
        if (byName.size !== spec.assets.length + 2) throw Error('Unexpected files in wasm-v1 package.')
        const map = new Map([['game.json', json]])
        for (const rel of ['game.wasm', ...spec.assets]) {
          const file = byName.get(rel)
          if (!file || file.size > sandboxFileLimit(rel, spec.memoryMiB)) throw Error('Missing or oversized file: ' + rel)
          map.set(rel, new Uint8Array(await file.arrayBuffer()))
        }
        payload = map
      } else {
        payload = files
      }
    }
  }
  if (payload instanceof Map && payload.has('game.json') && payload.has('game.wasm')) {
    return { sandbox: await buildSandbox(payload) }
  }
  throw Error('Unsupported game folder. Expected a wasm-v1 game.')
}
