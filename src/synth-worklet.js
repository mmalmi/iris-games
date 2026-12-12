// Fixed code on the audio thread. The compiler only emits straight-line math.
// Keep this hot path allocation-free and smooth changes in the listener's pose.
class Synth extends AudioWorkletProcessor {
  constructor({ processorOptions: { program, distance, speed, rate } }) {
    super()
    this.sample = new WebAssembly.Instance(program, { Math: { sin: Math.sin, cos: Math.cos } }).exports.sample
    this.t = this.volume = 0
    this.d = this.distance = distance
    this.v = this.speed = speed
    this.stop = false
    this.rate = rate ?? 1
    this.decay = rate ? Math.exp(-5 / sampleRate) : 1
    this.envelope = 1
    this.port.onmessage = ({ data }) => {
      if (!data) this.stop = true
      else [this.distance, this.speed] = data
    }
  }

  process(_, outputs) {
    const channel = outputs[0][0]
    for (let i = 0; i < channel.length; i++) {
      this.d += (this.distance - this.d) * 0.0007
      this.v += (this.speed - this.v) * 0.0007
      this.volume = Math.min(1, Math.max(0, this.volume + ((this.stop ? -1 : 1) * 100) / sampleRate))
      const x = this.sample(this.t, this.d, this.v)
      channel[i] = Number.isFinite(x) ? Math.min(1, Math.max(-1, x)) * this.volume * this.envelope : 0
      this.envelope *= this.decay
      this.t += this.rate / sampleRate
    }
    return this.envelope > 0.001 && (!this.stop || this.volume > 0)
  }
}
registerProcessor('iris-synth', Synth)
