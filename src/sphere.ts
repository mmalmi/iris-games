import { add, cross, dot, east, len, mul, norm, sub, type V } from './math.ts'

// Global positions stay in JS doubles. Mesh coordinates are made local
// BEFORE conversion to Float32. Lat/lon is only used for links.
export function nearby(center: V, radius: number, metersEast: number, metersNorth: number): V {
  const eastAxis = east(center),
    northAxis = cross(center, eastAxis)
  return norm(add(mul(center, radius), add(mul(eastAxis, metersEast), mul(northAxis, metersNorth))))
}
export function local(point: V, origin: V, radius: number) {
  const d = mul(sub(point, origin), radius),
    x = east(origin)
  return [dot(d, x), dot(d, cross(origin, x))] as const
}
export function advance(up: V, tangent: V, metres: number, radius: number): V {
  const angle = metres / radius
  return norm(add(mul(up, Math.cos(angle)), mul(tangent, Math.sin(angle))))
}

export interface Tile {
  id: number
  face: number
  x: number
  y: number
  side: number
  center: V
  extent: number
}
export function sample(face: number, x: number, y: number): V {
  const sign = face % 2 ? 1 : -1
  return norm(face < 2 ? [sign, x, y] : face < 4 ? [x, sign, y] : [x, y, sign])
}

// Six cube faces with a bounded quadtree walk. Chord distance is used for
// conservative rejection. Normalizing a point on a cube face (length >= 1)
// cannot increase distances, even next to edges and corners.
export function tiles(n: V, radius: number, range: number) {
  const result: Tile[] = []
  const divisions = 2 ** Math.ceil(Math.log2((2 * radius) / 55))
  function visit(face: number, i: number, j: number, k: number) {
    const side = (2 * k) / divisions,
      x = (2 * i) / divisions - 1,
      y = (2 * j) / divisions - 1
    const center = sample(face, x + side / 2, y + side / 2)
    const extent = radius * side * Math.SQRT1_2
    if (len(sub(center, n)) * radius > range + extent) return
    if (k === 1) {
      const id = (face * divisions + j) * divisions + i
      result.push({ face, x, y, side, id, center, extent })
      return
    }
    const h = k / 2
    visit(face, i, j, h)
    visit(face, i + h, j, h)
    visit(face, i, j + h, h)
    visit(face, i + h, j + h, h)
  }
  for (let face = 0; face < 6; face++) visit(face, 0, 0, divisions)
  return result
}
