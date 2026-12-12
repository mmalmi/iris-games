import { clamp } from './math.ts'

export const ORBIT_YAW_SCALE = 0.006
export const ORBIT_PITCH_SCALE = 0.005
export const ORBIT_PITCH_LIMIT = 1.35

const WINDOW_MS = 80
const MIN_SPAN_S = 0.016
const MIN_TRAVEL = 5
const MAX_SPEED = 12
const MIN_SPEED = 0.08
const STOP_SPEED = 0.003
const DAMPING = 2.4

interface Sample {
  t: number
  yaw: number
  pitch: number
}

export class OrbitRoll {
  private dragging = false
  private samples: Sample[] = []
  private travel = 0
  private yaw = 0
  private pitch = 0
  vyaw = 0
  vpitch = 0

  get coasting() {
    return this.vyaw !== 0 || this.vpitch !== 0
  }

  start(timeMs: number) {
    this.dragging = true
    this.vyaw = 0
    this.vpitch = 0
    this.travel = 0
    this.yaw = 0
    this.pitch = 0
    this.samples = [{ t: timeMs, yaw: 0, pitch: 0 }]
  }

  drag(dyaw: number, dpitch: number, travelStep: number, timeMs: number) {
    if (!this.dragging) return
    this.yaw += dyaw
    this.pitch += dpitch
    this.travel += travelStep
    this.samples.push({ t: timeMs, yaw: this.yaw, pitch: this.pitch })
    const cutoff = timeMs - WINDOW_MS
    while (this.samples.length > 2 && this.samples[1].t < cutoff) this.samples.shift()
  }

  release(timeMs: number, reduced = false) {
    if (!this.dragging) return
    this.dragging = false
    const samples = this.samples
    this.samples = []
    if (reduced || this.travel <= MIN_TRAVEL || samples.length < 2) {
      this.vyaw = 0
      this.vpitch = 0
      return
    }
    const last = samples[samples.length - 1]
    const idleMs = Math.max(0, timeMs - last.t)
    if (idleMs > WINDOW_MS) {
      this.vyaw = 0
      this.vpitch = 0
      return
    }
    const cutoff = timeMs - WINDOW_MS
    let startIndex = samples.findIndex((s) => s.t >= cutoff)
    if (startIndex < 0 || startIndex === samples.length - 1) startIndex = Math.max(0, samples.length - 2)
    const first = samples[startIndex]
    const moveSpanMs = Math.min(WINDOW_MS, Math.max(0, last.t - first.t))
    const spanS = Math.max(MIN_SPAN_S, (moveSpanMs + idleMs) * 0.001)
    let vyaw = (last.yaw - first.yaw) / spanS
    let vpitch = (last.pitch - first.pitch) / spanS
    const speed = Math.hypot(vyaw, vpitch)
    if (!Number.isFinite(speed) || speed < MIN_SPEED) {
      this.vyaw = 0
      this.vpitch = 0
      return
    }
    if (speed > MAX_SPEED) {
      const scale = MAX_SPEED / speed
      vyaw *= scale
      vpitch *= scale
    }
    this.vyaw = vyaw
    this.vpitch = vpitch
  }

  cancel() {
    if (!this.dragging) return
    this.stop()
  }

  stop() {
    this.dragging = false
    this.samples = []
    this.travel = 0
    this.vyaw = 0
    this.vpitch = 0
  }

  step(dt: number, yaw: number, pitch: number): { yaw: number; pitch: number } {
    if (!this.coasting || !Number.isFinite(dt) || dt <= 0) return { yaw, pitch }
    const factor = Math.exp(-DAMPING * dt)
    const gain = (1 - factor) / DAMPING
    const nextYaw = yaw + this.vyaw * gain
    const rawPitch = pitch + this.vpitch * gain
    const nextPitch = clamp(rawPitch, -ORBIT_PITCH_LIMIT, ORBIT_PITCH_LIMIT)
    this.vyaw *= factor
    this.vpitch = nextPitch === rawPitch ? this.vpitch * factor : 0
    if (Math.hypot(this.vyaw, this.vpitch) < STOP_SPEED) {
      this.vyaw = 0
      this.vpitch = 0
    }
    return { yaw: nextYaw, pitch: nextPitch }
  }
}
