import { BALL_LIMIT, PLAYER_RADIUS, type Engine, type Vec3 } from './physics.ts'
import { checkModule } from './wasm-policy.ts'

export type Op =
  | ['reset', number, Vec3, number]
  | ['clear']
  | ['obstacle', Vec3, number]
  | ['box', Vec3, Vec3, Vec3, Vec3]
  | ['trunk', Vec3, Vec3, number, number]
  | ['rotor', Vec3, Vec3, Vec3, number, number]
  | ['toss', Vec3, Vec3, number, number]
  | ['step', Vec3, boolean, number, number]

export type Frame = {
  player: Vec3
  balls: Vec3[]
  grounded: boolean
  jumped: boolean
  struck: boolean
  score: number
  cue: number
}

type Rules = {
  reset(seed: number): void
  tick(step: number, events: number, stars: number, x: number, y: number, z: number): number
  speed?(): number
  cue?(): number
}

function check(valid: boolean): asserts valid {
  if (!valid) throw new Error('Invalid simulation state')
}

function flag(value: number) {
  check(value === 0 || value === 1)
  return value === 1
}

// Run only in the disposable worker. Neither module gets host references or
// access to the other's memory. Only the numeric ABI crosses this boundary.
export async function createSimulation(
  physics: Uint8Array,
  rules: Uint8Array,
  seed: number,
): Promise<(ops: Op[]) => Frame> {
  try {
    checkModule(physics, 'physics')
    checkModule(rules, 'rules')
    check(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff)
    const [world, game] = await Promise.all([
      WebAssembly.instantiate(physics as Uint8Array<ArrayBuffer>, Object.create(null)),
      WebAssembly.instantiate(rules as Uint8Array<ArrayBuffer>, Object.create(null)),
    ])
    return controller(world.instance.exports as Engine, game.instance.exports as Rules, seed)
  } catch {
    // Module names and exception text may originate in someone else's game.
    throw new Error('Game modules could not be loaded')
  }
}

function controller(engine: Engine, game: Rules, seed: number) {
  let radius = 0,
    tick = 0,
    next = 0,
    slots = 0
  let grounded = true,
    speed = 1,
    score = 0
  let player: Vec3 = [0, 0, 0]
  let failed = false

  // Reacquire memory after calling positions: guest allocation can detach
  // a previous view. Copy and validate before any further guest call.
  function positions(maxTravel: number) {
    const ptr = engine.positions()
    const buffer = engine.memory.buffer
    const count = 3 * (1 + BALL_LIMIT)
    check(ptr >= 0 && ptr % 8 === 0 && ptr + count * 8 <= buffer.byteLength)
    const data = new Float64Array(buffer, ptr, count)
    const [x, y, z] = data
    check(Math.abs(Math.hypot(x, y, z) - radius) <= 64)
    check(Math.hypot(x - player[0], y - player[1], z - player[2]) <= maxTravel)
    player = [x, y, z]
    const balls: Vec3[] = []
    for (let i = 3; i <= 3 * slots; i += 3) {
      const ball: Vec3 = [data[i], data[i + 1], data[i + 2]]
      check(Math.hypot(...ball) <= radius + 1000)
      balls.push(ball)
    }
    return balls
  }

  return (ops: Op[]): Frame => {
    try {
      check(!failed && Array.isArray(ops) && ops.length <= 4096)
      let struck = false,
        jumped = false,
        cue = 0
      let balls: Vec3[] | undefined
      for (const op of ops) {
        check(radius > 0 || op[0] === 'reset')
        balls = undefined
        switch (op[0]) {
          case 'reset': {
            const [, r, spawn, gravity] = op
            const scale = (r + PLAYER_RADIUS) / Math.hypot(...spawn)
            check(Number.isFinite(scale) && r > 0)
            radius = r
            player = [spawn[0] * scale, spawn[1] * scale, spawn[2] * scale]
            engine.reset(r, ...spawn, gravity)
            game.reset(seed)
            tick = next = slots = score = cue = 0
            grounded = true
            struck = jumped = false
            speed = 1
            balls = positions(2)
            break
          }
          case 'clear':
            engine.clear_obstacles()
            break
          case 'obstacle':
            engine.obstacle(...op[1], op[2])
            break
          case 'box':
            engine.box_obstacle(...op[1], ...op[2], ...op[3], ...op[4])
            break
          case 'trunk':
            engine.trunk(...op[1], ...op[2], op[3], op[4])
            break
          case 'rotor':
            engine.rotor(...op[1], ...op[2], ...op[3], op[4], op[5])
            break
          case 'toss':
            check(op[4] === next && engine.toss(...op[1], ...op[2], op[3]) === next)
            slots = Math.min(BALL_LIMIT, slots + 1)
            next = (next + 1) % BALL_LIMIT
            break
          case 'step': {
            const [, [x, y, z], jump, events, stars] = op
            const landed = flag(engine.step(1 / 60, x * speed, y * speed, z * speed, Number(jump)))
            const hit = flag(engine.struck())
            const takeoff = grounded && jump && !landed
            jumped ||= takeoff
            grounded = landed
            struck ||= hit
            balls = positions(2)
            const bits = (events & ~7) | (takeoff ? 1 : 0) | (hit ? 2 : 0) | (grounded ? 4 : 0)
            score = game.tick(++tick, bits, stars, ...player)
            speed = game.speed?.() ?? 1
            const note = game.cue?.() ?? 0
            check(score >= 0 && score <= 999999 && speed >= 0.25 && speed <= 3 && note >= 0 && note <= 3)
            if (note) cue = note
            break
          }
          default:
            throw new Error('Invalid simulation input')
        }
      }
      check(radius > 0)
      return { player: [...player], balls: balls ?? positions(0), grounded, jumped, struck, score, cue }
    } catch {
      failed = true
      throw new Error('Game simulation stopped')
    }
  }
}
