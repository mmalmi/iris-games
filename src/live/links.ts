import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { buildLiveActivityTemplate, isLiveUuid, liveTreeName } from '@iris/live/activity'
import { decode as decodeNip19, npubEncode } from 'nostr-tools/nip19'
import type { EventTemplate } from 'nostr-tools/pure'

export const GAMES_SITE_URL = 'https://games.iris.to'
export const VIDEO_SITE_URL = 'https://video.iris.to'
const PEER_ID_RE = /^0[23][0-9a-f]{64}$/
const LOWER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const HEX64_RE = /^[0-9a-f]{64}$/
const NPUB_RE = /^npub1[02-9ac-hj-np-z]{58}$/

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

function decodeWatchHost(raw: string): string | undefined {
  if (HEX64_RE.test(raw)) return raw
  if (!NPUB_RE.test(raw)) return undefined
  try {
    const decoded = decodeNip19(raw)
    if (decoded.type === 'npub' && typeof decoded.data === 'string' && HEX64_RE.test(decoded.data)) {
      return decoded.data
    }
  } catch {
    /* ignore malformed bech32 */
  }
  return undefined
}

// No endpoint, connection policy or player-controlled game data in an invite.
// Public Hashtree streams use a lowercase UUID (no secret); private/link-only
// and legacy FIPS streams use a fresh compressed FIPS peer key.
// Accepts both bech32 npub (canonical) and legacy 64-hex host pubkeys.
export function parseWatch(hash: string): Broadcast | undefined {
  if (!hash.startsWith('#watch=')) return undefined
  const body = hash.slice('#watch='.length)
  const parts = body.split('.')
  if (parts.length !== 2 && parts.length !== 3) return undefined
  const host = decodeWatchHost(parts[0])
  if (!host) return undefined
  const peer = parts[1]
  const secret = parts[2]
  if (PEER_ID_RE.test(peer)) {
    if (secret !== undefined && !HEX64_RE.test(secret)) return undefined
    return secret ? { host, peer, secret } : { host, peer }
  }
  if (secret === undefined && LOWER_UUID_RE.test(peer)) {
    return { host, peer }
  }
  return undefined
}

export function invite(room: Broadcast) {
  return '#watch=' + npubEncode(room.host) + '.' + room.peer + (room.secret ? '.' + room.secret : '')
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

export function canonicalGameUrl(raw?: string, origin = GAMES_SITE_URL): string {
  const base = canonicalGamesOrigin(origin)
  if (!raw) return base
  try {
    const parsed = new URL(raw, base)
    if (parsed.origin !== base && parsed.origin !== GAMES_SITE_URL) return base
    const normalizedPath = parsed.pathname === '/' ? '' : parsed.pathname
    return base + normalizedPath + parsed.hash
  } catch {
    return base
  }
}

export function profileUrl(host: string, origin = GAMES_SITE_URL): string {
  return canonicalGamesOrigin(origin) + '/#/' + npubEncode(host)
}

export function videoReplayUrl(room: Broadcast): string {
  const treeName = broadcastTreeName(room)
  if (!treeName) return GAMES_SITE_URL + '/' + invite(room)
  return `${VIDEO_SITE_URL}/#/${npubEncode(room.host)}/${encodeURIComponent(treeName)}`
}

export const address = (room: Broadcast) => '30311:' + room.host + ':' + room.peer

// Private viewers must present this capability inside the authenticated FIPS
// session. Neither the chat encryption key nor the original secret goes on wire.
// Keep canonical hex internally so existing FIPS peers stay wire-compatible.
export function mediaId(room: Broadcast) {
  const canonical = '#watch=' + room.host + '.' + room.peer + (room.secret ? '.' + room.secret : '')
  return bytesToHex(sha256(utf8ToBytes('iris-games/media/v1/' + canonical))).slice(0, 32)
}

export interface AnnouncementOptions {
  gatewayOrigin?: string
  includeRecording?: boolean
  saveReplay?: boolean
  gameUrl?: string
  relayHints?: readonly string[]
}

export function streamDescription(
  room: Broadcast,
  game: string,
  origin = GAMES_SITE_URL,
  options?: Pick<AnnouncementOptions, 'gameUrl' | 'saveReplay' | 'includeRecording'>,
): string {
  const base = canonicalGamesOrigin(origin)
  const gameLink = canonicalGameUrl(options?.gameUrl, base)
  const playLine = gameLink === base ? `Playing ${game} on ${base}` : `Play ${game}: ${gameLink}`
  const hasReplay = isHashtreeBroadcast(room) && Boolean(options?.saveReplay || options?.includeRecording)
  const watchLine = hasReplay
    ? `Watch: ${videoReplayUrl(room)}`
    : `Watch live: ${base}/${invite(room)}`
  return `${playLine}\n${watchLine}`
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
  const gameLink = canonicalGameUrl(options?.gameUrl, base)
  const hasReplay = isHashtreeBroadcast(room) && Boolean(options?.saveReplay || options?.includeRecording)
  const extraTags: string[][] = [['r', hostProfileUrl]]
  if (gameLink !== base) extraTags.push(['r', gameLink])
  if (hasReplay) extraTags.push(['r', videoReplayUrl(room)])
  return buildLiveActivityTemplate({
    id: room.peer,
    pubkey: room.host,
    title: game + ' · Iris Games',
    summary: streamDescription(room, game, base, options),
    watchUrl,
    startedAtMs: started * 1000,
    endedAtMs: ended ? updated * 1000 : undefined,
    createdAtSec: updated,
    relayHints: options?.relayHints,
    gatewayOrigin: isHashtreeBroadcast(room) ? options?.gatewayOrigin : undefined,
    includeRecording: options?.includeRecording ?? false,
    hashtags: ['gaming', 'iris-games'],
    extraTags,
  })
}
