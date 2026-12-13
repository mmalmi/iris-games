// Coordinates are fractions of the lane radius. A moving pad settles into
// the centre when occupied. Each target crosses the launch line on its own.
export type Phase = 'ready' | 'jump' | 'play' | 'splash'
export type Pad = { x: number; r: number; log: boolean }
export type Result = 'hop' | 'land' | 'perfect' | 'splash'
export const leap = 0.44
const clamp = (n: number) => Math.max(0, Math.min(1, n))
export const smooth = (x: number) => clamp(x) ** 2 * (3 - 2 * clamp(x))

export function target(row: number, time: number): Pad {
  if (row === 0) return { x: 0, r: 0.46, log: false }
  if (row === 1) return { x: 0.035 * Math.sin(time * 1.75), r: 0.4, log: false }
  const difficulty = 1 - Math.exp(-(row - 2) / 18)
  const log = row % 5 === 3
  const r = (log ? 0.425 : 0.346) - 0.133 * difficulty
  const speed = (0.98 + 1.23 * difficulty) * (1 + 0.12 * Math.cos(row * 1.3))
  const wave = Math.sin(time * speed + row * 2.35)
  return { x: (0.955 - r) * wave, r, log }
}

export class PondGame {
  state: Phase = 'ready'
  row = 0
  score = 0
  streak = 0
  time = 0
  age = 0
  hit = false
  perfect = false
  takeoff = 0
  landing = 0
  previous = 0
  initialBest = 0
  best = 0

  constructor(best = 0) {
    this.best = this.initialBest = best
  }
  get next() {
    return target(this.row + 1, this.time)
  }
  get safe() {
    return Math.abs(this.next.x) <= this.next.r * 0.92
  }
  get progress() {
    return this.state === 'jump' ? clamp(this.age / leap) : 0
  }
  get scroll() {
    return smooth((this.progress - 0.28) / 0.72)
  }
  get centre() {
    return this.state === 'play' && this.age < 0.27 ? this.landing * (1 - smooth(this.age / 0.27)) : 0
  }

  hop(): Result | undefined {
    if (this.state === 'jump') return
    if (this.state === 'splash') {
      if (this.age < 0.26) return
      this.row = this.score = this.streak = this.previous = 0
      this.initialBest = this.best
    }
    const pad = this.next
    this.takeoff = this.centre
    // Commit at input, never after the animation. Even small screens get
    // the same timing window and passing the rim midair is harmless.
    this.hit = this.safe
    this.perfect = this.row > 0 && Math.abs(pad.x) <= pad.r * 0.38
    this.landing = pad.x
    this.age = 0
    this.state = 'jump'
    return 'hop'
  }

  advance(seconds: number): Result | undefined {
    this.time += seconds
    this.age += seconds
    if (this.state !== 'jump' || this.age < leap) return
    this.age -= leap
    this.previous = this.takeoff
    this.row++
    if (!this.hit) {
      this.state = 'splash'
      this.streak = 0
      return 'splash'
    }
    this.state = 'play'
    this.streak = this.perfect ? this.streak + 1 : 0
    this.score += this.perfect ? 2 : 1
    this.best = Math.max(this.best, this.score)
    return this.perfect ? 'perfect' : 'land'
  }
}
