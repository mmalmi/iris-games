import type { DirectMessage, QueueStorageLike } from './friend-chat.ts'
import type { MessagePolicy } from './playtime.ts'
import { isHexPubkey } from './publisher-trust.ts'

const HOUR_MS = 3_600_000
const WEEK_MS = 7 * 24 * HOUR_MS
const MAX_HISTORY = 256
const MAX_RECENT = 128
const MAX_APPROVED = 64
const MAX_REQUESTS = 10
const PLAYER_KEY = 'iris-games.played-with.v1:'

function recentPlayers(owner: string, storage: QueueStorageLike | null, now: number) {
  const players = new Map<string, number>()
  try {
    const raw = storage?.getItem(PLAYER_KEY + owner)
    if (!raw || raw.length > 16_384) return players
    const entries = JSON.parse(raw)
    if (Array.isArray(entries)) {
      for (const pair of entries.slice(-MAX_RECENT)) {
        if (!Array.isArray(pair)) continue
        const [pk, t] = pair
        if (isHexPubkey(pk) && pk !== owner && typeof t === 'number' && t <= now && t > now - WEEK_MS) {
          players.set(pk, t)
        }
      }
    }
  } catch {
    // Missing or malformed records never grant permission.
  }
  return players
}

// Playing online doesn't require turning on public presence. Keep only the
// peer and time locally, independently from the live messaging session.
export function recordRecentPlayers(
  owner: string,
  storage: QueueStorageLike | null,
  keys: Iterable<string>,
  now: number,
  players = recentPlayers(owner, storage, now),
) {
  let changed = false
  for (const pk of keys) {
    if (!isHexPubkey(pk) || pk === owner) continue
    const last = players.get(pk)
    if (last !== undefined && last <= now && now - last < 60_000) continue
    players.delete(pk)
    players.set(pk, now)
    if (players.size > MAX_RECENT) players.delete(players.keys().next().value!)
    changed = true
  }
  if (!changed) return
  try {
    storage?.setItem(PLAYER_KEY + owner, JSON.stringify([...players]))
  } catch {
    // Messaging can still use the in-memory roster.
  }
}

// All ages are receipt times on this device. Nothing in this inbox goes into
// the social graph, public presence, a call allowlist or a game package.
export class MessageRequests {
  private readonly owner: string
  private readonly storage: QueueStorageLike | null
  private readonly key: string
  private readonly now: () => number
  private policy: MessagePolicy
  private readonly players: Map<string, number>
  private readonly declined = new Map<string, number>()
  private readonly approved = new Set<string>()
  private readonly inbox = new Map<string, DirectMessage>()
  private readonly arrivals = new Map<string, number>()

  constructor(options: {
    viewer: string
    policy: MessagePolicy
    storage: QueueStorageLike | null
    now: () => number
    restore: (item: DirectMessage) => DirectMessage | undefined
  }) {
    this.owner = options.viewer
    this.key = 'iris-games.dm-requests.v1:' + this.owner
    this.storage = options.storage
    this.now = options.now
    this.policy = options.policy
    this.players = recentPlayers(this.owner, this.storage, this.now())
    try {
      const raw = this.storage?.getItem(this.key)
      if (!raw || raw.length > 100_000) return
      const doc = JSON.parse(raw)
      const now = this.now()
      const valid = (t: unknown): t is number => typeof t === 'number' && t <= now && t > now - WEEK_MS
      const list = (items: unknown, limit: number) => Array.isArray(items) ? items.slice(-limit) : []
      const loadTimes = (target: Map<string, number>, entries: unknown, limit: number) => {
        for (const pair of list(entries, limit)) {
          if (Array.isArray(pair) && isHexPubkey(pair[0]) && valid(pair[1])) target.set(pair[0], pair[1])
        }
      }
      loadTimes(this.declined, doc?.declined, MAX_HISTORY)
      loadTimes(this.arrivals, doc?.arrivals, MAX_HISTORY)
      for (const pk of list(doc?.approved, MAX_APPROVED)) {
        if (isHexPubkey(pk) && pk !== this.owner) this.approved.add(pk)
      }
      if (this.policy !== 'friends') {
        for (const item of list(doc?.requests, MAX_REQUESTS)) {
          if (!isHexPubkey(item?.from) || item.from === this.owner || !valid(item.createdAt)) continue
          const restored = options.restore(item)
          if (restored && this.eligible(item.from)) this.inbox.set(item.from, restored)
        }
      }
      this.save()
    } catch {
      // Storage is optional. Invalid entries never establish a friendship.
    }
  }

  private save() {
    try {
      this.storage?.setItem(this.key, JSON.stringify({
        declined: [...this.declined],
        approved: [...this.approved],
        requests: [...this.inbox.values()],
        arrivals: [...this.arrivals],
      }))
    } catch {
      // Continue with the in-memory limits.
    }
  }

  private prune() {
    const now = this.now()
    const cutoff = now - WEEK_MS
    for (const times of [this.players, this.declined, this.arrivals]) {
      for (const [pk, t] of times) if (t <= cutoff || t > now) times.delete(pk)
    }
    for (const [pk, m] of this.inbox) {
      if (m.createdAt <= cutoff || !this.eligible(pk)) this.inbox.delete(pk)
    }
  }

  setPolicy(next: MessagePolicy) {
    if (this.policy === next) return
    this.policy = next
    this.prune()
    this.save()
  }

  rememberPlayers(keys: Iterable<string>) {
    if (this.policy === 'friends') return
    this.prune()
    recordRecentPlayers(this.owner, this.storage, keys, this.now(), this.players)
  }

  private eligible(pk: string) {
    const cutoff = this.now() - WEEK_MS
    const rejected = this.declined.get(pk)
    if (rejected !== undefined && rejected > cutoff) return false
    const played = this.players.get(pk)
    return this.policy === 'everyone' || (this.policy === 'recent' && played !== undefined && played > cutoff)
  }

  allows(pk: string) {
    return this.policy !== 'friends' && this.approved.has(pk)
  }

  canRequest(pk: string, id?: string) {
    if (!this.eligible(pk)) return false
    const existing = this.inbox.get(pk)
    if (existing && existing.createdAt > this.now() - WEEK_MS) return !id || existing.id === id
    this.prune()
    if (this.inbox.size >= MAX_REQUESTS || this.arrivals.has(pk) || this.arrivals.size >= MAX_HISTORY) return false
    const hourAgo = this.now() - HOUR_MS
    let received = 0
    for (const time of this.arrivals.values()) if (time > hourAgo && ++received >= MAX_REQUESTS) return false
    return true
  }

  add(msg: DirectMessage) {
    if (!this.canRequest(msg.from, msg.id) || this.inbox.has(msg.from)) return false
    this.inbox.set(msg.from, msg)
    this.arrivals.set(msg.from, this.now())
    this.save()
    return true
  }

  requests() {
    this.prune()
    return [...this.inbox.values()].reverse()
  }

  approve(pk: string, alreadyFriend = false): DirectMessage | undefined {
    if (this.policy === 'friends' || this.approved.has(pk)) return
    this.prune()
    const msg = this.inbox.get(pk)
    this.inbox.delete(pk)
    this.declined.delete(pk)
    if (!alreadyFriend) this.approved.add(pk)
    if (this.approved.size > MAX_APPROVED) this.approved.delete(this.approved.values().next().value!)
    this.save()
    return msg
  }

  decline(pk: string) {
    if (!this.inbox.delete(pk)) return
    this.declined.set(pk, this.now())
    if (this.declined.size > MAX_HISTORY) this.declined.delete(this.declined.keys().next().value!)
    this.save()
  }
}
