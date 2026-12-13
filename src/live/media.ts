import { MAX_AUDIO_BYTES, MAX_VIDEO_BYTES, type MediaFrame } from '@iris/calls/protocolV3'
import { audioTap, gameAudio } from './media-audio.ts'

const limit = 640
const fps = 20
const codec = 'vp8'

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

export async function startCapture(
  canvas: HTMLCanvasElement,
  audio: MediaStream | undefined,
  send: (frame: MediaFrame) => void,
  failed: (message: string) => void,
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
  let detach: (() => void) | undefined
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

  function sound() {
    detach?.()
    detach =
      source && audio?.getAudioTracks().length ? audioTap(audio, (chunk) => publish(1, chunk)) : undefined
  }

  function stop() {
    const stream = source?.srcObject as MediaStream | null
    if (source) {
      source.pause()
      source.srcObject = null
      source = undefined
    }
    stream?.getTracks().forEach((track) => track.stop())
    if (encoder && encoder.state !== 'closed') encoder.close()
    encoder = undefined
    sound()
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
        const frame = new VideoFrame(video, { timestamp: Math.round(now * 1000) })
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
      sound()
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
      sound()
    },
    close() {
      closed = true
      audio = undefined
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
