import { elevation } from './catalog.ts'
import { clamp, cross, dot, len, mul, norm, sub, type V } from './math.ts'
import type { Prop, SoundId, World } from './world.ts'

type Source = { gain: number; pan: number }
export type Trigger = { id: number; start: number; rate: number }
export type SynthSource = Source & {
  formula: string
  id: number
  distance: number
  speed: number
  trigger?: Trigger
}
export type SoundMix = Partial<Record<Exclude<SoundId, 'silent'>, Source>> & { synth?: SynthSource }
type Placed = { prop: Prop; frame: { p: V }; unlit?: boolean }
type Town = { n: V; landmark: World['landmark'] }

// Four notes in a repeating arpeggio. The envelope goes to zero at note changes.
export const record = '0.75*sin(2*pi*t*(330+55*floor(4*(t/2-floor(t/2)))))*sin(2*pi*t)*sin(2*pi*t)'
const automatic: Partial<Record<Prop['kind'], Prop['sound']>> = {
  pine: 'forest',
  lantern: 'fire',
  spring: 'crystal',
  gramophone: { formula: record },
}
const falloff = (distance: number, radius: number) => clamp(1 - distance / radius) ** 2

// One voice per texture, plus the nearest custom synth. Never sum arbitrarily
// many copies when a builder puts several sound sources next to each other.
export function ambience(
  world: World,
  pos: V,
  heading: V,
  speed: number,
  grove: number,
  towns: Town[],
  objects: Placed[],
  playing?: number,
  trigger?: Trigger,
) {
  const up = norm(pos),
    right = cross(heading, up)
  const h = elevation(up, world)
  const altitude = len(pos) - world.radius
  const mix: SoundMix = { wind: { gain: clamp(0.35 + altitude / 32), pan: 0 } }
  const layer = (id: Exclude<SoundId, 'silent'>, gain: number, pan = 0) => {
    if (gain > 0.01 && gain > (mix[id]?.gain ?? 0)) mix[id] = { gain, pan }
  }
  layer('surf', clamp((0.115 - h) * 6) * (0.32 + 0.68 * clamp(1 - Math.abs(h + 0.06) * 2)))
  layer(world.sky === 'night' ? 'night' : 'forest', grove)
  if (world.sky === 'night') layer('night', 0.28)
  for (const town of towns) {
    const delta = sub(mul(town.n, world.radius), pos)
    const source =
      town.landmark === 'windmill'
        ? 'mill'
        : town.landmark === 'crystals'
          ? 'crystal'
          : town.landmark === 'cabin'
            ? 'fire'
            : undefined
    if (source) layer(source, falloff(len(delta), 65), dot(right, norm(delta)))
  }
  for (const { prop, frame, unlit } of objects) {
    if (unlit) continue
    const delta = sub(frame.p, pos),
      distance = len(delta)
    if (distance > 24 || (prop.kind === 'gramophone' && playing !== prop.id)) continue
    const source = prop.sound ?? automatic[prop.kind]
    if (!source || source === 'silent') continue
    const pan = clamp(dot(right, norm(delta)), -1, 1)
    const gain = falloff(distance, 24)
    if (typeof source === 'string') layer(source, gain, pan)
    else {
      const synth = { formula: source.formula, id: prop.id, distance, speed, gain, pan }
      if (prop.kind === 'dog' || prop.kind === 'hammer' || prop.kind === 'piano') {
        if (trigger?.id === prop.id) mix.synth = { ...synth, trigger }
      } else if (!mix.synth?.trigger && gain > Math.max(0.01, mix.synth?.gain ?? 0)) mix.synth = synth
    }
  }
  return mix
}
