import { BALL_LIMIT, PLAYER_RADIUS, type Physics, type Vec3 } from './physics'
import type { Frame, Op } from './simulation'
import { mul, norm } from './math'

export interface Effects {
  update(frame: Frame): void
  stopped(): void
}

// The renderer holds the most recent validated state. Never block its thread
// on a simulation, and never enqueue a second batch while the first is running.
export class WorkerPhysics implements Physics {
  private worker?: Worker
  private timer?: ReturnType<typeof setTimeout>
  private reject?: () => void
  private queue: Op[] = []
  private player: Vec3 = [0, 0, 1]
  private balls: Vec3[] = []
  private next = 0
  private onGround = true
  private epoch = 0
  private sent = 0
  busy = false
  constructor(private effects: Effects) {}
  start(physics: Uint8Array, rules: Uint8Array, seed: number) {
    this.stop()
    const worker = (this.worker = new Worker(new URL('./game-worker.ts', import.meta.url), {
      type: 'module',
    }))
    return new Promise<void>((ready, reject) => {
      this.reject = () => reject(Error('Module startup failed'))
      const fail = () => {
        if (this.worker !== worker) return
        const running = !this.reject
        this.stop()
        if (running) this.effects.stopped()
      }
      worker.onerror = (event) => {
        event.preventDefault()
        fail()
      }
      worker.onmessageerror = fail
      worker.onmessage = ({ data }: MessageEvent<Frame | 'ready' | 'error'>) => {
        if (this.worker !== worker) return
        clearTimeout(this.timer)
        if (data === 'error') return fail()
        if (data === 'ready') {
          this.reject = undefined
          ready()
          return
        }
        this.busy = false
        if (this.sent !== this.epoch) return
        this.player = data.player
        this.onGround = data.grounded
        for (let i = 0; i < data.balls.length; i++) this.balls[i] = data.balls[i]
        this.effects.update(data)
      }
      // This deadline also covers admission checks, compilation and instantiation.
      this.timer = setTimeout(fail, 5000)
      worker.postMessage({ physics, rules, seed }, [physics.buffer, rules.buffer])
    })
  }
  stop() {
    clearTimeout(this.timer)
    this.worker?.terminate()
    this.worker = undefined
    this.reject?.()
    this.reject = undefined
    this.busy = false
    this.queue = []
  }
  flush() {
    if (!this.worker || this.busy || !this.queue.length) return
    this.busy = true
    this.sent = this.epoch
    this.timer = setTimeout(() => {
      this.stop()
      this.effects.stopped()
    }, 250)
    this.worker.postMessage({ ops: this.queue })
    this.queue = []
  }
  reset(radius: number, spawn: Vec3, gravity = 9.81) {
    this.epoch++
    this.queue = [['reset', radius, spawn, gravity]]
    this.player = mul(norm(spawn), radius + PLAYER_RADIUS)
    this.balls = []
    this.next = 0
    this.onGround = true
  }
  replaceObstacles(obs: { center: Vec3; radius: number }[]) {
    this.queue.push(['clear'])
    for (const o of obs) this.obstacle(o.center, o.radius)
  }
  obstacle(center: Vec3, radius: number) {
    this.queue.push(['obstacle', center, radius])
  }
  box(center: Vec3, axis: Vec3, up: Vec3, half: Vec3) {
    this.queue.push(['box', center, axis, up, half])
  }
  trunk(center: Vec3, up: Vec3, half: number, radius: number) {
    this.queue.push(['trunk', center, up, half, radius])
  }
  rotor(center: Vec3, axis: Vec3, up: Vec3, angle: number, rate: number) {
    this.queue.push(['rotor', center, axis, up, angle, rate])
  }
  toss(center: Vec3, velocity: Vec3, radius: number) {
    const slot = this.next
    this.next = (slot + 1) % BALL_LIMIT
    this.queue.push(['toss', center, velocity, radius, slot])
    this.balls[slot] = center
    return slot
  }
  step(_dt: number, wish: Vec3, jump: boolean, events = 0, stars = 0) {
    this.queue.push(['step', wish, jump, events, stars])
  }
  position() {
    return this.player
  }
  grounded() {
    return this.onGround
  }
  ball(id: number) {
    return this.balls[id]
  }
  // Impact and jump sounds are delivered once with their completed frame.
  struck() {
    return false
  }
}
