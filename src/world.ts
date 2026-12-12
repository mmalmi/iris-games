import { compileSynth } from './synth.ts'

const biomes = ['meadow', 'dune', 'frost', 'twilight', 'ember', 'lagoon'] as const
const skies = ['day', 'sunset', 'night'] as const
const landmarks = ['lighthouse', 'windmill', 'cabin', 'crystals', 'none'] as const
const limits = { trees: 95, rocks: 75, flowers: 170, moons: 3 }

const kinds = ['spring', 'pine', 'lantern', 'piano', 'gramophone', 'dog', 'hammer'] as const
export const sounds = ['wind', 'surf', 'forest', 'mill', 'crystal', 'fire', 'night', 'silent'] as const
export type SoundId = (typeof sounds)[number]
export type Synth = { formula: string }

export function parseSynth(value: unknown): Synth {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== 1 ||
    !Object.hasOwn(value, 'formula')
  )
    throw new Error('A programmable sound needs a single formula.')
  const { formula } = value as Record<string, unknown>
  if (typeof formula !== 'string') throw new Error('Expected a sound formula.')
  compileSynth(formula)
  return { formula }
}

export type Item = {
  kind: (typeof kinds)[number]
  sound?: SoundId | Synth
}
export type Prop = Item & { id: number; at: [number, number, number] }

export function parseItem(value: unknown): Item {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid item.')
  const { kind, sound } = value as Record<string, unknown>
  const item: Item = { kind: choice('object', kind, kinds) }
  if (sound !== undefined)
    item.sound = typeof sound === 'string' ? choice('sound', sound, sounds) : parseSynth(sound)
  if (Object.keys(value).length !== Object.keys(item).length) throw new Error('Unknown object field.')
  return item
}

function props(value: unknown): Prop[] {
  if (!Array.isArray(value) || value.length > 16)
    throw new Error('You can place up to 16 objects per planet.')
  const ids = new Set<number>()
  return value.map((item) => {
    if (!item || !Array.isArray(item.at) || item.at.length !== 3) throw new Error('Invalid object.')
    const id = bounded('object ID', item.id, 65535, 1)
    if (ids.has(id)) throw new Error('Duplicate object.')
    ids.add(id)
    const at = item.at.map((x: unknown) => bounded('position', x, 10000000, -10000000)) as Prop['at']
    if (Math.abs(Math.hypot(...at) - 10000000) > 1) throw new Error('Place the object on the surface.')
    const { id: _id, at: _at, ...fields } = item
    const { kind, sound } = parseItem(fields)
    const prop: Prop = { id, kind, at }
    // Omission means automatic sound and preserves the exact bytes of older links.
    if (sound !== undefined) prop.sound = sound
    return prop
  })
}

export type World = {
  props?: Prop[]
  version: 1
  name: string
  radius: number
  seed: number
  biome: (typeof biomes)[number]
  gravity: number
  trees: number
  rocks: number
  flowers: number
  moons: number
  landmark: (typeof landmarks)[number]
  sky: (typeof skies)[number]
}

function choice<T extends string>(field: string, value: unknown, options: readonly T[]): T {
  const match = options.find((option) => option === value)
  if (!match) throw new Error(`Invalid ${field}. Choose ${options.join(', ')}.`)
  return match
}

function bounded(field: string, value: unknown, max: number, min = 0): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < min ||
    value > max ||
    (field !== 'gravity' && !Number.isInteger(value))
  ) {
    throw new Error(`Invalid ${field}. Use ${min} to ${max}.`)
  }
  return value
}

function decode(json: string): Record<string, unknown> {
  if (json.length > 2048 || new TextEncoder().encode(json).length > 2048)
    throw new Error('World description too large.')
  let data: unknown
  try {
    data = JSON.parse(json)
  } catch {
    throw new Error('Invalid world JSON.')
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Expected a world object.')
  return data as Record<string, unknown>
}

// Use one field order for hand edits, generated worlds and incoming share links.
export function parseWorld(json: string): World {
  const w = decode(json)
  if (w.version !== 1) throw new Error('Unsupported world version.')
  if (
    typeof w.name !== 'string' ||
    !w.name.trim() ||
    w.name.trim().length > 48 ||
    /[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(w.name)
  ) {
    throw new Error('Use a world name of 1–48 characters.')
  }
  const world: World = {
    version: 1,
    name: w.name.trim(),
    radius: bounded('radius', w.radius, 4000, 500),
    seed: bounded('seed', w.seed, 0xffffffff),
    biome: choice('biome', w.biome, biomes),
    gravity: bounded('gravity', w.gravity, 22, 2),
    trees: bounded('trees', w.trees, limits.trees),
    rocks: bounded('rocks', w.rocks, limits.rocks),
    flowers: bounded('flowers', w.flowers, limits.flowers),
    moons: bounded('moons', w.moons, limits.moons),
    landmark: choice('landmark', w.landmark, landmarks),
    sky: choice('sky', w.sky, skies),
  }
  if (w.props !== undefined) world.props = props(w.props)
  if (Object.keys(w).length !== Object.keys(world).length) throw new Error('Unknown world field.')
  return world
}

function instruction(prompt: string) {
  if (!prompt.trim() || prompt.length > 600) throw new Error('Use a prompt of 1–600 characters.')
  return prompt.trim()
}

// Offline editing deliberately recognizes only a small vocabulary. Never infer
// a new seed or reset an existing field just because a prompt omits it.
export function editWorld(base: World, prompt: string): World {
  const edit: Partial<World> = {}
  const text = instruction(prompt)
    .replace(
      /\b(?:name it|call it|named|called|name (?:the |this )?(?:world|planet))\s+(?:["“]([^"”]+)["”]|([^,.!\n]+))/i,
      (_, quoted, plain) => {
        edit.name = quoted ?? plain
        return ''
      },
    )
    .toLowerCase()
    .replace(/\s+/g, ' ')

  if (/\b(snow\w*|ice|icy|frost\w*|frozen|winter|arctic|glacier)\b/.test(text)) edit.biome = 'frost'
  else if (/\b(dunes?|desert|sandy?|sahara)\b/.test(text)) edit.biome = 'dune'
  else if (/\b(ember\w*|fire|lava|volcan\w*|magma)\b/.test(text)) edit.biome = 'ember'
  else if (/\b(lagoon|ocean|tropical|islands?|beach|water)\b/.test(text)) edit.biome = 'lagoon'
  else if (/\b(twilight|purple|violet|alien|mystic\w*)\b/.test(text)) edit.biome = 'twilight'
  else if (/\b(meadow|grass\w*|green|lush|spring)\b/.test(text)) edit.biome = 'meadow'

  if (/\b(sunset|sunrise|dusk|dawn|evening|golden hour)\b/.test(text)) edit.sky = 'sunset'
  else if (/\b(night\w*|midnight|starry|moonlit|dark sky)\b/.test(text)) edit.sky = 'night'
  else if (/\b(day|daytime|noon|morning|sunny|blue sky)\b/.test(text)) edit.sky = 'day'

  const landmark = text.match(/\b(lighthouse|windmill|cabin|crystals?|cottage|house|beacon|mill)\b/)
  if (
    /\b(no|remove|clear|without) (?:the )?(?:landmarks?|buildings?|lighthouse|windmill|cabin|crystals?)\b/.test(
      text,
    )
  )
    edit.landmark = 'none'
  else if (landmark) {
    const aliases: Record<string, World['landmark']> = {
      cottage: 'cabin',
      house: 'cabin',
      beacon: 'lighthouse',
      mill: 'windmill',
      crystal: 'crystals',
    }
    edit.landmark = aliases[landmark[0]] ?? choice('landmark', landmark[0], landmarks)
  }

  const size =
    text.match(/\b(radius|diameter|size) (?:of |to )?(\d+(?:\.\d+)?)\s*(km|kilome\w*|m)?/) ??
    text.match(/\b()(\d+(?:\.\d+)?)\s*(km|kilome\w*) (?:wide|across|diameter)/)
  if (size)
    edit.radius = Math.max(
      500,
      Math.min(
        4000,
        Math.round(
          (Number(size[2]) * (size[3]?.startsWith('k') ? 1000 : 1)) / (size[1] === 'radius' ? 1 : 2),
        ),
      ),
    )
  else if (/\b(bigger|larger|huge)\b/.test(text)) edit.radius = Math.min(4000, base.radius * 2)
  else if (/\b(smaller|tiny)\b/.test(text)) edit.radius = Math.max(500, Math.round(base.radius / 2))
  const seed = text.match(/\bseed (?:to )?(\d+)\b/)
  if (seed) edit.seed = Number(seed[1])
  const gravity =
    text.match(/\bgravity (?:of |to )?(\d+(?:\.\d+)?)\b/) ?? text.match(/\b(\d+(?:\.\d+)?) gravity\b/)
  if (gravity) edit.gravity = Math.min(22, Math.max(2, Number(gravity[1])))
  else if (/\b(zero|lunar|moon)[ -]gravity\b/.test(text)) edit.gravity = 2
  else if (/\b(low|light|weak)[ -]gravity\b/.test(text)) edit.gravity = 4
  else if (/\b(high|heavy|strong)[ -]gravity\b/.test(text)) edit.gravity = 16
  else if (/\b(earth|normal)[ -]gravity\b/.test(text)) edit.gravity = 9.81

  const counts = text
    .replace(/\b(remove|clear|without|no) (?:all )?(?:the )?/g, 'remove ')
    .replace(/\badd more /g, 'more ')
    .replace(/\bremove (trees|rocks|flowers|moons) (?:and|or) /g, 'remove $1 remove ')
    .replace(/\b(trees|rocks|flowers|moons) to (\d+)\b/g, '$2 $1')
    .replace(/\b(zero|one|two|three|four|five|six|seven|eight|nine|ten)\b/g, (word) =>
      String('zero one two three four five six seven eight nine ten'.split(' ').indexOf(word)),
    )
  if (/\bforest\w*\b/.test(text)) edit.trees = 75
  if (/\brocky\b/.test(text)) edit.rocks = 60
  for (const key of Object.keys(limits) as Array<keyof typeof limits>) {
    const noun = key.slice(0, -1) + 's?'
    const command = counts.match(
      new RegExp(`\\b(?:(add|remove) )?(\\d+|remove|more|fewer|many|lots of|a few|a|add) ${noun}\\b`),
    )
    if (!command) continue
    const [, action, amount] = command
    const step = Math.ceil(limits[key] / 6)
    const quantities: Record<string, number> = {
      a: 1,
      remove: 0,
      many: limits[key],
      'lots of': limits[key],
      'a few': step,
      more: base[key] + step,
      add: base[key] + step,
      fewer: base[key] - step,
    }
    let n = quantities[amount] ?? Number(amount)
    if (action) n = base[key] + (action === 'add' ? n : -n)
    edit[key] = Math.min(limits[key], Math.max(0, n))
  }
  if (!Object.keys(edit).length)
    throw new Error('Try a biome, sky, landmark, gravity or a count like “30 trees”.')
  return parseWorld(JSON.stringify({ ...base, ...edit }))
}

function chatEndpoint(endpoint: string): URL {
  const url = new URL(endpoint)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (
    url.username ||
    url.password ||
    url.hash ||
    !(url.protocol === 'https:' || (local && url.protocol === 'http:'))
  ) {
    throw new Error('Use HTTPS or a local model endpoint.')
  }
  const path = url.pathname.replace(/\/+$/, '')
  url.pathname = path.endsWith('/chat/completions') ? path : (path || '/v1') + '/chat/completions'
  return url
}

const editor = `Edit a tiny 3D planet. Return ONLY a JSON object with the fields to change.
Never include code or prose. Keep all unrequested properties, especially the seed, unchanged.
Allowed fields: name (1–48 characters), radius (integer metres 500–4000), seed (uint32), biome (${biomes.join('|')}),
sky (${skies.join('|')}), landmark (${landmarks.join('|')}), gravity (2–22 m/s²),
and integers (vegetation and rock densities or moon count) between zero and these maximums: ${JSON.stringify(limits)}.
Approximate requests creatively using only these fields.`

async function modelReply(response: Response): Promise<string> {
  if (!response.ok || !response.body) throw new Error(`Model request failed (HTTP ${response.status}).`)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0,
    text = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if ((bytes += value.byteLength) > 32768) {
      await reader.cancel()
      throw new Error('Model response too large.')
    }
    text += decoder.decode(value, { stream: true })
  }
  let content: unknown
  try {
    content = JSON.parse(text + decoder.decode())?.choices?.[0]?.message?.content
  } catch {
    /* handled below */
  }
  if (typeof content !== 'string') throw new Error('Expected a chat completion with JSON content.')
  return content
}

export async function generateWorld(
  base: World,
  prompt: string,
  config: { endpoint: string; model: string; key?: string },
  signal: AbortSignal,
): Promise<World> {
  if (!config.model.trim()) throw new Error('Enter a model name.')
  const world = parseWorld(JSON.stringify(base))
  const { props: _placements, ...editable } = world
  const response = await fetch(chatEndpoint(config.endpoint), {
    method: 'POST',
    signal,
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    headers: {
      'Content-Type': 'application/json',
      ...(config.key?.trim() ? { Authorization: `Bearer ${config.key.trim()}` } : {}),
    },
    body: JSON.stringify({
      model: config.model.trim(),
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: editor },
        { role: 'user', content: JSON.stringify({ world: editable, prompt: instruction(prompt) }) },
      ],
    }),
  })
  const patch = decode(await modelReply(response))
  if (!Object.keys(patch).length) throw new Error('The model returned no changes.')
  if (Object.hasOwn(patch, 'props')) throw new Error('Model edits cannot replace placed objects.')
  return parseWorld(JSON.stringify({ ...world, ...patch }))
}
