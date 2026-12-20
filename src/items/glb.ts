// Static, embedded glTF 2.0 subset. Never resolve a URI or instantiate a scene
// loader. Limit work after instancing as well as limiting the input file.
import { sha256 } from '@noble/hashes/sha2.js'

export const GLB_LIMIT = 8 * 1024 * 1024
export const MODEL_LIMIT = 240 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true })

type Node = {
  matrix?: number[]
  translation?: number[]
  rotation?: number[]
  scale?: number[]
  mesh?: number
  children?: number[]
  name?: string
  skin?: number
  extensions?: unknown
}
type Primitive = {
  attributes: { POSITION: number; NORMAL?: number; COLOR_0?: number }
  mode?: number
  indices?: number
  material?: number
  targets?: unknown
}
type Scene = {
  asset: { version: string }
  extensionsRequired?: string[]
  animations?: unknown[]
  scene?: number
  scenes: { nodes: number[] }[]
  nodes: Node[]
  buffers: { byteLength: number; uri?: string }[]
  images?: { uri?: string }[]
  meshes: { primitives: Primitive[] }[]
  accessors: {
    componentType: number
    type: string
    count: number
    normalized?: boolean
    byteOffset?: number
    bufferView: number
    sparse?: unknown
  }[]
  bufferViews: { buffer: number; byteLength: number; byteOffset?: number; byteStride?: number }[]
  materials?: { pbrMetallicRoughness?: { baseColorFactor?: number[] } }[]
}

function check(ok: unknown, message = 'Invalid GLB data.'): asserts ok {
  if (!ok) throw Error(message)
}
function index(i: number) {
  check(Number.isSafeInteger(i) && i >= 0)
  return i
}
function at<T>(a: T[] | undefined, i: number): T {
  check(Array.isArray(a) && index(i) < a.length)
  return a[i]
}
function vec(v: number[], n: number) {
  check(Array.isArray(v) && v.length === n && v.every(Number.isFinite))
  return v
}
function transform(node: Node) {
  if (node.matrix !== undefined) {
    const m = vec(node.matrix, 16)
    check(!node.rotation && !node.scale && !node.translation && !m[3] && !m[7] && !m[11] && m[15] === 1)
    return m
  }
  const [x, y, z, w] = vec(node.rotation ?? [0, 0, 0, 1], 4)
  const [a, b, c] = vec(node.scale ?? [1, 1, 1], 3)
  check(Math.abs(Math.hypot(x, y, z, w) - 1) < 0.001)
  return [
    (1 - 2 * (y * y + z * z)) * a,
    2 * (x * y + z * w) * a,
    2 * (x * z - y * w) * a,
    0,
    2 * (x * y - z * w) * b,
    (1 - 2 * (x * x + z * z)) * b,
    2 * (y * z + x * w) * b,
    0,
    2 * (x * z + y * w) * c,
    2 * (y * z - x * w) * c,
    (1 - 2 * (x * x + y * y)) * c,
    0,
    ...vec(node.translation ?? [0, 0, 0], 3),
    1,
  ]
}
function product(a: number[], b: number[]) {
  return vec(
    b.map((_, i) => {
      const r = i % 4,
        c = i - r
      return a[r] * b[c] + a[r + 4] * b[c + 1] + a[r + 8] * b[c + 2] + a[r + 12] * b[c + 3]
    }),
    16,
  )
}
function cross(a: number[], b: number[]) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

function parse(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  const u32 = (i: number) => view.getUint32(i, true)
  check(
    bytes.length >= 32 &&
      bytes.length <= GLB_LIMIT &&
      u32(0) === 0x46546c67 &&
      u32(4) === 2 &&
      u32(8) === bytes.length &&
      u32(16) === 0x4e4f534a,
    'Choose a GLB 2.0 file up to 8 MiB.',
  )
  const end = 20 + u32(12)
  check(
    end % 4 === 0 &&
      end <= 1024 * 1024 &&
      end + 8 < bytes.length &&
      u32(end + 4) === 0x004e4942 &&
      u32(end) === bytes.length - end - 8,
    'Export a single embedded GLB.',
  )
  const doc: Scene = JSON.parse(decoder.decode(bytes.subarray(20, end)))
  const buffer = at(doc.buffers, 0)
  check(
    doc.asset.version === '2.0' &&
      doc.buffers.length === 1 &&
      buffer.uri === undefined &&
      (!doc.images || (Array.isArray(doc.images) && doc.images.every((i) => i.uri === undefined))) &&
      !doc.extensionsRequired?.length &&
      !doc.animations?.length,
    'Export static meshes with embedded resources and no required extensions.',
  )
  const size = index(buffer.byteLength)
  check(size <= u32(end) && u32(end) - size < 4)
  const bin = new DataView(bytes.buffer, bytes.byteOffset + end + 8, size)
  function accessor(id: number, role: 'vertex' | 'color' | 'index') {
    const a = at(doc.accessors, id)
    const b = at(doc.bufferViews, a.bufferView)
    const t = a.componentType
    const width = t === 5121 ? 1 : t === 5123 ? 2 : 4
    const count = index(a.count)
    const n = role === 'index' ? 1 : role === 'color' && a.type === 'VEC4' ? 4 : 3
    check(a.type === (n === 1 ? 'SCALAR' : 'VEC' + n) && !a.sparse && count > 0 && b.buffer === 0)
    check(
      role === 'index'
        ? !a.normalized && (width < 4 || t === 5125)
        : (t === 5126 && !a.normalized) || (role === 'color' && width < 4 && a.normalized),
    )
    const offset = index(a.byteOffset ?? 0),
      base = index(b.byteOffset ?? 0)
    const stride = index(b.byteStride ?? n * width)
    check(
      stride >= n * width &&
        stride <= 252 &&
        stride % width === 0 &&
        (base + offset) % width === 0 &&
        base + index(b.byteLength) <= size &&
        offset + (count - 1) * stride + n * width <= b.byteLength,
    )
    function read(i: number, k = 0) {
      const p = base + offset + i * stride + k * width
      if (width === 1) return bin.getUint8(p) / (a.normalized ? 255 : 1)
      if (width === 2) return bin.getUint16(p, true) / (a.normalized ? 65535 : 1)
      return t === 5125 ? bin.getUint32(p, true) : bin.getFloat32(p, true)
    }
    return { count, read }
  }
  return { doc, accessor }
}

function srgb(c: number) {
  check(c >= 0 && c <= 1)
  return Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055))
}

// IMDL/IMD2 is the existing self-contained Iris Worlds record, including snap points.
export function convertGlb(bytes: Uint8Array, name: string, metres?: number) {
  return prepareGlb(bytes, name).encode(metres)
}

// Keep the source dimensions independent of the import size. The preview
// always frames the whole model. Only bake a new mesh on import or export.
export function prepareGlb(bytes: Uint8Array, name: string) {
  const { doc, accessor } = parse(bytes)
  const points: number[][] = [],
    normals: number[][] = [],
    colors: number[][] = [],
    indices: number[] = []
  const sockets: number[][] = []
  const seen = new Set<number>()
  let primitives = 0
  function visit(id: number, parent: number[], depth: number) {
    check(!seen.has(id) && seen.size < 1024 && depth < 64, 'Invalid or overly complex scene graph.')
    seen.add(id)
    const node = at(doc.nodes, id)
    check(node.skin === undefined && !node.extensions, 'Apply rigging and instances before export.')
    const m = product(parent, transform(node))
    if (typeof node.name === 'string' && node.name.startsWith('Snap_')) {
      check(sockets.length < 32)
      sockets.push(m.slice(12, 15))
    }
    if (node.mesh !== undefined) {
      const { primitives: parts } = at(doc.meshes, node.mesh)
      check(Array.isArray(parts))
      const [x, y, z] = [0, 4, 8].map((i) => m.slice(i, i + 3))
      const normalMatrix = [cross(y, z), cross(z, x), cross(x, y)]
      const det = normalMatrix[0].reduce((d, v, k) => d + v * x[k], 0)
      check(Number.isFinite(det) && det !== 0)
      for (const part of parts) {
        check(++primitives <= 1024 && (part.mode ?? 4) === 4 && !part.targets, 'Use static triangle meshes.')
        const { POSITION, NORMAL, COLOR_0 } = part.attributes
        const pos = accessor(POSITION, 'vertex')
        const norm = NORMAL === undefined ? undefined : accessor(NORMAL, 'vertex')
        const col = COLOR_0 === undefined ? undefined : accessor(COLOR_0, 'color')
        const idx = part.indices === undefined ? undefined : accessor(part.indices, 'index')
        const base = points.length,
          count = idx?.count ?? pos.count
        check(count % 3 === 0 && (!norm || norm.count === pos.count) && (!col || col.count === pos.count))
        check(
          base + pos.count <= 65535 && indices.length + count <= 196608,
          'Simplify to 65,535 vertices and 65,536 triangles.',
        )
        const material = part.material === undefined ? undefined : at(doc.materials, part.material)
        const tint = vec(material?.pbrMetallicRoughness?.baseColorFactor ?? [1, 1, 1, 1], 4)
        for (let i = 0; i < pos.count; i++) {
          const xyz = [0, 1, 2].map(
            (k) => m[12 + k] + pos.read(i) * x[k] + pos.read(i, 1) * y[k] + pos.read(i, 2) * z[k],
          )
          points.push(vec(xyz, 3))
          normals.push(
            norm
              ? [0, 1, 2].map(
                  (k) =>
                    normalMatrix.reduce((v, axis, j) => v + axis[k] * norm.read(i, j), 0) * Math.sign(det),
                )
              : [0, 0, 0],
          )
          colors.push([0, 1, 2].map((k) => srgb(tint[k] * (col?.read(i, k) ?? 1))))
        }
        for (let i = 0; i < count; i += 3) {
          const tri = (det < 0 ? [0, 2, 1] : [0, 1, 2]).map((k) => base + (idx?.read(i + k) ?? i + k))
          check(tri.every((j) => j < points.length))
          indices.push(...tri)
          if (!norm) {
            const [a, b, c] = tri.map((j) => points[j])
            const face = cross(
              b.map((v, k) => v - a[k]),
              c.map((v, k) => v - a[k]),
            )
            for (const j of tri) for (let k = 0; k < 3; k++) normals[j][k] += face[k]
          }
        }
      }
    }
    if (node.children !== undefined) {
      check(Array.isArray(node.children))
      for (const child of node.children) visit(child, m, depth + 1)
    }
  }
  const roots = at(doc.scenes, doc.scene ?? 0).nodes
  check(Array.isArray(roots))
  for (const root of roots) visit(root, transform({}), 0)
  check(indices.length && points.length >= 3, 'No mesh in the active scene.')
  const lo = [Infinity, Infinity, Infinity],
    hi = [-Infinity, -Infinity, -Infinity]
  for (const p of points)
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k], p[k])
      hi[k] = Math.max(hi[k], p[k])
    }
  const dimensions = hi.map((v, k) => v - lo[k])
  const size = Math.max(...dimensions)
  check(Number.isFinite(size) && size > 0, 'Model has no measurable size.')
  const origin = [(lo[0] + hi[0]) / 2, lo[1], (lo[2] + hi[2]) / 2]
  // A planar floor or rug can have zero height. Use its longest edge.
  const axis = dimensions[1] > 0 ? 1 : dimensions.indexOf(size)
  const source = dimensions[axis]
  const reach = Math.max(0, ...sockets.map((v) => Math.hypot(...v.map((a, k) => a - origin[k]))))
  const min = (source / size) * 0.1
  // Leave room for f32 rounding when scaling a distant snap point.
  const socketMax = reach ? (source / reach) * 64.99999 : Infinity
  const max = Math.min((source / size) * 64, socketMax)
  check(min > 0 && min <= max, 'Move snap points closer to the model.')
  // Preserve the original encoder's tolerance and IDs at the authored size.
  const sourceFits = size >= 0.09999999 && size <= 64.000001 && reach <= 65
  const initial = sourceFits ? source : Math.min(max, Math.max(min, source))
  function accepts(metres: number) {
    if (metres === source && sourceFits) return true
    return Number.isFinite(metres) && metres >= min && metres <= max
  }
  let label = ''
  const encoder = new TextEncoder()
  for (const c of name.trim().replace(/[\p{Cc}\p{Cf}]/gu, '')) {
    if (encoder.encode(label + c).length > 16) break
    label += c
  }
  const title = encoder.encode(label || 'Model')
  function encode(metres = source) {
    check(accepts(metres), 'Set the longest side to 0.1–64 metres and keep snap points within 65 m.')
    const scale = metres / source
    check(Number.isFinite(scale) && scale > 0)
    const out = new Uint8Array(
      15 +
        title.length +
        points.length * 18 +
        indices.length * 2 +
        (sockets.length ? 1 + sockets.length * 12 : 0),
    )
    const view = new DataView(out.buffer)
    out.set(encoder.encode(sockets.length ? 'IMD2' : 'IMDL'))
    view.setUint16(8, points.length, true)
    view.setUint32(10, indices.length, true)
    out[14] = title.length
    out.set(title, 15)
    let p = 15 + title.length
    function position(v: number[]) {
      v.forEach((value, k) => {
        view.setFloat32(p, (value - origin[k]) * scale, true)
        p += 4
      })
    }
    points.forEach((point, i) => {
      position(point)
      const n = normals[i],
        len = Math.hypot(...n)
      check(Number.isFinite(len) && len > 0, 'Remove unused vertices and degenerate normals.')
      for (const c of n) out[p++] = Math.round((127 * c) / len)
      out.set(colors[i], p)
      p += 3
    })
    for (const i of indices) {
      view.setUint16(p, i, true)
      p += 2
    }
    if (sockets.length) out[p++] = sockets.length
    for (const v of sockets) position(v)
    // The world uses a compact local ID and checks full bytes on collisions.
    out.set(sha256(out).subarray(0, 4), 4)
    if (view.getUint32(4, true) < 256) out[5] = 1
    return out
  }
  return { dimensions, axis, source, initial, min, max, accepts, encode }
}
