import { SimplePool } from 'nostr-tools/pool'
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type Event, type EventTemplate } from 'nostr-tools/pure'
import { directoryRelays as relays } from '../relays.ts'
import { gameQuery, parseAddress } from '../haps-address.ts'
import {
  isHexPubkey,
  type PublisherRelationship,
  type SessionAccess,
} from '../publisher-trust.ts'
import { formatJoin, type AuthSigner } from './net.ts'

// NIP-78 application-specific replaceable data with NIP-40 expiration (avoids NIP-53 live-stream clients).
export const SESSION_KIND = 30078
export const SESSION_TAG = 'iris-game-session'
export const SESSION_TTL_SEC = 150
export const SESSION_EXPIRY_SEC = 180
export const SESSION_ENDED_EXPIRY_SEC = 60
export const SESSION_HEARTBEAT_MS = 45_000
export const SESSION_PRUNE_MS = 15_000
export const SESSION_MAX_PLAYERS = 9
const MAX_TRACKED_SESSIONS = 200

export type ListedAccess = Exclude<SessionAccess, 'link'>

export type OpenSession = {
  id: string
  host: string
  anonymous: boolean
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
const SECRET_RE = /^[0-9a-f]{32,64}$/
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

export function sessionGameKeyFromSearch(search: string): string | undefined {
  try {
    const addr = parseAddress(search)
    return `${addr.author}/${addr.name}`
  } catch {
    return undefined
  }
}

export function canonicalGameQueryFromSearch(search: string): string | undefined {
  try {
    return gameQuery(parseAddress(search))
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
  if (!FIPS_PEER_RE.test(input.peer)) throw Error('Invalid FIPS peer address.')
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
    let gameKey: string
    try {
      const addr = parseAddress(rawGame)
      canonicalQuery = gameQuery(addr)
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
    const starts = Number.parseInt(singleTag(event.tags, 'starts') ?? '', 10)
    const title = cleanTitle(singleTag(event.tags, 'title') ?? '') || 'Iris Game'
    const anonymous = singleTag(event.tags, 'anon') === '1'
    sessions.push({
      id: `${event.pubkey}:${peer}`,
      host: event.pubkey,
      anonymous,
      gameKey,
      gameQuery: canonicalQuery,
      title,
      access,
      players,
      maxPlayers,
      peer,
      secret,
      joinUrl: './' + canonicalQuery + formatJoin({ kind: 'fips', peer, secret }),
      startedAt: Number.isFinite(starts) && starts > 0 ? starts : event.created_at,
      updatedAt: event.created_at,
    })
  }
  return sessions.sort((a, b) => b.updatedAt - a.updatedAt || a.title.localeCompare(b.title))
}

export function rankOpenSessions(
  sessions: readonly OpenSession[],
  relationship: (pubkey: string) => PublisherRelationship,
): OpenSession[] {
  const visible = sessions.filter((s) => {
    if (s.anonymous) return s.access === 'open'
    const rel = relationship(s.host)
    if (rel.self) return true
    return !rel.muted && !rel.overmuted
  })
  const rank = (s: OpenSession): number => {
    if (s.anonymous) return 3
    const rel = relationship(s.host)
    if (rel.self) return 0
    if (rel.follows) return 1
    if (rel.friendsCount > 0 || (rel.distance !== null && rel.distance <= 2)) return 2
    return 3
  }
  return [...visible].sort(
    (a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt || a.title.localeCompare(b.title),
  )
}

export async function discoverOpenSessions(
  signal: AbortSignal,
  filterGameKey?: string,
): Promise<OpenSession[]> {
  signal.throwIfAborted()
  const nowSec = Math.floor(Date.now() / 1000)
  const pool = new SimplePool({ enableReconnect: false })
  const events: Event[] = []
  const abort = AbortSignal.any([signal, AbortSignal.timeout(4500)])
  let sub: ReturnType<SimplePool['subscribe']> | undefined
  try {
    await new Promise<void>((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        abort.removeEventListener('abort', finish)
        resolve()
      }
      abort.addEventListener('abort', finish, { once: true })
      sub = pool.subscribe(
        relays,
        {
          kinds: [SESSION_KIND],
          '#t': [filterGameKey ? `iris-game:${filterGameKey}` : SESSION_TAG],
          since: nowSec - SESSION_TTL_SEC - 30,
          limit: 60,
        },
        {
          abort,
          maxWait: 3500,
          onevent(event) {
            if (events.length < 120) events.push(event)
            if (events.length === 120) finish()
          },
          oneose: finish,
          onclose: finish,
        },
      )
    })
  } finally {
    await sub?.close()
    pool.destroy()
  }
  signal.throwIfAborted()
  return selectSessions(events, Math.floor(Date.now() / 1000), filterGameKey)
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
  const pool = new SimplePool({ enableReconnect: true })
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

  pool.verifyEvent = (event) => {
    const nowSec = Math.floor(now() / 1000)
    if (!validSessionEventKey(event, nowSec)) return false
    if (event.created_at < nowSec - SESSION_TTL_SEC) return false
    return verifyEvent(event)
  }

  const sub = pool.subscribe(
    targetRelays,
    {
      kinds: [SESSION_KIND],
      '#t': [filterGameKey ? `iris-game:${filterGameKey}` : SESSION_TAG],
      since: startSec - SESSION_TTL_SEC - 30,
      limit: 60,
    },
    {
      maxWait: 3500,
      onevent(event) {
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
        error = ''
        emit(selectSessions([...events.values()], nowSec, filterGameKey), true)
      },
      oneose() {
        if (closed) return
        loading = false
        const nowSec = Math.floor(now() / 1000)
        pruneExpired(nowSec)
        emit(selectSessions([...events.values()], nowSec, filterGameKey), true)
      },
      onclose() {
        if (closed) return
        loading = false
        const nowSec = Math.floor(now() / 1000)
        pruneExpired(nowSec)
        const active = selectSessions([...events.values()], nowSec, filterGameKey)
        error = active.length ? '' : 'Couldn’t load open sessions.'
        emit(active, true)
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
      void Promise.resolve(sub.close())
        .catch(() => {})
        .then(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
        .finally(() => pool.destroy())
    },
  }
}

export class SessionPublisher {
  private input: Omit<SessionAnnouncementInput, 'players' | 'ended' | 'nowSec' | 'anonymous'>
  private signer: AuthSigner
  private anonymous: boolean
  private players = 1
  private timer?: ReturnType<typeof setInterval>
  private debounce?: ReturnType<typeof setTimeout>
  private stopped = false

  constructor(
    input: Omit<SessionAnnouncementInput, 'players' | 'ended' | 'nowSec' | 'anonymous'>,
    signer?: AuthSigner,
  ) {
    this.input = input
    if (signer) {
      this.signer = signer
      this.anonymous = false
    } else {
      if (input.access !== 'open') {
        throw Error('Sign in with Nostr to publish a social-graph session.')
      }
      const sk = generateSecretKey()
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

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    clearInterval(this.timer)
    clearTimeout(this.debounce)
    await this.publish(true).catch(() => {})
  }

  private async publish(ended: boolean): Promise<void> {
    const draft = buildSessionEvent({
      ...this.input,
      players: this.players,
      ended,
      anonymous: this.anonymous,
    })
    const signed = await this.signer.signEvent(draft)
    if (!verifyEvent(signed)) throw Error('Could not sign session announcement.')
    const pool = new SimplePool({ enableReconnect: false })
    try {
      const results = await Promise.allSettled(
        pool.publish(relays, signed).map((p) =>
          Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(Error('Relay timeout')), 4500))]),
        ),
      )
      if (!ended && !results.some((r) => r.status === 'fulfilled')) {
        throw Error('Could not publish open session to relays.')
      }
    } finally {
      pool.destroy()
    }
  }
}
