import type { SocialGraph } from 'nostr-social-graph'
import { isHexPubkey, OVERMUTE_THRESHOLD, PUBLIC_SOCIAL_ROOT } from '../publisher-trust.ts'

// A single bounded, read-only view. No game-supplied lookup key, relay
// traffic, persistent identifiers, profile metadata or private lists.
export function socialSnapshot(
  graph: Pick<SocialGraph, 'getFollowedByUser' | 'isFollowing' | 'isOvermuted' | 'isMuting'> & { getInternalData(): { ids: { has(key: string): boolean } } },
  viewer: string | null,
  label: (pk: string) => string,
): Uint8Array {
  const root = viewer ?? PUBLIC_SOCIAL_ROOT
  const keys: string[] = []
  if (graph.getInternalData().ids.has(root)) {
    for (const pk of graph.getFollowedByUser(root)) {
      if (!isHexPubkey(pk) || root === pk || graph.isMuting(root, pk) || graph.isOvermuted(pk, OVERMUTE_THRESHOLD)) continue
      keys.push(pk)
      if (keys.length === 96) break
    }
  }
  const data = [1, Number(!viewer), keys.length, 0]
  const encoder = new TextEncoder()
  const name = new Uint8Array(48)
  for (const pk of keys) {
    const clean = label(pk).replace(/[\p{Cc}\p{Cf}]/gu, '').trim()
    const { written } = encoder.encodeInto(clean || 'Anonymous', name)
    data.push(Number(graph.isFollowing(pk, root)), written, ...name.subarray(0, written))
  }
  // Round-robin over possible neighbours to avoid giving the first
  // account all the available edges on a dense graph.
  let remaining = 288
  for (let gap = 1; gap < keys.length && remaining; gap++) {
    for (let from = 0; from < keys.length && remaining; from++) {
      const to = (from + gap) % keys.length
      if (graph.isFollowing(keys[from], keys[to])) {
        data.push(from, to)
        remaining--
      }
    }
  }
  return Uint8Array.from(data)
}
