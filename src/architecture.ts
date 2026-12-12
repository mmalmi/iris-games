import { mix, mul, random, rgb, tau, type V } from './math'
import { Frame } from './mesh'
import type { World } from './world'

const beam = rgb('#613538'),
  pine = rgb('#975039'),
  iron = rgb('#30344b'),
  cream = rgb('#fff1cd'),
  snow = rgb('#f6fcff'),
  honey = rgb('#ffbb38'),
  leaf = rgb('#348554')
const signs = [-1, 1]

// Flat painted details need only the two visible triangles on the wall.
function paint(f: Frame, x: number, y: number, z: number, width: number, height: number, color: V, glow = 0) {
  const a = f.point(x - width / 2, y - height / 2, z),
    b = f.point(x + width / 2, y - height / 2, z)
  const c = f.point(x + width / 2, y + height / 2, z),
    d = f.point(x - width / 2, y + height / 2, z)
  f.mesh.tri(a, b, c, color, f.z, glow)
  f.mesh.tri(a, c, d, color, f.z, glow)
}

function windowFrame(f: Frame, color: V, lit: boolean, front: boolean) {
  if (front) f.box([0, 0, 0.038], [1.22, 1.32, 0.116], beam)
  else paint(f, 0, 0, 0.028, 1.22, 1.32, beam)
  const z = front ? 0.101 : 0.034
  paint(f, 0, 0, z, 1.114, 1.23, cream)
  paint(f, 0, 0, z + 0.006, 0.96, 1.065, lit ? rgb('#ffb635') : rgb('#386581'), lit ? 0.92 : 0)
  paint(f, 0, 0.165, z + 0.012, 0.96, 0.674, lit ? rgb('#ffe48c') : rgb('#75cfde'), lit ? 1 : 0)
  paint(f, 0, 0, z + 0.018, 0.074, 1.11, cream)
  paint(f, 0, 0.085, z + 0.023, 1.05, 0.072, cream)
  f.box([0, -0.68, 0.091], [1.39, 0.114, 0.229], cream)
  if (!front) return
  for (const s of signs) {
    const x = s * 0.794
    f.box([x, 0, 0.046], [0.304, 1.23, 0.084], color)
    paint(f, x, 0, 0.093, 0.024, 1.23, mul(color, 0.69))
    for (const y of [-0.39, 0.39]) {
      paint(f, x, y, 0.099, 0.304, 0.097, mul(color, 1.24))
      paint(f, x - s * 0.09, y, 0.105, 0.171, 0.049, iron)
    }
  }
}

function planter(f: Frame, petal: V, frost: boolean) {
  f.box([0, 0, 0.206], [1.195, 0.241, 0.334], pine)
  f.box([0, 0.091, 0.22], [1.26, 0.074, 0.38], beam)
  for (const s of signs) paint(f, s * 0.39, -0.021, 0.387, 0.063, 0.19, honey)
  if (frost) f.box([0, 0.17, 0.219], [1.23, 0.134, 0.343], snow)
  else
    for (let j = 0; j < 5; j++) {
      const x = (j - 2) * 0.231
      if (j % 2 === 0)
        f.oval([x * 0.816, 0.15, 0.264], [0.279, 0.152, 0.148], j === 2 ? leaf : rgb('#81b538'))
      f.oval([x, 0.248 + 0.042 * (j % 2), 0.314], [0.116, 0.11, 0.094], j % 2 ? honey : petal)
    }
}

function door(f: Frame, accent: V, striped: boolean, lit: boolean) {
  f.box([0, 0, 0.47], [1.93, 0.224, 0.946], rgb('#95878c'))
  f.box([0, 0.173, 0.264], [1.674, 0.137, 0.546], rgb('#d5b39a'))
  f.box([0, 1.19, 0.089], [1.445, 2.095, 0.204], beam)
  paint(f, 0, 1.152, 0.202, 1.136, 1.832, accent)
  for (let i = -2; i <= 2; i++) paint(f, i * 0.222, 1.163, 0.21, 0.018, 1.794, mul(accent, 0.65))
  for (const y of [0.431, 1.17]) paint(f, 0, y, 0.223, 1.108, 0.118, mul(accent, 1.14))
  const diamond = f.offset([0, 1.637, 0.225]).spin(tau / 8)
  paint(diamond, 0, 0, 0, 0.463, 0.463, cream)
  paint(diamond, 0, 0, 0.008, 0.339, 0.339, lit ? honey : rgb('#68bfcb'), lit ? 1 : 0)
  f.oval([0.38, 1.097, 0.26], [0.083, 0.083, 0.067], honey)
  for (const s of signs) {
    f.offset([s * 0.63, 2.043, 0.19])
      .spin(s * 0.11)
      .box([0, 0, 0.116], [0.116, 0.333, 0.367], pine)
  }
  const awning = new Frame(
    f.mesh,
    f.point(0, 2.326, 0.4),
    f.x,
    mix(f.y, f.z, 0.25),
    mix(f.z, mul(f.y, -1), 0.25),
  )
  awning.box([0, 0, 0], [1.882, 0.181, 1.102], beam)
  awning.box([0, 0.092, 0.02], [1.876, 0.077, 1.131], accent)
  for (let i = -3; i <= 3; i++) {
    const color = striped && i % 2 ? cream : accent
    if (color === cream) awning.box([i * 0.268, 0.13, 0.02], [0.268, 0.019, 1.138], color)
    paint(f, i * 0.268, 2.111, 0.871, 0.268, 0.157, color)
  }
}

function rooftop(f: Frame, h: number, roof: V, frost: boolean, rng: () => number) {
  for (const s of signs) {
    const slope = f.offset([1.62 * s, h + 0.962, 0]).spin(-s * 0.59)
    slope.box([0, 0, 0], [4.07, 0.282, 6.12], beam)
    slope.box([0, 0.143, 0], [4.121, 0.111, 6.16], frost ? rgb('#b5d7ed') : mul(roof, 0.65))
    // Shingle courses sit slightly proud at their downhill edge.
    for (let i = 0; i < 8; i++) {
      const left = (i - 4) * 0.51,
        right = left + 0.51
      for (let j = 0; j <= 9; j++) {
        const a = -3.074 + (j - (i % 2) * 0.5) * 0.683,
          z0 = Math.max(-3.074, a),
          z1 = Math.min(3.074, a + 0.669)
        if (z0 >= z1) continue
        const c = frost ? mix(snow, rgb('#d5ebff'), rng() * 0.54) : mul(roof, 0.88 + rng() * 0.32)
        slope.mesh.quad(
          slope.point(left, 0.234 - s * 0.017, z0),
          slope.point(left, 0.234 - s * 0.017, z1),
          slope.point(right, 0.234 + s * 0.017, z1),
          slope.point(right, 0.234 + s * 0.017, z0),
          c,
        )
      }
    }
    for (const z of [-3.08, 3.08]) slope.box([0, 0.037, z], [4.133, 0.23, 0.094], cream)
    slope.box([s * 2.034, 0.101, 0], [0.104, 0.244, 6.31], frost ? snow : mul(roof, 1.18))
  }
  f.box([0, h + 2.291, 0], [0.335, 0.208, 6.344], frost ? snow : mul(roof, 1.22))
  const stack = f.offset([rng() > 0.5 ? 1.79 : -1.79, h + 0.595, -1.157])
  stack.box([0, 0.98, 0], [0.773, 1.96, 0.74], rgb('#aa5439'))
  for (let row = 0; row < 5; row++) {
    for (let i = -1; i <= 1; i++) {
      const x = i * 0.377 + (row % 2) * 0.181
      if (x < -0.35 || x > 0.35) continue
      paint(
        stack,
        x,
        0.951 + row * 0.214,
        0.376,
        Math.min(0.346, 0.72 - 2 * Math.abs(x)),
        0.181,
        mul(pine, 1.09 + rng() * 0.37),
      )
    }
  }
  stack.box([0, 1.909, 0], [0.91, 0.193, 0.863], beam)
  stack.box([0, 2.056, 0], [1.016, 0.132, 0.969], frost ? snow : cream)
  stack.box([0, 2.128, 0], [0.631, 0.027, 0.54], iron)
}

export function house(f: Frame, h: number, walls: V, roof: V, variant: number, w: World): void {
  const rng = random(w.seed ^ Math.imul(variant + 1, 0x45d9f3b)),
    frost = w.biome === 'frost',
    lit = w.sky !== 'day' || frost
  const accent = rgb(['#138777', '#bd3a48', '#3c6389', '#a84534', '#72468b'][Math.floor(rng() * 5)])
  const petals = rgb(variant % 2 ? '#ff477a' : '#fff6b8')
  f.box([0, h * 0.5 - 0.084, 0], [6, h + 0.271, 5.2], walls)
  f.box([0, 0.108, 0], [6.22, 0.456, 5.41], rgb('#867780'))
  f.box([0, h - 0.04, 0], [6.17, 0.201, 5.36], beam)
  if (h > 4) f.box([0, 2.528, 0], [6.166, 0.16, 5.368], pine)
  for (const s of signs) {
    for (const t of signs) f.box([s * 2.929, h / 2, t * 2.518], [0.293, h, 0.298], beam)
    const side = new Frame(f.mesh, f.point(s * 3, 0, 0), mul(f.z, -s), f.y, mul(f.x, s))
    const end = new Frame(f.mesh, f.point(0, 0, s * 2.6), mul(f.x, s), f.y, mul(f.z, s))
    end.mesh.tri(end.point(-3, h, 0), end.point(3, h, 0), end.point(0, h + 2.036, 0), walls)
    for (const d of signs) {
      paint(end, 1.421 * d, h + 0.49, 0.041, 0.154, 0.942, beam)
      paint(end.offset([d * 0.996, h + 0.64, 0]).spin(-d * 0.611), 0, 0, 0.046, 0.14, 1.37, pine)
      for (let level = 1.493; level < h; level += 2.111) {
        windowFrame(side.offset([d * 1.221, level, 0]), accent, lit, false)
        windowFrame(end.offset([d * 1.824, level, 0]), accent, lit, s === 1)
      }
      if (s === 1) planter(end.offset([d * 1.824, 0.738, 0]), petals, frost)
    }
    paint(end, 0, h + 0.94, 0.031, 0.164, 1.93, beam)
    const attic = end.offset([0, h + 0.856, 0.082]).spin(tau / 8)
    attic.box([0, 0, 0], [0.846, 0.846, 0.097], beam)
    paint(attic, 0, 0, 0.053, 0.694, 0.694, cream)
    paint(attic, 0, 0, 0.062, 0.535, 0.535, lit ? honey : rgb('#4a8ba5'), lit ? 1 : 0)
  }
  if (h > 4) {
    // A little painted compass rose above the shop awning.
    const rose = f.offset([0, 3.682, 2.638])
    const rays = variant % 2 ? 6 : 8
    for (let i = 0; i < rays; i++) {
      const ray = rose.spin((i * tau) / rays)
      const tip = ray.point(0, i % 2 ? 0.379 : 0.471, 0)
      rose.mesh.tri(rose.p, ray.point(0.096, 0.154, 0), tip, accent)
      rose.mesh.tri(rose.p, tip, ray.point(-0.096, 0.154, 0), honey)
    }
  }
  rooftop(f, h, roof, frost, rng)
  door(f.offset([0, 0, 2.6]), accent, variant % 3 !== 0, lit)
}
