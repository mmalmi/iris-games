import { writable } from 'svelte/store'
import { createContactMemoryStore } from '@iris/svelte-ui/contactMemoryStore'
import { SimplePool } from 'nostr-tools/pool'
import { verifyEvent, type Event, type EventTemplate } from 'nostr-tools/pure'
import { directoryRelays } from './relays.ts'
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

// --- Public Follow (Nostr kind 3) ---

export function isNewerReplaceable(candidate: Event, existing: Event | null | undefined): boolean {
  if (!existing) return true
  if (candidate.created_at !== existing.created_at) return candidate.created_at > existing.created_at
  return candidate.id < existing.id
}

function isBoundedContactsEvent(e: Event): boolean {
  if (e.kind !== 3 || !isHexPubkey(e.pubkey) || !isHexPubkey(e.id)) return false
  if (typeof e.sig !== 'string' || e.sig.length !== 128) return false
  if (typeof e.content !== 'string' || e.content.length > 16384) return false
  if (!Number.isSafeInteger(e.created_at) || e.created_at < 0 || e.created_at > Date.now() / 1000 + 300)
    return false
  if (!Array.isArray(e.tags) || e.tags.length > 8192) return false
  let remaining = 1024 * 1024
  return e.tags.every(
    (tag) =>
      Array.isArray(tag) &&
      tag.length <= 16 &&
      tag.every((item) => typeof item === 'string' && item.length <= 1024 && (remaining -= item.length) >= 0),
  )
}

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
  if (!isHexPubkey(targetPubkey)) throw new Error('Invalid profile.')
  const target = targetPubkey.toLowerCase()
  const tags: string[][] = []
  let alreadyPresent = false
  for (const tag of base?.tags ?? []) {
    if (!Array.isArray(tag) || typeof tag[0] !== 'string') continue
    if (tag[0] === 'p' && typeof tag[1] === 'string' && tag[1].toLowerCase() === target) {
      if (!nextFollowing) continue
      if (alreadyPresent) continue
      alreadyPresent = true
      tags.push([...tag])
      continue
    }
    tags.push([...tag])
  }
  if (nextFollowing && !alreadyPresent) {
    tags.push(['p', target])
  }
  const created_at = Math.max(nowSec, (base?.created_at ?? 0) + 1)
  return {
    kind: 3,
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
  if (!isBoundedContactsEvent(event)) return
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
  signal.throwIfAborted()
  if (!isHexPubkey(owner)) throw new Error('Invalid profile.')
  const pool = new SimplePool({ enableReconnect: false })
  let newest: Event | null = null
  let settled = false
  let budget = Math.max(12, relays.length * 4)
  pool.verifyEvent = (e) => {
    if (--budget < 0 || e.pubkey !== owner || !isBoundedContactsEvent(e)) return false
    return verifyEvent(e)
  }
  const abort = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  const subs: ReturnType<InstanceType<typeof SimplePool>['subscribe']>[] = []
  try {
    await Promise.all(
      relays.map(
        (relay) =>
          new Promise<void>((resolve) => {
            let done = false
            const finish = () => {
              if (done) return
              done = true
              abort.removeEventListener('abort', finish)
              resolve()
            }
            abort.addEventListener('abort', finish, { once: true })
            const sub = pool.subscribe(
              [relay],
              { kinds: [3], authors: [owner], limit: 1 },
              {
                abort,
                // Keep SimplePool's internal synthetic EOSE beyond our own timeout so stalled relays never fake EOSE.
                maxWait: timeoutMs + 5000,
                onevent(event) {
                  settled = true
                  if (isNewerReplaceable(event, newest)) newest = event
                },
                oneose() {
                  if (!abort.aborted) settled = true
                  finish()
                },
                onclose: finish,
              },
            )
            subs.push(sub)
          }),
      ),
    )
  } finally {
    await Promise.allSettled(subs.map((sub) => sub.close()))
    await Promise.resolve()
    pool.destroy()
  }
  signal.throwIfAborted()
  if (newest) recordContactsEvent(newest)
  return { event: newest, settled }
}

// --- Reactive Relations Store ---

export interface UserRelationsState {
  viewer: string | null
  favorites: ReadonlySet<string>
  mutualFavorites: ReadonlySet<string>
  followPending: ReadonlySet<string>
  version: number
}

let activeViewer: string | null = null
let activeFavorites = new Set<string>()
let activeMutualFavorites = new Set<string>()
let followPending = new Set<string>()
let version = 0

function makeState(): UserRelationsState {
  return {
    viewer: activeViewer,
    favorites: activeFavorites,
    mutualFavorites: activeMutualFavorites,
    followPending,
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
      ...scanFavoritePubkeys(viewer),
    ])
    syncFriendChatAllowed(viewer, allowed)
  } catch {
    /* Friend chat optional. */
  }
}

export async function togglePublicFollow(
  viewer: string,
  targetPubkey: string,
  nextFollowing: boolean,
  options?: {
    displayName?: string | null
    signer?: PresenceSigner
    relays?: readonly string[]
    signal?: AbortSignal
    readTimeoutMs?: number
    ingest?: (events: readonly Event[]) => Promise<void>
  },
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

    const pool = new SimplePool({ enableReconnect: false })
    let published = false
    try {
      const results = await Promise.allSettled(pool.publish([...relays], signed))
      published = results.some((r) => r.status === 'fulfilled')
    } finally {
      pool.destroy()
    }
    if (!published) {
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
