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
  const shade = mul(leaf, 0.43)
  for (let j = 0; j < 8; j++) {
    const a = rand() * tau,
      x = Math.cos(a),
      z = Math.sin(a)
    const width = 0.009 + rand() * 0.009,
      radius = rand() * 0.116
    const left = f.point(x * radius - z * width, -0.011, z * radius + x * width)
    const right = f.point(x * radius + z * width, -0.011, z * radius - x * width)
    const reach = radius + 0.013 + rand() * 0.075
    const tip = f.point(x * reach + 0.02, 0.05 + rand() * 0.15, z * reach)
    const sunlit = mul(leaf, 1.02 + rand() * 0.47)
    f.mesh.data.push(
      ...left,
      ...f.y,
      ...shade,
      13,
      ...right,
      ...f.y,
      ...shade,
      13,
      ...tip,
      ...f.y,
      ...sunlit,
      13.25,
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
  for (let i = 0; i < 22; i++)
    tuft(f.offset([(rand() - 0.5) * 1.7, 0, (rand() - 0.5) * 2]), rand, mix(p.leaf, p.grass, 0.63))
  if (w.flowers > 0 && rand() < Math.min(1, w.flowers / 90)) {
    const c = rand() < 0.44 ? cream : rand() < 0.67 ? p.bloom : butter
    for (let i = 0; i < 4; i++)
      bloom(f.offset([(rand() - 0.5) * 0.68, 0, (rand() - 0.5) * 0.7]), 0.17 + rand() * 0.25, c, p.leaf, true)
  }
}
// Each segment meets the next on a shared edge. The stone pattern is
// projected from the town origin, independently of segment orientation.
export function path(f: Frame, stone: V, sand: V) {
  f.mesh.material(9, () =>
    f.mesh.quad(
      f.point(-2.66, 0.022, 0.965),
      f.point(2.66, 0.022, 0.965),
      f.point(2.66, 0.022, -0.965),
      f.point(-2.66, 0.022, -0.965),
      mix(sand, stone, 0.42),
    ),
  )
}
