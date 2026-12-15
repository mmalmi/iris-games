// The input node downmixes to mono. Transfer one Opus packet's worth of PCM
// (960 samples = 20 ms at 48 kHz) at a time with credit backpressure and
// zero-allocation RMS energy so callers can run VAD/PTT without extra copies.
class GameSamples extends AudioWorkletProcessor {
  constructor() {
    super()
    this.pcm = new Float32Array(960)
    this.used = 0
    this.sumSq = 0
    this.pending = 0
    this.alive = true
    this.port.onmessage = ({ data }) => {
      if (data === 'close') {
        this.alive = false
        return
      }
      if (this.pending > 0) this.pending--
    }
  }

  process(inputs) {
    if (!this.alive) return false
    const channel = inputs[0]?.[0]
    if (!channel) return true
    for (let i = 0; i < channel.length; i++) {
      const sample = channel[i]
      this.pcm[this.used++] = sample
      this.sumSq += sample * sample
      if (this.used === this.pcm.length) {
        if (this.pending < 5) {
          const rms = Math.sqrt(this.sumSq / this.pcm.length)
          this.port.postMessage(
            { pcm: this.pcm, at: currentTime + (i + 1) / sampleRate, rms },
            [this.pcm.buffer],
          )
          this.pending++
          this.pcm = new Float32Array(960)
        }
        this.used = 0
        this.sumSq = 0
      }
    }
    return this.alive
  }
}
registerProcessor('game-samples', GameSamples)
