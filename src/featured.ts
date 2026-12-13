import { fromHex, nhashDecode, decryptObject, sha256, toHex } from '@hashtree/core'
import { block, remoteBlock } from './pack.ts'
import { readHapsManifest } from './haps-files.ts'
import type { FeaturedGame } from './shelf.ts'

declare const __HOST_PHYSICS__: { hash: string; root: string; size: number }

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

// Only this build's own trusted engine can run on the main thread. The hash
// and size come from the locked host build, never a package, URL or event.
export function hostPhysics(signal: AbortSignal) {
  return pinnedPhysics(__HOST_PHYSICS__, signal)
}

export async function pinnedPhysics(host: typeof __HOST_PHYSICS__, signal: AbortSignal) {
  const cid = nhashDecode(host.root)
  try {
    const bytes = await remoteBlock(
      cid.hash,
      host.size + 28,
      AbortSignal.any([signal, AbortSignal.timeout(6000)]),
    )
    const plain = await decryptObject(bytes, cid.key!)
    if (plain.length === host.size && toHex(await sha256(plain)) === host.hash) return plain
  } catch {
    signal.throwIfAborted()
  }
  return block(fromHex(host.hash), host.size, signal)
}

// Featured URLs pin the same file manifest advertised by Haps. No discovery
// round trip is needed to play a known release.
export async function readFeatured(game: FeaturedGame, remote: boolean, signal: AbortSignal) {
  const files = await readHapsManifest(game.manifest, remote ? mirrored : block, signal)
  if (files.size !== 1 || !files.has('game.json')) throw Error('Missing game data.')
  return new TextDecoder('utf-8', { fatal: true }).decode(files.get('game.json'))
}
