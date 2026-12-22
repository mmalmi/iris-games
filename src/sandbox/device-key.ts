/**
 * Browser-scoped delegated Device Key (`AppKey`) for Iris Games.
 *
 * Uses the canonical `nostr-social-graph` `NostrIdentity` kind `7368` roster
 * protocol so each browser profile asks the user's main Nostr identity to sign
 * at most ONCE across all games:
 * - First browser: generates a local `AppKey` + 32-byte `syncKey`, locally
 *   signs bootstrap/bind/epoch roster ops, and asks the main identity for ONE
 *   `kind 7368` facet acceptance signature.
 * - Additional browsers/devices: discovers the existing roster via the user's
 *   signed `kind 7368` events and asks the main identity for ONE `add_facet`
 *   roster signature to enroll the new browser's `AppKey`.
 * - Subsequent cloud saves, Merkle diff pushes, and multi-device merges across
 *   every game sign and encrypt locally with the browser `AppKey` and `syncKey`
 *   with zero prompts and full offline support.
 */
import * as nip19 from 'nostr-tools/nip19'
import * as nip44 from 'nostr-tools/nip44'
import type { Filter } from 'nostr-tools/filter'
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  verifyEvent,
  type Event,
  type EventTemplate,
} from 'nostr-tools/pure'
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js'
import {
  APP_KEY_ADMIN_CAPABILITIES,
  KIND_NOSTR_IDENTITY_ROSTER_OP,
  appKeyFacet,
  buildNostrIdentityFacetAcceptanceEventDraft,
  buildNostrIdentityRosterOpEventDraft,
  isNostrIdentityId,
  nostrIdentityRosterParentIds,
  parseNostrIdentityFacetAcceptanceEvent,
  parseNostrIdentityRosterOpEvent,
  projectNostrIdentityRoster,
  signNostrIdentityFacetAcceptance,
  signNostrIdentityRosterOp,
  type NostrIdentityCapabilities,
  type NostrIdentityId,
  type NostrIdentityRosterProjection,
  type SignedNostrIdentityRosterOp,
} from 'nostr-social-graph'
import { publishPublicNostr, queryPublicNostr } from '../nostr-bus.ts'
import type { PermissionStorage } from './permissions.ts'
import type { WorldCausalObservation } from './world-tree.ts'

export const DEVICE_KEY_STORAGE_PREFIX = 'iris-games.device-key.v1.'
export const DEVICE_SYNC_IDENTITY_SIGNER_CAPS: NostrIdentityCapabilities = {
  can_admin_profile: true,
  can_recover_app_keys: true,
  can_receive_secret_wraps: true,
  can_decrypt_secret_epochs: true,
}

const HEX_64 = /^[0-9a-f]{64}$/i
const MAX_STORED_SLOTS = 256
const MAX_OBSERVED_PER_SLOT = 32
const RELAY_QUERY_TIMEOUT_MS = 4_500

export interface IdentityDelegationSigner {
  pubkey: string
  signEvent(draft: EventTemplate): Promise<Event>
  nip44Encrypt?(recipient: string, plaintext: string): Promise<string>
  nip44Decrypt?(sender: string, ciphertext: string): Promise<string>
}

export interface DeviceKeyRelayTransport {
  query(filter: Record<string, unknown>, signal?: AbortSignal): Promise<Event[]>
  publish(events: readonly Event[]): Promise<void>
}

export interface DeviceSlotClock {
  seq: number
  observed: Record<string, WorldCausalObservation>
}

export interface StoredDeviceKeySession {
  schema: 1
  ownerPubkey: string
  profileId: NostrIdentityId
  appKeyNsec: string
  appKeyPubkey: string
  syncKeyHex: string
  syncEpoch: number
  rosterOps: SignedNostrIdentityRosterOp[]
  acceptanceEventJson: string
  label: string
  createdAt: number
  slotClocks: Record<string, DeviceSlotClock>
}

export interface DeviceKeySession {
  ownerPubkey: string
  profileId: NostrIdentityId
  appKeySecretKey: Uint8Array
  appKeyPubkey: string
  appKeyNpub: string
  syncKeyHex: string
  syncEpoch: number
  rosterOps: SignedNostrIdentityRosterOp[]
  acceptanceEventJson: string
  label: string
  createdAt: number
  slotClocks: Record<string, DeviceSlotClock>
}

export interface DeviceKeySummary {
  ownerPubkey: string
  profileId: NostrIdentityId
  appKeyPubkey: string
  appKeyNpub: string
  label: string
  createdAt: number
  deviceCount: number
}

export interface DeviceRosterRefreshResult {
  revoked: boolean
  activeAppKeys: string[]
  projection: NostrIdentityRosterProjection
  session?: DeviceKeySession
}

export interface DeviceKeyOptions {
  storage?: PermissionStorage | null
  transport?: DeviceKeyRelayTransport
  signal?: AbortSignal
  label?: string
  nowSeconds?: () => number
}

const listeners = new Set<() => void>()
const pendingEnsures = new Map<string, Promise<DeviceKeySession>>()
const memoryFallback = new Map<string, string>()

interface CachedOwnerRoster {
  profileId: NostrIdentityId
  rosterOps: SignedNostrIdentityRosterOp[]
  projection: NostrIdentityRosterProjection
  fetchedAt: number
}

const discoveredRosterCache = new Map<string, CachedOwnerRoster>()
const rosterPrefetchInFlight = new Map<string, Promise<CachedOwnerRoster | null>>()

function normalizeHex(value: string | undefined | null): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  return HEX_64.test(trimmed) ? trimmed : null
}

function resolveStorage(override?: PermissionStorage | null): PermissionStorage {
  if (override) return override
  try {
    if (typeof localStorage !== 'undefined') return localStorage
  } catch {
    /* Fall back to in-memory storage when localStorage is unavailable. */
  }
  return {
    getItem: (key) => memoryFallback.get(key) ?? null,
    setItem: (key, val) => void memoryFallback.set(key, val),
    removeItem: (key) => void memoryFallback.delete(key),
  }
}

function storageKey(ownerPubkey: string): string {
  return `${DEVICE_KEY_STORAGE_PREFIX}${ownerPubkey}`
}

function emitChange(): void {
  for (const fn of listeners) fn()
}

export function subscribeDeviceKeyChanges(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function randomNonce(): string {
  return bytesToHex(randomBytes(12))
}

function randomProfileUuid(): NostrIdentityId {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  const b = randomBytes(16)
  b[6] = (b[6]! & 0x0f) | 0x40
  b[8] = (b[8]! & 0x3f) | 0x80
  const hex = bytesToHex(b)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function defaultBrowserDeviceLabel(): string {
  if (typeof navigator === 'undefined') return 'This browser'
  const ua = navigator.userAgent || ''
  const browser = /Firefox\//i.test(ua)
    ? 'Firefox'
    : /Edg\//i.test(ua)
      ? 'Edge'
      : /Chrome\//i.test(ua)
        ? 'Chrome'
        : /Safari\//i.test(ua)
          ? 'Safari'
          : 'Browser'
  const os = /iPhone|iPad/i.test(ua)
    ? 'iOS'
    : /Android/i.test(ua)
      ? 'Android'
      : /Mac OS X|Macintosh/i.test(ua)
        ? 'macOS'
        : /Windows/i.test(ua)
          ? 'Windows'
          : /Linux/i.test(ua)
            ? 'Linux'
            : ''
  return os ? `${browser} on ${os}` : browser
}

function createDefaultTransport(cacheOnly = false): DeviceKeyRelayTransport {
  return {
    async query(filter, signal) {
      const res = await queryPublicNostr([filter as Filter], {
        signal,
        cache: cacheOnly ? 'cache-only' : 'cache-first',
        includeP2P: true,
        includeIndex: !cacheOnly,
        timeoutMs: cacheOnly ? 150 : RELAY_QUERY_TIMEOUT_MS,
      })
      return res.events.filter((ev) => verifyEvent(ev))
    },
    async publish(events) {
      if (!events.length) return
      // Non-blocking fan-out across local nostr-pubsub store, P2P peers, and relays.
      for (const ev of events) {
        void publishPublicNostr(ev, { includeP2P: true }).catch(() => {})
      }
    },
  }
}

/**
 * Quietly prefetch an identity's existing `NostrIdentity` device roster across
 * local cache, P2P `nostr-pubsub`, Hashtree index, and relays without blocking.
 */
export function prefetchDeviceKeyRoster(
  ownerPubkey: string,
  options: { transport?: DeviceKeyRelayTransport; signal?: AbortSignal } = {},
): Promise<CachedOwnerRoster | null> {
  const owner = normalizeHex(ownerPubkey)
  if (!owner) return Promise.resolve(null)
  const inflight = rosterPrefetchInFlight.get(owner)
  if (inflight) return inflight
  const transport = options.transport ?? createDefaultTransport(false)
  const task = discoverExistingOwnerRoster(owner, transport, options.signal)
    .then((found) => {
      if (found) {
        const entry: CachedOwnerRoster = { ...found, fetchedAt: Date.now() }
        discoveredRosterCache.set(owner, entry)
        return entry
      }
      return null
    })
    .catch(() => null)
    .finally(() => {
      if (rosterPrefetchInFlight.get(owner) === task) rosterPrefetchInFlight.delete(owner)
    })
  rosterPrefetchInFlight.set(owner, task)
  return task
}

/**
 * Return currently known authorized writer pubkeys for `ownerPubkey` immediately
 * (always including `ownerPubkey` itself plus any cached active `AppKey`s from
 * their verified `NostrIdentity` roster) and trigger a background refresh if stale.
 */
export function getKnownAuthorizedPubkeysForOwner(
  ownerPubkey: string,
  options: { storage?: PermissionStorage | null; transport?: DeviceKeyRelayTransport } = {},
): { authors: string[]; profileId?: NostrIdentityId; stale: boolean } {
  const owner = normalizeHex(ownerPubkey)
  if (!owner) return { authors: [], stale: false }
  const set = new Set<string>([owner])
  let profileId: NostrIdentityId | undefined

  const localSession = loadDeviceKeySession(owner, options.storage)
  if (localSession) {
    profileId = localSession.profileId
    const proj = projectNostrIdentityRoster(localSession.profileId, localSession.rosterOps)
    for (const pk of activeAppKeyPubkeysFromProjection(proj)) set.add(pk)
    set.add(localSession.appKeyPubkey)
  }

  const cached = discoveredRosterCache.get(owner)
  if (cached) {
    profileId ??= cached.profileId
    for (const pk of activeAppKeyPubkeysFromProjection(cached.projection)) set.add(pk)
  }

  const stale = !cached || Date.now() - cached.fetchedAt > 30_000
  if (stale && !rosterPrefetchInFlight.has(owner)) {
    void prefetchDeviceKeyRoster(owner, { transport: options.transport })
  }
  return { authors: Array.from(set).sort(), ...(profileId ? { profileId } : {}), stale }
}

function decodeNsecBytes(nsec: string): Uint8Array | null {
  try {
    const decoded = nip19.decode(nsec)
    return decoded.type === 'nsec' && decoded.data instanceof Uint8Array && decoded.data.byteLength === 32
      ? decoded.data
      : null
  } catch {
    return null
  }
}

function sanitizeSlotClocks(raw: unknown): Record<string, DeviceSlotClock> {
  const out: Record<string, DeviceSlotClock> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  let count = 0
  for (const [slot, val] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_STORED_SLOTS || !slot || !val || typeof val !== 'object') continue
    const obj = val as Record<string, unknown>
    const seq = typeof obj.seq === 'number' && Number.isFinite(obj.seq) && obj.seq >= 0 ? Math.floor(obj.seq) : 0
    const observed: Record<string, WorldCausalObservation> = {}
    if (obj.observed && typeof obj.observed === 'object' && !Array.isArray(obj.observed)) {
      let obsCount = 0
      for (const [pk, entry] of Object.entries(obj.observed as Record<string, unknown>)) {
        if (obsCount >= MAX_OBSERVED_PER_SLOT) break
        const norm = normalizeHex(pk)
        if (!norm || !entry || typeof entry !== 'object') continue
        const o = entry as Record<string, unknown>
        if (typeof o.seq === 'number' && Number.isFinite(o.seq) && typeof o.rootCid === 'string') {
          observed[norm] = { seq: Math.max(0, Math.floor(o.seq)), rootCid: o.rootCid }
          obsCount++
        }
      }
    }
    out[slot] = { seq, observed }
    count++
  }
  return out
}

function serializeSession(session: DeviceKeySession): StoredDeviceKeySession {
  return {
    schema: 1,
    ownerPubkey: session.ownerPubkey,
    profileId: session.profileId,
    appKeyNsec: nip19.nsecEncode(session.appKeySecretKey),
    appKeyPubkey: session.appKeyPubkey,
    syncKeyHex: session.syncKeyHex,
    syncEpoch: session.syncEpoch,
    rosterOps: session.rosterOps,
    acceptanceEventJson: session.acceptanceEventJson,
    label: session.label,
    createdAt: session.createdAt,
    slotClocks: session.slotClocks,
  }
}

function saveSession(session: DeviceKeySession, storage?: PermissionStorage | null): void {
  const target = resolveStorage(storage)
  try {
    target.setItem(storageKey(session.ownerPubkey), JSON.stringify(serializeSession(session)))
    emitChange()
  } catch {
    /* Ignore quota/private-mode storage errors; caller keeps in-memory session. */
  }
}

export function loadDeviceKeySession(
  ownerPubkey: string,
  storage?: PermissionStorage | null,
): DeviceKeySession | null {
  const owner = normalizeHex(ownerPubkey)
  if (!owner) return null
  const target = resolveStorage(storage)
  try {
    const raw = target.getItem(storageKey(owner))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredDeviceKeySession>
    if (
      !parsed ||
      parsed.schema !== 1 ||
      normalizeHex(parsed.ownerPubkey) !== owner ||
      typeof parsed.profileId !== 'string' ||
      !isNostrIdentityId(parsed.profileId) ||
      typeof parsed.appKeyNsec !== 'string' ||
      typeof parsed.syncKeyHex !== 'string' ||
      !HEX_64.test(parsed.syncKeyHex) ||
      !Array.isArray(parsed.rosterOps) ||
      parsed.rosterOps.length === 0
    ) {
      return null
    }
    const secret = decodeNsecBytes(parsed.appKeyNsec)
    if (!secret) return null
    const appKeyPubkey = getPublicKey(secret)
    if (normalizeHex(parsed.appKeyPubkey) !== appKeyPubkey) return null

    const projection = projectNostrIdentityRoster(parsed.profileId, parsed.rosterOps)
    if (!projection.active_facets[appKeyPubkey]) return null

    return {
      ownerPubkey: owner,
      profileId: parsed.profileId,
      appKeySecretKey: secret,
      appKeyPubkey,
      appKeyNpub: nip19.npubEncode(appKeyPubkey),
      syncKeyHex: parsed.syncKeyHex.toLowerCase(),
      syncEpoch:
        typeof parsed.syncEpoch === 'number' && Number.isFinite(parsed.syncEpoch) && parsed.syncEpoch >= 1
          ? Math.floor(parsed.syncEpoch)
          : 1,
      rosterOps: parsed.rosterOps,
      acceptanceEventJson: typeof parsed.acceptanceEventJson === 'string' ? parsed.acceptanceEventJson : '',
      label: typeof parsed.label === 'string' && parsed.label.trim() ? parsed.label.trim().slice(0, 64) : 'This browser',
      createdAt:
        typeof parsed.createdAt === 'number' && Number.isFinite(parsed.createdAt) ? Math.floor(parsed.createdAt) : 0,
      slotClocks: sanitizeSlotClocks(parsed.slotClocks),
    }
  } catch {
    return null
  }
}

export function clearLocalDeviceKeySession(ownerPubkey: string, storage?: PermissionStorage | null): void {
  const owner = normalizeHex(ownerPubkey)
  if (!owner) return
  try {
    resolveStorage(storage).removeItem(storageKey(owner))
    emitChange()
  } catch {
    /* Ignore storage errors. */
  }
}

export function activeAppKeyPubkeysFromProjection(projection: NostrIdentityRosterProjection): string[] {
  return Object.values(projection.active_facets)
    .filter((f) => f.purposes?.includes('app_key'))
    .map((f) => f.pubkey)
    .sort()
}

export function getDeviceKeySummary(
  ownerPubkey: string | null | undefined,
  storage?: PermissionStorage | null,
): DeviceKeySummary | null {
  if (!ownerPubkey) return null
  const session = loadDeviceKeySession(ownerPubkey, storage)
  if (!session) return null
  const projection = projectNostrIdentityRoster(session.profileId, session.rosterOps)
  const activeApps = activeAppKeyPubkeysFromProjection(projection)
  return {
    ownerPubkey: session.ownerPubkey,
    profileId: session.profileId,
    appKeyPubkey: session.appKeyPubkey,
    appKeyNpub: session.appKeyNpub,
    label: session.label,
    createdAt: session.createdAt,
    deviceCount: Math.max(1, activeApps.length),
  }
}

function ownerCanManageRoster(projection: NostrIdentityRosterProjection, ownerPubkey: string): boolean {
  const caps = projection.active_facets[ownerPubkey]?.capabilities
  return Boolean(caps?.can_admin_profile || caps?.can_recover_app_keys)
}

function mergeRosterOps(
  existing: readonly SignedNostrIdentityRosterOp[],
  incoming: readonly SignedNostrIdentityRosterOp[],
): SignedNostrIdentityRosterOp[] {
  const byId = new Map<string, SignedNostrIdentityRosterOp>()
  for (const op of existing) byId.set(op.op_id, op)
  for (const op of incoming) byId.set(op.op_id, op)
  return Array.from(byId.values()).sort(
    (a, b) => a.content.created_at - b.content.created_at || a.op_id.localeCompare(b.op_id),
  )
}

function nextRosterCreatedAt(ops: readonly SignedNostrIdentityRosterOp[], now: number): number {
  let maxTs = now
  for (const op of ops) {
    if (op.content.created_at >= maxTs) maxTs = op.content.created_at + 1
  }
  return maxTs
}

function latestSecretEpoch(projection: NostrIdentityRosterProjection) {
  return Object.values(projection.secret_epochs).sort((a, b) => b.epoch - a.epoch)[0]
}

function nip44EncryptLocal(senderSecretKey: Uint8Array, recipientPubkey: string, plaintext: string): string {
  const convKey = nip44.v2.utils.getConversationKey(senderSecretKey, recipientPubkey)
  return nip44.v2.encrypt(plaintext, convKey)
}

function nip44DecryptLocal(recipientSecretKey: Uint8Array, senderPubkey: string, ciphertext: string): string {
  const convKey = nip44.v2.utils.getConversationKey(recipientSecretKey, senderPubkey)
  return nip44.v2.decrypt(ciphertext, convKey)
}

/**
 * Symmetric NIP-44 encryption using the profile's 32-byte `syncKey`.
 * Produces compact O(1) ciphertexts readable offline by every authorized device.
 */
export function encryptWithSyncKey(syncKeyHex: string, plaintext: string): string {
  const keyBytes = hexToBytes(syncKeyHex)
  const selfPubkey = getPublicKey(keyBytes)
  const convKey = nip44.v2.utils.getConversationKey(keyBytes, selfPubkey)
  return nip44.v2.encrypt(plaintext, convKey)
}

export function decryptWithSyncKey(syncKeyHex: string, ciphertext: string): string {
  const keyBytes = hexToBytes(syncKeyHex)
  const selfPubkey = getPublicKey(keyBytes)
  const convKey = nip44.v2.utils.getConversationKey(keyBytes, selfPubkey)
  return nip44.v2.decrypt(ciphertext, convKey)
}

/**
 * Collect all sync keys readable by this browser's `AppKey` across secret epochs
 * (newest first) so saves encrypted under an older epoch remain decryptable.
 */
export function collectDeviceSyncKeys(session: DeviceKeySession): string[] {
  const keys: string[] = [session.syncKeyHex]
  const seen = new Set<string>([session.syncKeyHex])
  const projection = projectNostrIdentityRoster(session.profileId, session.rosterOps)
  const epochs = Object.values(projection.secret_epochs).sort((a, b) => b.epoch - a.epoch)
  for (const ep of epochs) {
    const wrapped = ep.wrapped_secrets[session.appKeyPubkey]
    if (!wrapped) continue
    try {
      const plain = nip44DecryptLocal(session.appKeySecretKey, ep.signed_by_pubkey, wrapped)
      const norm = normalizeHex(plain)
      if (norm && !seen.has(norm)) {
        seen.add(norm)
        keys.push(norm)
      }
    } catch {
      /* Ignore unreadable epochs. */
    }
  }
  return keys
}

function parseRosterOpsFromEvents(profileId: NostrIdentityId, events: readonly Event[]): SignedNostrIdentityRosterOp[] {
  const out: SignedNostrIdentityRosterOp[] = []
  for (const ev of events) {
    if (ev.kind !== KIND_NOSTR_IDENTITY_ROSTER_OP) continue
    try {
      const parsed = parseNostrIdentityRosterOpEvent(ev)
      if (parsed.content.profile_id === profileId) out.push(parsed)
    } catch {
      /* Ignore acceptances or unrelated kind-7368 events. */
    }
  }
  return mergeRosterOps([], out)
}

export interface DiscoveredOwnerRoster {
  profileId: NostrIdentityId
  rosterOps: SignedNostrIdentityRosterOp[]
  projection: NostrIdentityRosterProjection
}

export async function discoverAllOwnerRosters(
  ownerPubkey: string,
  options: Pick<DeviceKeyOptions, 'transport' | 'signal'> = {},
): Promise<DiscoveredOwnerRoster[]> {
  const normOwner = normalizeHex(ownerPubkey)
  if (!normOwner) return []
  const transport = options.transport ?? createDefaultTransport(false)
  let ownerEvents: Event[] = []
  try {
    ownerEvents = await transport.query(
      { kinds: [KIND_NOSTR_IDENTITY_ROSTER_OP], authors: [normOwner], limit: 50 },
      options.signal,
    )
  } catch {
    return []
  }
  const candidateIds = new Set<NostrIdentityId>()
  for (const ev of ownerEvents) {
    try {
      const acc = parseNostrIdentityFacetAcceptanceEvent(ev)
      if (acc.signer_pubkey === normOwner && isNostrIdentityId(acc.content.profile_id)) {
        candidateIds.add(acc.content.profile_id)
      }
      continue
    } catch {
      /* Not a facet acceptance; try roster op. */
    }
    try {
      const op = parseNostrIdentityRosterOpEvent(ev)
      if (op.signer_pubkey === normOwner && isNostrIdentityId(op.content.profile_id)) {
        candidateIds.add(op.content.profile_id)
      }
    } catch {
      /* Ignore unrelated events. */
    }
  }

  const found: Array<DiscoveredOwnerRoster & { latestTs: number }> = []
  for (const profileId of candidateIds) {
    let profileEvents: Event[] = []
    try {
      profileEvents = await transport.query(
        { kinds: [KIND_NOSTR_IDENTITY_ROSTER_OP], '#i': [profileId], limit: 256 },
        options.signal,
      )
    } catch {
      continue
    }
    const rosterOps = parseRosterOpsFromEvents(profileId, profileEvents)
    if (!rosterOps.length) continue
    const projection = projectNostrIdentityRoster(profileId, rosterOps)
    if (!ownerCanManageRoster(projection, normOwner)) continue
    const latestTs = rosterOps[rosterOps.length - 1]?.content.created_at ?? 0
    found.push({ profileId, rosterOps, projection, latestTs })
  }

  found.sort((a, b) => b.latestTs - a.latestTs)
  return found.map(({ profileId, rosterOps, projection }) => ({ profileId, rosterOps, projection }))
}

async function discoverExistingOwnerRoster(
  ownerPubkey: string,
  transport: DeviceKeyRelayTransport,
  signal?: AbortSignal,
): Promise<DiscoveredOwnerRoster | null> {
  const all = await discoverAllOwnerRosters(ownerPubkey, { transport, signal })
  return all[0] ?? null
}

/**
 * Ensure this browser has an active, delegated `AppKey` for `ownerSigner.pubkey`.
 *
 * - Returns immediately with zero prompts if this browser already has a stored
 *   active `AppKey` for this identity.
 * - Otherwise asks the user's main identity for at most ONE signature (shared
 *   across all games in this browser) to bind a local `AppKey` via the canonical
 *   `NostrIdentity` kind `7368` roster protocol.
 */
export async function ensureDeviceKeySession(
  ownerSigner: IdentityDelegationSigner,
  options: DeviceKeyOptions = {},
): Promise<DeviceKeySession> {
  const ownerPubkey = normalizeHex(ownerSigner.pubkey)
  if (!ownerPubkey) throw Error('Invalid Nostr identity public key.')

  const existing = loadDeviceKeySession(ownerPubkey, options.storage)
  if (existing) return existing

  const inflight = pendingEnsures.get(ownerPubkey)
  if (inflight) return inflight

  const run = (async (): Promise<DeviceKeySession> => {
    const transport = options.transport ?? createDefaultTransport(false)
    const nowFn = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000))
    const label = options.label?.trim() || defaultBrowserDeviceLabel()
    const appKeySecretKey = generateSecretKey()
    const appKeyPubkey = getPublicKey(appKeySecretKey)

    // Never block on network relays: use pre-warmed cache or instant local nostr-pubsub cache
    // (only querying the supplied transport directly when injected by callers/tests).
    const cached = discoveredRosterCache.get(ownerPubkey)
    const discovered =
      cached ??
      (options.transport
        ? await discoverExistingOwnerRoster(ownerPubkey, options.transport, options.signal)
        : await discoverExistingOwnerRoster(ownerPubkey, createDefaultTransport(true), options.signal))
    if (!cached && !options.transport) {
      void prefetchDeviceKeyRoster(ownerPubkey)
    }

    if (discovered) {
      // Attach this browser's AppKey to the existing NostrIdentity roster with ONE owner signature.
      const createdAt = nextRosterCreatedAt(discovered.rosterOps, nowFn())
      const nonce = randomNonce()
      const addDraft = buildNostrIdentityRosterOpEventDraft({
        signerPubkey: ownerPubkey,
        profileId: discovered.profileId,
        parents: nostrIdentityRosterParentIds(discovered.rosterOps),
        createdAt,
        clientNonce: nonce,
        op: {
          op: 'add_facet',
          facet: appKeyFacet(appKeyPubkey, {
            addedAt: createdAt,
            capabilities: APP_KEY_ADMIN_CAPABILITIES,
          }),
        },
      })
      const signedAddEvent = await ownerSigner.signEvent(addDraft)
      const addOp = parseNostrIdentityRosterOpEvent(signedAddEvent)
      if (addOp.signer_pubkey !== ownerPubkey || addOp.content.profile_id !== discovered.profileId) {
        throw Error('Signed device authorization did not match your profile.')
      }

      const acceptance = signNostrIdentityFacetAcceptance({
        signerSecretKey: appKeySecretKey,
        profileId: discovered.profileId,
        purposes: ['app_key'],
        rosterOpId: addOp.op_id,
        acceptedAt: createdAt,
        clientNonce: `${nonce}:accept`,
      })

      let rosterOps = mergeRosterOps(discovered.rosterOps, [addOp])
      const projection = projectNostrIdentityRoster(discovered.profileId, rosterOps)
      const latestEpoch = latestSecretEpoch(projection)
      let syncKeyHex: string | undefined
      let syncEpoch = latestEpoch?.epoch ?? 1

      if (latestEpoch && latestEpoch.wrapped_secrets[ownerPubkey] && ownerSigner.nip44Decrypt) {
        try {
          const decrypted = await ownerSigner.nip44Decrypt(
            latestEpoch.signed_by_pubkey,
            latestEpoch.wrapped_secrets[ownerPubkey]!,
          )
          const norm = normalizeHex(decrypted)
          if (norm) syncKeyHex = norm
        } catch {
          /* Fall back to rotating a fresh sync epoch below if decrypt unavailable. */
        }
      }

      const eventsToPublish: Event[] = [signedAddEvent, JSON.parse(acceptance.event_json) as Event]

      if (!syncKeyHex) {
        syncKeyHex = bytesToHex(randomBytes(32))
        syncEpoch = (latestEpoch?.epoch ?? 0) + 1
      } else {
        // Bump epoch so this new AppKey can wrap the syncKey for itself & siblings with zero extra prompts.
        syncEpoch = latestEpoch ? latestEpoch.epoch + 1 : 1
      }

      const recipients = new Set<string>([ownerPubkey, appKeyPubkey, ...activeAppKeyPubkeysFromProjection(projection)])
      const wrappedSecrets: Record<string, string> = {}
      for (const pk of Array.from(recipients).sort()) {
        wrappedSecrets[pk] = nip44EncryptLocal(appKeySecretKey, pk, syncKeyHex)
      }
      const epochOp = signNostrIdentityRosterOp({
        signerSecretKey: appKeySecretKey,
        profileId: discovered.profileId,
        parents: nostrIdentityRosterParentIds(rosterOps),
        createdAt: nextRosterCreatedAt(rosterOps, nowFn()),
        clientNonce: randomNonce(),
        op: {
          op: 'rotate_secret_epoch',
          epoch: syncEpoch,
          wrapped_secrets: wrappedSecrets,
        },
      })
      rosterOps = mergeRosterOps(rosterOps, [epochOp])
      eventsToPublish.push(JSON.parse(epochOp.event_json) as Event)

      const session: DeviceKeySession = {
        ownerPubkey,
        profileId: discovered.profileId,
        appKeySecretKey,
        appKeyPubkey,
        appKeyNpub: nip19.npubEncode(appKeyPubkey),
        syncKeyHex,
        syncEpoch,
        rosterOps,
        acceptanceEventJson: acceptance.event_json,
        label,
        createdAt,
        slotClocks: {},
      }
      saveSession(session, options.storage)
      void transport.publish(eventsToPublish).catch(() => {})
      return session
    }

    // First browser for this identity: AppKey bootstraps locally, then owner signs ONE acceptance event.
    const profileId = randomProfileUuid()
    const baseTime = nowFn()
    const syncKeyHex = bytesToHex(randomBytes(32))

    const op1 = signNostrIdentityRosterOp({
      signerSecretKey: appKeySecretKey,
      profileId,
      createdAt: baseTime,
      clientNonce: randomNonce(),
      op: {
        op: 'add_facet',
        facet: appKeyFacet(appKeyPubkey, {
          addedAt: baseTime,
          capabilities: APP_KEY_ADMIN_CAPABILITIES,
        }),
      },
    })

    const bindNonce = randomNonce()
    const op2 = signNostrIdentityRosterOp({
      signerSecretKey: appKeySecretKey,
      profileId,
      parents: [op1.op_id],
      createdAt: baseTime + 1,
      clientNonce: bindNonce,
      op: {
        op: 'add_facet',
        facet: {
          pubkey: ownerPubkey,
          purposes: ['recovery_phrase', 'social_profile'],
          capabilities: DEVICE_SYNC_IDENTITY_SIGNER_CAPS,
          added_at: baseTime + 1,
        },
      },
    })

    const op3 = signNostrIdentityRosterOp({
      signerSecretKey: appKeySecretKey,
      profileId,
      parents: [op1.op_id, op2.op_id],
      createdAt: baseTime + 2,
      clientNonce: randomNonce(),
      op: {
        op: 'rotate_secret_epoch',
        epoch: 1,
        wrapped_secrets: {
          [appKeyPubkey]: nip44EncryptLocal(appKeySecretKey, appKeyPubkey, syncKeyHex),
          [ownerPubkey]: nip44EncryptLocal(appKeySecretKey, ownerPubkey, syncKeyHex),
        },
      },
    })

    const acceptanceDraft = buildNostrIdentityFacetAcceptanceEventDraft({
      signerPubkey: ownerPubkey,
      profileId,
      purposes: ['recovery_phrase', 'social_profile'],
      rosterOpId: op2.op_id,
      acceptedAt: baseTime + 2,
      clientNonce: `${bindNonce}:accept`,
    })
    const signedAcceptance = await ownerSigner.signEvent(acceptanceDraft)
    const parsedAcceptance = parseNostrIdentityFacetAcceptanceEvent(signedAcceptance)
    if (parsedAcceptance.signer_pubkey !== ownerPubkey || parsedAcceptance.content.profile_id !== profileId) {
      throw Error('Signed device acceptance did not match your profile.')
    }

    const rosterOps = [op1, op2, op3]
    const session: DeviceKeySession = {
      ownerPubkey,
      profileId,
      appKeySecretKey,
      appKeyPubkey,
      appKeyNpub: nip19.npubEncode(appKeyPubkey),
      syncKeyHex,
      syncEpoch: 1,
      rosterOps,
      acceptanceEventJson: parsedAcceptance.event_json,
      label,
      createdAt: baseTime,
      slotClocks: {},
    }
    saveSession(session, options.storage)
    const publishList: Event[] = [
      JSON.parse(op1.event_json) as Event,
      JSON.parse(op2.event_json) as Event,
      JSON.parse(op3.event_json) as Event,
      signedAcceptance,
    ]
    void transport.publish(publishList).catch(() => {})
    return session
  })()

  pendingEnsures.set(ownerPubkey, run)
  try {
    return await run
  } finally {
    if (pendingEnsures.get(ownerPubkey) === run) pendingEnsures.delete(ownerPubkey)
  }
}

/**
 * Refresh the `NostrIdentity` roster for `session` from relays so this device
 * discovers newly enrolled sibling browsers, unwraps rotated sync epochs, and
 * respects remote revocation.
 */
export async function refreshDeviceKeyRoster(
  session: DeviceKeySession,
  options: Pick<DeviceKeyOptions, 'storage' | 'transport' | 'signal'> = {},
): Promise<DeviceRosterRefreshResult> {
  const transport = options.transport ?? createDefaultTransport()
  let mergedOps = session.rosterOps
  try {
    const events = await transport.query(
      { kinds: [KIND_NOSTR_IDENTITY_ROSTER_OP], '#i': [session.profileId], limit: 256 },
      options.signal,
    )
    const remoteOps = parseRosterOpsFromEvents(session.profileId, events)
    if (remoteOps.length > 0) {
      mergedOps = mergeRosterOps(session.rosterOps, remoteOps)
    }
  } catch {
    /* Stay functional offline with the cached local roster. */
  }

  const projection = projectNostrIdentityRoster(session.profileId, mergedOps)
  const activeAppKeys = activeAppKeyPubkeysFromProjection(projection)

  if (!projection.active_facets[session.appKeyPubkey]) {
    clearLocalDeviceKeySession(session.ownerPubkey, options.storage)
    return { revoked: true, activeAppKeys, projection }
  }

  let syncKeyHex = session.syncKeyHex
  let syncEpoch = session.syncEpoch
  const latestEpoch = latestSecretEpoch(projection)
  if (latestEpoch && latestEpoch.epoch > syncEpoch) {
    const wrapped = latestEpoch.wrapped_secrets[session.appKeyPubkey]
    if (wrapped) {
      try {
        const plain = nip44DecryptLocal(session.appKeySecretKey, latestEpoch.signed_by_pubkey, wrapped)
        const norm = normalizeHex(plain)
        if (norm) {
          syncKeyHex = norm
          syncEpoch = latestEpoch.epoch
        }
      } catch {
        /* Keep current sync key if epoch decrypt fails. */
      }
    }
  }

  const changed =
    mergedOps.length !== session.rosterOps.length ||
    syncKeyHex !== session.syncKeyHex ||
    syncEpoch !== session.syncEpoch

  const updated: DeviceKeySession = changed
    ? { ...session, rosterOps: mergedOps, syncKeyHex, syncEpoch }
    : session
  if (changed) saveSession(updated, options.storage)

  return { revoked: false, activeAppKeys, projection, session: updated }
}

/**
 * Retire and revoke this browser's `AppKey` via a self-signed `tombstone_facet`
 * roster op (zero main-identity prompts) and remove the local secret key.
 */
export async function revokeCurrentDeviceKey(
  ownerPubkey: string,
  options: Pick<DeviceKeyOptions, 'storage' | 'transport' | 'nowSeconds'> = {},
): Promise<boolean> {
  const session = loadDeviceKeySession(ownerPubkey, options.storage)
  if (!session) return false
  const transport = options.transport ?? createDefaultTransport()
  const now = (options.nowSeconds ?? (() => Math.floor(Date.now() / 1000)))()
  const tombstoneOp = signNostrIdentityRosterOp({
    signerSecretKey: session.appKeySecretKey,
    profileId: session.profileId,
    parents: nostrIdentityRosterParentIds(session.rosterOps),
    createdAt: nextRosterCreatedAt(session.rosterOps, now),
    clientNonce: randomNonce(),
    op: {
      op: 'tombstone_facet',
      pubkey: session.appKeyPubkey,
      reason: 'browser_revoked',
    },
  })
  clearLocalDeviceKeySession(session.ownerPubkey, options.storage)
  await transport.publish([JSON.parse(tombstoneOp.event_json) as Event]).catch(() => {})
  return true
}

/**
 * Advance the local monotonic causal sequence number for `(session, slot)` and
 * return `{ seq, observed }` for causal multi-device cloud sync.
 */
export function advanceDeviceSlotClock(
  session: DeviceKeySession,
  slot: string,
  storage?: PermissionStorage | null,
): DeviceSlotClock {
  const prev = session.slotClocks[slot] ?? { seq: 0, observed: {} }
  const next: DeviceSlotClock = {
    seq: prev.seq + 1,
    observed: { ...prev.observed },
  }
  session.slotClocks[slot] = next
  saveSession(session, storage)
  return next
}

/**
 * Record remote device head observations seen during pull/merge so subsequent
 * pushes from this browser causally descend from them.
 */
export function recordDeviceSlotObservations(
  session: DeviceKeySession,
  slot: string,
  observations: ReadonlyArray<{ writerId: string; seq: number; rootCid: string }>,
  storage?: PermissionStorage | null,
): void {
  if (!observations.length) return
  const prev = session.slotClocks[slot] ?? { seq: 0, observed: {} }
  const observed: Record<string, WorldCausalObservation> = { ...prev.observed }
  let changed = false
  for (const item of observations) {
    const pk = normalizeHex(item.writerId)
    if (!pk || pk === session.appKeyPubkey) continue
    const cur = observed[pk]
    if (!cur || item.seq > cur.seq || (item.seq === cur.seq && item.rootCid !== cur.rootCid)) {
      observed[pk] = { seq: item.seq, rootCid: item.rootCid }
      changed = true
    }
  }
  if (changed) {
    session.slotClocks[slot] = { seq: prev.seq, observed }
    saveSession(session, storage)
  }
}

/**
 * Local zero-prompt signer powered by this browser's delegated `AppKey`.
 */
export function createDeviceAppSigner(session: DeviceKeySession): {
  pubkey: string
  signEvent: (draft: EventTemplate) => Promise<Event>
} {
  return {
    pubkey: session.appKeyPubkey,
    signEvent: async (draft: EventTemplate): Promise<Event> => finalizeEvent(draft, session.appKeySecretKey),
  }
}

export function resetDeviceKeyMemoryForTest(): void {
  pendingEnsures.clear()
  memoryFallback.clear()
  discoveredRosterCache.clear()
  rosterPrefetchInFlight.clear()
}
