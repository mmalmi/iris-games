import { MAX_AUDIO_BYTES, type MediaFrame } from '@iris/calls/protocolV3'

const opus = { codec: 'opus', sampleRate: 48000, numberOfChannels: 1 }

export interface AudioMixerTap {
  setGame(stream: MediaStream | undefined): void
  setMic(stream: MediaStream | undefined, live?: boolean): void
  setMicLive(live: boolean): void
  close(): void
}

function hasAudioTrack(stream: MediaStream | undefined): stream is MediaStream {
  return Boolean(stream && stream.getAudioTracks().length > 0)
}

/**
 * Dynamic single-context Opus mixer for streaming game audio + opt-in microphone.
 * Keeps one AudioContext, AudioWorkletNode, and AudioEncoder across source toggles
 * and gates the mic via a smooth GainNode ramp for click-free push-to-talk.
 * Never stops caller-owned MediaStream tracks.
 */
export function createAudioMixerTap(
  output: (chunk: EncodedAudioChunk) => void,
  options?: { bitrate?: number; onRms?: (rms: number) => void },
): AudioMixerTap {
  const bitrate = options?.bitrate ?? 48000
  let context: AudioContext | undefined
  let node: AudioWorkletNode | undefined
  let sink: GainNode | undefined
  let encoder: AudioEncoder | undefined
  let gameStream: MediaStream | undefined
  let micStream: MediaStream | undefined
  let gameSource: MediaStreamAudioSourceNode | undefined
  let gameGain: GainNode | undefined
  let micSource: MediaStreamAudioSourceNode | undefined
  let micGain: GainNode | undefined
  let micLive = true
  let starting = false
  let closed = false

  function updateGains() {
    if (!context) return
    const now = context.currentTime
    const micActive = Boolean(micSource && micLive)
    if (micGain) {
      micGain.gain.cancelScheduledValues(now)
      micGain.gain.setTargetAtTime(micActive ? 1 : 0, now, 0.008)
    }
    if (gameGain) {
      gameGain.gain.cancelScheduledValues(now)
      // Give mic headroom when mixed with game sound so combined peaks don't clip.
      gameGain.gain.setTargetAtTime(micActive ? 0.78 : 1, now, 0.015)
    }
  }

  function disconnectGame() {
    try {
      gameSource?.disconnect()
    } catch {
      /* ignore */
    }
    try {
      gameGain?.disconnect()
    } catch {
      /* ignore */
    }
    gameSource = undefined
    gameGain = undefined
  }

  function disconnectMic() {
    try {
      micSource?.disconnect()
    } catch {
      /* ignore */
    }
    try {
      micGain?.disconnect()
    } catch {
      /* ignore */
    }
    micSource = undefined
    micGain = undefined
  }

  function syncNodes() {
    if (closed || !context || !node) return
    if (hasAudioTrack(gameStream)) {
      if (!gameSource) {
        try {
          gameSource = context.createMediaStreamSource(gameStream)
          gameGain = context.createGain()
          gameSource.connect(gameGain)
          gameGain.connect(node)
        } catch {
          disconnectGame()
        }
      }
    } else if (gameSource) {
      disconnectGame()
    }

    if (hasAudioTrack(micStream)) {
      if (!micSource) {
        try {
          micSource = context.createMediaStreamSource(micStream)
          micGain = context.createGain()
          micGain.gain.value = micLive ? 1 : 0
          micSource.connect(micGain)
          micGain.connect(node)
        } catch {
          disconnectMic()
        }
      }
    } else if (micSource) {
      disconnectMic()
    }

    updateGains()
    if ((gameSource || micSource) && context.state === 'suspended') {
      void context.resume().catch(() => {})
    }
  }

  function teardown() {
    disconnectGame()
    disconnectMic()
    try {
      node?.port.postMessage('close')
    } catch {
      /* ignore */
    }
    node?.port.close()
    node?.disconnect()
    node = undefined
    try {
      sink?.disconnect()
    } catch {
      /* ignore */
    }
    sink = undefined
    if (encoder && encoder.state !== 'closed') encoder.close()
    encoder = undefined
    const ctx = context
    context = undefined
    void ctx?.close().catch(() => {})
  }

  function close() {
    if (closed) return
    closed = true
    gameStream = undefined
    micStream = undefined
    teardown()
  }

  async function ensureStarted() {
    if (closed || starting || context) return
    if (!hasAudioTrack(gameStream) && !hasAudioTrack(micStream)) return
    starting = true
    try {
      const config = { ...opus, bitrate }
      if (!globalThis.AudioEncoder || !(await AudioEncoder.isConfigSupported(config)).supported || closed) {
        return
      }
      const { default: url } = await import('./media-pcm.js?worker&url')
      if (closed) return
      const ctx = (context = new AudioContext({ sampleRate: opus.sampleRate }))
      await ctx.audioWorklet.addModule(url)
      if (closed) {
        teardown()
        return
      }
      encoder = new AudioEncoder({ output, error: teardown })
      encoder.configure(config)
      const tap = (node = new AudioWorkletNode(ctx, 'game-samples', {
        channelCount: 1,
        channelCountMode: 'explicit',
        numberOfOutputs: 1,
        outputChannelCount: [1],
      }))
      sink = ctx.createGain()
      sink.gain.value = 0
      tap.connect(sink)
      sink.connect(ctx.destination)
      tap.port.onmessage = ({ data: { pcm, at, rms } }) => {
        if (closed || !encoder || !context) return
        tap.port.postMessage(null)
        if (typeof rms === 'number') options?.onRms?.(rms)
        if (!gameSource && (!micSource || !micLive)) return
        const age = context.currentTime - at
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
          teardown()
        } finally {
          samples.close()
        }
      }
      syncNodes()
      await ctx.resume()
    } catch {
      teardown()
    } finally {
      starting = false
    }
  }

  return {
    setGame(stream: MediaStream | undefined) {
      if (closed || gameStream === stream) return
      gameStream = stream
      if (gameSource) disconnectGame()
      if (context && node) syncNodes()
      else if (hasAudioTrack(stream)) void ensureStarted()
    },
    setMic(stream: MediaStream | undefined, live?: boolean) {
      if (closed) return
      if (typeof live === 'boolean') micLive = live
      if (micStream !== stream) {
        micStream = stream
        if (micSource) disconnectMic()
      }
      if (context && node) syncNodes()
      else if (hasAudioTrack(stream)) void ensureStarted()
    },
    setMicLive(live: boolean) {
      if (closed || micLive === live) return
      micLive = live
      updateGains()
    },
    close,
  }
}

// This branch owns only its tap and context. The game keeps its own audio
// graph and source track when a viewer leaves or streaming is switched off.
export function audioTap(stream: MediaStream, output: (chunk: EncodedAudioChunk) => void) {
  const mixer = createAudioMixerTap(output)
  mixer.setGame(stream)
  return () => mixer.close()
}

export function gameAudio() {
  let context: AudioContext | undefined
  let decoder: AudioDecoder | undefined
  let next = 0
  function mute() {
    if (decoder && decoder.state !== 'closed') decoder.close()
    decoder = undefined
    void context?.close().catch(() => {})
    context = undefined
    next = 0
  }
  function play(frame: AudioData) {
    try {
      if (!context || context.state !== 'running' || frame.numberOfFrames > 5760) return
      const now = context.currentTime
      if (next > now + 0.22) return
      const buffer = context.createBuffer(1, frame.numberOfFrames, frame.sampleRate)
      frame.copyTo(buffer.getChannelData(0), { planeIndex: 0, format: 'f32-planar' })
      const source = context.createBufferSource()
      source.buffer = buffer
      source.connect(context.destination)
      next = next < now ? now + 0.06 : next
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
