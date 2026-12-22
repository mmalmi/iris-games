import { appAssetPath } from '../site-links.ts'
import type { AudioCueData } from './abi.ts'

export class SandboxAudio {
  private ctx?: AudioContext
  private master?: GainNode
  private tap?: MediaStreamAudioDestinationNode
  private noiseBuf?: AudioBuffer
  private pcmNode?: AudioWorkletNode
  private pcmWorkletState: 'idle' | 'loading' | 'ready' | 'failed' = 'idle'
  private lastCue = 0
  private pcmNextTime = 0
  private onRecycle?: (buf: ArrayBuffer) => void
  enabled = true

  constructor(onRecycle?: (buf: ArrayBuffer) => void) {
    this.onRecycle = onRecycle
  }

  private initPcmWorklet(ctx: AudioContext, master: GainNode) {
    if (this.pcmWorkletState !== 'idle') return
    if (!ctx.audioWorklet || typeof AudioWorkletNode === 'undefined') {
      this.pcmWorkletState = 'failed'
      return
    }
    this.pcmWorkletState = 'loading'
    const base = typeof document !== 'undefined' && document.baseURI ? document.baseURI : location.href
    const url = new URL(appAssetPath('pcm-worklet.js'), base).href
    void ctx.audioWorklet
      .addModule(url)
      .then(() => {
        if (this.ctx !== ctx || this.master !== master) return
        const node = new AudioWorkletNode(ctx, 'sandbox-pcm-processor', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        })
        node.port.onmessage = ({ data }) => {
          if (data?.recycle instanceof ArrayBuffer && data.recycle.byteLength > 0) {
            this.onRecycle?.(data.recycle)
          }
        }
        node.connect(master)
        this.pcmNode = node
        this.pcmWorkletState = 'ready'
      })
      .catch(() => {
        if (this.ctx === ctx) this.pcmWorkletState = 'failed'
      })
  }

  private ensure() {
    if (!this.enabled) return
    if (!this.ctx) {
      this.ctx = new AudioContext()
      this.master = this.ctx.createGain()
      this.master.gain.value = 0.95
      this.master.connect(this.ctx.destination)
      this.pcmWorkletState = 'idle'
    }
    if (this.ctx.state === 'suspended') void this.ctx.resume().catch(() => {})
    return this.ctx
  }

  unlock() {
    this.ensure()
  }

  setEnabled(on: boolean) {
    this.enabled = on
    this.pcmNextTime = 0
    this.pcmNode?.port.postMessage({ reset: true })
    if (on) {
      this.ensure()
      return
    }
    if (this.ctx) void this.ctx.suspend().catch(() => {})
  }

  capture() {
    const ctx = this.ensure()
    if (!ctx || !this.master) return undefined
    if (!this.tap) {
      this.tap = ctx.createMediaStreamDestination()
      this.master.connect(this.tap)
    }
    return this.tap.stream
  }

  stopCapture() {
    if (!this.tap) return
    this.master?.disconnect(this.tap)
    for (const t of this.tap.stream.getTracks()) t.stop()
    this.tap = undefined
  }

  play(cues: AudioCueData[]) {
    if (!cues.length || !this.enabled) return
    const ctx = this.ctx
    if (!ctx || !this.master) return
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {})
      return
    }
    if (ctx.state !== 'running') return
    const now = ctx.currentTime
    if (now < this.lastCue) return
    this.lastCue = now + 0.025
    for (const cue of cues.slice(0, 6)) {
      const freq = Math.max(40, Math.min(4000, Number.isFinite(cue.freq) ? cue.freq : 220))
      const dur = Math.max(0.02, Math.min(1.2, (Number.isFinite(cue.durMs) ? cue.durMs : 80) / 1000))
      const rawGain = Math.max(0, Math.min(0.85, Number.isFinite(cue.gain) ? cue.gain : 0.3))
      // Bandpass-filtered noise loses most broadband energy; apply makeup gain so footsteps & digging are audible.
      const gainVal = cue.kind === 4 ? Math.min(0.95, rawGain * 2.8) : Math.min(0.9, rawGain * 1.35)
      const panVal = Math.max(-1, Math.min(1, Number.isFinite(cue.pan) ? cue.pan : 0))
      if (gainVal <= 0.001) continue

      const g = ctx.createGain()
      g.gain.setValueAtTime(gainVal, now)
      g.gain.exponentialRampToValueAtTime(0.001, now + dur)
      const p = ctx.createStereoPanner()
      p.pan.value = panVal
      g.connect(p).connect(this.master)

      if (cue.kind === 4) {
        if (!this.noiseBuf) {
          this.noiseBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate)
          const ch = this.noiseBuf.getChannelData(0)
          for (let i = 0; i < ch.length; i++) ch[i] = Math.random() * 2 - 1
        }
        const src = ctx.createBufferSource()
        src.buffer = this.noiseBuf
        const filter = ctx.createBiquadFilter()
        filter.type = 'bandpass'
        filter.frequency.value = freq
        filter.Q.value = 0.85
        src.connect(filter).connect(g)
        src.start(now, Math.random() * 0.5, dur)
      } else {
        const osc = ctx.createOscillator()
        osc.type = cue.kind === 2 ? 'triangle' : cue.kind === 3 ? 'square' : 'sine'
        osc.frequency.setValueAtTime(freq, now)
        if (cue.kind === 5) {
          osc.frequency.setValueAtTime(freq * 1.25, now + dur * 0.45)
        }
        osc.connect(g)
        osc.start(now)
        osc.stop(now + dur + 0.01)
      }
    }
  }

  playPcm(buf: ArrayBuffer, sampleRate: number): boolean {
    if (!this.enabled || !buf.byteLength) return false
    const ctx = this.ctx
    if (!ctx || !this.master) return false
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {})
      return false
    }
    if (ctx.state !== 'running') return false
    const rate = Math.max(8000, Math.min(48000, sampleRate | 0))
    if (this.pcmWorkletState === 'idle') {
      this.initPcmWorklet(ctx, this.master)
    }
    if (this.pcmNode && this.pcmWorkletState === 'ready') {
      this.pcmNode.port.postMessage({ buf, rate }, [buf])
      return true
    }
    const pcm = new Int16Array(buf)
    const frames = pcm.length >> 1
    if (frames <= 0) return false
    const audioBuf = ctx.createBuffer(2, frames, rate)
    const left = audioBuf.getChannelData(0)
    const right = audioBuf.getChannelData(1)
    const scale = 1 / 32768
    for (let i = 0; i < frames; i++) {
      left[i] = pcm[i * 2] * scale
      right[i] = pcm[i * 2 + 1] * scale
    }
    const now = ctx.currentTime
    if (this.pcmNextTime < now + 0.004 || this.pcmNextTime > now + 0.25) {
      // Leave room for one late frame on slow displays. Keep the existing
      // low latency for steady 60 Hz play and never grow an unbounded queue.
      this.pcmNextTime = now + Math.min(0.1, Math.max(0.035, frames / rate + 0.008))
    }
    const src = ctx.createBufferSource()
    src.buffer = audioBuf
    src.connect(this.master)
    src.start(this.pcmNextTime)
    this.pcmNextTime += frames / rate
    return false
  }

  dispose() {
    this.stopCapture()
    this.pcmNextTime = 0
    this.pcmNode?.disconnect()
    this.pcmNode = undefined
    this.pcmWorkletState = 'idle'
    void this.ctx?.close().catch(() => {})
    this.ctx = this.master = this.noiseBuf = undefined
  }
}
