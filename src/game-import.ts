import { parsePond } from './pond/spec.ts'
import { bytesToHex } from '@noble/hashes/utils.js'
import { sha256 } from '@noble/hashes/sha2.js'

export type GameInput = File[] | Map<string, Uint8Array>
export type Launch = (input: GameInput, query?: string) => Promise<void>

// The browser never loads a script, native command or endpoint from a game.
// Only the two host-defined payload layouts are eligible for play.
export async function prepare(input: GameInput) {
  let payload = input
  if (Array.isArray(input)) {
    if (input.some((f) => /^[^/]+\/catalog\.json$/.test(f.webkitRelativePath))) {
      const { openHapsFolder } = await import('./haps-files')
      payload = await openHapsFolder(input, AbortSignal.timeout(10000))
    } else {
      const files = input.filter((f) => !/^([^/]+)\/(haps\.toml|\.DS_Store)$/.test(f.webkitRelativePath))
      if (files.length === 1 && /^[^/]+\/game\.json$/.test(files[0].webkitRelativePath)) {
        if (files[0].size > 2048) throw Error('Oversized game.')
        payload = new Map([['game.json', new Uint8Array(await files[0].arrayBuffer())]])
      } else payload = files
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
  return { folder: payload }
}
