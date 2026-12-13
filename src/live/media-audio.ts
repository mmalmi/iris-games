import { MAX_AUDIO_BYTES, type MediaFrame } from '@iris/calls/protocolV3'

const opus = { codec: 'opus', sampleRate: 48000, numberOfChannels: 1 }

// This branch owns only its tap and context. The game keeps its own audio
// graph and source track when a viewer leaves or streaming is switched off.
export function audioTap(stream: MediaStream, output: (chunk: EncodedAudioChunk) => void) {
  let context: AudioContext | undefined
  let node: AudioWorkletNode | undefined
  let encoder: AudioEncoder | undefined
  let closed = false

  function close() {
    if (closed) return
    closed = true
    node?.port.close()
    node?.disconnect()
    if (encoder && encoder.state !== 'closed') encoder.close()
    void context?.close()
  }

  async function connect() {
    const config = { ...opus, bitrate: 48000 }
    if (!globalThis.AudioEncoder || !(await AudioEncoder.isConfigSupported(config)).supported || closed)
      return
    const { default: url } = await import('./media-pcm.js?worker&url')
    if (closed) return
    const ctx = (context = new AudioContext({ sampleRate: opus.sampleRate }))
    await ctx.audioWorklet.addModule(url)
    if (closed) return
    encoder = new AudioEncoder({ output, error: close })
    encoder.configure(config)
    const tap = (node = new AudioWorkletNode(ctx, 'game-samples', {
      channelCount: 1,
      channelCountMode: 'explicit',
      numberOfOutputs: 0,
    }))
    tap.port.onmessage = ({ data: { pcm, at } }) => {
      if (closed || !encoder) return
      tap.port.postMessage(null)
      const age = ctx.currentTime - at
      if (age > 0.1 || encoder.encodeQueueSize >= 4) return
      const samples = new AudioData({
        format: 'f32',
        sampleRate: opus.sampleRate,
        numberOfChannels: 1,
        numberOfFrames: pcm.length,
        data: pcm,
        timestamp: Math.round((performance.now() - age * 1000 - 20) * 1000),
      })
      try {
        encoder.encode(samples)
      } catch {
        close()
      } finally {
        samples.close()
      }
    }
    ctx.createMediaStreamSource(stream).connect(tap)
    await ctx.resume()
  }

  void connect().catch(close)
  return close
}

export function gameAudio() {
  let context: AudioContext | undefined
  let decoder: AudioDecoder | undefined
  let next = 0
  function mute() {
    if (decoder && decoder.state !== 'closed') decoder.close()
    decoder = undefined
    void context?.close()
    context = undefined
    next = 0
  }
  function play(frame: AudioData) {
    try {
      if (!context || context.state !== 'running' || frame.numberOfFrames > 5760) return
      const now = context.currentTime
      if (next > now + 0.15) return
      const buffer = context.createBuffer(1, frame.numberOfFrames, frame.sampleRate)
      frame.copyTo(buffer.getChannelData(0), { planeIndex: 0, format: 'f32-planar' })
      const source = context.createBufferSource()
      source.buffer = buffer
      source.connect(context.destination)
      next = next < now ? now + 0.025 : next
      source.start(next)
      next += buffer.duration
    } finally {
      frame.close()
    }
  }
  return {
    mute,
    unmute() {
      if (!globalThis.AudioDecoder || !globalThis.AudioContext) return
      try {
        context ??= new AudioContext({ sampleRate: opus.sampleRate })
        void context.resume().catch(mute)
      } catch {
        mute()
      }
    },
    get enabled() {
      return !!context
    },
    decode({ bytes, timestamp }: MediaFrame) {
      if (!context || bytes.length > MAX_AUDIO_BYTES) return
      try {
        if (!decoder || decoder.state === 'closed') {
          decoder = new AudioDecoder({
            output: play,
            error: () => {
              decoder = undefined
            },
          })
          decoder.configure(opus)
        }
        if (decoder.decodeQueueSize < 6)
          decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp, data: bytes }))
      } catch {
        mute()
      }
    },
  }
}
