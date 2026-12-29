import { toHex, type Hash } from '@hashtree/core'
import type { PeerResourceBudget, TcpBlobTransport } from '@hashtree/fips-transport'
import { getSharedBlockCache, type BoundedBlockStore } from '../block-cache.ts'
import { TieredPeerResourceBudget } from '../p2p-mesh.ts'
import {
  PeerRequestRateLimiter,
  SESSION_SLOW_UPLOAD_BYTES_PER_SEC,
  getP2PBandwidthSnapshot,
  p2pActivity,
  recordP2PUploadBytes,
  refundP2PUploadBytes,
  setBackgroundShare,
} from '../p2p-policy.ts'
import { registerSessionBlockFetcher } from '../pack.ts'
import type { RawLink } from './net.ts'

/** Tiny packets that measure how long game packets take while files are sent. */
export const SESSION_DELAY_PORT = 39516

const TRANSFER_TIMEOUT_MS = 40_000
const ANSWER_VALID_MS = 30_000
const SILENT_RETRY_MS = 5_000
const MAX_ASKED_AT_ONCE = 4

const DELAY_CHECK_MS = 250
const IDLE_DELAY_CHECK_MS = 2_000
const DELAY_LOST_MS = 2_000
const IDLE_CHECKED_MEMBERS = 4
const SLOWER_BY_MS = 60
const USUAL_WINDOW_MS = 15_000
const MIN_SHARE = 1 / 16
const FIRST_SHARE = 1 / 8
const MIN_BYTES_PER_SEC = 48 * 1024

/**
 * How much of its limit a transfer may use now. The link itself tells nothing about its queues, so
 * this goes by the delay of small packets: once they take longer than usual, files are in their way.
 */
export class SharePace {
  share = 1
  private lowest = Infinity
  private lowestBefore = Infinity
  private windowStart = -Infinity

  observe(delayMs: number, nowMs: number): void {
    if (nowMs - this.windowStart > USUAL_WINDOW_MS) {
      this.lowestBefore = this.lowest
      this.lowest = Infinity
      this.windowStart = nowMs
    }
    this.lowest = Math.min(this.lowest, delayMs)
    const usual = Math.min(this.lowest, this.lowestBefore)
    this.share =
      delayMs > usual + SLOWER_BY_MS ? Math.max(MIN_SHARE, this.share / 2) : Math.min(1, this.share * 1.25)
  }

  /** A transfer starts slowly, since the line may be slower than the limit. */
  begin(): void {
    this.share = Math.min(this.share, FIRST_SHARE)
  }
}

interface Member {
  pace: SharePace
  sentAt: number
  /** Whether this player answers delay checks. Older versions do not. */
  answers: boolean
  check?: { seq: number; at: number }
  checkedAt: number
}

export interface SessionFilesOptions {
  /** Addresses of everyone else in the session. */
  members(): Iterable<string>
  /** The player whom all others are linked to, if there is one. They also pass on what another player has. */
  hub?(): string | undefined
  /** Tests run several players in one process. */
  cache?: BoundedBlockStore
}

/**
 * Lets the players of one session get files from each other over their match connection, without a server.
 * Only blocks that are asked for by their hash are given out, only to players of the session, and only in
 * the gaps that game and voice packets leave.
 */
export class SessionFiles {
  private readonly link: RawLink
  private readonly options: SessionFilesOptions
  private readonly cache: BoundedBlockStore
  private readonly states = new Map<string, Member>()
  private readonly answeredAt = new Map<string, number>()
  private readonly silentUntil = new Map<string, number>()
  private readonly searches = new Map<string, Promise<Uint8Array | null>>()
  private readonly limiter = new PeerRequestRateLimiter({
    perPeerBurst: 64,
    perPeerRefillPerSec: 32,
    globalBurst: 256,
    globalRefillPerSec: 128,
    maxConsecutiveMisses: 64,
    missCooldownMs: 3_000,
  })
  private readonly lifetime = new AbortController()
  private readonly unregister: Array<() => void> = []
  private readonly transport: Promise<TcpBlobTransport | undefined>
  private lastProvider = ''
  private checkSeq = 0

  constructor(link: RawLink, options: SessionFilesOptions) {
    this.link = link
    this.options = options
    this.cache = options.cache ?? getSharedBlockCache()
    this.unregister.push(
      link.registerPort!(SESSION_DELAY_PORT, (from, data) => this.onDelayPacket(from, data)),
      registerSessionBlockFetcher((hash, _limit, signal) => this.fetch(hash, signal)),
      setBackgroundShare(() => this.backgroundShare()),
    )
    const timer = setInterval(() => this.checkDelays(performance.now()), DELAY_CHECK_MS)
    this.unregister.push(() => clearInterval(timer))
    this.transport = this.open().catch(() => undefined)
  }

  private async open(): Promise<TcpBlobTransport | undefined> {
    const { TcpBlobTransport } = await import('@hashtree/fips-transport')
    if (this.lifetime.signal.aborted) return undefined
    return new TcpBlobTransport({
      endpoint: this.link.files!.endpoint,
      localStore: this.cache,
      skipLocalLookup: true,
      skipLocalCacheWrite: true,
      timeoutMs: TRANSFER_TIMEOUT_MS,
      allowIncomingPeer: (peer) => this.isMember(short(peer)),
      serveBlob: (hash, peer, signal, htl) => this.serve(hash, short(peer), signal, htl),
      peerResourceBudget: new TieredPeerResourceBudget({
        getBudget: () => p2pActivity.getBudget(),
        classifyPeer: () => 'session',
        capPeer: (peer, limit) => this.capFor(short(peer), limit),
        allowForwarding: () => true,
        onUploadReserved: recordP2PUploadBytes,
        onUploadRefunded: refundP2PUploadBytes,
      }) as unknown as PeerResourceBudget,
    })
  }

  close(): void {
    if (this.lifetime.signal.aborted) return
    this.lifetime.abort(new DOMException('The session has ended.', 'AbortError'))
    for (const undo of this.unregister.splice(0)) undo()
    void this.transport.then((transport) => transport?.close()).catch(() => {})
    this.states.clear()
  }

  private isMember(addr: string): boolean {
    for (const member of this.options.members()) if (member === addr) return true
    return false
  }

  // --- Getting files ---

  async fetch(hash: Hash, signal: AbortSignal): Promise<Uint8Array | null> {
    if (!p2pActivity.getBudget().enabled) return null
    return this.search(hash, signal)
  }

  /** Several players often want the same file at once, so one search answers them all. */
  private async search(hash: Hash, signal: AbortSignal): Promise<Uint8Array | null> {
    const key = toHex(hash)
    let search = this.searches.get(key)
    if (!search) {
      search = this.askMembers(hash).finally(() => this.searches.delete(key))
      this.searches.set(key, search)
    }
    signal.throwIfAborted()
    return new Promise((resolve, reject) => {
      const stop = () => reject(signal.reason)
      signal.addEventListener('abort', stop, { once: true })
      search.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
    })
  }

  private async askMembers(hash: Hash): Promise<Uint8Array | null> {
    const hub = this.options.hub?.()
    // Without a direct link every byte goes through a relay, so then the hub is asked instead.
    const throughHub = hub !== undefined && !this.isSilent(hub)
    const waiting = [...this.options.members()]
      .filter((addr) => !this.isSilent(addr) && (!throughHub || addr === hub || this.link.isDirect?.(addr)))
      .sort((a, b) => this.rank(b) - this.rank(a))

    let found: Uint8Array | null = null
    const done = new AbortController()
    const signal = AbortSignal.any([done.signal, this.lifetime.signal])
    const askNext = async () => {
      for (let addr = waiting.shift(); addr !== undefined && !signal.aborted; addr = waiting.shift()) {
        const data = await this.ask(addr, hash, 0, signal)
        if (data && !found) {
          found = data
          this.lastProvider = addr
          done.abort()
        }
      }
    }
    if (!(throughHub && waiting.length === 1)) {
      // Who sent the last block most likely has the next one too. Others would only send it twice.
      if (waiting[0] === this.lastProvider) {
        const data = await this.ask(waiting.shift()!, hash, 0, signal)
        if (data) return data
      }
      await Promise.all(Array.from({ length: MAX_ASKED_AT_ONCE }, askNext))
    }
    if (found || !throughHub || this.lifetime.signal.aborted) return found
    return this.ask(hub, hash, 1, this.lifetime.signal)
  }

  private rank(addr: string): number {
    return (addr === this.lastProvider ? 2 : 0) + (this.link.isDirect?.(addr) ? 1 : 0)
  }

  private isSilent(addr: string): boolean {
    return (this.silentUntil.get(addr) ?? 0) > performance.now()
  }

  private async ask(addr: string, hash: Hash, htl: number, signal: AbortSignal): Promise<Uint8Array | null> {
    const transport = await this.transport
    if (!transport || signal.aborted) return null
    const peer = this.link.files!.fullAddr(addr)
    try {
      // A player with another version may not answer at all. Find out quickly, not after a whole timeout.
      const answered = performance.now() - (this.answeredAt.get(addr) ?? -Infinity) < ANSWER_VALID_MS
      if (!answered && !(await transport.probe(peer))) throw Error('No answer')
      const data = await transport.get(hash, [peer], htl, signal)
      this.answeredAt.set(addr, performance.now())
      return data
    } catch {
      if (!signal.aborted) {
        this.answeredAt.delete(addr)
        this.silentUntil.set(addr, performance.now() + SILENT_RETRY_MS)
      }
      return null
    }
  }

  // --- Giving files ---

  private async serve(hash: Hash, addr: string, signal: AbortSignal, htl: number): Promise<Uint8Array | null> {
    if (!p2pActivity.getBudget().canServePeer('session') || !this.limiter.allow(addr)) return null
    let data = await this.cache.get(hash).catch(() => null)
    if (!data && htl > 0) {
      data = await this.search(hash, signal)
      if (data) void this.cache.putVerified(hash, data).catch(() => {})
    }
    this.limiter.recordOutcome(addr, data !== null)
    return data
  }

  private capFor(addr: string, limit: number): number {
    const now = performance.now()
    const member = this.stateOf(addr)
    if (now - member.sentAt > SILENT_RETRY_MS) member.pace.begin()
    member.sentAt = now
    let cap = this.link.isDirect?.(addr) ? limit : Math.min(limit, SESSION_SLOW_UPLOAD_BYTES_PER_SEC)
    if (this.link.files!.pressure() === 2) cap /= 4
    return Math.max(MIN_BYTES_PER_SEC, cap * member.pace.share)
  }

  // --- Keeping out of the way of the game ---

  private stateOf(addr: string): Member {
    let member = this.states.get(addr)
    if (!member) {
      member = { pace: new SharePace(), sentAt: -Infinity, answers: false, checkedAt: -Infinity }
      this.states.set(addr, member)
    }
    return member
  }

  private backgroundShare(): number {
    let share = 1
    for (const { pace } of this.states.values()) share = Math.min(share, pace.share)
    return share
  }

  private checkDelays(now: number): void {
    const members = [...this.options.members()]
    for (const addr of this.states.keys()) if (!members.includes(addr)) this.states.delete(addr)
    const { friendBps, otherBps } = getP2PBandwidthSnapshot()
    const background = friendBps + otherBps > 0
    members.forEach((addr, i) => {
      const member = this.stateOf(addr)
      const sending = now - member.sentAt < DELAY_LOST_MS
      if (!sending && i >= IDLE_CHECKED_MEMBERS) return
      if (member.check) {
        if (now - member.check.at < DELAY_LOST_MS) return
        member.check = undefined
        if (member.answers) member.pace.observe(Infinity, now)
      }
      if (now - member.checkedAt < (sending || background ? DELAY_CHECK_MS : IDLE_DELAY_CHECK_MS)) return
      member.checkedAt = now
      member.check = { seq: (this.checkSeq = (this.checkSeq + 1) >>> 0), at: now }
      void this.link.sendPort!(addr, SESSION_DELAY_PORT, delayPacket(0, member.check.seq))
    })
  }

  private onDelayPacket(from: string, data: Uint8Array): void {
    const addr = short(from)
    if (data.byteLength !== 5 || !this.isMember(addr)) return
    const seq = new DataView(data.buffer, data.byteOffset, 5).getUint32(1, true)
    if (data[0] === 0) {
      void this.link.sendPort!(addr, SESSION_DELAY_PORT, delayPacket(1, seq))
      return
    }
    const member = this.states.get(addr)
    if (data[0] !== 1 || !member?.check || member.check.seq !== seq) return
    const now = performance.now()
    member.answers = true
    member.pace.observe(now - member.check.at, now)
    member.check = undefined
  }
}

function short(peer: string): string {
  return peer.slice(-64).toLowerCase()
}

function delayPacket(kind: 0 | 1, seq: number): Uint8Array {
  const packet = new Uint8Array(5)
  packet[0] = kind
  new DataView(packet.buffer).setUint32(1, seq, true)
  return packet
}

/** Nothing on links that carry only game packets, as in tests. */
export function attachSessionFiles(link: RawLink, options: SessionFilesOptions): SessionFiles | undefined {
  return link.files && link.registerPort && link.sendPort ? new SessionFiles(link, options) : undefined
}
