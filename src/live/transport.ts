import { FipsNode, generateIdentity, toHex, type FipsIdentity } from '@fips/core'
import { WebSocketTransport } from '@fips/transport-websocket'
import { WebRtcTransport } from '@fips/transport-webrtc'
import {
  CallMediaReceiver,
  encodeCallMedia,
  encodeCallControl,
  parseCallControl,
  type MediaFrame,
} from '@iris/calls/protocolV3'
import { mediaId, type Broadcast } from './links.ts'

const port = 39513
const seeds = ['wss://fips2.iris.to/fips', 'wss://fips1.iris.to/fips']
const capacity = 6
export async function freshPeer() {
  const identity = await generateIdentity()
  return { identity, peer: toHex(identity.publicKey) }
}

type Source = { setActive(value: boolean): void; keyframe(): void }
type Sink = { receive(frame: MediaFrame): void }
type Options = {
  room: Broadcast
  identity: FipsIdentity
  source?: Source
  sink?: Sink
  count(n: number): void
  ended(message: string): void
}

export async function connectVideo(
  { room, identity, source, sink, count, ended }: Options,
  signal: AbortSignal,
) {
  const viewers = new Map<string, { seen: number; pending: number }>()
  const host = room.peer.slice(2)
  const call_id = mediaId(room)
  const receiver = new CallMediaReceiver()
  const connections = new Set<RTCPeerConnection>()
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
    acceptConnections: !!source,
    allowIncomingPeer: (key) => !!source && viewers.has(key.slice(-64)),
    maxConnections: capacity,
    ordered: false,
    maxRetransmits: 0,
    ...(location.hostname === '127.0.0.1' ? { stunServers: [] } : {}),
  })
  const node = new FipsNode({
    identity,
    transports: [new WebSocketTransport({ seedUrls: seeds }), direct],
    strictClient: true,
  })
  const send = (peer: string, payload: Uint8Array) =>
    node.sendDatagram({ dst: '02' + peer, srcPort: port, dstPort: port, payload }).catch(() => {})
  function control(peer: string, type: 'ping' | 'pong' | 'end' | 'reject') {
    return send(peer, encodeCallControl({ v: 3, type, call_id }))
  }
  let lastResponse = performance.now(),
    lastPing = -Infinity,
    dialAfter = 0,
    directPath = false
  let connected = false
  let admit!: () => void
  const online = new Promise<void>((resolve) => {
    admit = resolve
  })
  node.on('peer', (event) => {
    if (event.remoteAddr.transport === 'websocket' && event.state === 'connected') admit()
    if (event.remoteAddr.transport === 'webrtc' && event.peerId === host)
      directPath = event.state === 'connected'
  })
  function update() {
    source?.setActive(viewers.size > 0)
    count(viewers.size)
  }
  const unregister = node.registerService(port, ({ peerId, srcPort, payload }) => {
    if (signal.aborted || srcPort !== port) return
    if (!source) {
      if (peerId !== host) return
      const frame = receiver.receive(call_id, payload)
      if (frame) {
        lastResponse = performance.now()
        sink?.receive(frame)
        return
      }
    }
    const message = parseCallControl(payload)
    if (message?.call_id !== call_id) return
    if (source) {
      const guest = viewers.get(peerId)
      if (message.type === 'end' && guest) {
        viewers.delete(peerId)
        update()
      } else if (message.type === 'ping') {
        const now = performance.now()
        if (guest && now - guest.seen < 450) return
        if (!guest && viewers.size >= capacity) {
          void control(peerId, 'reject')
          return
        }
        if (guest) guest.seen = now
        else {
          viewers.set(peerId, { seen: now, pending: 0 })
          update()
          source.keyframe()
        }
        void control(peerId, 'pong')
      }
    } else if (message.type === 'pong') {
      lastResponse = performance.now()
      connected = true
      if (!directPath && performance.now() > dialAfter) {
        dialAfter = performance.now() + 30_000
        void node.connect({ transport: 'webrtc', addr: room.peer }).catch(() => {})
      }
    } else if (message.type === 'end' || message.type === 'reject') {
      ended(message.type === 'end' ? 'Stream ended' : 'This stream is full. Try again later.')
    }
  })
  let timer: number | undefined
  let closed = false
  function close() {
    if (closed) return
    closed = true
    unregister()
    clearInterval(timer)
    const goodbyes = (source ? [...viewers.keys()] : [host]).map((id) => control(id, 'end'))
    viewers.clear()
    void Promise.race([Promise.all(goodbyes), new Promise((resolve) => setTimeout(resolve, 200))])
      .then(() => node.stop())
      .catch(() => {})
      .finally(() => {
        for (const connection of connections) connection.close()
        identity.secretKey.fill(0)
      })
  }
  const tick = () => {
    if (signal.aborted) return
    const now = performance.now()
    if (source) {
      for (const [id, viewer] of viewers) {
        if (now - viewer.seen > 12_000) {
          viewers.delete(id)
          update()
        }
      }
    } else if (now - lastResponse > 22_000) ended('Stream unavailable. The player may have left.')
    else if (now - lastPing >= (connected ? 2400 : 700)) {
      lastPing = now
      void control(host, 'ping')
    }
  }
  try {
    await node.start()
    signal.throwIfAborted()
    signal.addEventListener('abort', close, { once: true })
    // Connecting a socket alone does not mean a seed authenticated. Don't
    // announce a public stream until the node has a working route.
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(Error('Stream network unreachable.')), 12000)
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
    signal.throwIfAborted()
    lastResponse = performance.now()
    tick()
    timer = window.setInterval(tick, 400)
  } catch (e) {
    close()
    throw e
  }
  return (frame: MediaFrame) => {
    if (signal.aborted || !viewers.size) return
    const packets = encodeCallMedia(call_id, frame)
    for (const [id, viewer] of viewers) {
      // Drop whole frames instead of accumulating an ever-older video queue.
      if (viewer.pending + packets.length > 256) continue
      viewer.pending += packets.length
      for (const packet of packets) void send(id, packet).finally(() => viewer.pending--)
    }
  }
}
