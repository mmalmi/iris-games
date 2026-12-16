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
  CTRL_KEY_ACK,
  CTRL_KEY_RELAY,
  CTRL_KEY_REQ,
  CTRL_LEAVE,
  CTRL_ORIGIN_COMMIT,
  CTRL_SENDER_KEY,
  CTRL_SUB,
  MAX_VOICE_BYTES,
  VoiceRateLimiter,
  decodeVoiceControl,
  encodeVoiceControl,
  isVoiceControlPacket,
  type SessionVoicePacket,
  type VoiceControlMessage,
} from './session-voice.ts'

export const MAX_VOICE_MESH_PEERS = 63
const MAX_HELPER_CONCURRENT_SPEAKERS = 8
const HELPER_SPEAKER_TTL_MS = 450
const KEY_REQ_COOLDOWN_MS = 500
const COMMIT_FLUSH_MS = 450
const COMMIT_FLUSH_BATCH = 24
const COMMIT_MAX_PER_SEC = 8
const PENDING_DECRYPT_TTL_MS = 500
const PENDING_DECRYPT_MAX_PER_SENDER = 4
const ACTIVE_SPEAK_WINDOW_MS = 5000
const TICK_INTERVAL_MS = 2000

export function canonicalVoicePeer(addr: string): string {
  const clean = addr.trim().toLowerCase()
  if (/^(02|03)[0-9a-f]{64}$/.test(clean)) return `02${clean.slice(2)}`
  if (/^[0-9a-f]{64}$/.test(clean)) return `02${clean}`
  return ''
}

export interface SessionVoiceMeshMetrics {
  mode: CallTopologyMode
  peerCount: number
  epoch: number
  eligibleHelpers: string[]
  primaryHelper?: string
  standbyHelper?: string
  uploadedPackets: number
  uploadedBytes: number
  receivedPackets: number
  originVerified: number
  originForged: number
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
  /** Game hosts advertise lower helper priority so non-host foreground desktop peers absorb fan-out first. */
  isGameHost?: boolean
  mobile?: boolean
  background?: boolean
  listenEnabled?: boolean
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
  wantAudio: boolean
  ackedKeyEpoch: number
  cachedWrapEpoch: number
  cachedWrapBytes?: Uint8Array
  lastKeyReqSentAt: number
  lastKeyReqServedAt: number
  commitWindowStart: number
  commitWindowCount: number
  lastMediaVia?: string
  remoteCap: {
    direct: boolean
    mobile: boolean
    background: boolean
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

/**
 * Pure-P2P scalable IC04 voice mesh + depth-2 sharded participant forwarding for Iris Games.
 *
 * - <= 4 players: 1-hop direct P2P WebRTC/FIPS mesh.
 * - 5..64 players: deterministic Rendezvous (HRW) sharding across up to 4 foreground desktop helpers.
 * - Per-epoch ChaCha20-Poly1305 SFrame E2EE with lazy key distribution and coalesced revocation.
 * - Standby-relayed compact binary BIP-340 Schnorr origin commits keep speaker upload O(1) (~44 kbps).
 * - Receiver-driven audio subscriptions: deafened clients receive zero voice packets.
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
  private cachedUploadTargets: string[] | null = null
  private cachedRoutes = new Map<string, { mode: CallTopologyMode; primary?: string; standby?: string }>()

  private isGameHost: boolean
  private mobile: boolean
  private background: boolean
  private listenEnabled: boolean
  private localPeerId: number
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
  private receivedPackets = 0
  private originVerified = 0
  private originForged = 0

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
    this.localPeerId = options.localPeerId ?? 0
    this.uplinkKbps =
      options.uplinkKbps ?? (this.mobile ? 4_000 : this.isGameHost ? 15_000 : 30_000)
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
        sendDatagram: (dst, payload) => this.sendDatagramFn(dst, payload),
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
    this.cachedRoutes.clear()
  }

  private routeForSenderCached(peer: string, senderTag: number, now?: number) {
    if (now === undefined) {
      const hit = this.cachedRoutes.get(peer)
      if (hit) return hit
      const route = this.topology.routeForSender(peer, senderTag)
      this.cachedRoutes.set(peer, route)
      return route
    }
    const route = this.topology.routeForSender(peer, senderTag, now)
    this.cachedRoutes.set(peer, route)
    return route
  }

  private localCapability(): PeerCapability {
    const directCount = this.getDirectPeers ? this.getDirectPeers().size : this.admitted.size
    const canForward = !this.mobile && !this.background && this.maxFanout >= 2
    return {
      peer: this.localPeer,
      direct: this.getDirectPeers ? directCount > 0 || this.admitted.size === 0 : true,
      rttMs: 20,
      uplinkKbps: this.mobile ? 4_000 : this.isGameHost ? Math.min(this.uplinkKbps, 15_000) : this.uplinkKbps,
      mobile: this.mobile,
      background: this.background,
      maxFanout: canForward ? this.maxFanout : 0,
    }
  }

  private ensureTimer() {
    if (this.timer || this.closed || this.admitted.size === 0) return
    this.timer = setInterval(() => this.tick(), TICK_INTERVAL_MS)
  }

  private stopTimerIfIdle() {
    if (this.timer && (this.closed || this.admitted.size === 0)) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  metrics(): SessionVoiceMeshMetrics {
    const route = this.topology.routeForSender(this.localPeer, this.localTag)
    return {
      mode: this.topology.mode(),
      peerCount: this.admitted.size,
      epoch: this.keyRing.currentEpoch,
      eligibleHelpers: this.topology.eligibleHelpers(),
      primaryHelper: route.primary,
      standbyHelper: route.standby,
      uploadedPackets: this.uploadedPackets,
      uploadedBytes: this.uploadedBytes,
      receivedPackets: this.receivedPackets,
      originVerified: this.originVerified,
      originForged: this.originForged,
      forwarderStats: this.forwarder?.stats() ?? null,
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
    this.listenEnabled = enabled
    this.broadcastCapability()
    this.syncSubscriptions(true)
  }

  setSpeakArmed(armed: boolean) {
    if (this.closed || !armed) return
    this.ensureSenderKeyReady(performance.now())
  }

  setBackground(background: boolean) {
    if (this.closed || this.background === background) return
    this.background = background
    if (background) {
      this.forwarder?.clear()
      this.helperActiveSpeakers.clear()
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
      wantAudio: true,
      ackedKeyEpoch: 0,
      cachedWrapEpoch: 0,
      lastKeyReqSentAt: -Infinity,
      lastKeyReqServedAt: -Infinity,
      commitWindowStart: 0,
      commitWindowCount: 0,
      remoteCap: {
        direct: !this.getDirectPeers || this.getDirectPeers().has(peer),
        mobile: false,
        background: false,
        uplinkKbps: 15_000,
        maxFanout: MAX_VOICE_MESH_PEERS,
        rttMs: 20,
      },
    }
    this.admitted.set(peer, entry)
    this.tagToPeer.set(tag, peer)
    this.originVerifier.registerSender(tag, xOnly)
    this.topology.updateCapability(this.localCapability())
    this.topology.updateCapability({
      peer,
      ...entry.remoteCap,
    })
    this.invalidateRoutingCache()

    this.ensureTimer()
    this.sendControl(peer, this.capMessage())
    if (this.hasSpoken && !this.epochDirty) {
      this.sendSenderKeyTo(peer)
    }
    this.syncSubscriptions()
    this.dialPreferredDirect(now)
    return true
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
      if (this.admitted.size > 0 && now - this.lastSpokeAt <= ACTIVE_SPEAK_WINDOW_MS) {
        this.rotateAndDistributeKey(now)
      } else {
        this.epochDirty = true
      }
    }

    if (this.admitted.size > 0) {
      this.topology.updateCapability(this.localCapability())
      this.syncSubscriptions(true)
      this.dialPreferredDirect(performance.now())
    } else {
      this.stopTimerIfIdle()
    }
  }

  refreshTopology() {
    if (this.closed) return
    const directSet = this.getDirectPeers?.()
    this.topology.updateCapability(this.localCapability())
    for (const entry of this.admitted.values()) {
      const isDirect = directSet ? directSet.has(entry.peer) || entry.remoteCap.direct : entry.remoteCap.direct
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
    this.invalidateRoutingCache()
    this.broadcastCapability()
    this.syncSubscriptions()
    this.dialPreferredDirect(performance.now())
  }

  /**
   * Encrypt one Opus frame with current SFrame epoch key and upload in O(1) via assigned
   * helper (assisted mode, >= 5 peers) or directly to listening peers (1-hop mesh, <= 4 peers).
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

    const route = this.topology.routeForSender(this.localPeer, this.localTag, now)
    if (route.mode === 'assisted' && route.standby && this.admitted.has(route.standby)) {
      // Send BIP-340 Schnorr-signed commit to standby helper (guaranteed !== primary)
      // so speaker upload stays O(1) even in a 64-player room while catching primary forgery.
      void this.sendDatagramFn(route.standby, wire).catch(() => {})
      return
    }
    for (const peer of this.admitted.keys()) {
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
    // Flush any pending commit from the previous epoch so commit batches stay single-epoch.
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
    const targets = new Set<string>()
    const route = this.routeForSenderCached(this.localPeer, this.localTag)

    // Any helper actively demanding our audio track (receiver-driven).
    for (const [helper, want] of this.forwarderDemand) {
      if (want && this.admitted.has(helper)) targets.add(helper)
    }
    // Any peer directly subscribed to us (1-hop mesh or brief transition before assisted switch).
    for (const entry of this.admitted.values()) {
      if (entry.wantAudio) targets.add(entry.peer)
    }

    let result: string[]
    // In assisted mode, once our primary helper is actively demanding audio, upload ONLY to
    // demanded helpers + peers not routed via primary (strictly O(1) in steady state!).
    if (route.mode === 'assisted' && route.primary && this.forwarderDemand.get(route.primary)) {
      const out: string[] = []
      for (const [helper, want] of this.forwarderDemand) {
        if (want && this.admitted.has(helper)) out.push(helper)
      }
      // Keep direct delivery to any peer still subscribed directly (e.g. primary itself or peer mid-transition).
      for (const entry of this.admitted.values()) {
        if (entry.wantAudio && !out.includes(entry.peer)) out.push(entry.peer)
      }
      result = out
    } else {
      result = [...targets]
    }
    this.cachedUploadTargets = result
    return result
  }

  private capMessage(): VoiceControlMessage {
    const cap = this.localCapability()
    return {
      type: CTRL_CAP,
      direct: cap.direct,
      mobile: cap.mobile,
      background: cap.background,
      listen: this.listenEnabled,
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
      if (entry.peerId === 0 && entry.heardDirect && entry.remoteCap.maxFanout >= 2) {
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

  private syncSubscriptions(force = false) {
    if (this.closed) return
    const byHelper = new Map<string, number[]>()

    const fallback = this.fallbackHelperPeer()
    for (const entry of this.admitted.values()) {
      const route = this.topology.routeForSender(entry.peer, entry.senderTag)
      let helper: string | undefined
      if (
        this.listenEnabled &&
        route.mode === 'assisted' &&
        route.primary &&
        route.primary !== this.localPeer &&
        route.primary !== entry.peer &&
        this.admitted.has(route.primary)
      ) {
        helper = route.primary
      } else if (
        this.listenEnabled &&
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
        const want = this.listenEnabled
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

  /** Lightweight O(helpers) periodic refresh (<=4 packets in assisted mode) instead of O(N) blasts. */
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
    const mode = this.topology.mode(now)
    const directSet = this.getDirectPeers?.()

    if (mode === 'mesh' && this.admitted.size <= 3) {
      // <= 4 total players: full 1-hop direct P2P WebRTC mesh.
      for (const entry of this.admitted.values()) {
        if (directSet?.has(entry.peer)) continue
        if (this.localPeer < entry.peer || now - entry.joinedAt >= 2000) {
          this.tryDirect(entry.peer)
        }
      }
      return
    }

    // >= 5 players: dial ONLY top-5 helpers (top-4 + 5th fallback when a top-4 helper speaks), never all 63 peers.
    const helpers = this.topology.eligibleHelpers(now).filter((p) => p !== this.localPeer).slice(0, 5)
    if (helpers.length > 0) {
      for (const helper of helpers) {
        if (directSet?.has(helper) || !this.admitted.has(helper)) continue
        const isSelfHelper = this.topology.eligibleHelpers(now).slice(0, 5).includes(this.localPeer)
        if (!isSelfHelper || this.localPeer < helper) {
          this.tryDirect(helper)
        }
      }
      return
    }

    // NAT bootstrap fallback: 0 direct helpers yet in a >= 5 player room — probe only the 4 lowest peers.
    const bootstrap = [...this.admitted.keys()].sort().slice(0, 4)
    for (const peer of bootstrap) {
      if (!directSet?.has(peer) && this.localPeer < peer) {
        this.tryDirect(peer)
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
    if (this.helperActiveSpeakers.size >= MAX_HELPER_CONCURRENT_SPEAKERS) return false
    this.helperActiveSpeakers.set(senderTag, now)
    return true
  }

  private onDatagram(fromPeer: string, payload: Uint8Array) {
    const admitted = this.admitted.get(fromPeer)
    if (!admitted) return
    if (!admitted.heardDirect) {
      admitted.heardDirect = true
      this.syncSubscriptions()
    }

    if (isCallV4Packet(payload)) {
      this.handleMediaDatagram(fromPeer, payload)
      return
    }
    if (!isVoiceControlPacket(payload)) return
    const msg = decodeVoiceControl(payload, this.roomTag)
    if (!msg) return
    this.handleControl(fromPeer, admitted, msg, payload)
  }

  private handleMediaDatagram(fromPeer: string, payload: Uint8Array) {
    const header = peekCallV4Header(payload)
    if (!header || !roomTagsEqual(header.roomTag, this.roomTag)) return
    if ((header.flags & FLAG_ENCRYPTED) === 0 || header.trackId !== TRACK_AUDIO) return

    const now = performance.now()
    const senderTag = header.senderTag >>> 0

    // 1. Blind depth-2 forwarding when this desktop peer acts as an active helper.
    // Only check forwarder rate/speaker limits when this packet is actually a direct ingress
    // from the sender with active downstream subscribers on our forwarder.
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

    if (fromPeer !== senderPeer && !this.isAuthorizedForwarder(fromPeer, senderTag, senderPeer)) {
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
    this.originVerifier.observeFrame(frame, frame.payload, fromPeer)
    this.receivedPackets++
    this.onVoice({
      peerId: senderEntry.peerId,
      seq: frame.seq,
      timestampMs: Math.round(frame.timestampUs / 1000) >>> 0,
      bytes: plaintext,
    })
  }

  private isAuthorizedForwarder(fromPeer: string, senderTag: number, senderPeer: string): boolean {
    const subscribed = this.lastFwdSubTags.get(fromPeer)
    if (subscribed?.has(senderTag)) return true
    const route = this.routeForSenderCached(senderPeer, senderTag)
    return route.primary === fromPeer || route.standby === fromPeer
  }

  private handleControl(
    fromPeer: string,
    entry: AdmittedVoicePeer,
    msg: VoiceControlMessage,
    rawPayload: Uint8Array,
  ) {
    const now = performance.now()
    switch (msg.type) {
      case CTRL_CAP: {
        const directSet = this.getDirectPeers?.()
        entry.remoteCap = {
          direct: msg.direct || (directSet ? directSet.has(fromPeer) : false),
          mobile: msg.mobile,
          background: msg.background,
          uplinkKbps: Math.min(100_000, msg.uplinkKbps),
          maxFanout: Math.min(MAX_VOICE_MESH_PEERS, msg.maxFanout),
          rttMs: Math.max(1, Math.min(2000, msg.rttMs)),
        }
        if (!msg.listen) entry.wantAudio = false
        this.topology.updateCapability({ peer: fromPeer, ...entry.remoteCap })
        this.invalidateRoutingCache()
        this.syncSubscriptions()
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

        // If we are the standby helper receiving directly from the sender, verify Schnorr signature
        // before relaying the signed commit to all other admitted peers.
        const route = this.topology.routeForSender(senderPeer, senderTag, now)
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

        if (fromPeer === senderPeer && route.mode === 'assisted' && route.standby === this.localPeer && !this.background) {
          for (const dst of this.admitted.keys()) {
            if (dst !== senderPeer) {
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
      case CTRL_KEY_RELAY: {
        const otherPeer = canonicalVoicePeer(bytesToHex(msg.peerXOnly))
        const otherEntry = this.admitted.get(otherPeer)
        if (!otherEntry || otherPeer === this.localPeer) return
        // Try unwrapping first (we are the recipient receiving a relayed key from sender=otherPeer).
        const secret = unwrapSenderKey(
          this.identity.secretKey,
          otherPeer,
          this.roomTag,
          msg.epoch,
          bytesToHex(msg.wrapped),
        )
        if (secret) {
          this.keyRing.installRemoteKey(otherEntry.senderTag, msg.epoch, secret, now)
          this.drainPendingDecrypt(otherEntry, msg.epoch, now)
          return
        }
        // Otherwise we are the blind helper relaying sender=fromPeer's encrypted key to target=otherPeer.
        if (this.forwarder && !this.background && !this.mobile && otherPeer !== fromPeer) {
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

  private tick() {
    if (this.closed || this.admitted.size === 0) return
    this.tickCount++
    const now = performance.now()

    // Flush any remaining pending origin commitments after speaker goes silent.
    if (this.originSigner.pendingCount > 0 && now - this.lastCommitFlushAt >= COMMIT_FLUSH_MS) {
      this.flushOriginCommit(now)
    }

    // Expire stale buffered decrypt frames.
    for (const [key, list] of this.pendingDecrypt) {
      while (list.length && now - list[0].at > PENDING_DECRYPT_TTL_MS) list.shift()
      if (list.length === 0) this.pendingDecrypt.delete(key)
    }

    // Refresh active helper subscriptions (<=4 packets in assisted mode) and upstream demand every 4s,
    // and send a lightweight capability keepalive every 12s (~16x lower idle control chatter at 64 players).
    if (this.tickCount % 2 === 0) {
      this.topology.updateCapability(this.localCapability())
      this.invalidateRoutingCache()
      if (this.tickCount % 6 === 0) {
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
    this.flushOriginCommit()
    const leaveWire = encodeVoiceControl(this.roomTag, { type: CTRL_LEAVE })
    if (leaveWire) {
      for (const peer of this.admitted.keys()) {
        void this.sendDatagramFn(peer, leaveWire).catch(() => {})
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
    this.helperActiveSpeakers.clear()
    this.fwdLimiter.clear()
    this.rxLimiter.clear()
    this.forwarder?.clear()
    this.keyRing.clear()
  }
}
