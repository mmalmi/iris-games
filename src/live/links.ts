import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { buildLiveActivityTemplate, isLiveUuid, liveTreeName } from '@iris/live/activity'
import { npubEncode } from 'nostr-tools/nip19'
import type { EventTemplate } from 'nostr-tools/pure'

export const GAMES_SITE_URL = 'https://games.iris.to'
const PEER_ID_RE = /^0[23][0-9a-f]{64}$/
const LOWER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export type Broadcast = {
  host: string
  /** Lowercase UUID for public Hashtree/HLS streams, or compressed FIPS pubkey (`02`/`03`+64 hex) for FIPS/`@iris/calls` streams. */
  peer: string
  secret?: string
}

export function isFipsPeerId(value: string): boolean {
  return PEER_ID_RE.test(value)
}

export function isHashtreeStreamId(value: string): boolean {
  return LOWER_UUID_RE.test(value) && isLiveUuid(value)
}

export function isHashtreeBroadcast(room: Broadcast): boolean {
  return room.secret === undefined && isHashtreeStreamId(room.peer)
}

export function broadcastTreeName(room: Broadcast): string | undefined {
  return isHashtreeBroadcast(room) ? liveTreeName(room.peer) : undefined
}

// No endpoint, connection policy or player-controlled game data in an invite.
// Public Hashtree streams use a lowercase UUID (no secret); private/link-only
// and legacy FIPS streams use a fresh compressed FIPS peer key.
export function parseWatch(hash: string): Broadcast | undefined {
  const fips = /^#watch=([0-9a-f]{64})\.(0[23][0-9a-f]{64})(?:\.([0-9a-f]{64}))?$/.exec(hash)
  if (fips) return { host: fips[1], peer: fips[2], secret: fips[3] }
  const htree = /^#watch=([0-9a-f]{64})\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(
    hash,
  )
  if (htree) return { host: htree[1], peer: htree[2] }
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

export interface AnnouncementOptions {
  gatewayOrigin?: string
  includeRecording?: boolean
  relayHints?: readonly string[]
}

export function announcement(
  room: Broadcast,
  game: string,
  origin: string,
  started: number,
  updated: number,
  ended: boolean,
  options?: AnnouncementOptions,
): EventTemplate {
  if (room.secret !== undefined) throw Error('Link-only broadcasts have no public announcement.')
  const base = canonicalGamesOrigin(origin)
  const watchUrl = base + '/' + invite(room)
  const hostProfileUrl = profileUrl(room.host, base)
  return buildLiveActivityTemplate({
    id: room.peer,
    pubkey: room.host,
    title: game + ' · Iris Games',
    summary: `Watch live: ${watchUrl}\nProfile: ${hostProfileUrl}`,
    watchUrl,
    startedAtMs: started * 1000,
    endedAtMs: ended ? updated * 1000 : undefined,
    createdAtSec: updated,
    relayHints: options?.relayHints,
    gatewayOrigin: isHashtreeBroadcast(room) ? options?.gatewayOrigin : undefined,
    includeRecording: options?.includeRecording ?? false,
    hashtags: ['gaming', 'iris-games'],
    extraTags: [['r', hostProfileUrl]],
  })
}
