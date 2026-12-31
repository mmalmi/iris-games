import { MAX_AUDIO_BYTES, MAX_VIDEO_BYTES, type MediaFrame } from '@iris/calls/protocolV3'
import { createAudioMixerTap, gameAudio, type AudioMixerTap } from './live/media-audio.ts'
import {
  acquireCamera,
  acquireMic,
  formatMediaError,
  normalizeMicRms,
  releaseMic,
  setMicConsumerMuted,
  setMicConsumerSignal,
  setMicConsumerTalking,
} from './media-devices.ts'

const CALL_VIDEO_LIMIT = 480
const CALL_VIDEO_FPS = 20
const CALL_VIDEO_BITRATE = 450000
const CALL_AUDIO_BITRATE = 28000
const CODEC = 'vp8'

function callVideoProfile(width: number, height: number): VideoEncoderConfig {
  const scale = Math.min(1, CALL_VIDEO_LIMIT / Math.max(width, height))
  const even = (n: number) => 2 * Math.max(1, Math.round((n * scale) / 2))
  return {
    codec: CODEC,
    width: even(width),
    height: even(height),
    bitrate: CALL_VIDEO_BITRATE,
    framerate: CALL_VIDEO_FPS,
    latencyMode: 'realtime',
    bitrateMode: 'constant',
  }
}

function validCallVideo({ bytes, key }: MediaFrame) {
  if (bytes.length < 3 || bytes.length > MAX_VIDEO_BYTES || key !== !(bytes[0] & 1)) return false
  if (!key) return true
  if (bytes.length < 10 || bytes[3] !== 0x9d || bytes[4] !== 1 || bytes[5] !== 0x2a) return false
  const width = bytes[6] | (bytes[7] << 8)
  const height = bytes[8] | (bytes[9] << 8)
  return width > 0 && height > 0 && width <= 640 && height <= 640
}

export interface FriendCallMediaOptions {
  sendFrame: (frame: MediaFrame) => void
  onLocalStream?: (stream: MediaStream | null) => void
  onRemoteVideoReady?: (ready: boolean) => void
  onCameraEnded?: () => void
  onMicEnded?: () => void
  onError?: (message: string) => void
}

export interface FriendCallMedia {
  startAudio(live: boolean): Promise<boolean>
  setAudioLive(live: boolean, muted: boolean): void
  setCameraEnabled(enabled: boolean): Promise<boolean>
  setRemoteCanvas(canvas: HTMLCanvasElement | null): void
  setSpeakerMuted(muted: boolean): void
  keyframe(): void
  receive(frame: MediaFrame): void
  close(): void
}

/**
 * Lazy-loaded 1-on-1 WebCodecs Opus + VP8 media engine for FIPS friend calls.
 */
export function createFriendCallMedia(options: FriendCallMediaOptions): FriendCallMedia {
  let closed = false
  const seqs = [0, 0, 0]

  // Outbound audio
  let mixer: AudioMixerTap | undefined
  let micAcquired = false
  let micLive = true
  let micMuted = false
  let smoothLevel = 0
  let lastLevelEmitAt = 0
  let lastVoiceAt = 0
  let localTalking = false

  function resetMicSignal() {
    smoothLevel = 0
    lastLevelEmitAt = 0
    lastVoiceAt = 0
    if (localTalking) {
      localTalking = false
      setMicConsumerTalking('call', false)
    }
    setMicConsumerSignal('call', 0, false)
  }

  function handleMicRms(rms: number) {
    if (closed || !micAcquired || micMuted) return
    const nowMs = performance.now()
    const rawLevel = normalizeMicRms(rms)
    smoothLevel = rawLevel >= smoothLevel ? rawLevel : smoothLevel * 0.72 + rawLevel * 0.28
    if (nowMs - lastLevelEmitAt >= 65 || (rawLevel > 0.02 && smoothLevel < 0.02)) {
      lastLevelEmitAt = nowMs
      setMicConsumerSignal('call', smoothLevel < 0.01 ? 0 : smoothLevel, false)
    }
    if (rms >= 0.002) lastVoiceAt = nowMs
    const nextTalking = micLive && nowMs - lastVoiceAt <= 340
    if (nextTalking !== localTalking) {
      localTalking = nextTalking
      setMicConsumerTalking('call', nextTalking)
    }
  }

  // Outbound video
  let camGen = 0
  let camStop: (() => void) | undefined
  let camStream: MediaStream | undefined
  let camVideo: HTMLVideoElement | undefined
  let videoEncoder: VideoEncoder | undefined
  let forceKey = true

  // Inbound audio + video
  const remoteAudio = gameAudio()
  let speakerMuted = false
  let remoteCanvas: HTMLCanvasElement | null = null
  let remoteCtx: CanvasRenderingContext2D | null = null
  let videoDecoder: VideoDecoder | undefined
  let remoteVideoReady = false
  const lastSeq: (number | undefined)[] = []

  function publish(kind: 1 | 2, chunk: EncodedAudioChunk | EncodedVideoChunk) {
    if (closed) return
    const seq = seqs[kind]++ >>> 0
    if (chunk.byteLength > (kind === 1 ? MAX_AUDIO_BYTES : MAX_VIDEO_BYTES)) {
      if (kind === 2) forceKey = true
      return
    }
    const bytes = new Uint8Array(chunk.byteLength)
    chunk.copyTo(bytes)
    options.sendFrame({
      kind,
      seq,
      key: chunk.type === 'key',
      timestamp: Math.max(0, chunk.timestamp),
      bytes,
    })
  }

  function stopCameraPipeline() {
    camGen++
    if (camVideo) {
      camVideo.pause()
      camVideo.srcObject = null
      camVideo = undefined
    }
    if (videoEncoder && videoEncoder.state !== 'closed') videoEncoder.close()
    videoEncoder = undefined
    const stop = camStop
    camStop = undefined
    camStream = undefined
    stop?.()
    options.onLocalStream?.(null)
  }

  function resetDecoder() {
    if (videoDecoder && videoDecoder.state !== 'closed') videoDecoder.close()
    videoDecoder = undefined
  }

  function renderRemoteFrame(frame: VideoFrame) {
    try {
      if (closed || !remoteCanvas || !remoteCtx || frame.displayWidth > 640 || frame.displayHeight > 640) {
        return
      }
      if (remoteCanvas.width !== frame.displayWidth) remoteCanvas.width = frame.displayWidth
      if (remoteCanvas.height !== frame.displayHeight) remoteCanvas.height = frame.displayHeight
      remoteCtx.drawImage(frame, 0, 0)
      if (!remoteVideoReady) {
        remoteVideoReady = true
        options.onRemoteVideoReady?.(true)
      }
    } finally {
      frame.close()
    }
  }

  function decodeRemoteVideo(frame: MediaFrame, gap: boolean) {
    if (!remoteCanvas || !remoteCtx || !globalThis.VideoDecoder) return
    if (videoDecoder && (videoDecoder.decodeQueueSize >= 4 || gap)) resetDecoder()
    if (!videoDecoder && !frame.key) return
    try {
      if (!videoDecoder) {
        videoDecoder = new VideoDecoder({ output: renderRemoteFrame, error: resetDecoder })
        videoDecoder.configure({ codec: CODEC, optimizeForLatency: true })
      }
      videoDecoder.decode(
        new EncodedVideoChunk({
          type: frame.key ? 'key' : 'delta',
          timestamp: frame.timestamp,
          data: frame.bytes,
        }),
      )
    } catch {
      resetDecoder()
    }
  }

  // Unmute remote audio right away for an active call.
  remoteAudio.unmute()

  return {
    async startAudio(live: boolean): Promise<boolean> {
      if (closed) return false
      micLive = live
      try {
        const stream = await acquireMic('call', {
          muted: false,
          talking: false,
          onEnded: () => {
            micAcquired = false
            resetMicSignal()
            mixer?.close()
            mixer = undefined
            options.onMicEnded?.()
          },
          onStreamChanged: (next) => {
            if (closed || !micAcquired) return
            resetMicSignal()
            mixer?.setMic(next, micLive)
          },
        })
        if (closed) {
          releaseMic('call')
          return false
        }
        micAcquired = true
        setMicConsumerMuted('call', micMuted)
        if (!mixer) {
          mixer = createAudioMixerTap((chunk) => publish(1, chunk), {
            bitrate: CALL_AUDIO_BITRATE,
            onRms: handleMicRms,
          })
        }
        mixer.setMic(stream, micLive && !micMuted)
        return true
      } catch (err) {
        options.onError?.(formatMediaError(err, 'microphone'))
        return false
      }
    },

    setAudioLive(live: boolean, muted: boolean) {
      if (closed) return
      micLive = live
      micMuted = muted
      if (micAcquired) {
        setMicConsumerMuted('call', muted)
        if (muted || !live) resetMicSignal()
      }
      mixer?.setMicLive(live)
    },

    async setCameraEnabled(enabled: boolean): Promise<boolean> {
      if (closed) return false
      if (!enabled) {
        stopCameraPipeline()
        return false
      }
      if (camStream) return true
      if (!globalThis.VideoEncoder) {
        options.onError?.('Video calls need a browser with VP8 encoding.')
        return false
      }
      const gen = ++camGen
      try {
        const acquired = await acquireCamera('call', 'call', () => {
          stopCameraPipeline()
          options.onCameraEnded?.()
        })
        if (closed || gen !== camGen) {
          acquired.stop()
          return false
        }
        const support = await VideoEncoder.isConfigSupported(callVideoProfile(480, 360))
        if (!support.supported || closed || gen !== camGen) {
          acquired.stop()
          if (!closed && gen === camGen) options.onError?.('Video calls need a browser with VP8 encoding.')
          return false
        }
        camStream = acquired.stream
        camStop = acquired.stop
        options.onLocalStream?.(acquired.stream)

        const video = (camVideo = document.createElement('video'))
        video.muted = true
        video.playsInline = true
        video.srcObject = acquired.stream

        let encW = 0
        let encH = 0
        let lastKey = -Infinity
        let lastSent = -Infinity
        forceKey = true

        videoEncoder = new VideoEncoder({
          output: (chunk) => publish(2, chunk),
          error: () => stopCameraPipeline(),
        })

        const capture = (now: number) => {
          if (closed || camVideo !== video || !videoEncoder) return
          video.requestVideoFrameCallback(capture)
          if (now - lastSent < 1000 / CALL_VIDEO_FPS - 4) return
          if (!video.videoWidth || !video.videoHeight || videoEncoder.encodeQueueSize >= 2) return
          try {
            const cfg = callVideoProfile(video.videoWidth, video.videoHeight)
            if (encW !== cfg.width || encH !== cfg.height) {
              videoEncoder.configure(cfg)
              encW = cfg.width
              encH = cfg.height
              forceKey = true
            }
            const vf = new VideoFrame(video, { timestamp: Math.round(now * 1000) })
            const keyFrame = forceKey || now - lastKey >= 1500
            try {
              videoEncoder.encode(vf, { keyFrame })
            } finally {
              vf.close()
            }
            lastSent = now
            if (keyFrame) lastKey = now
            forceKey = false
          } catch {
            stopCameraPipeline()
          }
        }
        video.requestVideoFrameCallback(capture)
        void video.play().catch(() => stopCameraPipeline())
        return true
      } catch (err) {
        stopCameraPipeline()
        options.onError?.(formatMediaError(err, 'camera'))
        return false
      }
    },

    setRemoteCanvas(canvas: HTMLCanvasElement | null) {
      remoteCanvas = canvas
      remoteCtx = canvas ? canvas.getContext('2d', { alpha: false }) : null
      if (!canvas) {
        remoteVideoReady = false
        options.onRemoteVideoReady?.(false)
      }
    },

    setSpeakerMuted(muted: boolean) {
      if (closed || speakerMuted === muted) return
      speakerMuted = muted
      if (muted) remoteAudio.mute()
      else remoteAudio.unmute()
    },

    keyframe() {
      forceKey = true
    },

    receive(frame: MediaFrame) {
      if (closed || !frame.bytes.length) return
      if (frame.kind === 1) {
        if (speakerMuted || frame.bytes.length > MAX_AUDIO_BYTES) return
        const prev = lastSeq[1]
        if (prev !== undefined && ((frame.seq - prev) | 0) <= 0) return
        lastSeq[1] = frame.seq
        remoteAudio.decode(frame)
        return
      }
      if (!validCallVideo(frame)) return
      const prev = lastSeq[2]
      const dist = prev === undefined ? 1 : (frame.seq - prev) | 0
      if (dist <= 0) return
      lastSeq[2] = frame.seq
      decodeRemoteVideo(frame, dist !== 1)
    },

    close() {
      if (closed) return
      closed = true
      stopCameraPipeline()
      mixer?.close()
      mixer = undefined
      if (micAcquired) {
        resetMicSignal()
        micAcquired = false
        releaseMic('call')
      }
      resetDecoder()
      remoteAudio.mute()
      remoteCanvas = null
      remoteCtx = null
    },
  }
}
