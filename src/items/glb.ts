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

function srgb(c: number) {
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
