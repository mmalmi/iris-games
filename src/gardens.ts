import { mix, mul, random, rgb, tau, type V } from './math'
import type { Frame } from './mesh'
import type { World } from './world'
import type { palette } from './catalog'
type Paint = ReturnType<typeof palette>
const cream = rgb('#fff7d6'),
  butter = rgb('#ffb328')
export function bloom(f: Frame, h: number, petals: V, green: V, detail: boolean) {
  const size = h * 0.33
  if (!detail) {
    f.mesh.tri(f.point(-size, h, 0), f.point(size, h, 0), f.point(0, h, size * 1.22), petals, f.y)
    f.mesh.tri(f.point(-size, h, 0), f.point(0, h, -size), f.point(size, h, 0), petals, f.y)
    return
  }
  f.mesh.quad(f.point(-0.012, 0, 0), f.point(0.012, 0, 0), f.point(0.012, h, 0), f.point(-0.012, h, 0), green)
  f.mesh.tri(
    f.point(0, h * 0.4, 0),
    f.point(-size * 0.8, h * 0.7, size * 0.5),
    f.point(-size * 0.5, h * 0.39, size * 0.5),
    green,
    f.y,
  )
  const point = (angle: number, r: number, y: number) =>
    f.point(Math.cos(angle) * r * size, h + y * size, Math.sin(angle) * r * size)
  for (let i = 0; i < 5; i++) {
    const a = (i * tau) / 5
    f.mesh.quad(
      point(a, 0.12, 0.02),
      point(a + 0.55, 0.74, 0.18),
      point(a, 1, 0.32),
      point(a - 0.55, 0.74, 0.18),
      petals,
    )
  }
  f.mesh.tri(point(0, 0.43, 0.2), point(4.19, 0.43, 0.2), point(2.09, 0.43, 0.2), butter, f.y, 0.35)
}
function tuft(f: Frame, rand: () => number, leaf: V) {
  for (let j = 0; j < 4; j++) {
    const x = (rand() - 0.5) * 0.24,
      z = (rand() - 0.5) * 0.16
    f.mesh.tri(
      f.point(x - 0.031, -0.018, z),
      f.point(x + 0.031, -0.018, z),
      f.point(x * 1.7 + 0.022, 0.06 + rand() * 0.16, z * 1.5),
      mul(leaf, 0.84 + rand() * 0.36),
      f.y,
    )
  }
}
export function verge(f: Frame, seed: number, w: World, p: Paint) {
  const rand = random(seed)
  if (w.biome === 'frost' || w.biome === 'dune') {
    for (let i = 0; i < 4; i++) {
      const s = 0.03 + rand() * 0.12
      f.oval(
        [(rand() - 0.5) * 0.72, 0, (rand() - 0.5) * 0.7],
        [s, s * 0.66, s * 0.82],
        mix(p.rock, p.sand, rand() * 0.68),
      )
    }
    return
  }
  for (let i = 0; i < 4; i++)
    tuft(f.offset([(rand() - 0.5) * 1.1, 0, (rand() - 0.5) * 1.6]), rand, mix(p.leaf, p.grass, 0.55))
  if (w.flowers > 0 && rand() < Math.min(1, w.flowers / 90)) {
    const c = rand() < 0.44 ? cream : rand() < 0.67 ? p.bloom : butter
    for (let i = 0; i < 4; i++)
      bloom(f.offset([(rand() - 0.5) * 0.68, 0, (rand() - 0.5) * 0.7]), 0.17 + rand() * 0.25, c, p.leaf, true)
  }
}
export function path(f: Frame, seed: number, stone: V, sand: V) {
  const rand = random(seed)
  const bed = mix(sand, stone, 0.42)
  f.mesh.quad(
    f.point(-2.66, 0.018, 1),
    f.point(2.66, 0.018, 1),
    f.point(2.66, 0.018, -1),
    f.point(-2.66, 0.018, -1),
    bed,
  )
  for (let j = 0; j < 4; j++) {
    let left = -2.65
    for (let k = 0; k < 8; k++) {
      const right = k === 7 ? 2.65 : Math.min(2.65, left + 0.49 + rand() * 0.42)
      const z = j * 0.4825 - 0.965
      const c = mix(sand, stone, 0.15 + rand() * 0.19)
      const y = 0.023 + rand() * 0.005
      const a = f.point(left + 0.024, y, z + 0.016),
        b = f.point(left + 0.01, y, z + 0.466),
        d = f.point(right - 0.014, y, z + 0.016)
      f.mesh.quad(a, b, f.point(right - 0.012, y, z + 0.47), d, c)
      if (rand() < 0.4) f.mesh.tri(a, b, f.point(left + 0.05, y + 0.001, z + 0.18), mix(c, cream, 0.28), f.y)
      left = right
      if (left >= 2.62) break
    }
  }
}
