import { block, remoteBlock } from './pack.ts'
import { readHapsManifest } from './haps-files.ts'
import type { FeaturedGame } from './shelf.ts'

// Both the public Hashtree store and our static mirror serve identical
// checked blocks. A failed transfer cannot change the requested hash.
async function mirrored(hash: Uint8Array, limit: number, signal: AbortSignal) {
  try {
    return await remoteBlock(hash, limit, AbortSignal.any([signal, AbortSignal.timeout(3500)]))
  } catch {
    signal.throwIfAborted()
    return block(hash, limit, signal)
  }
}

// Featured URLs pin the same file manifest advertised by Haps. No discovery
// round trip is needed to play a known release.
export async function readFeatured(game: FeaturedGame, remote: boolean, signal: AbortSignal) {
  const files = await readHapsManifest(game.manifest, remote ? mirrored : block, signal)
  if (files.size !== 1 || !files.has('game.json')) throw Error('Missing game data.')
  return new TextDecoder('utf-8', { fatal: true }).decode(files.get('game.json'))
}
