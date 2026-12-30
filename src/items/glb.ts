// Static, embedded glTF 2.0 subset. Never resolve a URI or instantiate a scene
// loader. Limit work after instancing as well as limiting the input file.
import { sha256 } from '@noble/hashes/sha2.js'

export const GLB_LIMIT = 8 * 1024 * 1024
export const MODEL_LIMIT = 240 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true })
const encoder = new TextEncoder()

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

export function check(ok: unknown, message = 'Invalid GLB data.'): asserts ok {
  if (!ok) throw Error(message)
}
function index(i: number) {
  check(Number.isSafeInteger(i) && i >= 0)
  return i
}
export function at<T>(a: T[] | undefined, i: number): T {
  check(Array.isArray(a) && index(i) < a.length)
  return a[i]
}
function vec(v: number[], n: number) {
  check(Array.isArray(v) && v.length === n && v.every(Number.isFinite))
  return v
}
export function transform(node: Node) {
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
export function product(a: number[], b: number[]) {
  return vec(
    b.map((_, i) => {
      const r = i % 4,
        c = i - r
      return a[r] * b[c] + a[r + 4] * b[c + 1] + a[r + 8] * b[c + 2] + a[r + 12] * b[c + 3]
    }),
    16,
  )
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
    const baseOff = base + offset
    const scale = a.normalized ? (width === 1 ? 1 / 255 : width === 2 ? 1 / 65535 : 1) : 1
    function read(i: number, k = 0) {
      const p = baseOff + i * stride + k * width
      if (width === 1) return bin.getUint8(p) * scale
      if (width === 2) return bin.getUint16(p, true) * scale
      return t === 5125 ? bin.getUint32(p, true) : bin.getFloat32(p, true)
    }
    return { count, read, baseOff, stride, width, componentType: t, scale, bin }
  }
  return { doc, accessor }
}

export function srgb(c: number) {
  check(c >= 0 && c <= 1)
  return Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055))
}

// IMDL/IMD2 is the existing self-contained Iris Worlds record, including snap points.
export function convertGlb(bytes: Uint8Array, name: string, metres?: number) {
  return prepareGlb(bytes, name).encode(metres)
}

function growF64(buf: Float64Array<ArrayBuffer>, need: number): Float64Array<ArrayBuffer> {
  if (need <= buf.length) return buf
  let cap = buf.length || 192
  while (cap < need) cap *= 2
  const next = new Float64Array(cap)
  next.set(buf)
  return next
}

function growU8(buf: Uint8Array<ArrayBuffer>, need: number): Uint8Array<ArrayBuffer> {
  if (need <= buf.length) return buf
  let cap = buf.length || 192
  while (cap < need) cap *= 2
  const next = new Uint8Array(cap)
  next.set(buf)
  return next
}

function growU16(buf: Uint16Array<ArrayBuffer>, need: number): Uint16Array<ArrayBuffer> {
  if (need <= buf.length) return buf
  let cap = buf.length || 256
  while (cap < need) cap *= 2
  const next = new Uint16Array(cap)
  next.set(buf)
  return next
}

// Keep the source dimensions independent of the import size. The preview
// always frames the whole model. Only bake a new mesh on import or export.
export function prepareGlb(bytes: Uint8Array, name: string) {
  const { doc, accessor } = parse(bytes)
  let points = new Float64Array(0)
  let normals = new Float64Array(0)
  let colors = new Uint8Array(0)
  let indices = new Uint16Array(0)
  let vertCount = 0
  let idxCount = 0
  const sockets: number[][] = []
  const seen = new Set<number>()
  let primitives = 0
  let lo0 = Infinity,
    lo1 = Infinity,
    lo2 = Infinity
  let hi0 = -Infinity,
    hi1 = -Infinity,
    hi2 = -Infinity
  function visit(id: number, parent: number[], depth: number) {
    check(!seen.has(id) && seen.size < 1024 && depth < 64, 'Invalid or overly complex scene graph.')
    seen.add(id)
    const node = at(doc.nodes, id)
    check(node.skin === undefined && !node.extensions, 'Apply rigging and instances before export.')
    const m = product(parent, transform(node))
    if (typeof node.name === 'string' && node.name.startsWith('Snap_')) {
      check(sockets.length < 32)
      sockets.push([m[12]!, m[13]!, m[14]!])
    }
    if (node.mesh !== undefined) {
      const { primitives: parts } = at(doc.meshes, node.mesh)
      check(Array.isArray(parts))
      const x0 = m[0]!,
        x1 = m[1]!,
        x2 = m[2]!
      const y0 = m[4]!,
        y1 = m[5]!,
        y2 = m[6]!
      const z0 = m[8]!,
        z1 = m[9]!,
        z2 = m[10]!
      const tx = m[12]!,
        ty = m[13]!,
        tz = m[14]!
      const nm00 = y1 * z2 - y2 * z1,
        nm01 = y2 * z0 - y0 * z2,
        nm02 = y0 * z1 - y1 * z0
      const nm10 = z1 * x2 - z2 * x1,
        nm11 = z2 * x0 - z0 * x2,
        nm12 = z0 * x1 - z1 * x0
      const nm20 = x1 * y2 - x2 * y1,
        nm21 = x2 * y0 - x0 * y2,
        nm22 = x0 * y1 - x1 * y0
      const det = nm00 * x0 + nm01 * x1 + nm02 * x2
      check(Number.isFinite(det) && det !== 0)
      const detSign = Math.sign(det)
      const flip = det < 0
      for (const part of parts) {
        check(++primitives <= 1024 && (part.mode ?? 4) === 4 && !part.targets, 'Use static triangle meshes.')
        const { POSITION, NORMAL, COLOR_0 } = part.attributes
        const pos = accessor(POSITION, 'vertex')
        const norm = NORMAL === undefined ? undefined : accessor(NORMAL, 'vertex')
        const col = COLOR_0 === undefined ? undefined : accessor(COLOR_0, 'color')
        const idx = part.indices === undefined ? undefined : accessor(part.indices, 'index')
        const base = vertCount
        const count = idx?.count ?? pos.count
        check(count % 3 === 0 && (!norm || norm.count === pos.count) && (!col || col.count === pos.count))
        check(
          base + pos.count <= 65535 && idxCount + count <= 196608,
          'Simplify to 65,535 vertices and 65,536 triangles.',
        )
        const nextVerts = base + pos.count
        points = growF64(points, nextVerts * 3)
        normals = growF64(normals, nextVerts * 3)
        colors = growU8(colors, nextVerts * 3)
        indices = growU16(indices, idxCount + count)
        const material = part.material === undefined ? undefined : at(doc.materials, part.material)
        const tint = vec(material?.pbrMetallicRoughness?.baseColorFactor ?? [1, 1, 1, 1], 4)
        const t0 = tint[0]!,
          t1 = tint[1]!,
          t2 = tint[2]!
        const defC0 = col ? 0 : srgb(t0)
        const defC1 = col ? 0 : srgb(t1)
        const defC2 = col ? 0 : srgb(t2)
        const posBin = pos.bin,
          posOff = pos.baseOff,
          posStride = pos.stride
        const normBin = norm?.bin,
          normOff = norm?.baseOff ?? 0,
          normStride = norm?.stride ?? 0
        for (let i = 0; i < pos.count; i++) {
          const pp = posOff + i * posStride
          const px = posBin.getFloat32(pp, true)
          const py = posBin.getFloat32(pp + 4, true)
          const pz = posBin.getFloat32(pp + 8, true)
          const vx = tx + px * x0 + py * y0 + pz * z0
          const vy = ty + px * x1 + py * y1 + pz * z1
          const vz = tz + px * x2 + py * y2 + pz * z2
          check(Number.isFinite(vx) && Number.isFinite(vy) && Number.isFinite(vz))
          const o = (base + i) * 3
          points[o] = vx
          points[o + 1] = vy
          points[o + 2] = vz
          if (vx < lo0) lo0 = vx
          if (vy < lo1) lo1 = vy
          if (vz < lo2) lo2 = vz
          if (vx > hi0) hi0 = vx
          if (vy > hi1) hi1 = vy
          if (vz > hi2) hi2 = vz
          if (normBin) {
            const np = normOff + i * normStride
            const nx = normBin.getFloat32(np, true)
            const ny = normBin.getFloat32(np + 4, true)
            const nz = normBin.getFloat32(np + 8, true)
            normals[o] = (nm00 * nx + nm10 * ny + nm20 * nz) * detSign
            normals[o + 1] = (nm01 * nx + nm11 * ny + nm21 * nz) * detSign
            normals[o + 2] = (nm02 * nx + nm12 * ny + nm22 * nz) * detSign
          } else {
            normals[o] = 0
            normals[o + 1] = 0
            normals[o + 2] = 0
          }
          if (col) {
            colors[o] = srgb(t0 * col.read(i, 0))
            colors[o + 1] = srgb(t1 * col.read(i, 1))
            colors[o + 2] = srgb(t2 * col.read(i, 2))
          } else {
            colors[o] = defC0
            colors[o + 1] = defC1
            colors[o + 2] = defC2
          }
        }
        vertCount = nextVerts
        const idxBin = idx?.bin,
          idxOff = idx?.baseOff ?? 0,
          idxStride = idx?.stride ?? 0,
          idxW = idx?.width ?? 0
        for (let i = 0; i < count; i += 3) {
          let i0: number, i1: number, i2: number
          if (idxBin) {
            const p0 = idxOff + i * idxStride
            const p1 = p0 + idxStride
            const p2 = p1 + idxStride
            if (idxW === 2) {
              i0 = base + idxBin.getUint16(p0, true)
              i1 = base + idxBin.getUint16(p1, true)
              i2 = base + idxBin.getUint16(p2, true)
            } else if (idxW === 1) {
              i0 = base + idxBin.getUint8(p0)
              i1 = base + idxBin.getUint8(p1)
              i2 = base + idxBin.getUint8(p2)
            } else {
              i0 = base + idxBin.getUint32(p0, true)
              i1 = base + idxBin.getUint32(p1, true)
              i2 = base + idxBin.getUint32(p2, true)
            }
          } else {
            i0 = base + i
            i1 = i0 + 1
            i2 = i0 + 2
          }
          if (flip) {
            const tmp = i1
            i1 = i2
            i2 = tmp
          }
          check(i0 < vertCount && i1 < vertCount && i2 < vertCount)
          indices[idxCount++] = i0
          indices[idxCount++] = i1
          indices[idxCount++] = i2
          if (!norm) {
            const a0 = i0 * 3,
              b0 = i1 * 3,
              c0 = i2 * 3
            const ax = points[a0]!,
              ay = points[a0 + 1]!,
              az = points[a0 + 2]!
            const e1x = points[b0]! - ax,
              e1y = points[b0 + 1]! - ay,
              e1z = points[b0 + 2]! - az
            const e2x = points[c0]! - ax,
              e2y = points[c0 + 1]! - ay,
              e2z = points[c0 + 2]! - az
            const fx = e1y * e2z - e1z * e2y
            const fy = e1z * e2x - e1x * e2z
            const fz = e1x * e2y - e1y * e2x
            normals[a0]! += fx
            normals[a0 + 1]! += fy
            normals[a0 + 2]! += fz
            normals[b0]! += fx
            normals[b0 + 1]! += fy
            normals[b0 + 2]! += fz
            normals[c0]! += fx
            normals[c0 + 1]! += fy
            normals[c0 + 2]! += fz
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
  check(idxCount && vertCount >= 3, 'No mesh in the active scene.')
  const dimensions = [hi0 - lo0, hi1 - lo1, hi2 - lo2]
  const size = Math.max(dimensions[0]!, dimensions[1]!, dimensions[2]!)
  check(Number.isFinite(size) && size > 0, 'Model has no measurable size.')
  const ox = (lo0 + hi0) / 2,
    oy = lo1,
    oz = (lo2 + hi2) / 2
  // A planar floor or rug can have zero height. Use its longest edge.
  const axis = dimensions[1]! > 0 ? 1 : dimensions.indexOf(size)
  const source = dimensions[axis]!
  let reach = 0
  for (let i = 0; i < sockets.length; i++) {
    const s = sockets[i]!
    const d = Math.hypot(s[0]! - ox, s[1]! - oy, s[2]! - oz)
    if (d > reach) reach = d
  }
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
        vertCount * 18 +
        idxCount * 2 +
        (sockets.length ? 1 + sockets.length * 12 : 0),
    )
    const view = new DataView(out.buffer)
    out.set(encoder.encode(sockets.length ? 'IMD2' : 'IMDL'))
    view.setUint16(8, vertCount, true)
    view.setUint32(10, idxCount, true)
    out[14] = title.length
    out.set(title, 15)
    let p = 15 + title.length
    for (let i = 0; i < vertCount; i++) {
      const o = i * 3
      view.setFloat32(p, (points[o]! - ox) * scale, true)
      view.setFloat32(p + 4, (points[o + 1]! - oy) * scale, true)
      view.setFloat32(p + 8, (points[o + 2]! - oz) * scale, true)
      const nx = normals[o]!,
        ny = normals[o + 1]!,
        nz = normals[o + 2]!
      const len = Math.hypot(nx, ny, nz)
      check(Number.isFinite(len) && len > 0, 'Remove unused vertices and degenerate normals.')
      out[p + 12] = Math.round((127 * nx) / len)
      out[p + 13] = Math.round((127 * ny) / len)
      out[p + 14] = Math.round((127 * nz) / len)
      out[p + 15] = colors[o]!
      out[p + 16] = colors[o + 1]!
      out[p + 17] = colors[o + 2]!
      p += 18
    }
    for (let i = 0; i < idxCount; i++) {
      view.setUint16(p, indices[i]!, true)
      p += 2
    }
    if (sockets.length) out[p++] = sockets.length
    for (let i = 0; i < sockets.length; i++) {
      const v = sockets[i]!
      view.setFloat32(p, (v[0]! - ox) * scale, true)
      view.setFloat32(p + 4, (v[1]! - oy) * scale, true)
      view.setFloat32(p + 8, (v[2]! - oz) * scale, true)
      p += 12
    }
    // The world uses a compact local ID and checks full bytes on collisions.
    out.set(sha256(out).subarray(0, 4), 4)
    if (view.getUint32(4, true) < 256) out[5] = 1
    return out
  }
  return { dimensions, axis, source, initial, min, max, accepts, encode }
}

export const IMD3_FLAG_UV = 1 << 0
export const IMD3_FLAG_TANGENT = 1 << 1
export const IMD3_FLAG_SKIN = 1 << 2
export const IMD3_FLAG_MORPH = 1 << 3
export const IMD3_FLAG_ANIM = 1 << 4
export const IMD3_FLAG_SOCKETS = 1 << 5
export const IMD3_FLAG_NAMES = 1 << 6

export const MAX_RICH_JOINTS = 64
const MAX_RICH_MORPHS = 8
const MAX_RICH_CLIPS = 16

type RichPrimitive = {
  attributes: {
    POSITION: number
    NORMAL?: number
    TEXCOORD_0?: number
    TANGENT?: number
    COLOR_0?: number
    JOINTS_0?: number
    WEIGHTS_0?: number
  }
  mode?: number
  indices?: number
  material?: number
  targets?: Array<{ POSITION?: number; NORMAL?: number }>
}

type RichSkin = {
  joints: number[]
  inverseBindMatrices?: number
}

type RichAnimChannel = {
  sampler: number
  target: { node?: number; path: string }
}

type RichAnimSampler = {
  input: number
  output: number
  interpolation?: string
}

type RichAnimation = {
  name?: string
  channels: RichAnimChannel[]
  samplers: RichAnimSampler[]
}

type RichScene = {
  asset: { version: string }
  extensionsRequired?: string[]
  scene?: number
  scenes: { nodes: number[] }[]
  nodes: Node[]
  buffers: { byteLength: number; uri?: string }[]
  images?: { uri?: string }[]
  meshes: { name?: string; primitives: RichPrimitive[]; weights?: number[] }[]
  skins?: RichSkin[]
  animations?: RichAnimation[]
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
  materials?: {
    pbrMetallicRoughness?: {
      baseColorFactor?: number[]
      metallicFactor?: number
      roughnessFactor?: number
    }
  }[]
}

export function parseRich(bytes: Uint8Array) {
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
  const doc: RichScene = JSON.parse(decoder.decode(bytes.subarray(20, end)))
  const buffer = at(doc.buffers, 0)
  check(
    doc.asset.version === '2.0' &&
      doc.buffers.length === 1 &&
      buffer.uri === undefined &&
      (!doc.images || (Array.isArray(doc.images) && doc.images.every((i) => i.uri === undefined))) &&
      !doc.extensionsRequired?.length,
    'Export embedded glTF 2.0 meshes with no required extensions.',
  )
  const size = index(buffer.byteLength)
  check(size <= u32(end) && u32(end) - size < 4)
  const bin = new DataView(bytes.buffer, bytes.byteOffset + end + 8, size)
  const elemCount = (type: string): number => {
    if (type === 'SCALAR') return 1
    if (type === 'VEC2') return 2
    if (type === 'VEC3') return 3
    if (type === 'VEC4') return 4
    if (type === 'MAT4') return 16
    throw Error('Unsupported accessor type.')
  }
  function accessor(id: number, expectedType?: string) {
    const a = at(doc.accessors, id)
    const b = at(doc.bufferViews, a.bufferView)
    const t = a.componentType
    check(t === 5121 || t === 5123 || t === 5125 || t === 5126, 'Unsupported component type.')
    const width = t === 5121 ? 1 : t === 5123 ? 2 : 4
    const count = index(a.count)
    const n = elemCount(a.type)
    check((!expectedType || a.type === expectedType) && !a.sparse && count > 0 && b.buffer === 0)
    const offset = index(a.byteOffset ?? 0)
    const base = index(b.byteOffset ?? 0)
    const stride = index(b.byteStride ?? n * width)
    check(
      stride >= n * width &&
        stride <= 252 &&
        stride % width === 0 &&
        (base + offset) % width === 0 &&
        base + index(b.byteLength) <= size &&
        offset + (count - 1) * stride + n * width <= b.byteLength,
    )
    const baseOff = base + offset
    const scale = a.normalized ? (width === 1 ? 1 / 255 : width === 2 ? 1 / 65535 : 1) : 1
    function read(i: number, k = 0) {
      const p = baseOff + i * stride + k * width
      if (width === 1) return bin.getUint8(p) * scale
      if (width === 2) return bin.getUint16(p, true) * scale
      return t === 5125 ? bin.getUint32(p, true) : bin.getFloat32(p, true)
    }
    return { count, n, type: a.type, read }
  }
  return { doc, accessor }
}

/**
 * Rich glTF 2.0 converter (`IMD3`): supports UV0, tangents (authored or UV-derived),
 * PBR metallic/roughness scalars, skeletal skins (up to 64 joints), sparse quantized
 * morph targets (up to 8), keyframe animations (up to 16 clips), and `Snap_*` sockets.
 */
export function convertRichGlb(bytes: Uint8Array, name: string, metres?: number) {
  return prepareRichGlb(bytes, name).encode(metres)
}

export function prepareRichGlb(bytes: Uint8Array, name: string) {
  const { doc, accessor } = parseRich(bytes)
  const points: number[] = []
  const normals: number[] = []
  const colors: number[] = []
  const uvs: number[] = []
  const tangents: number[] = []
  const jointsAttr: number[] = []
  const weightsAttr: number[] = []
  const indices: number[] = []
  const sockets: number[][] = []
  const morphPos: number[][] = []
  const morphNorm: number[][] = []
  const morphNames: string[] = []
  let hasUv = false
  let hasTangentAttr = false
  let hasSkin = false
  let skinId: number | undefined
  let metallic = 0
  let roughness = 1
  let matSampled = false

  const parentOf = new Map<number, number>()
  for (let i = 0; i < doc.nodes.length; i++) {
    for (const c of doc.nodes[i]!.children ?? []) parentOf.set(c, i)
  }

  let vertCount = 0
  let lo0 = Infinity,
    lo1 = Infinity,
    lo2 = Infinity
  let hi0 = -Infinity,
    hi1 = -Infinity,
    hi2 = -Infinity
  const seen = new Set<number>()
  let primitives = 0

  function visit(id: number, parent: number[], depth: number) {
    check(!seen.has(id) && seen.size < 1024 && depth < 64, 'Invalid or overly complex scene graph.')
    seen.add(id)
    const node = at(doc.nodes, id)
    check(!node.extensions, 'Unsupported node extensions.')
    const m = product(parent, transform(node))
    if (typeof node.name === 'string' && node.name.startsWith('Snap_')) {
      check(sockets.length < 32)
      sockets.push([m[12]!, m[13]!, m[14]!])
    }
    if (node.mesh !== undefined) {
      if (node.skin !== undefined) {
        if (skinId === undefined) skinId = node.skin
        else check(skinId === node.skin, 'Use at most one skin per IMD3 model.')
      }
      const { primitives: parts } = at(doc.meshes, node.mesh)
      check(Array.isArray(parts))
      const x0 = m[0]!,
        x1 = m[1]!,
        x2 = m[2]!
      const y0 = m[4]!,
        y1 = m[5]!,
        y2 = m[6]!
      const z0 = m[8]!,
        z1 = m[9]!,
        z2 = m[10]!
      const tx = m[12]!,
        ty = m[13]!,
        tz = m[14]!
      const nm00 = y1 * z2 - y2 * z1,
        nm01 = y2 * z0 - y0 * z2,
        nm02 = y0 * z1 - y1 * z0
      const nm10 = z1 * x2 - z2 * x1,
        nm11 = z2 * x0 - z0 * x2,
        nm12 = z0 * x1 - z1 * x0
      const nm20 = x1 * y2 - x2 * y1,
        nm21 = x2 * y0 - x0 * y2,
        nm22 = x0 * y1 - x1 * y0
      const det = nm00 * x0 + nm01 * x1 + nm02 * x2
      check(Number.isFinite(det) && det !== 0)
      const detSign = Math.sign(det)
      const flip = det < 0
      for (const part of parts) {
        check(++primitives <= 1024 && (part.mode ?? 4) === 4, 'Use triangle meshes.')
        const { POSITION, NORMAL, TEXCOORD_0, TANGENT, COLOR_0, JOINTS_0, WEIGHTS_0 } = part.attributes
        const pos = accessor(POSITION, 'VEC3')
        const norm = NORMAL === undefined ? undefined : accessor(NORMAL, 'VEC3')
        const uv = TEXCOORD_0 === undefined ? undefined : accessor(TEXCOORD_0, 'VEC2')
        const tang = TANGENT === undefined ? undefined : accessor(TANGENT, 'VEC4')
        const col = COLOR_0 === undefined ? undefined : accessor(COLOR_0)
        const jnt = JOINTS_0 === undefined ? undefined : accessor(JOINTS_0, 'VEC4')
        const wgt = WEIGHTS_0 === undefined ? undefined : accessor(WEIGHTS_0, 'VEC4')
        const idx = part.indices === undefined ? undefined : accessor(part.indices, 'SCALAR')
        const base = vertCount
        const count = idx?.count ?? pos.count
        check(count % 3 === 0 && (!norm || norm.count === pos.count) && (!uv || uv.count === pos.count))
        check((!tang || tang.count === pos.count) && (!col || col.count === pos.count))
        check((!jnt || jnt.count === pos.count) && (!wgt || wgt.count === pos.count))
        check(
          base + pos.count <= 65535 && indices.length + count <= 196608,
          'Simplify to 65,535 vertices and 65,536 triangles.',
        )
        if (uv) hasUv = true
        if (tang) hasTangentAttr = true
        if (jnt && wgt) hasSkin = true
        const material = part.material === undefined ? undefined : at(doc.materials, part.material)
        const pbr = material?.pbrMetallicRoughness
        const tint = vec(pbr?.baseColorFactor ?? [1, 1, 1, 1], 4)
        if (!matSampled && pbr) {
          metallic = Math.min(1, Math.max(0, pbr.metallicFactor ?? 0))
          roughness = Math.min(1, Math.max(0, pbr.roughnessFactor ?? 1))
          matSampled = true
        }
        const t0 = tint[0]!,
          t1 = tint[1]!,
          t2 = tint[2]!
        const defC0 = col ? 0 : srgb(t0)
        const defC1 = col ? 0 : srgb(t1)
        const defC2 = col ? 0 : srgb(t2)
        // If skinned, keep vertices in mesh-local space so skin inverseBindMatrices align directly;
        // otherwise bake node transform m.
        const bake = node.skin === undefined
        for (let i = 0; i < pos.count; i++) {
          const px = pos.read(i, 0),
            py = pos.read(i, 1),
            pz = pos.read(i, 2)
          const vx = bake ? tx + px * x0 + py * y0 + pz * z0 : px
          const vy = bake ? ty + px * x1 + py * y1 + pz * z1 : py
          const vz = bake ? tz + px * x2 + py * y2 + pz * z2 : pz
          check(Number.isFinite(vx) && Number.isFinite(vy) && Number.isFinite(vz))
          points.push(vx, vy, vz)
          if (vx < lo0) lo0 = vx
          if (vy < lo1) lo1 = vy
          if (vz < lo2) lo2 = vz
          if (vx > hi0) hi0 = vx
          if (vy > hi1) hi1 = vy
          if (vz > hi2) hi2 = vz
          if (norm) {
            const nx = norm.read(i, 0),
              ny = norm.read(i, 1),
              nz = norm.read(i, 2)
            if (bake) {
              normals.push(
                (nm00 * nx + nm10 * ny + nm20 * nz) * detSign,
                (nm01 * nx + nm11 * ny + nm21 * nz) * detSign,
                (nm02 * nx + nm12 * ny + nm22 * nz) * detSign,
              )
            } else {
              normals.push(nx, ny, nz)
            }
          } else {
            normals.push(0, 0, 0)
          }
          if (col) {
            colors.push(srgb(t0 * col.read(i, 0)), srgb(t1 * col.read(i, 1)), srgb(t2 * col.read(i, 2)))
          } else {
            colors.push(defC0, defC1, defC2)
          }
          uvs.push(uv ? uv.read(i, 0) : 0, uv ? uv.read(i, 1) : 0)
          if (tang) {
            const gx = tang.read(i, 0),
              gy = tang.read(i, 1),
              gz = tang.read(i, 2),
              gw = tang.read(i, 3) >= 0 ? 1 : -1
            if (bake) {
              tangents.push(
                gx * x0 + gy * y0 + gz * z0,
                gx * x1 + gy * y1 + gz * z1,
                gx * x2 + gy * y2 + gz * z2,
                gw * detSign,
              )
            } else {
              tangents.push(gx, gy, gz, gw)
            }
          } else {
            tangents.push(0, 0, 0, 1)
          }
          if (jnt && wgt) {
            const w0 = Math.max(0, wgt.read(i, 0)),
              w1 = Math.max(0, wgt.read(i, 1)),
              w2 = Math.max(0, wgt.read(i, 2)),
              w3 = Math.max(0, wgt.read(i, 3))
            const ws = w0 + w1 + w2 + w3
            const invW = ws > 1e-6 ? 255 / ws : 0
            let b0 = Math.round(w0 * invW)
            const b1 = Math.round(w1 * invW)
            const b2 = Math.round(w2 * invW)
            const b3 = Math.round(w3 * invW)
            if (ws <= 1e-6) b0 = 255
            else b0 = Math.max(0, Math.min(255, 255 - b1 - b2 - b3))
            jointsAttr.push(
              Math.min(255, Math.round(jnt.read(i, 0))),
              Math.min(255, Math.round(jnt.read(i, 1))),
              Math.min(255, Math.round(jnt.read(i, 2))),
              Math.min(255, Math.round(jnt.read(i, 3))),
            )
            weightsAttr.push(b0, b1, b2, b3)
          } else {
            jointsAttr.push(0, 0, 0, 0)
            weightsAttr.push(255, 0, 0, 0)
          }
        }
        // Morph targets (optional, up to MAX_RICH_MORPHS).
        const targets = part.targets ?? []
        check(targets.length <= MAX_RICH_MORPHS, `At most ${MAX_RICH_MORPHS} morph targets supported.`)
        while (morphPos.length < targets.length) {
          const idxM = morphPos.length
          morphPos.push(new Array(base * 3).fill(0))
          morphNorm.push(new Array(base * 3).fill(0))
          morphNames.push(`m${idxM}`)
        }
        for (let tIdx = 0; tIdx < morphPos.length; tIdx++) {
          const tgt = targets[tIdx]
          const mp = tgt?.POSITION !== undefined ? accessor(tgt.POSITION, 'VEC3') : undefined
          const mn = tgt?.NORMAL !== undefined ? accessor(tgt.NORMAL, 'VEC3') : undefined
          for (let i = 0; i < pos.count; i++) {
            if (mp) {
              const dx = mp.read(i, 0),
                dy = mp.read(i, 1),
                dz = mp.read(i, 2)
              if (bake) {
                morphPos[tIdx]!.push(dx * x0 + dy * y0 + dz * z0, dx * x1 + dy * y1 + dz * z1, dx * x2 + dy * y2 + dz * z2)
              } else {
                morphPos[tIdx]!.push(dx, dy, dz)
              }
            } else {
              morphPos[tIdx]!.push(0, 0, 0)
            }
            if (mn) {
              const dnx = mn.read(i, 0),
                dny = mn.read(i, 1),
                dnz = mn.read(i, 2)
              if (bake) {
                morphNorm[tIdx]!.push(
                  (nm00 * dnx + nm10 * dny + nm20 * dnz) * detSign,
                  (nm01 * dnx + nm11 * dny + nm21 * dnz) * detSign,
                  (nm02 * dnx + nm12 * dny + nm22 * dnz) * detSign,
                )
              } else {
                morphNorm[tIdx]!.push(dnx, dny, dnz)
              }
            } else {
              morphNorm[tIdx]!.push(0, 0, 0)
            }
          }
        }
        vertCount = base + pos.count
        for (let i = 0; i < count; i += 3) {
          let i0 = idx ? base + idx.read(i) : base + i
          let i1 = idx ? base + idx.read(i + 1) : base + i + 1
          let i2 = idx ? base + idx.read(i + 2) : base + i + 2
          if (flip && bake) {
            const tmp = i1
            i1 = i2
            i2 = tmp
          }
          check(i0 < vertCount && i1 < vertCount && i2 < vertCount)
          indices.push(i0, i1, i2)
          if (!norm) {
            const a0 = i0 * 3,
              b0 = i1 * 3,
              c0 = i2 * 3
            const ax = points[a0]!,
              ay = points[a0 + 1]!,
              az = points[a0 + 2]!
            const e1x = points[b0]! - ax,
              e1y = points[b0 + 1]! - ay,
              e1z = points[b0 + 2]! - az
            const e2x = points[c0]! - ax,
              e2y = points[c0 + 1]! - ay,
              e2z = points[c0 + 2]! - az
            const fx = e1y * e2z - e1z * e2y
            const fy = e1z * e2x - e1x * e2z
            const fz = e1x * e2y - e1y * e2x
            normals[a0]! += fx
            normals[a0 + 1]! += fy
            normals[a0 + 2]! += fz
            normals[b0]! += fx
            normals[b0 + 1]! += fy
            normals[b0 + 2]! += fz
            normals[c0]! += fx
            normals[c0 + 1]! += fy
            normals[c0 + 2]! += fz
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
  check(indices.length > 0 && vertCount >= 3, 'No mesh in the active scene.')

  // Derive smooth UV tangents automatically if UVs exist and tangents weren't authored.
  const emitTangents = hasTangentAttr || hasUv
  if (emitTangents && !hasTangentAttr) {
    const tan1 = new Float64Array(vertCount * 3)
    const tan2 = new Float64Array(vertCount * 3)
    for (let i = 0; i < indices.length; i += 3) {
      const i0 = indices[i]!,
        i1 = indices[i + 1]!,
        i2 = indices[i + 2]!
      const x1 = points[i1 * 3]! - points[i0 * 3]!,
        y1 = points[i1 * 3 + 1]! - points[i0 * 3 + 1]!,
        z1 = points[i1 * 3 + 2]! - points[i0 * 3 + 2]!
      const x2 = points[i2 * 3]! - points[i0 * 3]!,
        y2 = points[i2 * 3 + 1]! - points[i0 * 3 + 1]!,
        z2 = points[i2 * 3 + 2]! - points[i0 * 3 + 2]!
      const s1 = uvs[i1 * 2]! - uvs[i0 * 2]!,
        t1 = uvs[i1 * 2 + 1]! - uvs[i0 * 2 + 1]!
      const s2 = uvs[i2 * 2]! - uvs[i0 * 2]!,
        t2 = uvs[i2 * 2 + 1]! - uvs[i0 * 2 + 1]!
      const det = s1 * t2 - s2 * t1
      if (Math.abs(det) < 1e-10) continue
      const r = 1 / det
      const sx = (t2 * x1 - t1 * x2) * r,
        sy = (t2 * y1 - t1 * y2) * r,
        sz = (t2 * z1 - t1 * z2) * r
      const bx = (s1 * x2 - s2 * x1) * r,
        by = (s1 * y2 - s2 * y1) * r,
        bz = (s1 * z2 - s2 * z1) * r
      for (const vi of [i0, i1, i2]) {
        tan1[vi * 3]! += sx
        tan1[vi * 3 + 1]! += sy
        tan1[vi * 3 + 2]! += sz
        tan2[vi * 3]! += bx
        tan2[vi * 3 + 1]! += by
        tan2[vi * 3 + 2]! += bz
      }
    }
    for (let i = 0; i < vertCount; i++) {
      const o = i * 3
      const nl = Math.hypot(normals[o]!, normals[o + 1]!, normals[o + 2]!) || 1
      const nx = normals[o]! / nl,
        ny = normals[o + 1]! / nl,
        nz = normals[o + 2]! / nl
      const tx = tan1[o]!,
        ty = tan1[o + 1]!,
        tz = tan1[o + 2]!
      const ndt = nx * tx + ny * ty + nz * tz
      let ox = tx - nx * ndt,
        oy = ty - ny * ndt,
        oz = tz - nz * ndt
      const ol = Math.hypot(ox, oy, oz)
      if (ol > 1e-6) {
        ox /= ol
        oy /= ol
        oz /= ol
      } else {
        // Fallback orthogonal tangent for degenerate UV vertices.
        const ax = Math.abs(nx) < 0.9 ? 1 : 0
        const ay = Math.abs(nx) < 0.9 ? 0 : 1
        ox = ny * 0 - nz * ay
        oy = nz * ax - nx * 0
        oz = nx * ay - ny * ax
        const fl = Math.hypot(ox, oy, oz) || 1
        ox /= fl
        oy /= fl
        oz /= fl
      }
      const cx = ny * oz - nz * oy,
        cy = nz * ox - nx * oz,
        cz = nx * oy - ny * ox
      const hand = cx * tan2[o]! + cy * tan2[o + 1]! + cz * tan2[o + 2]! < 0 ? -1 : 1
      tangents[i * 4] = ox
      tangents[i * 4 + 1] = oy
      tangents[i * 4 + 2] = oz
      tangents[i * 4 + 3] = hand
    }
  }

  // Extract skin joints & inverse bind matrices.
  const skinJoints: Array<{ parent: number; t: number[]; r: number[]; s: number[]; invBind: number[] }> = []
  const nodeToJoint = new Map<number, number>()
  if (hasSkin && skinId !== undefined) {
    const skin = at(doc.skins, skinId)
    check(skin.joints.length >= 1 && skin.joints.length <= MAX_RICH_JOINTS, 'Skin joint count must be 1..64.')
    const ibmAcc = skin.inverseBindMatrices !== undefined ? accessor(skin.inverseBindMatrices, 'MAT4') : undefined
    check(!ibmAcc || ibmAcc.count >= skin.joints.length)
    skin.joints.forEach((nId, jIdx) => nodeToJoint.set(nId, jIdx))
    for (let j = 0; j < skin.joints.length; j++) {
      const nId = skin.joints[j]!
      const node = at(doc.nodes, nId)
      const pNode = parentOf.get(nId)
      const parent = pNode !== undefined && nodeToJoint.has(pNode) ? nodeToJoint.get(pNode)! : -1
      const t = vec(node.translation ?? [0, 0, 0], 3)
      const r = vec(node.rotation ?? [0, 0, 0, 1], 4)
      const s = vec(node.scale ?? [1, 1, 1], 3)
      const invBind = ibmAcc
        ? Array.from({ length: 16 }, (_, k) => ibmAcc.read(j, k))
        : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
      skinJoints.push({ parent, t, r, s, invBind })
    }
  } else {
    hasSkin = false
  }

  // Extract animation clips bound to skin joints.
  type ClipChannel = { joint: number; path: number; times: number[]; values: number[] }
  const clips: Array<{ name: string; duration: number; channels: ClipChannel[] }> = []
  if (hasSkin && doc.animations?.length) {
    for (let ci = 0; ci < Math.min(doc.animations.length, MAX_RICH_CLIPS); ci++) {
      const anim = doc.animations[ci]!
      const channels: ClipChannel[] = []
      let duration = 0
      for (const ch of anim.channels ?? []) {
        const jIdx = ch.target.node !== undefined ? nodeToJoint.get(ch.target.node) : undefined
        if (jIdx === undefined) continue
        const pathCode = ch.target.path === 'translation' ? 0 : ch.target.path === 'rotation' ? 1 : ch.target.path === 'scale' ? 2 : -1
        if (pathCode < 0) continue
        const samp = at(anim.samplers, ch.sampler)
        const timeAcc = accessor(samp.input, 'SCALAR')
        const valAcc = accessor(samp.output, pathCode === 1 ? 'VEC4' : 'VEC3')
        check(valAcc.count === timeAcc.count && timeAcc.count <= 4096)
        const times: number[] = []
        const values: number[] = []
        for (let k = 0; k < timeAcc.count; k++) {
          const tm = timeAcc.read(k, 0)
          if (tm > duration) duration = tm
          times.push(tm)
          for (let c = 0; c < valAcc.n; c++) values.push(valAcc.read(k, c))
        }
        channels.push({ joint: jIdx, path: pathCode, times, values })
      }
      if (channels.length) {
        clips.push({ name: (anim.name || `clip${ci}`).slice(0, 16), duration, channels })
      }
    }
  }

  const dimensions = [hi0 - lo0, hi1 - lo1, hi2 - lo2]
  const size = Math.max(dimensions[0]!, dimensions[1]!, dimensions[2]!)
  check(Number.isFinite(size) && size > 0, 'Model has no measurable size.')
  const ox = (lo0 + hi0) / 2,
    oy = lo1,
    oz = (lo2 + hi2) / 2
  const axis = dimensions[1]! > 0 ? 1 : dimensions.indexOf(size)
  const source = dimensions[axis]!
  const min = (source / size) * 0.1
  const max = (source / size) * 64
  let label = ''
  for (const c of name.trim().replace(/[\p{Cc}\p{Cf}]/gu, '')) {
    if (encoder.encode(label + c).length > 16) break
    label += c
  }
  const title = encoder.encode(label || 'Model')

  function encode(metres = source) {
    check(Number.isFinite(metres) && metres >= min && metres <= max, 'Set longest side to 0.1–64 metres.')
    const scale = metres / source
    const hasMorphs = morphPos.length > 0
    const hasAnims = clips.length > 0
    const hasSockets = sockets.length > 0
    const flags =
      (hasUv ? IMD3_FLAG_UV : 0) |
      (emitTangents ? IMD3_FLAG_TANGENT : 0) |
      (hasSkin ? IMD3_FLAG_SKIN : 0) |
      (hasMorphs ? IMD3_FLAG_MORPH : 0) |
      (hasAnims ? IMD3_FLAG_ANIM : 0) |
      (hasSockets ? IMD3_FLAG_SOCKETS : 0)

    // Precompute sparse morph deltas and global posScale.
    let posScale = 1e-4
    const sparseMorphs: Array<{ nameBytes: Uint8Array; deltas: Array<[number, number, number, number, number, number, number]> }> = []
    if (hasMorphs) {
      for (let t = 0; t < morphPos.length; t++) {
        const mp = morphPos[t]!
        for (let i = 0; i < mp.length; i++) {
          const a = Math.abs(mp[i]! * scale)
          if (a > posScale) posScale = a
        }
      }
      for (let t = 0; t < morphPos.length; t++) {
        const mp = morphPos[t]!,
          mn = morphNorm[t]!
        const deltas: Array<[number, number, number, number, number, number, number]> = []
        for (let v = 0; v < vertCount; v++) {
          const dx = mp[v * 3]! * scale,
            dy = mp[v * 3 + 1]! * scale,
            dz = mp[v * 3 + 2]! * scale
          const dnx = mn[v * 3]!,
            dny = mn[v * 3 + 1]!,
            dnz = mn[v * 3 + 2]!
          if (Math.hypot(dx, dy, dz) > 1e-6 || Math.hypot(dnx, dny, dnz) > 1e-4) {
            deltas.push([v, dx, dy, dz, dnx, dny, dnz])
          }
        }
        sparseMorphs.push({ nameBytes: encoder.encode(morphNames[t]!.slice(0, 16)), deltas })
      }
    }

    let totalBytes =
      16 +
      title.length +
      2 +
      vertCount * 18 +
      (hasUv ? vertCount * 8 : 0) +
      (emitTangents ? vertCount * 4 : 0) +
      (hasSkin ? vertCount * 8 : 0) +
      indices.length * 2
    if (hasSkin) totalBytes += 1 + skinJoints.length * 105
    if (hasMorphs) {
      totalBytes += 5
      for (const sm of sparseMorphs) totalBytes += 1 + sm.nameBytes.length + 2 + sm.deltas.length * 11
    }
    if (hasAnims) {
      totalBytes += 1
      for (const clip of clips) {
        const nb = encoder.encode(clip.name)
        totalBytes += 1 + nb.length + 4 + 2
        for (const ch of clip.channels) {
          totalBytes += 4 + ch.times.length * 4 + ch.values.length * 4
        }
      }
    }
    if (hasSockets) totalBytes += 1 + sockets.length * 12

    const out = new Uint8Array(totalBytes)
    const view = new DataView(out.buffer)
    out.set(encoder.encode('IMD3'), 0)
    view.setUint16(8, vertCount, true)
    view.setUint32(10, indices.length, true)
    out[14] = flags
    out[15] = title.length
    out.set(title, 16)
    let p = 16 + title.length
    out[p++] = Math.round(metallic * 255)
    out[p++] = Math.round(roughness * 255)
    for (let i = 0; i < vertCount; i++) {
      const o = i * 3
      view.setFloat32(p, (points[o]! - ox) * scale, true)
      view.setFloat32(p + 4, (points[o + 1]! - oy) * scale, true)
      view.setFloat32(p + 8, (points[o + 2]! - oz) * scale, true)
      const nx = normals[o]!,
        ny = normals[o + 1]!,
        nz = normals[o + 2]!
      const len = Math.hypot(nx, ny, nz) || 1
      out[p + 12] = Math.round((127 * nx) / len) & 0xff
      out[p + 13] = Math.round((127 * ny) / len) & 0xff
      out[p + 14] = Math.round((127 * nz) / len) & 0xff
      out[p + 15] = colors[o]!
      out[p + 16] = colors[o + 1]!
      out[p + 17] = colors[o + 2]!
      p += 18
    }
    if (hasUv) {
      for (let i = 0; i < vertCount; i++) {
        view.setFloat32(p, uvs[i * 2]!, true)
        view.setFloat32(p + 4, uvs[i * 2 + 1]!, true)
        p += 8
      }
    }
    if (emitTangents) {
      for (let i = 0; i < vertCount; i++) {
        const o = i * 4
        const tx = tangents[o]!,
          ty = tangents[o + 1]!,
          tz = tangents[o + 2]!
        const tl = Math.hypot(tx, ty, tz) || 1
        out[p] = Math.round((127 * tx) / tl) & 0xff
        out[p + 1] = Math.round((127 * ty) / tl) & 0xff
        out[p + 2] = Math.round((127 * tz) / tl) & 0xff
        out[p + 3] = (tangents[o + 3]! < 0 ? -127 : 127) & 0xff
        p += 4
      }
    }
    if (hasSkin) {
      for (let i = 0; i < vertCount; i++) {
        const o = i * 4
        out[p] = jointsAttr[o]!
        out[p + 1] = jointsAttr[o + 1]!
        out[p + 2] = jointsAttr[o + 2]!
        out[p + 3] = jointsAttr[o + 3]!
        out[p + 4] = weightsAttr[o]!
        out[p + 5] = weightsAttr[o + 1]!
        out[p + 6] = weightsAttr[o + 2]!
        out[p + 7] = weightsAttr[o + 3]!
        p += 8
      }
    }
    for (let i = 0; i < indices.length; i++) {
      view.setUint16(p, indices[i]!, true)
      p += 2
    }
    if (hasSkin) {
      out[p++] = skinJoints.length
      for (const j of skinJoints) {
        view.setInt8(p++, j.parent)
        for (let k = 0; k < 3; k++) {
          view.setFloat32(p, j.t[k]! * scale, true)
          p += 4
        }
        for (let k = 0; k < 4; k++) {
          view.setFloat32(p, j.r[k]!, true)
          p += 4
        }
        for (let k = 0; k < 3; k++) {
          view.setFloat32(p, j.s[k]!, true)
          p += 4
        }
        for (let k = 0; k < 16; k++) {
          // Scale inverse-bind translation column (12..14) to match scaled mesh space.
          const v = k >= 12 && k <= 14 ? j.invBind[k]! * scale : j.invBind[k]!
          view.setFloat32(p, v, true)
          p += 4
        }
      }
    }
    if (hasMorphs) {
      out[p++] = sparseMorphs.length
      view.setFloat32(p, posScale, true)
      p += 4
      for (const sm of sparseMorphs) {
        out[p++] = sm.nameBytes.length
        out.set(sm.nameBytes, p)
        p += sm.nameBytes.length
        view.setUint16(p, sm.deltas.length, true)
        p += 2
        for (const [vi, dx, dy, dz, dnx, dny, dnz] of sm.deltas) {
          view.setUint16(p, vi, true)
          view.setInt16(p + 2, Math.max(-32767, Math.min(32767, Math.round((dx / posScale) * 32767))), true)
          view.setInt16(p + 4, Math.max(-32767, Math.min(32767, Math.round((dy / posScale) * 32767))), true)
          view.setInt16(p + 6, Math.max(-32767, Math.min(32767, Math.round((dz / posScale) * 32767))), true)
          view.setInt8(p + 8, Math.max(-127, Math.min(127, Math.round(dnx * 127))))
          view.setInt8(p + 9, Math.max(-127, Math.min(127, Math.round(dny * 127))))
          view.setInt8(p + 10, Math.max(-127, Math.min(127, Math.round(dnz * 127))))
          p += 11
        }
      }
    }
    if (hasAnims) {
      out[p++] = clips.length
      for (const clip of clips) {
        const nb = encoder.encode(clip.name)
        out[p++] = nb.length
        out.set(nb, p)
        p += nb.length
        view.setFloat32(p, clip.duration, true)
        p += 4
        view.setUint16(p, clip.channels.length, true)
        p += 2
        for (const ch of clip.channels) {
          out[p++] = ch.joint
          out[p++] = ch.path
          view.setUint16(p, ch.times.length, true)
          p += 2
          for (const tm of ch.times) {
            view.setFloat32(p, tm, true)
            p += 4
          }
          const isTrans = ch.path === 0
          for (const val of ch.values) {
            view.setFloat32(p, isTrans ? val * scale : val, true)
            p += 4
          }
        }
      }
    }
    if (hasSockets) {
      out[p++] = sockets.length
      for (const v of sockets) {
        view.setFloat32(p, (v[0]! - ox) * scale, true)
        view.setFloat32(p + 4, (v[1]! - oy) * scale, true)
        view.setFloat32(p + 8, (v[2]! - oz) * scale, true)
        p += 12
      }
    }
    out.set(sha256(out).subarray(0, 4), 4)
    if (view.getUint32(4, true) < 256) out[5] = 1
    return out
  }

  return { dimensions, axis, source, min, max, hasUv, hasTangent: emitTangents, hasSkin, morphCount: morphPos.length, clipCount: clips.length, encode }
}
