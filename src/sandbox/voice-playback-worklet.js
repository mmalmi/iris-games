// Multi-speaker zero-allocation voice playback mixer (up to 8 concurrent speakers).
// Runs entirely on the Web Audio render thread with adaptive per-speaker jitter ring
// buffers, micro fade-out/fade-in de-click ramps, and soft clipping.
const MAX_SLOTS = 8
const RING_SIZE = 32768 // power of 2 (~682ms @ 48kHz)
const RING_MASK = RING_SIZE - 1
const MIN_PREBUFFER_SAMPLES = 2880 // 60ms base jitter floor @ 48kHz (40ms cushion for 20ms frames)
const EXTRA_JITTER_HEADROOM = 1920 // +40ms headroom beyond frame duration (80ms base for 40ms frames)
const MAX_ADAPTIVE_EXTRA = 3840 // up to +80ms extra jitter cushion (140-160ms max target)
const ADAPTIVE_STEP_SAMPLES = 960 // +20ms bump on mid-speech underrun
const CLEAN_RELAX_SAMPLES = 192000 // 4s glitch-free playback relaxes adaptive cushion by 10ms
const RELAX_STEP_SAMPLES = 480
const MAX_LAG_EXTRA_SAMPLES = 3840 // allow +80ms burst headroom above target before trimming
const SPEECH_GAP_SAMPLES = 24000 // 500ms silence counts as sentence pause, not jitter underrun
const FADE_OUT_SAMPLES = 144 // 3ms smooth ramp to zero on underrun
const FADE_IN_SAMPLES = 96 // 2ms smooth ramp from zero when recovering from underrun

function slotTargetPrebuffer(slot) {
  const base = Math.max(MIN_PREBUFFER_SAMPLES, slot.lastFrameSamples + EXTRA_JITTER_HEADROOM)
  return Math.min(RING_SIZE >> 1, base + slot.adaptiveExtra)
}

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
      lastFrameSamples: 960,
      adaptiveExtra: 0,
      cleanSamples: 0,
      silentSamples: SPEECH_GAP_SAMPLES + 1,
      holdSamples: 0,
      lastSample: 0,
      fadeOutRem: 0,
      fadeInRem: 0,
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
        slot.lastFrameSamples = 960
        slot.adaptiveExtra = 0
        slot.cleanSamples = 0
        slot.silentSamples = SPEECH_GAP_SAMPLES + 1
        slot.holdSamples = 0
        slot.lastSample = 0
        slot.fadeOutRem = 0
        slot.fadeInRem = 0
        return
      }
      const pcm = data.pcm
      if (!pcm || !pcm.length) return
      if (pcm.length >= 480 && pcm.length <= 5760) {
        slot.lastFrameSamples = pcm.length
      }
      // If a speaker ran dry and another packet arrived within 500ms, that was a mid-speech
      // jitter underrun rather than an intentional pause: grow the jitter cushion cleanly.
      if (!slot.primed && slot.count === 0) {
        if (slot.silentSamples > 0 && slot.silentSamples <= SPEECH_GAP_SAMPLES) {
          slot.adaptiveExtra = Math.min(MAX_ADAPTIVE_EXTRA, slot.adaptiveExtra + ADAPTIVE_STEP_SAMPLES)
          slot.cleanSamples = 0
          slot.fadeInRem = FADE_IN_SAMPLES
        } else {
          // Fresh utterance after a real silence pause: relax extra latency halfway back.
          slot.adaptiveExtra = Math.max(0, slot.adaptiveExtra - ADAPTIVE_STEP_SAMPLES)
          slot.fadeInRem = FADE_IN_SAMPLES
        }
      }
      slot.silentSamples = 0

      const target = slotTargetPrebuffer(slot)
      const maxBuffered = Math.min(RING_SIZE - pcm.length, target + MAX_LAG_EXTRA_SAMPLES)
      // Drop oldest buffered audio if this speaker fell behind the latency ceiling.
      if (slot.count + pcm.length > maxBuffered) {
        const drop = slot.count + pcm.length - target
        const actualDrop = Math.min(slot.count, Math.max(0, drop))
        slot.read = (slot.read + actualDrop) & RING_MASK
        slot.count -= actualDrop
      }
      const toWrite = Math.min(pcm.length, RING_SIZE - slot.count)
      for (let i = 0; i < toWrite; i++) {
        slot.ring[slot.write] = pcm[i]
        slot.write = (slot.write + 1) & RING_MASK
      }
      slot.count += toWrite
      if (!slot.primed && slot.count >= target) {
        slot.primed = true
        slot.holdSamples = 0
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
      if (!slot.primed) {
        if (slot.fadeOutRem > 0) {
          activeCount++
          const n = Math.min(out.length, slot.fadeOutRem)
          for (let i = 0; i < n; i++) {
            const gain = (slot.fadeOutRem - 1) / FADE_OUT_SAMPLES
            out[i] += slot.lastSample * gain
            slot.fadeOutRem--
          }
          if (slot.fadeOutRem === 0) slot.lastSample = 0
        }
        if (slot.count === 0) {
          slot.holdSamples = 0
          if (slot.silentSamples <= SPEECH_GAP_SAMPLES) {
            slot.silentSamples += out.length
          }
          continue
        }
        slot.holdSamples += out.length
        if (slot.holdSamples >= slotTargetPrebuffer(slot) + 960) {
          slot.primed = true
          slot.holdSamples = 0
        } else {
          continue
        }
      }
      if (slot.count === 0) {
        slot.primed = false
        slot.fadeOutRem = Math.abs(slot.lastSample) > 1e-4 ? FADE_OUT_SAMPLES : 0
        slot.silentSamples += out.length
        continue
      }
      activeCount++
      const n = Math.min(out.length, slot.count)
      for (let i = 0; i < n; i++) {
        let sample = slot.ring[slot.read]
        slot.read = (slot.read + 1) & RING_MASK
        if (slot.fadeInRem > 0) {
          const gain = 1 - slot.fadeInRem / FADE_IN_SAMPLES
          sample *= gain
          slot.fadeInRem--
        }
        out[i] += sample
        slot.lastSample = sample
      }
      slot.count -= n
      if (slot.count === 0) {
        slot.primed = false
        const tail = out.length - n
        if (Math.abs(slot.lastSample) > 1e-4) {
          slot.fadeOutRem = FADE_OUT_SAMPLES
          const fn = Math.min(tail, slot.fadeOutRem)
          for (let i = 0; i < fn; i++) {
            const gain = (slot.fadeOutRem - 1) / FADE_OUT_SAMPLES
            out[n + i] += slot.lastSample * gain
            slot.fadeOutRem--
          }
          if (slot.fadeOutRem === 0) slot.lastSample = 0
        }
        slot.silentSamples += tail
      } else {
        slot.cleanSamples += n
        if (slot.adaptiveExtra > 0 && slot.cleanSamples >= CLEAN_RELAX_SAMPLES) {
          slot.cleanSamples = 0
          slot.adaptiveExtra = Math.max(0, slot.adaptiveExtra - RELAX_STEP_SAMPLES)
        }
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
