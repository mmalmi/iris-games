// Shared bounded inbox queue and outbox packet framing for SandboxNet,
// SandboxMeshNet, and SandboxElectedNet.
import {
  NET_BROADCAST,
  forEachNetOut,
  type NetInMessage,
  type NetOutMessage,
} from './abi.ts'

const DEFAULT_MAX_INBOX = 4096

export type PacketLink = {
  send(addr: string, payload: Uint8Array): void
}

export type PacketEncoder = {
  encode(tag: Uint8Array, addr: string, channel: number, payload: Uint8Array, now: number): Uint8Array[]
}

export class NetInbox {
  private items: NetInMessage[] = []
  private head = 0
  private unreliable = new WeakSet<NetInMessage>()
  private readonly maxItems: number

  constructor(maxItems = DEFAULT_MAX_INBOX) {
    this.maxItems = maxItems
  }

  private get count() {
    return this.items.length - this.head
  }

  push(msg: NetInMessage, reliable = true) {
    const len = this.count
    if (!reliable) {
      if (len >= this.maxItems >> 1) return
      this.unreliable.add(msg)
      this.items.push(msg)
      return
    }
    if (len >= this.maxItems) {
      for (let i = this.head; i < this.items.length; i++) {
        if (this.unreliable.has(this.items[i])) {
          this.items.splice(i, 1)
          break
        }
      }
    }
    this.items.push(msg)
  }

  drain(maxBytes = 65_536): NetInMessage[] {
    const n = this.count
    if (n === 0) return []
    let used = 0
    let take = 0
    const start = this.head
    for (let i = 0; i < n; i++) {
      const len = this.items[start + i].payload?.byteLength ?? 0
      const frame = (8 + len + 3) & ~3
      if (take > 0 && used + frame > maxBytes) break
      used += frame
      take++
    }
    if (take === n) {
      const out = start === 0 ? this.items : this.items.slice(start)
      this.items = []
      this.head = 0
      return out
    }
    const out = this.items.slice(start, start + take)
    this.head = start + take
    if (this.head >= 512 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head)
      this.head = 0
    }
    return out
  }
}

export function wrapUnreliableFrame(
  tag: Uint8Array,
  typeUnreliable: number,
  channel: number,
  payload: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(18 + payload.byteLength)
  out.set(tag, 0)
  out[16] = typeUnreliable
  out[17] = channel & 0xff
  out.set(payload, 18)
  return out
}

export function sendToPeerAddr(
  link: PacketLink,
  codec: PacketEncoder,
  tag: Uint8Array,
  typeUnreliable: number,
  maxFrag: number,
  addr: string,
  reliable: boolean,
  channel: number,
  payload: Uint8Array,
  now: number,
) {
  if (!reliable && payload.byteLength <= maxFrag) {
    link.send(addr, wrapUnreliableFrame(tag, typeUnreliable, channel, payload))
  } else {
    const packets = codec.encode(tag, addr, channel, payload, now)
    for (let i = 0; i < packets.length; i++) link.send(addr, packets[i])
  }
}

export function dispatchOutbox(
  messages: NetOutMessage[] | ArrayBuffer,
  opts: {
    closed: boolean
    link: PacketLink | undefined
    codec: PacketEncoder
    tag: Uint8Array
    typeUnreliable: number
    maxFrag: number
    broadcast: boolean
    addrToPeer: ReadonlyMap<string, unknown>
    peerToAddr: ReadonlyMap<number, string>
    clientHostAddr?: string
  },
) {
  const { closed, link, codec, tag, typeUnreliable, maxFrag, broadcast, addrToPeer, peerToAddr, clientHostAddr } = opts
  if (closed || !link) return
  if (messages instanceof ArrayBuffer) {
    if (messages.byteLength === 0) return
  } else if (messages.length === 0) {
    return
  }
  const now = performance.now()
  forEachNetOut(messages, (target, reliable, channel, payload) => {
    if (broadcast) {
      if (target === NET_BROADCAST) {
        if (!reliable && payload.byteLength <= maxFrag) {
          if (addrToPeer.size === 0) return
          const pkt = wrapUnreliableFrame(tag, typeUnreliable, channel, payload)
          for (const addr of addrToPeer.keys()) link.send(addr, pkt)
        } else {
          for (const addr of addrToPeer.keys()) {
            sendToPeerAddr(link, codec, tag, typeUnreliable, maxFrag, addr, reliable, channel, payload, now)
          }
        }
      } else {
        const addr = peerToAddr.get(target)
        if (addr) sendToPeerAddr(link, codec, tag, typeUnreliable, maxFrag, addr, reliable, channel, payload, now)
      }
    } else if (clientHostAddr) {
      sendToPeerAddr(link, codec, tag, typeUnreliable, maxFrag, clientHostAddr, reliable, channel, payload, now)
    }
  })
}
