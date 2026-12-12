import { type palette } from './catalog'
import { add, mix, mul, norm, random, rgb, spherical, tau, type V } from './math'
import { Frame, sphere } from './mesh'
import type { World } from './world'

type Paint = ReturnType<typeof palette>
type Roll = () => number
const bark = rgb('#735341'),
  warm = rgb('#ffdd77'),
  snow = rgb('#f9fdff')
const polar = (a: number, r: number, y: number): V => [Math.sin(a) * r, y, Math.cos(a) * r]

// An angular root flare or a short branch growing towards a cluster of leaves.
function spur(f: Frame, a: number, y: number, r: number, end: number, width: number, color: V) {
  const tip = f.point(...polar(a, r, end))
  const top = f.point(0, y + width, 0),
    low = f.point(0, y - width, 0)
  const left = f.point(...polar(a - 1, width, y)),
    right = f.point(...polar(a + 1, width, y))
  f.mesh.tri(left, tip, top, color)
  f.mesh.tri(tip, right, top, mul(color, 0.86))
  f.mesh.tri(tip, left, low, color)
  f.mesh.tri(right, tip, low, color)
}

// Keep shading continuous over a spray even where its edge splits into tips.
// Position, normal, tint and foliage material form one packed Mesh vertex.
function leafVertex(f: Frame, at: V, direction: V, tint: V) {
  const [x, y, z] = direction
  const n = norm(add(add(mul(f.x, x), mul(f.y, y)), mul(f.z, z)))
  return [...f.point(...at), ...n, ...tint, 13]
}

const spruce = rgb('#37623d'),
  spring = rgb('#8dac4a')
const goldenAngle = Math.PI * (3 - Math.sqrt(5))

function fir(f: Frame, leaf: V, frosted: boolean, detail: boolean, roll: Roll) {
  const breadth = 0.88 + roll() * 0.25
  const color = mix(leaf, spruce, frosted ? 0.24 : 0.74)
  if (!detail) {
    for (let i = 0; i < 5; i++) {
      const radius = (0.34 - 0.053 * i) * breadth
      // Preserve broken, irregular silhouettes even beyond the near tiles.
      const y = 0.22 + i * 0.147
      const shade = mul(color, 0.64 + i * 0.083)
      const lit = frosted ? mix(shade, snow, 0.84) : mix(shade, spring, 0.29)
      const peak = leafVertex(f, [0, y + 0.406 - i * 0.031, 0], [0, 1, 0], lit)
      const ring = Array.from({ length: 10 }, (_, j) => {
        const a = (tau * j) / 10 + i * 0.51
        const reach = radius * (j % 2 ? 0.61 + roll() * 0.16 : 0.83 + roll() * 0.27)
        return leafVertex(f, polar(a, reach, y + roll() * 0.074), polar(a, 1, 0.4), j % 2 ? shade : lit)
      })
      for (let j = 0; j < ring.length; j++)
        f.mesh.data.push(...ring[j], ...ring[(j + 1) % ring.length], ...peak)
    }
    return
  }
  f.mesh.material(5, () => f.cone(0.643, 0.414, 0.048, 0.009, bark, 5))
  // Lower boughs droop under their own weight. New growth reaches upward.
  // Scatter them in a spiral to break up regular rings and leave light gaps.
  for (let i = 0; i < 48; i++) {
    const t = i / 48,
      a = i * goldenAngle + roll() * 0.5
    const h = 0.326 + 0.706 * t + roll() * 0.036
    const length = breadth * (0.326 * (1 - t) ** 0.74 + 0.027) * (0.8 + roll() * 0.29)
    const droop = length * (0.36 - t * 0.72 + roll() * 0.17)
    const spread = length * (0.31 + roll() * 0.16)
    const base = mul(color, 0.69 + t * 0.34 + roll() * 0.27)
    const light = frosted ? mix(snow, base, 0.06 + roll() * 0.13) : mix(base, spring, 0.15 + t * 0.25)
    const root = leafVertex(f, [0, h, 0], polar(a, 1, 0.4), mul(base, 0.67))
    const tip = leafVertex(f, polar(a, length, h - droop + 0.025), polar(a, 1, 0.84), light)
    const ridge = leafVertex(
      f,
      polar(a, length * 0.44, h - droop * 0.33 + spread * 0.64),
      polar(a, 0.5, 1),
      light,
    )
    const belly = leafVertex(
      f,
      polar(a, length * 0.41, h - droop * 0.74 - spread * 0.48),
      polar(a, 0.6, -1),
      mul(base, 0.69),
    )
    for (const side of [-1, 1]) {
      const flank = polar(a + (side * tau) / 4, spread, 0)
      let previous = root
      for (let j = 1; j <= 5; j++) {
        const s = j / 5
        const reach = length * (s + (j % 2 ? 0.087 : -0.055))
        const rim = add(
          polar(a, reach, h - droop * s - spread * (0.13 + roll() * 0.36)),
          mul(flank, 1.15 - s * 0.65),
        )
        const next =
          j === 5
            ? tip
            : leafVertex(
                f,
                rim,
                polar(a + side, 1, 0.3 + roll() * 0.5),
                frosted ? mix(base, light, 0.38) : base,
              )
        f.mesh.data.push(...ridge, ...previous, ...next, ...belly, ...next, ...previous)
        previous = next
      }
    }
  }
}

// Reuse the topology, but vary every cluster's proportions, contour and shade.
const hull: V[] = []
const faces: number[] = []
sphere(0, (a, b, c) => {
  for (const v of [a, b, c]) {
    if (!hull.includes(v)) hull.push(v)
    faces.push(hull.indexOf(v))
  }
})

function canopy(f: Frame, r: number, tint: V, highlight: V, noise: Roll) {
  const turn = noise() * tau
  for (let k = 0; k < 9; k++) {
    const dir: V = k ? spherical((k - 0.5) / 4 - 1, k * goldenAngle + turn) : [0, 0, 0]
    const center = mul(dir, r * (0.57 + noise() * 0.23))
    const size = k ? r * (0.39 + noise() * 0.19) : r * 0.88
    const base = mul(tint, (k ? 0.85 + dir[1] * 0.135 : 0.67) + noise() * 0.18)
    const vertices = hull.map((v) => {
      const at = add(center, mul(v, size * (0.85 + noise() * 0.35)))
      at[1] *= 0.89
      const facing = norm(add(mul(dir, 0.48), v))
      const shade = mix(mul(base, 0.86 + noise() * 0.24), highlight, Math.max(0, facing[1]) * 0.21)
      return leafVertex(f, at, facing, shade)
    })
    for (const idx of faces) f.mesh.data.push(...vertices[idx])
    if (!k) continue
    // A few independent leaves stand out against the sky beyond each clump.
    const a = k * goldenAngle + turn
    const stem = add(center, polar(a, size * 0.52, 0))
    stem[1] *= 0.89
    for (const sign of [-1, 1]) {
      const p = add(stem, polar(a + sign * 0.45, size * 0.91, size * (noise() - 0.42)))
      const mid = mix(stem, p, 0.54),
        side = polar(a + (sign * tau) / 4, size * 0.17, -size * 0.1)
      const normal = polar(a + sign * 0.55, 1, 0.77)
      const start = leafVertex(f, stem, normal, base)
      const end = leafVertex(f, p, normal, mix(base, highlight, 0.34))
      const edge = leafVertex(f, add(mid, side), normal, tint)
      const fold = leafVertex(f, add(mid, mul(side, -1)), normal, base)
      f.mesh.data.push(...start, ...end, ...edge, ...end, ...start, ...fold)
    }
  }
}

function broadleaf(f: Frame, w: World, p: Paint, leaf: V, detail: boolean, roll: Roll, noise: Roll) {
  const pink = w.biome === 'meadow' && roll() < 0.3,
    night = w.biome === 'twilight'
  const color = pink
    ? rgb('#e7a8a4')
    : w.biome === 'meadow'
      ? mix(rgb('#49712b'), rgb('#84a241'), noise())
      : mix(leaf, p.bud, 0.54)
  const highlight = night ? p.air : pink ? rgb('#ffe1ce') : w.biome === 'meadow' ? rgb('#b5c868') : warm
  // The main crown sits on three unequal forks, with berries or glowing drops
  // tucked just below the outside edge of each lower lobe.
  for (let i = 0; i < 4; i++) {
    const a = (i * tau) / 3 + roll() * 0.45
    const center = polar(a, i ? 0.24 : 0.035, i ? 0.54 + roll() * 0.13 : 0.84)
    const r = i ? 0.225 + roll() * 0.052 : 0.309
    const tint = mix(color, highlight, i ? 0.02 + roll() * 0.14 : 0.24)
    const lobe = f.offset(center)
    if (!detail) {
      const top = lobe.point(0, r, 0),
        low = lobe.point(0, -r, 0)
      for (let j = 0; j < 5; j++) {
        const x = lobe.point(...polar((j * tau) / 5, r, 0)),
          z = lobe.point(...polar(((j + 1) * tau) / 5, r, 0))
        f.mesh.tri(x, z, top, tint)
        f.mesh.tri(z, x, low, mul(tint, 0.81))
      }
      continue
    }
    canopy(lobe, r, tint, highlight, noise)
    if (i) {
      f.mesh.material(5, () => spur(f, a, 0.305, 0.235, center[1], 0.11, bark))
      const fruit = lobe.offset(polar(a, r * 0.56, -r * 0.82))
      fruit.cone(night ? -0.095 : 0, night ? 0.23 : 0.14, 0.004, 0.009, leaf, 3)
      fruit.oval(
        [0, night ? -0.102 : 0, 0],
        [0.041, night ? 0.075 : 0.042, 0.041],
        pink ? warm : p.bloom,
        0,
        night ? 0.9 : 0.12,
      )
    }
  }
}

function palm(f: Frame, p: Paint, detail: boolean, roll: Roll) {
  const origin = f.point(0, 0.66, 0)
  // Two fans with arching midribs. Lower leaves droop, upper leaves catch light.
  for (let i = 0; i < 10; i++) {
    const a = (i * tau) / 10 + roll() * 0.18,
      reach = 0.43 + roll() * 0.105
    const rise = i % 2 ? 0.32 : 0.155,
      drop = i % 2 ? 0.19 : 0.36
    const tint = mix(p.leaf, p.bud, i % 2 ? 0.74 : 0.32)
    const across = polar(a + tau / 4, 0.095, 0)
    const steps = detail ? 8 : 2
    let ridge = origin,
      left = origin,
      right = origin
    for (let j = 1; j <= steps; j++) {
      const t = j / steps
      const point = polar(a, reach * t, 0.66 + rise * Math.sin(t * 2.15) - drop * t * t)
      const next = f.point(...point)
      const tip = mix(tint, warm, t * 0.25)
      if (j !== 1) {
        f.mesh.tri(ridge, next, right, tip)
        f.mesh.tri(next, ridge, left, mul(tip, 0.84))
      }
      if (j !== steps) {
        const edge = mul(across, Math.sin(t * Math.PI) ** 0.54 * (j % 2 ? 0.72 : 1))
        point[1] -= 0.037
        const l = f.point(...add(point, mul(edge, -1))),
          r = f.point(...add(point, edge))
        if (j === 1) {
          f.mesh.tri(ridge, next, r, tip)
          f.mesh.tri(next, ridge, l, mul(tip, 0.84))
        } else {
          f.mesh.tri(right, next, r, tip)
          f.mesh.tri(next, left, l, mul(tip, 0.84))
        }
        left = l
        right = r
      }
      ridge = next
    }
  }
  if (detail) {
    for (let i = 1; i < 6; i++)
      f.cone(0.1 * i, 0.016, 0.088 - i * 0.0056, 0.085 - i * 0.0056, rgb('#ce8452'), 5)
    for (let i = 0; i < 3; i++)
      f.oval(polar((i * tau) / 3, 0.073, 0.604), [0.053, 0.066, 0.053], rgb('#b27232'))
  }
}

function cactus(f: Frame, p: Paint, leaf: V, detail: boolean) {
  const gold = mix(leaf, warm, 0.5)
  function stem(s: Frame, h: number, r: number, side: boolean) {
    const n = detail ? (side ? 12 : 20) : side ? 3 : 5
    const peak = s.point(0, h, 0)
    const points = Array.from({ length: n }, (_, i) => {
      const a = (i * tau) / n,
        width = detail && i % 2 ? r * 0.84 : r
      return [
        s.point(...polar(a, width, -0.035)),
        s.point(...polar(a, width * 0.91, h - r * 0.54)),
        s.point(...polar(a, width * 0.72, h - r * 0.15)),
      ]
    })
    for (let i = 0; i < n; i++) {
      const [a, b, c] = points[i],
        [d, e, g] = points[(i + 1) % n]
      if (detail) {
        s.mesh.quad(a, d, e, b, i % 2 ? mul(leaf, 0.83) : leaf)
        s.mesh.quad(b, e, g, c, mix(leaf, gold, 0.52))
        s.mesh.tri(c, g, peak, gold)
        if (i % 2 === 0) {
          for (let j = 1; j <= (side ? 2 : 5); j++) {
            const root = mix(a, b, j / (side ? 3 : 6))
            const tip = s.point(...polar((i * tau) / n, r * 1.11, (h * j) / (side ? 3 : 6)))
            s.mesh.tri(root, tip, mix(root, d, 0.19), warm)
          }
        }
      } else {
        s.mesh.quad(a, d, e, b, leaf)
        s.mesh.tri(b, e, peak, gold)
      }
    }
  }
  stem(f, 1, 0.18, false)
  for (const sign of [-1, 1]) {
    const y = 0.44 + sign * 0.1
    f.box([sign * 0.21, y, 0], [0.37, 0.12, 0.12], leaf)
    stem(f.offset([sign * 0.33, y, 0]), 0.26, 0.09, true)
  }
  if (detail) {
    for (let j = 0; j < 7; j++) {
      const a = (j * tau) / 7
      f.oval(polar(a, 0.066, 1.015), [0.05, 0.058, 0.05], j % 2 ? p.bloom : mix(p.bloom, snow, 0.35))
    }
    f.oval([0, 1.057, 0], [0.046, 0.048, 0.046], warm)
  } else f.cone(0.975, 0.104, 0.081, 0, p.bloom, 4)
}

// Work in tree-height units. Keep this stream independent from surface scatter.
export function woodland(frame: Frame, size: number, w: World, p: Paint, seed: number, detail: boolean) {
  const f = new Frame(frame.mesh, frame.p, mul(frame.x, size), mul(frame.y, size), mul(frame.z, size))
  const roll = random(seed ^ 0x5ab19e83)
  const leaf = mix(p.leaf, p.bud, 0.17 + roll() * 0.61)
  if (w.biome === 'dune') return cactus(f, p, leaf, detail)
  f.mesh.material(5, () => {
    if (!detail) return f.cone(-0.045, 0.705, 0.082, 0.046, bark, 4)
    const noise = random(seed ^ 0xbace1eaf)
    const rings = [
      [-0.045, 0.113],
      [0.09, 0.076],
      [0.345, 0.063],
      [0.66, 0.044],
    ]
    const sides = 9
    const points = rings.map(([h, r]) =>
      Array.from({ length: sides }, (_, i) =>
        f.point(...polar((i * tau) / sides + h * 0.28, r * (0.89 + noise() * 0.21), h)),
      ),
    )
    for (let side = 0; side < sides; side++) {
      const next = (side + 1) % sides
      const tone = mul(bark, 0.85 + noise() * 0.31)
      for (let j = 1; j < points.length; j++) {
        const lo = points[j - 1],
          hi = points[j]
        f.mesh.quad(lo[side], lo[next], hi[next], hi[side], j === 1 ? mul(tone, 0.76) : tone)
      }
    }
    for (let j = 0; j < 5; j++) spur(f, (j * tau) / 5, 0.068, 0.14 + noise() * 0.085, -0.017, 0.082, bark)
  })
  if (w.biome === 'lagoon') f.mesh.material(13, () => palm(f, p, detail, roll))
  else if (w.biome === 'frost' || (w.biome === 'meadow' && roll() < 0.58))
    fir(f, leaf, w.biome === 'frost', detail, roll)
  else broadleaf(f, w, p, leaf, detail, roll, random(seed ^ 0x72a85bdf))
}
