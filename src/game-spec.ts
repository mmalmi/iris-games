export const gameLimits = {
  'world.json': 2048,
  'game.json': 512,
  'physics.wasm': 2 * 1024 * 1024,
  'rules.wasm': 256 * 1024,
} as const

// A game describes its objective and win condition. Its program has a fixed
// numeric ABI and cannot add permissions, endpoints or executable JS.
export type GameSpec = { version: 1; objective: string; goal: number; targets?: [number, number][] }

export function parseGame(json: string): GameSpec {
  if (new TextEncoder().encode(json).length > gameLimits['game.json'])
    throw Error('Game description too large.')
  const spec = JSON.parse(json)
  if (
    !spec ||
    spec.version !== 1 ||
    Object.keys(spec).some((k) => !['version', 'objective', 'goal', 'targets'].includes(k)) ||
    typeof spec.objective !== 'string' ||
    !spec.objective.trim() ||
    spec.objective.length > 100 ||
    /[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(spec.objective) ||
    !Number.isSafeInteger(spec.goal) ||
    spec.goal < 1 ||
    spec.goal > 999999
  ) {
    throw Error('Use game version 1, a short objective and a goal of 1–999999 points.')
  }
  const game: GameSpec = { version: 1, objective: spec.objective.trim(), goal: spec.goal }
  if (spec.targets !== undefined) {
    if (
      !Array.isArray(spec.targets) ||
      spec.targets.length > 24 ||
      spec.targets.some(
        (pair: unknown) =>
          !Array.isArray(pair) ||
          pair.length !== 2 ||
          pair.some((v) => !Number.isFinite(v) || Math.abs(v) > 40),
      )
    )
      throw Error('Use up to 24 targets with east and north offsets within 40 metres.')
    game.targets = spec.targets
  }
  return game
}
