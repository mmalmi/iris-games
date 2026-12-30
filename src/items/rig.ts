// A model with its skeleton, for games that let it bend (`IMD3` with names). Only shape, colors and bones: the pose
// that the file shows becomes the rest pose, in metres and +Y up, whatever the armature is scaled or turned by.
import { sha256 } from '@noble/hashes/sha2.js'
import { at, check, IMD3_FLAG_NAMES, IMD3_FLAG_SKIN, MAX_RICH_JOINTS, parseRich, product, srgb, transform } from './glb.ts'

const encoder = new TextEncoder()
type Joint = { node: number; parent: number; at: number[]; name: Uint8Array }

/** Whether a mesh in this file follows a skeleton. */
export function isRigged(bytes: Uint8Array) {
  try {
    const { doc } = parseRich(bytes)
    return !!doc.skins?.length && doc.nodes.some((n) => n.mesh !== undefined && n.skin !== undefined)
  } catch {
    return false
  }
}

/** The end of a name that has at most so many bytes. */
function named(name: string, most: number) {
  const letters = [...name.replace(/[\p{Cc}\p{Cf}]/gu, '')]
  while (encoder.encode(letters.join('')).length > most) letters.shift()
  return encoder.encode(letters.join(''))
}

export function prepareRig(bytes: Uint8Array, name: string) {
  const { doc, accessor } = parseRich(bytes)
  const world = new Map<number, number[]>()
  const parentOf = new Map<number, number>()
  const order: number[] = []
  function visit(id: number, parent: number[], depth: number) {
    check(!world.has(id) && world.size < 1024 && depth < 64, 'Invalid or overly complex scene graph.')
    const node = at(doc.nodes, id)
    check(!node.extensions, 'Unsupported node extensions.')
    const m = product(parent, transform(node))
    world.set(id, m)
    order.push(id)
    for (const child of node.children ?? []) {
      parentOf.set(child, id)
      visit(child, m, depth + 1)
    }
  }
  const roots = at(doc.scenes, doc.scene ?? 0).nodes
  check(Array.isArray(roots))
  for (const root of roots) visit(root, transform({}), 0)

  // Joints of all skeletons, each after the one that it hangs on.
  const meshes = order.filter((id) => doc.nodes[id]!.mesh !== undefined)
  const skins = new Set(meshes.flatMap((id) => doc.nodes[id]!.skin ?? []))
  check(skins.size, 'This model has no skeleton.')
  const jointNodes = new Set([...skins].flatMap((id) => at(doc.skins, id).joints))
  const above = (id: number | undefined) => {
    while (id !== undefined && !jointNodes.has(id)) id = parentOf.get(id)
    return id
  }
  const depthOf = (id: number) => {
    let n = 0
    for (let p = above(parentOf.get(id)); p !== undefined; p = above(parentOf.get(p))) n++
    return n
  }
  // Too many of them: the finest, such as the ends of fingers, move with those that they hang on.
  const folded = new Map<number, number>()
  const kept = new Set(order.filter((id) => jointNodes.has(id)))
  check(kept.size === jointNodes.size && kept.size <= 512, 'Its skeleton is not in the scene.')
  while (kept.size > MAX_RICH_JOINTS) {
    const hangsOn = new Set([...kept].map((id) => above(parentOf.get(id))))
    const ends = [...kept].filter((id) => !hangsOn.has(id) && above(parentOf.get(id)) !== undefined)
    check(ends.length, 'Use at most ' + MAX_RICH_JOINTS + ' bones.')
    const last = ends.reduce((a, b) => (depthOf(b) > depthOf(a) ? b : a))
    folded.set(last, above(parentOf.get(last))!)
    kept.delete(last)
    jointNodes.delete(last)
  }
  const joints: Joint[] = []
  const place = new Map<number, number>()
  for (const id of order) {
    if (!kept.has(id)) continue
    const up = above(parentOf.get(id))
    place.set(id, joints.length)
    const m = world.get(id)!
    joints.push({
      node: id,
      parent: up === undefined ? -1 : place.get(up)!,
      at: m.slice(12, 15),
      name: named(doc.nodes[id]!.name ?? '', 48),
    })
  }
  for (const [id, to] of [...folded].reverse()) place.set(id, place.get(to)!)

  const points: number[] = []
  const normals: number[] = []
  const looks: number[] = [] // colors, joints and weights: 11 bytes for each vertex
  const indices: number[] = []
  const parts: { name: Uint8Array; first: number; count: number }[] = []
  const same = new Map<string, number>()
  const low = [Infinity, Infinity, Infinity]
  const high = [-Infinity, -Infinity, -Infinity]
  let read = 0,
    primitives = 0
  for (const id of meshes) {
    const node = doc.nodes[id]!
    const mesh = at(doc.meshes, node.mesh!)
    const skin = node.skin === undefined ? undefined : at(doc.skins, node.skin)
    check(Array.isArray(mesh.primitives))
    const binds = skin?.inverseBindMatrices === undefined ? undefined : accessor(skin.inverseBindMatrices, 'MAT4')
    check(!skin || !binds || binds.count >= skin.joints.length)
    const pull = skin?.joints.map((j, k) =>
      binds ? product(world.get(j)!, Array.from({ length: 16 }, (_, i) => binds.read(k, i))) : world.get(j)!,
    )
    const first = indices.length
    for (const part of mesh.primitives) {
      check(++primitives <= 1024 && (part.mode ?? 4) === 4, 'Use triangle meshes.')
      const { POSITION, NORMAL, COLOR_0, JOINTS_0, WEIGHTS_0 } = part.attributes
      const pos = accessor(POSITION, 'VEC3')
      const norm = NORMAL === undefined ? undefined : accessor(NORMAL, 'VEC3')
      const col = COLOR_0 === undefined ? undefined : accessor(COLOR_0)
      const skinned = pull && JOINTS_0 !== undefined && WEIGHTS_0 !== undefined
      const jnt = skinned ? accessor(JOINTS_0, 'VEC4') : undefined
      const wgt = skinned ? accessor(WEIGHTS_0, 'VEC4') : undefined
      const idx = part.indices === undefined ? undefined : accessor(part.indices, 'SCALAR')
      const count = idx?.count ?? pos.count
      check(count % 3 === 0 && [norm, col, jnt, wgt].every((a) => !a || a.count === pos.count))
      read += pos.count
      check(read <= 262144 && indices.length + count <= 196608, 'Simplify to 65,535 vertices and 65,536 triangles.')
      const material = part.material === undefined ? undefined : at(doc.materials, part.material)
      const tint = material?.pbrMetallicRoughness?.baseColorFactor ?? [1, 1, 1, 1]
      check(Array.isArray(tint) && tint.length === 4 && tint.every(Number.isFinite))
      // A mesh without weights goes with the bone that it hangs on.
      const holder = place.get(above(id) ?? skin?.joints[0] ?? joints[0]!.node) ?? 0
      const still = world.get(id)!

      // Where each vertex is, and which way it looks.
      const n = pos.count
      const ps = new Float64Array(n * 3)
      const ns = new Float64Array(n * 3)
      const holds: number[][] = []
      let turned = 0
      for (let i = 0; i < n; i++) {
        let shares: [number, number, number[]][] = []
        for (let k = 0; jnt && wgt && k < 4; k++) {
          const w = wgt.read(i, k),
            j = jnt.read(i, k)
          if (w > 0) shares.push([place.get(at(skin!.joints, j))!, w, at(pull, j)])
        }
        const sum = shares.reduce((s, [, w]) => s + w, 0)
        if (!(sum > 1e-6)) shares = [[holder, 1, still]]
        const m = new Array(16).fill(0)
        for (const [, w, by] of shares) for (let k = 0; k < 16; k++) m[k] += (by[k]! * w) / (sum > 1e-6 ? sum : 1)
        const v = [0, 1, 2].map((k) => pos.read(i, k))
        for (let k = 0; k < 3; k++) {
          const c = m[k] * v[0]! + m[k + 4] * v[1]! + m[k + 8] * v[2]! + m[k + 12]
          check(Number.isFinite(c))
          ps[i * 3 + k] = c
          low[k] = Math.min(low[k]!, c)
          high[k] = Math.max(high[k]!, c)
        }
        // The cofactors turn normals also where a bone is stretched.
        const cof = [
          [m[5] * m[10] - m[6] * m[9], m[6] * m[8] - m[4] * m[10], m[4] * m[9] - m[5] * m[8]],
          [m[9] * m[2] - m[10] * m[1], m[10] * m[0] - m[8] * m[2], m[8] * m[1] - m[9] * m[0]],
          [m[1] * m[6] - m[2] * m[5], m[2] * m[4] - m[0] * m[6], m[0] * m[5] - m[1] * m[4]],
        ]
        const det = m[0] * cof[0]![0]! + m[1] * cof[0]![1]! + m[2] * cof[0]![2]!
        turned += Math.sign(det)
        if (norm) {
          for (let k = 0; k < 3; k++) {
            let c = 0
            for (let q = 0; q < 3; q++) c += cof[q]![k]! * norm.read(i, q)
            ns[i * 3 + k] = c * (Math.sign(det) || 1)
          }
        }
        // Weights in 255ths. What rounding leaves goes to the first.
        const by = new Map<number, number>()
        for (const [j, w] of shares) by.set(j, (by.get(j) ?? 0) + w / (sum > 1e-6 ? sum : 1))
        const four = [...by].sort((a, b) => b[1] - a[1]).map(([j, w]) => [j, Math.round(w * 255)] as const)
        const rest = 255 - four.reduce((s, [, w]) => s + w, 0)
        const c = [0, 1, 2].map((k) => srgb(Math.min(1, Math.max(0, tint[k]! * (col ? col.read(i, k) : 1)))))
        holds.push([
          ...c,
          ...[0, 1, 2, 3].map((k) => four[k]?.[0] ?? 0),
          ...[0, 1, 2, 3].map((k) => (four[k]?.[1] ?? 0) + (k ? 0 : rest)),
        ])
      }
      const corner = (i: number) => {
        const v = idx ? idx.read(i) : i
        check(v < n)
        return v
      }
      const flip = turned < 0
      const tris: number[][] = []
      for (let i = 0; i < count; i += 3) {
        const [a, b, c] = [corner(i), corner(i + (flip ? 2 : 1)), corner(i + (flip ? 1 : 2))]
        tris.push([a, b, c])
        if (norm) continue
        const e = [0, 1, 2].map((k) => ps[b * 3 + k]! - ps[a * 3 + k]!)
        const f = [0, 1, 2].map((k) => ps[c * 3 + k]! - ps[a * 3 + k]!)
        const face = [e[1]! * f[2]! - e[2]! * f[1]!, e[2]! * f[0]! - e[0]! * f[2]!, e[0]! * f[1]! - e[1]! * f[0]!]
        for (const v of [a, b, c]) for (let k = 0; k < 3; k++) ns[v * 3 + k]! += face[k]!
      }
      // Vertices that differ only in what a picture showed there become one, and unused ones go.
      const now = new Int32Array(n).fill(-1)
      const put = (i: number) => {
        if (now[i]! >= 0) return now[i]!
        const len = Math.hypot(ns[i * 3]!, ns[i * 3 + 1]!, ns[i * 3 + 2]!)
        const way = [0, 1, 2].map((k) => (len > 0 ? Math.round((127 * ns[i * 3 + k]!) / len) : k === 1 ? 127 : 0))
        const key = [...ps.subarray(i * 3, i * 3 + 3), ...way, ...holds[i]!].join()
        let at = same.get(key)
        if (at === undefined) {
          at = points.length / 3
          check(at < 65535, 'Simplify to 65,535 vertices and 65,536 triangles.')
          same.set(key, at)
          points.push(ps[i * 3]!, ps[i * 3 + 1]!, ps[i * 3 + 2]!)
          normals.push(...way)
          looks.push(...holds[i]!)
        }
        return (now[i] = at)
      }
      for (const tri of tris) {
        const [a, b, c] = tri.map(put)
        if (a !== b && b !== c && c !== a) indices.push(a!, b!, c!)
      }
    }
    // A game can tell by the names whom a mesh is for.
    const path = [mesh.name]
    for (let up: number | undefined = id; up !== undefined; up = parentOf.get(up)) path.unshift(doc.nodes[up]!.name)
    if (indices.length > first)
      parts.push({ name: named(path.filter(Boolean).join('/'), 200), first, count: indices.length - first })
  }
  check(indices.length && points.length >= 9, 'No mesh in the active scene.')
  check(parts.length <= 255, 'Join its meshes: there are more than 255.')

  const dimensions = high.map((h, k) => h - low[k]!)
  const size = Math.max(...dimensions)
  check(Number.isFinite(size) && size > 0, 'Model has no measurable size.')
  const axis = dimensions[1]! > 0 ? 1 : dimensions.indexOf(size)
  const source = dimensions[axis]!
  const min = (source / size) * 0.1,
    max = (source / size) * 64
  const initial = Math.min(max, Math.max(min, source))
  const accepts = (metres: number) => Number.isFinite(metres) && metres >= min && metres <= max
  let label = ''
  for (const c of name.trim().replace(/[\p{Cc}\p{Cf}]/gu, '')) {
    if (encoder.encode(label + c).length > 16) break
    label += c
  }
  const title = encoder.encode(label || 'Outfit')

  function encode(metres = initial) {
    check(accepts(metres), 'Set longest side to 0.1–64 metres.')
    const scale = metres / source
    const middle = [(low[0]! + high[0]!) / 2, low[1]!, (low[2]! + high[2]!) / 2]
    const n = points.length / 3
    const names = joints.reduce((s, j) => s + 1 + j.name.length, 2) + parts.reduce((s, p) => s + 9 + p.name.length, 0)
    const out = new Uint8Array(18 + title.length + n * 26 + indices.length * 2 + 1 + joints.length * 105 + names)
    const view = new DataView(out.buffer)
    out.set(encoder.encode('IMD3'))
    view.setUint16(8, n, true)
    view.setUint32(10, indices.length, true)
    out[14] = IMD3_FLAG_SKIN | IMD3_FLAG_NAMES
    out[15] = title.length
    out.set(title, 16)
    let p = 16 + title.length
    out[p++] = 0
    out[p++] = 255
    const f32 = (v: number) => {
      view.setFloat32(p, v, true)
      p += 4
    }
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < 3; k++) f32((points[i * 3 + k]! - middle[k]!) * scale)
      for (let k = 0; k < 3; k++) out[p++] = normals[i * 3 + k]! & 0xff
      for (let k = 0; k < 3; k++) out[p++] = looks[i * 11 + k]!
    }
    for (let i = 0; i < n; i++) for (let k = 3; k < 11; k++) out[p++] = looks[i * 11 + k]!
    for (const i of indices) {
      view.setUint16(p, i, true)
      p += 2
    }
    out[p++] = joints.length
    const spots = joints.map((j) => j.at.map((c, k) => (c - middle[k]!) * scale))
    joints.forEach((j, i) => {
      out[p++] = j.parent & 0xff
      const from = j.parent < 0 ? [0, 0, 0] : spots[j.parent]!
      const here = spots[i]!
      const bind = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -here[0]!, -here[1]!, -here[2]!, 1]
      for (const v of [...here.map((c, k) => c - from[k]!), 0, 0, 0, 1, 1, 1, 1, ...bind]) f32(v)
    })
    out[p++] = joints.length
    for (const j of joints) {
      out[p++] = j.name.length
      out.set(j.name, p)
      p += j.name.length
    }
    out[p++] = parts.length
    for (const part of parts) {
      out[p++] = part.name.length
      out.set(part.name, p)
      p += part.name.length
      view.setUint32(p, part.first, true)
      view.setUint32(p + 4, part.count, true)
      p += 8
    }
    check(p === out.length)
    // The same short ID as other models have. A game checks the bytes too.
    out.set(sha256(out).subarray(0, 4), 4)
    if (view.getUint32(4, true) < 256) out[5] = 1
    return out
  }
  return { rigged: true, dimensions, axis, source, initial, min, max, accepts, encode }
}
