export type V = [number, number, number]
export const up: V = [0, 1, 0],
  right: V = [1, 0, 0],
  front: V = [0, 0, 1],
  zero: V = [0, 0, 0]
export const tau = Math.PI * 2
export function add(a: V, b: V): V {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}
export function sub(a: V, b: V): V {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
export function mul(a: V, k: number): V {
  return [a[0] * k, a[1] * k, a[2] * k]
}
export function dot(a: V, b: V) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
export function cross(a: V, b: V): V {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}
export function len(a: V) {
  return Math.sqrt(dot(a, a))
}
export function norm(v: V): V {
  return mul(v, 1 / (len(v) || 1))
}
export function mix(a: V, b: V, t: number): V {
  return add(mul(a, 1 - t), mul(b, t))
}
export function clamp(v: number, a = 0, b = 1) {
  return Math.max(a, Math.min(v, b))
}
export function project(v: V, n: V) {
  return norm(sub(v, mul(n, dot(n, v))))
}
export function east(n: V) {
  return norm(cross(Math.abs(n[1]) < 0.995 ? up : front, n))
}
export function rotate(v: V, n: V, angle: number): V {
  const c = Math.cos(angle)
  return add(add(mul(v, c), mul(cross(n, v), Math.sin(angle))), mul(n, dot(n, v) * (1 - c)))
}
export function rgb(hex: string): V {
  const c = parseInt(hex.slice(1), 16)
  return [(c >> 16) / 255, ((c >> 8) & 255) / 255, (c & 255) / 255]
}
export function random(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
}
export function spherical(y: number, phi: number): V {
  const r = Math.sqrt(Math.max(0, 1 - y * y))
  return [r * Math.sin(phi), y, r * Math.cos(phi)]
}
// Column-major, local axes -> world space.
export function matrix(p: V = zero, x: V = right, y: V = up, z: V = front) {
  return new Float32Array([...x, 0, ...y, 0, ...z, 0, ...p, 1])
}
export function camera(eye: V, target: V, worldUp: V, fov: number, aspect: number) {
  const z = norm(sub(eye, target)),
    x = norm(cross(worldUp, z)),
    y = cross(z, x)
  const s = 1 / Math.tan(fov / 2),
    h = mul(y, s),
    w = mul(x, s / aspect)
  const near = 0.08,
    far = 1500,
    a = (far + near) / (near - far),
    b = (2 * far * near) / (near - far)
  return new Float32Array([
    w[0],
    h[0],
    a * z[0],
    -z[0],
    w[1],
    h[1],
    a * z[1],
    -z[1],
    w[2],
    h[2],
    a * z[2],
    -z[2],
    -dot(w, eye),
    -dot(h, eye),
    b - a * dot(z, eye),
    dot(z, eye),
  ])
}
