import { readable } from 'svelte/store'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type Event, type EventTemplate } from 'nostr-tools/pure'
import { directoryRelays as relays } from '../relays.ts'
import { publishPublicNostr, subscribePublicNostr } from '../nostr-bus.ts'
import { encodeJoinToken, gameQuery, parseAddress, playHash, playPath, withHashParam } from '../haps-address.ts'
import { observeSessionPeer } from '../pack.ts'
import { usesPathRoutes } from '../site-links.ts'
import {
  isAuthorVisible,
  isHexPubkey,
  UNKNOWN_FOLLOW_DISTANCE,
  type PublisherRelationship,
  type SessionAccess,
} from '../publisher-trust.ts'
import { type AuthSigner } from './net.ts'

// NIP-78 application-specific replaceable data with NIP-40 expiration (avoids NIP-53 live-stream clients).
export const SESSION_KIND = 30078
export const SESSION_TAG = 'iris-game-session'
export const SESSION_TTL_SEC = 150
export const SESSION_EXPIRY_SEC = 180
export const SESSION_ENDED_EXPIRY_SEC = 60
export const SESSION_HEARTBEAT_MS = 45_000
export const SESSION_PRUNE_MS = 15_000
export const SESSION_MAX_PLAYERS = 64
const MAX_TRACKED_SESSIONS = 200

export type ListedAccess = Exclude<SessionAccess, 'link'>

export type OpenSession = {
  id: string
  host: string
  anonymous: boolean
  gameAuthor: string
  gameKey: string
  gameQuery: string
  title: string
  access: ListedAccess
  players: number
  maxPlayers: number
  peer: string
  secret: string
  joinUrl: string
  startedAt: number
  updatedAt: number
}

export type SessionAnnouncementInput = {
  gameKey: string
  gameQuery: string
  title: string
  access: ListedAccess
  players: number
  maxPlayers?: number
  peer: string
  secret: string
  startedAt: number
  ended?: boolean
  anonymous?: boolean
  nowSec?: number
}

const FIPS_PEER_RE = /^0[23][0-9a-f]{64}$/
const SECRET_RE = /^(?:[0-9a-f]{2}){16,32}$/
const ANON_SK_RE = /^[0-9a-f]{64}$/
const ZERO_ANON_SK = '0'.repeat(64)
const GAME_KEY_RE = /^(?:[0-9a-f]{64}\/[a-z0-9][a-z0-9._-]{0,63}|nhash1[a-z0-9]{16,180})$/

function singleTag(tags: string[][], key: string): string | undefined {
  const hits = tags.filter((t) => t[0] === key)
  return hits.length === 1 && typeof hits[0][1] === 'string' ? hits[0][1] : undefined
}

function cleanTitle(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
}

export function sessionGameKeyFromSearch(search: string, hash = '', pathname = ''): string | undefined {
  try {
    const addr = parseAddress(search, hash, pathname)
    return `${addr.author}/${addr.name}`
  } catch {
    return undefined
  }
}

export function canonicalGameQueryFromSearch(search: string, hash = '', pathname = ''): string | undefined {
  try {
    return gameQuery(parseAddress(search, hash, pathname))
  } catch {
    return undefined
  }
}

export function accessLabel(access: SessionAccess): string {
  if (access === 'open') return 'Open'
  if (access === 'follows') return 'Follows'
  if (access === 'fof') return 'Friends of friends'
  return 'Invite link'
}

export function buildSessionEvent(input: SessionAnnouncementInput): EventTemplate {
  const now = input.nowSec ?? Math.floor(Date.now() / 1000)
  const canonical = canonicalGameQueryFromSearch(input.gameQuery)
  if (!canonical) throw Error('Open sessions require a valid Haps game link.')
  if (!GAME_KEY_RE.test(input.gameKey)) throw Error('Invalid game key.')
  if (!FIPS_PEER_RE.test(input.peer)) throw Error('Invalid host address.')
  if (!SECRET_RE.test(input.secret)) throw Error('Invalid session secret.')
  const maxPlayers = Math.max(2, Math.min(SESSION_MAX_PLAYERS, Math.round(input.maxPlayers ?? SESSION_MAX_PLAYERS)))
  const players = Math.max(1, Math.min(maxPlayers, Math.round(input.players)))
  const title = cleanTitle(input.title) || 'Iris Game'
  const tags: string[][] = [
    ['d', `${SESSION_TAG}:${input.peer}`],
    ['t', SESSION_TAG],
    ['t', `iris-game:${input.gameKey}`],
    ['title', title],
    ['status', input.ended ? 'ended' : 'open'],
    ['access', input.access],
    ['players', String(players), String(maxPlayers)],
    ['game', canonical],
    ['peer', input.peer],
    ['secret', input.secret],
    ['starts', String(Math.floor(input.startedAt))],
    ['expiration', String(now + (input.ended ? SESSION_ENDED_EXPIRY_SEC : SESSION_EXPIRY_SEC))],
  ]
  if (input.anonymous) tags.push(['anon', '1'])
  return {
    kind: SESSION_KIND,
    created_at: now,
    tags,
    content: '',
  }
}

function validSessionEventKey(event: Event, nowSec: number): string | undefined {
  if (
    !event ||
    event.kind !== SESSION_KIND ||
    !isHexPubkey(event.pubkey) ||
    typeof event.content !== 'string' ||
    event.content.length > 256 ||
    !Array.isArray(event.tags) ||
    event.tags.length > 24 ||
    !Number.isSafeInteger(event.created_at) ||
    event.created_at > nowSec + 120
  ) {
    return undefined
  }
  const d = singleTag(event.tags, 'd')
  if (!d || !d.startsWith(`${SESSION_TAG}:`)) return undefined
  return `${event.pubkey}:${d}`
}

function isNewerSessionEvent(event: Event, prev: Event | undefined): boolean {
  return (
    !prev ||
    event.created_at > prev.created_at ||
    (event.created_at === prev.created_at && event.id < prev.id)
  )
}

export function selectSessions(
  events: readonly Event[],
  nowSec = Math.floor(Date.now() / 1000),
  filterGameKey?: string,
): OpenSession[] {
  const latest = new Map<string, Event>()
  for (const event of events) {
    const key = validSessionEventKey(event, nowSec)
    if (!key) continue
    const prev = latest.get(key)
    if (prev && (prev.id === event.id || !isNewerSessionEvent(event, prev))) continue
    if (!verifyEvent(event)) continue
    latest.set(key, event)
  }

  const sessions: OpenSession[] = []
  for (const event of latest.values()) {
    if (event.created_at < nowSec - SESSION_TTL_SEC) continue
    const expTags = event.tags.filter((t) => t[0] === 'expiration')
    if (expTags.length > 1) continue
    if (expTags.length === 1) {
      const expRaw = expTags[0][1]
      if (typeof expRaw !== 'string' || !/^\d+$/.test(expRaw)) continue
      const exp = Number(expRaw)
      if (!Number.isSafeInteger(exp) || exp <= nowSec) continue
    }
    if (singleTag(event.tags, 'status') !== 'open') continue
    if (!event.tags.some((t) => t[0] === 't' && t[1] === SESSION_TAG)) continue
    const access = singleTag(event.tags, 'access')
    if (access !== 'open' && access !== 'follows' && access !== 'fof') continue
    const peer = singleTag(event.tags, 'peer')
    const secret = singleTag(event.tags, 'secret')
    const rawGame = singleTag(event.tags, 'game')
    const d = singleTag(event.tags, 'd')
    if (!peer || !FIPS_PEER_RE.test(peer) || d !== `${SESSION_TAG}:${peer}`) continue
    if (!secret || !SECRET_RE.test(secret)) continue
    if (!rawGame) continue

    let canonicalQuery: string
    let canonicalPlay: string
    let gameKey: string
    let gameAuthor: string
    try {
      const addr = parseAddress(rawGame)
      canonicalQuery = gameQuery(addr)
      canonicalPlay = usesPathRoutes() ? playPath(addr) : './' + playHash(addr)
      gameAuthor = addr.author
      gameKey = `${addr.author}/${addr.name}`
    } catch {
      continue
    }
    if (filterGameKey && gameKey !== filterGameKey) continue

    const playersTag = event.tags.find((t) => t[0] === 'players')
    const players = Math.max(1, Math.min(SESSION_MAX_PLAYERS, Number.parseInt(playersTag?.[1] ?? '1', 10) || 1))
    const maxPlayers = Math.max(
      players,
      Math.min(SESSION_MAX_PLAYERS, Number.parseInt(playersTag?.[2] ?? String(SESSION_MAX_PLAYERS), 10) || SESSION_MAX_PLAYERS),
    )
    const starts = Number(singleTag(event.tags, 'starts'))
    const title = cleanTitle(singleTag(event.tags, 'title') ?? '') || 'Iris Game'
    const anonymous = singleTag(event.tags, 'anon') === '1'
    observeSessionPeer(peer)
    sessions.push({
      id: `${event.pubkey}:${peer}`,
      host: event.pubkey,
      anonymous,
      gameAuthor,
      gameKey,
      gameQuery: canonicalQuery,
      title,
      access,
      players,
      maxPlayers,
      peer,
      secret,
      joinUrl: withHashParam(canonicalPlay, 'join', encodeJoinToken(peer, secret)),
      startedAt: Number.isSafeInteger(starts) && starts > 0 && starts <= event.created_at ? starts : event.created_at,
      updatedAt: event.created_at,
    })
  }
  return sessions.sort((a, b) => b.startedAt - a.startedAt || a.title.localeCompare(b.title))
}

export interface RankOpenSessionsOptions {
  /** Private local favorites (e.g. friends saved on-device without a public follow). */
  isFavorite?: (pubkey: string) => boolean
}

function sessionSocialTier(session: OpenSession, rel: PublisherRelationship | undefined, favorite: boolean): number {
  if (session.anonymous || !rel) return 2 + UNKNOWN_FOLLOW_DISTANCE + 1
  if (rel.self) return 0
  if (favorite) return 1
  if (rel.isRoot) return 2
  if (rel.follows || rel.distance === 1) return 3
  if (rel.friendsCount > 0 || rel.distance === 2) return 4
  if (
    rel.distance !== null &&
    Number.isFinite(rel.distance) &&
    rel.distance >= 0 &&
    rel.distance < UNKNOWN_FOLLOW_DISTANCE
  ) {
    return 2 + rel.distance
  }
  return 2 + UNKNOWN_FOLLOW_DISTANCE
}

export function rankOpenSessions(
  sessions: readonly OpenSession[],
  relationship: (pubkey: string) => PublisherRelationship,
  options?: RankOpenSessionsOptions,
): OpenSession[] {
  const scored: Array<{
    session: OpenSession
    gameInGraph: boolean
    tier: number
    follows: number
    friendsCount: number
  }> = []
  for (const session of sessions) {
    if (session.anonymous && session.access !== 'open') continue
    const host = session.anonymous ? undefined : relationship(session.host)
    if (host && !host.self && (host.muted || host.overmuted)) continue
    const favorite = Boolean(host && options?.isFavorite?.(session.host))
    scored.push({
      session,
      // Use the canonical game's publisher even when the host is a guest.
      gameInGraph: isAuthorVisible(relationship(session.gameAuthor)),
      tier: sessionSocialTier(session, host, favorite),
      follows: host?.follows ? 0 : 1,
      friendsCount: Math.max(0, host?.friendsCount ?? 0),
    })
  }
  return scored
    .sort(
      (a, b) =>
        Number(b.gameInGraph) - Number(a.gameInGraph) ||
        a.tier - b.tier ||
        a.follows - b.follows ||
        b.friendsCount - a.friendsCount ||
        // Heartbeats keep rooms alive without moving them under the pointer.
        b.session.startedAt - a.session.startedAt ||
        a.session.title.localeCompare(b.session.title) ||
        a.session.id.localeCompare(b.session.id),
    )
    .map((entry) => entry.session)
}

export type OpenSessionsState = {
  loading: boolean
  error: string
}

export type SubscribeOpenSessionsOptions = {
  relays?: readonly string[]
  pruneMs?: number
  now?: () => number
}

function sessionSignature(sessions: readonly OpenSession[]): string {
  return sessions
    .map((s) => `${s.id}:${s.updatedAt}:${s.players}/${s.maxPlayers}:${s.access}:${s.title}`)
    .join('|')
}

const cachedSessionEvents = new Map<string, Event>()

function pruneSessionMap(map: Map<string, Event>, nowSec: number): void {
  const cutoff = nowSec - SESSION_TTL_SEC
  for (const [key, ev] of map) {
    if (ev.created_at < cutoff) map.delete(key)
  }
}

function recordCachedSessionEvent(key: string, event: Event, nowSec: number): void {
  const prev = cachedSessionEvents.get(key)
  if (prev && (prev.id === event.id || !isNewerSessionEvent(event, prev))) return
  if (!prev && cachedSessionEvents.size >= MAX_TRACKED_SESSIONS) {
    pruneSessionMap(cachedSessionEvents, nowSec)
    if (cachedSessionEvents.size >= MAX_TRACKED_SESSIONS) {
      let oldestKey: string | undefined
      let oldestAt = Infinity
      for (const [k, ev] of cachedSessionEvents) {
        if (ev.created_at < oldestAt) {
          oldestAt = ev.created_at
          oldestKey = k
        }
      }
      if (!oldestKey || event.created_at < oldestAt) return
      cachedSessionEvents.delete(oldestKey)
    }
  }
  cachedSessionEvents.set(key, event)
  refreshHosts?.()
}

export function getCachedOpenSessions(filterGameKey?: string, nowSec = Math.floor(Date.now() / 1000)): OpenSession[] {
  pruneSessionMap(cachedSessionEvents, nowSec)
  return selectSessions([...cachedSessionEvents.values()], nowSec, filterGameKey)
}

// Display only. A public room never supplies private chat or call credentials.
let refreshHosts: (() => void) | undefined
export const sessionHosts = readable<ReadonlySet<string>>(new Set(), (set) => {
  let previous: Set<string> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const refresh = () => {
    const hosts = new Set<string>()
    for (const room of getCachedOpenSessions()) {
      if (!room.anonymous && room.players < room.maxPlayers) hosts.add(room.host)
    }
    if (!previous || previous.size !== hosts.size || [...hosts].some((key) => !previous?.has(key))) {
      previous = hosts
      set(hosts)
    }
    if (hosts.size && !timer) {
      timer = setTimeout(() => {
        timer = undefined
        refresh()
      }, SESSION_PRUNE_MS)
    }
  }
  refreshHosts = refresh
  refresh()
  return () => {
    clearTimeout(timer)
    refreshHosts = undefined
  }
})

export function subscribeOpenSessions(
  onUpdate: (sessions: OpenSession[], state: OpenSessionsState) => void,
  filterGameKey?: string,
  options?: SubscribeOpenSessionsOptions,
): { close: () => void } {
  const now = options?.now ?? Date.now
  const pruneMs = options?.pruneMs ?? SESSION_PRUNE_MS
  const targetRelays = options?.relays ? [...options.relays] : relays
  if (!targetRelays.length) {
    onUpdate([], { loading: false, error: 'Couldn’t load open sessions.' })
    return { close() {} }
  }

  const startSec = Math.floor(now() / 1000)
  const events = new Map<string, Event>()
  let loading = true
  let error = ''
  let closed = false
  let lastSig: string | undefined

  const pruneExpired = (nowSec: number) => {
    const cutoff = nowSec - SESSION_TTL_SEC
    for (const [key, ev] of events) {
      if (ev.created_at < cutoff) events.delete(key)
    }
  }

  const emit = (active: OpenSession[], force: boolean) => {
    if (closed) return
    const sig = sessionSignature(active)
    if (!force && sig === lastSig) return
    lastSig = sig
    onUpdate(active, { loading, error })
  }

  const sub = subscribePublicNostr(
    [
      {
        kinds: [SESSION_KIND],
        '#t': [filterGameKey ? `iris-game:${filterGameKey}` : SESSION_TAG],
        since: startSec - SESSION_TTL_SEC - 30,
        limit: 60,
      },
    ],
    {
      onEvent(event) {
        if (closed) return
        const nowSec = Math.floor(now() / 1000)
        const key = validSessionEventKey(event, nowSec)
        if (!key) return
        if (event.created_at < nowSec - SESSION_TTL_SEC) return
        const prev = events.get(key)
        if (prev && (prev.id === event.id || !isNewerSessionEvent(event, prev))) return
        if (!verifyEvent(event)) return
        if (!prev && events.size >= MAX_TRACKED_SESSIONS) {
          pruneExpired(nowSec)
          if (events.size >= MAX_TRACKED_SESSIONS) {
            let oldestKey: string | undefined
            let oldestAt = Infinity
            for (const [k, ev] of events) {
              if (ev.created_at < oldestAt) {
                oldestAt = ev.created_at
                oldestKey = k
              }
            }
            if (!oldestKey || event.created_at < oldestAt) return
            events.delete(oldestKey)
          }
        }
        events.set(key, event)
        if (!options?.relays) recordCachedSessionEvent(key, event, nowSec)
        error = ''
        emit(selectSessions([...events.values()], nowSec, filterGameKey), true)
      },
      onEose({ anySourceCompleted }) {
        if (closed) return
        loading = false
        const nowSec = Math.floor(now() / 1000)
        pruneExpired(nowSec)
        const active = selectSessions([...events.values()], nowSec, filterGameKey)
        error = active.length || anySourceCompleted ? '' : 'Couldn’t load open sessions.'
        emit(active, true)
      },
    },
    {
      relays: targetRelays,
      includeIndex: false,
      includeP2P: true,
      deadline: Date.now() + 3500,
      beforeVerify(event) {
        const nowSec = Math.floor(now() / 1000)
        if (!validSessionEventKey(event as Event, nowSec)) return false
        if (event.created_at < nowSec - SESSION_TTL_SEC) return false
        return true
      },
    },
  )

  const pruneTimer = setInterval(() => {
    if (closed) return
    const nowSec = Math.floor(now() / 1000)
    pruneExpired(nowSec)
    emit(selectSessions([...events.values()], nowSec, filterGameKey), false)
  }, pruneMs)

  return {
    close() {
      if (closed) return
      closed = true
      clearInterval(pruneTimer)
      sub.close()
    },
  }
}

export class SessionPublisher {
  private input: Omit<SessionAnnouncementInput, 'players' | 'ended' | 'nowSec' | 'anonymous'>
  private signer: AuthSigner
  private anonymous: boolean
  private anonSecretKey?: string
  private players = 1
  private timer?: ReturnType<typeof setInterval>
  private debounce?: ReturnType<typeof setTimeout>
  private stopped = false

  constructor(
    input: Omit<SessionAnnouncementInput, 'players' | 'ended' | 'nowSec' | 'anonymous'>,
    signer?: AuthSigner,
    options?: { anonSecretKey?: string },
  ) {
    this.input = input
    if (signer) {
      this.signer = signer
      this.anonymous = false
    } else {
      if (input.access !== 'open') {
        throw Error('Sign in to host a follows or friends-of-friends session.')
      }
      let sk: Uint8Array | undefined
      if (options?.anonSecretKey && ANON_SK_RE.test(options.anonSecretKey) && options.anonSecretKey !== ZERO_ANON_SK) {
        try {
          const candidate = hexToBytes(options.anonSecretKey)
          getPublicKey(candidate)
          sk = candidate
        } catch {
          sk = undefined
        }
      }
      if (!sk) sk = generateSecretKey()
      this.anonSecretKey = bytesToHex(sk)
      this.signer = {
        pubkey: getPublicKey(sk),
        signEvent: (draft) => finalizeEvent(draft, sk),
      }
      this.anonymous = true
    }
  }

  get hostPubkey() {
    return this.signer.pubkey
  }

  get anonSecretKeyHex(): string | undefined {
    return this.anonSecretKey
  }

  async start(): Promise<void> {
    await this.publish(false)
    this.timer = setInterval(() => {
      if (!this.stopped) void this.publish(false).catch(() => {})
    }, SESSION_HEARTBEAT_MS)
  }

  setPlayers(count: number) {
    const clamped = Math.max(1, Math.min(SESSION_MAX_PLAYERS, Math.round(count)))
    if (clamped === this.players || this.stopped) return
    this.players = clamped
    clearTimeout(this.debounce)
    this.debounce = setTimeout(() => {
      if (!this.stopped) void this.publish(false).catch(() => {})
    }, 500)
  }

  setMaxPlayers(maxPlayers: number) {
    const clamped = Math.max(2, Math.min(SESSION_MAX_PLAYERS, Math.round(maxPlayers)))
    if (clamped === this.input.maxPlayers || this.stopped) return
    this.input = { ...this.input, maxPlayers: clamped }
    clearTimeout(this.debounce)
    this.debounce = setTimeout(() => {
      if (!this.stopped) void this.publish(false).catch(() => {})
    }, 500)
  }

  detach(): void {
    if (this.stopped) return
    this.stopped = true
    clearInterval(this.timer)
    clearTimeout(this.debounce)
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    clearInterval(this.timer)
    clearTimeout(this.debounce)
    await this.publish(true).catch(() => {})
  }

  private lastCreatedAt = 0

  private async publish(ended: boolean): Promise<void> {
    const nowSec = Math.max(Math.floor(Date.now() / 1000), this.lastCreatedAt + 1)
    this.lastCreatedAt = nowSec
    const draft = buildSessionEvent({
      ...this.input,
      players: this.players,
      ended,
      anonymous: this.anonymous,
      nowSec,
    })
    const signed = await this.signer.signEvent(draft)
    if (!verifyEvent(signed)) throw Error('Could not sign session announcement.')
    const pub = await publishPublicNostr(signed, { relays, includeP2P: true })
    if (!ended && !pub.accepted) {
      throw Error('Could not publish open session to relays.')
    }
  }
}
