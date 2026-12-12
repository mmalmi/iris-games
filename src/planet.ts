import { add, dot, len, mix, mul, norm, random, rgb, spherical, sub, tau, type V } from './math'
import { mapRadius as R, elevation, landColor, mill, palette, start, starSites } from './catalog'
import { Frame, Mesh, sphere } from './mesh'
import type { Prop, World } from './world'

const wood = rgb('#884833'),
  dark = rgb('#293555'),
  cream = rgb('#fff1c8'),
  red = rgb('#ef4539'),
  gold = rgb('#ffb324')
const stone = rgb('#828899'),
  cloud = rgb('#fffaff')
type Paint = ReturnType<typeof palette>
type Collider = { center: V; radius: number }

export function tree(f: Frame, size: number, w: World, p: Paint, random: () => number) {
  const scale = (x: number) => size * x
  f.cone(-0.16, scale(0.66), scale(0.082), scale(0.046), wood, 6)
  const c = mix(p.leaf, p.bud, random() * 0.78)
  if (w.biome === 'dune') {
    f.cone(0, size, scale(0.18), scale(0.143), c, 7)
    for (const i of [-1, 1]) {
      const y = scale(0.44 + i * 0.1)
      f.box([scale(i * 0.21), y, 0], [scale(0.37), scale(0.12), scale(0.12)], c)
      f.offset([scale(i * 0.33), y, 0]).cone(0, scale(0.26), scale(0.09), scale(0.079), c, 6)
    }
    f.oval([0, size, 0], [scale(0.11), scale(0.087), scale(0.11)], p.bloom)
  } else if ((w.biome === 'meadow' || w.biome === 'frost' || w.biome === 'ember') && random() < 0.72) {
    for (let i = 0; i < 3; i++) {
      const y = scale(0.21 + i * 0.18),
        r = scale(0.33 - i * 0.053)
      f.cone(y, scale(0.5), r, 0, mul(c, 0.78 + 0.2 * i), 7)
      if (w.biome === 'frost') f.cone(y + scale(0.119), scale(0.406), r * 0.81, 0, cloud, 7)
    }
  } else {
    const pink = w.biome === 'meadow' && random() < 0.18
    const base = pink ? rgb('#ff897f') : mix(c, p.bud, 0.6)
    for (let i = 0; i < 3; i++) {
      const r = scale(0.31 - i * 0.028)
      f.oval(
        [scale(i === 0 ? 0 : i === 1 ? -0.22 : 0.22), scale(i === 0 ? 0.81 : 0.59), 0],
        [r, r * 1.04, r],
        mul(base, 1.08 - 0.09 * i),
        1,
      )
    }
  }
}

export function building(f: Frame, w: World, p: Paint) {
  const type = w.landmark
  if (type === 'none') return
  if (type === 'crystals') {
    for (let j = 0; j < 5; j++) {
      const h = 7 - Math.abs(j - 2) * 1.9
      const a = f.offset([(j - 2) * 1.35, -0.3, Math.sin(j) * 0.5]).spin((2 - j) * 0.24)
      a.cone(0, h, 1.05, 0.74, p.bloom, 5)
      a.cone(h, 2, 0.74, 0, cream, 5)
    }
    return
  }
  if (type === 'cabin') {
    f.box([0, 1.45, 0], [5.6, 3.55, 4.4], wood)
    for (const i of [-1, 1])
      f.offset([1.54 * i, 4, 0])
        .spin(-i * 0.62)
        .box([0, 0, 0], [4.1, 0.42, 5.4], w.biome === 'frost' ? cloud : red)
    f.mesh.tri(f.point(-2.8, 3.2, 2.2), f.point(2.8, 3.2, 2.2), f.point(0, 5.1, 2.2), wood)
    f.box([1.7, 4.25, -1], [0.78, 2.6, 0.8], stone)
    for (const i of [-1, 1]) f.box([1.71 * i, 1.75, 2.23], [0.98, 1.07, 0.15], gold)
  } else {
    const lighthouse = type === 'lighthouse'
    f.cone(-0.38, 0.95, 2.88, 2.72, stone, 12)
    for (let j = 0; j < 5; j++)
      f.cone(
        0.57 + 1.3 * j,
        1.3,
        2.54 - j * 0.185,
        2.54 - (j + 1) * 0.185,
        lighthouse && j % 2 ? red : cream,
        12,
      )
    f.cone(7.05, 0.32, 2.26, 2.26, lighthouse ? dark : wood, 12)
    if (lighthouse) {
      f.cone(7.37, 1.93, 1.42, 1.42, gold, 10)
      for (let i = 0; i < 8; i++)
        f.box([1.39 * Math.cos((i * tau) / 8), 8.35, 1.39 * Math.sin((i * tau) / 8)], [0.18, 2, 0.18], dark)
    }
    const roof = lighthouse ? 9.3 : 7.36
    f.cone(roof, 2.45, 2.3, 0.24, red, 12)
    f.cone(roof + 2.45, 0.54, 0.11, 0.08, wood)
    f.box([0.63, roof + 2.82, 0], [1.32, 0.62, 0.06], red)
    for (let i = 0; i < 3; i++) {
      const h = 2 + i * 1.7
      for (const s of [-1, 1]) {
        const a = f.offset([s * (1.93 - i * 0.25), h, 1.21])
        a.box([0, 0, 0], [0.22, 0.91, 0.72], dark)
        a.box([s * 0.12, 0, 0.14], [0.09, 0.61, 0.41], gold)
      }
    }
  }
  const z = type === 'cabin' ? 2.27 : 2.47
  f.box([0, 1, z], [1.32, 2.33, 0.36], wood)
  f.box([0, 1, z + 0.21], [0.98, 2.12, 0.15], dark)
  f.oval([0.32, 1, z + 0.36], [0.086, 0.086, 0.086], gold)
  for (const s of [-1, 1]) {
    for (let j = 0; j < 3; j++) f.box([s * (3 + j), 0.44, 2.6], [0.21, 1.47, 0.21], cream)
    f.box([s * 4, 0.74, 2.61], [2.65, 0.23, 0.17], cream)
  }
}

export function blades() {
  const mesh = new Mesh(),
    f = new Frame(mesh)
  for (let i = 0; i < 4; i++) {
    const a = f.spin((i * tau) / 4)
    a.box([0, 2.28, 0], [0.19, 4.65, 0.2], wood)
    a.box([0.55, 2.95, 0], [0.98, 3.35, 0.105], cream)
    a.box([0.55, 4.36, 0.06], [1, 0.31, 0.06], red)
  }
  f.oval([0, 0, 0.08], [0.48, 0.48, 0.35], gold, 1)
  return mesh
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
    const color = mul(landColor(elevation(n, w), p), 0.955 + 0.09 * rnd())
    mesh.tri(mul(a, R), mul(b, R), mul(c, R), color, n)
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
  f.box([0, 0.7, -0.44], [0.22, 0.045, 0.02], cream)
  for (const i of [-1, 1]) {
    f.oval([i * 0.18, 0.18, 0.04], [0.15, 0.22, 0.186], dark, 1)
    f.oval([i * 0.346, 0.61, 0], [0.13, 0.263, 0.14], suit, 1)
    f.oval([i * 0.369, 0.445, 0], [0.125, 0.139, 0.145], dark, 1)
  }
  f.oval([0, 1.153, 0], [0.49, 0.468, 0.444], suit, 2)
  f.oval([0, 1.159, 0.176], [0.443, 0.353, 0.36], glass, 2)
  f.oval([-0.14, 1.3, 0.478], [0.086, 0.042, 0.034], cloud, 1, 0.6)
  f.cone(1.47, 0.362, 0.024, 0.024, dark, 5)
  f.oval([0, 1.83, 0], [0.072, 0.072, 0.072], suit, 1, 0.6)
  return mesh
}
