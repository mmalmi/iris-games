// Multi-speaker zero-allocation voice playback mixer (up to 8 concurrent speakers).
// Runs entirely on the Web Audio render thread with per-speaker jitter ring buffers
// and soft clipping, avoiding per-frame AudioBuffer/AudioBufferSourceNode GC churn.
const MAX_SLOTS = 8
const RING_SIZE = 16384 // power of 2 (~341ms @ 48kHz)
const RING_MASK = RING_SIZE - 1
const PREBUFFER_SAMPLES = 1440 // 30ms jitter target @ 48kHz
const MAX_BUFFERED_SAMPLES = 8640 // 180ms max lag clamp @ 48kHz

class VoiceMixerProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.alive = true
    this.slots = Array.from({ length: MAX_SLOTS }, () => ({
      ring: new Float32Array(RING_SIZE),
      read: 0,
      write: 0,
      count: 0,
      primed: false,
    }))

    this.port.onmessage = ({ data }) => {
      if (data === 'close') {
        this.alive = false
        return
      }
      if (!data || typeof data.slot !== 'number') return
      const slot = this.slots[data.slot]
      if (!slot) return
      if (data.reset) {
        slot.read = 0
        slot.write = 0
        slot.count = 0
        slot.primed = false
        return
      }
      const pcm = data.pcm
      if (!pcm || !pcm.length) return
      // Drop oldest buffered audio if this speaker fell behind the latency ceiling.
      if (slot.count + pcm.length > MAX_BUFFERED_SAMPLES) {
        const drop = slot.count + pcm.length - PREBUFFER_SAMPLES
        const actualDrop = Math.min(slot.count, Math.max(0, drop))
        slot.read = (slot.read + actualDrop) & RING_MASK
        slot.count -= actualDrop
      }
      for (let i = 0; i < pcm.length; i++) {
        slot.ring[slot.write] = pcm[i]
        slot.write = (slot.write + 1) & RING_MASK
      }
      slot.count = Math.min(RING_SIZE, slot.count + pcm.length)
      if (!slot.primed && slot.count >= PREBUFFER_SAMPLES) {
        slot.primed = true
      }
    }
  }

  process(_inputs, outputs) {
    if (!this.alive) return false
    const out = outputs[0]?.[0]
    if (!out) return true
    out.fill(0)
    let activeCount = 0
    for (let s = 0; s < MAX_SLOTS; s++) {
      const slot = this.slots[s]
      if (!slot.primed || slot.count === 0) continue
      activeCount++
      const n = Math.min(out.length, slot.count)
      for (let i = 0; i < n; i++) {
        out[i] += slot.ring[slot.read]
        slot.read = (slot.read + 1) & RING_MASK
      }
      slot.count -= n
      if (slot.count === 0) {
        slot.primed = false
      }
    }
    // Soft-clip only when multiple speakers overlap past +/-0.85 to avoid harsh digital clipping.
    if (activeCount > 1) {
      for (let i = 0; i < out.length; i++) {
        const x = out[i]
        if (x > 0.85 || x < -0.85) {
          out[i] = Math.tanh(x)
        }
      }
    }
    return this.alive
  }
}

registerProcessor('voice-mixer', VoiceMixerProcessor)
