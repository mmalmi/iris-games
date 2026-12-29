import { isHexPubkey } from './publisher-trust.ts'

const HOUR_MS = 3_600_000
const WEEK_MS = 7 * 24 * HOUR_MS
const MAX_RECENT = 128
const PLAYER_KEY = 'iris-games.played-with.v1:'

export type RecentStorageLike = Pick<Storage, 'getItem' | 'setItem'>

export function readRecentPlayers(
  owner: string,
  storage: RecentStorageLike | null,
  now = Date.now(),
): Map<string, number> {
  const players = new Map<string, number>()
  if (!isHexPubkey(owner)) return players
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

export function readRecentPlayerSet(
  owner: string,
  storage: RecentStorageLike | null,
  now = Date.now(),
): Set<string> {
  return new Set(readRecentPlayers(owner, storage, now).keys())
}

/**
 * Record verified multiplayer session peers locally so `recent` friend request policy
 * can allow requests from players you've played with in the last 7 days.
 */
export function recordRecentPlayers(
  owner: string,
  storage: RecentStorageLike | null,
  keys: Iterable<string>,
  now = Date.now(),
  players = readRecentPlayers(owner, storage, now),
) {
  if (!isHexPubkey(owner)) return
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
    // Storage persistence is optional.
  }
}
