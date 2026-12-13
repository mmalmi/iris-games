import type { SoundMix } from './ambience'
import { SynthPlayer } from './synth-player'
import { accent, impact, piano, layers, makeNoise, texture, tone, footfall, type Layer } from './synthesis'

function channel(ctx: AudioContext, kind: Layer, noise: AudioBuffer, output: AudioNode) {
  const level = ctx.createGain()
  const stereo = ctx.createStereoPanner()
  level.gain.value = 0
  level.connect(stereo).connect(output)
  const stop = texture(kind, level, noise)
  let timer: number | undefined
  function playAccent() {
    const delay = accent(kind, level, noise)
    if (delay) timer = window.setTimeout(playAccent, delay * 1000)
  }
  playAccent()
  let previousGain = 0,
    previousPan = 0
  return {
    update(gain: number, pan: number) {
      // Only schedule changes. Ordinary camera movement never restarts audio.
      if (gain !== previousGain) level.gain.setTargetAtTime(gain, ctx.currentTime, 0.13)
      if (pan !== previousPan) stereo.pan.setTargetAtTime(pan, ctx.currentTime, 0.085)
      previousGain = gain
      previousPan = pan
    },
    dispose() {
      window.clearTimeout(timer)
      stop()
      stereo.disconnect()
    },
  }
}

export class Sound {
  private audio?: AudioContext
  private output?: GainNode
  private tap?: MediaStreamAudioDestinationNode
  capture() {
    if (!this.tap && this.audio && this.output) {
      this.tap = this.audio.createMediaStreamDestination()
      this.output.connect(this.tap)
    }
    return this.tap?.stream
  }

  stopCapture() {
    if (!this.tap) return
    this.output?.disconnect(this.tap)
    for (const track of this.tap.stream.getTracks()) track.stop()
    this.tap = undefined
  }
  private synth?: SynthPlayer
  private noise?: AudioBuffer
  private cues?: GainNode
  private nextCue = 0
  private mix: SoundMix | null = null
  private hidden = false
  private tracks = new Map<Layer, ReturnType<typeof channel>>()
  private fading = new Map<Layer, number>()
  enabled = false

  setEnabled(enabled: boolean) {
    if (this.enabled === enabled) return
    if (!this.audio) {
      this.audio = new AudioContext()
      this.output = this.audio.createGain()
      this.output.connect(this.audio.destination)
      this.synth = new SynthPlayer(this.audio, this.output)
    }
    this.enabled = enabled
    this.sync()
  }

  setHidden(hidden: boolean) {
    if (this.hidden === hidden) return
    this.hidden = hidden
    this.sync()
  }

  private sync() {
    if (!this.audio) return
    if (!this.enabled || this.hidden) {
      this.silence()
      void this.audio.suspend()
      return
    }
    void this.audio.resume()
    this.cues = this.audio.createGain()
    this.cues.connect(this.output!)
    this.scene(this.mix)
  }

  scene(mix: SoundMix | null) {
    this.mix = mix
    const ctx = this.audio
    if (!ctx || !this.enabled || this.hidden) return
    this.synth?.update(mix?.synth)
    for (const kind of layers) {
      const target = mix?.[kind]
      let track = this.tracks.get(kind)
      if (target && target.gain > 0) {
        if (!track) {
          this.noise ??= makeNoise(ctx)
          track = channel(ctx, kind, this.noise, this.output!)
          this.tracks.set(kind, track)
        }
        if (this.fading.has(kind)) {
          window.clearTimeout(this.fading.get(kind))
          this.fading.delete(kind)
        }
        track.update(target.gain, target.pan)
      } else if (track && !this.fading.has(kind)) {
        // Keep the layer alive through a short fade so crossing a biome
        // boundary and coming right back doesn't duplicate or cut off a loop.
        const retiring = track
        retiring.update(0, 0)
        this.fading.set(
          kind,
          window.setTimeout(() => {
            retiring.dispose()
            this.tracks.delete(kind)
            this.fading.delete(kind)
          }, 1000),
        )
      }
    }
  }

  // Allow an instant eight-key chord, then limit repeated actions to ~16/s.
  private cue() {
    const out = this.cues
    if (!out) return
    const t = out.context.currentTime
    if (this.nextCue > t + 0.45) return
    this.nextCue = Math.max(t, this.nextCue) + 0.06
    return out
  }

  chime(...notes: number[]) {
    const out = this.cue()
    if (!out) return
    const now = out.context.currentTime
    notes.slice(0, 6).forEach((frequency, index) => {
      tone(out, now + 0.088 * index, frequency, 0.081, 0.7)
    })
  }

  jump() {
    const out = this.cue()
    if (!out) return
    const t = out.context.currentTime
    tone(out, t, 300, 0.063, 0.28, 730, 0.04)
    tone(out, t + 0.035, 605, 0.02, 0.21, 1480, 0.035)
  }

  piano(key: number) {
    const out = this.cue()
    if (out) piano(out, key)
  }

  bark(pan: number) {
    const out = this.cue()
    if (out) impact('bark', out, pan, (this.noise ??= makeNoise(out.context)))
  }

  knock(pan: number) {
    const out = this.cue()
    if (out) impact('knock', out, pan, (this.noise ??= makeNoise(out.context)))
  }

  footstep(speed: number, landing: boolean) {
    const out = this.cue()
    if (out) footfall(out, (this.noise ??= makeNoise(out.context)), speed, landing)
  }

  private silence() {
    this.synth?.update(undefined)
    for (const timer of this.fading.values()) window.clearTimeout(timer)
    this.fading.clear()
    for (const track of this.tracks.values()) track.dispose()
    this.tracks.clear()
    this.cues?.disconnect()
    this.cues = undefined
    this.nextCue = 0
  }

  dispose() {
    this.stopCapture()
    this.silence()
    this.synth?.dispose()
    void this.audio?.close()
    this.enabled = false
    this.noise = this.audio = this.synth = undefined
    this.mix = null
  }
}
