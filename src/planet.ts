import { add, dot, len, mix, mul, norm, random, rgb, spherical, sub, tau, type V } from './math'
import { mapRadius as R, elevation, landColor, mill, palette, start, starSites } from './catalog'
import { Frame, Mesh, sphere } from './mesh'
import { woodland } from './grove'
import type { Prop, World } from './world'
import { building } from './landmarks'
export { building, blades } from './landmarks'

const wood = rgb('#884833'),
  dark = rgb('#293555'),
  cream = rgb('#fff1c8'),
  red = rgb('#ef4539'),
  gold = rgb('#ffb324')
const cloud = rgb('#fffaff')
type Paint = ReturnType<typeof palette>
type Collider = { center: V; radius: number }

// Keep the original scatter stream identical at all detail levels. Branches
// and leaf shapes consume an independent seed so they cannot move other trees.
export function tree(f: Frame, size: number, w: World, p: Paint, random: () => number, detail = true) {
  const seed = Math.floor(random() * 4294967296)
  if (w.biome === 'meadow' || w.biome === 'frost' || w.biome === 'ember') {
    const cone = random() < 0.72
    if (!cone && w.biome === 'meadow') random()
  }
  woodland(f, size, w, p, seed, detail)
}

export function planet(w: World) {
  const mesh = new Mesh(),
    shade = new Mesh(),
    sky = new Mesh(),
    p = palette(w),
    obstacles: Collider[] = []
  const rnd = random(w.seed)
  sphere(5, (a, b, c) => {
    const n = norm(add(add(a, b), c))
    const h = elevation(n, w),
      color = mul(landColor(h, p), 0.955 + 0.09 * rnd())
    mesh.tri(mul(a, R), mul(b, R), mul(c, R), color, n, h < -0.045 ? 3 : 2)
  })
  const frame = Frame.at(mesh, mill, R)
  building(frame, w, p)
  if (w.landmark !== 'none') {
    Frame.at(shade, mill, R).shadow(4.4)
    for (const height of [1.32, 3.2, 5.3])
      obstacles.push({ center: frame.point(0, height, 0), radius: height === 5.3 ? 1.83 : 2.59 })
    for (let j = 0; j < 9; j++) {
      const q = Frame.at(mesh, norm(frame.point(0.45 * Math.sin(j * 0.7), 0, 3 + j * 1.1)), R)
      q.oval([0, 0, 0], [0.86, 0.095, 0.64], mix(p.sand, cream, 0.65), 1)
    }
  }
  // Separate seeds keep the other layers in place when an author edits one.
  for (const [kind, count, seed] of [
    ['tree', w.trees, 202],
    ['rock', w.rocks, 352],
    ['flower', w.flowers, 658],
  ] as const) {
    const rng = random(w.seed ^ seed)
    let placed = 0
    const garden: V[] =
      kind === 'tree'
        ? [
            [0.27, 0.28, 1],
            [-0.23, 0.32, 1],
            [0.33, 0.42, 1],
            [-0.34, 0.27, 1],
            [0.24, 0.18, 1],
            [-0.25, 0.134, 1],
          ]
        : []
    for (let attempt = 0; attempt < 2200 && placed < count; attempt++) {
      const n = attempt < garden.length ? norm(garden[attempt]) : spherical(2 * rng() - 1, tau * rng())
      if (
        (w.landmark !== 'none' && (dot(n, mill) > 0.978 || (n[2] > 0.85 && Math.abs(n[0] - 0.1) < 0.116))) ||
        dot(n, start) > 0.995
      )
        continue
      if (kind !== 'flower' && starSites.some((s) => dot(s, n) > 0.995)) continue
      const h = elevation(n, w)
      if (h < (kind === 'rock' ? -0.25 : 0.063) && attempt >= garden.length) continue
      const f = Frame.at(mesh, n, R, rng() * tau)
      const size = kind === 'tree' ? 2.4 + rng() * 3.05 : kind === 'rock' ? 0.6 + rng() * 1.41 : 0.5
      const radius = kind === 'tree' ? size * 0.14 : size * 0.84
      if (obstacles.some((o) => len(sub(o.center, f.p)) < o.radius + radius + (kind === 'flower' ? 0 : 1.55)))
        continue
      placed++
      if (kind === 'flower') {
        const bloom = rng() < 0.41 ? p.bloom : rng() < 0.5 ? gold : cream
        for (let i = 0; i < 3; i++) {
          const a = f.offset([(rng() - 0.5) * 0.8, 0, (rng() - 0.5) * 0.8]),
            height = 0.21 + rng() * 0.27
          a.cone(0, height, 0.034, 0.02, p.leaf, 3)
          a.oval([0, height, 0], [0.128, 0.13, 0.12], bloom)
        }
        continue
      }
      Frame.at(shade, n, R).shadow(size * (kind === 'tree' ? 0.48 : 1.18))
      obstacles.push({ center: f.point(0, radius * 0.58, 0), radius })
      if (kind === 'tree') tree(f, size, w, p, rng)
      else {
        const c = mul(p.rock, 0.7 + rng() * 0.5)
        f.oval([0, 0.12 * size, 0], [size, size * 0.91, size * 0.81], c, 1)
        f.oval([size, 0.05, 0], [size * 0.55, size * 0.39, size * 0.67], mul(c, 1.18))
      }
    }
  }
  const randomCloud = random(w.seed + 98)
  for (let i = 0; i < 13; i++) {
    const n = spherical(2 * randomCloud() - 1, tau * randomCloud())
    const f = Frame.at(sky, n, R + 6.5 + randomCloud() * 3)
    const s = 1 + randomCloud()
    for (let j = -1; j < 2; j++)
      f.oval([j * s * 1.43, j === 0 ? 0.47 : 0, 0], [s * 1.55, s * (j === 0 ? 0.9 : 0.55), s], cloud, 1)
  }
  return { mesh, shade, sky, obstacles, hub: frame.offset([0, 6.42, 2.64]) }
}

export function prefab(kind: Prop['kind']) {
  const m = new Mesh(),
    f = new Frame(m)
  if (kind === 'spring') {
    f.cone(-0.04, 0.36, 0.19, 0.15, cream)
    f.oval([0, 0.37, 0], [0.73, 0.26, 0.73], red, 2)
    for (let i = 0; i < 6; i++)
      f.oval(
        [Math.sin((tau * i) / 6) * 0.41, 0.57, Math.cos((tau * i) / 6) * 0.41],
        [0.089, 0.034, 0.089],
        cream,
        1,
      )
    f.oval([0, 0.62, 0], [0.14, 0.036, 0.14], cream, 1)
  } else if (kind === 'lantern') {
    f.cone(-0.05, 1.58, 0.11, 0.08, wood)
    f.cone(1.48, 0.13, 0.4, 0.34, dark)
    f.oval([0, 1.89, 0], [0.33, 0.42, 0.33], rgb('#fff380'), 1, 1)
    f.cone(2.19, 0.3, 0.45, 0, red, 6)
  } else {
    f.cone(-0.1, 1, 0.2, 0.11, wood)
    for (let j = 0; j < 3; j++)
      f.cone(0.5 + j * 0.61, 1.72, 0.97 - j * 0.185, 0, mul(rgb('#2bb896'), 0.7 + 0.17 * j))
  }
  return m
}

export function pilot(color: string) {
  const mesh = new Mesh(),
    f = new Frame(mesh)
  const suit = mul(rgb(color), 1.25),
    glass = rgb('#163350')
  f.oval([0, 0.61, 0], [0.34, 0.42, 0.25], suit, 1)
  f.box([0, 0.63, -0.225], [0.52, 0.62, 0.31], dark)
  f.box([0, 0.64, -0.39], [0.36, 0.36, 0.076], suit)
  const trim = rgb('#c0d8f8')
  f.box([0, 0.64, -0.442], [0.298, 0.244, 0.04], glass)
  for (let i = 0; i < 3; i++) f.box([0, 0.573 + i * 0.062, -0.467], [0.203, 0.025, 0.02], trim)
  for (const d of [-1, 1]) {
    f.offset([d * 0.226, 0.6, -0.33]).cone(-0.258, 0.47, 0.06, 0.06, trim, 8)
    f.box([d * 0.219, 0.78, -0.356], [0.115, 0.092, 0.096], glass)
    const ear = f.offset([d * 0.464, 1.15, 0.016]).spin(Math.PI / 2)
    ear.cone(-0.062, 0.124, 0.139, 0.139, dark, 14)
    ear.cone(-0.078, 0.156, 0.104, 0.104, trim, 14)
    ear.cone(-0.087, 0.174, 0.071, 0.071, suit, 14)
    f.box([d * 0.162, 0.978, -0.409], [0.073, 0.04, 0.05], cream)
    f.offset([d * 0.18, 0, 0.03]).cone(0.055, 0.078, 0.161, 0.163, trim, 9)
  }
  f.cone(0.803, 0.11, 0.345, 0.359, dark, 16)
  f.cone(0.826, 0.035, 0.365, 0.365, cream, 16)
  f.oval([0, 1.147, -0.401], [0.176, 0.126, 0.055], glass, 1)
  for (let i = -1; i <= 1; i++) f.oval([i * 0.068, 1.146, -0.455], [0.02, 0.026, 0.014], cream, 0, 0.9)
  f.cone(1.59, 0.07, 0.092, 0.06, dark, 10)
  for (const i of [-1, 1]) {
    f.oval([i * 0.18, 0.18, 0.04], [0.15, 0.22, 0.186], dark, 1)
    f.oval([i * 0.346, 0.61, 0], [0.13, 0.263, 0.14], suit, 1)
    f.oval([i * 0.369, 0.445, 0], [0.125, 0.139, 0.145], dark, 1)
  }
  f.oval([0, 1.153, 0], [0.49, 0.468, 0.444], suit, 3)
  f.oval([0, 1.159, 0.176], [0.443, 0.353, 0.36], glass, 2)
  f.oval([-0.14, 1.3, 0.478], [0.086, 0.042, 0.034], cloud, 1, 0.6)
  f.cone(1.47, 0.362, 0.024, 0.024, dark, 5)
  f.oval([0, 1.83, 0], [0.072, 0.072, 0.072], suit, 1, 0.6)
  return mesh
}
