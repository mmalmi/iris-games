import { parseWorld, type World } from './world.ts'
import { rgb, norm, add, mul, mix, dot, clamp, type V } from './math.ts'
// Deliberately exaggerated scale for orbital models. Surface units are metres.
export const mapRadius = 34
export const worlds: World[] = [
  {
    version: 1,
    radius: 1200,
    name: 'Mossfall',
    seed: 42,
    biome: 'meadow',
    gravity: 9.81,
    trees: 82,
    rocks: 36,
    flowers: 155,
    moons: 2,
    landmark: 'windmill',
    sky: 'day',
  },
  {
    version: 1,
    radius: 1650,
    name: 'Saffron',
    seed: 535,
    biome: 'dune',
    gravity: 5,
    trees: 35,
    rocks: 67,
    flowers: 89,
    moons: 1,
    landmark: 'crystals',
    sky: 'sunset',
  },
  {
    version: 1,
    radius: 900,
    name: 'Frostveil',
    seed: 72,
    biome: 'frost',
    gravity: 12,
    trees: 85,
    rocks: 35,
    flowers: 22,
    moons: 3,
    landmark: 'cabin',
    sky: 'day',
  },
  {
    version: 1,
    radius: 1200,
    name: 'Amethyst',
    seed: 784,
    biome: 'twilight',
    gravity: 3,
    trees: 44,
    rocks: 38,
    flowers: 126,
    moons: 2,
    landmark: 'crystals',
    sky: 'night',
  },
  {
    version: 1,
    radius: 2100,
    name: 'Cinder',
    seed: 255,
    biome: 'ember',
    gravity: 14,
    trees: 16,
    rocks: 74,
    flowers: 57,
    moons: 1,
    landmark: 'cabin',
    sky: 'sunset',
  },
  {
    version: 1,
    radius: 2500,
    name: 'Driftwater',
    seed: 187,
    biome: 'lagoon',
    gravity: 7,
    trees: 67,
    rocks: 23,
    flowers: 75,
    moons: 3,
    landmark: 'lighthouse',
    sky: 'day',
  },
].map((w) => parseWorld(JSON.stringify(w)))
const paints = {
  meadow: [
    '#1263c6',
    '#00bdde',
    '#77edda',
    '#ffe296',
    '#91d852',
    '#4ec775',
    '#137967',
    '#3dc68a',
    '#8e91ac',
    '#ff624a',
    '#77ebff',
  ],
  dune: [
    '#944331',
    '#eb7c36',
    '#ffc963',
    '#fbdf97',
    '#f9b561',
    '#eb8948',
    '#577746',
    '#a8b053',
    '#bb5841',
    '#24ddca',
    '#ffb573',
  ],
  frost: [
    '#2831a2',
    '#3f9ce0',
    '#8cedfa',
    '#c8efff',
    '#f4f6ff',
    '#a2d4ef',
    '#195c85',
    '#52a4ae',
    '#798db0',
    '#ef4137',
    '#9dd6ff',
  ],
  twilight: [
    '#35167f',
    '#8734c7',
    '#ea7dda',
    '#ffc8e6',
    '#efa7ed',
    '#9d77ee',
    '#6050bc',
    '#ee78de',
    '#8765b5',
    '#62ffeb',
    '#dc91ff',
  ],
  ember: [
    '#a32e48',
    '#ff5439',
    '#ffb62b',
    '#ffcf69',
    '#a75855',
    '#713944',
    '#482c57',
    '#fc6554',
    '#503a55',
    '#ffdc4a',
    '#fa6551',
  ],
  lagoon: [
    '#0063bb',
    '#13caca',
    '#58efc5',
    '#fdf0be',
    '#b3dc61',
    '#52c98a',
    '#198565',
    '#86de43',
    '#7e8298',
    '#f56267',
    '#67ffe4',
  ],
}
export function palette(w: World) {
  const [ocean, surf, shore, sand, grass, hill, leaf, bud, rock, bloom, air] = paints[w.biome].map(rgb)
  return { ocean, surf, shore, sand, grass, hill, leaf, bud, rock, bloom, air }
}
export const mill = norm([0.13, 0.53, 1])
export const start = norm([0, 0.055, 1])
export const starSites: V[] = [
  [-0.01, 0.213, 1],
  [-0.13, 0.45, 1],
  [-0.39, 0.74, 1],
  [-0.76, 1, 1],
  [-1.16, 1.4, 0.67],
].map((p) => norm(p as V))
// Continuous in direction, including across cube faces and poles.
export function elevation([x, y, z]: V, w: World) {
  const k = (w.seed % 1381) * 0.17 - 7.14
  const shore =
    0.38 * Math.sin(6 * x + 3 * z + k) +
    0.34 * Math.sin(8 * y - 5 * x + k) +
    0.35 * Math.cos(8 * z + 3 * y - k)
  const detail =
    0.15 * Math.sin(x * 16 - y * 8 + k) * Math.cos(14 * z + 6 * y) +
    0.055 * Math.cos(x * 32 + y * 27 - z * 20)
  const coast = shore + detail + (w.biome === 'lagoon' ? -0.22 : 0.02)
  return Math.max(coast, 0.55 - 2.6 * (1 - dot([x, y, z], mill)) * 4, 0.21 - (1 - dot([x, y, z], start)) * 10)
}
export function landColor(h: number, p: ReturnType<typeof palette>) {
  if (h < -0.12) return mix(p.ocean, p.surf, clamp(1.25 + h * 1.7))
  if (h < -0.045) return p.shore
  if (h < 0.05) return p.sand
  return mix(p.grass, p.hill, clamp(h - 0.1))
}
export function mini(world: World) {
  const c = document.createElement('canvas'),
    s = (c.width = c.height = 96),
    ctx = c.getContext('2d')!,
    im = ctx.createImageData(s, s),
    p = palette(world)
  for (let row = 0; row < s; row++)
    for (let col = 0; col < s; col++) {
      const x = ((col - s / 2) * 2) / s,
        y = ((s / 2 - row) * 2) / s,
        z = Math.sqrt(1 - x * x - y * y)
      if (!Number.isFinite(z)) continue
      const n: V = [x, y, z],
        d = clamp(dot(n, [-0.54, 0.55, 0.63]))
      const color = add(
        mul(landColor(elevation(n, world), p), 0.46 + 0.72 * d),
        mul(p.air, 0.21 * Math.pow(1 - z, 3)),
      )
      im.data.set([...color.map((c) => 255 * c), 255], (row * s + col) * 4)
    }
  ctx.putImageData(im, 0, 0)
  return c.toDataURL()
}
