import { clamp, cross, dot, len, mix, mul, norm, project, rotate, sub, tau, type V } from './math.ts'
import { stride, type Motion } from './rig.ts'
import type { Stats } from './equipment.ts'
import type { Pose } from './social.ts'

export const jogSpeed = 4.5
export class Runner {
  energy = 100
  sprinting = false
  exhausted = false
  private rest = 0
  private max = 100
  fit(stats: Stats) {
    // Changing clothes preserves the fraction left in the stamina bar.
    this.energy = (this.energy / this.max) * stats.stamina
    this.max = stats.stamina
  }
  step(stats: Stats, moving: boolean, sprint: boolean, walk: boolean, grounded: boolean) {
    const dt = 1 / 60
    if (this.exhausted && this.energy >= this.max * 0.3) this.exhausted = false
    this.sprinting = moving && sprint && !stats.overloaded && !this.exhausted && (grounded || this.sprinting)
    if (this.sprinting) {
      this.energy = Math.max(0, this.energy - 17 * dt)
      this.rest = 0.8
      if (!this.energy) this.exhausted = true
    } else if (this.rest > 0) this.rest -= dt
    else if (grounded) this.energy = Math.min(this.max, this.energy + stats.regen * dt)
    return stats.speed * (this.sprinting ? jogSpeed * stats.sprint : walk ? 1.8 : jogSpeed)
  }
}

// Turn around the local surface normal. Linear interpolation collapses halfway
// through a 180 degree turn, exactly when the player starts walking backwards.
export function face(from: V, to: V, n: V, dt: number) {
  const a = project(from, n),
    b = project(to, n)
  if (!len(a)) return b
  if (!len(b)) return a
  const angle = Math.atan2(dot(cross(a, b), n), dot(a, b))
  return rotate(a, n, clamp(angle, -dt * 15, dt * 15))
}

export const standing = (): Motion => ({
  time: 0,
  phase: 0,
  speed: 0,
  air: 0,
  vertical: 0,
  land: 0,
  action: 0,
  flight: false,
})
export class Gait {
  motion = standing()
  private last?: V
  private ground = true
  private strike = -1
  use(time: number) {
    this.strike = time
  }
  update(p: V, ground: boolean, flight: boolean, time: number) {
    const m = this.motion
    const dt = clamp(time - m.time, 0, 0.12)
    if (!dt && this.last) return false
    const travel = this.last ? sub(p, this.last) : ([0, 0, 0] as V)
    const n = norm(p)
    const rise = dot(travel, n)
    const distance = len(sub(travel, mul(n, rise)))
    const speed = flight || distance > 2 || !dt ? 0 : Math.min(12, distance / dt)
    m.time = time
    m.flight = flight
    m.action = clamp((time - this.strike) / 0.46)
    if (m.action === 1) m.action = 0
    m.air += (Number(!ground && !flight) - m.air) * (1 - Math.exp(-dt * 22))
    const landed = !this.ground && ground && !flight
    m.land = landed ? clamp(-m.vertical / 5, 0.22, 1) : Math.max(0, m.land - dt * 4.8)
    m.vertical = dt && !flight ? clamp(rise / dt, -12, 12) : 0
    m.speed += (speed - m.speed) * (1 - Math.exp(-dt * 18))
    if (m.speed < 0.015) m.speed = 0
    const before = m.phase
    if (!flight && ground && distance < 2 && speed > 0.1)
      m.phase = (m.phase + (tau * distance) / stride(Math.max(m.speed, speed * 0.7))) % tau
    this.last = [...p]
    this.ground = ground || flight
    return (
      landed ||
      (!flight && ground && speed > 0.4 && Math.floor(before / Math.PI) !== Math.floor(m.phase / Math.PI))
    )
  }
}

// Presence is sparse. Blend a peer's last two updates in world-space doubles,
// and animate the distance actually crossed without sending joint matrices.
export class Visitor {
  gait = new Gait()
  private previous: V
  private start: number
  pose: Pose
  position: V
  facing?: V
  private time = 0
  constructor(pose: Pose, time: number) {
    this.pose = pose
    this.start = time
    this.previous = this.position = pose.position
    this.facing = pose.direction
  }
  update(p: Pose, time: number) {
    if (p.gesture && !this.pose.gesture) this.gait.use(time)
    this.previous = this.position
    if (len(sub(p.position, this.position)) > 5) {
      this.gait = new Gait()
      this.previous = p.position
    }
    this.start = time
    this.pose = p
  }
  advance(time: number) {
    this.position = mix(this.previous, this.pose.position, clamp((time - this.start) / 0.16))
    const dir = this.pose.direction
    if (dir) this.facing = this.facing ? face(this.facing, dir, norm(this.position), time - this.time) : dir
    this.time = time
    this.gait.update(this.position, this.pose.state !== 'air', this.pose.state === 'flight', time)
  }
}
