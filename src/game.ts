import {
  add,
  sub,
  mul,
  norm,
  cross,
  dot,
  len,
  up,
  front,
  right,
  zero,
  rotate,
  project,
  rgb,
  clamp,
  tau,
  matrix,
  east,
  type V,
} from './math'
import { Mesh, Frame } from './mesh'
import { blades, planet, prefab } from './planet'
import { AvatarRig } from './avatar'
import { joint, point } from './rig'
import { face, Gait, Runner, standing, Visitor } from './movement'
import { outfitFor, type Equipment, type Stats, type WearableId } from './equipment'
import { Renderer, type Shape } from './render'
import { palette, mapRadius, mill } from './catalog'
import { nearby, advance } from './sphere'
import { Surface } from './surface'
import { PLAYER_RADIUS, type Physics } from './physics'
import type { Prop, World } from './world'
import type { Pose } from './social'
import type { Sound } from './sound'
import { ambience, type Trigger } from './ambience'
import { instrument, mallet } from './instruments'
import { placedSolids } from './obstacles'
import { OrbitRoll, ORBIT_PITCH_LIMIT, ORBIT_PITCH_SCALE, ORBIT_YAW_SCALE } from './orbit'
import type { PoseState } from './location'

interface Hooks {
  sound: Sound
  mouse: (locked: boolean) => void
  lockError: () => void
  score: (stars: number) => void
  names: (labels: { x: number; y: number; name: string }[]) => void
  pose: (pos: V, dir: V) => void
  useHand: () => void
  aim: (x: number, y: number, behind: boolean) => void
}

const white: V = [1, 1, 1]

function jewel() {
  const m = new Mesh()
  // Faceted compass rose with an enamel centre and a thin brass circlet.
  const at = (a: number, r: number, z = 0): V => [Math.sin(a) * r, Math.cos(a) * r, z]
  for (let i = 0; i < 48; i++) {
    const a = (tau * i) / 48,
      b = (tau * (i + 1)) / 48
    m.material(0.64, () => m.quad(at(a, 0.36), at(a, 0.39), at(b, 0.39), at(b, 0.36), rgb('#f6b753')))
  }
  for (let i = 0; i < 16; i++) {
    const point = (k: number) => at((tau * k) / 16, k % 2 ? 0.164 : k % 4 ? 0.44 : 0.58)
    for (const z of [-1, 1]) {
      const mid: V = [0, 0, z * 0.17]
      m.tri(point(i), point(i + 1), mid, rgb(i % 2 ? '#ef9e30' : '#fff2a1'), undefined, 0.88)
      const a = (i * tau) / 16,
        b = ((i + 1) * tau) / 16
      const left = at(a, 0.118, z * 0.153),
        right = at(b, 0.118, z * 0.153)
      m.tri(left, right, [0, 0, z * 0.203], rgb(i % 2 ? '#55f2da' : '#13b4ac'), undefined, 0.86)
      m.material(11, () =>
        m.quad(at(a, 0.14, z * 0.136), at(b, 0.14, z * 0.136), right, left, rgb('#9d510d')),
      )
    }
  }
  return m
}
function moon() {
  const m = new Mesh(),
    f = new Frame(m)
  f.oval(zero, white, white, 2)
  for (let i = 0; i < 13; i++) {
    const dir = norm([Math.cos(i * 19) * 0.73, Math.sin(i * 42) * 0.72, 1])
    const r = 0.055 + (i % 4) * 0.042
    Frame.at(m, dir, 0.985).oval(zero, [r, 0.014, r], [0.78, 0.74, 0.84], 1)
  }
  return m
}
function orb() {
  const m = new Mesh()
  new Frame(m).oval(zero, white, white, 1)
  return m
}
function avatarFrame(p: V, dir: V, n: V) {
  const z = project(dir, n),
    x = cross(n, z)
  return matrix(add(p, mul(n, -PLAYER_RADIUS + 0.007)), x, n, z)
}

export class Game {
  private renderer: Renderer
  private surface!: Surface
  private sites: V[] = []
  private targets?: [number, number][]
  private flight?: V
  private home: V = mill
  private get R() {
    return this.w.radius
  }
  get towns() {
    return this.surface.towns
  }
  get flying() {
    return !!this.flight
  }
  get bearing() {
    const n = norm(this.location()),
      e = east(n)
    return Math.round((Math.atan2(dot(this.heading, e), dot(this.heading, cross(n, e))) * 180) / Math.PI)
  }
  get radius() {
    return this.R
  }
  get place() {
    const n = norm(this.location())
    return this.towns.find((s) => len(sub(n, s.n)) * this.R < 55)?.name ?? 'Wilderness'
  }
  private scene!: ReturnType<typeof planet>
  private w!: World
  private shapes: Shape[] = []
  private prefabs: Record<Prop['kind'], Shape>
  private placed: { prop: Prop; frame: Frame; unlit?: boolean; used?: number }[] = []
  private mallet: Shape
  private hit?: { prop: Prop; start: number; struck: boolean; pan: number }
  private trigger?: Trigger
  private dogs = new Set<number>()
  private lastBark = -Infinity
  private listenAt = 0
  private listener?: { pos: V; time: number }
  nearby?: Prop
  playing?: number
  private onSpring = false
  private avatar: AvatarRig
  private gait = new Gait()
  readonly runner = new Runner()
  private kit?: Stats
  gear: WearableId[] = []
  walking = false
  sprintToggle = false
  lamp = true
  get activity(): Pose['state'] {
    return this.flight ? 'flight' : this.physics.grounded() ? undefined : 'air'
  }
  get gesture() {
    return this.gait.motion.action > 0 || undefined
  }
  dress(e: Equipment, stats: Stats, packaged: boolean) {
    const outfit = outfitFor(e)
    if (packaged) delete outfit.hand
    if (!this.gear.includes('lantern')) this.lamp = true
    this.gear = Object.values(outfit)
    this.kit = packaged ? undefined : stats
    this.runner.fit(stats)
  }
  use() {
    this.gait.use(this.time)
  }
  peer(id: string, pose: Pose | null) {
    if (!pose) {
      this.peers.delete(id)
      return
    }
    const visitor = this.peers.get(id)
    if (visitor) visitor.update(pose, this.time)
    else this.peers.set(id, new Visitor(pose, this.time))
  }
  private moon: Shape
  private ball: Shape
  private jewel: Shape
  private rotor: Shape
  private shadow: Shape
  private drops: number[] = []
  private collected = 0
  private events = 0
  private lastLabel = 0
  private moving = 0
  private pointer?: { id: number; x: number; y: number; travel: number }
  private orbitRoll = new OrbitRoll()
  private raf = 0
  private last = 0
  private dt = 0
  private view = 0
  private pitch = -0.144
  private yaw = 0
  private orbitPitch = -0.144
  private zoom = 1
  private time = 0
  private heading: V = up
  private facing: V = up
  private spin = true
  private held = new Set<string>()
  private jumpQueued = false
  private reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
  private abort = new AbortController()
  color = '#ffbe39'
  peers = new Map<string, Visitor>()
  landed = false
  paused = false
  minimized = false
  setMinimized(active: boolean) {
    this.minimized = active
    if (active) {
      this.pointer = undefined
      this.releaseMouse()
      this.stopMoving()
    }
  }
  joystick = [0, 0]

  constructor(
    readonly canvas: HTMLCanvasElement,
    private physics: Physics,
    private hooks: Hooks,
  ) {
    const r = (this.renderer = new Renderer(canvas))
    this.avatar = new AvatarRig(r)
    this.moon = r.upload(moon())
    this.prefabs = {
      pine: r.upload(prefab('pine')),
      lantern: r.upload(prefab('lantern')),
      spring: r.upload(prefab('spring')),
      dog: r.upload(instrument('dog')),
      hammer: r.upload(instrument('hammer')),
      gramophone: r.upload(instrument('gramophone')),
      piano: r.upload(instrument('piano')),
    }
    this.mallet = r.upload(mallet())
    this.ball = r.upload(orb())
    this.rotor = r.upload(blades())
    const spot = new Mesh()
    new Frame(spot).shadow(0.64, 0.02)
    this.shadow = r.upload(spot)
    this.jewel = r.upload(jewel())
    const options = { signal: this.abort.signal }
    canvas.addEventListener(
      'pointerdown',
      (e) => {
        if (this.minimized) return
        if (this.mouseLocked && !this.paused && e.button === 0 && this.landed && this.kit)
          this.hooks.useHand()
        if (this.pointer || this.paused || this.mouseLocked) return
        this.spin = false
        if (!this.landed) this.orbitRoll.start(e.timeStamp || performance.now())
        canvas.setPointerCapture(e.pointerId)
        this.pointer = { id: e.pointerId, x: e.clientX, y: e.clientY, travel: 0 }
      },
      options,
    )
    canvas.addEventListener(
      'pointermove',
      (e) => {
        const p = this.pointer
        if (this.minimized || p?.id !== e.pointerId || this.paused || this.mouseLocked) return
        const x = e.clientX - p.x,
          y = e.clientY - p.y
        const prevYaw = this.yaw,
          prevPitch = this.pitch
        this.turn(x, y)
        const step = Math.hypot(x, y)
        p.travel += step
        p.x = e.clientX
        p.y = e.clientY
        if (!this.landed)
          this.orbitRoll.drag(
            this.yaw - prevYaw,
            this.pitch - prevPitch,
            step,
            e.timeStamp || performance.now(),
          )
      },
      options,
    )
    canvas.addEventListener(
      'lostpointercapture',
      () => {
        this.pointer = undefined
        this.orbitRoll.cancel()
      },
      options,
    )
    canvas.addEventListener(
      'pointerup',
      (e) => {
        const p = this.pointer
        if (p?.id !== e.pointerId) return
        this.pointer = undefined
        if (!this.landed) {
          if (!this.paused) this.orbitRoll.release(e.timeStamp || performance.now(), this.reduced)
          else this.orbitRoll.stop()
          return
        }
        if (
          this.paused ||
          e.pointerType !== 'mouse' ||
          e.button !== 0 ||
          p.travel > 5 ||
          !canvas.requestPointerLock
        )
          return
        canvas.focus({ preventScroll: true })
        // Older browsers only report errors via pointerlockerror.
        canvas.requestPointerLock()?.catch(() => {})
      },
      options,
    )
    document.addEventListener('pointerlockerror', hooks.lockError, options)
    document.addEventListener(
      'pointerlockchange',
      () => {
        this.pointer = undefined
        if (this.paused || !this.landed || document.hidden) this.releaseMouse()
        hooks.mouse(this.mouseLocked)
      },
      options,
    )
    canvas.addEventListener(
      'mousemove',
      (e) => {
        if (!this.minimized && this.mouseLocked && this.landed && !this.paused) this.turn(e.movementX, e.movementY)
      },
      options,
    )
    canvas.addEventListener(
      'wheel',
      (e) => {
        if (!this.minimized && !this.paused) this.zoom = clamp(this.zoom + e.deltaY * 0.0007, 0.77, 1.52)
      },
      options,
    )
    window.addEventListener(
      'keydown',
      (e) => {
        if (
          this.minimized ||
          !this.landed ||
          this.paused ||
          e.metaKey ||
          e.ctrlKey ||
          e.altKey ||
          e.target instanceof HTMLInputElement ||
          e.target instanceof HTMLTextAreaElement
        )
          return
        if (e.code === 'Space') {
          e.preventDefault()
          if (!e.repeat) this.jump()
        }
        if (e.code === 'KeyF' && !e.repeat) this.toss()
        if (!e.repeat) this.held.add(e.code)
      },
      options,
    )
    window.addEventListener('keyup', (e) => this.held.delete(e.code), options)
    window.addEventListener(
      'blur',
      () => {
        this.releaseMouse()
        this.stopMoving()
      },
      options,
    )
    document.addEventListener(
      'visibilitychange',
      () => {
        this.stopMoving()
        if (document.hidden) {
          this.releaseMouse()
          cancelAnimationFrame(this.raf)
          this.last = 0
        } else this.raf = requestAnimationFrame(this.frame)
        this.hooks.sound.setHidden(document.hidden)
      },
      options,
    )
    this.raf = requestAnimationFrame(this.frame)
  }
  get mouseLocked() {
    return document.pointerLockElement === this.canvas
  }
  releaseMouse() {
    if (this.mouseLocked) document.exitPointerLock()
  }
  private turn(dx: number, dy: number) {
    // Higher pitch raises the chase camera and looks down at the player.
    this.pitch = clamp(
      this.pitch + dy * ORBIT_PITCH_SCALE,
      this.landed ? -0.18 : -ORBIT_PITCH_LIMIT,
      ORBIT_PITCH_LIMIT,
    )
    if (this.landed) this.heading = rotate(this.heading, norm(this.location()), -dx * ORBIT_YAW_SCALE)
    else this.yaw -= dx * ORBIT_YAW_SCALE
  }
  private stopMoving() {
    this.held.clear()
    this.sprintToggle = false
    this.runner.sprinting = false
    this.joystick = [0, 0]
    this.jumpQueued = false
    this.orbitRoll.stop()
  }
  setWorld(w: World, physics = this.physics, targets?: [number, number][]) {
    this.physics = physics
    this.targets = targets
    this.w = w
    this.yaw = 0
    this.pitch = -0.144
    this.zoom = 1
    this.view = 0
    this.spin = true
    this.last = 0
    this.landed = false
    this.stopMoving()
    this.shapes.forEach((s) => this.renderer.discard(s))
    this.surface?.dispose()
    this.surface = new Surface(w, this.renderer, this.physics)
    this.placed = []
    this.setProps(w.props ?? [])
    this.home = nearby(mill, w.radius, -3.6, -21)
    this.scene = planet(w)
    const { mesh, shade, sky } = this.scene
    this.shapes = [mesh, shade, sky].map((m) => {
      const gpu = this.renderer.upload(m)
      m.data = [] // release CPU triangle lists after the immutable GPU upload
      return gpu
    })
    this.flight = undefined
    this.drops = []
    this.sites = []
    this.collected = 0
    this.physics.reset(w.radius, this.home, w.gravity)
  }
  setProps(props: Prop[]) {
    this.placed = props.map((prop) => ({
      prop,
      frame: Frame.at(new Mesh(), norm(prop.at), this.R),
      unlit: this.placed.find((o) => o.prop.id === prop.id)?.unlit,
    }))
    this.surface.setObjects(this.placed.flatMap(placedSolids))
    // Another pickup or drop can arrive before the next physics step.
    if (this.landed) this.surface.update(norm(this.location()))
    this.resetSounds()
    this.onSpring = false
  }
  private resetSounds() {
    this.trigger = undefined
    this.nearby = this.playing = this.listener = this.hit = undefined
    this.listenAt = 0
    this.dogs.clear()
    this.hooks.sound.scene(null)
  }
  private pan(point: V) {
    const p = this.location()
    return clamp(dot(cross(this.heading, norm(p)), norm(sub(point, p))), -1, 1)
  }
  private cue(prop: Prop, pan: number, key = 0) {
    if (prop.sound === 'silent') return
    const sound = this.hooks.sound
    if (typeof prop.sound === 'object') {
      const semitones = prop.kind === 'piano' ? [0, 2, 4, 5, 7, 9, 11, 12][key] : 0
      this.trigger = { id: prop.id, start: this.time, rate: 2 ** (semitones / 12) }
      this.listenAt = 0
    } else if (prop.kind === 'hammer') sound.knock(pan)
    else if (prop.kind === 'dog') sound.bark(pan)
    else sound.piano(key)
  }
  private listen() {
    const p = this.location(),
      sound = this.hooks.sound
    if (this.hit && !this.hit.struck && this.time - this.hit.start >= 0.17) {
      this.hit.struck = true
      this.cue(this.hit.prop, this.hit.pan)
    }
    if (this.time < this.listenAt) return
    this.listenAt = this.time + 0.125
    let nearest = 3.8
    this.nearby = undefined
    for (const { prop, frame } of this.placed) {
      const distance = len(sub(frame.p, p))
      if (distance < nearest) {
        nearest = distance
        this.nearby = prop
      }
      if (prop.kind === 'dog') {
        if (distance > 8) this.dogs.delete(prop.id)
        if (sound.enabled && distance < 5 && !this.dogs.has(prop.id)) {
          this.dogs.add(prop.id)
          if (this.time - this.lastBark > 2) {
            this.cue(prop, this.pan(frame.p))
            this.lastBark = this.time
          }
        }
      }
    }
    if (!sound.enabled) return
    const speed = this.listener
      ? len(sub(p, this.listener.pos)) / Math.max(0.001, this.time - this.listener.time)
      : 0
    this.listener = { pos: p, time: this.time }
    if (this.trigger && this.time - this.trigger.start > 1) this.trigger = undefined
    sound.scene(
      ambience(
        this.w,
        p,
        this.heading,
        Math.min(speed, 70),
        this.surface.grove(p),
        this.towns,
        this.placed,
        this.playing,
        this.trigger,
      ),
    )
  }
  private inReach() {
    if (!this.landed || this.flying || this.paused) return
    return this.placed.find((o) => o.prop === this.nearby && len(sub(o.frame.p, this.location())) <= 4)
  }
  get reachable() {
    return this.inReach()?.prop
  }
  get unlit() {
    return this.placed.some((o) => o.prop === this.nearby && o.unlit)
  }
  interact(key = 0) {
    const target = this.inReach()
    if (!target) return
    this.use()
    this.events |= 8
    target.used = this.time
    const { prop, frame } = target,
      pan = this.pan(frame.p)
    switch (prop.kind) {
      case 'lantern':
        target.unlit = !target.unlit
        this.listenAt = 0
        break
      case 'spring':
        this.jump()
        break
      case 'pine':
        if (prop.sound !== 'silent') this.hooks.sound.chime(880, 660)
        break
      case 'gramophone':
        this.playing = this.playing === prop.id ? undefined : prop.id
        this.listenAt = 0
        break
      case 'piano':
        this.cue(prop, pan, key)
        break
      case 'hammer':
        if (!this.hit || this.time - this.hit.start > 0.34)
          this.hit = { prop, start: this.time, pan, struck: false }
        break
      case 'dog':
        if (this.time - this.lastBark > 0.5) {
          this.lastBark = this.time
          this.cue(prop, pan)
        }
        break
    }
  }
  placement(kind: Prop['kind']): V {
    if (this.flying) throw Error('Touch down first to build.')
    // Keep instruments visible beside the avatar in the third-person camera.
    const p = this.physics.position()
    const ahead = add(p, mul(this.heading, 2.1))
    const beside = ['piano', 'gramophone', 'dog', 'hammer'].includes(kind) ? 1.55 : 0
    const pos = mul(norm(add(ahead, mul(cross(this.heading, norm(p)), beside))), this.R)
    if (
      this.surface.blocked(pos, 1) ||
      this.placed.some((o) => len(sub(o.frame.p, pos)) < 1.6) ||
      this.sites.some((n) => len(sub(mul(n, this.R), pos)) < 1.35)
    )
      throw Error('Too close to another object. Turn or move a few steps.')
    return mul(norm(pos), 10000000).map(Math.round) as V
  }
  location() {
    return this.flight ? mul(this.flight, this.R + 21) : this.physics.position()
  }
  state(): PoseState {
    if (this.landed) {
      const n = norm(this.location())
      const tangentOf = (v: V): V => {
        const t = sub(v, mul(n, dot(n, v)))
        return len(t) > 1e-6 ? norm(t) : cross(n, east(n))
      }
      return {
        landed: true,
        ...(this.flight ? { flying: true } : {}),
        spot: n,
        heading: tangentOf(this.heading),
        facing: tangentOf(this.facing),
        pitch: this.pitch,
        zoom: this.zoom,
      }
    }
    return {
      landed: false,
      ...(this.sites.length ? { spot: norm(this.location()) } : {}),
      ...(!this.spin ? { yaw: this.yaw, pitch: this.pitch } : {}),
      zoom: this.zoom,
    }
  }
  restore(saved: PoseState) {
    this.orbitRoll.stop()
    if (!saved.landed) {
      if (saved.spot) this.reset(saved.spot)
      if (saved.yaw !== undefined && saved.pitch !== undefined) {
        this.yaw = saved.yaw
        this.pitch = clamp(saved.pitch, -ORBIT_PITCH_LIMIT, ORBIT_PITCH_LIMIT)
        this.spin = false
      }
      if (saved.zoom !== undefined) this.zoom = clamp(saved.zoom, 0.77, 1.52)
      return
    }
    const requested = saved.spot ?? this.home
    this.reset(requested)
    if (saved.flying) {
      this.flight = requested
      this.surface.update(requested, true)
    }
    const n = norm(this.location())
    if (saved.heading) {
      const h = sub(saved.heading, mul(n, dot(n, saved.heading)))
      if (len(h) > 1e-6) this.heading = norm(h)
    }
    if (saved.facing) {
      const f = sub(saved.facing, mul(n, dot(n, saved.facing)))
      if (len(f) > 1e-6) this.facing = norm(f)
    } else {
      this.facing = this.heading
    }
    this.orbitPitch = this.pitch
    this.landed = true
    this.view = 1
    this.spin = false
    this.pitch = clamp(saved.pitch ?? (this.flight ? 0.69 : 0.2), -0.18, ORBIT_PITCH_LIMIT)
    this.zoom = clamp(saved.zoom ?? 1, 0.77, 1.52)
  }
  reset(requested: V = this.home, keepScore = false) {
    this.listener = undefined
    this.nearby = undefined
    this.listenAt = 0
    this.flight = undefined
    const R = this.R
    this.surface.update(requested, true)
    const clear = (n: V, margin: number) =>
      !this.surface.blocked(mul(n, R + PLAYER_RADIUS), PLAYER_RADIUS + margin) &&
      !this.surface.blocked(mul(n, R + PLAYER_RADIUS + 0.82), 0.37 + margin)
    const safe = clear(requested, -0.005)
    let spawn = requested
    if (!safe) {
      spawn = this.home
      for (let i = 0; i < 32; i++) {
        const next = nearby(
          requested,
          R,
          (2 + i * 0.34) * Math.cos(i * 2.4),
          (2 + i * 0.34) * Math.sin(i * 2.4),
        )
        if (clear(next, 0.08)) {
          spawn = next
          break
        }
      }
    }
    this.physics.reset(R, spawn, this.w.gravity)
    this.gait = new Gait()
    this.events = 0
    this.dt = 0
    this.surface.update(spawn, true)
    this.heading = this.facing = cross(spawn, east(spawn))
    this.drops = []
    this.onSpring = false
    this.stopMoving()
    if (!keepScore) {
      this.collected = 0
      this.hooks.score(0)
      this.sites = (
        this.targets ?? [
          [0, 6],
          [1.5, 12],
          [-0.6, 18],
          [0.2, 25],
          [3.6, 32],
        ]
      ).map(([x, y]) => {
        let site = nearby(spawn, R, x, y)
        for (let j = 0; j < 20 && this.surface.blocked(mul(site, R + 0.6), 1); j++)
          site = nearby(spawn, R, x + Math.sin(j) * j * 0.32, y + Math.cos(j) * j * 0.32)
        return site
      })
    }
    return safe
  }
  travel(index: number) {
    const town = this.towns[index]
    this.reset(nearby(town.n, this.R, -3.6, -21))
    this.pitch = 0.2
    this.zoom = 1
  }
  fly() {
    if (!this.landed) return
    if (this.flight) {
      const dir = this.heading
      this.reset(this.flight, true)
      this.pitch = 0.22
      this.heading = this.facing = project(dir, norm(this.location()))
    } else {
      this.flight = norm(this.location())
      this.pitch = 0.69
      this.stopMoving()
    }
  }
  land(restart = false) {
    if (restart || !this.sites.length) this.reset()
    else this.surface.update(norm(this.location()), true)
    this.orbitRoll.stop()
    this.orbitPitch = this.pitch
    this.landed = true
    this.zoom = 1
    this.pitch = this.flying ? 0.69 : 0.2
    this.spin = false
    this.canvas.focus({ preventScroll: true })
  }
  orbit() {
    this.releaseMouse()
    this.resetSounds()
    this.stopMoving()
    this.moving = 0
    this.landed = false
    this.zoom = 1
    const n = norm(this.location())
    this.yaw = Math.atan2(n[0], n[2])
    this.pitch = Math.asin(clamp(n[1], -0.96, 0.96))
  }
  jump() {
    if (this.landed && !this.flying) this.jumpQueued = true
  }
  toss() {
    if (!this.landed || this.flying) return
    const p = this.physics.position(),
      n = norm(p)
    const id = this.physics.toss(
      add(add(p, mul(this.heading, 1.18)), mul(n, 0.5)),
      add(mul(this.heading, 8), mul(n, 3.8)),
      0.38,
    )
    this.drops[id] = id
    this.use()
    this.events |= 16
  }
  private tick() {
    const p = this.location(),
      n = norm(p)
    this.surface.update(n)
    const key = (...keys: string[]) => (keys.some((k) => this.held.has(k)) ? 1 : 0)
    this.turn((key('ArrowRight') - key('ArrowLeft')) * 5, (key('ArrowDown') - key('ArrowUp')) * 4)
    const x = key('KeyD') - key('KeyA') + this.joystick[0],
      z = key('KeyW') - key('KeyS') + this.joystick[1]
    this.heading = project(this.heading, n)
    const wish = add(mul(this.heading, z), mul(cross(this.heading, n), x))
    this.moving = clamp(len(wish))
    if (this.moving) this.facing = face(this.facing, wish, n, 1 / 60)
    if (this.flight) {
      this.flight = advance(n, norm(wish), this.moving * 1.12, this.R)
      this.heading = project(this.heading, this.flight)
      return
    }
    const touching = this.placed.some((o) => o.prop.kind === 'spring' && len(sub(o.frame.p, p)) < 0.96)
    const jump = this.jumpQueued || (touching && !this.onSpring)
    const site = this.sites[this.collected]
    if (site && len(sub(p, mul(site, this.R + 0.9))) < 1.6) {
      this.collected++
      this.events |= 32
      this.hooks.score(this.collected)
    }
    const launching = jump && this.physics.grounded()
    const speed = this.kit
      ? this.runner.step(
          this.kit,
          this.moving > 0.01,
          this.sprintToggle || this.held.has('ShiftLeft') || this.held.has('ShiftRight'),
          this.walking,
          this.physics.grounded(),
        )
      : 6
    this.physics.step(1 / 60, mul(norm(wish), speed * this.moving), jump, this.events, this.collected)
    this.events = 0
    if (this.physics.struck()) this.hooks.sound.knock(0)
    if (launching && !this.physics.grounded()) this.hooks.sound.jump()
    if (this.physics.grounded() || touching) this.onSpring = touching
    this.jumpQueued = false
  }
  private frame = (ms: number) => {
    this.raf = requestAnimationFrame(this.frame)
    if (!this.w) return
    const interval =
      this.pointer || this.orbitRoll.coasting || (this.view > 0 && this.view < 1)
        ? 0
        : this.paused || (this.reduced && !this.landed)
          ? 200
          : this.landed
            ? 0
            : 40
    if (ms - this.last < interval) return
    if (this.last && this.view === 1 && this.landed && !this.paused)
      this.renderer.budget.sample(ms - this.last)
    const d = Math.min(0.09, (ms - (this.last || ms - 16)) * 0.001)
    this.last = ms
    if (!this.paused) this.time += d
    if (this.paused) this.stopMoving()
    if (this.landed) {
      if (!this.paused) this.dt = Math.min(this.dt + d, 0.1)
      while (!this.paused && !this.physics.busy && this.dt >= 1 / 60) {
        this.tick()
        this.surface.rotate(1 / 60)
        this.dt -= 1 / 60
      }
      if (!this.paused) {
        this.physics.flush?.()
        if (this.gait.update(this.location(), this.physics.grounded(), this.flying, this.time))
          this.hooks.sound.footstep(this.gait.motion.speed, this.gait.motion.land > 0)
        this.listen()
      }
      this.hooks.pose(this.location(), this.facing)
    } else if (!this.paused) {
      this.surface.rotate(d)
      if (!this.pointer && !this.reduced && this.orbitRoll.coasting) {
        const { yaw, pitch } = this.orbitRoll.step(d, this.yaw, this.pitch)
        this.yaw = yaw
        this.pitch = pitch
      }
    }
    if (this.spin && !this.reduced && !this.paused) this.yaw = 0.2 * Math.sin(this.time * 0.075)
    this.view = clamp(this.view + (this.landed ? 1 : -1) * (this.reduced ? 1 : d * 1.03))
    const t = this.view * this.view * (3 - 2 * this.view)
    this.render(t)
    const view = t === 1 ? 'surface' : t === 0 ? 'orbit' : 'travel'
    if (this.canvas.dataset.view !== view) this.canvas.dataset.view = view
    if (this.canvas.dataset.biome !== this.w.biome) this.canvas.dataset.biome = this.w.biome
  }
  // Render the actual equipped rig into a small portrait on demand. Reuse
  // the existing WebGL context, buffers and lighting, then restore the view
  // before the browser composites the paused world.
  portrait(target: HTMLCanvasElement, angle: number) {
    if (!this.paused || !this.landed) return
    const c = this.canvas
    const gl = c.getContext('webgl2')!
    const ctx = target.getContext('2d')
    if (!ctx) return
    const z = rotate(front, up, angle)
    const h = Math.min(c.height, c.width * 1.25)
    this.renderer.begin(
      [0, 1.12, 3.8],
      [0, 0.88, 0],
      up,
      2 * Math.atan(((1.05 / 3.8) * c.height) / h),
      [0.16, 0.19, 0.19],
      'day',
      1,
      0,
    )
    gl.clearColor(0.095, 0.12, 0.13, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)
    this.renderer.lamps(zero, [[-1.6, 2.1, 1.9]])
    this.avatar.draw(
      this.avatar.pose(matrix(zero, cross(up, z), up, z), standing(), this.gear, false, !this.lamp),
      rgb(this.color),
    )
    ctx.drawImage(
      c,
      (c.width - h * 0.8) / 2,
      (c.height - h) / 2,
      h * 0.8,
      h,
      0,
      0,
      target.width,
      target.height,
    )
    this.render(1)
  }
  private render(t: number) {
    const r = this.renderer,
      worldPos = this.location(),
      n = norm(worldPos)
    const aspect = this.canvas.clientWidth / this.canvas.clientHeight
    const air = palette(this.w).air
    // The map uses exaggerated symbols. Transition through the atmosphere
    // to metre-scale tiles instead of drawing a kilometre of tiny objects.
    const haze = clamp(1 - Math.abs(t - 0.45) * 5)
    if (haze || this.canvas.style.opacity !== '1') this.canvas.style.opacity = String(1 - haze)
    if (t < 0.45) {
      const tilt = this.landed ? this.orbitPitch : this.pitch
      const direction = norm([
        Math.sin(this.yaw) * Math.cos(tilt),
        Math.sin(tilt),
        Math.cos(this.yaw) * Math.cos(tilt),
      ])
      const distance =
        mapRadius *
        Math.sqrt(1 + Math.pow(1 / (Math.tan(0.38) * Math.min(0.648, aspect * 0.756)), 2)) *
        this.zoom
      const eye = mul(direction, distance * (1 - t * 1.22))
      const offset = mul(cross(east(direction), direction), (aspect < 0.85 ? 0 : 1.55) * this.zoom)
      r.begin(eye, offset, up, 0.76, air, this.w.sky, 0, this.yaw * 0.037)
      for (let i = 0; i < this.w.moons; i++) {
        const [a, b, size] = [
          [-0.83, 0.56, 10],
          [0.89, -0.27, 6.8],
          [0.52, 0.62, 4.7],
        ][i]
        const pos = add(
          add(mul(direction, -180), mul(east(direction), a * 131 * Math.min(aspect, 1))),
          mul(cross(direction, east(direction)), b * 129),
        )
        r.draw(
          this.moon,
          matrix(pos, mul(right, size), mul(up, size), mul(front, size)),
          i % 2 ? rgb('#efa182') : rgb('#a7a5db'),
        )
      }
      r.draw(this.shapes[0])
      r.draw(this.shapes[1], undefined, white, true)
      if (this.w.landmark === 'windmill') r.draw(this.rotor, this.scene.hub.spin(this.surface.angle).matrix())
      const u = rotate(right, up, this.time * 0.012)
      r.draw(this.shapes[2], matrix(zero, u, up, cross(u, up)))
      return
    }
    const R = this.R,
      origin = mul(n, R),
      p = sub(worldPos, origin)
    const height = 72 * Math.pow(1 - t, 1.35),
      zoom = this.zoom * (this.flying ? 1.54 : aspect < 0.8 ? 1.21 : 1.07)
    const eye = add(
      add(p, mul(n, 1.1 + Math.sin(this.pitch) * 5.5 * zoom + height)),
      mul(this.heading, -Math.cos(this.pitch) * 5.5 * zoom),
    )
    const aim = add(p, mul(n, 1.07))
    const body = this.avatar.pose(
      avatarFrame(p, this.facing, n),
      this.gait.motion,
      this.gear,
      false,
      !this.lamp,
    )
    const visitors: { frame: ReturnType<AvatarRig['pose']>; delta: V; up: V; pose: Pose }[] = []
    for (const peer of this.peers.values()) {
      peer.advance(this.time)
      const delta = sub(peer.position, origin)
      if (len(delta) > 90) continue
      const up = norm(peer.position)
      const frame = this.avatar.pose(
        avatarFrame(delta, peer.facing ?? east(up), up),
        peer.gait.motion,
        peer.pose.gear ?? [],
        len(sub(delta, eye)) >= 10 + r.budget.tier * 6,
        peer.pose.unlit,
      )
      visitors.push({ frame, delta, up, pose: peer.pose })
    }
    r.begin(
      eye,
      aim,
      n,
      1.11,
      air,
      this.w.sky,
      1,
      this.yaw * 0.037,
      origin,
      this.reduced ? 0 : this.time,
      () => {
        this.surface.cast(origin, this.rotor)
        this.avatar.cast(body)
        for (const v of visitors) if (len(v.delta) < 39) this.avatar.cast(v.frame)
        if (!this.flight)
          for (const id of this.drops) {
            r.cast(
              this.ball,
              matrix(sub(this.physics.ball(id), origin), mul(right, 0.38), mul(up, 0.38), mul(front, 0.38)),
            )
          }
        for (const { prop, frame } of this.placed) {
          const offset = sub(frame.p, origin)
          if (len(offset) < 39) r.cast(this.prefabs[prop.kind], matrix(offset, frame.x, frame.y, frame.z))
        }
      },
    )
    const lanterns: V[] = []
    const light = (frame: typeof body) =>
      add(origin, point(frame.model, 0, ...point(frame.bones, joint.lantern, -0.319, 0.484, 0.047)))
    if (this.lamp && this.gear.includes('lantern')) lanterns.push(light(body))
    for (const v of visitors)
      if (lanterns.length < 3 && len(v.delta) < 9 && v.pose.gear?.includes('lantern') && !v.pose.unlit)
        lanterns.push(light(v.frame))
    this.surface.draw(origin, this.rotor, eye, aim, aspect, lanterns)
    if (!this.flight) r.draw(this.shadow, matrix(mul(n, 0.003), east(n), n, cross(east(n), n)), white, true)
    this.avatar.draw(body, rgb(this.color))
    const labels: { x: number; y: number; name: string }[] = []
    const update = this.peers.size > 0 && this.time - this.lastLabel > 0.1
    for (const { pose, frame, delta, up } of visitors) {
      if (update) {
        const marker = r.screen(add(delta, mul(up, 1.9)))
        if (marker.visible) labels.push({ x: marker.x, y: marker.y, name: pose.name })
      }
      this.avatar.draw(frame, rgb(pose.color))
    }
    if (update) {
      this.hooks.names(labels)
      this.lastLabel = this.time
    }
    for (const { prop, frame, unlit, used } of this.placed) {
      const offset = sub(frame.p, origin)
      if (len(offset) > 95) continue
      const glow = prop.kind === 'lantern' ? (unlit ? 0.26 : 1 + 0.1 * Math.sin(this.time * 5 + prop.id)) : 1
      const scale = prop.kind === 'piano' || prop.kind === 'gramophone' ? 1.4 : 1
      r.draw(this.shadow, matrix(offset, mul(frame.x, scale), frame.y, mul(frame.z, scale)), white, true)
      const t = used === undefined ? 1 : Math.min(1, (this.time - used) / 0.65)
      const hop = t < 1 ? Math.sin(Math.PI * t) : 0
      const pose =
        prop.kind === 'pine' && t < 1 ? frame.spin(0.13 * Math.sin(6 * Math.PI * t) * (1 - t)) : frame
      const bounce =
        prop.kind === 'dog'
          ? 1 + 0.025 * Math.sin(this.time * 4 + prop.id)
          : prop.kind === 'spring'
            ? 1 - 0.42 * hop
            : 1
      const base = prop.kind === 'dog' && t < 1 ? add(offset, mul(frame.y, 0.26 * hop)) : offset
      r.draw(this.prefabs[prop.kind], matrix(base, pose.x, mul(pose.y, bounce), pose.z), [glow, glow, glow])
      if (prop.kind === 'hammer') {
        const dt = this.hit?.prop === prop ? this.time - this.hit.start : 1
        const angle =
          dt < 0.17
            ? 1.18 * (1 - (dt / 0.17) ** 2)
            : 1.18 * Math.sin((Math.min(1, (dt - 0.17) / 0.28) * Math.PI) / 2)
        const pivot = sub(frame.point(-0.7, 0.81, 0), origin)
        r.draw(
          this.mallet,
          matrix(pivot, rotate(frame.x, frame.z, angle), rotate(frame.y, frame.z, angle), frame.z),
        )
      }
    }
    if (!this.flight)
      for (const id of this.drops) {
        const s = 0.38
        r.draw(
          this.ball,
          matrix(sub(this.physics.ball(id), origin), mul(right, s), mul(up, s), mul(front, s)),
          rgb(['#ffa42e', '#ff6397', '#68ffe1'][id % 3]),
        )
      }
    if (this.collected < this.sites.length) {
      const dir = this.sites[this.collected],
        loc = sub(mul(dir, R + 1.24 + 0.16 * Math.sin(this.time * 3)), origin)
      const x = rotate(east(dir), dir, Math.sin(this.time * 2) * 0.9)
      if (len(loc) < 90) r.draw(this.jewel, matrix(loc, x, dir, cross(x, dir)))
      const marker = r.screen(loc)
      this.hooks.aim(marker.x, marker.y, !marker.visible || len(loc) > 75)
    }
  }
  dispose() {
    this.releaseMouse()
    cancelAnimationFrame(this.raf)
    this.abort.abort()
    this.surface?.dispose()
    this.renderer.dispose()
  }
}
