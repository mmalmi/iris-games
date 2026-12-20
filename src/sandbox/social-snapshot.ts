import type { SocialGraph } from 'nostr-social-graph'
import { isHexPubkey, OVERMUTE_THRESHOLD, PUBLIC_SOCIAL_ROOT } from '../publisher-trust.ts'

const encoder = new TextEncoder()

function cleanLabel(raw: string): string {
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i)
    if (c < 32 || c >= 127) return raw.replace(/[\p{Cc}\p{Cf}]/gu, '').trim()
  }
  return raw.trim()
}

// Empty op 9 requests from already published games expect the original byte-indexed format.
export function legacySocialSnapshot(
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
  const name = new Uint8Array(48)
  for (const pk of keys) {
    const clean = cleanLabel(label(pk))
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

// Keep these bounds and the little-endian wire format in sync with native/src/social.rs.
// Only public follow endpoints enter the index. In particular, enumerating the
// graph's entire ID table would also disclose keys known only from mute lists.
export const MAX_GRAPH_KEYS = 131072
export const MAX_GRAPH_LINKS = 4194304

export function socialSnapshot(
  graph: Pick<SocialGraph, 'getInternalData' | 'isOvermuted'>,
  viewer: string | null,
  label: (pk: string) => string,
  onMembers?: (members: Set<string>) => void,
): Uint8Array | undefined {
  const root = viewer ?? PUBLIC_SOCIAL_ROOT
  if (!isHexPubkey(root)) return
  const { ids, str, followedByUser, mutedByUser } = graph.getInternalData()
  const rootId = ids.get(root) ?? -1
  const muted = mutedByUser.get(rootId)
  const index = new Map<number, number>([[rootId, 0]])
  const keys = [root]
  const nodes = [rootId]
  function include(id: number) {
    if (index.has(id)) return
    const key = str(id)
    if (!isHexPubkey(key) || muted?.has(id) || graph.isOvermuted(key, OVERMUTE_THRESHOLD)) {
      index.set(id, -1)
      return
    }
    index.set(id, keys.length)
    keys.push(key)
    nodes.push(id)
  }
  let links = 0
  for (const [from, targets] of followedByUser) {
    if (!targets.size) continue
    include(from)
    if (keys.length > MAX_GRAPH_KEYS) return
    const allowed = index.get(from) !== -1
    for (const to of targets) {
      if (from === to) continue
      include(to)
      if (allowed && index.get(to) !== -1) links++
      if (keys.length > MAX_GRAPH_KEYS || links > MAX_GRAPH_LINKS) return
    }
  }

  // Write adjacency lists once, without allocating JS objects per edge.
  const bytes = new Uint8Array(16 + keys.length * 85 + links * 4)
  const view = new DataView(bytes.buffer)
  bytes[0] = 2
  bytes[1] = Number(!viewer)
  view.setUint32(8, keys.length, true)
  view.setUint32(12, links, true)
  // Keys have already passed the lowercase hex check.
  const nibble = (code: number) => code < 58 ? code - 48 : code - 87
  let pos = 16
  for (let i = 0; i < keys.length; i++) {
    const pk = keys[i]
    for (let j = 0; j < 64; j += 2) bytes[pos++] = (nibble(pk.charCodeAt(j)) << 4) | nibble(pk.charCodeAt(j + 1))
    const clean = cleanLabel(label(pk))
    const { written } = encoder.encodeInto(clean || 'Anonymous', bytes.subarray(pos + 1, pos + 49))
    bytes[pos++] = written
    pos += written
    const start = pos
    pos += 4
    const targets = followedByUser.get(nodes[i])
    if (targets) for (const to of targets) {
      const target = index.get(to)
      if (target === undefined || target < 0 || target === i) continue
      view.setUint32(pos, target, true)
      pos += 4
    }
    view.setUint32(start, (pos - start - 4) / 4, true)
  }
  view.setUint32(4, pos, true)
  onMembers?.(new Set(keys))
  return bytes.length - pos > 131072 ? bytes.slice(0, pos) : bytes.subarray(0, pos)
}
