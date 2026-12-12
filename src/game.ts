import {
  add,
  sub,
  mul,
  norm,
  cross,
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
import { blades, planet, pilot, prefab } from './planet'
import { Renderer, type Shape } from './render'
import { palette, mapRadius, mill } from './catalog'
import { nearby, advance } from './sphere'
import { Surface } from './surface'
import { PLAYER_RADIUS, type Physics } from './physics'
import type { Prop, World } from './world'
import type { Pose } from './social'

interface Hooks {
  score: (stars: number) => void
  names: (labels: { x: number; y: number; name: string }[]) => void
  pose: (pos: V, dir: V) => void
  aim: (x: number, y: number, behind: boolean) => void
}

const white: V = [1, 1, 1]

function jewel() {
  const m = new Mesh()
  for (let i = 0; i < 10; i++) {
    const point = (k: number): V => {
      const a = (tau * k) / 10,
        r = k % 2 ? 0.28 : 0.59
      return [r * Math.sin(a), r * Math.cos(a), 0]
    }
    for (const z of [-1, 1])
      m.tri(
        point(i),
        point(i + 1),
        [0, 0, z * 0.19],
        i % 2 ? rgb('#ffab19') : rgb('#fff586'),
        undefined,
        0.94,
      )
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
function avatarFrame(p: V, dir: V, walk: number, t: number, n = norm(p)) {
  const z = project(dir, n),
    x = cross(n, z)
  return matrix(add(p, mul(n, -PLAYER_RADIUS + 0.03 + Math.abs(Math.sin(t * 11)) * walk * 0.12)), x, n, z)
}

export class Game {
  private renderer: Renderer
  private surface!: Surface
  private sites: V[] = []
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
  private placed: { prop: Prop; frame: Frame }[] = []
  private onSpring = false
  private avatar: Shape
  private moon: Shape
  private ball: Shape
  private jewel: Shape
  private rotor: Shape
  private shadow: Shape
  private drops: number[] = []
  private collected = 0
  private lastLabel = 0
  private moving = 0
  private pointer?: { id: number; x: number; y: number }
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
  peers = new Map<string, Pose>()
  landed = false
  paused = false
  joystick = [0, 0]

  constructor(
    readonly canvas: HTMLCanvasElement,
    private physics: Physics,
    private hooks: Hooks,
  ) {
    const r = (this.renderer = new Renderer(canvas))
    this.avatar = r.upload(pilot('#ffffff'))
    this.moon = r.upload(moon())
    this.prefabs = {
      pine: r.upload(prefab('pine')),
      lantern: r.upload(prefab('lantern')),
      spring: r.upload(prefab('spring')),
    }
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
        if (this.pointer || this.paused) return
        this.spin = false
        canvas.setPointerCapture(e.pointerId)
        this.pointer = { id: e.pointerId, x: e.clientX, y: e.clientY }
      },
      options,
    )
    canvas.addEventListener(
      'pointermove',
      (e) => {
        const p = this.pointer
        if (p?.id !== e.pointerId || this.paused) return
        const x = e.clientX - p.x,
          y = e.clientY - p.y
        this.turn(x, y)
        p.x = e.clientX
        p.y = e.clientY
      },
      options,
    )
    canvas.addEventListener('lostpointercapture', () => (this.pointer = undefined), options)
    canvas.addEventListener(
      'wheel',
      (e) => {
        if (!this.paused) this.zoom = clamp(this.zoom + e.deltaY * 0.0007, 0.77, 1.52)
      },
      options,
    )
    window.addEventListener(
      'keydown',
      (e) => {
        if (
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
    window.addEventListener('blur', () => this.stopMoving(), options)
    document.addEventListener(
      'visibilitychange',
      () => {
        this.stopMoving()
        if (document.hidden) {
          cancelAnimationFrame(this.raf)
          this.last = 0
        } else this.raf = requestAnimationFrame(this.frame)
      },
      options,
    )
    this.raf = requestAnimationFrame(this.frame)
  }
  private turn(dx: number, dy: number) {
    this.pitch = clamp(this.pitch + (this.landed ? -1 : 1) * dy * 0.005, this.landed ? -0.18 : -1.35, 1.35)
    if (this.landed) this.heading = rotate(this.heading, norm(this.location()), -dx * 0.006)
    else this.yaw -= dx * 0.006
  }
  private stopMoving() {
    this.held.clear()
    this.joystick = [0, 0]
    this.jumpQueued = false
  }
  setWorld(w: World) {
    this.w = w
    this.setProps(w.props ?? [])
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
    this.placed = props.map((prop) => ({ prop, frame: Frame.at(new Mesh(), norm(prop.at), this.R) }))
    this.onSpring = false
  }
  placement(): V {
    if (this.flying) throw Error('Touch down first to build.')
    const pos = mul(norm(add(this.physics.position(), mul(this.heading, 2.1))), this.R)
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
  reset(requested: V = this.home, keepScore = false) {
    this.flight = undefined
    const R = this.R
    this.surface.update(requested, true)
    const safe = !this.surface.blocked(mul(requested, R + PLAYER_RADIUS), PLAYER_RADIUS - 0.005)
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
        if (!this.surface.blocked(mul(next, R + PLAYER_RADIUS), 0.53)) {
          spawn = next
          break
        }
      }
    }
    this.physics.reset(R, spawn, this.w.gravity)
    this.surface.update(spawn, true)
    this.heading = this.facing = cross(spawn, east(spawn))
    this.drops = []
    this.onSpring = false
    this.stopMoving()
    if (!keepScore) {
      this.collected = 0
      this.hooks.score(0)
      this.sites = [
        [0, 6],
        [1.5, 12],
        [-0.6, 18],
        [0.2, 25],
        [3.6, 32],
      ].map(([x, y]) => {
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
  land() {
    if (!this.sites.length) this.reset()
    else this.surface.update(norm(this.location()), true)
    this.orbitPitch = this.pitch
    this.landed = true
    this.zoom = 1
    this.pitch = this.flying ? 0.69 : 0.2
    this.spin = false
    this.canvas.focus({ preventScroll: true })
  }
  orbit() {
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
  }
  private tick() {
    const p = this.location(),
      n = norm(p)
    this.surface.update(n)
    const key = (...keys: string[]) => (keys.some((k) => this.held.has(k)) ? 1 : 0)
    this.turn((key('ArrowRight') - key('ArrowLeft')) * 5, (key('ArrowUp') - key('ArrowDown')) * 4)
    const x = key('KeyD') - key('KeyA') + this.joystick[0],
      z = key('KeyW') - key('KeyS') + this.joystick[1]
    this.heading = project(this.heading, n)
    const wish = add(mul(this.heading, z), mul(cross(this.heading, n), x))
    this.moving = clamp(len(wish))
    if (this.moving) this.facing = norm(wish)
    if (this.flight) {
      this.flight = advance(n, norm(wish), this.moving * 1.12, this.R)
      this.heading = project(this.heading, this.flight)
      return
    }
    const touching = this.placed.some((o) => o.prop.kind === 'spring' && len(sub(o.frame.p, p)) < 0.96)
    this.physics.step(
      1 / 60,
      mul(norm(wish), 6 * this.moving),
      this.jumpQueued || (touching && !this.onSpring),
    )
    if (this.physics.grounded() || touching) this.onSpring = touching
    this.jumpQueued = false
    const site = this.sites[this.collected]
    if (site && len(sub(p, mul(site, this.R + 0.9))) < 1.6) {
      this.collected++
      this.hooks.score(this.collected)
    }
  }
  private frame = (ms: number) => {
    this.raf = requestAnimationFrame(this.frame)
    if (!this.w) return
    const interval =
      this.pointer || (this.view > 0 && this.view < 1)
        ? 0
        : this.paused || (this.reduced && !this.landed)
          ? 200
          : this.landed
            ? 0
            : 40
    if (ms - this.last < interval) return
    const d = Math.min(0.09, (ms - (this.last || ms - 16)) * 0.001)
    this.last = ms
    this.time += d
    if (this.paused) this.stopMoving()
    if (this.landed) {
      if (!this.paused) this.dt += d
      while (this.dt >= 1 / 60) {
        this.tick()
        this.dt -= 1 / 60
      }
      this.hooks.pose(this.location(), this.facing)
    }
    if (this.spin && !this.reduced && !this.paused) this.yaw = 0.2 * Math.sin(this.time * 0.075)
    this.view = clamp(this.view + (this.landed ? 1 : -1) * (this.reduced ? 1 : d * 1.03))
    const t = this.view * this.view * (3 - 2 * this.view)
    this.render(t)
    if (this.canvas.dataset.biome !== this.w.biome) this.canvas.dataset.biome = this.w.biome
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
      if (this.w.landmark === 'windmill')
        r.draw(this.rotor, this.scene.hub.spin(0.62 + this.time * 0.47).matrix())
      const u = rotate(right, up, this.time * 0.012)
      r.draw(this.shapes[2], matrix(zero, u, up, cross(u, up)))
      return
    }
    const R = this.R,
      origin = mul(n, R),
      p = sub(worldPos, origin)
    const height = 72 * Math.pow(1 - t, 1.35),
      zoom = this.zoom * (this.flying ? 1.54 : 1)
    const eye = add(
      add(p, mul(n, 1.1 + Math.sin(this.pitch) * 5.5 * zoom + height)),
      mul(this.heading, -Math.cos(this.pitch) * 5.5 * zoom),
    )
    const aim = add(p, mul(n, 0.85))
    r.begin(eye, aim, n, 1.11, air, this.w.sky, 1, this.yaw * 0.037)
    this.surface.draw(origin, this.rotor, this.time, eye, aim, aspect)
    if (!this.flight) r.draw(this.shadow, matrix(mul(n, 0.003), east(n), n, cross(east(n), n)), white, true)
    r.draw(this.avatar, avatarFrame(p, this.facing, this.moving, this.time, n), rgb(this.color))
    const labels: { x: number; y: number; name: string }[] = []
    const update = this.time - this.lastLabel > 0.1 && this.peers.size > 0
    for (const pose of this.peers.values()) {
      if (len(sub(pose.position, origin)) > 90) continue
      const dir = pose.direction ?? east(norm(pose.position))
      if (update) {
        const marker = r.screen(sub(add(pose.position, mul(norm(pose.position), 1.85)), origin))
        if (marker.visible) labels.push({ x: marker.x, y: marker.y, name: pose.name })
      }
      r.draw(
        this.avatar,
        avatarFrame(sub(pose.position, origin), dir, 0, this.time, norm(pose.position)),
        rgb(pose.color),
      )
    }
    if (update) {
      this.hooks.names(labels)
      this.lastLabel = this.time
    }
    for (const { prop, frame } of this.placed) {
      const offset = sub(frame.p, origin)
      if (len(offset) > 95) continue
      const glow = prop.kind === 'lantern' ? 1 + 0.1 * Math.sin(this.time * 5 + prop.id) : 1
      r.draw(this.prefabs[prop.kind], matrix(offset, frame.x, frame.y, frame.z), [glow, glow, glow])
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
    cancelAnimationFrame(this.raf)
    this.abort.abort()
    this.surface?.dispose()
    this.renderer.dispose()
  }
}
