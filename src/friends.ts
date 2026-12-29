import { npubEncode } from 'nostr-tools/nip19'
import type { Event } from 'nostr-tools/pure'
import { queryPublicNostr } from './nostr-bus.ts'
import { ingestProfileEvent } from './publisher-directory.ts'

export type Friend = { pubkey: string; npub: string; name: string }
export const nameBatch = 48
const key = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)

async function lookupProfiles(authors: string[], signal: AbortSignal) {
  signal.throwIfAborted()
  const latest = new Map<string, Event>()
  const wanted = new Set(authors)
  let budget = authors.length * 6
  const { events } = await queryPublicNostr(
    [{ kinds: [0], authors, limit: authors.length }],
    {
      signal,
      timeoutMs: 4500,
      includeIndex: true,
      includeP2P: true,
      cache: 'network-only',
      beforeVerify(e) {
        let remaining = 131072
        return (
          --budget >= 0 &&
          wanted.has(e.pubkey) &&
          e.kind === 0 &&
          key(e.id) &&
          typeof e.sig === 'string' &&
          e.sig.length === 128 &&
          typeof e.content === 'string' &&
          e.content.length <= 65536 &&
          Number.isSafeInteger(e.created_at) &&
          e.created_at >= 0 &&
          e.created_at <= Date.now() / 1000 + 300 &&
          Array.isArray(e.tags) &&
          e.tags.length <= 4096 &&
          e.tags.every(
            (tag) =>
              Array.isArray(tag) &&
              tag.length <= 16 &&
              tag.every(
                (item) => typeof item === 'string' && item.length <= 1024 && (remaining -= item.length) >= 0,
              ),
          )
        )
      },
    },
  )
  signal.throwIfAborted()
  for (const event of events) {
    const old = latest.get(event.pubkey)
    if (
      !old ||
      event.created_at > old.created_at ||
      (event.created_at === old.created_at && event.id < old.id)
    ) {
      latest.set(event.pubkey, event)
    }
  }
  return latest
}

function label(value: unknown) {
  if (typeof value !== 'string') return ''
  return Array.from(value.replace(/[\p{Cc}\p{Bidi_Control}\p{Cs}]/gu, '').trim())
    .slice(0, 40)
    .join('')
}

export async function withNames(page: Friend[], signal: AbortSignal) {
  signal.throwIfAborted()
  if (page.length > nameBatch) throw Error('Too many profiles.')
  const keys = page.filter((person) => !person.name && key(person.pubkey)).map((person) => person.pubkey)
  if (!keys.length) return page
  const profiles = await lookupProfiles(keys, signal)
  for (const ev of profiles.values()) {
    void ingestProfileEvent(ev).catch(() => {})
  }
  return page.map((person) => {
    const profile = profiles.get(person.pubkey)
    if (!profile || person.name) return person
    try {
      const data = JSON.parse(profile.content)
      return {
        ...person,
        name: label(data?.display_name) || label(data?.displayName) || label(data?.name) || label(data?.username),
      }
    } catch {
      return person
    }
  })
}

export function findFriends(people: Friend[], search: string) {
  const term = search.trim().toLowerCase().replace(/^@/, '')
  if (!term) return people
  return people.filter(
    (person) =>
      person.name.toLowerCase().includes(term) || person.npub.startsWith(term) || person.pubkey === term,
  )
}

// Chat opens the recipient from the fragment. It has no draft URL scheme.
export function chatAddress(pubkey: string) {
  if (!key(pubkey)) throw Error('Invalid recipient.')
  return 'https://chat.iris.to/#/' + npubEncode(pubkey)
}
