import { parsePond } from './pond/spec.ts'
import { isSandboxAsset, parseSandbox, sandboxLimits, type SandboxSpec } from './sandbox/spec.ts'
import { bytesToHex } from '@noble/hashes/utils.js'
import { sha256 } from '@noble/hashes/sha2.js'

export type GameInput = File[] | Map<string, Uint8Array>
export type Launch = (input: GameInput, query?: string) => Promise<void>
export type PreparedSandbox = {
  spec: SandboxSpec
  wasm: Uint8Array
  assets: Map<string, Uint8Array>
  gameId: string
}

function sandboxGameId(entries: [string, Uint8Array][]) {
  const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const parts: Uint8Array[] = []
  const enc = new TextEncoder()
  for (const [name, bytes] of sorted) {
    parts.push(enc.encode(name + '\0'))
    parts.push(sha256(bytes))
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

function buildSandbox(map: Map<string, Uint8Array>): PreparedSandbox {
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
  const assets = new Map<string, Uint8Array>()
  let totalBytes = manifestBytes.byteLength + wasm.byteLength
  for (const asset of spec.assets) {
    const bytes = map.get(asset)
    if (!bytes || !bytes.byteLength || bytes.byteLength > sandboxLimits.asset) {
      throw Error('Missing or oversized asset: ' + asset)
    }
    totalBytes += bytes.byteLength
    if (totalBytes > sandboxLimits.total) throw Error('Game package exceeds size limit.')
    assets.set(asset, bytes)
  }
  const gameId = sandboxGameId([...map.entries()])
  return { spec, wasm, assets, gameId }
}

// The browser never loads a script, native command or endpoint from a game.
// Only host-defined payload layouts are eligible for play.
export async function prepare(input: GameInput) {
  let payload = input
  if (Array.isArray(input)) {
    if (input.some((f) => /^[^/]+\/catalog\.json$/.test(f.webkitRelativePath))) {
      const { openHapsFolder } = await import('./haps-files')
      payload = await openHapsFolder(input, AbortSignal.timeout(15000))
    } else {
      const files = input.filter((f) => !/^([^/]+)\/(haps\.toml|\.DS_Store)$/.test(f.webkitRelativePath))
      const manifestFile = files.find((f) => /^[^/]+\/game\.json$/.test(f.webkitRelativePath))
      if (files.length === 1 && manifestFile) {
        if (manifestFile.size > 2048) throw Error('Oversized game.')
        payload = new Map([['game.json', new Uint8Array(await manifestFile.arrayBuffer())]])
      } else if (
        manifestFile &&
        manifestFile.size <= sandboxLimits['game.json'] &&
        files.some((f) => /^[^/]+\/game\.wasm$/.test(f.webkitRelativePath))
      ) {
        const base = manifestFile.webkitRelativePath.slice(0, -'game.json'.length)
        const map = new Map<string, Uint8Array>()
        let total = 0
        for (const f of files) {
          if (!f.webkitRelativePath.startsWith(base)) throw Error('Invalid game folder layout.')
          const rel = f.webkitRelativePath.slice(base.length)
          if (rel !== 'game.json' && rel !== 'game.wasm' && !isSandboxAsset(rel)) {
            throw Error('Unsupported file in wasm-v1 folder: ' + rel)
          }
          const limit =
            rel === 'game.json'
              ? sandboxLimits['game.json']
              : rel === 'game.wasm'
                ? sandboxLimits['game.wasm']
                : sandboxLimits.asset
          if (f.size < 1 || f.size > limit) throw Error('Oversized file in wasm-v1 folder.')
          total += f.size
          if (total > sandboxLimits.total) throw Error('Game folder exceeds size limit.')
          map.set(rel, new Uint8Array(await f.arrayBuffer()))
        }
        payload = map
      } else {
        payload = files
      }
    }
  }
  if (payload instanceof Map && payload.size === 1 && payload.has('game.json')) {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(payload.get('game.json'))
    if (JSON.parse(text)?.engine === 'worlds-v1') {
      const { parseWorlds } = await import('./worlds-spec')
      return { collection: parseWorlds(text) }
    }
    const spec = parsePond(text)
    const scoreId = bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(spec))))
    return { pond: { spec, scoreId } }
  }
  if (payload instanceof Map && payload.has('game.json') && payload.has('game.wasm')) {
    return { sandbox: buildSandbox(payload) }
  }
  return { folder: payload }
}
