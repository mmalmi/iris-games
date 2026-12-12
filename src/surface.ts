import {
  add,
  sub,
  mul,
  norm,
  len,
  dot,
  mix,
  spherical,
  random,
  rgb,
  tau,
  east,
  cross,
  matrix,
  type V,
} from './math'
import { nearby, sample, tiles, type Tile } from './sphere'
import { elevation, landColor, mill, palette } from './catalog'
import { Frame, Mesh } from './mesh'
import { building, tree } from './planet'
import type { World } from './world'
import type { Physics } from './physics'
import type { Renderer, Shape } from './render'

import { post, trunk, box, overlaps, type Solid as Obstacle } from './obstacles'
type Town = { name: string; n: V; landmark: World['landmark'] }
const bladeRate = 0.47
type Chunk = {
  extent: number
  origin: V
  model: Shape
  shadows?: Shape
  obstacles: Obstacle[]
  rotor?: Frame
}

export function villages(w: World): Town[] {
  const out: Town[] = [{ name: 'Beacon Hill', n: mill, landmark: w.landmark }]
  const rand = random(w.seed + 361)
  const names = ['Pinecross', 'Bell Bay', 'Far Haven', 'Rosewood', 'Northlight', 'Brighton', 'Summit']
  for (let i = 0; i < 500 && out.length <= names.length; i++) {
    const n = spherical(rand() * 1.9 - 0.95, rand() * tau)
    if (elevation(n, w) > 0.31 && out.every((t) => dot(t.n, n) < 0.88))
      out.push({
        n,
        name: names[out.length - 1],
        landmark: (['lighthouse', 'windmill', 'crystals', 'cabin'] as const)[out.length % 4],
      })
  }
  return out
}

function town(w: World, spot: Town, index: number) {
  const { n } = spot,
    R = w.radius,
    p = palette(w),
    chunk = new Mesh(),
    shade = new Mesh(),
    obstacles: Obstacle[] = []
  const rand = random(w.seed + index * 137)
  const origin = mul(n, R)
  const at = (x: number, y: number, mesh = chunk, turn = 0) => Frame.at(mesh, nearby(n, R, x, y), R, turn)
  const hub = at(0, 0)
  const type = spot.landmark
  building(hub, { ...w, landmark: type }, p)
  // Extend the axle past the doorway so there is room to walk under the sails.
  const rotor = type === 'windmill' ? hub.offset([0, 5.84, 3.38]) : undefined
  if (rotor) hub.box([0, 5.84, 2.4], [0.46, 0.46, 2], rgb('#773f39'))
  if (type !== 'none') {
    at(0, 0, shade).shadow(3.9, 0.038)
    if (type === 'cabin') obstacles.push(box(hub, [0, 1.9, 0], [5.6, 3.8, 4.4]))
    else if (type === 'crystals') {
      for (let j = 0; j < 5; j++) {
        const height = 7 - Math.abs(j - 2) * 1.9
        obstacles.push(
          post(hub.offset([(j - 2) * 1.35, -0.3, Math.sin(j) * 0.5]).spin((2 - j) * 0.24), height, 0.92),
        )
      }
    } else
      obstacles.push(
        post(hub, 2.1, 2.63),
        post(hub.offset([0, 2.1, 0]), 5.25, 2.1),
        post(hub.offset([0, 7.35, 0]), 1.85, 1.52),
      )
    if (type !== 'crystals')
      for (const sign of [-1, 1]) obstacles.push(box(hub, [sign * 4, 0.57, 2.6], [2.65, 1.14, 0.22]))
  }
  const roofColors = ['#cf4d29', '#2e7998', '#463178', '#dc6628', '#c43e49'].map(rgb)
  const paint = ['#f5ba66', '#ffefd7', '#ffd395', '#e88152', '#f4e3ba'].map(rgb)
  const pane = rgb('#323856'),
    trim = rgb('#fff7cf'),
    wood = rgb('#773f39')
  for (const side of [-1, 1]) {
    for (let j = 0; j < 7; j++) {
      const x = side * (11 + rand() * 2.5),
        y = j * 11 - 33 + rand() * 2
      const f = at(x, y, chunk, -side * 1.35 + rand() * 0.28),
        h = 2.8 + Math.round(rand()) * 2.15
      const wall = paint[Math.floor(rand() * paint.length)],
        roof = roofColors[Math.floor(rand() * roofColors.length)]
      f.box([0, h * 0.5 - 0.08, 0], [6, h + 0.28, 5.2], wall)
      for (const z of [-2.6, 2.6])
        f.mesh.tri(f.point(-3, h, z), f.point(3, h, z), f.point(0, h + 1.95, z), wall)
      for (const d of [-1, 1]) {
        f.offset([1.62 * d, h + 0.96, 0])
          .spin(-d * 0.59)
          .box([0, 0, 0], [4.07, 0.3, 6.12], roof)
        for (let level = 1.47; level < h; level += 2.1) {
          f.box([d * 1.85, level, 2.66], [1.22, 1.22, 0.19], pane)
          f.box(
            [d * 1.85, level, 2.77],
            [0.98, 0.96, 0.08],
            w.sky === 'day' ? rgb('#92e1ee') : rgb('#ffc851'),
          )
          f.box([d * 1.85, level, 2.82], [0.08, 1.08, 0.04], trim)
          f.box([d * 1.85, level, 2.82], [1.08, 0.08, 0.04], trim)
        }
        f.box([d * 2.85, h * 0.5, 2.64], [0.24, h, 0.21], wood)
      }
      f.box([0, 1.05, 2.67], [1.26, 2.18, 0.13], wood)
      f.box([0, 2.25, 2.87], [1.67, 0.2, 0.77], roof)
      f.box([-1.9, h + 1.54, -1], [0.89, 2.33, 0.87], wood)
      f.box([-1.9, h + 2.75, -1], [1, 0.23, 1], pane)
      f.box([0, 0.12, 0], [6.24, 0.46, 5.42], pane)
      at(x, y, shade).shadow(4.8, 0.04)
      obstacles.push(box(f, [0, h / 2, 0], [6, h + 0.22, 5.2]))
      if (w.trees > 0) {
        const g = at(x + side * 2, y + 5.25)
        const size = 4 + rand() * 3
        tree(g, size, w, p, rand)
        obstacles.push(...trunk(g, size, w.biome))
      }
    }
    for (let i = 0; i < 4; i++) {
      const f = at(side * 5.5, -11 + i * 14)
      obstacles.push(post(f, 2.63, 0.095), { center: f.point(0, 2.78, 0), radius: 0.34 })
      f.cone(-0.04, 2.6, 0.096, 0.06, wood, 6)
      f.oval([0, 2.78, 0], [0.32, 0.36, 0.32], rgb('#ffdd77'), 1, 0.85)
      f.cone(3.03, 0.22, 0.46, 0.015, pane, 7)
    }
  }
  // Paving follows the planet's curvature even on the smallest worlds.
  for (let i = -21; i <= 21; i++) {
    const f = at(0, i * 1.93)
    f.box([0, 0.004, 0], [5.3, 0.028, 1.94], mix(p.sand, p.rock, 0.24 + rand() * 0.08))
    for (const sign of [-1, 1]) f.box([sign * 2.82, 0.017, 0], [0.28, 0.05, 1.78], mix(p.rock, trim, 0.54))
  }
  return {
    origin,
    extent: 47,
    mesh: chunk,
    shade,
    obstacles,
    rotor,
  }
}

function patch(w: World, t: Tile, towns: Town[]) {
  const origin = mul(t.center, w.radius),
    mesh = new Mesh(),
    shade = new Mesh(),
    obstacles: Obstacle[] = []
  const p = palette(w),
    rng = random(Math.imul(t.id, 91771) ^ w.seed)
  const n = (x: number, y: number) => sample(t.face, t.x + t.side * x, t.y + t.side * y)
  const cuts = 6
  function terrain(a: V, b: V, c: V) {
    const dir = norm(add(add(a, b), c))
    const h = elevation(dir, w) + Math.sin(dir[0] * 109 + dir[1] * 88) * 0.018
    const color = mul(landColor(h, p), 0.927 + rng() * 0.079)
    mesh.tri(mul(a, w.radius), mul(b, w.radius), mul(c, w.radius), color, dir)
  }
  for (let x = 0; x < cuts; x++)
    for (let y = 0; y < cuts; y++) {
      const a = n(x / cuts, y / cuts),
        b = n((x + 1) / cuts, y / cuts),
        c = n(x / cuts, (y + 1) / cuts),
        d = n((x + 1) / cuts, (y + 1) / cuts)
      terrain(a, b, c)
      terrain(c, b, d)
    }
  const area = w.radius * w.radius * t.side * t.side * Math.pow(Math.max(...t.center.map(Math.abs)), 3)
  const forest =
    0.58 + 0.27 * Math.sin(52 * t.center[0] - 63 * t.center[1]) + 0.15 * Math.sin(83 * t.center[2])
  const nearbyTowns = towns.filter((a) => len(sub(a.n, t.center)) * w.radius < 60 + t.extent)
  const occupied = nearbyTowns.map((a) => ({ n: a.n, e: east(a.n), f: cross(a.n, east(a.n)) }))
  const kinds = ['tree', 'rock', 'flower'] as const
  const densities = [(w.trees * forest) / 6150, w.rocks / 11900, w.flowers / 6850]
  for (const [k, kind] of kinds.entries()) {
    const roll = random(Math.imul(t.id, 50191) ^ w.seed ^ (k * 9931))
    const total = Math.floor(area * densities[k] + roll())
    for (let i = 0; i < total; i++) {
      const dir = n(roll(), roll()),
        h = elevation(dir, w)
      if (h < 0.05) continue
      const pos = mul(dir, w.radius)
      const clearing = occupied.some((a) => Math.abs(dot(pos, a.e)) < 18 && Math.abs(dot(pos, a.f)) < 43)
      if (clearing && kind !== 'flower') continue
      if (clearing && occupied.some((a) => Math.abs(dot(pos, a.e)) < 3.1)) continue
      const frame = Frame.at(mesh, dir, w.radius, roll() * tau)
      if (kind === 'tree') {
        const height = 3.1 + roll() * 5.4
        tree(frame, height, w, p, roll)
        obstacles.push(...trunk(frame, height, w.biome))
        Frame.at(shade, dir, w.radius).shadow(height * 0.36, 0.026)
      } else if (kind === 'rock') {
        const r = 0.45 + 1.43 * roll()
        frame.oval([0, 0.11, 0], [r, 0.89 * r, 0.94 * r], mul(p.rock, 0.7 + 0.53 * roll()), 1)
        obstacles.push({ center: pos, radius: r * 0.88 })
        Frame.at(shade, dir, w.radius).shadow(r * 1.35, 0.034)
      } else {
        const height = 0.14 + roll() * 0.34
        const color = roll() < 0.5 ? p.bloom : rgb('#fff18b')
        frame.cone(0, height, 0.04, 0.02, p.leaf, 3)
        frame.oval([0, height, 0], [0.137, 0.13, 0.13], color)
      }
    }
  }
  return { origin, extent: t.extent + 8, mesh, shade, obstacles }
}

export class Surface {
  angle = 0.6
  rotate(dt: number) {
    this.angle = (this.angle + dt * bladeRate) % tau
  }
  private chunks = new Map<number, Chunk>()
  readonly towns: Town[]
  private last?: V
  private obstacles: Obstacle[] = []
  private placed: Obstacle[] = []
  setObjects(objects: Obstacle[]) {
    this.placed = objects
    this.last = undefined
  }
  constructor(
    private world: World,
    private renderer: Renderer,
    private physics: Physics,
  ) {
    this.towns = villages(world)
  }
  private upload(data: ReturnType<typeof patch> & { rotor?: Frame }): Chunk {
    const bake = (m: Mesh) => {
      for (let i = 0; i < m.data.length; i += 10) for (let k = 0; k < 3; k++) m.data[i + k] -= data.origin[k]
      return this.renderer.upload(m)
    }
    const chunk = {
      extent: data.extent,
      origin: data.origin,
      obstacles: data.obstacles,
      model: bake(data.mesh),
      shadows: data.shade.data.length ? bake(data.shade) : undefined,
      rotor: data.rotor,
    }
    if (data.rotor) data.rotor.mesh.data = []
    return chunk
  }
  private drop(chunk: Chunk) {
    this.renderer.discard(chunk.model)
    if (chunk.shadows) this.renderer.discard(chunk.shadows)
  }
  update(n: V, force = false) {
    const r = this.world.radius
    if (!force && this.last && len(sub(n, this.last)) * r < 15) return
    this.last = n
    const required = new Set<number>()
    for (const t of tiles(n, r, 106)) {
      required.add(t.id)
      if (!this.chunks.has(t.id)) this.chunks.set(t.id, this.upload(patch(this.world, t, this.towns)))
    }
    this.towns.forEach((v, i) => {
      if (len(sub(v.n, n)) * r > 157) return
      const id = -1 - i
      required.add(id)
      if (!this.chunks.has(id)) this.chunks.set(id, this.upload(town(this.world, v, i)))
    })
    for (const [id, chunk] of this.chunks)
      if (!required.has(id)) {
        this.drop(chunk)
        this.chunks.delete(id)
      }
    const here = mul(n, r)
    this.obstacles = this.placed.filter((o) => len(sub(o.center, here)) < 49)
    for (const c of this.chunks.values())
      for (const o of c.obstacles) if (len(sub(o.center, here)) < 49) this.obstacles.push(o)
    this.physics.replaceObstacles([])
    for (const o of this.obstacles) {
      if ('half' in o) this.physics.box(o.center, o.axis, o.up, o.half)
      else if ('up' in o) this.physics.trunk(o.center, o.up, o.halfHeight, o.radius)
      else this.physics.obstacle(o.center, o.radius)
    }
    for (const { rotor } of this.chunks.values()) {
      if (rotor && len(sub(rotor.p, here)) < 65)
        this.physics.rotor(rotor.p, rotor.z, rotor.y, this.angle, bladeRate)
    }
  }
  blocked(position: V, size: number) {
    return this.obstacles.some((o) => overlaps(o, position, size))
  }
  grove(position: V) {
    let density = 0
    for (const o of this.obstacles) {
      if ('tree' in o && o.tree) density += Math.max(0, 1 - len(sub(o.center, position)) / 22)
    }
    return Math.min(1, density / 3)
  }
  draw(origin: V, rotor: Shape, eye: V, aim: V, aspect: number) {
    const forward = norm(sub(aim, eye))
    const halfAngle = Math.atan(Math.tan(0.555) * Math.hypot(aspect, 1))
    const cos = Math.cos(halfAngle),
      sin = Math.sin(halfAngle)
    for (const chunk of this.chunks.values()) {
      const delta = sub(chunk.origin, origin),
        toChunk = sub(delta, eye)
      const depth = dot(toChunk, forward)
      const lateral = Math.sqrt(Math.max(0, dot(toChunk, toChunk) - depth * depth))
      if (depth < -chunk.extent || lateral * cos - depth * sin > chunk.extent) continue
      const m = matrix(delta)
      this.renderer.draw(chunk.model, m)
      if (chunk.shadows) this.renderer.draw(chunk.shadows, m, undefined, true)
      if (chunk.rotor) {
        const f = chunk.rotor.spin(this.angle)
        f.p = sub(f.p, origin)
        this.renderer.draw(rotor, f.matrix())
      }
    }
  }
  dispose() {
    for (const chunk of this.chunks.values()) this.drop(chunk)
    this.chunks.clear()
  }
}
