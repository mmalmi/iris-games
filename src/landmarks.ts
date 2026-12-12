import { Frame, Mesh } from './mesh'
import { mix, mul, rgb, rotate, tau, type V } from './math'
import type { palette } from './catalog'
import type { World } from './world'

const walnut = rgb('#5e3030'),
  oak = rgb('#a55832'),
  cedar = rgb('#cf7b3b'),
  ivory = rgb('#fff3cb'),
  plaster = rgb('#ffe1a3'),
  red = rgb('#f54d35'),
  wine = rgb('#832e35'),
  ink = rgb('#263451'),
  teal = rgb('#177876'),
  gold = rgb('#ffc249'),
  flame = rgb('#ffe98c'),
  slate = rgb('#776679'),
  stone = rgb('#c49d84')
const sides = [-1, 1]

function turn(f: Frame, a: number) {
  return new Frame(f.mesh, f.p, rotate(f.x, f.y, a), f.y, rotate(f.z, f.y, a))
}

// Each masonry course and row of shingles needs only its outward faces.
function course(f: Frame, y: number, height: number, r: number, top: number, color: V, row: number, gap = 0) {
  const arc = tau / 20
  for (let i = 0; i < 20; i++) {
    const a = (i + row * 0.5) * arc
    const l = turn(f, a),
      h = turn(f, a + arc - gap)
    f.mesh.quad(
      l.point(0, y, r),
      h.point(0, y, r),
      h.point(0, y + height, top),
      l.point(0, y + height, top),
      mul(color, 0.87 + 0.042 * ((i * 7 + row * 3) % 6)),
    )
  }
}

function windowFrame(f: Frame, lit: boolean) {
  f.box([0, 0, 0], [0.86, 1.18, 0.27], walnut)
  // Paint the panes and the thin crossbars directly on the frame.
  const panel = (x: number, y: number, z: number, w: number, h: number, c: V, glow = 0) => {
    const a = f.point(x - w / 2, y - h / 2, z),
      b = f.point(x + w / 2, y - h / 2, z)
    const d = f.point(x - w / 2, y + h / 2, z),
      e = f.point(x + w / 2, y + h / 2, z)
    f.mesh.tri(a, b, e, c, f.z, glow)
    f.mesh.tri(a, e, d, c, f.z, glow)
  }
  panel(0, 0, 0.142, 0.66, 0.96, lit ? gold : rgb('#386581'), lit ? 0.93 : 8)
  panel(0, 0.28, 0.146, 0.66, 0.39, lit ? flame : rgb('#75cfde'), lit ? 1 : 8)
  panel(0, 0, 0.15, 0.067, 1, ivory)
  panel(0, 0.09, 0.151, 0.7, 0.066, ivory)
  f.box([0, -0.6, 0.035], [1.04, 0.105, 0.43], oak)
  for (const s of sides) f.box([s * 0.53, 0, -0.07], [0.19, 1.04, 0.21], teal)
}

function flowerBox(f: Frame) {
  f.box([0, -0.79, 0.125], [1.13, 0.31, 0.37], teal)
  f.box([0, -0.69, 0.314], [1.15, 0.048, 0.045], gold)
  for (let j = -1; j <= 1; j++) {
    f.oval([j * 0.315, -0.6, 0.24], [0.24, 0.146, 0.21], rgb('#41936a'))
    f.oval([j * 0.315, -0.5, 0.36], [0.14, 0.11, 0.14], j === 0 ? flame : red, 0, 0.15)
  }
}

function entrance(f: Frame) {
  // The door is inset in a round arch with individual stone voussoirs.
  f.box([0, 0.8, 0], [1.32, 1.68, 0.22], walnut)
  f.oval([0, 1.54, 0.08], [0.68, 0.67, 0.087], walnut, 1)
  for (let i = 0; i < 7; i++) {
    const x = (i - 3) * 0.17,
      height = 1.54 + Math.sqrt(0.6 ** 2 - x * x)
    f.box([x, height / 2, 0.132], [0.16, height, 0.13], mul(teal, i % 2 ? 1 : 0.86))
  }
  for (let j = 0; j < 9; j++) {
    const a = f.offset([0, 1.56, 0]).spin(((j - 4) * Math.PI) / 9)
    a.box(
      [0, 0.747, 0.06],
      [0.245, j === 4 ? 0.38 : 0.285, 0.33],
      j === 4 ? gold : mix(stone, ivory, (j % 3) * 0.31),
    )
  }
  for (const s of sides) {
    for (let i = 0; i < 4; i++)
      f.box([s * 0.74, 0.2 + i * 0.39, 0.062], [0.25, 0.373, 0.34], mix(stone, ivory, (i % 2) * 0.34))
    const lantern = f.offset([1.13 * s, 1.66, -0.04])
    lantern.box([0, 0.245, -0.195], [0.09, 0.09, 0.55], walnut)
    lantern.oval([0, 0, 0], [0.142, 0.235, 0.142], flame, 0, 0.94)
    lantern.cone(0.17, 0.14, 0.212, 0.04, ink, 6)
    lantern.cone(-0.234, 0.09, 0.091, 0.156, ink, 6)
  }
  for (const y of [0.5, 1.44]) f.box([-0.32, y, 0.208], [0.56, 0.075, 0.05], ink)
  f.oval([0.355, 0.94, 0.24], [0.085, 0.085, 0.085], gold)
  f.box([0, 0.052, 0.095], [1.82, 0.13, 0.57], slate)
}

function fence(f: Frame) {
  for (const s of sides) {
    const wing = f.offset([s * 4, 0, 2.6])
    for (const y of [0.38, 0.85]) wing.box([0, y, 0], [2.65, 0.145, 0.12], oak)
    for (let i = -2; i <= 2; i++) {
      const post = wing.offset([i * 0.6, 0, 0.055])
      post.box([0, 0.54, 0], [0.16, 1.15, 0.16], ivory)
      post.cone(1.11, 0.14, 0.143, 0.03, cedar, 4)
    }
  }
}

function roof(f: Frame, base: number) {
  f.cone(base - 0.19, 0.2, 2.17, 2.42, walnut, 16)
  f.cone(base - 0.04, 0.12, 2.43, 2.43, gold, 16)
  // Overhanging courses give the roof a curved bell silhouette.
  const profile = [2.44, 1.78, 1.27, 0.83, 0.5, 0.18]
  for (let i = 0; i < 5; i++) {
    const y = base + 0.45 * i
    f.cone(y, 0.48, profile[i], profile[i + 1] - 0.12, wine, 20)
    f.mesh.material(6, () => course(f, y + 0.04, 0.44, profile[i] + 0.014, profile[i + 1] - 0.07, red, i))
  }
  const cap = base + 2.25
  f.cone(cap - 0.15, 0.29, 0.29, 0.1, gold)
  f.cone(cap, 0.99, 0.057, 0.044, walnut)
  f.oval([0, cap + 1, 0], [0.113, 0.113, 0.113], gold)
  const flag = f.offset([0, cap + 0.52, 0])
  const p = (x: number, y: number, z: number) => flag.point(x, y, z)
  flag.mesh.quad(p(0, -0.16, 0), p(0.65, -0.27, 0.2), p(0.65, 0.27, 0.2), p(0, 0.39, 0), red)
  flag.mesh.tri(p(0.65, -0.27, 0.2), p(1.62, -0.09, -0.07), p(0.65, 0.27, 0.2), wine)
  flag.mesh.tri(p(0.65, -0.02, 0.2), p(1.69, 0.38, -0.1), p(0.65, 0.27, 0.2), red)
}

// A projecting balcony with brackets beneath and a brass rail.
function gallery(f: Frame, y: number) {
  f.cone(y - 0.14, 0.13, 2.08, 2.39, walnut, 16)
  f.cone(y - 0.015, 0.12, 2.4, 2.4, cedar, 16)
  for (let i = 0; i < 16; i++) {
    const a = turn(f, (i * tau) / 16)
    a.box([0, y + 0.42, 2.26], [0.112, 0.69, 0.112], walnut)
    if (i % 2 === 1) a.box([0, y - 0.28, 1.99], [0.19, 0.44, 0.49], oak)
    turn(f, ((i + 0.5) * tau) / 16).box([0, y + 0.79, 2.22], [0.91, 0.094, 0.145], gold)
  }
}

function tower(f: Frame, w: World) {
  const lighthouse = w.landmark === 'lighthouse'
  f.cone(-0.23, 1.11, 2.68, 2.51, slate, 20)
  for (let j = 0; j < 4; j++)
    f.mesh.material(7, () =>
      course(f, -0.09 + 0.24 * j, 0.215, 2.69 - 0.04 * j, 2.65 - 0.04 * j, stone, j, 0.012),
    )
  f.cone(0.84, 0.13, 2.61, 2.54, walnut, 16)
  f.mesh.material(4, () => f.cone(0.96, 6.17, 2.46, 1.56, lighthouse ? ivory : plaster, 16))
  for (const y of [2.75, 4.91]) {
    const r = 2.46 - (y - 0.96) * 0.146
    if (lighthouse) f.cone(y - 0.06, 1.13, r + 0.043, r - 0.12, red, 16)
    else f.cone(y, 0.16, r + 0.1, r + 0.079, walnut, 16)
  }
  if (!lighthouse) {
    for (let i = 0; i < 8; i++) {
      const a = turn(f, ((i + 0.5) * tau) / 8)
      const lean = new Frame(
        f.mesh,
        a.point(0, 0.91, 2.486),
        a.x,
        rotate(a.y, a.x, -0.145),
        rotate(a.z, a.x, -0.145),
      )
      f.mesh.material(5, () => lean.box([0, 3.12, 0], [0.157, 6.26, 0.142], oak))
    }
    f.mesh.material(5, () => gallery(f, 4.58))
    f.cone(6.65, 0.21, 1.68, 1.96, walnut, 16)
    f.cone(6.84, 0.32, 1.91, 2.13, cedar, 16)
    f.box([0, 5.84, 1.67], [1.13, 1.08, 0.39], walnut)
    f.box([0, 5.84, 1.91], [0.78, 0.78, 0.13], gold)
  } else {
    f.mesh.material(5, () => gallery(f, 7.03))
    f.cone(7.14, 1.84, 1.41, 1.41, ink, 12)
    for (let i = 0; i < 12; i++) {
      const a = turn(f, (i * tau) / 12)
      const corners = [
        [-0.286, 7.4],
        [0.286, 7.4],
        [0.286, 8.85],
        [-0.286, 8.85],
      ].map(([x, y]) => a.point(x, y, 1.425))
      for (const j of [1, 2])
        f.mesh.tri(corners[0], corners[j], corners[j + 1], j === 1 ? gold : flame, a.z, 0.94)
    }
    f.cone(8.9, 0.26, 1.58, 2.12, teal, 16)
  }
  for (let i = 0; i < 8; i++) {
    const a = turn(f, (i * tau) / 8)
    if (i !== 0) {
      const lower = a.offset([0, 1.81, 2.34])
      windowFrame(lower, w.sky !== 'day')
      if (i === 1 || i === 7) flowerBox(lower)
    }
    if (i % 2 === 0) windowFrame(a.offset([0, 3.65, 2.07]), w.sky !== 'day')
    if (i % 2 === 1) windowFrame(a.offset([0, 5.92, 1.74]), true)
  }
  roof(f, lighthouse ? 9.17 : 7.18)
  f.mesh.material(5, () => entrance(f.offset([0, 0, 2.54])))
}

function cabin(f: Frame, w: World) {
  const snow = w.biome === 'frost'
  f.mesh.material(7, () => f.box([0, 0.17, 0], [5.75, 0.65, 4.52], slate))
  for (let i = 0; i < 9; i++)
    f.mesh.material(5, () =>
      f.box([0, 0.55 + 0.313 * i, 0], [5.6, 0.312, 4.4], i % 2 ? oak : mix(oak, cedar, 0.35)),
    )
  for (const s of sides) {
    const g = turn(f, s === 1 ? 0 : Math.PI)
    g.mesh.tri(g.point(-2.8, 3.2, 2.2), g.point(2.8, 3.2, 2.2), g.point(0, 5.1, 2.2), cedar)
    for (const d of sides) {
      g.box([d * 2.7, 1.66, 2.16], [0.27, 3.42, 0.27], walnut)
      const window = g.offset([d * 1.72, 1.7, 2.235])
      windowFrame(window, w.sky !== 'day')
      flowerBox(window)
    }
    for (const sign of sides)
      g.offset([1.51 * sign, 3.54, 2.225])
        .spin(-sign * 0.62)
        .box([0, 0, 0], [1.41, 0.148, 0.14], walnut)
    g.box([0, 3.1, 2.22], [5.75, 0.18, 0.2], walnut)
    windowFrame(g.offset([0, 3.89, 2.221]), true)
    const eave = f.offset([s * 1.57, 4.01, 0]).spin(-s * 0.62)
    eave.box([0, 0, 0], [4.12, 0.34, 5.4], walnut)
    for (let i = 0; i < 5; i++) {
      f.mesh.material(snow ? 4 : 6, () =>
        eave.box(
          [s * (i - 2) * 0.79, 0.215, 0],
          [0.83, 0.21, 5.49],
          snow ? mul(ivory, 1.12) : mul(red, 0.8 + 0.05 * i),
        ),
      )
      eave.box([s * (i - 2) * 0.79, 0.085, 2.76], [0.81, 0.28, 0.16], cedar)
    }
    for (const z of [-1.25, 1.25]) windowFrame(turn(f, (s * Math.PI) / 2).offset([z, 1.7, 2.815]), true)
  }
  f.box([0, 5.32, 0], [0.35, 0.27, 5.65], snow ? ivory : wine)
  f.mesh.material(7, () => f.box([1.7, 4.72, -1], [0.78, 2.99, 0.8], stone))
  for (const y of [6.02, 6.27]) f.box([1.7, y, -1], [0.94, 0.13, 0.98], walnut)
  f.mesh.material(5, () => entrance(f.offset([0, 0, 2.27])))
  f.box([0, 2.72, 2.51], [2.12, 0.18, 0.91], teal)
}

function crystals(f: Frame, color: V) {
  for (let j = 0; j < 5; j++) {
    const h = 7 - Math.abs(j - 2) * 1.9
    const a = f.offset([(j - 2) * 1.35, -0.3, Math.sin(j) * 0.5]).spin((2 - j) * 0.24)
    const ring = (i: number, y: number, r: number) =>
      a.point(Math.sin((i * tau) / 6) * r, y, Math.cos((i * tau) / 6) * r)
    for (let i = 0; i < 6; i++) {
      const left = ring(i, h - 0.21 * (i % 2), 0.76),
        right = ring(i + 1, h - 0.21 * ((i + 1) % 2), 0.76)
      const tint = mix(color, ivory, (i % 3) * 0.15)
      a.mesh.tri(ring(i, 0, 1.07), ring(i + 1, 0, 1.07), left, mul(tint, 0.72))
      a.mesh.tri(ring(i + 1, 0, 1.07), right, left, tint, undefined, 0.23)
      a.mesh.tri(
        left,
        right,
        a.point(0.15, h + 2, -0.18),
        mix(tint, ivory, i % 2 ? 0.46 : 0.69),
        undefined,
        0.38,
      )
    }
    for (let k = 0; k < 4; k++) {
      const gem = turn(a, (k * tau) / 4 + 0.68).offset([0, 0, 1.1])
      gem.cone(0, 0.82, 0.39, 0.2, color, 5)
      gem.cone(0.82, 0.48, 0.2, 0, flame, 5)
    }
  }
}

export function building(f: Frame, w: World, p: ReturnType<typeof palette>) {
  if (w.landmark === 'none') return
  if (w.landmark === 'crystals') return crystals(f, p.bloom)
  if (w.landmark === 'cabin') cabin(f, w)
  else tower(f, w)
  f.mesh.material(5, () => fence(f))
}

export function blades() {
  const mesh = new Mesh(),
    f = new Frame(mesh)
  for (let i = 0; i < 4; i++) {
    const sail = f.spin((i * tau) / 4)
    // Keep the spar and canvas dimensions in sync with Globe::rotor.
    f.mesh.material(5, () => sail.box([0, 2.28, 0], [0.19, 4.65, 0.2], walnut))
    f.mesh.material(5, () => sail.box([0, 2.43, 0.107], [0.104, 4.31, 0.026], cedar))
    sail.box([0.55, 2.95, 0], [0.98, 3.35, 0.105], ivory)
    sail.box([1.025, 2.95, 0], [0.053, 3.39, 0.14], oak)
    sail.box([0.55, 4.35, 0], [0.98, 0.33, 0.114], red)
    sail.box([0.55, 4.105, 0], [0.98, 0.064, 0.114], gold)
    sail.box([0.55, 1.45, 0], [0.98, 0.12, 0.114], teal)
    // Cross battens wrap both sides. A gold line stitches the cloth panels.
    for (let j = 0; j <= 6; j++) {
      sail.box(
        [0.555, 1.28 + j * 0.553, 0],
        [1.04, j % 3 === 0 ? 0.066 : 0.035, 0.148],
        j % 3 === 0 ? oak : cedar,
      )
    }
    for (const x of [0.41, 0.73]) sail.box([x, 2.95, 0], [0.023, 3.31, 0.126], rgb('#deb782'))
    for (let j = 0; j < 3; j++) sail.box([0, 0.69 + j * 0.212, 0], [0.208, 0.058, 0.245], gold)
    sail
      .offset([0.539, 3.215, 0.065])
      .spin(Math.PI / 4)
      .box([0, 0, 0], [0.24, 0.24, 0.024], teal)
  }
  f.oval([0, 0, 0], [0.51, 0.51, 0.31], walnut, 1)
  f.oval([0, 0, 0.12], [0.442, 0.442, 0.29], gold, 1)
  f.oval([0, 0, 0.25], [0.271, 0.271, 0.195], teal, 1)
  f.offset([0, 0, 0.432])
    .spin(Math.PI / 4)
    .box([0, 0, 0], [0.163, 0.163, 0.048], flame)
  return mesh
}
