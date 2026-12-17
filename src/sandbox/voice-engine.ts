import { VoiceCompressor } from '@iris/calls/audio'
import type { MicMode } from '../playtime.ts'
import {
  acquireMic,
  formatMediaError,
  normalizeMicRms,
  releaseMic,
  setMicConsumerMuted,
  setMicConsumerSignal,
  setMicConsumerTalking,
  syncIndicatorMicMode,
} from '../media-devices.ts'
import { MAX_VOICE_BYTES, type SessionVoicePacket } from './session-voice.ts'

const OPUS_CONFIG = { codec: 'opus', sampleRate: 48000, numberOfChannels: 1 } as const
// 40 ms / 16 kbps speech Opus (25 pkt/s) halves packet rate vs 20 ms while keeping voice crisp.
const VOICE_BITRATE = 16000
const VOICE_FRAME_DURATION_US = 40000
const MAX_ACTIVE_SPEAKERS = 8
const SPEAKER_IDLE_MS = 5000
const SPEAKING_BADGE_MS = 380
const PTT_HANGOVER_MS = 160
const VAD_THRESHOLD = 0.002
const VAD_HANGOVER_MS = 340
const SIGNAL_DETECT_RMS = 0.001
const PTT_SILENCE_WARN_MS = 1200
const OPEN_SILENCE_WARN_MS = 3000
const LEVEL_EMIT_INTERVAL_MS = 65

function resampleMono(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (!Number.isFinite(fromRate) || fromRate <= 0 || fromRate === toRate) return input
  const outLen = Math.max(1, Math.round((input.length * toRate) / fromRate))
  const out = new Float32Array(outLen)
  const ratio = fromRate / toRate
  const last = input.length - 1
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio
    const idx = Math.floor(pos)
    const frac = pos - idx
    const a = input[idx < last ? idx : last]
    const b = input[idx + 1 < last ? idx + 1 : last]
    out[i] = a + (b - a) * frac
  }
  return out
}

export interface SessionVoiceEngineOptions {
  send: (opusBytes: Uint8Array, seq: number, timestampMs: number) => void
  compressor?: boolean
  onSpeakingChange?: (peerIds: ReadonlySet<number>) => void
  onLocalTalkingChange?: (talking: boolean) => void
  onPlaybackBlockedChange?: (blocked: boolean) => void
  onPlaybackWarning?: (message: string) => void
  onMicEnded?: () => void
  onError?: (message: string) => void
}

export interface SessionVoiceEngine {
  setListenEnabled(enabled: boolean): void
  setSpeakEnabled(enabled: boolean): Promise<boolean>
  setMicMode(mode: MicMode): void
  setCompressor?(enabled: boolean): void
  setPttHeld(held: boolean): void
  /** Reserve 40ms Opus frames under heavy gameplay bandwidth congestion; default 20ms. */
  setLowBandwidthMode?(enabled: boolean): void
  receive(packet: SessionVoicePacket): void
  dropPeer?(peerId: number): void
  unlock(): void
  close(): void
}

interface PeerDecoderState {
  slot: number
  decoder?: AudioDecoder
  lastSeq?: number
  nextPlayTime: number
  lastPacketMs: number
}

/**
 * Lazy-loaded Opus voice engine for multiplayer FIPS sessions.
 * - Zero audio contexts or decoders created until actually speaking or receiving audio.
 * - PTT and lightweight RMS VAD skip encoding & sending silent frames.
 * - Bounds simultaneous remote peer decoders and reclaims idle decoders automatically.
 */
export function createSessionVoiceEngine(options: SessionVoiceEngineOptions): SessionVoiceEngine {
  let closed = false
  let listenEnabled = true
  let speakEnabled = false
  let micMode: MicMode = 'ptt'
  let compressorEnabled = options.compressor ?? true
  const compressor = new VoiceCompressor({
    sampleRate: OPUS_CONFIG.sampleRate,
    enabled: compressorEnabled,
  })
  let pttHeld = false
  let pttPressedAt = 0
  let pttPeakRms = 0
  let pttReleasedAt = 0
  let lastVoiceDetectedAt = 0
  let micStartedAt = 0
  let everHeardSignal = false
  let noSignalWarn = false
  let smoothLevel = 0
  let lastLevelEmitAt = 0
  let localTalking = false

  // Outbound state
  let micCtx: AudioContext | undefined
  let micSource: MediaStreamAudioSourceNode | undefined
  let micWorklet: AudioWorkletNode | undefined
  let micSink: GainNode | undefined
  let encoder: AudioEncoder | undefined
  let outboundStarting = false
  let lowBandwidthMode = false
  let supportsExtendedOpus = false
  let outSeq = 0

  // Inbound state
  let playCtx: AudioContext | undefined
  let playWorklet: AudioWorkletNode | undefined
  let playWorkletLoading = false
  let playbackBlocked = false
  let unsupportedDecodeWarned = false
  const peers = new Map<number, PeerDecoderState>()
  const activeSpeakers = new Set<number>()
  let pruneTimer: ReturnType<typeof setInterval> | undefined

  function allocSlot(): number {
    let used = 0
    for (const p of peers.values()) used |= 1 << p.slot
    for (let i = 0; i < MAX_ACTIVE_SPEAKERS; i++) {
      if ((used & (1 << i)) === 0) return i
    }
    return 0
  }

  function setLocalTalking(next: boolean) {
    if (localTalking === next) return
    localTalking = next
    setMicConsumerTalking('voice', next)
    options.onLocalTalkingChange?.(next)
  }

  function setPlaybackBlocked(next: boolean) {
    if (playbackBlocked === next) return
    playbackBlocked = next
    options.onPlaybackBlockedChange?.(next)
  }

  function emitSpeakersIfChanged(prevSize: number, changed: boolean) {
    if (changed || activeSpeakers.size !== prevSize) {
      options.onSpeakingChange?.(new Set(activeSpeakers))
    }
  }

  function ensurePruneTimer() {
    if (pruneTimer || closed) return
    pruneTimer = setInterval(() => {
      const now = performance.now()
      let speakersChanged = false
      const prevSize = activeSpeakers.size
      for (const [peerId, state] of peers) {
        if (now - state.lastPacketMs > SPEAKING_BADGE_MS) {
          if (activeSpeakers.delete(peerId)) speakersChanged = true
        }
        if (now - state.lastPacketMs > SPEAKER_IDLE_MS) {
          if (state.decoder && state.decoder.state !== 'closed') state.decoder.close()
          playWorklet?.port.postMessage({ slot: state.slot, reset: true })
          peers.delete(peerId)
        }
      }
      if (localTalking && (!speakEnabled || (micMode === 'ptt' && !pttHeld && now - pttReleasedAt > PTT_HANGOVER_MS) || (micMode === 'open' && now - lastVoiceDetectedAt > VAD_HANGOVER_MS))) {
        setLocalTalking(false)
      }
      emitSpeakersIfChanged(prevSize, speakersChanged)
      if (peers.size === 0 && !speakEnabled) {
        clearInterval(pruneTimer)
        pruneTimer = undefined
      }
    }, 220)
  }

  function resetSignalMonitor(nowMs = performance.now()) {
    micStartedAt = nowMs
    pttPressedAt = pttHeld ? nowMs : 0
    pttPeakRms = 0
    everHeardSignal = false
    noSignalWarn = false
    smoothLevel = 0
    lastLevelEmitAt = 0
    setMicConsumerSignal('voice', 0, false)
  }

  function teardownOutbound(releaseHardware: boolean) {
    outboundStarting = false
    setLocalTalking(false)
    resetSignalMonitor(0)
    try {
      micSource?.disconnect()
    } catch {
      /* ignore */
    }
    micSource = undefined
    try {
      micWorklet?.port.postMessage('close')
    } catch {
      /* ignore */
    }
    micWorklet?.port.close()
    micWorklet?.disconnect()
    micWorklet = undefined
    try {
      micSink?.disconnect()
    } catch {
      /* ignore */
    }
    micSink = undefined
    if (encoder && encoder.state !== 'closed') encoder.close()
    encoder = undefined
    const ctx = micCtx
    micCtx = undefined
    void ctx?.close()
    if (releaseHardware) {
      releaseMic('voice')
    }
  }

  function teardownInbound() {
    setPlaybackBlocked(false)
    playWorkletLoading = false
    try {
      playWorklet?.port.postMessage('close')
    } catch {
      /* ignore */
    }
    playWorklet?.port.close()
    playWorklet?.disconnect()
    playWorklet = undefined
    for (const state of peers.values()) {
      if (state.decoder && state.decoder.state !== 'closed') state.decoder.close()
    }
    peers.clear()
    if (activeSpeakers.size > 0) {
      activeSpeakers.clear()
      options.onSpeakingChange?.(new Set())
    }
    const ctx = playCtx
    playCtx = undefined
    if (ctx) {
      ctx.onstatechange = null
      void ctx.close()
    }
  }

  function playDecoded(state: PeerDecoderState, frame: AudioData) {
    try {
      if (closed || !listenEnabled || !playCtx || frame.numberOfFrames > 5760) {
        return
      }
      if (playCtx.state !== 'running') {
        setPlaybackBlocked(true)
        void playCtx.resume().catch(() => {})
        return
      }
      setPlaybackBlocked(false)
      // Prefer the AudioWorklet ring-buffer mixer (zero AudioBuffer/BufferSource allocations per frame).
      if (playWorklet && frame.sampleRate === OPUS_CONFIG.sampleRate) {
        const pcm = new Float32Array(frame.numberOfFrames)
        frame.copyTo(pcm, { planeIndex: 0, format: 'f32-planar' })
        playWorklet.port.postMessage({ slot: state.slot, pcm }, [pcm.buffer])
        return
      }
      const now = playCtx.currentTime
      if (state.nextPlayTime > now + 0.18) return
      const buffer = playCtx.createBuffer(1, frame.numberOfFrames, frame.sampleRate)
      frame.copyTo(buffer.getChannelData(0), { planeIndex: 0, format: 'f32-planar' })
      const source = playCtx.createBufferSource()
      source.buffer = buffer
      source.connect(playCtx.destination)
      state.nextPlayTime = state.nextPlayTime < now ? now + 0.03 : state.nextPlayTime
      source.start(state.nextPlayTime)
      state.nextPlayTime += buffer.duration
    } finally {
      frame.close()
    }
  }

  function ensurePlayWorklet(ctx: AudioContext) {
    if (playWorklet || playWorkletLoading || !ctx.audioWorklet || !globalThis.AudioWorkletNode) return
    playWorkletLoading = true
    void import('./voice-playback-worklet.js?worker&url')
      .then(async ({ default: workletUrl }) => {
        if (closed || !listenEnabled || playCtx !== ctx) return
        await ctx.audioWorklet.addModule(workletUrl)
        if (closed || !listenEnabled || playCtx !== ctx) return
        const node = new AudioWorkletNode(ctx, 'voice-mixer', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        })
        node.connect(ctx.destination)
        playWorklet = node
      })
      .catch(() => {
        /* Fall back gracefully to BufferSource playback if worklet unavailable. */
      })
      .finally(() => {
        playWorkletLoading = false
      })
  }

  function ensurePlayContext(): AudioContext | undefined {
    if (closed || !listenEnabled) return undefined
    if (!globalThis.AudioDecoder || !globalThis.AudioContext) {
      if (!unsupportedDecodeWarned) {
        unsupportedDecodeWarned = true
        options.onPlaybackWarning?.('Voice chat playback isn’t supported in this browser.')
      }
      return undefined
    }
    if (!playCtx) {
      try {
        const ctx = new AudioContext({ sampleRate: OPUS_CONFIG.sampleRate })
        ctx.onstatechange = () => {
          if (playCtx === ctx && ctx.state === 'running') setPlaybackBlocked(false)
        }
        playCtx = ctx
        ensurePlayWorklet(ctx)
      } catch {
        return undefined
      }
    }
    if (playCtx.state === 'suspended') {
      void playCtx
        .resume()
        .then(() => {
          if (playCtx?.state === 'running') setPlaybackBlocked(false)
        })
        .catch(() => {})
    }
    return playCtx
  }

  function handleMicStreamChanged(stream: MediaStream) {
    if (closed || !speakEnabled || !micCtx || !micWorklet) return
    try {
      micSource?.disconnect()
    } catch {
      /* ignore */
    }
    try {
      micSource = micCtx.createMediaStreamSource(stream)
      micSource.connect(micWorklet)
      resetSignalMonitor()
      if (micCtx.state === 'suspended') void micCtx.resume().catch(() => {})
    } catch {
      speakEnabled = false
      teardownOutbound(true)
      options.onError?.('Couldn’t switch microphone.')
    }
  }

  async function startOutbound(): Promise<boolean> {
    if (closed) return false
    if (micCtx && encoder) return true
    if (outboundStarting) return true
    outboundStarting = true
    try {
      const baseConfig = { ...OPUS_CONFIG, bitrate: VOICE_BITRATE }
      const dtxConfig = {
        ...baseConfig,
        opus: { signal: 'voice', usedtx: true, frameDuration: VOICE_FRAME_DURATION_US },
      }
      if (!globalThis.AudioEncoder) {
        throw new Error('Voice chat needs a browser with Opus encoding.')
      }
      let encConfig: AudioEncoderConfig = dtxConfig
      if ((await AudioEncoder.isConfigSupported(dtxConfig).catch(() => ({ supported: false }))).supported) {
        supportsExtendedOpus = true
      } else {
        supportsExtendedOpus = false
        if (!(await AudioEncoder.isConfigSupported(baseConfig)).supported) {
          throw new Error('Voice chat needs a browser with Opus encoding.')
        }
        encConfig = baseConfig
      }
      const stream = await acquireMic('voice', {
        muted: false,
        talking: false,
        onEnded: () => {
          speakEnabled = false
          teardownOutbound(false)
          options.onMicEnded?.()
        },
        onStreamChanged: handleMicStreamChanged,
      })
      if (closed || !speakEnabled) {
        releaseMic('voice')
        return false
      }
      const { default: workletUrl } = await import('../live/media-pcm.js?worker&url')
      if (closed || !speakEnabled) {
        releaseMic('voice')
        return false
      }
      let ctx: AudioContext
      let src: MediaStreamAudioSourceNode
      try {
        ctx = new AudioContext({ sampleRate: OPUS_CONFIG.sampleRate })
        src = ctx.createMediaStreamSource(stream)
      } catch {
        ctx = new AudioContext()
        src = ctx.createMediaStreamSource(stream)
      }
      micCtx = ctx
      micSource = src
      await ctx.audioWorklet.addModule(workletUrl)
      if (closed || !speakEnabled) {
        teardownOutbound(true)
        return false
      }
      encoder = new AudioEncoder({
        output(chunk) {
          if (closed || !speakEnabled) return
          // Suppress Opus DTX comfort-noise/silence stubs (<= 2B) so pauses use 0 bytes/sec.
          if (chunk.byteLength <= 2 || chunk.byteLength > MAX_VOICE_BYTES) return
          const bytes = new Uint8Array(chunk.byteLength)
          chunk.copyTo(bytes)
          const seq = outSeq++ >>> 0
          const tsMs = Math.max(0, Math.round(chunk.timestamp / 1000)) >>> 0
          options.send(bytes, seq, tsMs)
        },
        error() {
          if (!closed) {
            speakEnabled = false
            teardownOutbound(true)
            options.onError?.('Voice encoder stopped.')
          }
        },
      })
      encoder.configure(encConfig)
      const tap = (micWorklet = new AudioWorkletNode(ctx, 'game-samples', {
        channelCount: 1,
        channelCountMode: 'explicit',
        numberOfOutputs: 1,
        outputChannelCount: [1],
      }))
      const sink = (micSink = ctx.createGain())
      sink.gain.value = 0
      tap.connect(sink)
      sink.connect(ctx.destination)
      tap.port.onmessage = ({ data: { pcm, at } }) => {
        if (closed || !encoder || !micCtx) return
        tap.port.postMessage(null)
        if (!speakEnabled) return
        const nowMs = performance.now()
        const pcm48 =
          micCtx.sampleRate === OPUS_CONFIG.sampleRate
            ? pcm
            : resampleMono(pcm, micCtx.sampleRate, OPUS_CONFIG.sampleRate)
        const stats = compressor.processInPlace(pcm48)
        const rawRms = stats.inputRms
        const meterRms = compressorEnabled && stats.voiceActive ? stats.outputRms : rawRms
        const rawLevel = normalizeMicRms(meterRms)
        const prevLevel = smoothLevel
        smoothLevel = rawLevel >= smoothLevel ? rawLevel : smoothLevel * 0.72 + rawLevel * 0.28
        if (rawRms >= SIGNAL_DETECT_RMS) {
          everHeardSignal = true
          noSignalWarn = false
        }
        if (micMode === 'ptt') {
          if (pttHeld) {
            if (rawRms > pttPeakRms) pttPeakRms = rawRms
            if (pttPressedAt > 0 && nowMs - pttPressedAt >= PTT_SILENCE_WARN_MS && pttPeakRms < SIGNAL_DETECT_RMS) {
              noSignalWarn = true
            }
          }
        } else if (!everHeardSignal && micStartedAt > 0 && nowMs - micStartedAt >= OPEN_SILENCE_WARN_MS) {
          noSignalWarn = true
        }
        if (nowMs - lastLevelEmitAt >= LEVEL_EMIT_INTERVAL_MS || (rawLevel > 0.02 && prevLevel < 0.02)) {
          lastLevelEmitAt = nowMs
          setMicConsumerSignal('voice', smoothLevel < 0.01 ? 0 : smoothLevel, noSignalWarn)
        }
        let shouldSend = false
        if (micMode === 'ptt') {
          shouldSend = pttHeld || nowMs - pttReleasedAt <= PTT_HANGOVER_MS
        } else {
          if (stats.voiceActive || rawRms >= VAD_THRESHOLD) {
            if (stats.voiceActive) lastVoiceDetectedAt = nowMs
          }
          shouldSend = stats.voiceActive || (lastVoiceDetectedAt > 0 && nowMs - lastVoiceDetectedAt <= VAD_HANGOVER_MS)
        }
        if (!shouldSend) {
          setLocalTalking(false)
          return
        }
        setLocalTalking(true)
        const age = micCtx.currentTime - at
        if (age > 0.1 || encoder.encodeQueueSize >= 4) return
        const samples = new AudioData({
          format: 'f32',
          sampleRate: OPUS_CONFIG.sampleRate,
          numberOfChannels: 1,
          numberOfFrames: pcm48.length,
          data: pcm48,
          timestamp: Math.round((nowMs - age * 1000 - 20) * 1000),
        })
        try {
          encoder.encode(samples)
        } catch {
          speakEnabled = false
          teardownOutbound(true)
        } finally {
          samples.close()
        }
      }
      micSource.connect(tap)
      compressor.reset()
      resetSignalMonitor()
      ensurePruneTimer()
      // Never block outbound startup on autoplay-suspended AudioContext; unlock() resumes on next gesture.
      void ctx.resume().catch(() => {})
      return true
    } catch (error) {
      speakEnabled = false
      teardownOutbound(true)
      const msg =
        error instanceof Error && error.message.includes('Opus')
          ? error.message
          : formatMediaError(error, 'microphone')
      options.onError?.(msg)
      return false
    } finally {
      outboundStarting = false
    }
  }

  return {
    setListenEnabled(enabled: boolean) {
      if (closed || listenEnabled === enabled) return
      listenEnabled = enabled
      if (!enabled) teardownInbound()
    },

    async setSpeakEnabled(enabled: boolean): Promise<boolean> {
      if (closed) return false
      if (!enabled) {
        speakEnabled = false
        teardownOutbound(true)
        return false
      }
      if (playCtx && playCtx.state === 'suspended') {
        void playCtx.resume().catch(() => {})
      }
      speakEnabled = true
      setMicConsumerMuted('voice', false)
      return await startOutbound()
    },

    setMicMode(mode: MicMode) {
      micMode = mode
      syncIndicatorMicMode(mode)
      if (mode === 'ptt' && !pttHeld) {
        pttReleasedAt = 0
        setLocalTalking(false)
      }
      if (speakEnabled && !everHeardSignal) {
        micStartedAt = performance.now()
        noSignalWarn = false
        setMicConsumerSignal('voice', smoothLevel < 0.01 ? 0 : smoothLevel, false)
      }
    },

    setCompressor(enabled: boolean) {
      compressorEnabled = enabled
      compressor.setEnabled(enabled)
    },

    setPttHeld(held: boolean) {
      if (pttHeld === held) return
      pttHeld = held
      if (held) {
        pttPressedAt = performance.now()
        pttPeakRms = 0
      } else {
        pttReleasedAt = performance.now()
      }
    },

    setLowBandwidthMode(enabled: boolean) {
      if (closed || lowBandwidthMode === enabled) return
      lowBandwidthMode = enabled
      if (encoder && encoder.state === 'configured' && supportsExtendedOpus) {
        try {
          const reconfig = {
            ...OPUS_CONFIG,
            bitrate: enabled ? 12000 : VOICE_BITRATE,
            opus: { signal: 'voice', usedtx: true, frameDuration: VOICE_FRAME_DURATION_US },
          }
          encoder.configure(reconfig)
        } catch {
          /* Keep active encoder config if dynamic reconfigure is unsupported. */
        }
      }
    },

    receive(packet: SessionVoicePacket) {
      if (closed || !listenEnabled || packet.bytes.byteLength === 0 || packet.bytes.byteLength > MAX_VOICE_BYTES) {
        return
      }
      const ctx = ensurePlayContext()
      if (!ctx) return
      const now = performance.now()
      let state = peers.get(packet.peerId)
      if (!state) {
        if (peers.size >= MAX_ACTIVE_SPEAKERS) {
          // Evict least-recently-active peer decoder.
          let oldestId: number | undefined
          let oldestMs = Infinity
          for (const [id, entry] of peers) {
            if (entry.lastPacketMs < oldestMs) {
              oldestMs = entry.lastPacketMs
              oldestId = id
            }
          }
          if (oldestId !== undefined) {
            const dropped = peers.get(oldestId)
            if (dropped?.decoder && dropped.decoder.state !== 'closed') dropped.decoder.close()
            if (dropped) playWorklet?.port.postMessage({ slot: dropped.slot, reset: true })
            peers.delete(oldestId)
            activeSpeakers.delete(oldestId)
          }
        }
        state = { slot: allocSlot(), nextPlayTime: 0, lastPacketMs: now }
        peers.set(packet.peerId, state)
      }
      const resetWindow =
        state.lastSeq !== undefined &&
        (now - state.lastPacketMs > 1200 || (state.lastSeq > 32 && packet.seq < 16))
      if (state.lastSeq !== undefined && ((packet.seq - state.lastSeq) | 0) <= 0 && !resetWindow) return
      if (resetWindow) {
        state.nextPlayTime = 0
        playWorklet?.port.postMessage({ slot: state.slot, reset: true })
      }
      state.lastSeq = packet.seq
      state.lastPacketMs = now
      if (ctx.state !== 'running') setPlaybackBlocked(true)
      const prevSize = activeSpeakers.size
      const added = !activeSpeakers.has(packet.peerId)
      activeSpeakers.add(packet.peerId)
      emitSpeakersIfChanged(prevSize, added)
      ensurePruneTimer()

      try {
        if (!state.decoder || state.decoder.state === 'closed') {
          const peerState = state
          state.decoder = new AudioDecoder({
            output: (frame) => playDecoded(peerState, frame),
            error: () => {
              peerState.decoder = undefined
            },
          })
          state.decoder.configure(OPUS_CONFIG)
        }
        if (state.decoder.decodeQueueSize < 6) {
          state.decoder.decode(
            new EncodedAudioChunk({
              type: 'key',
              timestamp: packet.timestampMs * 1000,
              data: packet.bytes,
            }),
          )
        }
      } catch {
        if (state.decoder && state.decoder.state !== 'closed') state.decoder.close()
        state.decoder = undefined
      }
    },

    dropPeer(peerId: number) {
      const state = peers.get(peerId)
      if (state) {
        if (state.decoder && state.decoder.state !== 'closed') state.decoder.close()
        playWorklet?.port.postMessage({ slot: state.slot, reset: true })
        peers.delete(peerId)
      }
      const prevSize = activeSpeakers.size
      const removed = activeSpeakers.delete(peerId)
      emitSpeakersIfChanged(prevSize, removed)
    },

    unlock() {
      if (listenEnabled && !playCtx) {
        ensurePlayContext()
      } else if (playCtx && playCtx.state === 'suspended') {
        void playCtx
          .resume()
          .then(() => {
            if (playCtx?.state === 'running') setPlaybackBlocked(false)
          })
          .catch(() => {})
      }
      if (micCtx && micCtx.state === 'suspended') {
        void micCtx.resume().catch(() => {})
      }
    },

    close() {
      if (closed) return
      closed = true
      speakEnabled = false
      clearInterval(pruneTimer)
      pruneTimer = undefined
      teardownOutbound(true)
      teardownInbound()
    },
  }
}
