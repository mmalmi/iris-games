import type { Event } from 'nostr-tools/pure'
import { isHexPubkey } from './publisher-trust.ts'

export function isNewerReplaceable(candidate: Event, existing: Event | null | undefined): boolean {
  if (!existing) return true
  if (candidate.created_at !== existing.created_at) return candidate.created_at > existing.created_at
  return candidate.id < existing.id
}

export function isBoundedGraphEvent(event: Event): boolean {
  if ((event.kind !== 3 && event.kind !== 10000) || !isHexPubkey(event.pubkey)) return false
  if (!isHexPubkey(event.id) || typeof event.sig !== 'string' || event.sig.length !== 128) return false
  if (typeof event.content !== 'string' || event.content.length > 16384) return false
  if (!Number.isSafeInteger(event.created_at) || event.created_at < 0 || event.created_at > Date.now() / 1000 + 300)
    return false
  if (!Array.isArray(event.tags) || event.tags.length > 8192) return false
  let remaining = 1024 * 1024
  return event.tags.every(
    (tag) =>
      Array.isArray(tag) &&
      tag.length <= 16 &&
      tag.every((item) => typeof item === 'string' && item.length <= 1024 && (remaining -= item.length) >= 0),
  )
}

// Keep full signed lists in memory so rapid edits can build on an accepted
// update before all relays have caught up.
const muteLists = new Map<string, Event>()

export function rememberVerifiedMuteList(event: Event) {
  if (event.kind === 10000 && isNewerReplaceable(event, muteLists.get(event.pubkey))) {
    muteLists.set(event.pubkey, event)
  }
}

export function latestMuteList(viewer: string) {
  return muteLists.get(viewer)
}
