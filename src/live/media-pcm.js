// The input node downmixes to mono. Transfer one Opus packet's worth of PCM
// at a time, with a credit limit so a stalled game can't queue seconds of sound.
class GameSamples extends AudioWorkletProcessor {
  constructor() {
    super()
    this.pcm = new Float32Array(960)
    this.used = 0
    this.pending = 0
    this.port.onmessage = () => this.pending--
  }

  process(inputs) {
    const channel = inputs[0][0]
    if (!channel) return false
    for (let i = 0; i < channel.length; i++) {
      this.pcm[this.used++] = channel[i]
      if (this.used === this.pcm.length) {
        if (this.pending < 5) {
          this.port.postMessage({ pcm: this.pcm, at: currentTime + (i + 1) / sampleRate }, [this.pcm.buffer])
          this.pending++
          this.pcm = new Float32Array(960)
        }
        this.used = 0
      }
    }
    return false
  }
}
registerProcessor('game-samples', GameSamples)
