export class Sound {
  private audio?: AudioContext
  enabled = false
  toggle() {
    this.audio ??= new AudioContext()
    this.enabled = !this.enabled
    if (this.enabled) {
      void this.audio.resume()
      this.chime(392, 494, 587)
    } else void this.audio.suspend()
    return this.enabled
  }
  chime(...notes: number[]) {
    const ctx = this.audio
    if (!ctx || !this.enabled) return
    notes.forEach((f, i) => {
      const t = ctx.currentTime + i * 0.088
      const o = ctx.createOscillator(),
        gain = ctx.createGain()
      o.frequency.value = f
      gain.gain.setValueAtTime(0.0001, t)
      gain.gain.exponentialRampToValueAtTime(0.095, t + 0.019)
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.56)
      o.connect(gain)
      gain.connect(ctx.destination)
      o.start(t)
      o.stop(t + 0.6)
    })
  }
  dispose() {
    void this.audio?.close()
  }
}
