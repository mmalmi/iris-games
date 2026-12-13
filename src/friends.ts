import { npubEncode } from 'nostr-tools/nip19'
import { directoryRelays as relays } from './relays.ts'
import { SimplePool } from 'nostr-tools/pool'
import { verifyEvent, type Event } from 'nostr-tools/pure'

export type Friend = { pubkey: string; npub: string; name: string }
export const nameBatch = 48
const key = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)

// Keep contact relay hints, profile images and game links out of network
// requests. This is a one-shot lookup of public follows or one page of names.
async function lookup(kind: 0 | 3, authors: string[], signal: AbortSignal) {
  signal.throwIfAborted()
  const pool = new SimplePool({ enableReconnect: false })
  const latest = new Map<string, Event>()
  const wanted = new Set(authors)
  let budget = authors.length * 6
  pool.verifyEvent = (e) => {
    let remaining = kind === 3 ? 1024 * 1024 : 8192
    if (
      --budget < 0 ||
      !wanted.has(e.pubkey) ||
      e.kind !== kind ||
      !key(e.id) ||
      typeof e.sig !== 'string' ||
      e.sig.length !== 128 ||
      typeof e.content !== 'string' ||
      e.content.length > 16384 ||
      !Number.isSafeInteger(e.created_at) ||
      e.created_at < 0 ||
      e.created_at > Date.now() / 1000 + 300 ||
      !Array.isArray(e.tags) ||
      e.tags.length > (kind === 3 ? 8192 : 32) ||
      !e.tags.every(
        (tag) =>
          Array.isArray(tag) &&
          tag.length <= 16 &&
          tag.every(
            (item) => typeof item === 'string' && item.length <= 1024 && (remaining -= item.length) >= 0,
          ),
      )
    )
      return false
    return verifyEvent(e)
  }
  const abort = AbortSignal.any([signal, AbortSignal.timeout(4500)])
  let sub: ReturnType<InstanceType<typeof SimplePool>['subscribe']> | undefined
  try {
    await new Promise<void>((resolve) => {
      abort.addEventListener('abort', () => resolve(), { once: true })
      sub = pool.subscribe(
        relays,
        { kinds: [kind], authors, limit: authors.length },
        {
          abort,
          maxWait: 3200,
          onevent(event) {
            const old = latest.get(event.pubkey)
            if (
              !old ||
              event.created_at > old.created_at ||
              (event.created_at === old.created_at && event.id < old.id)
            )
              latest.set(event.pubkey, event)
          },
          oneose: resolve,
          onclose: () => resolve(),
        },
      )
    })
  } finally {
    await sub?.close()
    await Promise.resolve()
    pool.destroy()
  }
  signal.throwIfAborted()
  return latest
}

function label(value: unknown) {
  if (typeof value !== 'string') return ''
  return Array.from(value.replace(/[\p{Cc}\p{Bidi_Control}\p{Cs}]/gu, '').trim())
    .slice(0, 40)
    .join('')
}

export async function follows(
  owner: string,
  signal: AbortSignal,
  onList?: (event: Event) => void,
): Promise<Friend[]> {
  if (!key(owner)) throw Error('Invalid profile.')
  const list = (await lookup(3, [owner], signal)).get(owner)
  if (!list) throw Error('Couldn’t find a public list.')
  onList?.(list)
  const people = new Map<string, Friend>()
  for (const [type, pubkey, , alias] of list.tags) {
    if (type !== 'p' || !key(pubkey) || owner === pubkey || people.has(pubkey)) continue
    people.set(pubkey, { pubkey, npub: npubEncode(pubkey), name: label(alias) })
  }
  return [...people.values()]
}

export async function withNames(page: Friend[], signal: AbortSignal) {
  signal.throwIfAborted()
  if (page.length > nameBatch) throw Error('Too many profiles.')
  const keys = page.filter((person) => !person.name && key(person.pubkey)).map((person) => person.pubkey)
  if (!keys.length) return page
  const profiles = await lookup(0, keys, signal)
  return page.map((person) => {
    const profile = profiles.get(person.pubkey)
    if (!profile || person.name) return person
    try {
      const data = JSON.parse(profile.content)
      return { ...person, name: label(data?.display_name) || label(data?.name) }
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
