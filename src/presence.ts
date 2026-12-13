import { SimplePool } from 'nostr-tools/pool'
import { verifyEvent, type Event, type EventTemplate } from 'nostr-tools/pure'
import { listingQuery, parseListingAddress } from './haps-address.ts'
import { isHexPubkey } from './publisher-trust.ts'
import { directoryRelays } from './relays.ts'
import { readGamesSettings, type HistoryStorage } from './playtime.ts'

export const GAMES_ORIGIN = 'https://games.iris.to'
export const PRESENCE_KIND = 30315
export const PRESENCE_D_TAG = 'iris-games'
export const PRESENCE_TTL_SEC = 180
export const PRESENCE_HEARTBEAT_MS = 90_000
const FIPS_PEER_RE = /^0[23][0-9a-f]{64}$/

export function isFipsPeer(value: unknown): value is string {
  return typeof value === 'string' && FIPS_PEER_RE.test(value)
}

export interface PresenceGame {
  author: string
  packageName: string
  name: string
}

export interface PresenceSigner {
  pubkey: string
  signEvent: (draft: EventTemplate) => Promise<Event> | Event
}

export interface FriendPresence {
  pubkey: string
  status: 'online' | 'playing'
  gameName?: string
  gameKey?: string
  listingPath?: string
  fipsPeer?: string
  updatedAt: number
  expiresAt: number
}

function cleanLabel(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

function singleTag(tags: string[][], key: string): string | undefined {
  const hits = tags.filter((t) => t[0] === key)
  return hits.length === 1 && typeof hits[0][1] === 'string' ? hits[0][1] : undefined
}

/**
 * Build a NIP-38 (kind 30315) presence event for Iris Games.
 * Never embeds arbitrary host URLs or relays; links strictly to a canonical games.iris.to listing URL.
 */
export function buildPresenceEvent(input: {
  mode: 'clear' | 'online' | 'playing'
  game?: PresenceGame | null
  fipsPeer?: string | null
  nowSec?: number
}): EventTemplate {
  const now = input.nowSec ?? Math.floor(Date.now() / 1000)
  if (input.mode === 'clear') {
    return {
      kind: PRESENCE_KIND,
      created_at: now,
      tags: [
        ['d', PRESENCE_D_TAG],
        ['expiration', String(now + 60)],
      ],
      content: '',
    }
  }
  const fipsTag = isFipsPeer(input.fipsPeer) ? (['fips', input.fipsPeer] as string[]) : null
  if (input.mode === 'playing' && input.game && isHexPubkey(input.game.author)) {
    const title = cleanLabel(input.game.name, 80)
    let listingUrl = ''
    try {
      listingUrl = GAMES_ORIGIN + '/' + listingQuery({ author: input.game.author, name: input.game.packageName })
    } catch {
      listingUrl = ''
    }
    if (title) {
      const tags: string[][] = [
        ['d', PRESENCE_D_TAG],
        ['expiration', String(now + PRESENCE_TTL_SEC)],
      ]
      if (listingUrl) {
        tags.push(['r', listingUrl])
        tags.push(['g', `${input.game.author}/${input.game.packageName}`])
      }
      if (fipsTag) tags.push(fipsTag)
      return {
        kind: PRESENCE_KIND,
        created_at: now,
        tags,
        content: title,
      }
    }
  }
  const tags: string[][] = [
    ['d', PRESENCE_D_TAG],
    ['expiration', String(now + PRESENCE_TTL_SEC)],
  ]
  if (fipsTag) tags.push(fipsTag)
  return {
    kind: PRESENCE_KIND,
    created_at: now,
    tags,
    content: 'Online',
  }
}

/**
 * Verify and parse NIP-38 Iris Games presence events, ignoring forged, expired, cleared or malformed entries.
 */
export function parsePresenceEvents(
  events: readonly Event[],
  nowSec = Math.floor(Date.now() / 1000),
): Map<string, FriendPresence> {
  const latest = new Map<string, Event>()
  for (const event of events) {
    if (
      !event ||
      event.kind !== PRESENCE_KIND ||
      !isHexPubkey(event.pubkey) ||
      typeof event.content !== 'string' ||
      event.content.length > 160 ||
      !Array.isArray(event.tags) ||
      event.tags.length > 16 ||
      !Number.isSafeInteger(event.created_at) ||
      event.created_at < 0 ||
      event.created_at > nowSec + 120
    ) {
      continue
    }
    if (singleTag(event.tags, 'd') !== PRESENCE_D_TAG) continue
    if (!verifyEvent(event)) continue
    const prev = latest.get(event.pubkey)
    if (
      !prev ||
      event.created_at > prev.created_at ||
      (event.created_at === prev.created_at && event.id < prev.id)
    ) {
      latest.set(event.pubkey, event)
    }
  }

  const out = new Map<string, FriendPresence>()
  for (const [pubkey, event] of latest) {
    const content = cleanLabel(event.content, 80)
    if (!content) continue
    const expRaw = singleTag(event.tags, 'expiration')
    const exp = expRaw ? Number(expRaw) : NaN
    let expiresAt: number
    if (Number.isFinite(exp)) {
      if (exp <= nowSec) continue
      expiresAt = Math.min(exp, event.created_at + PRESENCE_TTL_SEC * 3)
    } else {
      if (event.created_at < nowSec - PRESENCE_TTL_SEC * 2) continue
      expiresAt = event.created_at + PRESENCE_TTL_SEC * 2
    }
    if (event.created_at < nowSec - PRESENCE_TTL_SEC * 3) continue

    const rawFips = singleTag(event.tags, 'fips')
    const fipsPeer = isFipsPeer(rawFips) ? rawFips : undefined

    const ref = singleTag(event.tags, 'r')
    let listingPath: string | undefined
    let gameKey: string | undefined
    if (ref && ref.startsWith(GAMES_ORIGIN + '/?listing=')) {
      try {
        const parsed = parseListingAddress(new URL(ref).search)
        listingPath = './' + listingQuery(parsed)
        gameKey = `${parsed.author}/${parsed.name}`
      } catch {
        listingPath = undefined
        gameKey = undefined
      }
    }

    if (content.toLowerCase() !== 'online') {
      out.set(pubkey, {
        pubkey,
        status: 'playing',
        gameName: content,
        ...(gameKey ? { gameKey } : {}),
        ...(listingPath ? { listingPath } : {}),
        ...(fipsPeer ? { fipsPeer } : {}),
        updatedAt: event.created_at,
        expiresAt,
      })
    } else {
      out.set(pubkey, {
        pubkey,
        status: 'online',
        ...(fipsPeer ? { fipsPeer } : {}),
        updatedAt: event.created_at,
        expiresAt,
      })
    }
  }
  return out
}

export async function publishPresence(
  signer: PresenceSigner,
  input: { mode: 'clear' | 'online' | 'playing'; game?: PresenceGame | null; fipsPeer?: string | null; nowSec?: number },
  relays: readonly string[] = directoryRelays,
  onSigned?: (event: Event) => void,
): Promise<boolean> {
  const draft = buildPresenceEvent(input)
  const signed = await signer.signEvent(draft)
  if (!signed || signed.pubkey !== signer.pubkey || !verifyEvent(signed)) return false
  onSigned?.(signed)
  const pool = new SimplePool({ enableReconnect: false })
  try {
    const results = await Promise.allSettled(pool.publish([...relays], signed))
    return results.some((r) => r.status === 'fulfilled')
  } finally {
    pool.destroy()
  }
}

export async function fetchFriendsPresence(
  pubkeys: readonly string[],
  signal: AbortSignal,
  relays: readonly string[] = directoryRelays,
): Promise<Map<string, FriendPresence>> {
  signal.throwIfAborted()
  const authors = [...new Set(pubkeys.filter(isHexPubkey))].slice(0, 64)
  if (!authors.length) return new Map()
  const pool = new SimplePool({ enableReconnect: false })
  const events: Event[] = []
  const wanted = new Set(authors)
  let budget = authors.length * 4
  pool.verifyEvent = (e) => {
    if (
      --budget < 0 ||
      e.kind !== PRESENCE_KIND ||
      !wanted.has(e.pubkey) ||
      typeof e.content !== 'string' ||
      e.content.length > 160 ||
      !Array.isArray(e.tags) ||
      e.tags.length > 16
    )
      return false
    return verifyEvent(e)
  }
  const abort = AbortSignal.any([signal, AbortSignal.timeout(3500)])
  let sub: ReturnType<InstanceType<typeof SimplePool>['subscribe']> | undefined
  try {
    await new Promise<void>((resolve) => {
      const done = () => resolve()
      abort.addEventListener('abort', done, { once: true })
      sub = pool.subscribe(
        [...relays],
        { kinds: [PRESENCE_KIND], authors, '#d': [PRESENCE_D_TAG], limit: authors.length },
        {
          abort,
          maxWait: 2500,
          onevent(event) {
            events.push(event)
          },
          oneose: done,
          onclose: done,
        },
      )
    })
  } finally {
    await sub?.close()
    await Promise.resolve()
    pool.destroy()
  }
  signal.throwIfAborted()
  return parsePresenceEvents(events)
}

/**
 * Resolve a non-interactive signer for the already-signed-in browser account (never opens login UI).
 */
export async function resolveBrowserPresenceSigner(
  expectedPubkey?: string | null,
): Promise<PresenceSigner | undefined> {
  if (expectedPubkey && !isHexPubkey(expectedPubkey)) expectedPubkey = null
  const ext = (
    globalThis as typeof globalThis & {
      nostr?: { getPublicKey?: () => Promise<string>; signEvent?: (draft: EventTemplate) => Promise<Event> }
    }
  ).nostr
  try {
    const { iris, restore, supported } = await import('./accounts.ts')
    if (supported) {
      const selected = iris.readSelection()
      if (selected?.kind === 'shared') {
        const account = await restore(AbortSignal.timeout(2000))
        if (account && (!expectedPubkey || account.pubkey === expectedPubkey)) {
          const pubkey = account.pubkey
          if (account.method === 'extension' && typeof ext?.signEvent === 'function') {
            return {
              pubkey,
              signEvent: (draft) => ext.signEvent!(draft),
            }
          }
          const client = iris.getClient()
          return {
            pubkey,
            signEvent: (draft) => client.signEvent(pubkey, draft),
          }
        }
      }
    }
  } catch {
    /* Shared login optional. */
  }
  if (typeof ext?.getPublicKey === 'function' && typeof ext?.signEvent === 'function') {
    try {
      const pubkey = await ext.getPublicKey()
      if (isHexPubkey(pubkey) && (!expectedPubkey || pubkey === expectedPubkey)) {
        return {
          pubkey,
          signEvent: (draft) => ext.signEvent!(draft),
        }
      }
    } catch {
      /* Extension unavailable or declined. */
    }
  }
  return undefined
}

export const resolveBrowserSigner = resolveBrowserPresenceSigner

export interface PresenceController {
  sync: () => Promise<void>
  stop: () => void
}

export function createPresenceController(options: {
  resolveSigner: () => Promise<PresenceSigner | undefined>
  game?: () => PresenceGame | null
  fipsPeer?: () => string | null
  onSigned?: (event: Event) => void
  storage?: HistoryStorage
  relays?: readonly string[]
}): PresenceController {
  let stopped = false
  let published = false
  let lastKey = ''
  let lastSentAt = 0
  let lastCreatedAt = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let inflight = false
  let resyncRequested = false

  function nextTimestampSec(): number {
    const next = Math.max(Math.floor(Date.now() / 1000), lastCreatedAt + 1)
    lastCreatedAt = next
    return next
  }

  function clearTimer() {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  function schedule() {
    clearTimer()
    if (stopped || (typeof document !== 'undefined' && document.hidden)) return
    const settings = readGamesSettings(options.storage)
    if (!settings.showPresence) return
    timer = setTimeout(() => {
      timer = undefined
      void sync()
    }, PRESENCE_HEARTBEAT_MS)
  }

  async function clearIfNeeded() {
    if (!published) return
    published = false
    lastKey = ''
    try {
      const signer = await options.resolveSigner()
      if (signer) await publishPresence(signer, { mode: 'clear', nowSec: nextTimestampSec() }, options.relays)
    } catch {
      /* Best-effort clear. */
    }
  }

  async function sync() {
    if (stopped) return
    if (inflight) {
      resyncRequested = true
      return
    }
    const settings = readGamesSettings(options.storage)
    if (!settings.showPresence) {
      clearTimer()
      await clearIfNeeded()
      return
    }
    if (typeof document !== 'undefined' && document.hidden) {
      clearTimer()
      return
    }
    const activeGame = settings.showPlaying ? (options.game?.() ?? null) : null
    const rawFips = options.fipsPeer?.() ?? null
    const fipsPeer = isFipsPeer(rawFips) ? rawFips : null
    const mode: 'online' | 'playing' = activeGame ? 'playing' : 'online'
    const key =
      (mode === 'playing' && activeGame
        ? `playing:${activeGame.author}/${activeGame.packageName}:${activeGame.name}`
        : 'online') + (fipsPeer ? `|${fipsPeer}` : '')
    const now = Date.now()
    if (published && key === lastKey && now - lastSentAt < PRESENCE_HEARTBEAT_MS - 5000) {
      schedule()
      return
    }
    inflight = true
    try {
      const signer = await options.resolveSigner()
      if (!signer || stopped) return
      const ok = await publishPresence(
        signer,
        { mode, game: activeGame, fipsPeer, nowSec: nextTimestampSec() },
        options.relays,
        options.onSigned,
      )
      if (ok && !stopped) {
        published = true
        lastKey = key
        lastSentAt = Date.now()
      }
    } catch {
      /* Presence publishing is strictly best-effort. */
    } finally {
      inflight = false
      if (resyncRequested && !stopped) {
        resyncRequested = false
        void sync()
      } else {
        schedule()
      }
    }
  }

  const onVisibility = () => {
    if (stopped) return
    if (document.hidden) clearTimer()
    else void sync()
  }

  const onPageHide = () => {
    clearTimer()
    void clearIfNeeded()
  }

  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
  if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide)

  return {
    sync,
    stop() {
      if (stopped) return
      stopped = true
      clearTimer()
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
      if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageHide)
      void clearIfNeeded()
    },
  }
}
