import { nhashDecode, toHex } from '@hashtree/core'
import { clothing, isWearable, type WearableId } from './equipment.ts'
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure'

type Vector = [number, number, number]
export type Pose = {
  position: Vector
  direction?: Vector
  color: string
  name: string
  gear?: WearableId[]
  state?: 'air' | 'flight'
  gesture?: boolean
  unlit?: boolean
}
export type RoomStatus = 'local' | 'connecting' | 'connected' | 'offline'
export type RoomEvents = {
  peer(id: string, pose: Pose | null): void
  chat(id: string, name: string, text: string): void
  status?(state: RoomStatus): void
}

const kind = 21184 // application-specific ephemeral Nostr event
const sub = 'iris-worlds-v1'
const seconds = () => Math.floor(Date.now() / 1000)
const unsafeText = /[\p{Cc}\p{Bidi_Control}]/u
const vector = (x: unknown) =>
  Array.isArray(x) && x.length === 3 && x.every((n) => Number.isFinite(n) && Math.abs(n) < 1e5)

function validGear(gear: unknown) {
  if (gear === undefined) return true
  if (!Array.isArray(gear) || gear.length > 5 || !gear.every(isWearable)) return false
  return (
    new Set(gear.map((id) => clothing.find((piece) => piece.id === id)?.slot ?? 'hand')).size === gear.length
  )
}

function validPose(p: Pose): boolean {
  return (
    !!p &&
    vector(p.position) &&
    (p.direction === undefined || vector(p.direction)) &&
    validGear(p.gear) &&
    (p.state === undefined || p.state === 'flight' || p.state === 'air') &&
    (p.gesture === undefined || typeof p.gesture === 'boolean') &&
    (p.unlit === undefined || typeof p.unlit === 'boolean') &&
    typeof p.color === 'string' &&
    /^#[\da-f]{6}$/i.test(p.color) &&
    typeof p.name === 'string' &&
    p.name.length <= 32 &&
    !!p.name.trim() &&
    !unsafeText.test(p.name)
  )
}

function relayURL(address: string) {
  const url = new URL(address)
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (
    url.username ||
    url.password ||
    url.hash ||
    !(url.protocol === 'wss:' || (url.protocol === 'ws:' && local))
  ) {
    throw new Error('Use a secure wss:// relay or a loopback ws:// relay.')
  }
  return url
}

// One ephemeral guest key per visit. Never request extension signatures for
// movement, send a Hashtree decryption key to a relay, or bridge local rooms.
export class Room {
  private readonly key = generateSecretKey()
  readonly id = getPublicKey(this.key)
  private readonly digest: string
  private readonly events: RoomEvents
  private readonly channel?: BroadcastChannel
  private readonly socket?: WebSocket
  private readonly timer: ReturnType<typeof setInterval>
  private readonly peers = new Map<string, { seq: number; seen: number; left: boolean }>()
  private pose?: Pose
  private previous = ''
  private lastSent = -Infinity
  private seq = 0
  private checksLeft = 32
  private closed = false

  constructor(nhash: string, events: RoomEvents, relay?: string) {
    this.events = events
    this.digest = toHex(nhashDecode(nhash).hash)
    if (relay) {
      const socket = (this.socket = new WebSocket(relayURL(relay)))
      events.status?.('connecting')
      socket.onopen = () => {
        if (this.closed) return
        socket.send(JSON.stringify(['REQ', sub, { kinds: [kind], '#x': [this.digest], limit: 0 }]))
        events.status?.('connected')
      }
      socket.onmessage = (event) => this.receive(event.data)
      socket.onclose = () => {
        if (!this.closed) events.status?.('offline')
      }
    } else {
      this.channel = new BroadcastChannel(sub + ':' + this.digest)
      this.channel.onmessage = (event) => this.receive(event.data)
      events.status?.('local')
    }
    this.timer = setInterval(() => this.tick(), 160)
  }

  update(pose: Pose) {
    // Whitelist visible appearance. Pack contents and item programs stay local.
    const { name, color, position, direction, gear, state, gesture, unlit } = pose
    this.pose = { name, color, position, direction, gear, state, gesture, unlit }
  }

  say(text: string): boolean {
    const message = text.trim().slice(0, 240)
    if (!this.pose || !message || unsafeText.test(message) || !this.send(this.pose, message)) return false
    this.events.chat(this.id, this.pose.name, message)
    return true
  }

  close() {
    if (this.closed) return
    if (this.seq) this.send(null)
    this.closed = true
    clearInterval(this.timer)
    this.channel?.close()
    this.socket?.close()
    this.key.fill(0)
    this.peers.clear()
  }

  private tick() {
    const now = performance.now()
    this.checksLeft = 32 // bound signature work per tick even on an untrusted relay
    for (const [id, peer] of this.peers) {
      if (now - peer.seen > 12_000) {
        this.peers.delete(id)
        if (!peer.left) this.events.peer(id, null)
      }
    }
    if (!this.pose) return
    // A joining guest advertises first. Skip animation traffic when alone.
    if (!this.peers.size && now - this.lastSent < 4_000) return
    const state = JSON.stringify(this.pose)
    if (state !== this.previous || now - this.lastSent >= 4_000) {
      if (this.send(this.pose)) this.previous = state
    }
  }

  private send(pose: Pose | null, text?: string) {
    const socket = this.socket
    if (
      this.closed ||
      (pose && !validPose(pose)) ||
      (socket && (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 8192))
    )
      return false
    const event = finalizeEvent(
      {
        kind,
        created_at: seconds(),
        tags: [['x', this.digest]],
        content: JSON.stringify({ seq: ++this.seq, pose, text }),
      },
      this.key,
    )
    if (socket) socket.send(JSON.stringify(['EVENT', event]))
    else this.channel?.postMessage(JSON.stringify(['EVENT', sub, event]))
    this.lastSent = performance.now()
    return true
  }

  private receive(raw: unknown) {
    if (this.closed || typeof raw !== 'string' || raw.length > 2048) return
    let frame
    try {
      frame = JSON.parse(raw)
    } catch {
      return
    }
    if (!Array.isArray(frame)) return
    const [type, channel, e] = frame
    if ((type === 'CLOSED' && channel === sub) || (type === 'OK' && e === false)) {
      this.socket?.close()
      return
    }
    if (
      type !== 'EVENT' ||
      channel !== sub ||
      !e ||
      e.kind !== kind ||
      e.pubkey === this.id ||
      !Number.isSafeInteger(e.created_at) ||
      Math.abs(seconds() - e.created_at) > 10 ||
      e.tags?.[0]?.[0] !== 'x' ||
      e.tags[0][1] !== this.digest ||
      typeof e.content !== 'string' ||
      e.content.length > 1400
    )
      return
    let packet
    try {
      packet = JSON.parse(e.content)
    } catch {
      return
    }
    if (!packet) return
    const { seq, pose, text } = packet
    const previous = this.peers.get(e.pubkey)
    if (
      !Number.isSafeInteger(seq) ||
      seq <= (previous?.seq ?? 0) ||
      (!previous && this.peers.size >= 32) ||
      (pose !== null && !validPose(pose)) ||
      (text !== undefined && (typeof text !== 'string' || text.length > 240 || unsafeText.test(text)))
    )
      return
    if (this.checksLeft <= 0) return
    this.checksLeft--
    if (!verifyEvent(e)) return
    this.peers.set(e.pubkey, { seq, seen: performance.now(), left: pose === null })
    if (!previous && pose) this.previous = '' // let late joiners see stationary guests promptly
    this.events.peer(e.pubkey, pose)
    if (text && pose) this.events.chat(e.pubkey, pose.name, text)
  }
}
