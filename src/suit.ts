import { ease, joint } from './rig'
import { Frame, Mesh, sphere } from './mesh'
import { add, cross, mul, norm, rgb, rotate, sub, tau, type V } from './math'

// Dimensions in millimetres. Materials match the shared planet shader.
const dye = 10,
  metal = 11,
  visor = 12
const fabric = rgb('#e1e2dd'),
  white = rgb('#faf9ee'),
  seal = rgb('#232a33'),
  rubber = rgb('#383f47')
const alloy = rgb('#a7b3bd'),
  slate = rgb('#67747f'),
  orange = rgb('#fa6925'),
  light = rgb('#89eeff')
const sides = [-1, 1]

export function panel(f: Frame, at: V, size: V, color: V, material = 0) {
  f.mesh.material(material, () => f.box(at, size, color))
}

// Smooth curved pieces without duplicating this mesh for each player's colour.
export function surface(
  f: Frame,
  color: V,
  effect: number,
  steps: number,
  rows: number,
  point: (u: number, v: number) => V,
) {
  let previous: { p: V; n: V }[] = []
  for (let j = 0; j <= rows; j++) {
    const ring = []
    for (let i = 0; i <= steps; i++) {
      const u = i / steps,
        v = j / rows
      const p = point(u, v)
      const n = norm(
        cross(
          sub(point(u + 0.0001, v), point(u - 0.0001, v)),
          sub(point(u, v + 0.0001), point(u, v - 0.0001)),
        ),
      )
      ring.push({ p, n })
      if (i && j)
        for (const a of [previous[i - 1], previous[i], ring[i], previous[i - 1], ring[i], ring[i - 1]])
          f.mesh.data.push(...a.p, ...a.n, ...color, effect)
    }
    previous = ring
  }
}

export function shell(f: Frame, at: V, r: V, c: V, material = 0, detail = 1) {
  sphere(detail, (a, b, d) => {
    for (const v of [a, b, d]) {
      const p = f.point(at[0] + v[0] * r[0], at[1] + v[1] * r[1], at[2] + v[2] * r[2])
      const n = norm(add(add(mul(f.x, v[0] / r[0]), mul(f.y, v[1] / r[1])), mul(f.z, v[2] / r[2])))
      f.mesh.data.push(...p, ...n, ...c, material)
    }
  })
}

// Tailored rings. The profile includes expansion pleats, seam shadow, and
// a forward offset for bent elbows, knees and the instep.
type Ring = [height: number, width: number, depth: number, shade?: number, forward?: number]
export function garment(f: Frame, profile: Ring[], color: V, material = 0, fold = 0, count = 12) {
  const rows = profile.map(([y, x, z, shade = 1, forward = 0], j) =>
    Array.from({ length: count }, (_, i) => {
      const a = (i * tau) / count
      const wrinkle = fold * Math.sin(3 * a + j * 0.9) * Math.cos(2 * a - j * 0.32)
      return {
        p: f.point(Math.sin(a) * (x + wrinkle), y + wrinkle, forward + Math.cos(a) * (z + wrinkle)),
        c: mul(color, shade),
      }
    }),
  )
  const data = f.mesh.data
  const normals = rows.map((row, j) =>
    row.map((_, i) =>
      norm(
        cross(
          sub(row[(i + 1) % count].p, row[(i + count - 1) % count].p),
          sub(rows[Math.min(j + 1, rows.length - 1)][i].p, rows[Math.max(j - 1, 0)][i].p),
        ),
      ),
    ),
  )
  const emit = (j: number, i: number) => {
    const { p, c } = rows[j][i]
    data.push(...p, ...normals[j][i], ...c, material)
  }
  for (let j = 1; j < rows.length; j++)
    for (let i = 0; i < count; i++) {
      const k = (i + 1) % count
      emit(j - 1, i)
      emit(j - 1, k)
      emit(j, k)
      emit(j - 1, i)
      emit(j, k)
      emit(j, i)
    }
}

export function ring(f: Frame, y: number, height: number, r: number, depth: number, c: V, effect = 0) {
  garment(
    f,
    [
      [y, r - 2, depth - 2, 0.66],
      [y + height - 3, r, depth],
      [y + height, r - 6, depth - 6, 0.91],
    ],
    c,
    effect,
    0,
    r < 100 ? 10 : 14,
  )
}

function helmet(f: Frame) {
  const head = f.offset([0, 1462, 8])
  shell(head, [0, 0, 0], [176, 188, 183], white, 0, 3)
  // The faceplate follows the spherical shell; its rim rounds away at the temples.
  for (const [w, h, r, c, kind] of [
    [1.32, 0.765, 11, seal, 0],
    [1.26, 0.699, 15, alloy, metal],
    [1.21, 0.648, 19, rgb('#1c2b36'), visor],
  ] as const) {
    surface(head, c, kind, 18, kind === visor ? 10 : 5, (u, v) => {
      const x = u * 2 - 1,
        y = v * 2 - 1
      const a = x * w * (1 - 0.155 * y ** 6),
        b = y * h * (1 - 0.15 * x ** 6) - 0.075
      return head.point(
        (176 + r) * Math.sin(a) * Math.cos(b),
        (188 + r) * Math.sin(b),
        (183 + r) * Math.cos(a) * Math.cos(b * 0.78),
      )
    })
  }
  // Painted centreline over the crown, visible from the follow camera.
  surface(head, white, dye, 2, 18, (u, v) => {
    const x = (0.5 - u) * 44,
      a = v * 3.35 - 0.76,
      s = Math.sqrt(1 - (x / 176) ** 2)
    return head.point(x, 192 * s * Math.sin(a), -187 * s * Math.cos(a))
  })
  for (const sign of sides) {
    const hinge = head.offset([sign * 169, -4, 4]).spin((-sign * Math.PI) / 2)
    ring(hinge, -14, 24, 71, 71, seal)
    ring(hinge, 8, 11, 58, 58, alloy, metal)
    shell(hinge, [0, 16, 0], [53, 12, 53], white, dye)
    shell(hinge, [0, 26, 0], [24, 5, 24], seal, 0, 0)
    panel(head, [sign * 79, -19, -159], [43, 24, 24], alloy, metal)
    panel(head, [sign * 79, -19, -173], [32, 11, 6], orange)
  }
  panel(head, [0, -53, -172], [117, 35, 20], seal)
  for (const x of [-36, 0, 36]) panel(head, [x, -53, -186], [24, 7, 5], light, 0.82)
  garment(
    f,
    [
      [1295, 172, 164],
      [1309, 158, 148],
      [1331, 103, 103],
    ],
    seal,
    0,
    0,
    14,
  )
  ring(f, 1259, 46, 171, 161, seal)
  ring(f, 1291, 19, 176, 168, alloy, metal)
  ring(f, 1310, 14, 164, 154, orange)
}

function leg(body: Frame, s: number, rustic: boolean, shoes: boolean) {
  const f = body.offset([s * 112, 0, 0])
  garment(
    f,
    [
      [86, 76, 86, 0.61],
      [172, 71, 76, 0.78],
      [195, 84, 86],
      [213, 86, 87],
      [227, 78, 79, 0.75],
      [272, 90, 90],
      [308, 86, 93],
      [337, 92, 93],
      [365, 77, 83, 0.77, 5],
      [386, 84, 87, 0.9, 6],
      [414, 81, 91, 0.65, 9],
      [453, 88, 96, 0.86, 13],
      [498, 82, 91, 0.71, 10],
      [522, 88, 92],
      [573, 94, 99],
      [596, 91, 100, 0.9],
      [634, 101, 108],
      [718, 108, 116],
      [746, 101, 109, 0.78],
      [786, 107, 111],
      [846, 100, 98, 0.59],
    ],
    rustic ? trousers : fabric,
    0,
    6,
  )
  if (rustic) {
    for (const y of [273, 295, 317]) ring(f, y, 20, 94, 100, y === 295 ? leather : hide)
    ring(f.offset([0, 0, 9]), 454, 33, 96, 108, hide)
    shell(f, [0, 449, 91], [76, 90, 35], leather)
    panel(f, [s * 88, 608, 3], [29, 82, 112], hide)
    panel(f, [s * 92, 627, 3], [30, 42, 119], leather)
    if (shoes) return
  } else {
    ring(f, 290, 51, 100, 105, white, dye)
    ring(f.offset([0, 0, 8]), 402, 26, 98, 103, rubber)
    ring(f.offset([0, 0, 7]), 469, 22, 98, 104, rubber)
    shell(f, [0, 447, 95], [78, 97, 41], alloy)
    shell(f, [0, 447, 112], [64, 78, 33], seal)
    panel(f, [s * 87, 647, 3], [39, 147, 118], slate)
    panel(f, [s * 100, 651, 3], [37, 127, 110], fabric)
    panel(f, [s * 109, 694, 3], [30, 42, 115], white, dye)
  }
  // Moulded sole, rolled toe, heel guard, and individually raised tread blocks.
  const boot = f.offset([0, 0, 48])
  garment(
    boot,
    [
      [5, 92, 143, 0.65],
      [21, 96, 151],
      [39, 95, 148],
      [64, 89, 144, 0.73],
      [89, 85, 134, 0.94],
      [127, 79, 106, 1, -22],
      [153, 77, 90, 0.93, -43],
    ],
    rubber,
  )
  for (let i = -2; i <= 2; i++) panel(boot, [0, 8, i * 47], [i === 0 ? 178 : 149, 16, 31], seal)
  shell(boot, [0, 86, 63], [85, 54, 93], rustic ? leather : slate)
  panel(f, [0, 82, -86], [113, 59, 25], seal)
  panel(f, [0, 83, -100], [72, 11, 6], alloy, metal)
  ring(f, 121, 45, 91, 102, seal)
  ring(f, 162, 22, 88, 97, alloy, metal)
}

function arm(body: Frame, s: number, rustic: boolean) {
  const f = body.offset([s * 308, 0, 0]).spin(s * 0.065)
  garment(
    f,
    [
      [796, 52, 55, 0.52, 42],
      [866, 64, 69, 1, 36],
      [903, 70, 70, 1, 22],
      [923, 61, 64, 0.78, 15],
      [947, 72, 76, 1, 7],
      [968, 64, 63, 0.68, 0],
      [996, 73, 71, 0.91, -7],
      [1011, 65, 66, 0.66, -8],
      [1044, 77, 78, 0.95, -10],
      [1079, 72, 74, 0.86, -9],
      [1120, 74, 75, 1, -5],
    ],
    rustic ? linen : fabric,
    0,
    5,
  )
  garment(
    f,
    [
      [1097, 76, 80, 0.72],
      [1132, 87, 95],
      [1179, 95, 99],
      [1218, 94, 98],
      [1250, 80, 78],
      [1274, 46, 49],
      [1282, 3, 4],
    ],
    rustic ? linen : white,
    rustic ? 0 : dye,
    0,
    14,
  )
  const hand = f.offset([0, 0, 47])
  if (rustic) {
    ring(f, 1090, 33, 92, 98, leather)
    ring(f, 1099, 17, 95, 101, white, dye)
    ring(hand, 788, 72, 72, 75, hide)
    for (const y of [800, 837]) ring(hand, y, 16, 75, 79, leather)
    shell(hand, [0, 746, 0], [59, 72, 62], leather)
    for (let i = 0; i < 4; i++)
      shell(hand, [-7 * s, 694 + (i - 1) ** 2 * 3, (i - 1.5) * 24], [31, 39, 16], hide, 0, 0)
    shell(hand, [-s * 27, 737, 49], [26, 47, 24], leather)
    return
  }
  ring(f, 1086, 34, 93, 99, rubber)
  ring(f, 1097, 15, 96, 101, alloy, metal)
  ring(hand, 801, 43, 69, 68, seal)
  ring(hand, 818, 16, 73, 72, alloy, metal)
  ring(hand, 783, 21, 66, 65, white, dye)
  shell(hand, [0, 745, 0], [54, 67, 61], rubber)
  shell(hand, [s * 26, 743, 0], [38, 56, 56], fabric)
  for (let i = 0; i < 4; i++)
    shell(hand, [-7 * s, 694 + (i - 1) ** 2 * 3, (i - 1.5) * 24], [31, 39, 16], seal, 0, 0)
  shell(hand, [-s * 27, 737, 49], [26, 47, 24], alloy, 0, 0)
}

// A chamfered rigid case; negative Z faces the follow camera.
export function casework(f: Frame, at: V, dimensions: V, color: V, effect = 0) {
  const [w, h, d] = mul(dimensions, 0.5),
    a = f.offset(at)
  const k = Math.min(19, w * 0.31, h * 0.29)
  const rim = [
    [-w + k, -h],
    [w - k, -h],
    [w, -h + k],
    [w, h - k],
    [w - k, h],
    [-w + k, h],
    [-w, h - k],
    [-w, -h + k],
  ]
  const start = f.mesh.data.length
  for (let i = 0; i < 8; i++) {
    const [x, y] = rim[i],
      [u, v] = rim[(i + 1) % 8]
    const b = a.point(x, y, -d),
      c = a.point(u, v, -d),
      b2 = a.point(x, y, d),
      c2 = a.point(u, v, d)
    f.mesh.quad(b, c, c2, b2, color)
    f.mesh.tri(a.point(0, 0, -d), c, b, color)
    f.mesh.tri(a.point(0, 0, d), b2, c2, color)
  }
  for (let i = start + 9; i < f.mesh.data.length; i += 10) f.mesh.data[i] = effect
}

function pack(f: Frame) {
  const p = f.offset([0, 1051, -173])
  casework(p, [0, 0, 0], [331, 457, 138], seal)
  casework(p, [0, 0, -56], [312, 434, 118], alloy)
  casework(p, [0, 39, -82], [284, 335, 91], white, dye)
  // Recessed radiator louvers and a separate, latched lower battery.
  casework(p, [0, 76, -126], [211, 151, 14], seal)
  for (let j = 0; j < 7; j++) panel(p, [0, 19 + j * 19, -135], [181, 9, 10], j === 6 ? white : alloy, metal)
  casework(p, [0, -160, -103], [271, 107, 74], rubber)
  casework(p, [0, -157, -131], [225, 81, 33], fabric)
  panel(p, [0, -154, -151], [162, 32, 8], slate)
  for (let i = 0; i < 4; i++) panel(p, [-55 + i * 36, -154, -157], [26, 12, 4], i === 3 ? seal : light, 0.83)
  panel(p, [0, -46, -135], [120, 44, 21], fabric)
  panel(p, [0, -46, -148], [92, 25, 11], seal)
  for (let i = -1; i <= 1; i++) panel(p, [i * 26, -46, -155], [17, 9, 4], i === 1 ? orange : light, 0.93)
  for (const s of sides) {
    const tank = p.offset([s * 174, 0, -27])
    garment(
      tank,
      [
        [-172, 10, 9, 0.5],
        [-160, 31, 34],
        [-146, 38, 43],
        [127, 38, 43],
        [151, 31, 33],
        [162, 12, 11],
      ],
      white,
      0,
      0,
      10,
    )
    for (const y of [-116, 80]) ring(tank, y, 31, 42, 46, slate, metal)
    panel(p, [s * 134, -151, -131], [26, 63, 29], alloy, metal)
    panel(p, [s * 133, 14, -129], [12, 276, 12], rubber)
    panel(p, [s * 85, 179, -127], [49, 23, 11], orange)
    for (const y of [-92, 179]) shell(p, [s * 126, y, -132], [8, 8, 7], alloy, metal, 0)
    // Supply hoses curl out from the pack into the waist sockets.
    const hose = (t: number) => {
      const a = t * Math.PI
      return p.point(
        s * (174 + 39 * Math.sin(a) - 40 * t),
        -162 - 106 * Math.sin(a) - 24 * t,
        136 - 165 * Math.cos(a),
      )
    }
    surface(p, inkHose, 0, 7, 14, (u, v) => {
      const dir = norm(sub(hose(v + 0.001), hose(v - 0.001)))
      const radial = norm(cross(dir, f.x))
      const q = rotate(radial, dir, u * tau)
      return add(hose(v), mul(q, 17 + 1.6 * Math.cos(14 * Math.PI * v)))
    })
  }
  const radio = p.offset([110, 208, -24])
  panel(radio, [0, 0, 0], [56, 81, 52], rubber)
  panel(radio, [0, 89, 0], [13, 139, 14], seal)
  panel(radio, [0, 161, 0], [16, 23, 16], orange)
}

const inkHose = rgb('#4a535c')

const trousers = rgb('#584132'),
  hide = rgb('#422923'),
  leather = rgb('#884827'),
  linen = rgb('#e3c696')
const skinTone = rgb('#d79265'),
  hair = rgb('#512d20'),
  beard = rgb('#683a22')
function face(f: Frame, far: boolean) {
  const h = f.offset([0, 1450, 4])
  shell(h, [0, 0, 0], [141, 169, 143], skinTone, 0, far ? 1 : 2)
  shell(h, [0, 39, -25], [152, 144, 136], hair, 0, far ? 0 : 2)
  shell(h, [0, -101, 72], [121, 101, 93], beard, 0, far ? 0 : 2)
  if (far) return
  // Spun locks, a split moustache and a small braided beard clasp.
  for (const s of sides) {
    shell(h, [s * 135, -19, 7], [24, 45, 26], skinTone)
    shell(h, [s * 110, -33, 64], [22, 76, 45], beard)
    shell(h, [s * 47, 1, 132], [24, 14, 9], hide)
    shell(h, [s * 47, 0, 138], [11, 12, 7], seal)
    shell(h, [s * 47 - 2, 4, 144], [4, 4, 3], white, 0, 0)
    shell(h.offset([s * 50, 27, 128]).spin(s * 0.15), [0, 0, 0], [39, 11, 11], hair)
    shell(h.offset([s * 38, -68, 158]).spin(-s * 0.32), [0, 0, 0], [49, 23, 19], hair)
    for (let i = 0; i < 3; i++) shell(h, [s * (36 + i * 29), 100 - i * 13, 89 - i * 19], [38, 48, 34], beard)
  }
  shell(h, [0, -23, 140], [23, 28, 21], skinTone)
  for (let i = -2; i <= 2; i++)
    shell(h, [i * 34, -141, 111 - Math.abs(i) * 8], [37, 74 - Math.abs(i) * 14, 39], beard)
  ring(h.offset([0, 0, 110]), -202, 16, 34, 32, rgb('#d69842'), metal)
  garment(
    f,
    [
      [1200, 110, 110],
      [1343, 94, 102],
    ],
    linen,
  )
}

// Collect skin weights once at mesh creation. A soft band at every joint
// lets continuous cloth follow both bones without opening cracks.
export class Skin extends Mesh {
  weights: number[] = []
  bind(a: number, b = a, lo = 0, hi = 1) {
    for (let i = (this.weights.length / 3) * 10; i < this.data.length; i += 10) {
      const blend = a === b ? 0 : ease((this.data[i + 1] - lo) / (hi - lo))
      this.weights.push(a + 1, b + 1, Math.round(blend * 255))
    }
  }
  leg(s: number) {
    const j = s < 0 ? joint.rightThigh : joint.leftThigh
    for (let i = (this.weights.length / 3) * 10; i < this.data.length; i += 10) {
      const y = this.data[i + 1]
      if (y < 300) this.weights.push(j + 3, j + 2, Math.round(255 * ease((y - 137) / 75)))
      else if (y > 700) this.weights.push(j + 1, joint.hips + 1, Math.round(255 * ease((y - 733) / 115)))
      else this.weights.push(j + 2, j + 1, Math.round(255 * ease((y - 378) / 144)))
    }
  }
  arm(s: number) {
    const j = s < 0 ? joint.rightArm : joint.leftArm
    this.bind(j + 1, j, 916, 1034)
  }
  coat() {
    // The hem follows whichever leg passes beneath it. Fade to pelvis
    // motion across the middle so the fabric remains continuous.
    for (let i = 0; i < this.data.length; i += 10) {
      const x = this.data[i],
        y = this.data[i + 1]
      const leg = x < 0 ? joint.rightThigh : joint.leftThigh
      const lift = ease((0.847 - y) / 0.205) * ease(Math.abs(x) / 0.107) * 0.74
      const upper = ease((y - 0.85) / 0.16)
      this.weights.push(joint.hips + 1, (y < 0.85 ? leg : joint.chest) + 1, Math.round((lift + upper) * 255))
    }
  }
  finish() {
    for (let i = 0; i < this.data.length; i += 10) {
      this.data[i] *= 0.001
      this.data[i + 1] *= 0.001
      this.data[i + 2] *= 0.001
      if (this.data[i + 9] === 0) this.data[i + 9] = 15
    }
    return this
  }
}

export function distantSuit(rustic = false, shoes = false) {
  const mesh = new Skin(),
    f = new Frame(mesh)
  if (rustic) face(f, true)
  else {
    f.oval([0, 1460, 0], [197, 192, 189], white, 1)
    f.oval([0, 1463, 83], [179, 139, 151], seal, 1, visor)
  }
  mesh.bind(joint.head)
  f.oval([0, 1000, 0], [234, 373, 164], rustic ? linen : fabric, 1)
  if (!rustic) {
    f.box([0, 1046, -200], [348, 539, 186], slate)
    panel(f, [0, 1042, -303], [291, 474, 43], white, dye)
    f.box([0, 1110, -331], [207, 168, 26], seal)
  }
  mesh.bind(joint.hips, joint.chest, 800, 1020)
  for (const s of sides) {
    const leg = f.offset([s * 112, 0, 0])
    garment(
      leg,
      [
        [132, 79, 79],
        [450, 91, 92],
        [795, 105, 109],
      ],
      rustic ? trousers : fabric,
      0,
      0,
      7,
    )
    if (!shoes) leg.box([0, 81, 36], [163, 146, 271], rubber)
    mesh.leg(s)
    const arm = f.offset([s * 247, 0, 0])
    garment(
      arm,
      [
        [694, 69, 69],
        [975, 74, 74],
        [1180, 83, 83],
      ],
      rustic ? linen : fabric,
      0,
      0,
      6,
    )
    arm.oval([0, 1193, 0], [98, 113, 124], rustic ? linen : white, 0, rustic ? 0 : dye)
    arm.oval([0, 704, 26], [75, 82, 73], rustic ? hide : seal)
    mesh.arm(s)
  }
  return mesh.finish()
}

export function suit(rustic = false, shoes = false) {
  const mesh = new Skin(),
    f = new Frame(mesh)
  garment(
    f,
    [
      [719, 23, 20, 0.36],
      [716, 129, 75, 0.44],
      [737, 178, 112, 0.65],
      [783, 182, 117, 0.85],
      [828, 175, 122],
      [877, 169, 114, 0.62],
      [911, 160, 119, 0.84],
      [941, 182, 129, 1],
      [969, 171, 121, 0.68],
      [1021, 184, 129, 0.9],
      [1134, 198, 134],
      [1207, 217, 129, 0.95],
      [1250, 197, 124],
      [1292, 131, 101, 0.66],
    ],
    rustic ? linen : fabric,
    rustic ? dye : 0,
    5,
    16,
  )
  if (rustic) {
    // Continue the trousers underneath the belt, below the dyed tunic.
    for (let i = 0; i < mesh.data.length; i += 10) {
      if (mesh.data[i + 1] > 815) continue
      for (let j = 0; j < 3; j++) mesh.data[i + 6 + j] *= trousers[j] / linen[j]
      mesh.data[i + 9] = 15
    }
  }
  mesh.bind(joint.hips, joint.chest, 847, 1000)
  ring(f, 822, 65, 191, 134, rustic ? hide : seal)
  casework(f, [0, 852, 136], [89, 54, 24], alloy, metal)
  for (const s of sides) {
    mesh.bind(joint.hips, joint.chest, 887, 995)
    leg(f, s, rustic, shoes)
    mesh.leg(s)
    arm(f, s, rustic)
    mesh.arm(s)
    if (rustic) continue
    panel(f, [s * 122, 859, 110], [88, 73, 55], slate)
    panel(f, [s * 119, 865, 141], [54, 41, 17], orange)
    const strap = f.offset([s * 138, 1113, 108]).spin(-s * 0.13)
    panel(strap, [0, 0, 0], [49, 303, 51], seal)
    panel(strap, [0, 31, 26], [28, 203, 13], white, dye)
    panel(strap, [0, -66, 32], [56, 39, 19], alloy, metal)
  }
  if (!rustic) {
    casework(f, [0, 1117, 141], [223, 147, 73], slate)
    casework(f, [0, 1117, 173], [205, 132, 34], white)
    panel(f, [0, 1136, 194], [153, 39, 9], seal)
    panel(f, [-22, 1136, 201], [81, 12, 6], light, 0.73)
    for (let i = 0; i < 4; i++) panel(f, [i * 40 - 59, 1080, 195], [26, 21, 19], i === 0 ? orange : rubber)
    mesh.bind(joint.hips, joint.chest, 887, 995)
    pack(f)
    mesh.bind(joint.chest)
    helmet(f)
  } else face(f, false)
  mesh.bind(joint.head)
  return mesh.finish()
}
