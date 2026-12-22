// Stereo ring-buffered PCM stream processor with continuous linear resampling
// and soft underrun fade so mobile browsers never click at frame boundaries.
const RING_MASK = 32767
const RING_SIZE = RING_MASK + 1
const SCALE = 1 / 32768

class SandboxPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.ringL = new Float32Array(RING_SIZE)
    this.ringR = new Float32Array(RING_SIZE)
    this.readPos = 0
    this.writePos = 0
    this.frac = 0
    this.inRate = 22050
    this.primed = false
    this.recovering = false
    this.lastL = 0
    this.lastR = 0
    this.fade = 0
    this.port.onmessage = ({ data }) => {
      if (!data) return
      if (data.reset) {
        this.readPos = this.writePos = 0
        this.frac = 0
        this.primed = false
        this.recovering = false
        this.fade = 0
        return
      }
      const buf = data.buf
      const rate = data.rate | 0
      if (!buf) return
      if (rate < 8000 || rate > 48000) {
        if (buf instanceof ArrayBuffer && buf.byteLength > 0) this.port.postMessage({ recycle: buf }, [buf])
        return
      }
      if (rate !== this.inRate) {
        this.inRate = rate
        this.frac = 0
      }
      const pcm = new Int16Array(buf)
      const frames = pcm.length >> 1
      if (frames > 0) {
        // Bound latency: keep at most ~220 ms queued so audio never drifts behind video,
        // while trimming above the 52 ms prime headroom so spikes never starve playback.
        const maxQueued = Math.min(RING_SIZE - 256, Math.max(2048, Math.round(this.inRate * 0.22)))
        const queued = this.writePos - this.readPos
        if (queued + frames > maxQueued) {
          const drop = queued + frames - Math.round(this.inRate * 0.068)
          if (drop > 0) this.readPos = Math.min(this.writePos, this.readPos + drop)
        }

        const ringL = this.ringL
        const ringR = this.ringR
        let w = this.writePos
        for (let i = 0; i < frames; i++) {
          const idx = w & RING_MASK
          ringL[idx] = pcm[i * 2] * SCALE
          ringR[idx] = pcm[i * 2 + 1] * SCALE
          w++
        }
        this.writePos = w
      }
      if (buf instanceof ArrayBuffer && buf.byteLength > 0) {
        this.port.postMessage({ recycle: buf }, [buf])
      }
    }
  }

  process(_inputs, outputs) {
    const out = outputs[0]
    if (!out || out.length === 0) return true
    const outL = out[0]
    const outR = out[1] || outL
    const n = outL.length

    // Prime with ~52 ms (~3 frames at 60 Hz) to ride through single-frame mesh upload spikes
    // without underrun; after any extreme OS stall, recover after ~20 ms instead of a long silence.
    const primeFrames = Math.max(
      256,
      Math.round(this.inRate * (this.recovering ? 0.020 : 0.052)),
    )
    if (!this.primed) {
      if (this.writePos - this.readPos < primeFrames) {
        outL.fill(0)
        if (outR !== outL) outR.fill(0)
        return true
      }
      this.primed = true
      this.recovering = false
    }

    const step = this.inRate / sampleRate
    const ringL = this.ringL
    const ringR = this.ringR
    let r = this.readPos
    let frac = this.frac
    const w = this.writePos
    let fade = this.fade
    let lastL = this.lastL
    let lastR = this.lastR

    // Direct 1:1 copy fast path when input matches output AudioContext sample rate.
    if (this.inRate === sampleRate && frac === 0 && fade >= 1 && w - r >= n) {
      if (outR !== outL) {
        for (let i = 0; i < n; i++) {
          const idx = (r + i) & RING_MASK
          outL[i] = ringL[idx]
          outR[i] = ringR[idx]
        }
      } else {
        for (let i = 0; i < n; i++) {
          outL[i] = ringL[(r + i) & RING_MASK]
        }
      }
      r += n
      const prev = (r - 1) & RING_MASK
      this.readPos = r
      this.lastL = ringL[prev]
      this.lastR = ringR[prev]
      return true
    }

    for (let i = 0; i < n; i++) {
      const avail = w - r
      if (avail <= 1) {
        this.primed = false
        this.recovering = true
        fade *= 0.92
        lastL *= 0.92
        lastR *= 0.92
        outL[i] = lastL
        if (outR !== outL) outR[i] = lastR
        continue
      }
      const i0 = r & RING_MASK
      const i1 = (r + 1) & RING_MASK
      let l = ringL[i0] + (ringL[i1] - ringL[i0]) * frac
      let rr = ringR[i0] + (ringR[i1] - ringR[i0]) * frac
      if (fade < 1) {
        fade = Math.min(1, fade + 1 / 64)
        l *= fade
        rr *= fade
      }
      outL[i] = l
      if (outR !== outL) outR[i] = rr
      lastL = l
      lastR = rr
      frac += step
      const adv = Math.floor(frac)
      if (adv > 0) {
        r += adv
        frac -= adv
      }
    }

    this.readPos = r
    this.frac = frac
    this.fade = fade
    this.lastL = lastL
    this.lastR = lastR
    return true
  }
}

registerProcessor('sandbox-pcm-processor', SandboxPcmProcessor)
