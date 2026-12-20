import { writable } from 'svelte/store'
import { createContactMemoryStore } from '@iris/svelte-ui/contactMemoryStore'
import { getEventHash, verifyEvent, type Event, type EventTemplate } from 'nostr-tools/pure'
import { isBoundedGraphEvent, isNewerReplaceable, latestMuteList, rememberVerifiedMuteList } from './social-lists.ts'
import { directoryRelays } from './relays.ts'
import { publishPublicNostr, queryPublicNostr } from './nostr-bus.ts'
import { resolveBrowserSigner, type PresenceSigner } from './presence.ts'
import { isHexPubkey } from './publisher-trust.ts'

export const CONTACT_MEMORY_PREFIX = 'iris-games:contact-memory:v1:'
export const MUTUAL_FAVORITES_PREFIX = 'iris-games:mutual-favorites:v1:'
const MAX_MUTUAL_FAVORITES = 512

export interface StorageLike {
  readonly length: number
  key(index: number): string | null
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

const memoryFallback = new Map<string, string>()
const fallbackStorage: StorageLike = {
  get length() {
    return memoryFallback.size
  },
  key(index: number) {
    return [...memoryFallback.keys()][index] ?? null
  },
  getItem(key: string) {
    return memoryFallback.get(key) ?? null
  },
  setItem(key: string, value: string) {
    memoryFallback.set(key, value)
  },
}

function getStorage(custom?: StorageLike): StorageLike {
  if (custom) return custom
  try {
    if (typeof localStorage !== 'undefined') return localStorage
  } catch {
    /* Private browsing / SSR fallback. */
  }
  return fallbackStorage
}

function createMemoryStore(storage: StorageLike) {
  return createContactMemoryStore(storage, CONTACT_MEMORY_PREFIX)
}

export function scanFavoritePubkeys(viewer: string | null, customStorage?: StorageLike): Set<string> {
  const out = new Set<string>()
  if (!viewer || !isHexPubkey(viewer)) return out
  const storage = getStorage(customStorage)
  const store = createMemoryStore(storage)
  const prefix = `${CONTACT_MEMORY_PREFIX}${viewer.toLowerCase()}:`
  try {
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i)
      if (!k || !k.startsWith(prefix)) continue
      const contact = k.slice(prefix.length)
      if (!isHexPubkey(contact) || contact === viewer) continue
      const mem = store.get(viewer, contact)
      if (mem?.favorite) out.add(contact)
    }
  } catch {
    /* Storage enumeration optional. */
  }
  return out
}

export function favoritePubkeysFor(viewer: string | null, customStorage?: StorageLike): string[] {
  return [...scanFavoritePubkeys(viewer, customStorage)].sort()
}

export function isFavoriteUser(
  viewer: string | null,
  pubkey: string,
  customStorage?: StorageLike,
): boolean {
  if (!viewer || !isHexPubkey(viewer) || !isHexPubkey(pubkey) || viewer === pubkey) return false
  return Boolean(createMemoryStore(getStorage(customStorage)).get(viewer, pubkey)?.favorite)
}

export function scanMutualFavorites(viewer: string | null, customStorage?: StorageLike): Set<string> {
  const out = new Set<string>()
  if (!viewer || !isHexPubkey(viewer)) return out
  const storage = getStorage(customStorage)
  try {
    const raw = storage.getItem(`${MUTUAL_FAVORITES_PREFIX}${viewer.toLowerCase()}`)
    if (!raw) return out
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return out
    for (const item of parsed) {
      if (typeof item === 'string' && isHexPubkey(item) && item !== viewer) {
        out.add(item)
        if (out.size >= MAX_MUTUAL_FAVORITES) break
      }
    }
  } catch {
    /* Storage optional. */
  }
  return out
}

function writeMutualFavorites(viewer: string, set: ReadonlySet<string>, customStorage?: StorageLike): void {
  const storage = getStorage(customStorage)
  try {
    const list = [...set].filter((pk) => isHexPubkey(pk) && pk !== viewer).slice(0, MAX_MUTUAL_FAVORITES)
    storage.setItem(`${MUTUAL_FAVORITES_PREFIX}${viewer.toLowerCase()}`, JSON.stringify(list))
  } catch {
    /* Storage optional. */
  }
}

export function isMutualFavorite(
  viewer: string | null,
  pubkey: string,
  customStorage?: StorageLike,
): boolean {
  if (!viewer || !isHexPubkey(viewer) || !isHexPubkey(pubkey) || viewer === pubkey) return false
  return scanMutualFavorites(viewer, customStorage).has(pubkey)
}

export function markMutualFavorite(
  viewer: string,
  pubkey: string,
  displayName?: string | null,
  customStorage?: StorageLike,
): boolean {
  if (!isHexPubkey(viewer) || !isHexPubkey(pubkey) || viewer === pubkey) return false
  const nextMutual = scanMutualFavorites(viewer, customStorage)
  nextMutual.add(pubkey)
  writeMutualFavorites(viewer, nextMutual, customStorage)
  if (!customStorage && activeViewer === viewer) {
    activeMutualFavorites = nextMutual
  }
  return setFavoriteUser(viewer, pubkey, true, displayName, customStorage)
}

export function setFavoriteUser(
  viewer: string,
  pubkey: string,
  favorite: boolean,
  displayName?: string | null,
  customStorage?: StorageLike,
): boolean {
  if (!isHexPubkey(viewer) || !isHexPubkey(pubkey) || viewer === pubkey) return false
  const storage = getStorage(customStorage)
  const store = createMemoryStore(storage)
  store.setFavorite(viewer, pubkey, favorite, displayName?.trim() || null)
  if (!favorite) {
    const nextMutual = scanMutualFavorites(viewer, customStorage)
    if (nextMutual.delete(pubkey)) {
      writeMutualFavorites(viewer, nextMutual, customStorage)
      if (!customStorage && activeViewer === viewer) activeMutualFavorites = nextMutual
    }
  }
  if (!customStorage && activeViewer === viewer) {
    const next = new Set(activeFavorites)
    if (favorite) next.add(pubkey)
    else next.delete(pubkey)
    activeFavorites = next
    emit()
    void syncRelationsToFriendChat(viewer)
  }
  return favorite
}

export function rememberContact(
  viewer: string,
  pubkey: string,
  displayName?: string | null,
  customStorage?: StorageLike,
): void {
  if (!isHexPubkey(viewer) || !isHexPubkey(pubkey) || viewer === pubkey) return
  try {
    createMemoryStore(getStorage(customStorage)).remember(viewer, pubkey, displayName?.trim() || null)
  } catch {
    /* Storage optional. */
  }
}

// --- Public follows (kind 3) and mutes (kind 10000) ---

export { isNewerReplaceable }

/**
 * Safely apply a single follow/unfollow change onto the newest known kind-3 contacts event,
 * preserving all unrelated tags, relay hints, petnames and content.
 */
export function buildUpdatedContactsEvent(
  base: Event | null | undefined,
  targetPubkey: string,
  nextFollowing: boolean,
  nowSec = Math.floor(Date.now() / 1000),
): EventTemplate {
  return buildUpdatedList(3, base, targetPubkey, nextFollowing, nowSec)
}

function buildUpdatedList(
  kind: 3 | 10000,
  base: Event | null | undefined,
  targetPubkey: string,
  present: boolean,
  nowSec = Math.floor(Date.now() / 1000),
): EventTemplate {
  if (!isHexPubkey(targetPubkey)) throw new Error('Invalid profile.')
  const target = targetPubkey.toLowerCase()
  const tags: string[][] = []
  let alreadyPresent = false
  for (const tag of base?.tags ?? []) {
    if (!Array.isArray(tag)) continue
    if (tag[0] === 'p' && typeof tag[1] === 'string' && tag[1].toLowerCase() === target) {
      if (!present) continue
      if (alreadyPresent) continue
      alreadyPresent = true
      tags.push([...tag])
      continue
    }
    tags.push([...tag])
  }
  if (present && !alreadyPresent) {
    tags.push(['p', target])
  }
  const created_at = Math.max(nowSec, (base?.created_at ?? 0) + 1)
  return {
    kind,
    created_at,
    tags,
    content: typeof base?.content === 'string' ? base.content : '',
  }
}

export function extractContactPubkeys(event: Event | null | undefined): Set<string> {
  const out = new Set<string>()
  if (!event || event.kind !== 3) return out
  for (const tag of event.tags) {
    if (tag[0] === 'p' && isHexPubkey(tag[1]) && tag[1] !== event.pubkey) {
      out.add(tag[1])
    }
  }
  return out
}

const latestContactsByViewer = new Map<string, Event>()

export function recordContactsEvent(event: Event): void {
  if (event.kind !== 3 || !isBoundedGraphEvent(event)) return
  const prev = latestContactsByViewer.get(event.pubkey)
  if (isNewerReplaceable(event, prev)) {
    latestContactsByViewer.set(event.pubkey, event)
  }
}

export async function readLatestContactsEvent(
  owner: string,
  signal: AbortSignal,
  relays: readonly string[] = directoryRelays,
  timeoutMs = 2800,
): Promise<{ event: Event | null; settled: boolean }> {
  return readLatestList(3, owner, signal, relays, timeoutMs)
}

async function readLatestList(
  kind: 3 | 10000,
  owner: string,
  signal: AbortSignal,
  relays: readonly string[],
  timeoutMs = 2800,
) {
  signal.throwIfAborted()
  if (!isHexPubkey(owner)) throw new Error('Invalid profile.')
  let newest: Event | null = null
  let rejected = false
  let budget = Math.max(12, relays.length * 4)
  const { events, settled } = await queryPublicNostr(
    [{ kinds: [kind], authors: [owner], limit: 1 }],
    {
      signal,
      timeoutMs,
      relays,
      cache: 'network-only',
      // A peer or index miss cannot establish that the viewer has no mute list.
      includeP2P: kind === 3,
      includeIndex: kind === 3 ? undefined : false,
      beforeVerify(e) {
        if (e.kind !== kind || e.pubkey !== owner) return false
        if (--budget >= 0 && isBoundedGraphEvent(e as Event)) return true
        rejected = true
        return false
      },
    },
  )
  for (const event of events) {
    if (isNewerReplaceable(event, newest)) newest = event
  }
  signal.throwIfAborted()
  if (newest) {
    if (kind === 3) recordContactsEvent(newest)
    else rememberVerifiedMuteList(newest)
  }
  return { event: newest, settled, rejected }
}

// --- Reactive Relations Store ---

export interface UserRelationsState {
  viewer: string | null
  favorites: ReadonlySet<string>
  mutualFavorites: ReadonlySet<string>
  followPending: ReadonlySet<string>
  mutePending: boolean
  version: number
}

let activeViewer: string | null = null
let activeFavorites = new Set<string>()
let activeMutualFavorites = new Set<string>()
let followPending = new Set<string>()
const pendingMuteLists = new Set<string>()
let version = 0

function makeState(): UserRelationsState {
  return {
    viewer: activeViewer,
    favorites: activeFavorites,
    mutualFavorites: activeMutualFavorites,
    followPending,
    mutePending: activeViewer !== null && pendingMuteLists.has(activeViewer),
    version,
  }
}

const relationsStore = writable<UserRelationsState>(makeState())

export const userRelations = {
  subscribe: relationsStore.subscribe,
}

function emit() {
  version++
  relationsStore.set(makeState())
}

export function setRelationsViewer(viewer: string | null): void {
  const normalized = viewer && isHexPubkey(viewer) ? viewer : null
  if (normalized === activeViewer) return
  activeViewer = normalized
  activeFavorites = scanFavoritePubkeys(normalized)
  activeMutualFavorites = scanMutualFavorites(normalized)
  followPending = new Set()
  emit()
}

export function refreshRelations(): void {
  if (!activeViewer) return
  activeFavorites = scanFavoritePubkeys(activeViewer)
  activeMutualFavorites = scanMutualFavorites(activeViewer)
  emit()
}

async function syncRelationsToFriendChat(viewer: string): Promise<void> {
  try {
    const [{ directFollowsFor }, { syncFriendChatAllowed }] = await Promise.all([
      import('./publisher-directory.ts'),
      import('./friend-chat.ts'),
    ])
    const allowed = new Set<string>([
      ...directFollowsFor(viewer),
      ...scanMutualFavorites(viewer),
    ])
    syncFriendChatAllowed(viewer, allowed)
  } catch {
    /* Friend chat optional. */
  }
}

interface ListUpdateOptions {
  signer?: PresenceSigner
  relays?: readonly string[]
  signal?: AbortSignal
  readTimeoutMs?: number
  ingest?: (events: readonly Event[]) => Promise<void>
}

export async function togglePublicMute(
  viewer: string,
  targetPubkey: string,
  muted: boolean,
  options: ListUpdateOptions = {},
): Promise<Event> {
  if (!isHexPubkey(viewer) || !isHexPubkey(targetPubkey) || viewer === targetPubkey) {
    throw new Error('Invalid profile.')
  }
  // Kind 10000 replaces the whole list, so lock by account, not by subject.
  if (pendingMuteLists.has(viewer)) throw new Error('Mute update already in progress.')
  const { relays = directoryRelays, signal = AbortSignal.timeout(12_000) } = options
  pendingMuteLists.add(viewer)
  emit()
  try {
    const { ensureGraph, ingestGraphEvents } = await import('./publisher-directory.ts')
    const [{ settled, rejected }, graph] = await Promise.all([
      readLatestList(10000, viewer, signal, relays, options.readTimeoutMs),
      ensureGraph(),
    ])
    signal.throwIfAborted()
    const base = latestMuteList(viewer)
    // The graph alone lacks thread tags, relay hints and encrypted private entries.
    const knownTime = graph?.getMuteListCreatedAt(viewer)
    if (
      rejected ||
      (!base && (!settled || !muted)) ||
      (knownTime !== undefined && (!base || knownTime > base.created_at))
    ) {
      throw new Error('Couldn’t check your current mute list. Try again when relays are reachable.')
    }
    const draft = buildUpdatedList(10000, base, targetPubkey, muted)
    const expectedId = getEventHash({ ...draft, pubkey: viewer })
    const signer = options.signer ?? (await resolveBrowserSigner(viewer))
    signal.throwIfAborted()
    if (!signer || signer.pubkey !== viewer) throw new Error('Sign in to update your public mute list.')
    const signed = await signer.signEvent(draft)
    signal.throwIfAborted()
    if (!signed || signed.id !== expectedId || !isBoundedGraphEvent(signed) || !verifyEvent(structuredClone(signed))) {
      throw new Error('Couldn’t sign the mute update.')
    }
    if (latestMuteList(viewer)?.id !== base?.id) throw new Error('Your mute list changed. Please try again.')
    const result = await publishPublicNostr(signed, { relays, includeP2P: true })
    if (!result.relayAccepted) throw new Error('Couldn’t publish your mute update to relays.')
    rememberVerifiedMuteList(signed)
    await (options.ingest ?? ingestGraphEvents)([signed])
    return signed
  } finally {
    pendingMuteLists.delete(viewer)
    emit()
  }
}

export async function togglePublicFollow(
  viewer: string,
  targetPubkey: string,
  nextFollowing: boolean,
  options?: ListUpdateOptions & { displayName?: string | null },
): Promise<Event> {
  if (!isHexPubkey(viewer) || !isHexPubkey(targetPubkey) || viewer === targetPubkey) {
    throw new Error('Invalid profile.')
  }
  if (followPending.has(targetPubkey)) {
    throw new Error('Follow update already in progress.')
  }
  const relays = options?.relays ?? directoryRelays
  const signal = options?.signal ?? AbortSignal.timeout(12_000)

  const nextPending = new Set(followPending)
  nextPending.add(targetPubkey)
  followPending = nextPending
  emit()

  try {
    const { event: remote, settled } = await readLatestContactsEvent(
      viewer,
      signal,
      relays,
      options?.readTimeoutMs,
    )
    const cached = latestContactsByViewer.get(viewer) ?? null
    const base = remote && isNewerReplaceable(remote, cached) ? remote : cached

    // Refuse to fabricate a fresh kind-3 list if relays never responded and we have no cached list.
    if (!base && !settled) {
      throw new Error('Couldn’t check your current follow list. Try again when relays are reachable.')
    }

    const draft = buildUpdatedContactsEvent(base, targetPubkey, nextFollowing)
    const signer = options?.signer ?? (await resolveBrowserSigner(viewer))
    if (!signer || signer.pubkey !== viewer) {
      throw new Error('Sign in to update your public follow list.')
    }
    const signed = await signer.signEvent(draft)
    if (!signed || signed.pubkey !== viewer || signed.kind !== 3 || !verifyEvent(signed)) {
      throw new Error('Couldn’t sign the follow update.')
    }

    const pub = await publishPublicNostr(signed, { relays, includeP2P: true })
    if (!pub.accepted) {
      throw new Error('Couldn’t publish your follow update to relays.')
    }

    recordContactsEvent(signed)
    if (options?.ingest) {
      await options.ingest([signed])
    } else {
      const { ingestGraphEvents } = await import('./publisher-directory.ts')
      await ingestGraphEvents([signed])
    }

    if (nextFollowing) {
      rememberContact(viewer, targetPubkey, options?.displayName)
    }
    void syncRelationsToFriendChat(viewer)
    return signed
  } finally {
    const donePending = new Set(followPending)
    donePending.delete(targetPubkey)
    followPending = donePending
    emit()
  }
}
