/**
 * Peer-to-peer Merkle block sync over existing authenticated FIPS room links.
 *
 * Peers announce their latest encrypted Hashtree root (`TYPE_SYNC_HEAD = 24`)
 * and serve/fetch only missing verified content-addressed blocks
 * (`TYPE_BLOCK_REQ = 22` / `TYPE_BLOCK_RES = 23`), pruning unchanged subtrees
 * already present in local IndexedDB.
 */
import { hashEquals, sha256, toHex, type Hash, type Store } from '@hashtree/core'
import { MAX_FRAG, wrapPacket, type RawLink } from './net.ts'

export const TYPE_BLOCK_REQ = 22
export const TYPE_BLOCK_RES = 23
export const TYPE_SYNC_HEAD = 24

export const MAX_PEER_BLOCK_BYTES = 64 * 1024
const MAX_BLOCK_FRAGS = Math.ceil(MAX_PEER_BLOCK_BYTES / MAX_FRAG) + 1
const MAX_PENDING_REQS = 32
const MAX_SERVE_IN_FLIGHT = 8
const BLOCK_RETRY_MS = 650
const BLOCK_TIMEOUT_MS = 2_800
const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export interface SyncHeadMessage {
  rev: number
  nhash: string
}

export function encodeSyncHead(tag: Uint8Array, head: SyncHeadMessage): Uint8Array | undefined {
  const nb = utf8Encoder.encode(head.nhash)
  if (nb.byteLength === 0 || nb.byteLength > 180) return undefined
  const body = new Uint8Array(5 + nb.byteLength)
  const view = new DataView(body.buffer)
  view.setUint32(0, Math.max(0, Math.floor(head.rev)) >>> 0, true)
  body[4] = nb.byteLength
  body.set(nb, 5)
  return wrapPacket(tag, TYPE_SYNC_HEAD, body)
}

export function decodeSyncHead(body: Uint8Array): SyncHeadMessage | undefined {
  if (body.byteLength < 6) return undefined
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
  const rev = view.getUint32(0, true)
  const len = body[4]!
  if (len === 0 || len > 180 || body.byteLength !== 5 + len) return undefined
  try {
    const nhash = utf8Decoder.decode(body.subarray(5, 5 + len))
    if (!/^nhash1[a-z0-9]{1,174}$/.test(nhash)) return undefined
    return { rev, nhash }
  } catch {
    return undefined
  }
}

export function encodeBlockReq(tag: Uint8Array, reqId: number, hash: Hash): Uint8Array {
  const body = new Uint8Array(36)
  const view = new DataView(body.buffer)
  view.setUint32(0, reqId >>> 0, true)
  body.set(hash, 4)
  return wrapPacket(tag, TYPE_BLOCK_REQ, body)
}

export function decodeBlockReq(body: Uint8Array): { reqId: number; hash: Uint8Array } | undefined {
  if (body.byteLength !== 36) return undefined
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
  return { reqId: view.getUint32(0, true), hash: body.slice(4, 36) }
}

export function encodeBlockMiss(tag: Uint8Array, reqId: number): Uint8Array {
  const body = new Uint8Array(9)
  const view = new DataView(body.buffer)
  view.setUint32(0, reqId >>> 0, true)
  body[4] = 1 // explicit miss
  view.setUint16(5, 0, true)
  view.setUint16(7, 0, true)
  return wrapPacket(tag, TYPE_BLOCK_RES, body)
}

export function encodeBlockChunks(tag: Uint8Array, reqId: number, bytes: Uint8Array): Uint8Array[] {
  const total = Math.max(1, Math.ceil(bytes.byteLength / MAX_FRAG))
  const out: Uint8Array[] = []
  for (let idx = 0; idx < total; idx++) {
    const start = idx * MAX_FRAG
    const slice = bytes.subarray(start, Math.min(bytes.byteLength, start + MAX_FRAG))
    const body = new Uint8Array(9 + slice.byteLength)
    const view = new DataView(body.buffer)
    view.setUint32(0, reqId >>> 0, true)
    body[4] = 0 // ok
    view.setUint16(5, idx, true)
    view.setUint16(7, total, true)
    body.set(slice, 9)
    out.push(wrapPacket(tag, TYPE_BLOCK_RES, body))
  }
  return out
}

export interface DecodedBlockRes {
  reqId: number
  status: number
  idx: number
  total: number
  data: Uint8Array
}

export function decodeBlockRes(body: Uint8Array): DecodedBlockRes | undefined {
  if (body.byteLength < 9) return undefined
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
  const reqId = view.getUint32(0, true)
  const status = body[4]!
  const idx = view.getUint16(5, true)
  const total = view.getUint16(7, true)
  const data = body.subarray(9)
  if (status === 1) {
    return total === 0 && idx === 0 && data.byteLength === 0
      ? { reqId, status, idx, total, data }
      : undefined
  }
  if (status !== 0 || total === 0 || total > MAX_BLOCK_FRAGS || idx >= total || data.byteLength > MAX_FRAG) {
    return undefined
  }
  return { reqId, status, idx, total, data }
}

interface PendingBlockRequest {
  reqId: number
  peerAddr: string
  hash: Hash
  hashHex: string
  parts?: Array<Uint8Array | undefined>
  total?: number
  received: number
  retryTimer?: ReturnType<typeof setTimeout>
  timeoutTimer?: ReturnType<typeof setTimeout>
  resolve: (data: Uint8Array | null) => void
}

/**
 * Bounded request/response content-addressed block exchanger attached to a
 * FIPS room link. Only serves blocks already present in `localStore` and
 * strictly verifies `sha256(bytes) === hash` on every received block.
 */
export class PeerBlockSync {
  private readonly tag: Uint8Array
  private readonly localStore: Store
  private readonly getLink: () => RawLink | undefined
  private nextReqId = 1
  private serveInFlight = 0
  private pending = new Map<number, PendingBlockRequest>()
  private closed = false

  constructor(tag: Uint8Array, localStore: Store, getLink: () => RawLink | undefined) {
    this.tag = tag
    this.localStore = localStore
    this.getLink = getLink
  }

  onBlockReq(fromAddr: string, body: Uint8Array): void {
    if (this.closed || this.serveInFlight >= MAX_SERVE_IN_FLIGHT) return
    const req = decodeBlockReq(body)
    if (!req) return
    this.serveInFlight++
    void this.localStore
      .get(req.hash)
      .then((bytes) => {
        if (this.closed) return
        const link = this.getLink()
        if (!link) return
        if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_PEER_BLOCK_BYTES) {
          link.send(fromAddr, encodeBlockMiss(this.tag, req.reqId))
          return
        }
        for (const pkt of encodeBlockChunks(this.tag, req.reqId, bytes)) {
          link.send(fromAddr, pkt)
        }
      })
      .catch(() => {
        if (!this.closed) this.getLink()?.send(fromAddr, encodeBlockMiss(this.tag, req.reqId))
      })
      .finally(() => {
        this.serveInFlight = Math.max(0, this.serveInFlight - 1)
      })
  }

  onBlockRes(fromAddr: string, body: Uint8Array): void {
    if (this.closed) return
    const res = decodeBlockRes(body)
    if (!res) return
    const pending = this.pending.get(res.reqId)
    if (!pending || pending.peerAddr !== fromAddr) return
    if (res.status === 1) {
      this.finish(pending, null)
      return
    }
    if (pending.total === undefined) {
      pending.total = res.total
      pending.parts = new Array(res.total)
    } else if (pending.total !== res.total || !pending.parts) {
      return
    }
    if (!pending.parts[res.idx]) {
      pending.parts[res.idx] = res.data.slice()
      pending.received++
    }
    if (pending.received === pending.total) {
      let fullLen = 0
      for (const p of pending.parts) fullLen += p!.byteLength
      if (fullLen === 0 || fullLen > MAX_PEER_BLOCK_BYTES) {
        this.finish(pending, null)
        return
      }
      const assembled = new Uint8Array(fullLen)
      let off = 0
      for (const p of pending.parts) {
        assembled.set(p!, off)
        off += p!.byteLength
      }
      const expected = pending.hash
      // Verify SHA-256 before resolving; untrusted peers cannot poison the cache.
      this.clearTimers(pending)
      this.pending.delete(pending.reqId)
      void sha256(assembled).then(
        (actual) => {
          pending.resolve(hashEquals(actual, expected) ? assembled : null)
        },
        () => pending.resolve(null),
      )
    }
  }

  fetchFromPeer(peerAddr: string, hash: Hash): Promise<Uint8Array | null> {
    if (this.closed || this.pending.size >= MAX_PENDING_REQS) return Promise.resolve(null)
    const link = this.getLink()
    if (!link) return Promise.resolve(null)
    const reqId = ((this.nextReqId++ >>> 0) || 1)
    const packet = encodeBlockReq(this.tag, reqId, hash)
    return new Promise<Uint8Array | null>((resolve) => {
      const pending: PendingBlockRequest = {
        reqId,
        peerAddr,
        hash: new Uint8Array(hash),
        hashHex: toHex(hash),
        received: 0,
        resolve,
      }
      pending.retryTimer = setTimeout(() => {
        if (this.pending.get(reqId) === pending && !this.closed) {
          this.getLink()?.send(peerAddr, packet)
        }
      }, BLOCK_RETRY_MS)
      pending.timeoutTimer = setTimeout(() => {
        if (this.pending.get(reqId) === pending) {
          this.finish(pending, null)
        }
      }, BLOCK_TIMEOUT_MS)
      this.pending.set(reqId, pending)
      link.send(peerAddr, packet)
    })
  }

  /**
   * Read-only Hashtree Store backed by connected peers over FIPS.
   * Try each peer in order; explicit misses immediately try the next peer.
   */
  createPeerReadStore(getPeers: () => readonly string[]): Store {
    const readonly = async (): Promise<never> => {
      throw Error('Peer block store is read-only.')
    }
    return {
      put: readonly,
      delete: readonly,
      has: async () => false,
      get: async (hash: Hash): Promise<Uint8Array | null> => {
        if (this.closed) return null
        for (const addr of getPeers()) {
          if (this.closed) return null
          const block = await this.fetchFromPeer(addr, hash)
          if (block) return block
        }
        return null
      },
    }
  }

  dropPeer(peerAddr: string): void {
    for (const pending of [...this.pending.values()]) {
      if (pending.peerAddr === peerAddr) this.finish(pending, null)
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const pending of [...this.pending.values()]) {
      this.finish(pending, null)
    }
  }

  private clearTimers(pending: PendingBlockRequest): void {
    if (pending.retryTimer !== undefined) clearTimeout(pending.retryTimer)
    if (pending.timeoutTimer !== undefined) clearTimeout(pending.timeoutTimer)
    pending.retryTimer = undefined
    pending.timeoutTimer = undefined
  }

  private finish(pending: PendingBlockRequest, result: Uint8Array | null): void {
    if (this.pending.get(pending.reqId) !== pending) return
    this.pending.delete(pending.reqId)
    this.clearTimers(pending)
    pending.resolve(result)
  }
}
