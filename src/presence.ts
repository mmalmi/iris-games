import { finalizeEvent, generateSecretKey, getEventHash, getPublicKey, verifyEvent, type Event, type EventTemplate } from 'nostr-tools/pure'
import * as nip44 from 'nostr-tools/nip44'
import { listingHash, listingPath as buildListingPath } from './haps-address.ts'
import { usesPathRoutes } from './site-links.ts'
import { isHexPubkey } from './publisher-trust.ts'
import { directoryRelays } from './relays.ts'
import { readGamesSettings, type HistoryStorage } from './playtime.ts'
import { publishPublicNostr, queryPublicNostr, subscribePublicNostr } from './nostr-bus.ts'

export const GAMES_ORIGIN = 'https://games.iris.to'
export const PRESENCE_KIND = 30315
export const PRESENCE_D_TAG = 'p'
export const PRESENCE_TTL_SEC = 180
export const PRESENCE_HEARTBEAT_MS = 90_000

export const FRIEND_WRAP_KIND = 1059
export const FRIEND_SEAL_KIND = 13
export const FRIEND_SIGNAL_KIND = 24279
export const FRIEND_SIGNAL_APP = 'iris-games'
export const FRIEND_WRAP_TTL_SEC = 30 * 24 * 3600
export const FRIEND_WRAP_JITTER_SEC = 48 * 3600

const MAX_PRESENCE_CIPHERTEXT = 4096
const MAX_WRAP_CIPHERTEXT = 16_384
const FIPS_PEER_RE = /^0[23][0-9a-f]{64}$/
const PACKAGE_NAME_RE = /^[a-z0-9_-]{1,100}$/

export function isFipsPeer(value: unknown): value is string {
  return typeof value === 'string' && FIPS_PEER_RE.test(value)
}

export function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}

export function isValidSecretKeyHex(value: unknown): value is string {
  if (!isHexPubkey(value)) return false
  try {
    getPublicKey(hexToBytes(value))
    return true
  } catch {
    return false
  }
}

export function isValidCurvePubkeyHex(value: unknown): value is string {
  if (!isHexPubkey(value)) return false
  try {
    // Validate that x-only pubkey lifts onto secp256k1 via ECDH with scalar 1.
    const one = new Uint8Array(32)
    one[31] = 1
    nip44.v2.utils.getConversationKey(one, value)
    return true
  } catch {
    return false
  }
}

export interface PresenceChannel {
  /** Private secp256k1 key that signs encrypted heartbeats (never shared). */
  channelSk: string
  /** Opaque x-only pubkey derived from channelSk (shared with accepted friends). */
  channelPk: string
  /** Symmetric/ECDH read key shared only with accepted friends. */
  readSk: string
  /** Monotonically increasing rotation counter. */
  epoch: number
}

export interface FriendPresenceGrant {
  /** Friend's real Nostr pubkey (authenticated by NIP-59 seal). */
  pubkey: string
  /** Friend's opaque presence channel pubkey. */
  channelPk: string
  /** Friend's shared read secret key. */
  readSk: string
  /** Monotonically increasing rotation counter. */
  epoch: number
}

export type FriendSignal =
  | { v: 1; app: 'iris-games'; type: 'friend_request' }
  | {
      v: 1
      app: 'iris-games'
      type: 'presence_grant'
      channelPk: string
      readSk: string
      epoch: number
    }

export interface OpenedFriendWrap {
  wrapId: string
  sender: string
  createdAt: number
  signal: FriendSignal
}

export interface PresenceGame {
  /** Local scheduling hint only. Never included in the encrypted payload. */
  multiplayer?: boolean
  author: string
  packageName: string
  name: string
}

export interface PresenceSigner {
  pubkey: string
  /** True when backed by a NIP-07 browser extension that may prompt on sign/encrypt. */
  interactive?: boolean
  signEvent: (draft: EventTemplate) => Promise<Event> | Event
  nip44?: {
    encrypt: (pubkey: string, plaintext: string) => Promise<string>
    decrypt: (pubkey: string, ciphertext: string) => Promise<string>
  }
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

export type DecryptedPresenceResult =
  | { kind: 'presence'; presence: FriendPresence }
  | { kind: 'clear'; pubkey: string; updatedAt: number }

export function isValidPresenceChannel(value: unknown): value is PresenceChannel {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const ch = value as Record<string, unknown>
  if (
    !isValidSecretKeyHex(ch.channelSk) ||
    !isHexPubkey(ch.channelPk) ||
    !isValidSecretKeyHex(ch.readSk) ||
    typeof ch.epoch !== 'number' ||
    !Number.isSafeInteger(ch.epoch) ||
    ch.epoch < 1
  ) {
    return false
  }
  try {
    return getPublicKey(hexToBytes(ch.channelSk)) === ch.channelPk
  } catch {
    return false
  }
}

export function isValidFriendGrant(value: unknown): value is FriendPresenceGrant {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const g = value as Record<string, unknown>
  return (
    isHexPubkey(g.pubkey) &&
    isValidCurvePubkeyHex(g.channelPk) &&
    isValidSecretKeyHex(g.readSk) &&
    typeof g.epoch === 'number' &&
    Number.isSafeInteger(g.epoch) &&
    g.epoch >= 1
  )
}

export function generatePresenceChannel(
  prevEpoch = 0,
  nowSec = Math.floor(Date.now() / 1000),
): PresenceChannel {
  const channelSkBytes = generateSecretKey()
  const readSkBytes = generateSecretKey()
  return {
    channelSk: bytesToHex(channelSkBytes),
    channelPk: getPublicKey(channelSkBytes),
    readSk: bytesToHex(readSkBytes),
    epoch: Math.max(prevEpoch + 1, nowSec, 1),
  }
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
  const hits = tags.filter((t) => Array.isArray(t) && t[0] === key)
  return hits.length === 1 && typeof hits[0][1] === 'string' ? hits[0][1] : undefined
}

function randomJitterSec(maxSec: number): number {
  if (maxSec <= 0) return 0
  const buf = new Uint32Array(1)
  crypto.getRandomValues(buf)
  return buf[0] % maxSec
}

/**
 * Build and locally sign an encrypted friends-only presence heartbeat (`kind: 30315`, `d: "p"`).
 * Signed by `channel.channelSk` (unlinkable to the user's real pubkey; zero signer prompts),
 * encrypted with ECDH(`readSk`, `channelPk`) so only friends holding `readSk` can read it
 * and no friend can forge events as `channelPk`.
 */
export function buildEncryptedPresenceEvent(
  channel: PresenceChannel,
  input: {
    mode: 'clear' | 'online' | 'playing'
    game?: PresenceGame | null
    fipsPeer?: string | null
    nowSec?: number
  },
): Event {
  if (!isValidPresenceChannel(channel)) {
    throw new Error('Invalid presence channel.')
  }
  const now = input.nowSec ?? Math.floor(Date.now() / 1000)
  const sk = hexToBytes(channel.channelSk)

  if (input.mode === 'clear') {
    return finalizeEvent(
      {
        kind: PRESENCE_KIND,
        created_at: now,
        tags: [
          ['d', PRESENCE_D_TAG],
          ['expiration', String(now + 60)],
        ],
        content: '',
      },
      sk,
    )
  }

  const exp = now + PRESENCE_TTL_SEC
  const payload: {
    v: 1
    status: 'online' | 'playing'
    game?: { author: string; packageName: string; name: string }
    fips?: string
    exp: number
  } = {
    v: 1,
    status: 'online',
    exp,
  }

  if (
    input.mode === 'playing' &&
    input.game &&
    isHexPubkey(input.game.author) &&
    PACKAGE_NAME_RE.test(input.game.packageName)
  ) {
    const title = cleanLabel(input.game.name, 80)
    if (title) {
      payload.status = 'playing'
      payload.game = {
        author: input.game.author,
        packageName: input.game.packageName,
        name: title,
      }
    }
  }

  if (isFipsPeer(input.fipsPeer)) {
    payload.fips = input.fipsPeer
  }

  const convKey = nip44.v2.utils.getConversationKey(hexToBytes(channel.readSk), channel.channelPk)
  const encrypted = nip44.v2.encrypt(JSON.stringify(payload), convKey)
  return finalizeEvent(
    {
      kind: PRESENCE_KIND,
      created_at: now,
      tags: [
        ['d', PRESENCE_D_TAG],
        ['expiration', String(exp)],
      ],
      content: encrypted,
    },
    sk,
  )
}

/**
 * Verify and decrypt a single encrypted presence event against a friend's authenticated grant.
 */
export function decryptPresenceEvent(
  grant: FriendPresenceGrant,
  event: Event,
  nowSec = Math.floor(Date.now() / 1000),
): DecryptedPresenceResult | null {
  if (
    !event ||
    event.kind !== PRESENCE_KIND ||
    event.pubkey !== grant.channelPk ||
    typeof event.content !== 'string' ||
    event.content.length > MAX_PRESENCE_CIPHERTEXT ||
    !Array.isArray(event.tags) ||
    event.tags.length > 8 ||
    !Number.isSafeInteger(event.created_at) ||
    event.created_at < 0 ||
    event.created_at > nowSec + 120
  ) {
    return null
  }
  if (singleTag(event.tags, 'd') !== PRESENCE_D_TAG) return null
  if (!verifyEvent(event)) return null

  if (event.content === '') {
    return { kind: 'clear', pubkey: grant.pubkey, updatedAt: event.created_at }
  }

  if (event.created_at < nowSec - PRESENCE_TTL_SEC * 3) return null

  const outerExpRaw = singleTag(event.tags, 'expiration')
  const outerExp = outerExpRaw ? Number(outerExpRaw) : NaN
  if (Number.isFinite(outerExp) && outerExp <= nowSec) return null

  let parsed: unknown
  try {
    const convKey = nip44.v2.utils.getConversationKey(hexToBytes(grant.readSk), grant.channelPk)
    parsed = JSON.parse(nip44.v2.decrypt(event.content, convKey))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const data = parsed as Record<string, unknown>
  if (data.v !== 1 || (data.status !== 'online' && data.status !== 'playing')) return null
  if (typeof data.exp !== 'number' || !Number.isSafeInteger(data.exp) || data.exp <= nowSec) return null

  let expiresAt = Math.min(data.exp, event.created_at + PRESENCE_TTL_SEC * 3)
  if (Number.isFinite(outerExp)) expiresAt = Math.min(expiresAt, outerExp)
  if (expiresAt <= nowSec) return null

  const fipsPeer = isFipsPeer(data.fips) ? data.fips : undefined

  if (data.status === 'playing' && data.game && typeof data.game === 'object' && !Array.isArray(data.game)) {
    const rawGame = data.game as Record<string, unknown>
    const author = typeof rawGame.author === 'string' && isHexPubkey(rawGame.author) ? rawGame.author : ''
    const packageName =
      typeof rawGame.packageName === 'string' && PACKAGE_NAME_RE.test(rawGame.packageName)
        ? rawGame.packageName
        : ''
    const gameName = cleanLabel(rawGame.name, 80)
    if (author && packageName && gameName) {
      let listingPath: string | undefined
      try {
        const addr = { author, name: packageName }
        listingPath = usesPathRoutes() ? buildListingPath(addr) : './' + listingHash(addr)
      } catch {
        listingPath = undefined
      }
      return {
        kind: 'presence',
        presence: {
          pubkey: grant.pubkey,
          status: 'playing',
          gameName,
          gameKey: `${author}/${packageName}`,
          ...(listingPath ? { listingPath } : {}),
          ...(fipsPeer ? { fipsPeer } : {}),
          updatedAt: event.created_at,
          expiresAt,
        },
      }
    }
  }

  return {
    kind: 'presence',
    presence: {
      pubkey: grant.pubkey,
      status: 'online',
      ...(fipsPeer ? { fipsPeer } : {}),
      updatedAt: event.created_at,
      expiresAt,
    },
  }
}

/**
 * Deduplicate and decrypt encrypted presence events for a map of `channelPk -> grant`.
 */
export function parseEncryptedPresenceEvents(
  grantsByChannelPk: ReadonlyMap<string, FriendPresenceGrant>,
  events: readonly Event[],
  nowSec = Math.floor(Date.now() / 1000),
): { online: Map<string, FriendPresence>; cleared: Map<string, number> } {
  const latest = new Map<string, Event>()
  for (const event of events) {
    if (
      !event ||
      event.kind !== PRESENCE_KIND ||
      !grantsByChannelPk.has(event.pubkey) ||
      typeof event.content !== 'string' ||
      event.content.length > MAX_PRESENCE_CIPHERTEXT ||
      !Array.isArray(event.tags) ||
      event.tags.length > 8 ||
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

  const online = new Map<string, FriendPresence>()
  const cleared = new Map<string, number>()
  for (const [channelPk, event] of latest) {
    const grant = grantsByChannelPk.get(channelPk)
    if (!grant) continue
    const result = decryptPresenceEvent(grant, event, nowSec)
    if (!result) continue
    if (result.kind === 'clear') {
      cleared.set(result.pubkey, result.updatedAt)
    } else {
      online.set(result.presence.pubkey, result.presence)
    }
  }
  return { online, cleared }
}

function parseFriendSignal(raw: unknown): FriendSignal | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const data = raw as Record<string, unknown>
  if (data.v !== 1 || data.app !== FRIEND_SIGNAL_APP) return null
  if (data.type === 'friend_request') {
    return { v: 1, app: 'iris-games', type: 'friend_request' }
  }
  if (data.type === 'presence_grant') {
    if (
      !isValidCurvePubkeyHex(data.channelPk) ||
      !isValidSecretKeyHex(data.readSk) ||
      typeof data.epoch !== 'number' ||
      !Number.isSafeInteger(data.epoch) ||
      data.epoch < 1
    ) {
      return null
    }
    return {
      v: 1,
      app: 'iris-games',
      type: 'presence_grant',
      channelPk: data.channelPk,
      readSk: data.readSk,
      epoch: data.epoch,
    }
  }
  return null
}

/**
 * Wrap a private Iris Games friend request or presence grant in a NIP-59 gift wrap (`kind: 1059`).
 */
export async function buildFriendWrap(
  signer: PresenceSigner,
  recipientPubkey: string,
  signal: FriendSignal,
  options?: {
    nowSec?: number
    sealJitterSec?: number
    wrapJitterSec?: number
    wrapSecretKey?: Uint8Array
  },
): Promise<Event> {
  if (!signer.nip44) throw new Error('Account signer does not support private encryption.')
  if (!isHexPubkey(recipientPubkey) || recipientPubkey === signer.pubkey) {
    throw new Error('Invalid recipient.')
  }
  const validated = parseFriendSignal(signal)
  if (!validated) throw new Error('Invalid friend signal.')

  const now = options?.nowSec ?? Math.floor(Date.now() / 1000)
  const rumorBase = {
    kind: FRIEND_SIGNAL_KIND,
    pubkey: signer.pubkey,
    created_at: now,
    tags: [['p', recipientPubkey]],
    content: JSON.stringify(validated),
  }
  const rumor = { ...rumorBase, id: getEventHash(rumorBase) }
  const encryptedRumor = await signer.nip44.encrypt(recipientPubkey, JSON.stringify(rumor))

  const sealJitter = options?.sealJitterSec ?? randomJitterSec(FRIEND_WRAP_JITTER_SEC)
  const seal = await signer.signEvent({
    kind: FRIEND_SEAL_KIND,
    created_at: Math.max(0, now - sealJitter),
    tags: [],
    content: encryptedRumor,
  })
  if (
    !seal ||
    seal.kind !== FRIEND_SEAL_KIND ||
    seal.pubkey !== signer.pubkey ||
    seal.tags.length !== 0 ||
    !verifyEvent(seal)
  ) {
    throw new Error('Couldn’t sign encrypted friend message.')
  }

  const wrapSk = options?.wrapSecretKey ?? generateSecretKey()
  const wrapConv = nip44.v2.utils.getConversationKey(wrapSk, recipientPubkey)
  const wrapContent = nip44.v2.encrypt(JSON.stringify(seal), wrapConv)
  const wrapJitter = options?.wrapJitterSec ?? randomJitterSec(FRIEND_WRAP_JITTER_SEC)

  return finalizeEvent(
    {
      kind: FRIEND_WRAP_KIND,
      created_at: Math.max(0, now - wrapJitter),
      tags: [
        ['p', recipientPubkey],
        ['expiration', String(now + FRIEND_WRAP_TTL_SEC)],
      ],
      content: wrapContent,
    },
    wrapSk,
  )
}

/**
 * Verify and open a NIP-59 gift wrap if it contains an authenticated Iris Games friend signal.
 * Returns null for non-Iris-Games wraps (such as Iris Chat DMs) or invalid envelopes.
 */
export async function openFriendWrap(
  signer: PresenceSigner,
  wrap: Event,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<OpenedFriendWrap | null> {
  if (!signer.nip44) return null
  if (
    !wrap ||
    wrap.kind !== FRIEND_WRAP_KIND ||
    !isHexPubkey(wrap.pubkey) ||
    typeof wrap.content !== 'string' ||
    wrap.content.length === 0 ||
    wrap.content.length > MAX_WRAP_CIPHERTEXT ||
    !Array.isArray(wrap.tags) ||
    wrap.tags.length > 8 ||
    !wrap.tags.some((t) => Array.isArray(t) && t[0] === 'p' && t[1] === signer.pubkey) ||
    !verifyEvent(wrap)
  ) {
    return null
  }

  let sealRaw: unknown
  try {
    sealRaw = JSON.parse(await signer.nip44.decrypt(wrap.pubkey, wrap.content))
  } catch {
    return null
  }
  if (!sealRaw || typeof sealRaw !== 'object' || Array.isArray(sealRaw)) return null
  const seal = sealRaw as Event
  if (
    seal.kind !== FRIEND_SEAL_KIND ||
    !isHexPubkey(seal.pubkey) ||
    seal.pubkey === signer.pubkey ||
    !Array.isArray(seal.tags) ||
    seal.tags.length !== 0 ||
    typeof seal.content !== 'string' ||
    seal.content.length === 0 ||
    seal.content.length > MAX_WRAP_CIPHERTEXT ||
    !Number.isSafeInteger(seal.created_at) ||
    seal.created_at < 0 ||
    !verifyEvent(seal)
  ) {
    return null
  }

  let rumorRaw: unknown
  try {
    rumorRaw = JSON.parse(await signer.nip44.decrypt(seal.pubkey, seal.content))
  } catch {
    return null
  }
  if (!rumorRaw || typeof rumorRaw !== 'object' || Array.isArray(rumorRaw)) return null
  const rumor = rumorRaw as Record<string, unknown>
  if (
    rumor.kind !== FRIEND_SIGNAL_KIND ||
    rumor.pubkey !== seal.pubkey ||
    typeof rumor.created_at !== 'number' ||
    !Number.isSafeInteger(rumor.created_at) ||
    rumor.created_at < 0 ||
    rumor.created_at > nowSec + 120 ||
    typeof rumor.content !== 'string' ||
    rumor.content.length === 0 ||
    rumor.content.length > 4096 ||
    !Array.isArray(rumor.tags) ||
    !rumor.tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === 'string')) ||
    !rumor.tags.some((t) => t[0] === 'p' && t[1] === signer.pubkey)
  ) {
    return null
  }
  const expectedId = getEventHash({
    kind: rumor.kind,
    pubkey: rumor.pubkey,
    created_at: rumor.created_at,
    tags: rumor.tags as string[][],
    content: rumor.content,
  })
  if (typeof rumor.id === 'string' && rumor.id !== expectedId) return null

  let signalRaw: unknown
  try {
    signalRaw = JSON.parse(rumor.content)
  } catch {
    return null
  }
  const signal = parseFriendSignal(signalRaw)
  if (!signal) return null
  if (signal.type === 'friend_request' && nowSec - rumor.created_at > FRIEND_WRAP_TTL_SEC) {
    return null
  }

  return {
    wrapId: wrap.id,
    sender: seal.pubkey,
    createdAt: rumor.created_at,
    signal,
  }
}

export async function publishEncryptedPresence(
  channel: PresenceChannel,
  input: {
    mode: 'clear' | 'online' | 'playing'
    game?: PresenceGame | null
    fipsPeer?: string | null
    nowSec?: number
  },
  relays: readonly string[] = directoryRelays,
  onSigned?: (event: Event) => void,
): Promise<boolean> {
  const signed = buildEncryptedPresenceEvent(channel, input)
  onSigned?.(signed)
  const res = await publishPublicNostr(signed, { relays, includeP2P: false })
  return res.relayAccepted
}

export async function publishFriendWrap(
  wrap: Event,
  relays: readonly string[] = directoryRelays,
): Promise<boolean> {
  const res = await publishPublicNostr(wrap, { relays, includeP2P: false })
  return res.relayAccepted
}

export async function fetchEncryptedPresence(
  grants: readonly FriendPresenceGrant[],
  signal: AbortSignal,
  relays: readonly string[] = directoryRelays,
): Promise<{ online: Map<string, FriendPresence>; cleared: Map<string, number> }> {
  signal.throwIfAborted()
  const byChannel = new Map<string, FriendPresenceGrant>()
  for (const grant of grants) {
    if (isValidFriendGrant(grant)) byChannel.set(grant.channelPk, grant)
    if (byChannel.size >= 128) break
  }
  const authors = [...byChannel.keys()]
  if (!authors.length) return { online: new Map(), cleared: new Map() }
  let budget = authors.length * 4
  const { events } = await queryPublicNostr(
    [{ kinds: [PRESENCE_KIND], authors, '#d': [PRESENCE_D_TAG], limit: authors.length }],
    {
      signal,
      timeoutMs: 3500,
      relays,
      cache: 'network-only',
      includeIndex: false,
      includeP2P: false,
      beforeVerify(e) {
        return (
          --budget >= 0 &&
          e.kind === PRESENCE_KIND &&
          byChannel.has(e.pubkey) &&
          typeof e.content === 'string' &&
          e.content.length <= MAX_PRESENCE_CIPHERTEXT &&
          Array.isArray(e.tags) &&
          e.tags.length <= 8
        )
      },
    },
  )
  signal.throwIfAborted()
  return parseEncryptedPresenceEvents(byChannel, events)
}

export function subscribeEncryptedPresence(
  grants: readonly FriendPresenceGrant[],
  onResult: (result: DecryptedPresenceResult) => void,
  relays: readonly string[] = directoryRelays,
): { close: () => void } {
  const byChannel = new Map<string, FriendPresenceGrant>()
  for (const grant of grants) {
    if (isValidFriendGrant(grant)) byChannel.set(grant.channelPk, grant)
    if (byChannel.size >= 128) break
  }
  const authors = [...byChannel.keys()]
  if (!authors.length) return { close() {} }
  const since = Math.floor(Date.now() / 1000) - PRESENCE_TTL_SEC * 3
  return subscribePublicNostr(
    [{ kinds: [PRESENCE_KIND], authors, '#d': [PRESENCE_D_TAG], since, limit: authors.length * 2 }],
    {
      onEvent(ev) {
        const grant = byChannel.get(ev.pubkey)
        if (!grant) return
        const decoded = decryptPresenceEvent(grant, ev)
        if (decoded) onResult(decoded)
      },
    },
    {
      relays,
      cache: 'network-only',
      includeIndex: false,
      includeP2P: false,
      beforeVerify(e) {
        return (
          e.kind === PRESENCE_KIND &&
          byChannel.has(e.pubkey) &&
          typeof e.content === 'string' &&
          e.content.length <= MAX_PRESENCE_CIPHERTEXT &&
          Array.isArray(e.tags) &&
          e.tags.length <= 8
        )
      },
    },
  )
}

export function subscribeFriendWraps(
  ownerPubkey: string,
  sinceSec: number,
  onWrap: (wrap: Event) => void,
  relays: readonly string[] = directoryRelays,
): { close: () => void } {
  if (!isHexPubkey(ownerPubkey)) return { close() {} }
  return subscribePublicNostr(
    [{ kinds: [FRIEND_WRAP_KIND], '#p': [ownerPubkey], since: Math.max(0, sinceSec), limit: 128 }],
    { onEvent: (ev) => onWrap(ev) },
    {
      relays,
      cache: 'network-only',
      includeIndex: false,
      includeP2P: false,
      beforeVerify(e) {
        return (
          e.kind === FRIEND_WRAP_KIND &&
          typeof e.content === 'string' &&
          e.content.length > 0 &&
          e.content.length <= MAX_WRAP_CIPHERTEXT &&
          Array.isArray(e.tags) &&
          e.tags.length <= 8
        )
      },
    },
  )
}

type BrowserNostrExt = {
  getPublicKey?: () => Promise<string>
  signEvent?: (draft: EventTemplate) => Promise<Event>
  nip44?: {
    encrypt?: (pubkey: string, plaintext: string) => Promise<string>
    decrypt?: (pubkey: string, ciphertext: string) => Promise<string>
  }
}

/**
 * Resolve a non-interactive signer for the already-signed-in browser account (never opens login UI).
 */
export async function resolveBrowserPresenceSigner(
  expectedPubkey?: string | null,
): Promise<PresenceSigner | undefined> {
  if (expectedPubkey && !isHexPubkey(expectedPubkey)) expectedPubkey = null
  const ext = (globalThis as typeof globalThis & { nostr?: BrowserNostrExt }).nostr
  const extNip44 =
    typeof ext?.nip44?.encrypt === 'function' && typeof ext?.nip44?.decrypt === 'function'
      ? {
          encrypt: (pubkey: string, plaintext: string) => ext.nip44!.encrypt!(pubkey, plaintext),
          decrypt: (pubkey: string, ciphertext: string) => ext.nip44!.decrypt!(pubkey, ciphertext),
        }
      : undefined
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
              interactive: true,
              signEvent: (draft) => ext.signEvent!(draft),
              ...(extNip44 ? { nip44: extNip44 } : {}),
            }
          }
          const client = iris.getClient()
          return {
            pubkey,
            interactive: false,
            signEvent: (draft) => client.signEvent(pubkey, draft),
            nip44: {
              encrypt: (recipientPubkey, plaintext) => client.nip44Encrypt(pubkey, recipientPubkey, plaintext),
              decrypt: (senderPubkey, ciphertext) => client.nip44Decrypt(pubkey, senderPubkey, ciphertext),
            },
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
          interactive: true,
          signEvent: (draft) => ext.signEvent!(draft),
          ...(extNip44 ? { nip44: extNip44 } : {}),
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
  clearChannel: (oldChannel: PresenceChannel) => Promise<void>
  stop: () => void
}

export function createPresenceController(options: {
  channel: () => PresenceChannel | null
  game?: () => PresenceGame | null
  fipsPeer?: () => string | null
  nextTimestampSec?: () => number
  onSigned?: (event: Event) => void
  storage?: HistoryStorage
  relays?: readonly string[]
}): PresenceController {
  let stopped = false
  let suspended = false
  let publishedChannel: PresenceChannel | null = null
  let lastKey = ''
  let lastSentAt = 0
  let lastCreatedAt = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let inflight = false
  let resyncRequested = false

  function nextTimestampSec(): number {
    const candidate = options.nextTimestampSec
      ? options.nextTimestampSec()
      : Math.floor(Date.now() / 1000)
    const next = Math.max(candidate, lastCreatedAt + 1)
    lastCreatedAt = next
    return next
  }

  function clearTimer() {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  function canRun() {
    // A background multiplayer game keeps running even with game sharing disabled.
    if (stopped || suspended) return false
    return typeof document === 'undefined' || !document.hidden || options.game?.()?.multiplayer === true
  }

  function schedule(delay: number) {
    clearTimer()
    if (!canRun()) return
    const settings = readGamesSettings(options.storage)
    if (settings.presenceStatus !== 'online') return
    timer = setTimeout(() => {
      timer = undefined
      void sync()
    }, delay)
  }

  async function clearChannel(ch: PresenceChannel) {
    try {
      await publishEncryptedPresence(ch, { mode: 'clear', nowSec: nextTimestampSec() }, options.relays)
    } catch {
      /* Best-effort clear. */
    }
  }

  async function clearIfNeeded() {
    const prev = publishedChannel
    if (!prev) return
    publishedChannel = null
    lastKey = ''
    await clearChannel(prev)
  }

  async function sync() {
    if (stopped || suspended) return
    if (inflight) {
      resyncRequested = true
      return
    }
    const settings = readGamesSettings(options.storage)
    if (settings.presenceStatus !== 'online') {
      clearTimer()
      await clearIfNeeded()
      return
    }
    if (!canRun()) {
      clearTimer()
      return
    }
    const channel = options.channel()
    if (!channel || !isValidPresenceChannel(channel)) {
      clearTimer()
      return
    }
    if (publishedChannel && publishedChannel.channelPk !== channel.channelPk) {
      const old = publishedChannel
      publishedChannel = null
      lastKey = ''
      void clearChannel(old)
    }

    const activeGame = settings.showPlaying ? (options.game?.() ?? null) : null
    const rawFips = options.fipsPeer?.() ?? null
    const fipsPeer = isFipsPeer(rawFips) ? rawFips : null
    const mode: 'online' | 'playing' = activeGame ? 'playing' : 'online'
    const key =
      `${channel.channelPk}:${channel.epoch}:` +
      (mode === 'playing' && activeGame
        ? `playing:${activeGame.author}/${activeGame.packageName}:${activeGame.name}`
        : 'online') +
      (fipsPeer ? `|${fipsPeer}` : '')
    const now = Date.now()
    const elapsed = now - lastSentAt
    if (publishedChannel && key === lastKey && elapsed >= 0 && elapsed < PRESENCE_HEARTBEAT_MS) {
      // Opening Friends or refocusing must not postpone the next heartbeat.
      schedule(PRESENCE_HEARTBEAT_MS - elapsed)
      return
    }
    clearTimer()
    inflight = true
    // A pagehide while waiting for relay acknowledgements must clear this event too.
    publishedChannel = channel
    lastKey = ''
    try {
      const ok = await publishEncryptedPresence(
        channel,
        { mode, game: activeGame, fipsPeer, nowSec: nextTimestampSec() },
        options.relays,
        options.onSigned,
      )
      if (ok && publishedChannel === channel) {
        lastKey = key
        lastSentAt = now
      }
    } catch {
      /* Presence publishing is strictly best-effort. */
    } finally {
      inflight = false
      if (resyncRequested && !stopped) {
        resyncRequested = false
        void sync()
      } else {
        // Retry a failed publish before the previous proof expires.
        schedule(lastKey ? Math.max(0, PRESENCE_HEARTBEAT_MS - (Date.now() - now)) : 15_000)
      }
    }
  }

  const onVisibility = () => void sync()
  const onPageHide = () => {
    suspended = true
    clearTimer()
    void clearIfNeeded()
  }
  const onPageShow = () => {
    if (!suspended) return
    suspended = false
    void sync()
  }

  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('pageshow', onPageShow)
    window.addEventListener('online', onVisibility)
  }

  return {
    sync,
    clearChannel,
    stop() {
      if (stopped) return
      stopped = true
      clearTimer()
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', onPageHide)
        window.removeEventListener('pageshow', onPageShow)
        window.removeEventListener('online', onVisibility)
      }
      void clearIfNeeded()
    },
  }
}
