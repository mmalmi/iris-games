import { get, writable } from 'svelte/store'
import {
  CallMediaReceiver,
  encodeCallControl,
  encodeCallMedia,
  parseCallControl,
  type CallControl,
  type MediaFrame,
} from '@iris/calls/protocolV3'
import { getFriendCallBridge, setFriendCallHooks } from './friend-chat.ts'
import { gamePersonal } from './game-linear-store.ts'
import { mediaIndicator } from './media-devices.ts'
import { isAppInForeground, notifyBackgroundMessage } from './notifications.ts'
import type { FriendCallMedia } from './friend-call-media.ts'

export type FriendCallPhase = 'idle' | 'outgoing' | 'incoming' | 'active'

export interface FriendCallState {
  phase: FriendCallPhase
  callId: string | null
  peerPubkey: string | null
  peerFips: string | null
  localVideo: boolean
  remoteVideo: boolean
  remoteVideoReady: boolean
  localMuted: boolean
  remoteMuted: boolean
  speakerMuted: boolean
  startedAt: number | null
  error: string
  notice: string
  minimized: boolean
}

export function emptyCallState(notice = '', error = ''): FriendCallState {
  return {
    phase: 'idle',
    callId: null,
    peerPubkey: null,
    peerFips: null,
    localVideo: false,
    remoteVideo: false,
    remoteVideoReady: false,
    localMuted: false,
    remoteMuted: false,
    speakerMuted: false,
    startedAt: null,
    error,
    notice,
    minimized: false,
  }
}

export interface FriendCallEngineOptions {
  sendDatagram: (dstPeerFull: string, payload: Uint8Array) => Promise<void> | void
  dialDirect?: (dstPeerFull: string) => void
  sendHelloTo?: (dstPeerFull: string) => void
  resolveFriend: (fromPeerId: string) => { pubkey: string; peerFull: string } | null
  nowMs?: () => number
  onStateChange?: (state: FriendCallState) => void
  onMediaFrame?: (frame: MediaFrame) => void
  onKeyframeRequest?: () => void
  onCallActive?: (state: FriendCallState) => void
  onCallEnded?: (reason: string) => void
  onIncomingOffer?: (state: FriendCallState) => void
}

const OFFER_RETRY_MS = 1200
const RING_TIMEOUT_MS = 30_000
const PING_INTERVAL_MS = 2400
const PEER_TIMEOUT_MS = 16_000

function randomCallId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Pure, transport-agnostic 1-on-1 FIPS call signaling & framing state machine
 * using @iris/calls/protocolV3. Only accepts authenticated friends.
 */
export class FriendCallEngine {
  private readonly opts: FriendCallEngineOptions
  private readonly nowMs: () => number
  private readonly receiver = new CallMediaReceiver()
  private state: FriendCallState = emptyCallState()
  private timer: ReturnType<typeof setInterval> | undefined
  private ringStartedAt = 0
  private lastOfferSentAt = 0
  private lastPingAt = 0
  private lastPeerSeenAt = 0
  private pendingPackets = 0

  constructor(options: FriendCallEngineOptions) {
    this.opts = options
    this.nowMs = options.nowMs ?? (() => Date.now())
  }

  getState(): FriendCallState {
    return { ...this.state }
  }

  private emit() {
    this.opts.onStateChange?.(this.getState())
  }

  private sendControl(dstPeerFull: string, control: CallControl) {
    try {
      const payload = encodeCallControl(control)
      void Promise.resolve(this.opts.sendDatagram(dstPeerFull, payload)).catch(() => {})
    } catch {
      /* Ignore malformed control errors. */
    }
  }

  private startLoop() {
    if (this.timer) return
    this.timer = setInterval(() => this.tick(), 400)
  }

  private stopLoop() {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = undefined
  }

  private reset(notice = '', error = '') {
    const wasActive = this.state.phase !== 'idle'
    this.stopLoop()
    this.pendingPackets = 0
    this.state = emptyCallState(notice, error)
    this.emit()
    if (wasActive) this.opts.onCallEnded?.(notice || error)
  }

  startCall(peerPubkey: string, peerFips: string, video: boolean): boolean {
    if (this.state.phase !== 'idle') return false
    const now = this.nowMs()
    const callId = randomCallId()
    this.ringStartedAt = now
    this.lastOfferSentAt = now
    this.lastPeerSeenAt = now
    this.state = {
      ...emptyCallState(),
      phase: 'outgoing',
      callId,
      peerPubkey,
      peerFips,
      localVideo: video,
      remoteVideo: false,
    }
    this.opts.sendHelloTo?.(peerFips)
    this.opts.dialDirect?.(peerFips)
    this.sendControl(peerFips, { v: 3, type: 'offer', call_id: callId, video })
    this.startLoop()
    this.emit()
    return true
  }

  acceptCall(withVideo?: boolean): boolean {
    const { phase, callId, peerFips } = this.state
    if (phase !== 'incoming' || !callId || !peerFips) return false
    const now = this.nowMs()
    const localVideo = withVideo ?? this.state.remoteVideo
    this.lastPeerSeenAt = now
    this.lastPingAt = now
    this.state = {
      ...this.state,
      phase: 'active',
      localVideo,
      startedAt: now,
      error: '',
      notice: '',
    }
    this.opts.sendHelloTo?.(peerFips)
    this.opts.dialDirect?.(peerFips)
    this.sendControl(peerFips, {
      v: 3,
      type: 'answer',
      call_id: callId,
      video: localVideo,
    })
    this.sendControl(peerFips, {
      v: 3,
      type: 'media_state',
      call_id: callId,
      video: localVideo,
      muted: this.state.localMuted,
    })
    if (this.state.remoteVideo) {
      this.sendControl(peerFips, { v: 3, type: 'keyframe', call_id: callId })
    }
    this.startLoop()
    this.emit()
    this.opts.onCallActive?.(this.getState())
    return true
  }

  rejectCall(reason = 'declined') {
    if (this.state.phase !== 'incoming' || !this.state.callId || !this.state.peerFips) return
    this.sendControl(this.state.peerFips, {
      v: 3,
      type: 'reject',
      call_id: this.state.callId,
      reason,
    })
    this.reset('')
  }

  endCall(notice = '') {
    const { callId, peerFips, phase } = this.state
    if (phase === 'idle') return
    if (callId && peerFips) {
      this.sendControl(peerFips, { v: 3, type: 'end', call_id: callId })
    }
    this.reset(notice)
  }

  setLocalMediaState(patch: { video?: boolean; muted?: boolean; speakerMuted?: boolean; minimized?: boolean }) {
    if (this.state.phase === 'idle') return
    const nextVideo = patch.video ?? this.state.localVideo
    const nextMuted = patch.muted ?? this.state.localMuted
    const nextSpeakerMuted = patch.speakerMuted ?? this.state.speakerMuted
    const nextMinimized = patch.minimized ?? this.state.minimized
    const mediaChanged = nextVideo !== this.state.localVideo || nextMuted !== this.state.localMuted
    this.state = {
      ...this.state,
      localVideo: nextVideo,
      localMuted: nextMuted,
      speakerMuted: nextSpeakerMuted,
      minimized: nextMinimized,
    }
    if (mediaChanged && this.state.phase === 'active' && this.state.callId && this.state.peerFips) {
      this.sendControl(this.state.peerFips, {
        v: 3,
        type: 'media_state',
        call_id: this.state.callId,
        video: nextVideo,
        muted: nextMuted,
      })
    }
    this.emit()
  }

  setRemoteVideoReady(ready: boolean) {
    if (this.state.remoteVideoReady === ready) return
    this.state = { ...this.state, remoteVideoReady: ready }
    this.emit()
  }

  setError(error: string) {
    this.state = { ...this.state, error }
    this.emit()
  }

  clearNotice() {
    if (!this.state.notice && !this.state.error) return
    this.state = { ...this.state, notice: '', error: '' }
    this.emit()
  }

  requestKeyframe() {
    if (this.state.phase !== 'active' || !this.state.callId || !this.state.peerFips) return
    this.sendControl(this.state.peerFips, { v: 3, type: 'keyframe', call_id: this.state.callId })
  }

  sendMediaFrame(frame: MediaFrame) {
    if (this.state.phase !== 'active' || !this.state.callId || !this.state.peerFips) return
    const packets = encodeCallMedia(this.state.callId, frame)
    if (this.pendingPackets + packets.length > 256) return
    this.pendingPackets += packets.length
    const dst = this.state.peerFips
    for (const pkt of packets) {
      void Promise.resolve(this.opts.sendDatagram(dst, pkt))
        .catch(() => {})
        .finally(() => {
          this.pendingPackets = Math.max(0, this.pendingPackets - 1)
        })
    }
  }

  handlePacket(fromPeerId: string, payload: Uint8Array): boolean {
    const friend = this.opts.resolveFriend(fromPeerId)
    if (!friend) return false
    const now = this.nowMs()

    if (
      this.state.phase === 'active' &&
      this.state.callId &&
      this.state.peerFips?.slice(2) === fromPeerId
    ) {
      const frame = this.receiver.receive(this.state.callId, payload, now)
      if (frame) {
        this.lastPeerSeenAt = now
        this.opts.onMediaFrame?.(frame)
        return true
      }
    }

    const ctrl = parseCallControl(payload)
    if (!ctrl) return false

    if (ctrl.type === 'offer') {
      if (this.state.phase === 'idle') {
        this.ringStartedAt = now
        this.lastPeerSeenAt = now
        this.state = {
          ...emptyCallState(),
          phase: 'incoming',
          callId: ctrl.call_id,
          peerPubkey: friend.pubkey,
          peerFips: friend.peerFull,
          localVideo: false,
          remoteVideo: Boolean(ctrl.video),
        }
        this.startLoop()
        this.emit()
        this.opts.onIncomingOffer?.(this.getState())
        return true
      }
      if (this.state.callId === ctrl.call_id && this.state.peerFips?.slice(2) === fromPeerId) {
        this.lastPeerSeenAt = now
        return true
      }
      this.sendControl(friend.peerFull, {
        v: 3,
        type: 'reject',
        call_id: ctrl.call_id,
        reason: 'busy',
      })
      return true
    }

    const activeCallId = this.state.callId
    const activePeerFips = this.state.peerFips
    if (this.state.phase === 'idle' || !activeCallId || !activePeerFips || activeCallId !== ctrl.call_id) {
      return false
    }
    if (activePeerFips.slice(2) !== fromPeerId) return false
    this.lastPeerSeenAt = now

    if (ctrl.type === 'answer' && this.state.phase === 'outgoing') {
      this.lastPingAt = now
      this.state = {
        ...this.state,
        phase: 'active',
        remoteVideo: Boolean(ctrl.video),
        startedAt: now,
        notice: '',
        error: '',
      }
      this.sendControl(activePeerFips, {
        v: 3,
        type: 'media_state',
        call_id: activeCallId,
        video: this.state.localVideo,
        muted: this.state.localMuted,
      })
      if (this.state.remoteVideo) {
        this.sendControl(activePeerFips, { v: 3, type: 'keyframe', call_id: activeCallId })
      }
      this.emit()
      this.opts.onCallActive?.(this.getState())
      return true
    }

    if (ctrl.type === 'reject' && this.state.phase === 'outgoing') {
      this.reset(ctrl.reason === 'busy' ? 'Friend is on another call.' : 'Call declined.')
      return true
    }

    if (ctrl.type === 'end') {
      this.reset('Call ended.')
      return true
    }

    if (ctrl.type === 'media_state') {
      const nextRemoteVideo = typeof ctrl.video === 'boolean' ? ctrl.video : this.state.remoteVideo
      const nextRemoteMuted = typeof ctrl.muted === 'boolean' ? ctrl.muted : this.state.remoteMuted
      this.state = {
        ...this.state,
        remoteVideo: nextRemoteVideo,
        remoteMuted: nextRemoteMuted,
        remoteVideoReady: nextRemoteVideo ? this.state.remoteVideoReady : false,
      }
      if (nextRemoteVideo && this.state.phase === 'active') {
        this.requestKeyframe()
      }
      this.emit()
      return true
    }

    if (ctrl.type === 'keyframe') {
      this.opts.onKeyframeRequest?.()
      return true
    }

    if (ctrl.type === 'ping') {
      this.sendControl(activePeerFips, { v: 3, type: 'pong', call_id: activeCallId })
      return true
    }

    if (ctrl.type === 'pong') {
      return true
    }

    return false
  }

  tick() {
    if (this.state.phase === 'idle') {
      this.stopLoop()
      return
    }
    const now = this.nowMs()
    if (this.state.phase === 'outgoing') {
      if (now - this.ringStartedAt >= RING_TIMEOUT_MS) {
        this.endCall('No answer.')
        return
      }
      if (now - this.lastOfferSentAt >= OFFER_RETRY_MS && this.state.callId && this.state.peerFips) {
        this.lastOfferSentAt = now
        this.sendControl(this.state.peerFips, {
          v: 3,
          type: 'offer',
          call_id: this.state.callId,
          video: this.state.localVideo,
        })
      }
      return
    }
    if (this.state.phase === 'incoming') {
      if (now - this.lastPeerSeenAt >= RING_TIMEOUT_MS + 2000) {
        this.reset('Missed call.')
      }
      return
    }
    if (this.state.phase === 'active') {
      if (now - this.lastPeerSeenAt >= PEER_TIMEOUT_MS) {
        this.reset('Call disconnected.')
        return
      }
      if (now - this.lastPingAt >= PING_INTERVAL_MS && this.state.callId && this.state.peerFips) {
        this.lastPingAt = now
        this.sendControl(this.state.peerFips, { v: 3, type: 'ping', call_id: this.state.callId })
      }
    }
  }

  close() {
    this.stopLoop()
    this.state = emptyCallState()
  }
}

// --- Browser Singleton Runtime & Reactive Store ---

const callStore = writable<FriendCallState>(emptyCallState())
const localVideoStreamStore = writable<MediaStream | null>(null)

export const friendCallStore = {
  subscribe: callStore.subscribe,
}

export const friendCallLocalVideo = {
  subscribe: localVideoStreamStore.subscribe,
}

let engine: FriendCallEngine | null = null
let activeMedia: FriendCallMedia | null = null
let activeMediaLoading: Promise<FriendCallMedia | null> | null = null
let attachedCanvas: HTMLCanvasElement | null = null
let unsubMicMode: (() => void) | undefined
let unsubIndicator: (() => void) | undefined
let noticeClearTimer: ReturnType<typeof setTimeout> | undefined

function computeCallAudioLive(): boolean {
  const st = engine?.getState()
  if (!st || st.phase !== 'active' || st.localMuted) return false
  const mode = get(gamePersonal).settings.micMode
  if (mode === 'open') return true
  return get(mediaIndicator).pttHeld
}

function syncActiveMediaLive() {
  if (!activeMedia || !engine) return
  const st = engine.getState()
  activeMedia.setAudioLive(computeCallAudioLive(), st.localMuted)
}

function stopMedia() {
  activeMediaLoading = null
  activeMedia?.close()
  activeMedia = null
  localVideoStreamStore.set(null)
  unsubMicMode?.()
  unsubMicMode = undefined
  unsubIndicator?.()
  unsubIndicator = undefined
}

async function ensureActiveMedia(wantVideo: boolean): Promise<FriendCallMedia | null> {
  if (!engine || engine.getState().phase !== 'active') return null
  if (activeMedia) return activeMedia
  if (activeMediaLoading) return activeMediaLoading
  const callId = engine.getState().callId
  const loading = import('./friend-call-media.ts')
    .then(async ({ createFriendCallMedia }) => {
      if (!engine || engine.getState().phase !== 'active' || engine.getState().callId !== callId) {
        return null
      }
      const media = createFriendCallMedia({
        sendFrame: (frame) => engine?.sendMediaFrame(frame),
        onLocalStream: (stream) => localVideoStreamStore.set(stream),
        onRemoteVideoReady: (ready) => engine?.setRemoteVideoReady(ready),
        onCameraEnded: () => engine?.setLocalMediaState({ video: false }),
        onMicEnded: () => engine?.setLocalMediaState({ muted: true }),
        onError: (msg) => engine?.setError(msg),
      })
      activeMedia = media
      if (attachedCanvas) media.setRemoteCanvas(attachedCanvas)
      media.setSpeakerMuted(engine.getState().speakerMuted)

      unsubMicMode = gamePersonal.subscribe(() => syncActiveMediaLive())
      unsubIndicator = mediaIndicator.subscribe(() => syncActiveMediaLive())

      const micOk = await media.startAudio(computeCallAudioLive())
      if (!engine || engine.getState().phase !== 'active' || engine.getState().callId !== callId) {
        if (activeMedia === media) stopMedia()
        else media.close()
        return null
      }
      if (!micOk) engine.setLocalMediaState({ muted: true })
      if (wantVideo) {
        const camOk = await media.setCameraEnabled(true)
        if (!engine || engine.getState().phase !== 'active' || engine.getState().callId !== callId) {
          if (activeMedia === media) stopMedia()
          else media.close()
          return null
        }
        if (!camOk) {
          engine.setLocalMediaState({ video: false })
        }
      }
      return media
    })
    .finally(() => {
      if (activeMediaLoading === loading) activeMediaLoading = null
    })
  activeMediaLoading = loading
  return loading
}

async function notifyIncomingCall(state: FriendCallState) {
  if (isAppInForeground() || !state.peerPubkey || !state.callId) return
  let callerName = 'Friend'
  try {
    const [{ publisherDirectory }, { publisherLabel }] = await Promise.all([
      import('./publisher-directory.ts'),
      import('./profile-name.ts'),
    ])
    const profile = get(publisherDirectory).profiles.get(state.peerPubkey) ?? null
    callerName = publisherLabel(state.peerPubkey, profile)
  } catch {
    /* Fallback to generic label. */
  }
  notifyBackgroundMessage({
    id: 'call:' + state.callId,
    title: callerName,
    body: state.remoteVideo ? 'Incoming video call' : 'Incoming voice call',
    tag: 'iris-games:call:' + state.callId,
    onClick: () => {
      try {
        window.focus()
      } catch {
        /* ignore */
      }
    },
  })
}

function ensureEngine(): FriendCallEngine {
  if (engine) return engine
  engine = new FriendCallEngine({
    sendDatagram: (dst, payload) => {
      const bridge = getFriendCallBridge()
      if (!bridge) return
      return bridge.sendDatagram(dst, payload)
    },
    dialDirect: (dst) => getFriendCallBridge()?.dialDirect(dst),
    sendHelloTo: (dst) => getFriendCallBridge()?.sendHelloTo(dst),
    resolveFriend: (fromPeerId) => getFriendCallBridge()?.getFriendForFipsPeer(fromPeerId) ?? null,
    onStateChange: (next) => {
      clearTimeout(noticeClearTimer)
      callStore.set(next)
      if (next.phase === 'idle' && (next.notice || next.error)) {
        noticeClearTimer = setTimeout(() => engine?.clearNotice(), 4500)
      }
    },
    onMediaFrame: (frame) => {
      activeMedia?.receive(frame)
    },
    onKeyframeRequest: () => {
      activeMedia?.keyframe()
    },
    onCallActive: (st) => {
      void ensureActiveMedia(st.localVideo)
    },
    onCallEnded: () => {
      stopMedia()
    },
    onIncomingOffer: (st) => {
      void notifyIncomingCall(st)
    },
  })
  setFriendCallHooks({
    onPacket: (fromPeerId, payload) => {
      engine?.handlePacket(fromPeerId, payload)
    },
    onSessionStop: () => {
      stopMedia()
      engine?.endCall()
    },
  })
  return engine
}

export function handleIncomingFriendCallPacket(fromPeerId: string, payload: Uint8Array) {
  ensureEngine().handlePacket(fromPeerId, payload)
}

export function startFriendCall(peerPubkey: string, video: boolean, overrideFipsPeer?: string): boolean {
  const eng = ensureEngine()
  if (eng.getState().phase !== 'idle') {
    eng.setError('Already on a call.')
    return false
  }
  const bridge = getFriendCallBridge()
  if (!bridge || !bridge.connected) {
    callStore.set(emptyCallState('', 'Go online to call friends.'))
    return false
  }
  const peerFips = overrideFipsPeer ?? bridge.getFriendFipsPeer(peerPubkey)
  if (!peerFips || bridge.getFriendForFipsPeer(peerFips)?.pubkey !== peerPubkey) {
    callStore.set(emptyCallState('', 'Friend isn’t reachable online right now.'))
    return false
  }
  return eng.startCall(peerPubkey, peerFips, video)
}

export function acceptFriendCall(withVideo?: boolean) {
  ensureEngine().acceptCall(withVideo)
}

export function rejectFriendCall() {
  ensureEngine().rejectCall('declined')
}

export function endFriendCall() {
  ensureEngine().endCall()
}

export async function toggleFriendCallMute() {
  const eng = ensureEngine()
  const st = eng.getState()
  if (st.phase !== 'active') return
  const nextMuted = !st.localMuted
  eng.setLocalMediaState({ muted: nextMuted })
  if (!nextMuted && activeMedia) {
    const ok = await activeMedia.startAudio(computeCallAudioLive())
    if (!ok) {
      eng.setLocalMediaState({ muted: true })
      return
    }
  }
  syncActiveMediaLive()
}

export async function toggleFriendCallCamera() {
  const eng = ensureEngine()
  const st = eng.getState()
  if (st.phase !== 'active') return
  const wantVideo = !st.localVideo
  const media = await ensureActiveMedia(wantVideo)
  if (!media) return
  const actual = await media.setCameraEnabled(wantVideo)
  eng.setLocalMediaState({ video: actual })
}

export function toggleFriendCallSpeaker() {
  const eng = ensureEngine()
  const st = eng.getState()
  if (st.phase !== 'active') return
  const next = !st.speakerMuted
  eng.setLocalMediaState({ speakerMuted: next })
  activeMedia?.setSpeakerMuted(next)
}

export function setFriendCallMinimized(minimized: boolean) {
  ensureEngine().setLocalMediaState({ minimized })
}

export function attachFriendCallCanvas(canvas: HTMLCanvasElement | null) {
  attachedCanvas = canvas
  activeMedia?.setRemoteCanvas(canvas)
  if (canvas && engine?.getState().phase === 'active' && engine.getState().remoteVideo) {
    engine.requestKeyframe()
  }
}
