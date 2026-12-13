export type Vec3 = [number, number, number]
export const PLAYER_RADIUS = 0.45
export const BALL_LIMIT = 24

export interface Physics {
  reset(radius: number, spawn: Vec3, gravity?: number): void
  obstacle(center: Vec3, radius: number): void
  /** Swap in the current neighbourhood without resetting the avatar or balls. */
  replaceObstacles(obs: Array<{ center: Vec3; radius: number }>): void
  /** Oriented static geometry, cleared alongside ball obstacles. */
  box(center: Vec3, axis: Vec3, up: Vec3, half: Vec3): void
  trunk(center: Vec3, up: Vec3, halfHeight: number, radius: number): void
  /** Hub in world metres, local +Z axis, local +Y up, radians and radians per second. */
  rotor(center: Vec3, axis: Vec3, up: Vec3, angle: number, rate: number): void
  /** True only on a step where a rotating blade hit the player. */
  struck(): boolean
  /** Returns a reusable slot in [0, BALL_LIMIT). */
  toss(center: Vec3, velocity: Vec3, radius: number): number
  /** Advance the simulation by a fixed step. Wish is in metres per second. */
  step(dt: number, wish: Vec3, jump: boolean, events?: number, stars?: number): void
  /** Worker-backed packages exchange at most one batch per rendered frame. */
  readonly busy?: boolean
  flush?(): void
  position(): Vec3
  grounded(): boolean
  ball(id: number): Vec3
}

export interface Engine extends WebAssembly.Exports {
  memory: WebAssembly.Memory
  clear_obstacles(): void
  box_obstacle(...args: [...Vec3, ...Vec3, ...Vec3, ...Vec3]): void
  trunk(...args: [...Vec3, ...Vec3, number, number]): void
  rotor(...args: [...Vec3, ...Vec3, ...Vec3, number, number]): void
  struck(): number
  reset(radius: number, x: number, y: number, z: number, gravity: number): void
  obstacle(x: number, y: number, z: number, radius: number): void
  toss(x: number, y: number, z: number, vx: number, vy: number, vz: number, radius: number): number
  step(dt: number, x: number, y: number, z: number, jump: number): number
  positions(): number
}

export async function loadPhysics(publicSignal?: AbortSignal): Promise<Physics> {
  let bytes: ArrayBuffer
  if (publicSignal) {
    const { hostPhysics } = await import('./featured')
    bytes = (await hostPhysics(publicSignal)).slice().buffer
  } else {
    const response = await fetch('./physics.wasm')
    if (!response.ok) throw new Error(`Physics unavailable (${response.status})`)
    bytes = await response.arrayBuffer()
  }
  const { instance } = await WebAssembly.instantiate(bytes)
  const engine = instance.exports as Engine
  let grounded = true
  let slots = 0
  let dirty = true
  let positions = new Float64Array()

  // Fetch every transform in one call. Memory growth detaches old views.
  function read(slot: number): Vec3 {
    if (dirty || !positions.byteLength) {
      const ptr = engine.positions()
      if (positions.buffer !== engine.memory.buffer || positions.byteOffset !== ptr) {
        positions = new Float64Array(engine.memory.buffer, ptr, (1 + BALL_LIMIT) * 3)
      }
      dirty = false
    }
    const i = slot * 3
    return [positions[i], positions[i + 1], positions[i + 2]]
  }

  return {
    reset(radius, spawn, gravity = 9.81) {
      engine.reset(radius, ...spawn, gravity)
      slots = 0
      grounded = dirty = true
    },
    obstacle(center, radius) {
      engine.obstacle(...center, radius)
    },
    replaceObstacles(obs) {
      engine.clear_obstacles()
      for (const { center, radius } of obs) engine.obstacle(...center, radius)
    },
    box(center, axis, up, half) {
      engine.box_obstacle(...center, ...axis, ...up, ...half)
    },
    trunk(center, up, halfHeight, radius) {
      engine.trunk(...center, ...up, halfHeight, radius)
    },
    rotor(center, axis, up, angle, rate) {
      engine.rotor(...center, ...axis, ...up, angle, rate)
    },
    struck: () => !!engine.struck(),
    toss(center, velocity, radius) {
      const id = engine.toss(...center, ...velocity, radius)
      slots = Math.max(slots, id + 1)
      dirty = true
      return id
    },
    step(dt, wish, jump) {
      grounded = !!engine.step(dt, ...wish, Number(jump))
      dirty = true
    },
    position: () => read(0),
    grounded: () => grounded,
    ball(id) {
      if (!Number.isInteger(id) || id < 0 || id >= slots) throw new RangeError('Invalid ball slot')
      return read(id + 1)
    },
  }
}
