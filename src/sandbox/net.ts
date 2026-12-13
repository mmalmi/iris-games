import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import {
  NET_BROADCAST,
  NET_DATA,
  NET_JOIN,
  NET_LEAVE,
  ROLE_CLIENT,
  ROLE_HOST,
  type NetInMessage,
  type NetOutMessage,
} from './abi.ts'

export type JoinTarget =
  | { kind: 'fips'; peer: string; secret: string }
  | { kind: 'local'; secret: string }

export type NetSessionStatus = 'idle' | 'connecting' | 'hosting' | 'connected' | 'closed' | 'error'

export type NetCallbacks = {
  onStatus(status: NetSessionStatus, detail?: string): void
  onWelcome?(peerId: number, seed: number): void
  onPeersChanged?(count: number): void
}

const PORT = 39514
const SEEDS = ['wss://fips2.iris.to/fips', 'wss://fips1.iris.to/fips']
const MAX_PEERS = 8
const MAX_FRAG = 900
const RETRANSMIT_MS = 220
const MAX_RETRIES = 25
const PEER_TIMEOUT_MS = 14_000

const TYPE_HELLO = 1
const TYPE_WELCOME = 2
const TYPE_LEAVE = 3
const TYPE_PING = 4
const TYPE_PONG = 5
const TYPE_UNRELIABLE = 6
const TYPE_REL_FRAG = 7
const TYPE_REL_ACK = 8

export function parseJoin(hash: string): JoinTarget | undefined {
  const local = /^#join=local\.([0-9a-f]{16,64})$/.exec(hash)
  if (local) return { kind: 'local', secret: local[1] }
  const fips = /^#join=(0[23][0-9a-f]{64})\.([0-9a-f]{32,64})$/.exec(hash)
  if (fips) return { kind: 'fips', peer: fips[1], secret: fips[2] }
  return undefined
}

export function formatJoin(target: JoinTarget): string {
  return target.kind === 'local'
    ? `#join=local.${target.secret}`
    : `#join=${target.peer}.${target.secret}`
}

export function roomTag(secret: string): Uint8Array {
  return sha256(utf8ToBytes('iris-games/p2p/v1/' + secret)).subarray(0, 16)
}

function sameTag(packet: Uint8Array, tag: Uint8Array): boolean {
  if (packet.byteLength < 17) return false
  for (let i = 0; i < 16; i++) if (packet[i] !== tag[i]) return false
  return true
}

function wrapPacket(tag: Uint8Array, type: number, body?: Uint8Array): Uint8Array {
  const out = new Uint8Array(17 + (body?.byteLength ?? 0))
  out.set(tag, 0)
  out[16] = type
  if (body) out.set(body, 17)
  return out
}

type PendingFrag = {
  targetAddr: string
  packet: Uint8Array
  sentAt: number
  retries: number
}

type Reassembly = {
  channel: number
  total: number
  received: number
  parts: (Uint8Array | undefined)[]
  createdAt: number
}

export class ReliableCodec {
  private nextMsgId = 1
  private pending = new Map<string, PendingFrag>()
  private incoming = new Map<string, Reassembly>()
  private seen = new Map<string, number>()

  encode(
    tag: Uint8Array,
    targetAddr: string,
    channel: number,
    payload: Uint8Array,
    now: number,
  ): Uint8Array[] {
    const msgId = this.nextMsgId++ >>> 0
    const total = Math.max(1, Math.ceil(payload.byteLength / MAX_FRAG))
    const packets: Uint8Array[] = []
    for (let idx = 0; idx < total; idx++) {
      const start = idx * MAX_FRAG
      const slice = payload.subarray(start, Math.min(payload.byteLength, start + MAX_FRAG))
      const body = new Uint8Array(9 + slice.byteLength)
      const view = new DataView(body.buffer)
      view.setUint32(0, msgId, true)
      view.setUint8(4, channel & 0xff)
      view.setUint16(5, idx, true)
      view.setUint16(7, total, true)
      body.set(slice, 9)
      const packet = wrapPacket(tag, TYPE_REL_FRAG, body)
      const key = `${targetAddr}:${msgId}:${idx}`
      this.pending.set(key, { targetAddr, packet, sentAt: now, retries: 0 })
      packets.push(packet)
    }
    return packets
  }

  onAck(fromAddr: string, body: Uint8Array) {
    if (body.byteLength < 6) return
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
    const msgId = view.getUint32(0, true)
    const idx = view.getUint16(4, true)
    this.pending.delete(`${fromAddr}:${msgId}:${idx}`)
  }

  onFrag(
    tag: Uint8Array,
    fromAddr: string,
    body: Uint8Array,
    now: number,
  ): { ack: Uint8Array; completed?: { channel: number; payload: Uint8Array } } | undefined {
    if (body.byteLength < 9) return undefined
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
    const msgId = view.getUint32(0, true)
    const channel = view.getUint8(4)
    const idx = view.getUint16(5, true)
    const total = view.getUint16(7, true)
    if (total === 0 || total > 80 || idx >= total) return undefined

    const ackBody = new Uint8Array(6)
    const ackView = new DataView(ackBody.buffer)
    ackView.setUint32(0, msgId, true)
    ackView.setUint16(4, idx, true)
    const ack = wrapPacket(tag, TYPE_REL_ACK, ackBody)

    const seenKey = `${fromAddr}:${msgId}`
    if (this.seen.has(seenKey)) return { ack }

    const frag = body.slice(9)
    if (total === 1) {
      this.seen.set(seenKey, now)
      return { ack, completed: { channel, payload: frag } }
    }

    let state = this.incoming.get(seenKey)
    if (!state) {
      if (this.incoming.size > 128) return { ack }
      state = { channel, total, received: 0, parts: new Array(total), createdAt: now }
      this.incoming.set(seenKey, state)
    }
    if (!state.parts[idx]) {
      state.parts[idx] = frag
      state.received++
    }
    if (state.received === state.total) {
      this.incoming.delete(seenKey)
      this.seen.set(seenKey, now)
      let fullLen = 0
      for (const p of state.parts) fullLen += p!.byteLength
      const payload = new Uint8Array(fullLen)
      let off = 0
      for (const p of state.parts) {
        payload.set(p!, off)
        off += p!.byteLength
      }
      return { ack, completed: { channel: state.channel, payload } }
    }
    return { ack }
  }

  pollRetransmits(now: number, send: (addr: string, packet: Uint8Array) => void) {
    for (const [key, item] of this.pending) {
      if (now - item.sentAt < RETRANSMIT_MS) continue
      if (item.retries >= MAX_RETRIES) {
        this.pending.delete(key)
        continue
      }
      item.sentAt = now
      item.retries++
      send(item.targetAddr, item.packet)
    }
    for (const [key, state] of this.incoming) {
      if (now - state.createdAt > 12_000) this.incoming.delete(key)
    }
    for (const [key, ts] of this.seen) {
      if (now - ts > 30_000) this.seen.delete(key)
    }
  }

  dropPeer(addr: string) {
    const prefix = addr + ':'
    for (const key of this.pending.keys()) if (key.startsWith(prefix)) this.pending.delete(key)
    for (const key of this.incoming.keys()) if (key.startsWith(prefix)) this.incoming.delete(key)
  }
}

type RawLink = {
  localAddr: string
  send(dstAddr: string, data: Uint8Array): void
  close(): void
}

function createLocalLink(
  channelName: string,
  localAddr: string,
  onPacket: (fromAddr: string, data: Uint8Array) => void,
): RawLink {
  const bc = new BroadcastChannel(channelName)
  bc.onmessage = (ev: MessageEvent) => {
    const msg = ev.data as { from?: string; to?: string; data?: Uint8Array } | null
    if (!msg || typeof msg.from !== 'string' || msg.from === localAddr) return
    if (msg.to && msg.to !== localAddr && msg.to !== '*') return
    if (!(msg.data instanceof Uint8Array)) return
    onPacket(msg.from, msg.data)
  }
  return {
    localAddr,
    send(dstAddr: string, data: Uint8Array) {
      try {
        bc.postMessage({ from: localAddr, to: dstAddr, data })
      } catch {
        /* Channel closed. */
      }
    },
    close() {
      bc.close()
    },
  }
}

async function createFipsLink(
  hostMode: boolean,
  hostPeerFull: string | undefined,
  allowPeer: (peerKey: string) => boolean,
  onPacket: (fromAddr: string, data: Uint8Array) => void,
  signal: AbortSignal,
): Promise<RawLink & { peerFull: string; tryDirect?: () => void }> {
  const [{ FipsNode, generateIdentity, toHex }, { WebSocketTransport }, { WebRtcTransport }] =
    await Promise.all([
      import('@fips/core'),
      import('@fips/transport-websocket'),
      import('@fips/transport-webrtc'),
    ])

  const identity = await generateIdentity()
  // identity.publicKey is already a 33-byte compressed secp256k1 key (66 hex chars: 02/03 + xOnly).
  // FipsNode peerId is the 32-byte x-only hex (64 chars).
  const peerFull = toHex(identity.publicKey)
  const peerHex = toHex(identity.xOnlyPubkey)
  const connections = new Set<RTCPeerConnection>()
  let directConnected = false
  let dialAfter = 0

  const direct = new WebRtcTransport({
    rtcPeerConnection: class extends RTCPeerConnection {
      constructor(opts?: RTCConfiguration) {
        super(opts)
        connections.add(this)
      }
      override close() {
        connections.delete(this)
        super.close()
      }
    },
    relays: [],
    advertiseOnNostr: false,
    autoConnect: false,
    acceptConnections: hostMode,
    allowIncomingPeer: (key) => hostMode && allowPeer(key.slice(-64)),
    maxConnections: MAX_PEERS,
    ordered: false,
    maxRetransmits: 0,
    ...(location.hostname === '127.0.0.1' ? { stunServers: [] } : {}),
  })

  const node = new FipsNode({
    identity,
    transports: [new WebSocketTransport({ seedUrls: SEEDS }), direct],
    strictClient: true,
  })

  let admit!: () => void
  const online = new Promise<void>((resolve) => {
    admit = resolve
  })
  const hostShort = hostPeerFull?.slice(2)
  node.on('peer', (event) => {
    if (event.remoteAddr.transport === 'websocket' && event.state === 'connected') admit()
    if (event.remoteAddr.transport === 'webrtc' && hostShort && event.peerId === hostShort) {
      directConnected = event.state === 'connected'
    }
  })

  const unregister = node.registerService(PORT, ({ peerId, srcPort, payload }) => {
    if (signal.aborted || srcPort !== PORT) return
    onPacket(peerId, payload)
  })

  try {
    await node.start()
    signal.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(Error('FIPS network unreachable.')), 12_000)
      const abort = () => {
        clearTimeout(deadline)
        reject(signal.reason)
      }
      signal.addEventListener('abort', abort, { once: true })
      void online.then(() => {
        signal.removeEventListener('abort', abort)
        clearTimeout(deadline)
        resolve()
      })
    })
  } catch (err) {
    unregister()
    void node.stop().catch(() => {})
    for (const c of connections) c.close()
    identity.secretKey.fill(0)
    throw err
  }

  return {
    localAddr: peerHex,
    peerFull,
    send(dstAddr: string, data: Uint8Array) {
      const dst =
        dstAddr === hostShort && hostPeerFull
          ? hostPeerFull
          : dstAddr.length === 66
            ? dstAddr
            : '02' + dstAddr
      void node
        .sendDatagram({ dst, srcPort: PORT, dstPort: PORT, payload: data })
        .catch(() => {})
    },
    tryDirect() {
      if (!hostMode && hostPeerFull && !directConnected && performance.now() > dialAfter) {
        dialAfter = performance.now() + 30_000
        void node.connect({ transport: 'webrtc', addr: hostPeerFull }).catch(() => {})
      }
    },
    close() {
      unregister()
      void node.stop().catch(() => {})
      for (const c of connections) c.close()
      identity.secretKey.fill(0)
    },
  }
}

export class SandboxNet {
  readonly role: number
  private callbacks: NetCallbacks
  private codec = new ReliableCodec()
  private inbox: NetInMessage[] = []
  private link?: RawLink & { peerFull?: string; tryDirect?: () => void }
  private tag: Uint8Array = new Uint8Array(16)
  private timer?: ReturnType<typeof setInterval>
  private abort = new AbortController()
  private closed = false

  // Host state
  private seed = 0
  private nextPeerId = 1
  private addrToPeer = new Map<string, { peerId: number; seen: number }>()
  private peerToAddr = new Map<number, string>()

  // Client state
  private hostAddr = ''
  private assignedPeerId = 0
  private lastHostSeen = 0
  private connected = false

  joinTarget?: JoinTarget

  constructor(role: number, callbacks: NetCallbacks) {
    this.role = role
    this.callbacks = callbacks
  }

  get peerId() {
    return this.role === ROLE_CLIENT ? this.assignedPeerId : 0
  }

  get peerCount() {
    return this.role === ROLE_HOST ? this.addrToPeer.size : this.connected ? 1 : 0
  }

  get isConnected() {
    return this.role === ROLE_HOST ? !this.closed && !!this.link : this.connected
  }

  async host(seed: number, mode: 'fips' | 'local'): Promise<JoinTarget> {
    this.seed = seed | 0
    this.callbacks.onStatus('connecting')
    const secret = bytesToHex(randomBytes(mode === 'local' ? 12 : 24))
    this.tag = roomTag(secret)

    if (mode === 'local') {
      const target: JoinTarget = { kind: 'local', secret }
      this.joinTarget = target
      this.link = createLocalLink('iris-games/p2p/' + secret, 'host', (from, data) =>
        this.onPacket(from, data),
      )
      this.startLoop()
      this.callbacks.onStatus('hosting')
      return target
    }

    const fips = await createFipsLink(
      true,
      undefined,
      (key) => this.addrToPeer.has(key),
      (from, data) => this.onPacket(from, data),
      this.abort.signal,
    )
    this.link = fips
    const target: JoinTarget = { kind: 'fips', peer: fips.peerFull, secret }
    this.joinTarget = target
    this.startLoop()
    this.callbacks.onStatus('hosting')
    return target
  }

  async join(target: JoinTarget): Promise<{ peerId: number; seed: number }> {
    this.joinTarget = target
    this.tag = roomTag(target.secret)
    this.callbacks.onStatus('connecting')

    if (target.kind === 'local') {
      this.hostAddr = 'host'
      const clientAddr = 'client-' + bytesToHex(randomBytes(6))
      this.link = createLocalLink('iris-games/p2p/' + target.secret, clientAddr, (from, data) =>
        this.onPacket(from, data),
      )
    } else {
      this.hostAddr = target.peer.slice(2)
      this.link = await createFipsLink(
        false,
        target.peer,
        () => false,
        (from, data) => this.onPacket(from, data),
        this.abort.signal,
      )
    }

    this.lastHostSeen = performance.now()
    this.startLoop()

    return new Promise((resolve, reject) => {
      const deadline = setTimeout(() => {
        if (!this.connected) {
          this.close()
          this.callbacks.onStatus('error', 'Host did not respond.')
          reject(Error('Could not reach the host browser.'))
        }
      }, 14_000)

      const origWelcome = this.callbacks.onWelcome
      this.callbacks.onWelcome = (peerId, seed) => {
        clearTimeout(deadline)
        this.callbacks.onWelcome = origWelcome
        origWelcome?.(peerId, seed)
        resolve({ peerId, seed })
      }

      // Send initial HELLO immediately.
      this.link?.send(this.hostAddr, wrapPacket(this.tag, TYPE_HELLO))
    })
  }

  private startLoop() {
    this.timer = setInterval(() => this.tick(), 120)
  }

  private lastPing = 0
  private tick() {
    if (this.closed || !this.link) return
    const now = performance.now()
    this.codec.pollRetransmits(now, (addr, pkt) => this.link?.send(addr, pkt))

    if (this.role === ROLE_HOST) {
      let removed = false
      for (const [addr, peer] of this.addrToPeer) {
        if (now - peer.seen > PEER_TIMEOUT_MS) {
          this.addrToPeer.delete(addr)
          this.peerToAddr.delete(peer.peerId)
          this.codec.dropPeer(addr)
          this.inbox.push({ peerId: peer.peerId, kind: NET_LEAVE })
          removed = true
        }
      }
      if (removed) this.callbacks.onPeersChanged?.(this.addrToPeer.size)
    } else if (this.role === ROLE_CLIENT) {
      if (!this.connected) {
        if (now - this.lastPing >= 500) {
          this.lastPing = now
          this.link.send(this.hostAddr, wrapPacket(this.tag, TYPE_HELLO))
        }
      } else {
        if (now - this.lastHostSeen > PEER_TIMEOUT_MS) {
          this.close()
          this.callbacks.onStatus('closed', 'Disconnected from host.')
          return
        }
        if (now - this.lastPing >= 2000) {
          this.lastPing = now
          this.link.send(this.hostAddr, wrapPacket(this.tag, TYPE_PING))
        }
      }
    }
  }

  private onPacket(fromAddr: string, packet: Uint8Array) {
    if (this.closed || !sameTag(packet, this.tag)) return
    const type = packet[16]
    const body = packet.subarray(17)
    const now = performance.now()

    if (this.role === ROLE_HOST) {
      this.onHostPacket(fromAddr, type, body, now)
    } else if (this.role === ROLE_CLIENT && fromAddr === this.hostAddr) {
      this.onClientPacket(type, body, now)
    }
  }

  private onHostPacket(fromAddr: string, type: number, body: Uint8Array, now: number) {
    let peer = this.addrToPeer.get(fromAddr)
    if (type === TYPE_HELLO) {
      if (!peer) {
        if (this.addrToPeer.size >= MAX_PEERS) return
        const peerId = this.nextPeerId++
        peer = { peerId, seen: now }
        this.addrToPeer.set(fromAddr, peer)
        this.peerToAddr.set(peerId, fromAddr)
        this.inbox.push({ peerId, kind: NET_JOIN })
        this.callbacks.onPeersChanged?.(this.addrToPeer.size)
      } else {
        peer.seen = now
      }
      const wb = new Uint8Array(6)
      const view = new DataView(wb.buffer)
      view.setUint16(0, peer.peerId, true)
      view.setInt32(2, this.seed, true)
      this.link?.send(fromAddr, wrapPacket(this.tag, TYPE_WELCOME, wb))
      return
    }
    if (!peer) return
    peer.seen = now

    if (type === TYPE_LEAVE) {
      this.addrToPeer.delete(fromAddr)
      this.peerToAddr.delete(peer.peerId)
      this.codec.dropPeer(fromAddr)
      this.inbox.push({ peerId: peer.peerId, kind: NET_LEAVE })
      this.callbacks.onPeersChanged?.(this.addrToPeer.size)
    } else if (type === TYPE_PING) {
      this.link?.send(fromAddr, wrapPacket(this.tag, TYPE_PONG))
    } else if (type === TYPE_UNRELIABLE && body.byteLength >= 1) {
      this.inbox.push({
        peerId: peer.peerId,
        kind: NET_DATA,
        flags: body[0],
        payload: body.slice(1),
      })
    } else if (type === TYPE_REL_ACK) {
      this.codec.onAck(fromAddr, body)
    } else if (type === TYPE_REL_FRAG) {
      const res = this.codec.onFrag(this.tag, fromAddr, body, now)
      if (!res) return
      this.link?.send(fromAddr, res.ack)
      if (res.completed) {
        this.inbox.push({
          peerId: peer.peerId,
          kind: NET_DATA,
          flags: res.completed.channel,
          payload: res.completed.payload,
        })
      }
    }
  }

  private onClientPacket(type: number, body: Uint8Array, now: number) {
    this.lastHostSeen = now
    if (type === TYPE_WELCOME && body.byteLength >= 6) {
      const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
      const peerId = view.getUint16(0, true)
      const seed = view.getInt32(2, true)
      if (!this.connected) {
        this.assignedPeerId = peerId
        this.connected = true
        this.inbox.push({ peerId: 0, kind: NET_JOIN })
        this.callbacks.onStatus('connected')
        this.callbacks.onWelcome?.(peerId, seed)
        this.link?.tryDirect?.()
      }
    } else if (type === TYPE_LEAVE) {
      this.close()
      this.callbacks.onStatus('closed', 'Host ended the session.')
    } else if (type === TYPE_PONG) {
      this.link?.tryDirect?.()
    } else if (type === TYPE_UNRELIABLE && body.byteLength >= 1) {
      this.inbox.push({ peerId: 0, kind: NET_DATA, flags: body[0], payload: body.slice(1) })
    } else if (type === TYPE_REL_ACK) {
      this.codec.onAck(this.hostAddr, body)
    } else if (type === TYPE_REL_FRAG) {
      const res = this.codec.onFrag(this.tag, this.hostAddr, body, now)
      if (!res) return
      this.link?.send(this.hostAddr, res.ack)
      if (res.completed) {
        this.inbox.push({
          peerId: 0,
          kind: NET_DATA,
          flags: res.completed.channel,
          payload: res.completed.payload,
        })
      }
    }
  }

  drainInbox(maxBytes = 32_768): NetInMessage[] {
    if (!this.inbox.length) return []
    const out: NetInMessage[] = []
    let used = 0
    let count = 0
    for (const msg of this.inbox) {
      const len = msg.payload?.byteLength ?? 0
      const frame = (8 + len + 3) & ~3
      if (count > 0 && used + frame > maxBytes) break
      out.push(msg)
      used += frame
      count++
    }
    if (count === this.inbox.length) this.inbox = []
    else this.inbox = this.inbox.slice(count)
    return out
  }

  sendOutbox(messages: NetOutMessage[]) {
    if (this.closed || !this.link || !messages.length) return
    const now = performance.now()
    for (const msg of messages) {
      if (this.role === ROLE_HOST) {
        if (msg.target === NET_BROADCAST) {
          for (const addr of this.addrToPeer.keys()) {
            this.sendToAddr(addr, msg, now)
          }
        } else {
          const addr = this.peerToAddr.get(msg.target)
          if (addr) this.sendToAddr(addr, msg, now)
        }
      } else if (this.role === ROLE_CLIENT && this.connected) {
        this.sendToAddr(this.hostAddr, msg, now)
      }
    }
  }

  private sendToAddr(addr: string, msg: NetOutMessage, now: number) {
    if (!msg.reliable && msg.payload.byteLength <= MAX_FRAG) {
      const body = new Uint8Array(1 + msg.payload.byteLength)
      body[0] = msg.channel & 0xff
      body.set(msg.payload, 1)
      this.link?.send(addr, wrapPacket(this.tag, TYPE_UNRELIABLE, body))
    } else {
      const packets = this.codec.encode(this.tag, addr, msg.channel, msg.payload, now)
      for (const pkt of packets) this.link?.send(addr, pkt)
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.connected = false
    this.abort.abort()
    if (this.timer !== undefined) clearInterval(this.timer)
    if (this.link) {
      const bye = wrapPacket(this.tag, TYPE_LEAVE)
      if (this.role === ROLE_HOST) {
        for (const addr of this.addrToPeer.keys()) this.link.send(addr, bye)
      } else if (this.hostAddr) {
        this.link.send(this.hostAddr, bye)
      }
      this.link.close()
      this.link = undefined
    }
    this.addrToPeer.clear()
    this.peerToAddr.clear()
  }
}
