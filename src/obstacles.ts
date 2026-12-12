import { cross, dot, len, sub, type V } from './math.ts'
import type { Frame } from './mesh'
import type { Prop, World } from './world'

export type Solid =
  | { center: V; radius: number }
  | { center: V; radius: number; up: V; halfHeight: number; tree: boolean }
  | { center: V; half: V; axis: V; up: V }

export function box(f: Frame, at: V, size: V): Solid {
  return { center: f.point(...at), axis: f.z, up: f.y, half: [size[0] / 2, size[1] / 2, size[2] / 2] }
}

export function post(f: Frame, height: number, radius: number, tree = false): Solid {
  return { center: f.point(0, height / 2, 0), radius, halfHeight: height / 2, up: f.y, tree }
}

// The trunk is solid up to the crown. Cones of needles and leafy lobes are soft.
// The desert's low, woody arms project far enough to obstruct passage.
export function trunk(f: Frame, size: number, biome: World['biome']): Solid[] {
  if (biome !== 'dune') return [post(f, size * 0.66, size * 0.074, true)]
  const parts = [post(f, size, size * 0.165, true)]
  for (const sign of [-1, 1]) {
    const y = 0.44 + sign * 0.1
    parts.push(box(f, [size * sign * 0.21, size * y, 0], [size * 0.37, size * 0.12, size * 0.12]))
    parts.push(post(f.offset([size * sign * 0.33, size * y, 0]), size * 0.26, size * 0.09))
  }
  return parts
}

export function placedSolids({ prop, frame: f }: { prop: Prop; frame: Frame }): Solid[] {
  switch (prop.kind) {
    case 'spring':
      return [] // Trigger on contact with the middle of the cap.
    case 'pine':
      return [post(f, 1.3, 0.19, true)]
    case 'lantern':
      return [post(f, 1.65, 0.11), { center: f.point(0, 1.92, 0), radius: 0.36 }]
    case 'piano':
      return [box(f, [0, 0.7, -0.15], [1.8, 1.4, 0.46]), box(f, [0, 0.79, 0.28], [1.8, 0.14, 0.55])]
    case 'gramophone':
      return [box(f, [0, 0.41, 0], [1, 0.82, 0.88]), { center: f.point(0, 1.49, 0.12), radius: 0.41 }]
    case 'dog':
      return [
        { center: f.point(0, 0.36, 0), radius: 0.39 },
        { center: f.point(0, 0.85, 0.13), radius: 0.38 },
      ]
    case 'hammer':
      return [post(f, 0.65, 0.47), box(f, [-0.7, 0.43, 0], [0.2, 0.86, 0.3])]
  }
}

// Spawn, star and placement checks use the same primitives as the physics world.
export function overlaps(o: Solid, p: V, radius: number) {
  const d = sub(p, o.center)
  if (!('up' in o)) return len(d) < o.radius + radius
  const y = dot(o.up, d)
  if ('half' in o) {
    const x = dot(cross(o.up, o.axis), d),
      z = dot(o.axis, d)
    return (
      Math.hypot(
        Math.max(0, Math.abs(x) - o.half[0]),
        Math.max(0, Math.abs(y) - o.half[1]),
        Math.max(0, Math.abs(z) - o.half[2]),
      ) < radius
    )
  }
  const radial = Math.sqrt(Math.max(0, dot(d, d) - y * y))
  return Math.hypot(Math.max(0, radial - o.radius), Math.max(0, Math.abs(y) - o.halfHeight)) < radius
}
