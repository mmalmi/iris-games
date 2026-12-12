import { add, cross, east, front, matrix, mul, norm, right, rotate, sub, tau, up, zero, type V } from './math'

// Packed vertices store position, normal, sRGB colour and a surface selector.
// Negative values are contact shadows, 0..1 emission, higher integers materials.
// 2 terrain, 3 water, 4 plaster, 5 timber, 6 tiles, 7 stone, 8 glass,
// 9 paving, 10 player dye, 11 metal, 12 visor, 13 leaves (13.25 grass tips),
// 15 undyed suit. These values are local to the renderer and never serialized.
export class Mesh {
  data: number[] = []
  // Apply a surface only to unassigned vertices. Nested details, e.g. glass
  // panes within a timber frame, retain their own finish or emission.
  material(id: number, draw: () => void) {
    const start = this.data.length
    draw()
    for (let i = start + 9; i < this.data.length; i += 10) if (this.data[i] === 0) this.data[i] = id
  }
  tri(a: V, b: V, c: V, color: V, normal = norm(cross(sub(b, a), sub(c, a))), glow = 0) {
    for (const p of [a, b, c]) this.data.push(...p, ...normal, ...color, glow)
  }
  quad(a: V, b: V, c: V, d: V, color: V) {
    this.tri(a, b, c, color)
    this.tri(a, c, d, color)
  }
}
export function sphere(depth: number, emit: (a: V, b: V, c: V) => void) {
  function face(a: V, b: V, c: V, n: number) {
    if (!n) {
      emit(a, b, c)
      return
    }
    const ab = norm(add(a, b)),
      bc = norm(add(b, c)),
      ca = norm(add(c, a))
    face(a, ab, ca, n - 1)
    face(ab, b, bc, n - 1)
    face(ca, bc, c, n - 1)
    face(ab, bc, ca, n - 1)
  }
  const phi = (1 + Math.sqrt(5)) * 0.5
  const p: V[] = [
    [-1, phi, 0],
    [1, phi, 0],
    [-1, -phi, 0],
    [1, -phi, 0],
    [0, -1, phi],
    [0, 1, phi],
    [0, -1, -phi],
    [0, 1, -phi],
    [phi, 0, -1],
    [phi, 0, 1],
    [-phi, 0, -1],
    [-phi, 0, 1],
  ]
  const points = p.map(norm)
  for (const [a, b, c] of [
    [0, 11, 5],
    [0, 5, 1],
    [0, 1, 7],
    [0, 7, 10],
    [0, 10, 11],
    [1, 5, 9],
    [5, 11, 4],
    [11, 10, 2],
    [10, 7, 6],
    [7, 1, 8],
    [3, 9, 4],
    [3, 4, 2],
    [3, 2, 6],
    [3, 6, 8],
    [3, 8, 9],
    [4, 9, 5],
    [2, 4, 11],
    [6, 2, 10],
    [8, 6, 7],
    [9, 8, 1],
  ])
    face(points[a], points[b], points[c], depth)
}
const solids = [0, 1, 2, 3].map((n) => {
  const faces: V[][] = []
  sphere(n, (a, b, c) => faces.push([a, b, c]))
  return faces
})

// A local coordinate frame on the curved surface. +Y always points out.
export class Frame {
  constructor(
    public mesh: Mesh,
    public p = zero,
    public x = right,
    public y = up,
    public z = front,
  ) {}
  static at(mesh: Mesh, n: V, r: number, turn = 0) {
    const x = rotate(east(n), n, turn)
    return new Frame(mesh, mul(n, r), x, n, cross(x, n))
  }
  point(x: number, y: number, z: number): V {
    return [0, 1, 2].map((i) => this.p[i] + this.x[i] * x + this.y[i] * y + this.z[i] * z) as V
  }
  offset(p: V) {
    return new Frame(this.mesh, this.point(...p), this.x, this.y, this.z)
  }
  spin(theta: number) {
    return new Frame(this.mesh, this.p, rotate(this.x, this.z, theta), rotate(this.y, this.z, theta), this.z)
  }
  matrix(scale = 1) {
    return matrix(this.p, mul(this.x, scale), mul(this.y, scale), mul(this.z, scale))
  }
  box(p: V, s: V, color: V) {
    const v = Array.from({ length: 8 }, (_, i) =>
      this.point(
        p[0] + (i & 1 ? 0.5 : -0.5) * s[0],
        p[1] + (i & 2 ? 0.5 : -0.5) * s[1],
        p[2] + (i & 4 ? 0.5 : -0.5) * s[2],
      ),
    )
    for (const [a, b, c, d] of [
      [4, 5, 7, 6],
      [0, 2, 3, 1],
      [0, 1, 5, 4],
      [2, 6, 7, 3],
      [0, 4, 6, 2],
      [1, 3, 7, 5],
    ])
      this.mesh.quad(v[a], v[b], v[c], v[d], color)
  }
  oval(p: V, s: V, color: V, depth = 0, glow = 0) {
    const at = (v: V) => this.point(p[0] + v[0] * s[0], p[1] + v[1] * s[1], p[2] + v[2] * s[2])
    for (const [a, b, c] of solids[depth]) this.mesh.tri(at(a), at(b), at(c), color, undefined, glow)
  }
  cone(y: number, h: number, base: number, top: number, color: V, sides = 8) {
    const point = (i: number, r: number, a: number) =>
      this.point(Math.sin((i * tau) / sides) * r, a, Math.cos((i * tau) / sides) * r)
    for (let i = 0; i < sides; i++) {
      const a = point(i, base, y),
        b = point(i + 1, base, y),
        c = point(i + 1, top, y + h),
        d = point(i, top, y + h)
      this.mesh.tri(a, b, d, color)
      if (top) {
        this.mesh.tri(b, c, d, color)
        this.mesh.tri(d, c, this.point(0, y + h, 0), color)
      }
      this.mesh.tri(b, a, this.point(0, y, 0), color)
    }
  }
  // Fade a simple, inexpensive contact shadow into the ground.
  shadow(radius: number, height = 0.11) {
    const count = 10
    for (let i = 0; i < count; i++) {
      const p = (j: number) =>
        this.point(Math.cos((j * tau) / count) * radius, height, Math.sin((j * tau) / count) * radius)
      this.mesh.tri(this.point(0, height + 0.02, 0), p(i), p(i + 1), [0.03, 0.06, 0.12], this.y, -0.32)
      this.mesh.data[this.mesh.data.length - 11] = -0.001
      this.mesh.data[this.mesh.data.length - 1] = -0.001
    }
  }
}
