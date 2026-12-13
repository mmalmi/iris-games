import { parseWorld } from './world.ts'

// A collection of starter planets uses the trusted Worlds player. It can
// supply scenery but cannot replace the player, its services or its code.
export function parseWorlds(text: string) {
  if (text.length > 2048 || new TextEncoder().encode(text).length > 2048)
    throw Error('Worlds description too large.')
  const spec = JSON.parse(text)
  if (
    spec?.engine !== 'worlds-v1' ||
    spec.version !== 1 ||
    Object.keys(spec).length !== 5 ||
    !Array.isArray(spec.worlds) ||
    spec.worlds.length < 1 ||
    spec.worlds.length > 6
  )
    throw Error('Expected one to six starter planets.')
  const label = (value: unknown, max: number) => {
    if (
      typeof value !== 'string' ||
      !value.trim() ||
      value.length > max ||
      /[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(value)
    )
      throw Error('Invalid Worlds title or objective.')
    return value.trim()
  }
  const worlds = (spec.worlds as unknown[]).map((w) => parseWorld(JSON.stringify(w)))
  return {
    version: 1,
    engine: 'worlds-v1',
    title: label(spec.title, 48),
    objective: label(spec.objective, 100),
    worlds,
  } as const
}
export type WorldsSpec = ReturnType<typeof parseWorlds>
