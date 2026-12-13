// The package controls a single timing game. All drawing, input and sound
// remain in the host, with no executable code or URLs in the description.
export type PondSpec = {
  version: 1
  engine: 'pond-v1'
  title: string
  objective: string
  jumpSeconds: number
  landingWindow: number
  perfectWindow: number
  points: number
  perfectPoints: number
  rampRows: number
  speed: number
  speedGain: number
  shrink: number
  pattern: { kind: 'pad' | 'log'; radius: number }[]
  water: string[]
  scarf: string[]
}

function label(value: unknown, length: number) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > length ||
    /[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(value)
  )
    throw Error('Use a short title and objective.')
  return value.trim()
}

function range(value: number, min: number, max: number, integer = false) {
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value)))
    throw Error('Invalid Pond game settings.')
  return value
}

function palette(value: unknown, length: number): string[] {
  if (
    !Array.isArray(value) ||
    value.length !== length ||
    value.some((color) => typeof color !== 'string' || !/^#[a-fA-F0-9]{6}$/.test(color))
  )
    throw Error('Use hex colors like #fc7037.')
  return value
}

export function parsePond(text: string): PondSpec {
  if (text.length > 2048 || new TextEncoder().encode(text).length > 2048)
    throw Error('Game description too large.')
  const p = JSON.parse(text)
  if (p?.version !== 1 || p.engine !== 'pond-v1') throw Error('Unsupported Pond game.')
  if (!Array.isArray(p.pattern) || p.pattern.length < 1 || p.pattern.length > 24)
    throw Error('Use a pattern of 1–24 pads and logs.')

  // Keep the landing windows reachable as objects shrink and speed up.
  const spec: PondSpec = {
    version: 1,
    engine: 'pond-v1',
    title: label(p.title, 24),
    objective: label(p.objective, 100),
    jumpSeconds: range(p.jumpSeconds, 0.25, 1),
    landingWindow: range(p.landingWindow, 0.7, 1),
    perfectWindow: range(p.perfectWindow, 0.1, p.landingWindow),
    points: range(p.points, 1, 100, true),
    perfectPoints: range(p.perfectPoints, p.points, 500, true),
    rampRows: range(p.rampRows, 1, 1000, true),
    speed: range(p.speed, 0.6, 3),
    speedGain: range(p.speedGain, 0, 3 - p.speed + Number.EPSILON),
    shrink: range(p.shrink, 0, 0.24),
    pattern: p.pattern.map((step: PondSpec['pattern'][number]) => {
      if ((step?.kind !== 'pad' && step?.kind !== 'log') || Object.keys(step).length !== 2)
        throw Error('Invalid pad or log.')
      return { kind: step.kind, radius: range(step.radius, 0.2 + p.shrink - Number.EPSILON, 0.46) }
    }),
    water: palette(p.water, 5),
    scarf: palette(p.scarf, 3),
  }
  if (Object.keys(p).some((key) => !Object.hasOwn(spec, key))) throw Error('Unknown Pond game setting.')
  return spec
}
