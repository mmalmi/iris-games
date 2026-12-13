import { compileSynth } from './synth'
import type { SynthSource } from './ambience'
import workletURL from './synth-worklet.js?worker&url'

// Only the strongest nearby synth gets a voice. Ambient beds use ordinary Web Audio nodes.
export class SynthPlayer {
  private module?: Promise<void>
  private voice?: AudioWorkletNode
  private level: GainNode
  private pan: StereoPannerNode
  private active?: SynthSource
  private filter: BiquadFilterNode

  constructor(
    private readonly ctx: AudioContext,
    output: AudioNode,
  ) {
    this.level = ctx.createGain()
    this.level.gain.value = 0
    this.pan = ctx.createStereoPanner()
    this.filter = ctx.createBiquadFilter()
    this.filter.type = 'highpass'
    this.filter.frequency.value = 35
    this.filter.connect(this.level).connect(this.pan).connect(output)
  }

  update(source?: SynthSource) {
    const prior = this.active
    this.active = source
    if (
      source &&
      source.formula === prior?.formula &&
      source.id === prior.id &&
      source.trigger === prior.trigger
    ) {
      if (source.distance === prior.distance && source.pan === prior.pan && source.speed === prior.speed)
        return
      this.adjust(source)
      return
    }
    this.voice?.port.postMessage(null)
    this.voice = undefined
    if (source) void this.start(source).catch((e) => console.warn('Synth audio unavailable.', e))
  }

  private adjust(source: SynthSource) {
    this.level.gain.setTargetAtTime(source.gain * 0.075, this.ctx.currentTime, 0.04)
    this.pan.pan.setTargetAtTime(source.pan, this.ctx.currentTime, 0.06)
    this.voice?.port.postMessage([source.distance, source.speed])
  }

  private async start(source: SynthSource) {
    this.module ??= this.ctx.audioWorklet.addModule(workletURL)
    const [, program] = await Promise.all([this.module, WebAssembly.compile(compileSynth(source.formula))])
    const latest = this.active
    if (!latest || latest.id !== source.id || latest.formula !== source.formula || this.voice) return
    this.voice = new AudioWorkletNode(this.ctx, 'iris-synth', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: {
        program,
        distance: latest.distance,
        speed: latest.speed,
        rate: latest.trigger?.rate,
      },
    })
    this.voice.connect(this.filter)
    this.adjust(latest)
  }

  dispose() {
    this.update()
    this.pan.disconnect()
  }
}
