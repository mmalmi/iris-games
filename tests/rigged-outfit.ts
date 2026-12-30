// A rigged GLB made for the tests: a whole outfit for a man and one for a woman, in the T-pose, in centimetres and
// with Z up under an armature that turns and scales it, as Blender and Mixamo export it.

type V = [number, number, number]
type Weight = [string, number]
type Sizes = { hip: number; shoulder: number; waist: number; bust: number; pelvis: number; limb: number }
type Options = { sexes?: string[]; fine?: boolean; prefix?: string; fingers?: number; drop?: string[]; headless?: boolean; rename?: (bone: string) => string }

const BODY: Record<string, Sizes> = {
  Man: { hip: 9.5, shoulder: 19, waist: 13.5, bust: 17, pelvis: 15, limb: 1 },
  Woman: { hip: 9.5, shoulder: 16, waist: 10.5, bust: 14, pelvis: 16.5, limb: 0.84 },
}
const INK: Record<string, Record<string, V>> = {
  Man: { suit: [0.03, 0.09, 0.3], trim: [0.85, 0.42, 0.03], visor: [0.02, 0.35, 0.5], shell: [0.6, 0.62, 0.65], dark: [0.02, 0.02, 0.03] },
  Woman: { suit: [0.38, 0.02, 0.09], trim: [0.8, 0.75, 0.7], visor: [0.6, 0.3, 0.02], shell: [0.72, 0.7, 0.72], dark: [0.02, 0.02, 0.03] },
}

function bones(s: Sizes, fingers: number) {
  const list: [string, string | undefined, V][] = [
    ['Hips', undefined, [0, 0, 97]],
    ['Spine', 'Hips', [0, 0, 110]],
    ['Spine1', 'Spine', [0, 0, 124]],
    ['Neck', 'Spine1', [0, 0, 150]],
    ['Head', 'Neck', [0, -1, 157]],
  ]
  for (const [side, x] of [['Left', 1], ['Right', -1]] as const) {
    list.push(
      [side + 'Shoulder', 'Spine1', [x * 5, 0, 146]],
      [side + 'Arm', side + 'Shoulder', [x * s.shoulder, 0, 145]],
      [side + 'ForeArm', side + 'Arm', [x * (s.shoulder + 28), 0, 145]],
      [side + 'Hand', side + 'ForeArm', [x * (s.shoulder + 54), 0, 145]],
      [side + 'UpLeg', 'Hips', [x * s.hip, 0, 93]],
      [side + 'Leg', side + 'UpLeg', [x * s.hip, -1, 50]],
      [side + 'Foot', side + 'Leg', [x * s.hip, 1, 9]],
      [side + 'ToeBase', side + 'Foot', [x * s.hip, -13, 3]],
    )
    for (let f = 0; f < fingers; f++) {
      const finger = side + 'Hand' + ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky'][f % 5]
      for (let k = 1; k <= 4; k++)
        list.push([finger + k, k === 1 ? side + 'Hand' : finger + (k - 1), [x * (s.shoulder + 60 + 3 * k), f * 2 - 4, 145]])
    }
  }
  return list
}

export function riggedOutfit(options: Options = {}) {
  const { sexes = ['Man', 'Woman'], fine = false, prefix = 'mixamorig:', fingers = 0, drop = [], headless = false, rename = (bone) => prefix + bone } = options
  const parts: Uint8Array[] = []
  const views: object[] = []
  const accessors: object[] = []
  let off = 0
  const push = (a: Float32Array | Uint8Array | Uint16Array, componentType: number, count: number, type: string) => {
    const u8 = new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
    views.push({ buffer: 0, byteOffset: off, byteLength: u8.length })
    accessors.push({ bufferView: views.length - 1, componentType, count, type })
    const pad = (4 - (u8.length % 4)) % 4
    parts.push(u8, new Uint8Array(pad))
    off += u8.length + pad
    return accessors.length - 1
  }
  const nodes: Record<string, unknown>[] = []
  const meshes: object[] = []
  const skins: object[] = []
  const roots: number[] = []
  for (const sex of sexes) {
    const s = BODY[sex]!
    const ink = INK[sex]!
    const skeleton = bones(s, fingers).filter(([name]) => !drop.includes(name))
    const joint = (name: string) => {
      const i = skeleton.findIndex(([n]) => n === name)
      return i < 0 ? 0 : i
    }
    const where = (name: string) => bones(s, fingers).find(([n]) => n === name)![2]
    const at: number[] = [],
      color: number[] = [],
      js: number[] = [],
      ws: number[] = [],
      tris: number[] = []
    // A tube of rings: middle, half width and depth, color, and the bones that carry it.
    const tube = (rings: { at: V; w: number; d: number; ink: V; by: Weight[] }[], across: V, deep: V, sides = 14) => {
      const round = fine ? sides : 8
      const base = at.length / 3
      for (const r of rings)
        for (let k = 0; k < round; k++) {
          const a = (2 * Math.PI * k) / round
          for (let c = 0; c < 3; c++) at.push(r.at[c]! + across[c]! * r.w * Math.cos(a) + deep[c]! * r.d * Math.sin(a))
          color.push(...r.ink, 1)
          for (let i = 0; i < 4; i++) {
            js.push(r.by[i] ? joint(r.by[i]![0]) : 0)
            ws.push(r.by[i]?.[1] ?? 0)
          }
        }
      for (let i = 0; i + 1 < rings.length; i++)
        for (let k = 0; k < round; k++) {
          const [a, b] = [base + i * round + k, base + i * round + ((k + 1) % round)]
          tris.push(a, b, a + round, b, b + round, a + round)
        }
    }
    const lerp = (a: V, b: V, t: number): V => [0, 1, 2].map((k) => a[k]! + (b[k]! - a[k]!) * t) as V
    const limb = (names: [string, string, string], radii: V, inks: V[], across: V, deep: V, first: string) => {
      const [a, b, c] = names.map(where) as [V, V, V]
      const rings = []
      const steps = fine ? 24 : 14
      for (let i = 0; i <= steps; i++) {
        const t = (2 * i) / steps
        const p = t < 1 ? lerp(a, b, t) : lerp(b, c, t - 1)
        const r = t < 1 ? radii[0] + (radii[1] - radii[0]) * t : radii[1] + (radii[2] - radii[1]) * (t - 1)
        const bend = Math.min(1, Math.max(0, (t - 0.8) / 0.4))
        const root = Math.max(0, 0.5 - t * 2.5)
        const by: Weight[] = root > 0 ? [[names[0], 1 - root], [first, root]] : [[names[0], 1 - bend], [names[1], bend]]
        // A bright band round the knee and the elbow tells how they bend.
        const band = Math.abs(t - 1) < 0.13 ? 1 : 0
        rings.push({ at: p, w: r * s.limb, d: r * s.limb, ink: inks[band]!, by: by.filter(([, w]) => w > 0) })
      }
      tube(rings, across, deep)
    }
    const torso: [number, number, number, V, Weight[]][] = [
      [84, 3, 3, ink.suit!, [['Hips', 1]]],
      [88, s.pelvis * 0.8, 9, ink.suit!, [['Hips', 1]]],
      [95, s.pelvis, 11, ink.suit!, [['Hips', 1]]],
      [102, (s.pelvis + s.waist) / 2, 10, ink.trim!, [['Hips', 0.7], ['Spine', 0.3]]],
      [106, s.waist, 9.5, ink.trim!, [['Hips', 0.4], ['Spine', 0.6]]],
      [112, s.waist, 9, ink.suit!, [['Spine', 1]]],
      [122, (s.waist + s.bust) / 2, 10.5, ink.suit!, [['Spine', 0.5], ['Spine1', 0.5]]],
      [132, s.bust, sex === 'Woman' ? 13 : 12, ink.suit!, [['Spine1', 1]]],
      [140, s.bust, 11, ink.trim!, [['Spine1', 1]]],
      [147, s.shoulder * 0.86, 8, ink.trim!, [['Spine1', 1]]],
      [150, 7, 6.5, ink.dark!, [['Spine1', 0.5], ['Neck', 0.5]]],
      [156, 5.6 * s.limb, 6, ink.dark!, [['Neck', 1]]],
      [160, 5.6 * s.limb, 6, ink.dark!, [['Neck', 0.3], ['Head', 0.7]]],
    ]
    tube(torso.map(([z, w, d, c, by]) => ({ at: [0, 0, z], w, d, ink: c, by })), [1, 0, 0], [0, 1, 0], 20)
    if (!headless) {
      const rings = []
      for (let i = 0; i <= 12; i++) {
        const a = (Math.PI * i) / 12
        rings.push({ at: [0, -1.5, 168 - 13 * Math.cos(a)] as V, w: 0.4 + 10 * Math.sin(a), d: 0.4 + 12 * Math.sin(a), ink: ink.shell!, by: [['Head', 1]] as Weight[] })
      }
      tube(rings, [1, 0, 0], [0, 1, 0], 20)
      // The visor is in front, which is −Y here.
      const visor = []
      for (let i = 0; i <= 6; i++) {
        const a = (Math.PI * i) / 6
        visor.push({ at: [0, -7.6, 169 - 5.5 * Math.cos(a)] as V, w: 0.3 + 7.4 * Math.sin(a), d: 0.2 + 7 * Math.sin(a), ink: ink.visor!, by: [['Head', 1]] as Weight[] })
      }
      tube(visor, [1, 0, 0], [0, 1, 0])
      if (sex === 'Woman')
        tube([0, 1, 2, 3, 4].map((i) => ({ at: [0, 9 + 2.4 * i, 176 - 7 * i] as V, w: [0.4, 3, 3.6, 2.6, 0.3][i]!, d: [0.4, 2.4, 2.6, 2, 0.3][i]!, ink: ink.trim!, by: [['Head', 1]] as Weight[] })), [1, 0, 0], [0, 1, 0], 10)
    }
    for (const [side, x] of [['Left', 1], ['Right', -1]] as const) {
      limb([side + 'Arm', side + 'ForeArm', side + 'Hand'], [6.4, 4.9, 3.9], [ink.suit!, ink.trim!], [0, x, 0], [0, 0, 1], side + 'Shoulder')
      limb([side + 'UpLeg', side + 'Leg', side + 'Foot'], [9.2, 6.4, 4.8], [ink.suit!, ink.trim!], [-x, 0, 0], [0, 1, 0], 'Hips')
      const hand = where(side + 'Hand')
      tube([0, 1, 2, 3, 4, 5].map((i) => ({ at: [hand[0] + x * (3.4 * i - 1), 0, 145] as V, w: [4.6, 5, 5, 4.6, 3.6, 0.4][i]!, d: [4.6, 3.4, 2.8, 2.4, 1.8, 0.3][i]!, ink: ink.shell!, by: [[side + 'Hand', 1]] as Weight[] })), [0, x, 0], [0, 0, 1], 12)
      const foot = where(side + 'Foot')
      tube([0, 1, 2, 3, 4, 5, 6].map((i) => ({ at: [foot[0], 8 - 5 * i, [6, 7, 7, 5.6, 4.6, 4, 3.4][i]!] as V, w: [0.6, 5, 5.2, 5.2, 5.4, 4.8, 0.6][i]!, d: [0.6, 7, 7, 5.6, 4.6, 4, 0.6][i]!, ink: ink.shell!, by: [[i > 4 ? side + 'ToeBase' : side + 'Foot', 1]] as Weight[] })), [x, 0, 0], [0, 0, 1], 12)
    }
    const n = at.length / 3
    const first = nodes.length
    // Each bone is told from the one that it hangs on.
    for (const [name, parent, p] of skeleton) {
      const up = parent === undefined ? [0, 0, 0] : bones(s, fingers).find(([b]) => b === parent)![2]
      nodes.push({ name: rename(name), translation: p.map((c, k) => c - up[k]!), children: [] })
    }
    skeleton.forEach(([, parent], i) => {
      if (parent !== undefined) (nodes[first + joint(parent)]!.children as number[]).push(first + i)
    })
    const binds = skeleton.flatMap(([, , p]) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -p[0], -p[1], -p[2], 1])
    skins.push({ joints: skeleton.map((_, i) => first + i), inverseBindMatrices: push(new Float32Array(binds), 5126, skeleton.length, 'MAT4') })
    meshes.push({
      name: sex + ' outfit',
      primitives: [{
        attributes: {
          POSITION: push(new Float32Array(at), 5126, n, 'VEC3'),
          COLOR_0: push(new Float32Array(color), 5126, n, 'VEC4'),
          JOINTS_0: push(new Uint8Array(js), 5121, n, 'VEC4'),
          WEIGHTS_0: push(new Float32Array(ws), 5126, n, 'VEC4'),
        },
        indices: push(new Uint16Array(tris), 5123, tris.length, 'SCALAR'),
      }],
    })
    nodes.push({ name: 'Outfit_' + sex, mesh: meshes.length - 1, skin: skins.length - 1 })
    // Z up and centimetres, turned and scaled where the armature is.
    nodes.push({ name: 'Armature', rotation: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2], scale: [0.01, 0.01, 0.01], children: [first, nodes.length - 1] })
    roots.push(nodes.length - 1)
  }
  for (const node of nodes) if (Array.isArray(node.children) && !node.children.length) delete node.children
  const doc = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: roots }], nodes, meshes, skins,
    buffers: [{ byteLength: off }], bufferViews: views, accessors,
  }
  const json = new TextEncoder().encode(JSON.stringify(doc))
  const length = (json.length + 3) & ~3
  const out = new Uint8Array(28 + length + off).fill(32, 20, 20 + length)
  const view = new DataView(out.buffer)
  for (const [i, v] of [[0, 0x46546c67], [4, 2], [8, out.length], [12, length], [16, 0x4e4f534a], [20 + length, off], [24 + length, 0x004e4942]])
    view.setUint32(i!, v!, true)
  out.set(json, 20)
  let p = 28 + length
  for (const part of parts) {
    out.set(part, p)
    p += part.length
  }
  return out
}
