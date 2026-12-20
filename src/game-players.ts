import { verifyEvent, type Event, type EventTemplate } from 'nostr-tools/pure'
import { gameCommentAnchor } from './comments.ts'

// One replaceable, self-declared listing per author and game. There is no
// connection to private playtime, invitations, game code or save storage.
export const PLAYER_KIND = 30078
export const PLAYER_LIMIT = 256
export const CREATION_LENGTH = 72

export function playerDirectory(publisher: string, name: string) {
  const { coordinate } = gameCommentAnchor(publisher, name)
  return { coordinate, identifier: 'iris-games/player/' + coordinate }
}

type Directory = ReturnType<typeof playerDirectory>
export type Player = {
  pubkey: string
  id: string
  time: number
  creation: string | null
}

export function playerFilter(game: Directory) {
  return { kinds: [PLAYER_KIND], '#d': [game.identifier], '#a': [game.coordinate], limit: PLAYER_LIMIT }
}

export function playerDraft(game: Directory, creation: string | null, time: number): EventTemplate {
  const content = creation?.trim() ?? ''
  if (content.length > CREATION_LENGTH || /[\p{Cc}\p{Bidi_Control}]/u.test(content))
    throw Error('Use a short name on one line.')
  return {
    kind: PLAYER_KIND,
    created_at: time,
    tags: [
      ['d', game.identifier],
      ['a', game.coordinate],
      ['t', 'iris-game-player'],
      ['status', creation === null ? 'unlisted' : 'listed'],
    ],
    content,
  }
}

export function readPlayer(game: Directory, event: Event, now = Math.floor(Date.now() / 1000)): Player | null {
  if (
    event?.kind !== PLAYER_KIND || !Number.isSafeInteger(event.created_at) ||
    event.created_at < 1 || event.created_at > now + 120 ||
    typeof event.content !== 'string' || event.content.length > CREATION_LENGTH ||
    !Array.isArray(event.tags) || event.tags.length !== 4
  ) return null
  try {
    const status = event.tags.find(tag => tag[0] === 'status')?.[1]
    const creation = status === 'unlisted' ? null : event.content
    const draft = playerDraft(game, creation, event.created_at)
    if (draft.content !== event.content ||
        !draft.tags.every(([k,v]) => event.tags.some(tag =>
          Array.isArray(tag) && tag.length === 2 && tag[0] === k && tag[1] === v))) return null
    const { pubkey, id, sig } = event
    // Reconstruct to discard any cached verification mark on a mutated object.
    if (!verifyEvent({ ...draft, tags: event.tags, pubkey, id, sig })) return null
    return { pubkey, id, time: event.created_at, creation }
  } catch {
    return null
  }
}

// Retain unlisted records so stale relay replies cannot resurrect someone.
export function mergePlayer(players: Map<string, Player>, next: Player, viewer: string | null) {
  const old = players.get(next.pubkey)
  if (old && (old.time > next.time || (old.time === next.time && old.id <= next.id))) return
  if (!old && players.size >= PLAYER_LIMIT && next.pubkey !== viewer) return
  players.set(next.pubkey, next)
}
