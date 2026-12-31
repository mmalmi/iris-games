import { fromHex, toHex, type FipsIdentity } from '@fips/core'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import {
  OriginCommitSigner,
  OriginCommitVerifier,
  SenderKeyRing,
  openCallV4Frame,
  sealCallV4Frame,
  unwrapSenderKey,
  wrapSenderKey,
} from '@iris/calls/crypto'
import { CallForwarder, type CallForwarderStats, type ForwarderSubscriptionEntry } from '@iris/calls/forwarder'
import {
  CallV4Receiver,
  FLAG_ENCRYPTED,
  TRACK_AUDIO,
  computeRoomTag,
  encodeCallV4,
  isCallV4Packet,
  peekCallV4Header,
  roomTagsEqual,
  senderTagFromPeer,
  type CallV4Frame,
} from '@iris/calls/protocolV4'
import { CallTopology, type CallTopologyMode, type PeerCapability } from '@iris/calls/topology'
import {
  CTRL_CAP,
  CTRL_FWD_DEMAND,
  CTRL_FWD_SUB,
  CTRL_HELPER_PING,
  CTRL_HELPER_PONG,
  CTRL_KEY_ACK,
  CTRL_KEY_RELAY,
  CTRL_KEY_REQ,
  CTRL_LEAVE,
  CTRL_ORIGIN_COMMIT,
  CTRL_SENDER_KEY,
  CTRL_SUB,
  MAX_VOICE_BUNDLE_BYTES,
  MAX_VOICE_BUNDLE_FRAMES,
  MAX_VOICE_BYTES,
  VoiceRateLimiter,
  decodeVoiceBundle,
  decodeVoiceControl,
  encodeVoiceBundle,
  encodeVoiceControl,
  isVoiceBundlePacket,
  isVoiceControlPacket,
  type SessionVoicePacket,
  type VoiceControlMessage,
} from './session-voice.ts'

export const MAX_VOICE_MESH_PEERS = 63
export type VoiceCongestionLevel = 0 | 1 | 2
const HELPER_SPEAKERS_BY_CONGESTION: readonly [number, number, number] = [4, 2, 1]
const HELPER_SPEAKER_TTL_MS = 450
const HELPER_PING_INTERVAL_MS = 1500
const HELPER_LIVENESS_TIMEOUT_MS = 3500
const MAX_HELPER_EGRESS_PKTS_PER_100MS = 120
const MAX_ZERO_HELPER_DIRECT_TARGETS = 4
const RECEIVER_TOP_N_SPEAKERS = 4
const RECEIVER_ACTIVE_WINDOW_MS = 1500
const KEY_REQ_COOLDOWN_MS = 500
const COMMIT_FLUSH_MS = 450
const COMMIT_FLUSH_BATCH = 24
const COMMIT_MAX_PER_SEC = 8
const PENDING_DECRYPT_TTL_MS = 500
const PENDING_DECRYPT_MAX_PER_SENDER = 4
const ACTIVE_SPEAK_WINDOW_MS = 5000
const TICK_INTERVAL_MS = 1500

/** Quantize uplink into shared discrete tiers so all 64 peers converge on the exact same helper pool. */
export function quantizeHelperUplinkKbps(uplinkKbps: number, mobile: boolean, isGameHost: boolean): number {
  if (mobile) return 4_000
  if (isGameHost) return 10_000
  if (uplinkKbps >= 25_000) return 30_000
  if (uplinkKbps >= 8_000) return 10_000
  return 4_000
}

export function canonicalVoicePeer(addr: string): string {
  const clean = addr.trim().toLowerCase()
  if (/^(02|03)[0-9a-f]{64}$/.test(clean)) return `02${clean.slice(2)}`
  if (/^[0-9a-f]{64}$/.test(clean)) return `02${clean}`
  return ''
}

/** Dynamic helper pool size scaling with room size (4..8 helpers for 5..64 players). */
export function voiceHelperPoolSize(totalPeers: number, availableHelpers: number): number {
  if (totalPeers <= 4 || availableHelpers <= 0) return 0
  const target = Math.max(4, Math.min(8, Math.ceil(totalPeers / 8)))
  return Math.min(availableHelpers, target)
}

export interface SessionVoiceMeshMetrics {
  mode: CallTopologyMode
  degradedZeroHelpers: boolean
  peerCount: number
  epoch: number
  congestionLevel: VoiceCongestionLevel
  maxHelperSpeakers: number
  eligibleHelpers: string[]
  helperPool: string[]
  primaryHelper?: string
  standbyHelper?: string
  uploadedPackets: number
  uploadedBytes: number
  forwardedPackets: number
  bundledPackets: number
  shedForwardedPackets: number
  receivedPackets: number
  originVerified: number
  originForged: number
  helperFailovers: number
  forwarderStats: CallForwarderStats | null
}

export interface SessionVoiceMeshOptions {
  /** Stable session room identifier (32-hex game roomTag) used to derive the 8B IC04 roomTag. */
  roomId: string
  /** Ephemeral per-session FIPS identity from createFipsLink. */
  identity: FipsIdentity
  /** Send an unreliable FIPS datagram on SESSION_VOICE_PORT to a canonical compressed or x-only peer. */
  sendDatagram: (dstPeer: string, payload: Uint8Array) => Promise<void>
  /** Register inbound datagram handler on SESSION_VOICE_PORT. */
  registerHandler: (onDatagram: (fromAddr: string, payload: Uint8Array) => void) => () => void
  /** Returns canonical `02<xonly>` peers with an active direct WebRTC link. */
  getDirectPeers?: () => ReadonlySet<string>
  /** Request direct WebRTC upgrade to a peer (bounded to helpers in large rooms). */
  tryDirect?: (peerFull: string) => void
  /** Called with decrypted, authenticated voice audio mapped to session peerId. */
  onVoice: (packet: SessionVoicePacket) => void
  /** Called if a helper tampers with or injects forged frames caught by BIP-340 origin commitments. */
  onOriginForgery?: (senderPeer: string, helperPeer?: string) => void
  /** Game hosts avoid helper forwarding whenever any non-host foreground desktop peer is available. */
  isGameHost?: boolean
  mobile?: boolean
  background?: boolean
  listenEnabled?: boolean
  speakArmed?: boolean
  localPeerId?: number
  uplinkKbps?: number
  maxFanout?: number
}

interface AdmittedVoicePeer {
  peer: string // canonical 02<64-hex>
  peerId: number
  senderTag: number
  joinedAt: number
  heardDirect: boolean
  everDirect: boolean
  advertisedDirect: boolean
  directDialedAt: number
  capReceived: boolean
  lastHeardAt: number
  lastHelperPingAt: number
  helperPingPendingSince: number
  localAudioEnergy: number
  lastAudioDecryptedAt: number
  wantAudio: boolean
  ackedKeyEpoch: number
  cachedWrapEpoch: number
  cachedWrapBytes?: Uint8Array
  lastKeyReqSentAt: number
  lastKeyReqServedAt: number
  commitWindowStart: number
  commitWindowCount: number
  keyRelayWindowStart: number
  keyRelayWindowCount: number
  lastMediaVia?: string
  remoteCap: {
    direct: boolean
    mobile: boolean
    background: boolean
    bundle: boolean
    uplinkKbps: number
    maxFanout: number
    rttMs: number
  }
}

interface PendingDecryptFrame {
  at: number
  fromPeer: string
  frame: CallV4Frame
}

interface ListenerShardAssignment {
  mode: CallTopologyMode
  pool: string[]
  /** Assigned downstream audio helper for a given listener (if non-pool leaf). */
  primaryHelper?: string
  /** Disjoint helper relaying signed BIP-340 origin commits for cross-verification. */
  commitHelper?: string
  /** Shards of non-pool listeners indexed by pool index (0..pool.length-1). */
  shards: string[][]
}

/**
 * Pure-P2P scalable IC04 voice mesh + balanced listener-sharded helper forwarding for Iris Games.
 *
 * - <= 4 players: 1-hop direct P2P WebRTC/FIPS mesh.
 * - 5..64 players: dynamically sized helper pool (4..8 non-host foreground desktops) with
 *   balanced listener sharding so every helper serves strictly ~N/K listeners (<=15 at 64 players / 4 helpers).
 * - Gameplay-first adaptive speaker cap: 4 -> 2 -> 1 simultaneous forwarded voices under congestion.
 * - Game host excluded from assisted forwarding whenever any non-host foreground desktop exists.
 * - Blind multi-speaker `IB01` encrypted frame bundling on helper -> listener cuts packet rate up to 4x.
 * - Disjoint-helper BIP-340 Schnorr origin commits detect helper forgery and fail over cleanly.
 */
export class SessionVoiceMesh {
  readonly roomId: string
  readonly roomTag: Uint8Array
  readonly localPeer: string
  readonly localTag: number

  private readonly identity: FipsIdentity
  private readonly sendDatagramFn: (dstPeer: string, payload: Uint8Array) => Promise<void>
  private readonly getDirectPeers?: () => ReadonlySet<string>
  private readonly tryDirect?: (peerFull: string) => void
  private readonly onVoice: (packet: SessionVoicePacket) => void
  private readonly onOriginForgery?: (senderPeer: string, helperPeer?: string) => void

  private readonly keyRing: SenderKeyRing
  private readonly originSigner: OriginCommitSigner
  private readonly originVerifier: OriginCommitVerifier
  private readonly receiver: CallV4Receiver
  private readonly topology: CallTopology
  private readonly forwarder?: CallForwarder
  private readonly fwdLimiter = new VoiceRateLimiter()
  private readonly rxLimiter = new VoiceRateLimiter()
  private readonly helperActiveSpeakers = new Map<number, number>() // senderTag -> lastMs

  private readonly admitted = new Map<string, AdmittedVoicePeer>()
  private readonly tagToPeer = new Map<number, string>()
  private readonly forwarderDemand = new Map<string, boolean>() // helperPeer -> wants audio from us
  private readonly lastDirectSubSent = new Map<string, string>()
  private readonly lastFwdSubSent = new Map<string, string>()
  private readonly lastFwdSubTags = new Map<string, Set<number>>()
  private readonly pendingDecrypt = new Map<string, PendingDecryptFrame[]>() // "senderTag:epoch" -> frames
  private readonly pendingBundles = new Map<string, Uint8Array[]>() // dstPeer -> queued IC04 frames
  private readonly seenKeyRelays = new Map<string, number>() // "epoch:wrappedHex" -> lastMs
  private bundleFlushScheduled = false
  private helperEgressWindowStart = 0
  private helperEgressWindowCount = 0
  private helperPingSeq = 0
  private receiverSuppressedTags = new Set<number>()

  private cachedUploadTargets: string[] | null = null
  private cachedShard: ListenerShardAssignment | null = null

  private isGameHost: boolean
  private mobile: boolean
  private background: boolean
  private listenEnabled: boolean
  private speakArmed: boolean
  private localPeerId: number
  private congestionLevel: VoiceCongestionLevel = 0
  private readonly uplinkKbps: number
  private readonly maxFanout: number

  private hasSpoken = false
  private epochDirty = false
  private lastSpokeAt = -Infinity
  private lastCommitFlushAt = 0
  private outSeq = 0
  private tickCount = 0
  private timer?: ReturnType<typeof setInterval>
  private unregister: () => void
  private closed = false

  // Metrics
  private uploadedPackets = 0
  private uploadedBytes = 0
  private forwardedPackets = 0
  private bundledPackets = 0
  private shedForwardedPackets = 0
  private receivedPackets = 0
  private originVerified = 0
  private originForged = 0
  private helperFailovers = 0

  constructor(options: SessionVoiceMeshOptions) {
    this.roomId = options.roomId
    this.identity = options.identity
    this.roomTag = computeRoomTag(options.roomId)
    this.localPeer = canonicalVoicePeer(toHex(options.identity.publicKey))
    this.localTag = senderTagFromPeer(this.localPeer)
    this.sendDatagramFn = options.sendDatagram
    this.getDirectPeers = options.getDirectPeers
    this.tryDirect = options.tryDirect
    this.onVoice = options.onVoice
    this.onOriginForgery = options.onOriginForgery

    this.isGameHost = options.isGameHost ?? false
    this.mobile = options.mobile ?? false
    this.background = options.background ?? false
    this.listenEnabled = options.listenEnabled ?? true
    this.speakArmed = options.speakArmed ?? false
    this.localPeerId = options.localPeerId ?? 0
    this.uplinkKbps = quantizeHelperUplinkKbps(
      options.uplinkKbps ?? (this.mobile ? 4_000 : this.isGameHost ? 10_000 : 30_000),
      this.mobile,
      this.isGameHost,
    )
    this.maxFanout = options.maxFanout ?? (this.mobile ? 0 : MAX_VOICE_MESH_PEERS)

    this.keyRing = new SenderKeyRing(this.roomTag)
    this.keyRing.rotateLocalEpoch()
    this.originSigner = new OriginCommitSigner(this.identity, this.roomTag, this.localTag)
    this.originVerifier = new OriginCommitVerifier(this.roomTag)
    this.receiver = new CallV4Receiver(this.roomTag, true)
    this.topology = new CallTopology(this.localPeer)
    this.topology.updateCapability(this.localCapability())

    if (!this.mobile) {
      this.forwarder = new CallForwarder({
        roomTag: this.roomTag,
        sendDatagram: (dst, payload) => this.enqueueHelperForward(dst, payload),
        onUpstreamDemand: (senderTag, tracks) => {
          const sender = this.tagToPeer.get(senderTag >>> 0)
          if (sender && !this.closed) {
            this.sendControl(sender, {
              type: CTRL_FWD_DEMAND,
              senderTag: senderTag >>> 0,
              wantAudio: tracks.includes(TRACK_AUDIO),
            })
          }
        },
      })
    }

    this.unregister = options.registerHandler((fromAddr, payload) => {
      if (this.closed) return
      const peer = canonicalVoicePeer(fromAddr)
      if (!peer) return
      this.onDatagram(peer, payload)
    })
  }

  private invalidateRoutingCache() {
    this.cachedUploadTargets = null
    this.cachedShard = null
  }

  private hasNonHostEligibleHelper(): boolean {
    for (const entry of this.admitted.values()) {
      if (
        entry.peerId !== 0 &&
        entry.remoteCap.direct &&
        !entry.remoteCap.mobile &&
        !entry.remoteCap.background &&
        entry.remoteCap.maxFanout >= 2
      ) {
        return true
      }
    }
    return false
  }

  private maxHelperSpeakers(): number {
    const base = HELPER_SPEAKERS_BY_CONGESTION[this.congestionLevel]
    // Last-resort game host fallback caps even tighter to protect game tick budget.
    return this.isGameHost ? Math.min(base, 2) : base
  }

  get isActive(): boolean {
    return this.listenEnabled || this.speakArmed
  }

  private localCapability(): PeerCapability {
    const directCount = this.getDirectPeers ? this.getDirectPeers().size : this.admitted.size
    // Game host avoids being drafted as an assisted voice helper whenever any non-host desktop exists.
    // Peers with voice chat turned completely off never forward or act as helpers.
    const hostShouldYield = this.isGameHost && this.admitted.size >= 4 && this.hasNonHostEligibleHelper()
    const canForward =
      this.isActive && !this.mobile && !this.background && !hostShouldYield && this.maxFanout >= 2
    return {
      peer: this.localPeer,
      direct: this.getDirectPeers ? directCount > 0 || this.admitted.size === 0 : true,
      rttMs: 20,
      uplinkKbps: quantizeHelperUplinkKbps(this.uplinkKbps, this.mobile, this.isGameHost),
      mobile: this.mobile,
      background: this.background,
      maxFanout: canForward ? this.maxFanout : 0,
    }
  }

  /**
   * Computes deterministic balanced listener sharding across the top K (4..8) helpers.
   * Every non-pool listener is assigned to exactly one primary helper (strictly ~N/K listeners per helper)
   * and receives cross-checked BIP-340 origin commits from a disjoint helper in the pool.
   */
  private computeSharding(now?: number): ListenerShardAssignment {
    if (now === undefined && this.cachedShard) return this.cachedShard
    const totalPeers = this.admitted.size + 1
    const eligible = this.topology.eligibleHelpers(now)
    const k = voiceHelperPoolSize(totalPeers, eligible.length)
    if (totalPeers <= 4 || k === 0) {
      const meshRes: ListenerShardAssignment = { mode: 'mesh', pool: [], shards: [] }
      if (now === undefined) this.cachedShard = meshRes
      return meshRes
    }
    const pool = eligible.slice(0, k)
    const poolSet = new Set(pool)
    const nonPool: string[] = []
    if (!poolSet.has(this.localPeer)) nonPool.push(this.localPeer)
    for (const peer of this.admitted.keys()) {
      if (!poolSet.has(peer)) nonPool.push(peer)
    }
    nonPool.sort()

    const shards: string[][] = Array.from({ length: pool.length }, () => [])
    let primaryHelper: string | undefined
    let commitHelper: string | undefined
    for (let i = 0; i < nonPool.length; i++) {
      const listener = nonPool[i]
      const slot = i % pool.length
      shards[slot].push(listener)
      if (listener === this.localPeer) {
        primaryHelper = pool[slot]
        if (pool.length >= 2) {
          commitHelper = pool[(slot + pool.length - 1) % pool.length]
        }
      }
    }
    const res: ListenerShardAssignment = {
      mode: 'assisted',
      pool,
      primaryHelper,
      commitHelper,
      shards,
    }
    if (now === undefined) this.cachedShard = res
    return res
  }

  private allowHelperEgress(now: number): boolean {
    if (now - this.helperEgressWindowStart >= 100) {
      this.helperEgressWindowStart = now
      this.helperEgressWindowCount = 0
    }
    const budget =
      this.congestionLevel === 2
        ? Math.floor(MAX_HELPER_EGRESS_PKTS_PER_100MS / 4)
        : this.congestionLevel === 1
          ? Math.floor(MAX_HELPER_EGRESS_PKTS_PER_100MS / 2)
          : MAX_HELPER_EGRESS_PKTS_PER_100MS
    if (this.helperEgressWindowCount >= budget) {
      this.shedForwardedPackets++
      return false
    }
    this.helperEgressWindowCount++
    return true
  }

  private enqueueHelperForward(dst: string, payload: Uint8Array): Promise<void> {
    if (this.closed) return Promise.resolve()
    const entry = this.admitted.get(dst)
    // Bundle intact encrypted IC04 frames when targeting a bundle-capable listener.
    if (entry?.remoteCap.bundle && isCallV4Packet(payload)) {
      let q = this.pendingBundles.get(dst)
      if (!q) {
        q = []
        this.pendingBundles.set(dst, q)
      }
      if (q.length >= MAX_VOICE_BUNDLE_FRAMES * 2) {
        this.shedForwardedPackets++
        return Promise.resolve()
      }
      q.push(payload)
      if (!this.bundleFlushScheduled) {
        this.bundleFlushScheduled = true
        queueMicrotask(() => this.flushHelperBundles())
      }
      return Promise.resolve()
    }
    if (!this.allowHelperEgress(performance.now())) return Promise.resolve()
    this.forwardedPackets++
    return this.sendDatagramFn(dst, payload)
  }

  /** Flush queued multi-speaker frames per listener, bundling 2..8 frames into one `IB01` datagram. */
  flushHelperBundles() {
    this.bundleFlushScheduled = false
    if (this.closed || this.pendingBundles.size === 0) {
      this.pendingBundles.clear()
      return
    }
    const now = performance.now()
    for (const [dst, frames] of this.pendingBundles) {
      let i = 0
      while (i < frames.length) {
        if (!this.allowHelperEgress(now)) {
          this.shedForwardedPackets += frames.length - i - 1
          break
        }
        if (frames.length - i === 1) {
          this.forwardedPackets++
          void this.sendDatagramFn(dst, frames[i]).catch(() => {})
          i++
          continue
        }
        let batchBytes = 5
        let end = i
        while (
          end < frames.length &&
          end - i < MAX_VOICE_BUNDLE_FRAMES &&
          batchBytes + 2 + frames[end].byteLength <= MAX_VOICE_BUNDLE_BYTES
        ) {
          batchBytes += 2 + frames[end].byteLength
          end++
        }
        if (end - i >= 2) {
          const bundled = encodeVoiceBundle(frames.slice(i, end))
          if (bundled) {
            this.forwardedPackets++
            this.bundledPackets++
            void this.sendDatagramFn(dst, bundled).catch(() => {})
            i = end
            continue
          }
        }
        this.forwardedPackets++
        void this.sendDatagramFn(dst, frames[i]).catch(() => {})
        i++
      }
    }
    this.pendingBundles.clear()
  }

  private ensureTimer() {
    if (this.timer || this.closed || !this.isActive || this.admitted.size === 0) return
    this.timer = setInterval(() => this.tick(), TICK_INTERVAL_MS)
  }

  private stopTimerIfIdle() {
    if (this.timer && (this.closed || !this.isActive || this.admitted.size === 0)) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  metrics(now?: number): SessionVoiceMeshMetrics {
    const sharding = this.computeSharding(now)
    const degradedZeroHelpers = this.admitted.size + 1 > 4 && sharding.pool.length === 0
    return {
      mode: sharding.mode,
      degradedZeroHelpers,
      peerCount: this.admitted.size,
      epoch: this.keyRing.currentEpoch,
      congestionLevel: this.congestionLevel,
      maxHelperSpeakers: this.maxHelperSpeakers(),
      eligibleHelpers: this.topology.eligibleHelpers(now),
      helperPool: sharding.pool,
      primaryHelper: sharding.primaryHelper ?? sharding.pool[0],
      standbyHelper: sharding.commitHelper ?? sharding.pool[1],
      uploadedPackets: this.uploadedPackets,
      uploadedBytes: this.uploadedBytes,
      forwardedPackets: this.forwardedPackets,
      bundledPackets: this.bundledPackets,
      shedForwardedPackets: this.shedForwardedPackets,
      receivedPackets: this.receivedPackets,
      originVerified: this.originVerified,
      originForged: this.originForged,
      helperFailovers: this.helperFailovers,
      forwarderStats: this.forwarder?.stats() ?? null,
    }
  }

  /**
   * Optional local E2EE audio energy report from the local decoder (zero cleartext VAD on wire).
   * Helps receiver-driven top-4 speaker selection rank the loudest/clearest voices during overload.
   */
  reportLocalVoiceEnergy(peerId: number, energy: number, now = performance.now()) {
    for (const entry of this.admitted.values()) {
      if (entry.peerId === peerId) {
        entry.localAudioEnergy = Math.max(0, energy)
        entry.lastAudioDecryptedAt = now
        break
      }
    }
  }

  /** Step concurrent forwarded speakers 4 -> 2 -> 1 under gameplay congestion before gameplay suffers. */
  setCongestionLevel(level: VoiceCongestionLevel) {
    if (this.closed || this.congestionLevel === level) return
    this.congestionLevel = level
    const cap = this.maxHelperSpeakers()
    if (this.helperActiveSpeakers.size > cap) {
      // Keep the most recently active speakers and shed the rest immediately.
      const entries = [...this.helperActiveSpeakers.entries()].sort((a, b) => b[1] - a[1])
      this.helperActiveSpeakers.clear()
      for (let i = 0; i < Math.min(cap, entries.length); i++) {
        this.helperActiveSpeakers.set(entries[i][0], entries[i][1])
      }
    }
  }

  setLocalRole(isGameHost: boolean, localPeerId?: number) {
    const nextPeerId = localPeerId ?? this.localPeerId
    if (this.isGameHost === isGameHost && this.localPeerId === nextPeerId) return
    this.isGameHost = isGameHost
    this.localPeerId = nextPeerId
    this.refreshTopology()
  }

  setListenEnabled(enabled: boolean) {
    if (this.closed || this.listenEnabled === enabled) return
    const wasActive = this.isActive
    this.listenEnabled = enabled
    const nowActive = this.isActive
    this.topology.updateCapability(this.localCapability())
    this.invalidateRoutingCache()
    if (!nowActive) {
      if (wasActive) {
        this.forwarder?.clear()
        this.helperActiveSpeakers.clear()
        this.pendingBundles.clear()
        this.pendingDecrypt.clear()
        this.broadcastCapability()
        this.syncSubscriptions(true)
      }
      this.stopTimerIfIdle()
      return
    }
    this.ensureTimer()
    this.broadcastCapability()
    this.syncSubscriptions(true)
    if (!wasActive) this.dialPreferredDirect(performance.now())
  }

  setSpeakArmed(armed: boolean) {
    if (this.closed || this.speakArmed === armed) return
    const wasActive = this.isActive
    this.speakArmed = armed
    const nowActive = this.isActive
    if (!nowActive) {
      this.topology.updateCapability(this.localCapability())
      this.invalidateRoutingCache()
      if (wasActive) {
        this.forwarder?.clear()
        this.helperActiveSpeakers.clear()
        this.pendingBundles.clear()
        this.pendingDecrypt.clear()
        this.broadcastCapability()
        this.syncSubscriptions(true)
      }
      this.stopTimerIfIdle()
      return
    }
    if (!wasActive) {
      this.topology.updateCapability(this.localCapability())
      this.invalidateRoutingCache()
      this.ensureTimer()
      this.broadcastCapability()
      this.syncSubscriptions(true)
      this.dialPreferredDirect(performance.now())
    }
    if (armed) this.ensureSenderKeyReady(performance.now())
  }

  setBackground(background: boolean) {
    if (this.closed || this.background === background) return
    this.background = background
    if (background) {
      this.forwarder?.clear()
      this.helperActiveSpeakers.clear()
      this.pendingBundles.clear()
    }
    this.refreshTopology()
  }

  admitPeer(peerId: number, addr: string): boolean {
    if (this.closed) return false
    const peer = canonicalVoicePeer(addr)
    if (!peer || peer === this.localPeer) return false
    const existing = this.admitted.get(peer)
    if (existing) {
      if (Number.isInteger(peerId) && peerId >= 0 && peerId <= 0xffff) {
        existing.peerId = peerId
      }
      return true
    }
    if (this.admitted.size >= MAX_VOICE_MESH_PEERS) return false
    const tag = senderTagFromPeer(peer)
    if (tag === this.localTag || this.tagToPeer.has(tag)) return false

    const xOnly = fromHex(peer.slice(2))
    const now = performance.now()
    const entry: AdmittedVoicePeer = {
      peer,
      peerId: Number.isInteger(peerId) && peerId >= 0 && peerId <= 0xffff ? peerId : tag & 0xffff,
      senderTag: tag,
      joinedAt: now,
      heardDirect: false,
      everDirect: Boolean(this.getDirectPeers?.().has(peer)),
      advertisedDirect: true,
      directDialedAt: 0,
      capReceived: false,
      lastHeardAt: now,
      lastHelperPingAt: 0,
      helperPingPendingSince: 0,
      localAudioEnergy: 0,
      lastAudioDecryptedAt: 0,
      wantAudio: true,
      ackedKeyEpoch: 0,
      cachedWrapEpoch: 0,
      lastKeyReqSentAt: -Infinity,
      lastKeyReqServedAt: -Infinity,
      commitWindowStart: 0,
      commitWindowCount: 0,
      keyRelayWindowStart: 0,
      keyRelayWindowCount: 0,
      remoteCap: {
        direct: true,
        mobile: false,
        background: false,
        bundle: false,
        uplinkKbps: peerId === 0 ? 10_000 : 30_000,
        maxFanout: peerId === 0 ? 0 : MAX_VOICE_MESH_PEERS,
        rttMs: 20,
      },
    }
    this.admitted.set(peer, entry)
    this.tagToPeer.set(tag, peer)
    this.originVerifier.registerSender(tag, xOnly)
    this.topology.updateCapability({
      peer,
      ...entry.remoteCap,
    })
    const prevLocalFanout = this.localCapMaxFanout()
    this.topology.updateCapability(this.localCapability())
    this.invalidateRoutingCache()

    if (!this.isActive) return true

    this.ensureTimer()
    if (this.isGameHost && this.localCapMaxFanout() !== prevLocalFanout) {
      this.broadcastCapability()
    } else {
      this.sendControl(peer, this.capMessage())
    }
    if (this.hasSpoken && !this.epochDirty) {
      this.sendSenderKeyTo(peer)
    }
    this.syncSubscriptions()
    this.dialPreferredDirect(now)
    return true
  }

  private lastAdvertisedFanout = -1
  private localCapMaxFanout(): number {
    return this.localCapability().maxFanout
  }

  removePeer(addr: string) {
    const peer = canonicalVoicePeer(addr)
    const entry = this.admitted.get(peer)
    if (!entry) return

    this.admitted.delete(peer)
    this.tagToPeer.delete(entry.senderTag)
    this.forwarderDemand.delete(peer)
    this.lastDirectSubSent.delete(peer)
    this.lastFwdSubSent.delete(peer)
    this.lastFwdSubTags.delete(peer)
    this.pendingBundles.delete(peer)
    this.forwarder?.removeSubscriber(peer)
    this.helperActiveSpeakers.delete(entry.senderTag)
    this.fwdLimiter.drop(peer)
    this.rxLimiter.drop(peer)
    this.receiver.removeSender(entry.senderTag)
    this.keyRing.removeSender(entry.senderTag)
    this.originVerifier.unregisterSender(entry.senderTag)
    this.topology.removePeer(peer)
    this.invalidateRoutingCache()
    for (const key of this.pendingDecrypt.keys()) {
      if (key.startsWith(`${entry.senderTag}:`)) this.pendingDecrypt.delete(key)
    }

    if (this.hasSpoken) {
      const now = performance.now()
      if (this.isActive && this.admitted.size > 0 && now - this.lastSpokeAt <= ACTIVE_SPEAK_WINDOW_MS) {
        this.rotateAndDistributeKey(now)
      } else {
        this.epochDirty = true
      }
    }

    if (this.admitted.size > 0) {
      this.topology.updateCapability(this.localCapability())
      this.invalidateRoutingCache()
      if (this.isActive) {
        this.syncSubscriptions(true)
        this.dialPreferredDirect(performance.now())
      }
    } else {
      this.stopTimerIfIdle()
    }
  }

  refreshTopology(now = performance.now()) {
    if (this.closed) return
    const directSet = this.getDirectPeers?.()
    for (const entry of this.admitted.values()) {
      let isDirect = entry.advertisedDirect
      if (directSet) {
        if (directSet.has(entry.peer)) {
          entry.everDirect = true
          entry.directDialedAt = 0
        } else if (entry.everDirect) {
          // Never let stale remoteCap.direct keep a helper elected after local WebRTC disconnects!
          isDirect = false
        }
      }
      this.topology.updateCapability({
        peer: entry.peer,
        direct: isDirect,
        rttMs: entry.remoteCap.rttMs,
        uplinkKbps: entry.remoteCap.uplinkKbps,
        mobile: entry.remoteCap.mobile,
        background: entry.remoteCap.background,
        maxFanout: entry.remoteCap.maxFanout,
      })
    }
    this.topology.updateCapability(this.localCapability())
    this.invalidateRoutingCache()
    if (!this.isActive) return
    this.broadcastCapability()
    this.syncSubscriptions(false, now)
    this.dialPreferredDirect(now)
  }

  /**
   * Encrypt one Opus frame with current SFrame epoch key and upload in O(K) via balanced
   * helper pool (assisted mode, 5..64 peers) or directly to listening peers (1-hop mesh, <= 4 peers).
   */
  sendVoice(opusBytes: Uint8Array, _seq?: number, timestampMs = Date.now()): void {
    if (this.closed || !opusBytes || opusBytes.byteLength === 0 || opusBytes.byteLength > MAX_VOICE_BYTES) {
      return
    }
    if (this.admitted.size === 0) return

    const now = performance.now()
    this.ensureSenderKeyReady(now)

    const targets = this.audioUploadTargets()
    if (targets.length === 0) return

    if (this.outSeq >= 0xffffffff) {
      this.rotateAndDistributeKey(now)
      this.outSeq = 0
    }
    const mediaKey = this.keyRing.localMediaKey()
    if (!mediaKey) return

    const seq = this.outSeq++ >>> 0
    const tsUs = Math.max(0, Math.round(timestampMs)) * 1000
    const header = {
      roomTag: this.roomTag,
      senderTag: this.localTag,
      trackId: TRACK_AUDIO,
      flags: FLAG_ENCRYPTED,
      keyEpoch: this.keyRing.currentEpoch,
      seq,
      timestampUs: tsUs,
    }
    const sealed = sealCallV4Frame(mediaKey, header, opusBytes)
    this.originSigner.record(header, sealed)
    const packets = encodeCallV4({ ...header, payload: sealed })
    if (!packets.length) return

    this.lastSpokeAt = now
    for (const dst of targets) {
      for (const pkt of packets) {
        this.uploadedPackets++
        this.uploadedBytes += pkt.byteLength
        void this.sendDatagramFn(dst, pkt).catch(() => {})
      }
    }

    if (now - this.lastCommitFlushAt >= COMMIT_FLUSH_MS || this.originSigner.pendingCount >= COMMIT_FLUSH_BATCH) {
      this.flushOriginCommit(now)
    }
  }

  flushOriginCommit(now = performance.now()) {
    if (this.closed || this.originSigner.pendingCount === 0) return
    const commit = this.originSigner.flush()
    if (!commit) return
    this.lastCommitFlushAt = now
    const wire = encodeVoiceControl(this.roomTag, { type: CTRL_ORIGIN_COMMIT, commit })
    if (!wire) return

    const sharding = this.computeSharding(now)
    if (sharding.mode === 'assisted' && sharding.pool.length > 0) {
      for (const helper of sharding.pool) {
        if (helper !== this.localPeer && this.admitted.has(helper)) {
          void this.sendDatagramFn(helper, wire).catch(() => {})
        }
      }
      const myIdx = sharding.pool.indexOf(this.localPeer)
      if (myIdx >= 0 && sharding.pool.length >= 2) {
        const nextShard = sharding.shards[(myIdx + 1) % sharding.pool.length]
        for (const dst of nextShard) {
          if (this.admitted.has(dst)) {
            void this.sendDatagramFn(dst, wire).catch(() => {})
          }
        }
      } else if (sharding.pool.length === 1 && myIdx === 0) {
        for (const dst of sharding.shards[0]) {
          if (this.admitted.has(dst)) void this.sendDatagramFn(dst, wire).catch(() => {})
        }
      }
      return
    }
    // 0-helper degraded mode in large rooms: send compact binary commits ONLY to bounded upload targets (never 63x!).
    const commitTargets = this.admitted.size + 1 > 4 ? this.audioUploadTargets() : [...this.admitted.keys()]
    for (const peer of commitTargets) {
      void this.sendDatagramFn(peer, wire).catch(() => {})
    }
  }

  private ensureSenderKeyReady(now: number) {
    if (!this.hasSpoken) {
      this.hasSpoken = true
      this.epochDirty = false
      for (const peer of this.admitted.keys()) {
        this.sendSenderKeyTo(peer)
      }
      return
    }
    if (this.epochDirty) {
      this.rotateAndDistributeKey(now)
    }
  }

  private rotateAndDistributeKey(now: number) {
    this.flushOriginCommit(now)
    this.epochDirty = false
    this.keyRing.rotateLocalEpoch()
    for (const entry of this.admitted.values()) {
      entry.ackedKeyEpoch = 0
      entry.cachedWrapEpoch = 0
      entry.cachedWrapBytes = undefined
      this.sendSenderKeyTo(entry.peer)
    }
  }

  private audioUploadTargets(): string[] {
    if (this.cachedUploadTargets) return this.cachedUploadTargets
    const out: string[] = []
    const seen = new Set<string>()
    for (const [helper, want] of this.forwarderDemand) {
      if (want && this.admitted.has(helper) && !seen.has(helper)) {
        seen.add(helper)
        out.push(helper)
      }
    }
    const sharding = this.computeSharding()
    const degradedZeroHelpers = this.admitted.size + 1 > 4 && sharding.pool.length === 0
    if (degradedZeroHelpers) {
      // 0-helper guard: NEVER fall back to 63x full-mesh upload!
      // Cap direct fan-out to top <= 4 listening peers (preferring recently heard/active peers).
      const directCap = Math.min(MAX_ZERO_HELPER_DIRECT_TARGETS, this.maxHelperSpeakers())
      const candidates = [...this.admitted.values()]
        .filter((e) => e.wantAudio && !seen.has(e.peer))
        .sort((a, b) => (b.lastAudioDecryptedAt - a.lastAudioDecryptedAt) || (a.peer < b.peer ? -1 : 1))
      for (const entry of candidates) {
        if (out.length >= directCap) break
        seen.add(entry.peer)
        out.push(entry.peer)
      }
      this.cachedUploadTargets = out
      return out
    }
    for (const entry of this.admitted.values()) {
      if (entry.wantAudio && !seen.has(entry.peer)) {
        seen.add(entry.peer)
        out.push(entry.peer)
      }
    }
    this.cachedUploadTargets = out
    return out
  }

  private capMessage(reply = false): VoiceControlMessage {
    const cap = this.localCapability()
    this.lastAdvertisedFanout = cap.maxFanout
    return {
      type: CTRL_CAP,
      direct: cap.direct,
      mobile: cap.mobile,
      background: cap.background,
      listen: this.listenEnabled,
      bundle: true,
      ...(reply ? { reply: true } : {}),
      uplinkKbps: cap.uplinkKbps,
      maxFanout: cap.maxFanout,
      rttMs: cap.rttMs,
      peerId: this.localPeerId,
    }
  }

  private broadcastCapability() {
    if (this.closed || this.admitted.size === 0) return
    const wire = encodeVoiceControl(this.roomTag, this.capMessage())
    if (!wire) return
    for (const peer of this.admitted.keys()) {
      void this.sendDatagramFn(peer, wire).catch(() => {})
    }
  }

  private fallbackHelperPeer(): string | undefined {
    if (this.isGameHost) return undefined
    for (const entry of this.admitted.values()) {
      if (entry.peerId === 0 && entry.heardDirect) {
        return entry.peer
      }
    }
    return undefined
  }

  private sendSenderKeyTo(peer: string) {
    if (this.closed) return
    const current = this.keyRing.localSenderSecret()
    if (!current) return
    const entry = this.admitted.get(peer)
    let wrapped: Uint8Array
    if (entry && entry.cachedWrapEpoch === current.epoch && entry.cachedWrapBytes) {
      wrapped = entry.cachedWrapBytes
    } else {
      const wrappedHex = wrapSenderKey(
        this.identity.secretKey,
        peer,
        this.roomTag,
        current.epoch,
        current.secret,
      )
      wrapped = hexToBytes(wrappedHex)
      if (entry) {
        entry.cachedWrapEpoch = current.epoch
        entry.cachedWrapBytes = wrapped
      }
    }
    this.sendControl(peer, {
      type: CTRL_SENDER_KEY,
      epoch: current.epoch,
      wrapped,
    })
    const fallback = this.fallbackHelperPeer()
    if (entry && !entry.heardDirect && fallback && fallback !== peer) {
      this.sendControl(fallback, {
        type: CTRL_KEY_RELAY,
        peerXOnly: fromHex(peer.slice(2)),
        epoch: current.epoch,
        wrapped,
      })
    }
  }

  private sendControl(dst: string, msg: VoiceControlMessage) {
    if (this.closed) return
    const wire = encodeVoiceControl(this.roomTag, msg)
    if (wire) void this.sendDatagramFn(dst, wire).catch(() => {})
  }

  /**
   * Receiver-driven top-N speaker overload filter computed strictly from local decrypted E2EE activity
   * (zero cleartext VAD bits on the wire). Returns set of active noisy tags to suppress when > topN shout at once.
   */
  private computeSuppressedLoudSpeakers(now: number): Set<number> {
    const cap = Math.min(RECEIVER_TOP_N_SPEAKERS, this.maxHelperSpeakers())
    const active: AdmittedVoicePeer[] = []
    for (const entry of this.admitted.values()) {
      if (entry.lastAudioDecryptedAt > 0 && now - entry.lastAudioDecryptedAt <= RECEIVER_ACTIVE_WINDOW_MS) {
        active.push(entry)
      }
    }
    const suppressed = new Set<number>()
    if (active.length <= cap) return suppressed
    active.sort((a, b) => {
      if (b.localAudioEnergy !== a.localAudioEnergy) return b.localAudioEnergy - a.localAudioEnergy
      if (b.lastAudioDecryptedAt !== a.lastAudioDecryptedAt) return b.lastAudioDecryptedAt - a.lastAudioDecryptedAt
      return a.senderTag - b.senderTag
    })
    for (let i = cap; i < active.length; i++) {
      suppressed.add(active[i].senderTag)
    }
    return suppressed
  }

  private syncSubscriptions(force = false, now = performance.now()) {
    if (this.closed) return
    const byHelper = new Map<string, number[]>()
    const sharding = this.computeSharding(now)
    const isSelfPoolHelper = sharding.mode === 'assisted' && sharding.pool.includes(this.localPeer)
    const degradedZeroHelpers = this.admitted.size + 1 > 4 && sharding.pool.length === 0
    const fallback = this.fallbackHelperPeer()
    this.receiverSuppressedTags = this.computeSuppressedLoudSpeakers(now)

    // In 0-helper degraded mode, subscribe directly to at most MAX_ZERO_HELPER_DIRECT_TARGETS active peers.
    const allowedDegradedDirect = new Set<string>()
    if (degradedZeroHelpers && this.listenEnabled) {
      const cap = Math.min(MAX_ZERO_HELPER_DIRECT_TARGETS, this.maxHelperSpeakers())
      const ranked = [...this.admitted.values()].sort(
        (a, b) => (b.lastAudioDecryptedAt - a.lastAudioDecryptedAt) || (a.peer < b.peer ? -1 : 1),
      )
      for (const e of ranked.slice(0, cap)) allowedDegradedDirect.add(e.peer)
    }

    for (const entry of this.admitted.values()) {
      const suppressed = this.receiverSuppressedTags.has(entry.senderTag)
      let helper: string | undefined
      if (
        this.listenEnabled &&
        !suppressed &&
        sharding.mode === 'assisted' &&
        !isSelfPoolHelper &&
        sharding.primaryHelper &&
        sharding.primaryHelper !== entry.peer &&
        this.admitted.has(sharding.primaryHelper)
      ) {
        helper = sharding.primaryHelper
      } else if (
        this.listenEnabled &&
        !suppressed &&
        sharding.mode === 'mesh' &&
        !degradedZeroHelpers &&
        !entry.heardDirect &&
        fallback &&
        fallback !== entry.peer
      ) {
        helper = fallback
      }

      if (helper) {
        let list = byHelper.get(helper)
        if (!list) {
          list = []
          byHelper.set(helper, list)
        }
        list.push(entry.senderTag)
        const key = `via:${helper}`
        if (force || this.lastDirectSubSent.get(entry.peer) !== key) {
          this.lastDirectSubSent.set(entry.peer, key)
          this.sendControl(entry.peer, { type: CTRL_SUB, wantAudio: false })
        }
      } else {
        const want =
          this.listenEnabled &&
          !suppressed &&
          (!degradedZeroHelpers || allowedDegradedDirect.has(entry.peer))
        const key = want ? 'direct:1' : 'direct:0'
        if (force || this.lastDirectSubSent.get(entry.peer) !== key) {
          this.lastDirectSubSent.set(entry.peer, key)
          this.sendControl(entry.peer, { type: CTRL_SUB, wantAudio: want })
        }
      }
    }

    const allHelpers = new Set<string>([...this.lastFwdSubSent.keys(), ...byHelper.keys()])
    for (const helper of allHelpers) {
      if (!this.admitted.has(helper)) {
        this.lastFwdSubSent.delete(helper)
        this.lastFwdSubTags.delete(helper)
        continue
      }
      const tags = (byHelper.get(helper) ?? []).sort((a, b) => a - b)
      const key = tags.join(',')
      if (!force && this.lastFwdSubSent.get(helper) === key) continue
      if (tags.length > 0) {
        this.lastFwdSubSent.set(helper, key)
        this.lastFwdSubTags.set(helper, new Set(tags))
      } else {
        this.lastFwdSubSent.delete(helper)
        this.lastFwdSubTags.delete(helper)
      }
      this.sendControl(helper, { type: CTRL_FWD_SUB, senderTags: tags })
    }
  }

  /** Lightweight O(helpers) refresh (1 helper packet for a leaf in assisted mode!). */
  private refreshActiveSubscriptions() {
    if (this.closed || !this.listenEnabled) return
    for (const [helper, tagSet] of this.lastFwdSubTags) {
      if (tagSet.size > 0 && this.admitted.has(helper)) {
        this.sendControl(helper, { type: CTRL_FWD_SUB, senderTags: [...tagSet] })
      }
    }
    for (const [peer, sent] of this.lastDirectSubSent) {
      if (sent === 'direct:1' && this.admitted.has(peer)) {
        this.sendControl(peer, { type: CTRL_SUB, wantAudio: true })
      }
    }
  }

  private dialPreferredDirect(now: number) {
    if (this.closed || !this.tryDirect || this.admitted.size === 0) return
    const sharding = this.computeSharding(now)
    const directSet = this.getDirectPeers?.()

    if (sharding.mode === 'mesh' && this.admitted.size <= 3) {
      for (const entry of this.admitted.values()) {
        if (directSet?.has(entry.peer)) continue
        if (this.localPeer < entry.peer || now - entry.joinedAt >= 2000) {
          this.tryDirect(entry.peer)
        }
      }
      return
    }

    // Assisted mode: a leaf dials its primary + disjoint commit helper (and full pool only when speaking).
    const targets = new Set<string>()
    if (sharding.primaryHelper) targets.add(sharding.primaryHelper)
    if (sharding.commitHelper) targets.add(sharding.commitHelper)
    if (this.hasSpoken || sharding.pool.includes(this.localPeer)) {
      for (const h of sharding.pool) {
        if (h !== this.localPeer) targets.add(h)
      }
    }
    const isSelfHelper = sharding.pool.includes(this.localPeer)
    for (const helper of targets) {
      const entry = this.admitted.get(helper)
      if (!entry || directSet?.has(helper)) continue
      if (!entry.directDialedAt) entry.directDialedAt = now
      if (!isSelfHelper || this.localPeer < helper) {
        this.tryDirect(helper)
      }
    }
  }

  private helperAllowSpeaker(senderTag: number, now: number): boolean {
    if (this.helperActiveSpeakers.has(senderTag)) {
      this.helperActiveSpeakers.set(senderTag, now)
      return true
    }
    for (const [tag, seenAt] of this.helperActiveSpeakers) {
      if (now - seenAt > HELPER_SPEAKER_TTL_MS) this.helperActiveSpeakers.delete(tag)
    }
    if (this.helperActiveSpeakers.size >= this.maxHelperSpeakers()) return false
    this.helperActiveSpeakers.set(senderTag, now)
    return true
  }

  private onDatagram(fromPeer: string, payload: Uint8Array, now = performance.now()) {
    if (!this.isActive) return
    const admitted = this.admitted.get(fromPeer)
    if (!admitted) return
    admitted.lastHeardAt = now
    admitted.helperPingPendingSince = 0
    if (!admitted.heardDirect) {
      admitted.heardDirect = true
      this.syncSubscriptions(false, now)
    }

    if (isVoiceBundlePacket(payload)) {
      const frames = decodeVoiceBundle(payload)
      if (!frames) return
      for (const framePkt of frames) {
        if (isCallV4Packet(framePkt)) this.handleMediaDatagram(fromPeer, framePkt, now)
      }
      return
    }
    if (isCallV4Packet(payload)) {
      this.handleMediaDatagram(fromPeer, payload, now)
      return
    }
    if (!isVoiceControlPacket(payload)) return
    const msg = decodeVoiceControl(payload, this.roomTag)
    if (!msg) return
    this.handleControl(fromPeer, admitted, msg, payload, now)
  }

  private handleMediaDatagram(fromPeer: string, payload: Uint8Array, now = performance.now()) {
    const header = peekCallV4Header(payload)
    if (!header || !roomTagsEqual(header.roomTag, this.roomTag)) return
    if ((header.flags & FLAG_ENCRYPTED) === 0 || header.trackId !== TRACK_AUDIO) return

    const senderTag = header.senderTag >>> 0

    // 1. Blind depth-2 forwarding when this foreground desktop peer acts as an active helper.
    if (
      this.forwarder &&
      !this.background &&
      this.tagToPeer.get(senderTag) === fromPeer &&
      this.forwarder.subscribersFor(senderTag, TRACK_AUDIO).length > 0 &&
      this.fwdLimiter.allow(fromPeer, now) &&
      this.helperAllowSpeaker(senderTag, now)
    ) {
      void this.forwarder.ingestDatagram(fromPeer, payload, now)
    }

    // 2. Local decryption & delivery if listening and sender is an admitted peer via authorized hop.
    if (!this.listenEnabled) return
    const senderPeer = this.tagToPeer.get(senderTag)
    if (!senderPeer) return
    const senderEntry = this.admitted.get(senderPeer)
    if (!senderEntry) return

    if (fromPeer !== senderPeer && !this.isAuthorizedForwarder(fromPeer, senderTag)) {
      return
    }
    if (!this.rxLimiter.allow(senderPeer, now)) return

    const frame = this.receiver.receive(payload, now)
    if (!frame) return

    const mediaKey = this.keyRing.remoteMediaKey(frame.senderTag, frame.keyEpoch, now)
    if (!mediaKey) {
      this.bufferPendingDecrypt(frame, fromPeer, now)
      if (now - senderEntry.lastKeyReqSentAt >= KEY_REQ_COOLDOWN_MS) {
        senderEntry.lastKeyReqSentAt = now
        this.sendControl(senderPeer, { type: CTRL_KEY_REQ, epoch: frame.keyEpoch })
      }
      return
    }
    this.deliverVerifiedFrame(senderEntry, fromPeer, frame, mediaKey)
  }

  private bufferPendingDecrypt(frame: CallV4Frame, fromPeer: string, now: number) {
    const key = `${frame.senderTag >>> 0}:${frame.keyEpoch}`
    let list = this.pendingDecrypt.get(key)
    if (!list) {
      if (this.pendingDecrypt.size >= 32) {
        const oldest = this.pendingDecrypt.keys().next().value
        if (oldest !== undefined) this.pendingDecrypt.delete(oldest)
      }
      list = []
      this.pendingDecrypt.set(key, list)
    }
    list.push({ at: now, fromPeer, frame })
    while (list.length > PENDING_DECRYPT_MAX_PER_SENDER) list.shift()
  }

  private drainPendingDecrypt(senderEntry: AdmittedVoicePeer, epoch: number, now: number) {
    const key = `${senderEntry.senderTag >>> 0}:${epoch}`
    const buffered = this.pendingDecrypt.get(key)
    if (!buffered) return
    this.pendingDecrypt.delete(key)
    const mediaKey = this.keyRing.remoteMediaKey(senderEntry.senderTag, epoch, now)
    if (!mediaKey) return
    for (const item of buffered) {
      if (now - item.at <= PENDING_DECRYPT_TTL_MS) {
        this.deliverVerifiedFrame(senderEntry, item.fromPeer, item.frame, mediaKey)
      }
    }
  }

  private deliverVerifiedFrame(
    senderEntry: AdmittedVoicePeer,
    fromPeer: string,
    frame: CallV4Frame,
    mediaKey: Uint8Array,
  ) {
    const plaintext = openCallV4Frame(mediaKey, frame, frame.payload)
    if (!plaintext || plaintext.byteLength === 0 || plaintext.byteLength > MAX_VOICE_BYTES) return
    if (!this.receiver.acceptVerified(frame)) return

    senderEntry.lastMediaVia = fromPeer
    const now = performance.now()
    senderEntry.lastAudioDecryptedAt = now
    // Local E2EE byte-energy heuristic (never leaves device / zero cleartext VAD on wire).
    senderEntry.localAudioEnergy = senderEntry.localAudioEnergy * 0.7 + plaintext.byteLength * 0.3
    this.originVerifier.observeFrame(frame, frame.payload, fromPeer)
    this.receivedPackets++
    this.onVoice({
      peerId: senderEntry.peerId,
      seq: frame.seq,
      timestampMs: Math.round(frame.timestampUs / 1000) >>> 0,
      bytes: plaintext,
    })
  }

  private isAuthorizedForwarder(fromPeer: string, senderTag: number): boolean {
    const subscribed = this.lastFwdSubTags.get(fromPeer)
    if (subscribed?.has(senderTag)) return true
    const sharding = this.computeSharding()
    return fromPeer === sharding.primaryHelper || sharding.pool.includes(fromPeer)
  }

  private handleControl(
    fromPeer: string,
    entry: AdmittedVoicePeer,
    msg: VoiceControlMessage,
    rawPayload: Uint8Array,
    now = performance.now(),
  ) {
    switch (msg.type) {
      case CTRL_CAP: {
        const wasFirstCap = !entry.capReceived
        entry.capReceived = true
        if (msg.peerId > 0 && entry.peerId >= 0x8000) {
          entry.peerId = msg.peerId
        }
        const directSet = this.getDirectPeers?.()
        entry.advertisedDirect = msg.direct
        if (directSet?.has(fromPeer)) {
          entry.everDirect = true
          entry.directDialedAt = 0
        }
        const directDropped = Boolean(directSet && entry.everDirect && !directSet.has(fromPeer))
        entry.remoteCap = {
          // Accept advertised direct capability so peers can be elected and dialed as helpers,
          // while immediately disqualifying peers whose observed local WebRTC link dropped.
          direct: msg.direct && !directDropped,
          mobile: msg.mobile,
          background: msg.background,
          bundle: Boolean(msg.bundle),
          uplinkKbps: quantizeHelperUplinkKbps(msg.uplinkKbps, msg.mobile, msg.peerId === 0),
          maxFanout: Math.min(MAX_VOICE_MESH_PEERS, msg.maxFanout),
          rttMs: 20,
        }
        if (!msg.listen) entry.wantAudio = false
        this.topology.updateCapability({ peer: fromPeer, ...entry.remoteCap })
        const prevFanout = this.lastAdvertisedFanout
        const localCap = this.localCapability()
        this.topology.updateCapability(localCap)
        this.invalidateRoutingCache()
        if (this.isGameHost && localCap.maxFanout !== prevFanout) {
          this.broadcastCapability()
        } else if (wasFirstCap && !msg.reply) {
          this.sendControl(fromPeer, this.capMessage(true))
        }
        this.syncSubscriptions(false, now)
        this.dialPreferredDirect(now)
        break
      }
      case CTRL_SENDER_KEY: {
        const secret = unwrapSenderKey(
          this.identity.secretKey,
          fromPeer,
          this.roomTag,
          msg.epoch,
          bytesToHex(msg.wrapped),
        )
        if (!secret) return
        this.keyRing.installRemoteKey(entry.senderTag, msg.epoch, secret, now)
        this.sendControl(fromPeer, { type: CTRL_KEY_ACK, epoch: msg.epoch })
        this.drainPendingDecrypt(entry, msg.epoch, now)
        break
      }
      case CTRL_KEY_ACK: {
        if (msg.epoch === this.keyRing.currentEpoch) {
          entry.ackedKeyEpoch = msg.epoch
        }
        break
      }
      case CTRL_KEY_REQ: {
        if (now - entry.lastKeyReqServedAt < KEY_REQ_COOLDOWN_MS) return
        entry.lastKeyReqServedAt = now
        if (this.hasSpoken) {
          if (this.epochDirty) this.rotateAndDistributeKey(now)
          else this.sendSenderKeyTo(fromPeer)
        }
        break
      }
      case CTRL_SUB: {
        if (entry.wantAudio !== msg.wantAudio) {
          entry.wantAudio = msg.wantAudio
          this.cachedUploadTargets = null
        }
        break
      }
      case CTRL_FWD_SUB: {
        if (!this.forwarder || this.background || this.mobile) return
        const entries: ForwarderSubscriptionEntry[] = []
        for (const rawTag of msg.senderTags) {
          const tag = rawTag >>> 0
          if (!this.tagToPeer.has(tag)) continue
          entries.push({ senderTag: tag, tracks: [TRACK_AUDIO] })
        }
        this.forwarder.setSubscriptions(fromPeer, entries)
        break
      }
      case CTRL_FWD_DEMAND: {
        if ((msg.senderTag >>> 0) !== this.localTag) return
        if (msg.wantAudio) this.forwarderDemand.set(fromPeer, true)
        else this.forwarderDemand.delete(fromPeer)
        this.cachedUploadTargets = null
        break
      }
      case CTRL_ORIGIN_COMMIT: {
        const senderTag = msg.commit.senderTag >>> 0
        const senderPeer = this.tagToPeer.get(senderTag)
        if (!senderPeer) return
        const senderEntry = this.admitted.get(senderPeer)
        if (!senderEntry) return

        if (now - senderEntry.commitWindowStart >= 1000) {
          senderEntry.commitWindowStart = now
          senderEntry.commitWindowCount = 0
        }
        if (++senderEntry.commitWindowCount > COMMIT_MAX_PER_SEC) return

        const verdict = this.originVerifier.verifyCommit(msg.commit)
        if (verdict.invalidSignature) return

        this.originVerified += verdict.verified
        if (verdict.forged > 0) {
          this.originForged += verdict.forged
          const blamed = (verdict.forgedPeers ?? []).filter((p) => p !== senderPeer)
          const badHelper = blamed[0] ?? (senderEntry.lastMediaVia !== senderPeer ? senderEntry.lastMediaVia : undefined)
          if (badHelper) {
            this.topology.markHelperUnhealthy(badHelper, now)
            this.invalidateRoutingCache()
            this.syncSubscriptions(true)
          }
          this.onOriginForgery?.(senderPeer, badHelper)
        }

        // If we are helper H_i in the pool receiving directly from senderPeer, relay the verified
        // BIP-340 commit ONLY to Shard((i + 1) % K) — balanced O(N/K) and disjoint from audio helper!
        const sharding = this.computeSharding(now)
        const myIdx = sharding.pool.indexOf(this.localPeer)
        if (fromPeer === senderPeer && sharding.mode === 'assisted' && myIdx >= 0 && !this.background) {
          const targetShard = sharding.pool.length >= 2
            ? sharding.shards[(myIdx + 1) % sharding.pool.length]
            : sharding.shards[0]
          for (const dst of targetShard) {
            if (dst !== senderPeer && this.admitted.has(dst)) {
              void this.sendDatagramFn(dst, rawPayload).catch(() => {})
            }
          }
        }
        break
      }
      case CTRL_LEAVE: {
        this.removePeer(fromPeer)
        break
      }
      case CTRL_HELPER_PING: {
        this.sendControl(fromPeer, { type: CTRL_HELPER_PONG, seq: msg.seq })
        break
      }
      case CTRL_HELPER_PONG: {
        entry.lastHeardAt = now
        entry.helperPingPendingSince = 0
        break
      }
      case CTRL_KEY_RELAY: {
        const otherPeer = canonicalVoicePeer(bytesToHex(msg.peerXOnly))
        const otherEntry = this.admitted.get(otherPeer)
        if (!otherEntry || otherPeer === this.localPeer) return
        const wrappedHex = bytesToHex(msg.wrapped)
        const secret = unwrapSenderKey(
          this.identity.secretKey,
          otherPeer,
          this.roomTag,
          msg.epoch,
          wrappedHex,
        )
        if (secret) {
          this.keyRing.installRemoteKey(otherEntry.senderTag, msg.epoch, secret, now)
          this.drainPendingDecrypt(otherEntry, msg.epoch, now)
          this.sendControl(otherPeer, { type: CTRL_KEY_ACK, epoch: msg.epoch })
          return
        }
        if (this.forwarder && !this.background && !this.mobile && otherPeer !== fromPeer) {
          // Deduplicate and rate-limit relays so a malformed wrap can never ping-pong across 3 peers.
          const relayKey = `${msg.epoch}:${wrappedHex}`
          const prevSeen = this.seenKeyRelays.get(relayKey)
          if (prevSeen !== undefined && now - prevSeen < 10_000) return
          if (now - entry.keyRelayWindowStart >= 10_000) {
            entry.keyRelayWindowStart = now
            entry.keyRelayWindowCount = 0
          }
          if (entry.keyRelayWindowCount >= 16) return
          entry.keyRelayWindowCount++
          if (this.seenKeyRelays.size >= 256) {
            for (const [k, ts] of this.seenKeyRelays) {
              if (now - ts >= 10_000) this.seenKeyRelays.delete(k)
            }
            if (this.seenKeyRelays.size >= 256) {
              const oldest = this.seenKeyRelays.keys().next().value
              if (oldest !== undefined) this.seenKeyRelays.delete(oldest)
            }
          }
          this.seenKeyRelays.set(relayKey, now)
          this.sendControl(otherPeer, {
            type: CTRL_KEY_RELAY,
            peerXOnly: fromHex(fromPeer.slice(2)),
            epoch: msg.epoch,
            wrapped: msg.wrapped,
          })
        }
        break
      }
    }
  }

  /**
   * Probes active helpers (primary audio helper + disjoint standby/commit helper) every 1.5s.
   * Any silent helper that fails to answer within 3.5s (or loses local direct WebRTC) is marked
   * unhealthy immediately for fast ~3.5s failover (covering both 1-helper and multi-helper drops).
   */
  private probeHelperLiveness(now: number): boolean {
    const sharding = this.computeSharding(now)
    if (sharding.mode !== 'assisted' || sharding.pool.length === 0) return false
    const directSet = this.getDirectPeers?.()
    const watched = new Set<string>()
    if (sharding.primaryHelper) watched.add(sharding.primaryHelper)
    if (sharding.commitHelper) watched.add(sharding.commitHelper)
    // Active speakers also watch the helper pool they upload to!
    if (this.hasSpoken && now - this.lastSpokeAt <= ACTIVE_SPEAK_WINDOW_MS) {
      for (const h of sharding.pool) {
        if (h !== this.localPeer) watched.add(h)
      }
    }

    let failedOver = false
    for (const helper of watched) {
      const entry = this.admitted.get(helper)
      if (!entry) continue
      // 1. Immediate failover on observed local WebRTC disconnect (or after a 5s dial grace window).
      if (directSet) {
        if (directSet.has(helper)) {
          entry.everDirect = true
          entry.directDialedAt = 0
        } else if (entry.everDirect || (entry.directDialedAt > 0 && now - entry.directDialedAt >= 5000)) {
          entry.remoteCap.direct = false
          this.topology.updateCapability({ peer: helper, ...entry.remoteCap })
          this.topology.markHelperUnhealthy(helper, now)
          this.forwarderDemand.delete(helper)
          this.helperFailovers++
          failedOver = true
          continue
        } else {
          if (!entry.directDialedAt) entry.directDialedAt = now
          this.tryDirect?.(helper)
        }
      }
      // 2. Fast ~3.5s silent-helper timeout (e.g. frozen tab / blackholed NAT / crashed peer).
      if (
        entry.helperPingPendingSince > 0 &&
        now - entry.helperPingPendingSince >= HELPER_LIVENESS_TIMEOUT_MS
      ) {
        entry.helperPingPendingSince = 0
        this.topology.markHelperUnhealthy(helper, now)
        this.forwarderDemand.delete(helper)
        this.helperFailovers++
        failedOver = true
        continue
      }
      // 3. Send compact 17-byte liveness ping if helper has been quiet >= 1.5s.
      if (
        now - entry.lastHeardAt >= HELPER_PING_INTERVAL_MS &&
        now - entry.lastHelperPingAt >= HELPER_PING_INTERVAL_MS
      ) {
        entry.lastHelperPingAt = now
        if (entry.helperPingPendingSince === 0) entry.helperPingPendingSince = now
        this.sendControl(helper, { type: CTRL_HELPER_PING, seq: ++this.helperPingSeq >>> 0 })
      }
    }
    if (failedOver) {
      this.invalidateRoutingCache()
      this.syncSubscriptions(true, now)
      this.dialPreferredDirect(now)
    }
    return failedOver
  }

  /** Periodic self-heal + helper liveness tick (runs every 1.5s; callable directly in deterministic tests). */
  tick(now = performance.now()) {
    if (this.closed || !this.isActive || this.admitted.size === 0) return
    this.tickCount++

    // 1. Fast silent-helper failover (~3.5s) on active primary & standby/commit helpers.
    this.probeHelperLiveness(now)

    // 2. Receiver-driven top-4 speaker overload reconciliation (zero cleartext VAD on wire).
    const nextSuppressed = this.computeSuppressedLoudSpeakers(now)
    let suppressedChanged = nextSuppressed.size !== this.receiverSuppressedTags.size
    if (!suppressedChanged) {
      for (const t of nextSuppressed) {
        if (!this.receiverSuppressedTags.has(t)) { suppressedChanged = true; break }
      }
    }
    if (suppressedChanged) {
      this.syncSubscriptions(false, now)
    }

    if (this.originSigner.pendingCount > 0 && now - this.lastCommitFlushAt >= COMMIT_FLUSH_MS) {
      this.flushOriginCommit(now)
    }

    for (const [key, list] of this.pendingDecrypt) {
      while (list.length && now - list[0].at > PENDING_DECRYPT_TTL_MS) list.shift()
      if (list.length === 0) this.pendingDecrypt.delete(key)
    }

    // Refresh active helper subscription (1 packet per leaf in assisted mode!) every ~4.5s,
    // and send capability keepalive every ~12s.
    if (this.tickCount % 3 === 0) {
      this.topology.updateCapability(this.localCapability())
      this.invalidateRoutingCache()
      if (this.tickCount % 8 === 0) {
        this.broadcastCapability()
      }
      this.refreshActiveSubscriptions()
      if (this.forwarder && !this.background) {
        for (const [tag, senderPeer] of this.tagToPeer) {
          if (!this.admitted.has(senderPeer)) continue
          const wantAudio = this.forwarder.upstreamTracks(tag).includes(TRACK_AUDIO)
          if (wantAudio) {
            this.sendControl(senderPeer, { type: CTRL_FWD_DEMAND, senderTag: tag, wantAudio: true })
          }
        }
      }
      if (this.hasSpoken && !this.epochDirty) {
        const epoch = this.keyRing.currentEpoch
        for (const entry of this.admitted.values()) {
          if (entry.ackedKeyEpoch !== epoch) this.sendSenderKeyTo(entry.peer)
        }
      }
    }
    this.dialPreferredDirect(now)
  }

  close() {
    if (this.closed) return
    if (this.isActive) {
      this.flushHelperBundles()
      this.flushOriginCommit()
      const leaveWire = encodeVoiceControl(this.roomTag, { type: CTRL_LEAVE })
      if (leaveWire) {
        for (const peer of this.admitted.keys()) {
          void this.sendDatagramFn(peer, leaveWire).catch(() => {})
        }
      }
    }
    this.closed = true
    clearInterval(this.timer)
    this.timer = undefined
    this.unregister()
    this.admitted.clear()
    this.tagToPeer.clear()
    this.forwarderDemand.clear()
    this.lastDirectSubSent.clear()
    this.lastFwdSubSent.clear()
    this.lastFwdSubTags.clear()
    this.pendingDecrypt.clear()
    this.pendingBundles.clear()
    this.helperActiveSpeakers.clear()
    this.fwdLimiter.clear()
    this.rxLimiter.clear()
    this.forwarder?.clear()
    this.keyRing.clear()
    this.invalidateRoutingCache()
  }
}
