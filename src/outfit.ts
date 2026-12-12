import type { WearableId } from './equipment.ts'
import { cross, east, len, norm, rgb, sub, tau, type V } from './math.ts'
import { Frame, Mesh } from './mesh.ts'
import { casework, garment, panel, ring, shell, surface } from './suit.ts'

// Bind-pose millimetres, facing +Z. One shared mesh per attachment, independent
// of the wearer's dye. Only the two shoes need distinct left/right geometry.
const ink = rgb('#222939'),
  cream = rgb('#ffedcc'),
  brass = rgb('#eaa442')
const leather = rgb('#854229'),
  hide = rgb('#4a2d24'),
  alloy = rgb('#878880')
const scarlet = rgb('#91243a'),
  marine = rgb('#244c38'),
  sage = rgb('#a89b65')
const metal = 11
const sides = [-1, 1]

export function mount(id: WearableId, sign = 1) {
  switch (id) {
    case 'beanie':
    case 'hood':
      return 'head'
    case 'boots':
    case 'runners':
      return sign > 0 ? 'leftFoot' : 'rightFoot'
    case 'hammer':
    case 'lantern':
      return 'rightHand'
    default:
      return 'chest'
  }
}

function cord(f: Frame, a: V, b: V, r: number, color: V) {
  const axis = sub(b, a),
    y = norm(axis),
    x = east(y)
  new Frame(f.mesh, f.point(...a), x, y, cross(x, y)).cone(0, len(axis), r, r, color, 5)
}

function beanie(f: Frame, far: boolean) {
  const head = f.offset([0, 1450, 4]),
    wool = rgb('#a53923')
  garment(
    head,
    [
      [40, 155, 158, 0.76],
      [69, 162, 165],
      [110, 153, 155],
      [150, 123, 128, 1, -9],
      [182, 81, 75, 0.94, -36],
      [203, 8, 7, 0.75, -66],
    ],
    wool,
    0,
    3,
    far ? 8 : 20,
  )
  shell(head, [0, 211, -66], [29, 27, 30], cream, 0, far ? 0 : 1)
  if (far) return
  // Raised knit, double folded rim and a stitched leather maker's tag.
  surface(head, rgb('#c04a28'), 0, 64, 5, (u, v) => {
    const a = tau * u,
      rib = 3 * Math.sin(a * 20) + 4 * Math.sin(Math.PI * v)
    return head.point((165 + rib) * Math.sin(a), 40 + 53 * v, (167 + rib) * Math.cos(a))
  })
  for (const y of [42, 85]) ring(head, y, 9, 175, 177, cream)
  casework(head, [0, 67, -175], [56, 45, 11], leather)
  for (const s of sides) panel(head.offset([s * 10, 67, -181]).spin(s * 0.68), [0, 0, 0], [6, 33, 5], cream)
}

function hood(f: Frame, far: boolean) {
  // Shape the opening around the brow and cheeks, then gather the extra
  // fabric behind the neck. The outer seam doubles as the hood lining.
  function cowl(u: number, v: number, pad: number) {
    const t = Math.max(0, Math.min(1, v / 0.697))
    const gap = 0.84 * Math.sin(Math.PI * t) ** 0.52
    const a = gap + u * (tau - 2 * gap)
    const lift = (v - 0.39) * 2.56
    const radius = v < 0.39 ? 1 + 0.045 * Math.cos(v * 14) : Math.cos(lift)
    const folds = 6 * Math.sin(7 * a + 3 * v) + 4 * Math.sin(11 * a - v) + pad
    const y = v < 0.39 ? 1273 + v * 454 : 1450 + 227 * Math.sin(lift)
    const brow = 49 * Math.exp(-80 * (v - 0.683) ** 2) * Math.cos(a)
    return f.point(
      (174 + folds) * radius * Math.sin(a),
      y,
      -13 + (205 + folds) * radius * Math.cos(a) - 46 * v ** 4 + brow,
    )
  }
  surface(f, marine, 0, far ? 14 : 32, far ? 9 : 24, (u, v) => cowl(u, v, 0))
  if (far) return
  for (const edge of [0, 0.979]) {
    surface(f, sage, 0, 2, 18, (u, v) => cowl(edge + u * 0.021, v * 0.697, 4))
    surface(f, hide, 0, 2, 18, (u, v) => cowl(edge ? 1 : 0, v * 0.697, 4 - u * 27))
  }
  surface(f, sage, 0, 2, 18, (u, v) => cowl(0.497 + u * 0.006, v, 4))
  garment(
    f,
    [
      [1227, 223, 156, 0.65],
      [1253, 228, 167],
      [1297, 191, 211, 0.9],
      [1322, 169, 188],
    ],
    marine,
    0,
    6,
    20,
  )
  shell(f, [0, 1282, -203], [24, 24, 10], brass, metal)
  for (const s of sides) {
    cord(f, [s * 60, 1287, 191], [s * 75, 1187, 169], 4, cream)
    panel(f, [s * 75, 1183, 169], [10, 23, 11], brass, metal)
  }
}

function outerwear(f: Frame, coat: boolean, far: boolean) {
  const color = coat ? rgb('#29567c') : rgb('#bb6826')
  const hem = coat ? 661 : 799
  if (far) {
    garment(
      f,
      [
        [hem, 222, 161],
        [1180, 239, 155],
        [1290, 167, 134],
      ],
      color,
      0,
      0,
      9,
    )
    ring(f, 870, 48, 218, 162, hide)
    return
  }
  garment(
    f,
    [
      [hem, 225, 164, 0.7],
      [hem + 30, 227, 169],
      [845, 213, 167],
      [918, 195, 142, 0.76],
      [982, 203, 144],
      [1112, 221, 147],
      [1197, 232, 142],
      [1255, 217, 135, 0.91],
      [1291, 160, 119, 0.75],
    ],
    color,
    0,
    4,
    18,
  )
  ring(f, hem, 23, 233, 174, coat ? sage : hide)
  // Wide cinch with a cast buckle, rivets and a little leather purse.
  ring(f, 866, 68, 218, 167, hide)
  casework(f, [0, 898, 169], [81, 58, 14], brass, metal)
  casework(f, [0, 898, 178], [62, 38, 7], leather)
  casework(f, [-137, 859, 126], [108, 122, 57], leather)
  casework(f, [-137, 885, 153], [113, 58, 28], hide)
  shell(f, [-137, 870, 169], [10, 10, 5], brass, metal, 0)
  for (const s of sides) {
    shell(f, [s * 104, 900, 144], [9, 9, 7], brass, metal, 0)
    // Ties follow the front split and a layered yoke drapes each shoulder.
    panel(f, [s * 24, 1144, 146], [18, 198, 12], hide)
    for (let i = 0; i < 4; i++) {
      const y = 1060 + i * 42
      cord(f, [s * 24, y, 156], [-s * 24, y + 31, 156], 4, cream)
    }
    shell(f, [s * 181, 1206, -5], [71, 74, 113], hide)
    shell(f, [s * 170, 1244, -5], [76, 54, 121], coat ? sage : leather)
    for (let j = 0; j < 4; j++) shell(f, [s * (145 + j * 21), 1238, -124 + j * 9], [7, 7, 6], brass, metal, 0)
  }
  if (coat) {
    // Uneven winter fur collar, high on the shoulders, tapering at the throat.
    for (let i = 0; i < 24; i++) {
      const a = (i * tau) / 24
      const r = 43 + 7 * Math.cos(a * 7)
      shell(
        f,
        [196 * Math.sin(a), 1237 - 36 * Math.cos(a) + 9 * Math.sin(a * 5), 138 * Math.cos(a)],
        [r, r * 1.35, r],
        i % 3 ? rgb('#d2bda0') : cream,
        0,
        0,
      )
    }
  }
}

function shoe(body: Frame, sign: number, running: boolean, far: boolean) {
  const f = body.offset([sign * 112, 0, 48])
  const color = running ? rgb('#7d793d') : leather
  const trim = running ? leather : hide
  if (far) {
    f.box([0, 100, 0], [198, 152, 326], color)
    f.box([0, 19, 0], [202, 37, 335], trim)
    return
  }
  garment(
    f,
    [
      [2, 1, 1, 0.52],
      [2, 96, 152, 0.66],
      [18, 102, 165],
      [39, 101, 163],
      [52, 98, 160, 0.8],
    ],
    running ? hide : ink,
  )
  garment(
    f,
    [
      [47, 98, 161, 0.66],
      [77, 97, 162],
      [108, 95, 149],
      [133, 93, 131, 1, -12],
      [158, 90, 111, 0.94, -35],
      [188, 92, 104, 1, -48],
      [running ? 201 : 246, 94, 105, 0.85, -48],
    ],
    color,
    0,
    2,
    16,
  )
  const cuff = f.offset([0, 0, -48])
  ring(cuff, running ? 173 : 218, 34, 101, 112, trim)
  casework(f, [0, 109, -152], [109, 119, 29], trim)
  panel(f, [0, 143, -169], [30, 71, 8], running ? color : brass)
  shell(f, [0, 97, -171], [9, 9, 4], brass, metal, 0)
  for (const side of sides) {
    for (let j = 0; j < 3; j++) {
      const z = 127 - 27 * j,
        y = 125 + 16 * j
      cord(f, [side * 43, y, z], [-side * 43, y + 13, z - 21], 5, running ? ink : cream)
    }
    if (!running && side === sign) casework(cuff, [sign * 99, 225, 0], [17, 39, 58], brass, metal)
  }
}

function pack(f: Frame, far: boolean) {
  const p = f.offset([0, 1006, -234]),
    canvas = rgb('#aa6333'),
    olive = rgb('#6f713d')
  const roll = p.offset([0, 156, -83]).spin(Math.PI * 0.5)
  if (far) {
    p.box([0, 0, 0], [352, 435, 197], canvas)
    roll.cone(-222, 444, 78, 78, olive, 7)
    return
  }
  casework(p, [0, 0, 0], [367, 445, 194], hide)
  casework(p, [0, 3, -23], [351, 413, 183], canvas)
  casework(p, [0, -73, -117], [277, 205, 71], olive)
  casework(p, [0, -16, -145], [286, 110, 43], canvas)
  for (const s of sides) {
    casework(p, [s * 179, -66, -10], [69, 188, 115], olive)
    panel(p, [s * 94, -86, -163], [29, 172, 18], leather)
    casework(p, [s * 94, -61, -179], [44, 46, 16], brass, metal)
    panel(p, [s * 94, -60, -190], [23, 22, 6], hide)
    panel(p, [s * 133, 68, -121], [55, 104, 23], leather)
  }
  // Full leather shoulder straps run from the belt over the yoke to the bag.
  for (const s of sides) {
    surface(f, hide, 0, 3, 14, (u, v) => {
      const a = -0.64 + v * 3.82
      const x = s * (116 + 18 * Math.cos(2 * a)) + (u - 0.5) * 43
      return f.point(x, 1068 + 231 * Math.sin(a), 127 * Math.cos(a) - 29 * Math.sin(a) ** 2)
    })
    casework(f, [s * 132, 1073, 130], [47, 41, 12], brass, metal)
    panel(f, [s * 132, 1073, 138], [31, 22, 6], hide)
  }
  // Waxed bedroll with concentric rolled ends and two leather cinches.
  garment(
    roll,
    [
      [-225, 1, 1],
      [-223, 68, 68],
      [-210, 84, 86],
      [0, 78, 82],
      [210, 84, 86],
      [223, 68, 68],
      [225, 1, 1],
    ],
    olive,
    0,
    4,
  )
  for (const s of sides) {
    ring(roll, 123 * s - 15, 33, 91, 92, hide)
    panel(roll, [0, 123 * s, -91], [39, 45, 11], brass, metal)
    for (let j = 0; j < 3; j++)
      roll.cone(s * (225 + j * 3), 2, 59 - j * 17, 59 - j * 17, j % 2 ? olive : rgb('#444c28'), 12)
  }
  casework(p, [0, -31, -164], [61, 46, 13], cream)
  for (const s of sides) panel(p.offset([s * 10, -31, -175]).spin(s * 0.7), [0, 0, 0], [8, 31, 5], marine)
}

function cape(f: Frame, far: boolean) {
  // A continuous flared mantle. The hem and embroidery follow the same folds.
  function drape(u: number, v: number, pad: number) {
    const x = 1 - 2 * u
    const depth = 1 - v
    const fold = Math.cos(x * 13 + 1.6 * v)
    return f.point(
      x * (216 + 96 * depth),
      1253 - depth * (750 - 76 * x * x + 16 * fold),
      -192 - depth * 233 + 114 * x * x + (17 + 18 * depth) * fold - pad,
    )
  }
  surface(f, scarlet, 0, far ? 8 : 32, far ? 4 : 10, (u, v) => drape(u, v, 0))
  if (far) return
  for (const h of [0.035, 0.084, 0.916]) {
    surface(f, brass, 0, 32, 1, (u, v) => drape(u, h + v * (h === 0.084 ? 0.009 : 0.022), 6))
  }
  for (const edge of [0, 0.979]) surface(f, brass, 0, 1, 10, (u, v) => drape(edge + 0.021 * u, v, 7))
  for (const sign of sides) {
    shell(f, [sign * 163, 1244, -47], [76, 43, 113], scarlet)
    shell(f, [sign * 153, 1238, -147], [30, 29, 12], brass, metal)
  }
  // Split compass rose, laid onto the fabric in parameter space.
  for (let i = 0; i < 8; i++) {
    const a = (tau * i) / 8
    const tip = drape(0.5 + 0.18 * Math.cos(a), 0.62 + 0.15 * Math.sin(a), 12)
    const left = drape(0.5 + 0.054 * Math.cos(a - 0.43), 0.62 + 0.045 * Math.sin(a - 0.43), 12)
    const right = drape(0.5 + 0.054 * Math.cos(a + 0.43), 0.62 + 0.045 * Math.sin(a + 0.43), 12)
    const center = drape(0.5, 0.62, 12)
    f.mesh.tri(center, left, tip, cream)
    f.mesh.tri(center, tip, right, brass)
  }
}

function handItem(f: Frame, lantern: boolean, far: boolean, unlit: boolean) {
  const hand = f.offset([-261, 740, 47])
  if (!lantern) {
    const h = hand.spin(0.43)
    h.cone(-155, 383, 21, 17, leather, far ? 5 : 10)
    casework(h, [0, 211, 0], [98, 90, 231], ink)
    if (!far) {
      for (const s of sides) casework(h, [0, 211, s * 119], [112, 104, 42], alloy, metal)
      for (const y of [-153, -120, 139, 167]) ring(h, y, 17, 26, 26, hide)
      panel(h, [-49, 210, 0], [5, 46, 53], brass)
    }
  } else {
    const lamp = hand.offset([-58, -256, 0])
    cord(hand, [-57, -10, -39], [-58, -144, -61], 9, ink)
    cord(hand, [-57, -10, 39], [-58, -144, 61], 9, ink)
    shell(lamp, [0, 0, 0], [74, 110, 74], rgb(unlit ? '#4b4337' : '#ffbd56'), unlit ? 15 : 0.98, far ? 0 : 1)
    lamp.cone(74, 49, 109, 48, brass, far ? 6 : 14)
    lamp.cone(-113, 37, 89, 101, brass, far ? 6 : 14)
    if (!far) {
      for (let j = 0; j < 4; j++) {
        const a = (tau * (j + 0.5)) / 4
        lamp.offset([86 * Math.cos(a), 0, 86 * Math.sin(a)]).cone(-81, 162, 7, 7, brass, 5)
      }
      ring(lamp, -94, 15, 103, 103, brass, metal)
      ring(lamp, 68, 17, 104, 104, brass, metal)
    }
  }
}

export function outfit(id: WearableId, distant: boolean, sign = 1, unlit = false): Mesh {
  const mesh = new Mesh()
  const f = new Frame(mesh)
  mesh.material(15, () => {
    switch (id) {
      case 'beanie':
        return beanie(f, distant)
      case 'hood':
        return hood(f, distant)
      case 'jacket':
      case 'coat':
        return outerwear(f, id === 'coat', distant)
      case 'runners':
      case 'boots':
        return shoe(f, sign, id === 'runners', distant)
      case 'cape':
        return cape(f, distant)
      case 'pack':
        return pack(f, distant)
      case 'hammer':
      case 'lantern':
        return handItem(f, id === 'lantern', distant, unlit)
    }
  })
  for (let i = 0; i < mesh.data.length; i += 10) {
    mesh.data[i] *= 0.001
    mesh.data[i + 1] *= 0.001
    mesh.data[i + 2] *= 0.001
  }
  return mesh
}
