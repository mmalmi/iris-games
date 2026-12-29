import {
  generatePresenceChannel,
  isValidFriendGrant,
  isValidPresenceChannel,
  type FriendPresenceGrant,
  type OpenedFriendWrap,
  type PresenceChannel,
} from './presence.ts'
import type { FriendRequestPolicy } from './playtime.ts'
import { isHexPubkey } from './publisher-trust.ts'

export const FRIENDS_STORE_PREFIX = 'iris-games.friends.v1:'
const HOUR_MS = 3_600_000
const WEEK_MS = 7 * 24 * HOUR_MS
const MAX_FRIENDS = 128
const MAX_OUTGOING = 64
const MAX_INCOMING = 20
const MAX_DISMISSED = 256
const MAX_ARRIVALS = 256
const MAX_SEEN_WRAPS = 512

export type FriendsStorageLike = Pick<Storage, 'getItem' | 'setItem'>

export interface StoredFriend {
  pubkey: string
  addedAt: number
  name?: string
  grant?: FriendPresenceGrant
  /** Our own channel epoch most recently delivered to this friend. */
  grantedEpoch?: number
}

export interface OutgoingFriendRequest {
  pubkey: string
  sentAt: number
  name?: string
}

export interface IncomingFriendRequest {
  pubkey: string
  receivedAt: number
  name?: string
  grant?: FriendPresenceGrant
}

export type FriendRelationStatus = 'none' | 'outgoing' | 'incoming' | 'friends'

export type WrapIngestOutcome =
  | { action: 'ignored' }
  | { action: 'incoming_request'; pubkey: string }
  | { action: 'grant_updated'; pubkey: string }
  | { action: 'send_grant'; pubkey: string; promoted: boolean }

interface PersistedFriendsDoc {
  v: 1
  channel?: PresenceChannel
  lastPresenceSec?: number
  friends: StoredFriend[]
  outgoing: OutgoingFriendRequest[]
  incoming: IncomingFriendRequest[]
  dismissed: [string, number][]
  arrivals: [string, number][]
  seenWraps: string[]
}

function cleanName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const out = Array.from(value.replace(/[\p{Cc}\p{Bidi_Control}\p{Cs}]/gu, '').trim())
    .slice(0, 40)
    .join('')
  return out || undefined
}

function validTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/**
 * Local-only per-account friends & encrypted presence grant store.
 * Never publishes or reads public Nostr `kind: 3` friend lists.
 */
export class LocalFriendsStore {
  readonly owner: string
  private readonly storage: FriendsStorageLike | null
  private readonly key: string
  private readonly now: () => number

  private channel: PresenceChannel | null = null
  private lastPresenceSec = 0
  private readonly friends = new Map<string, StoredFriend>()
  private readonly outgoing = new Map<string, OutgoingFriendRequest>()
  private readonly incoming = new Map<string, IncomingFriendRequest>()
  private readonly dismissed = new Map<string, number>()
  private readonly arrivals = new Map<string, number>()
  private readonly seenWraps = new Set<string>()

  constructor(options: {
    owner: string
    storage?: FriendsStorageLike | null
    now?: () => number
  }) {
    if (!isHexPubkey(options.owner)) throw new Error('Invalid account.')
    this.owner = options.owner
    this.storage = options.storage === undefined ? defaultFriendsStorage() : options.storage
    this.key = FRIENDS_STORE_PREFIX + this.owner
    this.now = options.now ?? (() => Date.now())
    this.load()
  }

  private load() {
    if (!this.storage) return
    try {
      const raw = this.storage.getItem(this.key)
      if (!raw || raw.length > 262_144) return
      const doc = JSON.parse(raw) as Partial<PersistedFriendsDoc>
      if (doc?.v !== 1) return

      if (isValidPresenceChannel(doc.channel)) {
        this.channel = { ...doc.channel }
      }
      if (typeof doc.lastPresenceSec === 'number' && Number.isSafeInteger(doc.lastPresenceSec) && doc.lastPresenceSec > 0) {
        this.lastPresenceSec = doc.lastPresenceSec
      }

      const now = this.now()
      const cutoff = now - WEEK_MS

      if (Array.isArray(doc.friends)) {
        for (const item of doc.friends.slice(0, MAX_FRIENDS)) {
          if (!item || typeof item !== 'object') continue
          if (!isHexPubkey(item.pubkey) || item.pubkey === this.owner) continue
          const grant =
            item.grant && isValidFriendGrant(item.grant) && item.grant.pubkey === item.pubkey
              ? { ...item.grant }
              : undefined
          const grantedEpoch =
            typeof item.grantedEpoch === 'number' && Number.isSafeInteger(item.grantedEpoch) && item.grantedEpoch >= 1
              ? item.grantedEpoch
              : undefined
          this.friends.set(item.pubkey, {
            pubkey: item.pubkey,
            addedAt: validTimestamp(item.addedAt) ? item.addedAt : now,
            ...(cleanName(item.name) ? { name: cleanName(item.name) } : {}),
            ...(grant ? { grant } : {}),
            ...(grantedEpoch ? { grantedEpoch } : {}),
          })
        }
      }

      if (Array.isArray(doc.outgoing)) {
        for (const item of doc.outgoing.slice(0, MAX_OUTGOING)) {
          if (!item || typeof item !== 'object') continue
          if (!isHexPubkey(item.pubkey) || item.pubkey === this.owner || this.friends.has(item.pubkey)) continue
          this.outgoing.set(item.pubkey, {
            pubkey: item.pubkey,
            sentAt: validTimestamp(item.sentAt) ? item.sentAt : now,
            ...(cleanName(item.name) ? { name: cleanName(item.name) } : {}),
          })
        }
      }

      if (Array.isArray(doc.dismissed)) {
        for (const pair of doc.dismissed.slice(-MAX_DISMISSED)) {
          if (
            Array.isArray(pair) &&
            isHexPubkey(pair[0]) &&
            validTimestamp(pair[1]) &&
            pair[1] <= now &&
            pair[1] > cutoff
          ) {
            this.dismissed.set(pair[0], pair[1])
          }
        }
      }

      if (Array.isArray(doc.arrivals)) {
        for (const pair of doc.arrivals.slice(-MAX_ARRIVALS)) {
          if (
            Array.isArray(pair) &&
            isHexPubkey(pair[0]) &&
            validTimestamp(pair[1]) &&
            pair[1] <= now &&
            pair[1] > cutoff
          ) {
            this.arrivals.set(pair[0], pair[1])
          }
        }
      }

      if (Array.isArray(doc.incoming)) {
        for (const item of doc.incoming.slice(0, MAX_INCOMING)) {
          if (!item || typeof item !== 'object') continue
          if (
            !isHexPubkey(item.pubkey) ||
            item.pubkey === this.owner ||
            this.friends.has(item.pubkey) ||
            this.outgoing.has(item.pubkey) ||
            this.dismissed.has(item.pubkey)
          ) {
            continue
          }
          if (!validTimestamp(item.receivedAt) || item.receivedAt <= cutoff || item.receivedAt > now) continue
          const grant =
            item.grant && isValidFriendGrant(item.grant) && item.grant.pubkey === item.pubkey
              ? { ...item.grant }
              : undefined
          this.incoming.set(item.pubkey, {
            pubkey: item.pubkey,
            receivedAt: item.receivedAt,
            ...(cleanName(item.name) ? { name: cleanName(item.name) } : {}),
            ...(grant ? { grant } : {}),
          })
        }
      }

      if (Array.isArray(doc.seenWraps)) {
        for (const id of doc.seenWraps.slice(-MAX_SEEN_WRAPS)) {
          if (isHexPubkey(id)) this.seenWraps.add(id)
        }
      }
    } catch {
      /* Ignore corrupted local store; never fabricate friendships. */
    }
  }

  private save() {
    if (!this.storage) return
    try {
      const doc: PersistedFriendsDoc = {
        v: 1,
        ...(this.channel ? { channel: this.channel } : {}),
        ...(this.lastPresenceSec > 0 ? { lastPresenceSec: this.lastPresenceSec } : {}),
        friends: [...this.friends.values()],
        outgoing: [...this.outgoing.values()],
        incoming: [...this.incoming.values()],
        dismissed: [...this.dismissed],
        arrivals: [...this.arrivals],
        seenWraps: [...this.seenWraps],
      }
      this.storage.setItem(this.key, JSON.stringify(doc))
    } catch {
      /* Storage persistence is optional. */
    }
  }

  private prune() {
    const now = this.now()
    const cutoff = now - WEEK_MS
    let changed = false
    for (const map of [this.dismissed, this.arrivals]) {
      for (const [pk, at] of map) {
        if (at <= cutoff || at > now) {
          map.delete(pk)
          changed = true
        }
      }
    }
    for (const [pk, req] of this.incoming) {
      if (req.receivedAt <= cutoff || req.receivedAt > now || this.dismissed.has(pk)) {
        this.incoming.delete(pk)
        changed = true
      }
    }
    if (changed) this.save()
  }

  getChannel(): PresenceChannel | null {
    return this.channel ? { ...this.channel } : null
  }

  nextPresenceTimestampSec(): number {
    const next = Math.max(Math.floor(this.now() / 1000), this.lastPresenceSec + 1)
    this.lastPresenceSec = next
    this.save()
    return next
  }

  ensureChannel(): PresenceChannel {
    if (!this.channel || !isValidPresenceChannel(this.channel)) {
      this.channel = generatePresenceChannel(0, Math.floor(this.now() / 1000))
      this.save()
    }
    return { ...this.channel }
  }

  rotateChannel(): { oldChannel: PresenceChannel | null; nextChannel: PresenceChannel } {
    const oldChannel = this.channel ? { ...this.channel } : null
    const nextChannel = generatePresenceChannel(oldChannel?.epoch ?? 0, Math.floor(this.now() / 1000))
    this.channel = nextChannel
    for (const friend of this.friends.values()) {
      delete friend.grantedEpoch
    }
    this.save()
    return { oldChannel, nextChannel: { ...nextChannel } }
  }

  hasSeenWrap(wrapId: string): boolean {
    return this.seenWraps.has(wrapId)
  }

  markSeenWrap(wrapId: string) {
    if (!isHexPubkey(wrapId) || this.seenWraps.has(wrapId)) return
    this.seenWraps.add(wrapId)
    if (this.seenWraps.size > MAX_SEEN_WRAPS) {
      this.seenWraps.delete(this.seenWraps.values().next().value!)
    }
    this.save()
  }

  isFriend(pubkey: string): boolean {
    return this.friends.has(pubkey)
  }

  statusFor(pubkey: string): FriendRelationStatus {
    if (this.friends.has(pubkey)) return 'friends'
    if (this.incoming.has(pubkey)) return 'incoming'
    if (this.outgoing.has(pubkey)) return 'outgoing'
    return 'none'
  }

  getFriends(): StoredFriend[] {
    return [...this.friends.values()].map((f) => ({
      ...f,
      ...(f.grant ? { grant: { ...f.grant } } : {}),
    }))
  }

  getFriendPubkeys(): Set<string> {
    return new Set(this.friends.keys())
  }

  getGrants(): FriendPresenceGrant[] {
    const out: FriendPresenceGrant[] = []
    for (const friend of this.friends.values()) {
      if (friend.grant && isValidFriendGrant(friend.grant)) {
        out.push({ ...friend.grant })
      }
    }
    return out
  }

  getGrantsByChannelPk(): Map<string, FriendPresenceGrant> {
    const map = new Map<string, FriendPresenceGrant>()
    for (const friend of this.friends.values()) {
      if (friend.grant && isValidFriendGrant(friend.grant)) {
        map.set(friend.grant.channelPk, { ...friend.grant })
      }
    }
    return map
  }

  getOutgoingRequests(): OutgoingFriendRequest[] {
    return [...this.outgoing.values()].map((r) => ({ ...r }))
  }

  getIncomingRequests(): IncomingFriendRequest[] {
    this.prune()
    return [...this.incoming.values()].reverse().map((r) => ({
      ...r,
      ...(r.grant ? { grant: { ...r.grant } } : {}),
    }))
  }

  pruneIncomingByPolicy(policy: FriendRequestPolicy, recentPlayers: ReadonlySet<string>): boolean {
    this.prune()
    let changed = false
    for (const [pk] of this.incoming) {
      if (policy === 'off' || (policy === 'recent' && !recentPlayers.has(pk))) {
        this.incoming.delete(pk)
        changed = true
      }
    }
    if (changed) this.save()
    return changed
  }

  listPendingGrants(): string[] {
    const ch = this.channel
    if (!ch) return [...this.friends.keys()]
    const out: string[] = []
    for (const friend of this.friends.values()) {
      if (friend.grantedEpoch !== ch.epoch) out.push(friend.pubkey)
    }
    return out
  }

  markGrantDelivered(pubkey: string, epoch: number) {
    const friend = this.friends.get(pubkey)
    if (!friend) return
    if (friend.grantedEpoch === epoch) return
    friend.grantedEpoch = epoch
    this.save()
  }

  /**
   * Request a friendship with `pubkey`.
   * If `pubkey` already requested us, immediately promotes to mutual friends.
   */
  requestFriend(
    pubkey: string,
    name?: string | null,
  ): { status: 'friends'; needsGrant: boolean } | { status: 'outgoing'; needsRequest: boolean } {
    if (!isHexPubkey(pubkey) || pubkey === this.owner) throw new Error('Invalid profile.')
    const label = cleanName(name)
    this.dismissed.delete(pubkey)

    const existing = this.friends.get(pubkey)
    if (existing) {
      if (label && !existing.name) existing.name = label
      const ch = this.ensureChannel()
      this.save()
      return { status: 'friends', needsGrant: existing.grantedEpoch !== ch.epoch }
    }

    const incoming = this.incoming.get(pubkey)
    if (incoming) {
      this.incoming.delete(pubkey)
      this.outgoing.delete(pubkey)
      this.ensureChannel()
      this.addFriendRecord(pubkey, label ?? incoming.name, incoming.grant)
      this.save()
      return { status: 'friends', needsGrant: true }
    }

    const prevOutgoing = this.outgoing.get(pubkey)
    if (prevOutgoing) {
      if (label && !prevOutgoing.name) prevOutgoing.name = label
      this.save()
      return { status: 'outgoing', needsRequest: false }
    }

    if (this.outgoing.size >= MAX_OUTGOING) {
      const oldest = this.outgoing.keys().next().value
      if (oldest) this.outgoing.delete(oldest)
    }
    this.outgoing.set(pubkey, {
      pubkey,
      sentAt: this.now(),
      ...(label ? { name: label } : {}),
    })
    this.save()
    return { status: 'outgoing', needsRequest: true }
  }

  /** Accept a pending incoming friend request. */
  acceptRequest(pubkey: string, name?: string | null): boolean {
    if (!isHexPubkey(pubkey) || pubkey === this.owner) return false
    const incoming = this.incoming.get(pubkey)
    if (!incoming) return false
    this.incoming.delete(pubkey)
    this.outgoing.delete(pubkey)
    this.dismissed.delete(pubkey)
    this.ensureChannel()
    this.addFriendRecord(pubkey, cleanName(name) ?? incoming.name, incoming.grant)
    this.save()
    return true
  }

  /** Decline a pending incoming friend request and quietly ignore retries for 7 days. */
  declineRequest(pubkey: string): boolean {
    if (!this.incoming.delete(pubkey)) return false
    this.dismissed.set(pubkey, this.now())
    if (this.dismissed.size > MAX_DISMISSED) {
      this.dismissed.delete(this.dismissed.keys().next().value!)
    }
    this.save()
    return true
  }

  /** Cancel a pending outgoing friend request. */
  cancelOutgoingRequest(pubkey: string): boolean {
    if (!this.outgoing.delete(pubkey)) return false
    this.save()
    return true
  }

  /**
   * Add a mutually accepted friend directly (e.g., accepted over an authenticated in-game session).
   */
  addMutualFriend(pubkey: string, name?: string | null): { needsGrant: boolean } {
    if (!isHexPubkey(pubkey) || pubkey === this.owner) return { needsGrant: false }
    const incoming = this.incoming.get(pubkey)
    this.incoming.delete(pubkey)
    this.outgoing.delete(pubkey)
    this.dismissed.delete(pubkey)
    const ch = this.ensureChannel()
    const existing = this.friends.get(pubkey)
    if (existing) {
      const label = cleanName(name)
      if (label && !existing.name) existing.name = label
      this.save()
      return { needsGrant: existing.grantedEpoch !== ch.epoch }
    }
    this.addFriendRecord(pubkey, cleanName(name) ?? incoming?.name, incoming?.grant)
    this.save()
    return { needsGrant: true }
  }

  /**
   * Remove a friend and rotate our presence channel so they immediately lose access.
   */
  removeFriend(pubkey: string): {
    removed: boolean
    oldChannel: PresenceChannel | null
    nextChannel: PresenceChannel | null
    remainingFriends: string[]
  } {
    const hadFriend = this.friends.delete(pubkey)
    const hadOut = this.outgoing.delete(pubkey)
    const hadIn = this.incoming.delete(pubkey)
    if (!hadFriend) {
      if (hadOut || hadIn) this.save()
      return { removed: hadOut || hadIn, oldChannel: null, nextChannel: null, remainingFriends: [] }
    }
    const { oldChannel, nextChannel } = this.rotateChannel()
    return {
      removed: true,
      oldChannel,
      nextChannel,
      remainingFriends: [...this.friends.keys()],
    }
  }

  /** Process an authenticated decrypted NIP-59 friend signal. */
  applyIncomingWrap(
    opened: OpenedFriendWrap,
    policy: FriendRequestPolicy,
    recentPlayers: ReadonlySet<string>,
  ): WrapIngestOutcome {
    if (this.seenWraps.has(opened.wrapId)) return { action: 'ignored' }
    this.markSeenWrap(opened.wrapId)

    const sender = opened.sender
    if (!isHexPubkey(sender) || sender === this.owner) return { action: 'ignored' }
    this.prune()

    if (opened.signal.type === 'friend_request') {
      const existing = this.friends.get(sender)
      if (existing) {
        const ch = this.ensureChannel()
        if (existing.grantedEpoch !== ch.epoch) {
          return { action: 'send_grant', pubkey: sender, promoted: false }
        }
        return { action: 'ignored' }
      }
      const out = this.outgoing.get(sender)
      if (out) {
        // Crossed friend requests: promote immediately to mutual friends!
        this.outgoing.delete(sender)
        this.incoming.delete(sender)
        this.dismissed.delete(sender)
        this.ensureChannel()
        this.addFriendRecord(sender, out.name)
        this.save()
        return { action: 'send_grant', pubkey: sender, promoted: true }
      }
      if (!this.canAcceptIncomingRequest(sender, policy, recentPlayers)) {
        return { action: 'ignored' }
      }
      this.incoming.set(sender, { pubkey: sender, receivedAt: this.now() })
      this.arrivals.set(sender, this.now())
      if (this.arrivals.size > MAX_ARRIVALS) {
        this.arrivals.delete(this.arrivals.keys().next().value!)
      }
      this.save()
      return { action: 'incoming_request', pubkey: sender }
    }

    // opened.signal.type === 'presence_grant'
    const grant: FriendPresenceGrant = {
      pubkey: sender,
      channelPk: opened.signal.channelPk,
      readSk: opened.signal.readSk,
      epoch: opened.signal.epoch,
    }
    if (!isValidFriendGrant(grant)) return { action: 'ignored' }

    const existing = this.friends.get(sender)
    if (existing) {
      const prev = existing.grant
      if (prev && (grant.epoch < prev.epoch || (grant.epoch === prev.epoch && grant.channelPk !== prev.channelPk))) {
        return { action: 'ignored' }
      }
      existing.grant = grant
      const ch = this.ensureChannel()
      this.save()
      if (existing.grantedEpoch !== ch.epoch) {
        return { action: 'send_grant', pubkey: sender, promoted: false }
      }
      return { action: 'grant_updated', pubkey: sender }
    }

    const out = this.outgoing.get(sender)
    if (out) {
      // Recipient accepted our friend request and sent their presence grant!
      this.outgoing.delete(sender)
      this.incoming.delete(sender)
      this.dismissed.delete(sender)
      this.ensureChannel()
      this.addFriendRecord(sender, out.name, grant)
      this.save()
      return { action: 'send_grant', pubkey: sender, promoted: true }
    }

    // Unsolicited grant from someone we haven't requested yet: treat as a bounded incoming request.
    const existingIncoming = this.incoming.get(sender)
    if (existingIncoming) {
      const prev = existingIncoming.grant
      if (!prev || grant.epoch > prev.epoch) {
        existingIncoming.grant = grant
        this.save()
      }
      return { action: 'ignored' }
    }
    if (!this.canAcceptIncomingRequest(sender, policy, recentPlayers)) {
      return { action: 'ignored' }
    }
    this.incoming.set(sender, { pubkey: sender, receivedAt: this.now(), grant })
    this.arrivals.set(sender, this.now())
    if (this.arrivals.size > MAX_ARRIVALS) {
      this.arrivals.delete(this.arrivals.keys().next().value!)
    }
    this.save()
    return { action: 'incoming_request', pubkey: sender }
  }

  private canAcceptIncomingRequest(
    sender: string,
    policy: FriendRequestPolicy,
    recentPlayers: ReadonlySet<string>,
  ): boolean {
    if (policy === 'off') return false
    if (policy === 'recent' && !recentPlayers.has(sender)) return false
    if (this.dismissed.has(sender)) return false
    if (this.incoming.has(sender)) return false
    if (this.incoming.size >= MAX_INCOMING) return false
    if (this.arrivals.has(sender)) return false
    const hourAgo = this.now() - HOUR_MS
    let recentCount = 0
    for (const at of this.arrivals.values()) {
      if (at > hourAgo && ++recentCount >= MAX_INCOMING) return false
    }
    return true
  }

  private addFriendRecord(pubkey: string, name?: string, grant?: FriendPresenceGrant) {
    if (this.friends.size >= MAX_FRIENDS && !this.friends.has(pubkey)) {
      const oldest = this.friends.keys().next().value
      if (oldest) this.friends.delete(oldest)
    }
    this.friends.set(pubkey, {
      pubkey,
      addedAt: this.now(),
      ...(name ? { name } : {}),
      ...(grant ? { grant } : {}),
    })
  }
}

export function defaultFriendsStorage(): FriendsStorageLike | null {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

export function readStoredFriendPubkeys(
  viewer: string | null | undefined,
  storage = defaultFriendsStorage(),
): Set<string> {
  if (!viewer || !isHexPubkey(viewer) || !storage) return new Set()
  return new LocalFriendsStore({ owner: viewer, storage }).getFriendPubkeys()
}
