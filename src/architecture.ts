import { add, mix, mul, norm, random, rgb, tau, type V } from './math'
import { Frame } from './mesh'
import type { World } from './world'

const plaster = 4,
  timber = 5,
  tile = 6,
  masonry = 7,
  glass = 8
const beam = rgb('#563f32'),
  pine = rgb('#86624a'),
  iron = rgb('#323736'),
  lime = rgb('#ebe3cd'),
  snow = rgb('#e7eff3'),
  stone = rgb('#948d84'),
  brass = rgb('#c9944d'),
  zinc = rgb('#5a6668')
const sides = [-1, 1]

// Flat painted details need only the two visible triangles on the wall.
function paint(
  f: Frame,
  x: number,
  y: number,
  z: number,
  width: number,
  height: number,
  color: V,
  effect = 0,
) {
  const a = f.point(x - width / 2, y - height / 2, z),
    b = f.point(x + width / 2, y - height / 2, z)
  const c = f.point(x + width / 2, y + height / 2, z),
    d = f.point(x - width / 2, y + height / 2, z)
  f.mesh.tri(a, b, c, color, f.z, effect)
  f.mesh.tri(a, c, d, color, f.z, effect)
}

function pane(f: Frame, x: number, y: number, z: number, width: number, height: number, lit: boolean) {
  paint(f, x, y, z, width, height, lit ? rgb('#eaa05e') : rgb('#445565'), lit ? 0.68 : glass)
  if (lit) {
    paint(f, x, y + height * 0.19, z + 0.006, width, height * 0.62, rgb('#ffd696'), 0.78)
    for (const s of sides)
      paint(f, x + s * width * 0.423, y, z + 0.011, width * 0.15, height, rgb('#ad7149'), 0.38)
  }
}

function windowFrame(f: Frame, accent: V, lit: boolean, front: boolean) {
  // Dark reveal, a painted liner, six lights, weatherboard and drip sill.
  const z = front ? 0.073 : 0.034
  paint(f, 0, 0, 0.023, 1.119, 1.439, iron)
  paint(f, 0, 0, z, 1.032, 1.355, lime)
  pane(f, 0, 0, z + 0.006, 0.928, 1.241, lit)
  for (const s of sides) paint(f, 0, s * 0.211, z + 0.021, 0.98, 0.034, lime)
  paint(f, 0, 0, z + 0.025, 0.059, 1.298, lime)
  f.mesh.material(masonry, () => f.box([0, -0.73, 0.062], [1.274, 0.088, 0.197], stone))
  if (!front) return
  f.mesh.material(timber, () => {
    f.box([0, 0.736, 0.056], [1.234, 0.123, 0.178], beam)
    for (const s of sides) f.box([s * 0.539, 0, 0.061], [0.064, 1.417, 0.117], pine)
  })
  for (const s of sides) {
    const x = s * 0.78
    f.mesh.material(timber, () => f.box([x, 0, 0.039], [0.368, 1.367, 0.082], accent))
    paint(f, x, 0, 0.084, 0.329, 1.266, mul(accent, 0.79))
    for (let i = -5; i <= 5; i++) paint(f, x, i * 0.108, 0.089, 0.294, 0.093, accent, timber)
    for (const y of [-0.48, 0.48]) {
      paint(f, x, y, 0.096, 0.36, 0.084, accent)
      paint(f, x - s * 0.102, y, 0.101, 0.227, 0.03, iron)
    }
  }
}

function planter(f: Frame, petal: V, frost: boolean, rng: () => number) {
  f.mesh.material(timber, () => {
    f.box([0, 0, 0.186], [1.113, 0.197, 0.293], pine)
    f.box([0, 0.096, 0.183], [1.166, 0.055, 0.344], beam)
  })
  for (const s of sides) paint(f, s * 0.39, -0.018, 0.34, 0.037, 0.155, iron)
  if (frost) f.box([0, 0.154, 0.188], [1.14, 0.095, 0.322], snow)
  else
    for (let j = 0; j < 7; j++) {
      const x = (j - 3) * 0.154
      if (j % 2 === 0)
        f.oval([x * 0.94, 0.132, 0.238], [0.196, 0.118, 0.156], mix(rgb('#355633'), rgb('#789340'), rng()))
      f.oval(
        [x, 0.167 + rng() * 0.122, 0.221 + rng() * 0.132],
        [0.069, 0.085, 0.073],
        mul(petal, 0.7 + rng() * 0.42),
      )
    }
}

function door(f: Frame, accent: V, clay: V, lit: boolean) {
  f.mesh.material(masonry, () => {
    f.box([0, 0, 0.474], [1.805, 0.242, 0.969], stone)
    f.box([0, 0.19, 0.261], [1.564, 0.141, 0.564], stone)
  })
  f.mesh.material(timber, () => {
    f.box([0, 1.213, 0.037], [1.229, 2.046, 0.131], beam)
    f.box([0, 1.205, 0.103], [1.053, 1.894, 0.039], accent)
    for (const s of sides) {
      f.box([s * 0.574, 1.227, 0.131], [0.107, 1.971, 0.151], pine)
      f.box([s * 0.641, 2.32, 0.342], [0.096, 0.101, 0.707], beam)
      const bracket = new Frame(
        f.mesh,
        f.point(s * 0.641, 2.086, 0.282),
        f.x,
        norm(mix(f.y, f.z, 0.56)),
        norm(mix(f.z, mul(f.y, -1), 0.56)),
      )
      bracket.box([0, 0, 0], [0.084, 0.669, 0.08], pine)
    }
  })
  for (const x of [-0.229, 0.229]) {
    paint(f, x, 0.788, 0.128, 0.381, 0.83, mul(accent, 0.63))
    paint(f, x, 0.788, 0.137, 0.326, 0.766, accent, timber)
    pane(f, x, 1.721, 0.129, 0.389, 0.649, lit)
    paint(f, x, 1.721, 0.153, 0.404, 0.038, accent)
  }
  paint(f, 0.419, 1.263, 0.143, 0.054, 0.212, iron)
  f.box([0.368, 1.312, 0.187], [0.152, 0.028, 0.053], brass)
  const canopy = new Frame(
    f.mesh,
    f.point(0, 2.363, 0.421),
    f.x,
    norm(mix(f.y, f.z, 0.27)),
    norm(mix(f.z, mul(f.y, -1), 0.27)),
  )
  f.mesh.material(timber, () => canopy.box([0, 0, 0], [1.577, 0.091, 0.921], beam))
  f.mesh.material(tile, () => canopy.box([0, 0.077, 0], [1.648, 0.094, 1.019], clay))
  canopy.box([0, 0.014, 0.503], [1.679, 0.075, 0.038], zinc)
  // Forged, tapered hexagonal lantern hung from the outer porch beam.
  const lamp = f.offset([0, 1.975, 0.736])
  lamp.cone(0.192, 0.084, 0.013, 0.013, iron, 5)
  lamp.cone(0.143, 0.079, 0.18, 0.046, iron, 6)
  lamp.cone(0.127, 0.024, 0.185, 0.185, brass, 6)
  lamp.cone(-0.147, 0.033, 0.122, 0.133, brass, 6)
  lamp.cone(-0.205, 0.06, 0.035, 0.126, iron, 6)
  const glow = lit ? rgb('#ffb34e') : rgb('#ca8e44')
  f.mesh.material(lit ? 0.97 : 0.48, () => lamp.cone(-0.116, 0.245, 0.113, 0.155, glow, 6))
  for (let k = 0; k < 6; k++) {
    const a = (k * tau) / 6
    const rail = new Frame(
      f.mesh,
      lamp.point(0.137 * Math.sin(a), 0, 0.137 * Math.cos(a)),
      f.x,
      norm(mix(f.y, add(mul(f.x, Math.sin(a)), mul(f.z, Math.cos(a))), 0.15)),
      f.z,
    )
    rail.box([0, 0, 0], [0.019, 0.264, 0.019], iron)
  }
}

// A folded, gold-bound house pennant. The sunburst sits on the central fold.
function banner(f: Frame, width: number, height: number, color: V) {
  const w = width / 2
  f.mesh.material(timber, () => {
    f.box([0, 0, 0.138], [width + 0.19, 0.054, 0.076], beam)
    for (const sign of sides) f.box([sign * w, 0, 0.081], [0.062, 0.074, 0.18], pine)
  })
  for (const s of sides) f.oval([s * (w + 0.088), 0, 0.138], [0.055, 0.052, 0.054], brass)
  const point = (u: number, v: number, pad = 0) =>
    f.point(w * u, -height * v * (1 - 0.18 * Math.abs(u)), 0.205 + 0.033 * Math.cos(u * tau) + pad)
  for (let j = 0; j < 12; j++) {
    const a = j / 6 - 1,
      b = (j + 1) / 6 - 1
    const shade = mul(color, 0.88 + 0.13 * Math.cos((a + b) * Math.PI))
    f.mesh.quad(point(a, 1), point(b, 1), point(b, 0), point(a, 0), j === 0 || j === 11 ? brass : shade)
    f.mesh.quad(
      point(a, 0.944, 0.009),
      point(b, 0.944, 0.009),
      point(b, 0.913, 0.009),
      point(a, 0.913, 0.009),
      brass,
    )
  }
  const hub = f.offset([0, -height * 0.42, 0.25])
  const ray = (a: number, r: number) => hub.point(Math.sin(a) * r, Math.cos(a) * r, 0.01)
  for (let i = 0; i < 8; i++) {
    const a = (tau * i) / 8,
      r = width * (i % 2 ? 0.226 : 0.313)
    const tip = ray(a, r),
      center = hub.point(0, 0, 0.044)
    f.mesh.tri(center, tip, ray(a - 0.4, width * 0.11), lime)
    f.mesh.tri(center, ray(a + 0.4, width * 0.11), tip, brass)
  }
}

function gable(f: Frame, h: number, variant: number) {
  const color = variant % 2 ? rgb('#7e1d32') : rgb('#18533d')
  if (h > 4) banner(f.offset([0, h - 0.1, 2.6]), 1.08, 1.89, color)
  else for (const s of sides) banner(f.offset([s * 0.994, h + 1.029, 2.6]), 0.618, 0.93, color)

  // Crossing bargeboards sweep past the ridge into paired carved bird heads.
  const peak = f.offset([0, h + 2.09, 3.055])
  for (const s of sides) {
    const carving = peak.offset([0, 0, s * 0.044]).spin(s * 0.97)
    f.mesh.material(timber, () => {
      carving.cone(-0.86, 1.56, 0.096, 0.105, beam, 6)
      carving
        .offset([0, 0.67, 0])
        .spin(-s * 0.71)
        .cone(-0.06, 0.4, 0.103, 0.057, pine, 6)
      carving.oval([-s * 0.07, 0.952, 0], [0.176, 0.126, 0.091], pine)
    })
    carving
      .offset([-s * 0.068, 1.009, 0])
      .spin(-s * 0.1)
      .cone(0.021, 0.263, 0.092, 0, brass, 5)
    carving.oval([-s * 0.06, 0.97, 0.095], [0.038, 0.037, 0.021], brass)
  }
  const disc = new Frame(f.mesh, peak.point(0, 0, 0.129), f.x, f.z, mul(f.y, -1))
  f.mesh.material(11, () => disc.cone(0, 0.067, 0.267, 0.279, brass, 14))
  disc.cone(0.067, 0.029, 0.234, 0.237, iron, 14)
  f.mesh.material(11, () => disc.cone(0.096, 0.071, 0.172, 0.078, brass, 10))
  for (let k = 0; k < 8; k++) {
    const a = (k * tau) / 8
    disc.oval([0.204 * Math.cos(a), 0.101, 0.204 * Math.sin(a)], [0.018, 0.021, 0.018], lime)
  }
}

function rooftop(f: Frame, h: number, clay: V, frost: boolean) {
  for (const s of sides) {
    const slope = f.offset([1.62 * s, h + 0.962, 0]).spin(-s * 0.59)
    f.mesh.material(timber, () => {
      slope.box([0, 0.021, 0], [4.071, 0.186, 5.861], beam)
      for (const z of [-2.939, 2.939]) slope.box([0, 0.031, z], [4.121, 0.16, 0.116], pine)
      for (let j = -2; j <= 2; j++) slope.box([1.813 * s, -0.117, 1.172 * j], [0.374, 0.16, 0.113], pine)
    })
    f.mesh.material(tile, () => {
      slope.box([0, 0.144, 0], [4.099, 0.087, 6.042], clay)
      // Clay courses overlap downhill. The material provides the tile joints.
      if (!frost)
        for (let i = 0; i < 13; i++) {
          const a = (i - 6.5) * 0.314,
            b = a + 0.314
          const l = 0.212 - 0.017 * s,
            r = 0.212 + 0.017 * s
          slope.mesh.quad(
            slope.point(a, l, -3.021),
            slope.point(a, l, 3.021),
            slope.point(b, r, 3.021),
            slope.point(b, r, -3.021),
            clay,
          )
          const x = s > 0 ? b : a
          slope.mesh.quad(
            slope.point(x, 0.187, -3.021 * s),
            slope.point(x, 0.229, -3.021 * s),
            slope.point(x, 0.229, 3.021 * s),
            slope.point(x, 0.187, 3.021 * s),
            mul(clay, 0.82),
          )
        }
    })
    if (frost) slope.box([0, 0.238, 0], [4.063, 0.137, 6.064], snow)
    f.box([3.417 * s, h - 0.123, 0], [0.134, 0.122, 6.104], zinc)
    const drain = f.offset([3.122 * s, 0, 2.377])
    drain.cone(0.126, h - 0.602, 0.057, 0.057, zinc, 6)
    drain
      .offset([0, h - 0.476, 0])
      .spin(-s * 0.7)
      .cone(-0.031, 0.526, 0.057, 0.057, zinc, 6)
  }
  const ridge = new Frame(f.mesh, f.point(0, h + 2.251, -3.041), f.x, f.z, mul(f.y, -1))
  f.mesh.material(frost ? 0 : tile, () => ridge.cone(0, 6.082, 0.121, 0.121, frost ? snow : clay, 10))

  const stack = f.offset([-1.83, h + 0.567, -1.03])
  f.mesh.material(masonry, () => {
    stack.box([0, 0.899, 0], [0.733, 1.799, 0.619], rgb('#95684f'))
    stack.box([0, 1.736, 0], [0.848, 0.115, 0.733], stone)
    stack.box([0, 1.843, 0], [0.953, 0.103, 0.786], stone)
  })
  for (const s of sides) {
    const pot = stack.offset([s * 0.179, 1.894, 0])
    f.mesh.material(tile, () => pot.cone(0, 0.292, 0.137, 0.113, clay, 8))
    pot.cone(0.269, 0.052, 0.135, 0.135, mul(clay, 0.83), 8)
    pot.cone(0.321, 0.008, 0.092, 0.092, iron, 6)
  }
}

export function house(f: Frame, h: number, walls: V, roof: V, variant: number, w: World): void {
  const rng = random(w.seed ^ Math.imul(variant + 1, 0x45d9f3b)),
    frost = w.biome === 'frost'
  const accent = rgb(['#405d53', '#75392f', '#4b5c66', '#7f5042', '#384749'][Math.floor(rng() * 5)])
  const petals = rgb(variant % 2 ? '#bb3447' : '#f1e4ce')
  const render = mix(walls, rgb('#dbd5c7'), 0.49),
    clay = mix(roof, rgb('#9d5036'), 0.746)
  const lights = () => (w.sky === 'night' ? rng() > 0.21 : w.sky === 'sunset' && rng() > 0.47)

  f.mesh.material(plaster, () => f.box([0, h * 0.5 - 0.084, 0], [6, h + 0.271, 5.2], render))
  f.mesh.material(masonry, () => f.box([0, 0.108, 0], [6.156, 0.456, 5.341], stone))
  f.mesh.material(timber, () => {
    f.box([0, h - 0.04, 0], [6.17, 0.157, 5.36], beam)
    if (h > 4) f.box([0, 2.558, 0], [6.1, 0.133, 5.306], pine)
    for (const s of sides)
      for (const t of sides) f.box([s * 2.941, h / 2, t * 2.545], [0.207, h, 0.211], beam)
  })
  for (const s of sides) {
    const side = new Frame(f.mesh, f.point(s * 3, 0, 0), mul(f.z, -s), f.y, mul(f.x, s))
    const end = new Frame(f.mesh, f.point(0, 0, s * 2.6), mul(f.x, s), f.y, mul(f.z, s))
    end.mesh.tri(end.point(-3, h, 0), end.point(3, h, 0), end.point(0, h + 2.036, 0), render, end.z, plaster)
    for (const d of sides) {
      paint(end, 1.421 * d, h + 0.49, 0.041, 0.154, 0.942, beam, timber)
      paint(end.offset([d * 0.996, h + 0.64, 0]).spin(-d * 0.611), 0, 0, 0.046, 0.14, 1.37, pine, timber)
      for (let level = 1.493; level < h; level += 2.111) {
        windowFrame(side.offset([d * 1.221, level, 0]), accent, lights(), false)
        windowFrame(end.offset([d * 1.824, level, 0]), accent, lights(), s === 1)
      }
      if (s === 1) planter(end.offset([d * 1.824, 0.683, 0]), petals, frost, rng)
    }
    const attic = end.offset([0, h + 0.806, 0.03])
    f.mesh.material(timber, () => attic.box([0, 0, 0], [0.764, 1.082, 0.113], beam))
    paint(attic, 0, 0, 0.064, 0.654, 0.985, lime)
    pane(attic, 0, 0, 0.073, 0.571, 0.904, lights())
    paint(attic, 0, 0, 0.098, 0.031, 0.929, lime)
    paint(attic, 0, 0, 0.099, 0.597, 0.033, lime)
    f.mesh.material(masonry, () => attic.box([0, -0.574, 0.027], [0.885, 0.082, 0.192], stone))
  }
  rooftop(f, h, clay, frost)
  gable(f, h, variant)
  door(f.offset([0, 0, 2.6]), accent, clay, w.sky !== 'day')
}
