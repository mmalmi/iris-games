import { onlineRoom } from '../relays.ts'
import { verifyEvent, type Event } from 'nostr-tools/pure'
import { invite, isFipsPeerId, isHashtreeStreamId } from './links.ts'
import { subscribePublicNostr } from '../nostr-bus.ts'

export const relays = [onlineRoom, 'wss://relay.damus.io', 'wss://relay.primal.net']
const now = () => Math.floor(Date.now() / 1000)
const lifetime = 12 * 60
export type LiveStreamListing = { link: string; host: string; title: string; time: number; live: boolean }
type Listing = LiveStreamListing

export class Directory {
  private recent = new Map<string, Listing>()
  receive(event: Event) {
    if (
      event.kind !== 30311 ||
      !Number.isSafeInteger(event.created_at) ||
      event.created_at < now() - lifetime ||
      event.created_at > now() + 60 ||
      !Array.isArray(event.tags) ||
      event.tags.length > 32 ||
      event.content !== '' ||
      !verifyEvent(event)
    )
      return
    const tag = (name: string) => event.tags.find((t) => t[0] === name)?.[1]
    const peer = tag('d')
    const status = tag('status')
    if (
      !peer ||
      (!isFipsPeerId(peer) && !isHashtreeStreamId(peer)) ||
      !event.tags.some((t) => t[0] === 't' && t[1] === 'iris-games') ||
      !['live', 'ended'].includes(status ?? '')
    )
      return
    // Reconstruct a local route. Never follow a relay-supplied URL.
    const host = event.pubkey
    const link = invite({ host, peer })
    const previous = this.recent.get(link)
    if (
      previous &&
      (previous.time > event.created_at || (previous.time === event.created_at && !previous.live))
    )
      return
    const title =
      tag('title')
        ?.replace(/ · Iris Games$/, '')
        .replace(/[\p{Cc}\p{Bidi_Control}]/gu, '')
        .trim()
        .slice(0, 60) || 'Iris Games'
    this.recent.set(link, { link, host, title, time: event.created_at, live: status === 'live' })
    if (this.recent.size > 80) {
      const oldest = [...this.recent.values()].sort((a, b) => a.time - b.time)[0]
      this.recent.delete(oldest.link)
    }
  }
  streams() {
    return [...this.recent.values()]
      .filter((row) => row.live && row.time >= now() - lifetime)
      .sort((a, b) => b.time - a.time)
      .slice(0, 30)
  }
}

export function followDirectory(change: (streams: Listing[], status: string) => void) {
  const directory = new Directory()
  let closed = false
  const refresh = (status = 'No public games are live right now.') => {
    if (!closed) change(directory.streams(), status)
  }
  const subscription = subscribePublicNostr(
    [{ kinds: [30311], '#t': ['iris-games'], since: now() - lifetime, limit: 60 }],
    {
      onEvent(event) {
        directory.receive(event)
        refresh()
      },
      onEose({ anySourceCompleted }) {
        const current = directory.streams()
        refresh(current.length || anySourceCompleted ? 'No public games are live right now.' : 'Couldn’t reach the stream directory.')
      },
    },
    {
      relays,
      includeIndex: false,
      includeP2P: true,
      deadline: Date.now() + 5000,
    },
  )
  const timer = setInterval(() => refresh(), 30000)
  return () => {
    closed = true
    clearInterval(timer)
    subscription.close()
  }
}

export function followAuthorStreams(pubkey: string, change: (streams: LiveStreamListing[]) => void) {
  const directory = new Directory()
  let closed = false
  const refresh = () => {
    if (!closed) change(directory.streams().filter((row) => row.host === pubkey))
  }
  const subscription = subscribePublicNostr(
    [{ kinds: [30311], authors: [pubkey], '#t': ['iris-games'], since: now() - lifetime, limit: 10 }],
    {
      onEvent(event) {
        directory.receive(event)
        refresh()
      },
      onEose() {
        refresh()
      },
    },
    {
      relays,
      includeIndex: false,
      includeP2P: true,
      deadline: Date.now() + 5000,
    },
  )
  const timer = setInterval(() => refresh(), 30000)
  return () => {
    closed = true
    clearInterval(timer)
    subscription.close()
  }
}
