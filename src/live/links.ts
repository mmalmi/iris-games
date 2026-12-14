import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { npubEncode } from 'nostr-tools/nip19'
import type { EventTemplate } from 'nostr-tools/pure'

export const GAMES_SITE_URL = 'https://games.iris.to'

export type Broadcast = {
  host: string
  peer: string
  secret?: string
}

// No endpoint, connection policy or player-controlled game data in an invite.
// The fresh FIPS peer identifies one broadcast, even when a profile is reused.
export function parseWatch(hash: string): Broadcast | undefined {
  const match = /^#watch=([0-9a-f]{64})\.(0[23][0-9a-f]{64})(?:\.([0-9a-f]{64}))?$/.exec(hash)
  if (match) return { host: match[1], peer: match[2], secret: match[3] }
}

export function invite(room: Broadcast) {
  return '#watch=' + room.host + '.' + room.peer + (room.secret ? '.' + room.secret : '')
}

export function canonicalGamesOrigin(origin?: string): string {
  if (!origin) return GAMES_SITE_URL
  try {
    const parsed = new URL(origin)
    if (
      parsed.protocol !== 'https:' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname.endsWith('.localhost')
    ) {
      return GAMES_SITE_URL
    }
    return parsed.origin
  } catch {
    return GAMES_SITE_URL
  }
}

export function profileUrl(host: string, origin = GAMES_SITE_URL): string {
  return canonicalGamesOrigin(origin) + '/#/' + npubEncode(host)
}

export const address = (room: Broadcast) => '30311:' + room.host + ':' + room.peer

// Private viewers must present this capability inside the authenticated FIPS
// session. Neither the chat encryption key nor the original secret goes on wire.
export function mediaId(room: Broadcast) {
  return bytesToHex(sha256(utf8ToBytes('iris-games/media/v1/' + invite(room)))).slice(0, 32)
}

export function announcement(
  room: Broadcast,
  game: string,
  origin: string,
  started: number,
  updated: number,
  ended: boolean,
): EventTemplate {
  if (room.secret !== undefined) throw Error('Link-only broadcasts have no public announcement.')
  const base = canonicalGamesOrigin(origin)
  const watchUrl = base + '/' + invite(room)
  const hostProfileUrl = profileUrl(room.host, base)
  const tags = [
    ['d', room.peer],
    ['title', game + ' · Iris Games'],
    ['p', room.host, '', 'Host'],
    ['starts', String(started)],
    ['status', ended ? 'ended' : 'live'],
    ['r', watchUrl],
    ['r', hostProfileUrl],
    ['summary', `Watch live: ${watchUrl}\nProfile: ${hostProfileUrl}`],
    ['t', 'gaming'],
    ['t', 'iris-games'],
  ]
  if (ended) tags.push(['ends', String(updated)])
  return { kind: 30311, created_at: updated, tags, content: '' }
}
