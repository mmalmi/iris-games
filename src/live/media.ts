import { MAX_AUDIO_BYTES, MAX_VIDEO_BYTES, type MediaFrame } from '@iris/calls/protocolV3'
import { createAudioMixerTap, gameAudio, type AudioMixerTap } from './media-audio.ts'

const limit = 640
const fps = 20
const codec = 'vp8'

export interface PipLayout {
  dx: number
  dy: number
  dw: number
  dh: number
  radius: number
  sx: number
  sy: number
  sw: number
  sh: number
}

/**
 * Pure geometry helper for the bottom-right camera Picture-in-Picture overlay.
 * Center-crops the camera to a clean 4:3 frame inside the encoder output bounds.
 */
export function computePipLayout(
  outWidth: number,
  outHeight: number,
  camWidth: number,
  camHeight: number,
): PipLayout | null {
  if (outWidth <= 0 || outHeight <= 0 || camWidth <= 0 || camHeight <= 0) return null
  const margin = Math.max(6, Math.round(Math.min(outWidth, outHeight) * 0.028))
  const targetRatio = 4 / 3
  const maxW = Math.max(48, Math.min(Math.round(outWidth * 0.26), outWidth - margin * 2))
  const maxH = Math.max(36, Math.min(Math.round(outHeight * 0.34), outHeight - margin * 2))
  let dw = Math.min(maxW, Math.round(maxH * targetRatio))
  let dh = Math.round(dw / targetRatio)
  if (dh > maxH) {
    dh = maxH
    dw = Math.round(dh * targetRatio)
  }
  dw = Math.max(48, dw)
  dh = Math.max(36, dh)
  const dx = Math.max(0, outWidth - dw - margin)
  const dy = Math.max(0, outHeight - dh - margin)
  const radius = Math.max(4, Math.min(12, Math.round(Math.min(dw, dh) * 0.1)))

  const camRatio = camWidth / camHeight
  let sx = 0
  let sy = 0
  let sw = camWidth
  let sh = camHeight
  if (camRatio > targetRatio) {
    sw = camHeight * targetRatio
    sx = (camWidth - sw) / 2
  } else if (camRatio < targetRatio) {
    sh = camWidth / targetRatio
    sy = (camHeight - sh) / 2
  }
  return { dx, dy, dw, dh, radius, sx, sy, sw, sh }
}

function buildRoundedRectPath(x: number, y: number, w: number, h: number, r: number): Path2D | undefined {
  if (typeof Path2D === 'undefined') return undefined
  const path = new Path2D()
  const rad = Math.min(r, w / 2, h / 2)
  path.moveTo(x + rad, y)
  path.lineTo(x + w - rad, y)
  path.quadraticCurveTo(x + w, y, x + w, y + rad)
  path.lineTo(x + w, y + h - rad)
  path.quadraticCurveTo(x + w, y + h, x + w - rad, y + h)
  path.lineTo(x + rad, y + h)
  path.quadraticCurveTo(x, y + h, x, y + h - rad)
  path.lineTo(x, y + rad)
  path.quadraticCurveTo(x, y, x + rad, y)
  path.closePath()
  return path
}

function profile(width: number, height: number): VideoEncoderConfig {
  const scale = Math.min(1, limit / Math.max(width, height))
  const even = (n: number) => 2 * Math.max(1, Math.round((n * scale) / 2))
  return {
    codec,
    width: even(width),
    height: even(height),
    bitrate: 700000,
    framerate: fps,
    latencyMode: 'realtime',
    bitrateMode: 'constant',
  }
}

export interface CaptureMediaOptions {
  mic?: MediaStream
  micLive?: boolean
  camera?: MediaStream
}

export async function startCapture(
  canvas: HTMLCanvasElement,
  audio: MediaStream | undefined,
  send: (frame: MediaFrame) => void,
  failed: (message: string) => void,
  initial?: CaptureMediaOptions,
) {
  if (
    !globalThis.VideoEncoder ||
    !canvas.captureStream ||
    !(await VideoEncoder.isConfigSupported(profile(canvas.width, canvas.height))).supported
  )
    throw Error('Game streaming needs a browser with VP8 encoding.')

  let closed = false
  let source: HTMLVideoElement | undefined
  let encoder: VideoEncoder | undefined
  let mixer: AudioMixerTap | undefined
  let micStream: MediaStream | undefined = initial?.mic
  let micLive: boolean = initial?.micLive ?? true
  let cameraStream: MediaStream | undefined = initial?.camera
  let camVideo: HTMLVideoElement | undefined
  let compositeCanvas: HTMLCanvasElement | undefined
  let compositeCtx: CanvasRenderingContext2D | null = null
  let pipCacheKey = ''
  let pipLayout: PipLayout | null = null
  let pipPath: Path2D | undefined
  let forceKey = true
  const sequence = [0, 0, 0]

  function publish(kind: 1 | 2, chunk: EncodedVideoChunk | EncodedAudioChunk) {
    if (!source) return
    const seq = sequence[kind]++ >>> 0
    if (chunk.byteLength > (kind === 1 ? MAX_AUDIO_BYTES : MAX_VIDEO_BYTES)) {
      if (kind === 2) forceKey = true
      return
    }
    const bytes = new Uint8Array(chunk.byteLength)
    chunk.copyTo(bytes)
    send({ kind, seq, key: chunk.type === 'key', timestamp: Math.max(0, chunk.timestamp), bytes })
  }

  function syncAudio() {
    const needsMixer = Boolean(
      source &&
        ((audio && audio.getAudioTracks().length > 0) || (micStream && micStream.getAudioTracks().length > 0)),
    )
    if (!needsMixer) {
      mixer?.close()
      mixer = undefined
      return
    }
    if (!mixer) {
      mixer = createAudioMixerTap((chunk) => publish(1, chunk))
    }
    mixer.setGame(audio)
    mixer.setMic(micStream, micLive)
  }

  function detachCameraVideo() {
    if (!camVideo) return
    camVideo.pause()
    camVideo.srcObject = null
    camVideo = undefined
    pipCacheKey = ''
    pipLayout = null
    pipPath = undefined
  }

  function attachCameraVideo() {
    detachCameraVideo()
    if (!source || !cameraStream || !cameraStream.getVideoTracks().length) return
    const cam = (camVideo = document.createElement('video'))
    cam.muted = true
    cam.playsInline = true
    cam.srcObject = cameraStream
    void cam.play().catch(() => {})
  }

  function ensureComposite(outW: number, outH: number): CanvasRenderingContext2D | null {
    if (!compositeCanvas) {
      compositeCanvas = document.createElement('canvas')
      compositeCanvas.width = outW
      compositeCanvas.height = outH
      compositeCtx = compositeCanvas.getContext('2d', { alpha: false, desynchronized: true })
    } else if (compositeCanvas.width !== outW || compositeCanvas.height !== outH) {
      compositeCanvas.width = outW
      compositeCanvas.height = outH
      pipCacheKey = ''
    }
    return compositeCtx
  }

  function drawCompositeFrame(
    gameVideo: HTMLVideoElement,
    cam: HTMLVideoElement,
    outW: number,
    outH: number,
  ): HTMLCanvasElement | null {
    const ctx = ensureComposite(outW, outH)
    if (!ctx || !compositeCanvas) return null
    const key = `${outW}x${outH}:${cam.videoWidth}x${cam.videoHeight}`
    if (key !== pipCacheKey) {
      pipCacheKey = key
      pipLayout = computePipLayout(outW, outH, cam.videoWidth, cam.videoHeight)
      pipPath = pipLayout
        ? buildRoundedRectPath(pipLayout.dx, pipLayout.dy, pipLayout.dw, pipLayout.dh, pipLayout.radius)
        : undefined
    }
    ctx.drawImage(gameVideo, 0, 0, outW, outH)
    if (pipLayout) {
      ctx.save()
      if (pipPath) {
        ctx.clip(pipPath)
      } else {
        ctx.beginPath()
        ctx.rect(pipLayout.dx, pipLayout.dy, pipLayout.dw, pipLayout.dh)
        ctx.clip()
      }
      // Mirror horizontally like a selfie preview; GPU-accelerated single drawImage.
      ctx.translate(pipLayout.dx + pipLayout.dw, pipLayout.dy)
      ctx.scale(-1, 1)
      ctx.drawImage(
        cam,
        pipLayout.sx,
        pipLayout.sy,
        pipLayout.sw,
        pipLayout.sh,
        0,
        0,
        pipLayout.dw,
        pipLayout.dh,
      )
      ctx.restore()
      if (pipPath) {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)'
        ctx.lineWidth = 1.5
        ctx.stroke(pipPath)
      }
    }
    return compositeCanvas
  }

  function stop() {
    const stream = source?.srcObject as MediaStream | null
    if (source) {
      source.pause()
      source.srcObject = null
      source = undefined
    }
    stream?.getTracks().forEach((track) => track.stop())
    detachCameraVideo()
    compositeCanvas = undefined
    compositeCtx = null
    if (encoder && encoder.state !== 'closed') encoder.close()
    encoder = undefined
    mixer?.close()
    mixer = undefined
  }

  function start() {
    // Capture on paint: WebGL's default framebuffer may have been cleared by
    // the time a timer or an independent requestAnimationFrame reads it.
    const video = (source = document.createElement('video'))
    video.muted = video.playsInline = true
    function fail() {
      if (source !== video) return
      stop()
      failed('Game video capture stopped.')
    }
    let width = 0,
      height = 0,
      lastKey = -Infinity
    function capture(now: number) {
      if (source !== video || !encoder) return
      video.requestVideoFrameCallback(capture)
      if (!video.videoWidth || !video.videoHeight || encoder.encodeQueueSize >= 2) return
      try {
        const config = profile(video.videoWidth, video.videoHeight)
        if (width !== config.width || height !== config.height) {
          encoder.configure(config)
          width = config.width
          height = config.height
          forceKey = true
        }
        // Fast zero-overhead path when camera overlay is off: wrap game video directly.
        const camReady =
          camVideo &&
          camVideo.readyState >= 2 &&
          camVideo.videoWidth > 0 &&
          camVideo.videoHeight > 0
        const frameSource =
          camReady ? (drawCompositeFrame(video, camVideo!, config.width, config.height) ?? video) : video
        const frame = new VideoFrame(frameSource, { timestamp: Math.round(now * 1000) })
        const keyFrame = forceKey || now - lastKey >= 1000
        try {
          encoder.encode(frame, { keyFrame })
        } finally {
          frame.close()
        }
        if (keyFrame) lastKey = now
        forceKey = false
      } catch {
        fail()
      }
    }
    try {
      encoder = new VideoEncoder({ output: (chunk) => publish(2, chunk), error: fail })
      video.srcObject = canvas.captureStream(fps)
      video.requestVideoFrameCallback(capture)
      void video.play().catch(fail)
      attachCameraVideo()
      syncAudio()
    } catch {
      fail()
    }
  }

  return {
    setActive(active: boolean) {
      if (closed || active === !!source) return
      if (active) start()
      else stop()
    },
    keyframe() {
      forceKey = true
    },
    setAudio(stream: MediaStream | undefined) {
      if (closed || audio === stream) return
      audio = stream
      syncAudio()
    },
    setMic(stream: MediaStream | undefined, live?: boolean) {
      if (closed) return
      if (typeof live === 'boolean') micLive = live
      micStream = stream
      syncAudio()
    },
    setMicLive(live: boolean) {
      if (closed || micLive === live) return
      micLive = live
      mixer?.setMicLive(live)
    },
    setCamera(stream: MediaStream | undefined) {
      if (closed || cameraStream === stream) return
      cameraStream = stream
      if (source) {
        attachCameraVideo()
        if (!stream) {
          compositeCanvas = undefined
          compositeCtx = null
        }
        forceKey = true
      }
    },
    close() {
      closed = true
      audio = undefined
      micStream = undefined
      cameraStream = undefined
      stop()
    },
  }
}

// Inspect the uncompressed VP8 keyframe header before the browser allocates
// reference frames. A delta never carries dimensions and requires a prior key.
function validVideo({ bytes, key }: MediaFrame) {
  if (bytes.length < 3 || bytes.length > MAX_VIDEO_BYTES || key !== !(bytes[0] & 1)) return false
  if (!key) return true
  if (bytes.length < 10 || bytes[3] !== 0x9d || bytes[4] !== 1 || bytes[5] !== 0x2a) return false
  const width = bytes[6] | (bytes[7] << 8),
    height = bytes[8] | (bytes[9] << 8)
  return width > 0 && height > 0 && width <= limit && height <= limit
}

export async function startPlayback(
  canvas: HTMLCanvasElement,
  ready: () => void,
  failed: (message: string) => void,
) {
  const ctx = canvas.getContext('2d', { alpha: false })
  const config = { codec, optimizeForLatency: true }
  if (!ctx || !globalThis.VideoDecoder || !(await VideoDecoder.isConfigSupported(config)).supported)
    throw Error('Watching needs a browser with VP8 decoding.')

  const audio = gameAudio()
  let decoder: VideoDecoder | undefined
  let closed = false,
    rendered = false
  const last: (number | undefined)[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let offset = NaN
  const queue: { frame: MediaFrame; due: number }[] = []

  function render(frame: VideoFrame) {
    try {
      if (closed || frame.displayWidth > limit || frame.displayHeight > limit) return
      if (canvas.width !== frame.displayWidth) canvas.width = frame.displayWidth
      if (canvas.height !== frame.displayHeight) canvas.height = frame.displayHeight
      ctx!.drawImage(frame, 0, 0)
      if (!rendered) {
        rendered = true
        ready()
      }
    } catch {
      failed('Could not display game video.')
    } finally {
      frame.close()
    }
  }

  function reset() {
    if (decoder && decoder.state !== 'closed') decoder.close()
    decoder = undefined
  }

  function decode({ key, timestamp, bytes }: MediaFrame, gap: boolean) {
    if (decoder && (decoder.decodeQueueSize >= 4 || gap)) reset()
    if (!decoder && !key) return
    try {
      if (!decoder) {
        decoder = new VideoDecoder({ output: render, error: reset })
        decoder.configure(config)
      }
      decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp, data: bytes }))
    } catch {
      reset()
    }
  }

  function pump() {
    clearTimeout(timer)
    const now = performance.now()
    while (!closed && queue.length && queue[0].due <= now) {
      const { frame } = queue.shift()!
      const previous = last[frame.kind]
      // A late packet or retransmission must never rewind the decoder.
      const distance = previous === undefined ? 1 : (frame.seq - previous) | 0
      if (distance <= 0) continue
      last[frame.kind] = frame.seq
      if (frame.kind === 1) audio.decode(frame)
      else decode(frame, distance !== 1)
    }
    if (!closed && queue.length) timer = setTimeout(pump, Math.ceil(queue[0].due - now))
  }

  return {
    receive(frame: MediaFrame) {
      if (closed || !Number.isSafeInteger(frame.timestamp) || frame.timestamp < 0 || !frame.bytes.length)
        return
      if (frame.kind === 1 ? !audio.enabled || frame.bytes.length > MAX_AUDIO_BYTES : !validVideo(frame))
        return
      const previous = last[frame.kind]
      if (previous !== undefined && ((frame.seq - previous) | 0) <= 0) return
      // One clock for both tracks, in microseconds on the wire. Absorb short
      // reordering and bursts, then resync to live after a larger interruption.
      const now = performance.now(),
        ms = frame.timestamp / 1000
      if (!Number.isFinite(offset) || Math.abs(ms + offset - now) > 250) {
        queue.length = 0
        offset = now + 90 - ms
      }
      if (queue.length >= 16) queue.shift()
      const item = { frame, due: ms + offset }
      queue.push(item)
      queue.sort((a, b) => a.due - b.due || (a.frame.seq - b.frame.seq) | 0)
      if (queue[0] === item) pump()
    },
    setMuted(muted: boolean) {
      if (closed) return
      if (muted) audio.mute()
      else audio.unmute()
    },
    close() {
      closed = true
      clearTimeout(timer)
      queue.length = 0
      reset()
      audio.mute()
    },
  }
}
