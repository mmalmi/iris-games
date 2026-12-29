// Stereo ring-buffered PCM stream processor with continuous linear resampling,
// adaptive jitter buffering, and soft underrun fade so audio stays smooth even
// when visual frames stall on slow GPUs or mobile browsers.
const RING_MASK = 32767
const RING_SIZE = RING_MASK + 1
const SCALE = 1 / 32768
const MIN_TARGET_SEC = 0.064
const MAX_TARGET_SEC = 0.22
const STEP_UP_SEC = 0.045
const STEP_DOWN_SEC = 0.015

class SandboxPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.ringL = new Float32Array(RING_SIZE)
    this.ringR = new Float32Array(RING_SIZE)
    this.xfL = new Float32Array(64)
    this.xfR = new Float32Array(64)
    this.readPos = 0
    this.writePos = 0
    this.frac = 0
    this.inRate = 22050
    this.primed = false
    this.recovering = false
    this.targetSec = MIN_TARGET_SEC
    this.underrunStreak = 0
    this.cleanFrames = 0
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
        this.targetSec = MIN_TARGET_SEC
        this.underrunStreak = 0
        this.cleanFrames = 0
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
        // Bound latency above our adaptive cushion: keep enough room for slow visual frames
        // while trimming excess backlog only well above `targetSec`.
        const maxSec = Math.max(0.28, this.targetSec + 0.14)
        const trimToSec = Math.max(0.085, this.targetSec + 0.025)
        const maxQueued = Math.min(RING_SIZE - 256, Math.max(2048, Math.round(this.inRate * maxSec)))
        const queued = this.writePos - this.readPos
        let dropFromNew = 0
        let xfCount = 0
        if (queued + frames > maxQueued) {
          const drop = queued + frames - Math.round(this.inRate * trimToSec)
          if (drop > 0) {
            const oldR = this.readPos
            xfCount = Math.min(64, queued)
            for (let i = 0; i < xfCount; i++) {
              const a = (oldR + i) & RING_MASK
              this.xfL[i] = this.ringL[a]
              this.xfR[i] = this.ringR[a]
            }
            const dropFromRing = Math.min(queued, drop)
            this.readPos = oldR + dropFromRing
            dropFromNew = Math.min(frames, drop - dropFromRing)
          }
        }

        const ringL = this.ringL
        const ringR = this.ringR
        let w = this.writePos
        for (let i = dropFromNew; i < frames; i++) {
          const idx = w & RING_MASK
          ringL[idx] = pcm[i * 2] * SCALE
          ringR[idx] = pcm[i * 2 + 1] * SCALE
          w++
        }
        this.writePos = w
        if (xfCount > 0) {
          const n = Math.min(xfCount, this.writePos - this.readPos)
          for (let i = 0; i < n; i++) {
            const t = (i + 1) / (n + 1)
            const b = (this.readPos + i) & RING_MASK
            ringL[b] = this.xfL[i] * (1 - t) + ringL[b] * t
            ringR[b] = this.xfR[i] * (1 - t) + ringR[b] * t
          }
        }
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

    // Prime to the adaptive jitter cushion: on an isolated single stall, resume quickly
    // (~28 ms, within 2 frames) to avoid a long gap; on repeated underruns, hold until the
    // expanded cushion (`110–220 ms`) fills so sustained visual/GPU stalls never chop audio.
    const primeSec =
      this.recovering && this.underrunStreak <= 1 ? 0.028 : this.targetSec
    const primeFrames = Math.max(256, Math.round(this.inRate * primeSec))
    if (!this.primed) {
      if (this.writePos - this.readPos < primeFrames) {
        outL.fill(0)
        if (outR !== outL) outR.fill(0)
        return true
      }
      this.primed = true
      this.recovering = false
      this.cleanFrames = 0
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
    let underran = false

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
      this.noteClean(n)
      return true
    }

    for (let i = 0; i < n; i++) {
      const avail = w - r
      if (avail <= 1) {
        underran = true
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

    if (underran) {
      this.primed = false
      this.recovering = true
      this.underrunStreak = Math.min(8, this.underrunStreak + 1)
      this.cleanFrames = 0
      this.targetSec = Math.min(MAX_TARGET_SEC, this.targetSec + STEP_UP_SEC)
    } else {
      this.noteClean(n)
    }

    this.readPos = r
    this.frac = frac
    this.fade = fade
    this.lastL = lastL
    this.lastR = lastR
    return true
  }

  noteClean(n) {
    if (this.targetSec <= MIN_TARGET_SEC && this.underrunStreak === 0) return
    this.cleanFrames += n
    if (this.cleanFrames >= sampleRate * 8) {
      this.cleanFrames = 0
      this.underrunStreak = Math.max(0, this.underrunStreak - 1)
      this.targetSec = Math.max(MIN_TARGET_SEC, this.targetSec - STEP_DOWN_SEC)
    }
  }
}

registerProcessor('sandbox-pcm-processor', SandboxPcmProcessor)
