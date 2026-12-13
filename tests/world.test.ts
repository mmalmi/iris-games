import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { editWorld, generateWorld, parseSynth, parseWorld, type World } from '../src/world.ts'

const home: World = {
  version: 1,
  name: 'Home',
  radius: 1200,
  seed: 777,
  biome: 'meadow',
  gravity: 9.81,
  trees: 25,
  rocks: 12,
  flowers: 20,
  moons: 1,
  landmark: 'cabin',
  sky: 'day',
}

test('snapshots use a stable field order and reject untrusted or oversized values', () => {
  const shuffled = Object.fromEntries(Object.entries(home).reverse())
  assert.equal(JSON.stringify(parseWorld(JSON.stringify(shuffled))), JSON.stringify(home))
  for (const patch of [
    { version: 2 },
    { name: '' },
    { name: 'a\u202Eb' },
    { name: 'x'.repeat(49) },
    { seed: -1 },
    { seed: 4294967296 },
    { trees: 1.5 },
    { trees: 96 },
    { sky: null },
    { rocks: 76 },
    { flowers: 171 },
    { moons: '3' },
    { gravity: 23 },
    { gravity: 1 },
    { biome: 'sea' },
    { landmark: 'castle' },
    { script: 'bad' },
    { sky: undefined },
  ])
    assert.throws(() => parseWorld(JSON.stringify({ ...home, ...patch })))
  for (const value of ['null', '[]', '{', ' '.repeat(2048) + JSON.stringify(home)])
    assert.throws(() => parseWorld(value))
})

test('offline edits compose and keep all other world settings', () => {
  const snowy = editWorld(home, 'A snowy planet with 2 moons, a lighthouse, low gravity and 40 trees')
  assert.deepEqual(snowy, {
    ...home,
    biome: 'frost',
    moons: 2,
    landmark: 'lighthouse',
    gravity: 4,
    trees: 40,
  })
  assert.deepEqual(editWorld(snowy, 'Remove trees, no lighthouse, add 3 rocks'), {
    ...snowy,
    trees: 0,
    landmark: 'none',
    rocks: 15,
  })
  assert.deepEqual(editWorld(home, 'Name it "Fire and Ice", give it three moons at sunset'), {
    ...home,
    name: 'Fire and Ice',
    moons: 3,
    sky: 'sunset',
  })
  assert.deepEqual(editWorld(home, 'Name it Midnight'), { ...home, name: 'Midnight' })
  assert.deepEqual(editWorld(home, 'Set gravity to 3.5, 800 flowers, 20 moons and a windmill'), {
    ...home,
    gravity: 3.5,
    flowers: 170,
    moons: 3,
    landmark: 'windmill',
  })
  assert.deepEqual(editWorld(home, 'Remove all the rocks and trees, add more moons, set seed to 413'), {
    ...home,
    rocks: 0,
    trees: 0,
    moons: 2,
    seed: 413,
  })
  assert.throws(() => editWorld(home, 'send a postcard'))
  assert.throws(() => editWorld(home, 'x'.repeat(601)))
})

const controller = new AbortController()
const config = { endpoint: 'http://localhost:11434/v1', model: 'test', key: 'dummy' }
const completion = (content: string) => Response.json({ choices: [{ message: { content } }] })

test('explicit model editing sends just the world and prompt with scoped request options', async (t) => {
  const fetcher = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(String(url), 'http://localhost:11434/v1/chat/completions')
    assert.equal(init.redirect, 'error')
    assert.equal(init.credentials, 'omit')
    assert.equal(init.signal, controller.signal)
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer dummy')
    const body = JSON.parse(String(init.body))
    assert.equal(body.model, 'test')
    assert.deepEqual(JSON.parse(body.messages[1].content), { world: home, prompt: 'make it sandy' })
    return completion('{"biome":"dune"}')
  })
  assert.deepEqual(await generateWorld(home, 'make it sandy', config, controller.signal), {
    ...home,
    biome: 'dune',
  })
  assert.equal(fetcher.mock.calls.length, 1)
})

test('model endpoint and response checks fail closed', async (t) => {
  const fetcher = t.mock.method(globalThis, 'fetch', async () => completion('{"moons":400}'))
  for (const endpoint of ['http://models.invalid', 'https://a:b@models.invalid', 'file:///example']) {
    await assert.rejects(generateWorld(home, 'hi', { ...config, endpoint }, controller.signal))
  }
  assert.equal(fetcher.mock.calls.length, 0)
  await assert.rejects(generateWorld(home, 'hi', config, controller.signal), /moons/)
  fetcher.mock.mockImplementation(async () => new Response(' '.repeat(65536)))
  await assert.rejects(generateWorld(home, 'hi', config, controller.signal), /large/)
})

test('placed objects are stable on remix and have bounded, unique, inert data', () => {
  const prop = { id: 1, kind: 'spring', at: [10000000, 0, 0] }
  const place = (props: unknown) => parseWorld(JSON.stringify({ ...home, props }))
  const changed = editWorld(place([prop]), 'snowy with 3 moons')
  assert.deepEqual(changed.props, [prop])
  for (const props of [
    [prop, prop],
    [{ ...prop, kind: 'script' }],
    [{ ...prop, at: [0, 0, 0] }],
    [{ ...prop, url: 'x' }],
    Array.from({ length: 17 }, (_, id) => ({ ...prop, id: id + 1 })),
  ]) {
    assert.throws(() => place(props))
  }
})

test('object sounds are optional, local-only presets with a stable serialized order', () => {
  const prop = { id: 1, kind: 'pine', at: [10000000, 0, 0] }
  const bytes = (item: unknown) => JSON.stringify({ ...home, props: [item] })
  const legacy = bytes(prop)
  assert.equal(JSON.stringify(parseWorld(legacy)), legacy)
  for (const sound of ['wind', 'surf', 'forest', 'mill', 'crystal', 'fire', 'night', 'silent']) {
    const world = parseWorld(bytes({ sound, ...prop }))
    const canonical = bytes({ ...prop, sound })
    assert.equal(JSON.stringify(world), canonical)
    assert.equal(JSON.stringify(parseWorld(canonical)), canonical)
    assert.deepEqual(editWorld(world, 'snowy').props, world.props)
  }
  for (const sound of [null, 1, ['wind'], 'automatic', 'https://example.invalid/surf.mp3', 'script']) {
    assert.throws(() => parseWorld(bytes({ ...prop, sound })))
  }
  assert.throws(() => parseWorld(bytes({ ...prop, sound: 'fire', url: 'bad' })))
})

test('programmable sounds are canonical formulas and cannot carry executable content', () => {
  const sound = { formula: 'sin(t*440*2*pi)' }
  const bytes = (kind: string, value: unknown) =>
    JSON.stringify({ ...home, props: [{ id: 2, kind, at: [10000000, 0, 0], sound: value }] })
  for (const kind of ['piano', 'gramophone', 'dog', 'hammer']) {
    const canonical = bytes(kind, sound)
    const world = parseWorld(canonical)
    assert.equal(JSON.stringify(world), canonical)
    assert.deepEqual(editWorld(world, 'snowy').props, world.props)
  }
  assert.deepEqual(parseSynth(sound), sound)
  for (const value of [
    null,
    [],
    {},
    { formula: 1 },
    { formula: '' },
    { formula: 't'.repeat(221) },
    { formula: 'v + δ' },
    { formula: 't;run()' },
    { ...sound, url: 'https://example.invalid/sound.mp3' },
    { ...sound, code: 'play()' },
    { ...sound, wasm: [0, 97, 115, 109] },
  ]) {
    assert.throws(() => parseSynth(value))
    assert.throws(() => parseWorld(bytes('piano', value)))
  }
})

test('model edits preserve placed objects and cannot assign sounds', async (t) => {
  const world: World = {
    ...home,
    props: [
      { id: 3, kind: 'lantern', at: [0, 0, 10000000], sound: 'fire' },
      { id: 4, kind: 'spring', at: [0, 10000000, 0], sound: { formula: 'sin(t)' } },
    ],
  }
  const fetcher = t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    assert.deepEqual(JSON.parse(body.messages[1].content).world, home)
    return completion('{"sky":"night"}')
  })
  const update = () => generateWorld(world, 'night', config, controller.signal)
  assert.deepEqual(await update(), { ...world, sky: 'night' })
  fetcher.mock.mockImplementation(async () => completion('{"props":[]}'))
  await assert.rejects(update(), /objects/)
  const overwrite = { props: [{ ...world.props![0], sound: 'surf' }] }
  fetcher.mock.mockImplementation(async () => completion(JSON.stringify(overwrite)))
  await assert.rejects(update(), /objects/)
})

test('planet size uses metres for simulation and kilometres in prompts', () => {
  assert.equal(editWorld(home, 'radius 2.5 km').radius, 2500)
  assert.equal(editWorld(home, 'make it 4 km across').radius, 2000)
  assert.throws(() => parseWorld(JSON.stringify({ ...home, radius: 700000 })))
})

test('all starter worlds and links retain exactly the same bytes across visits', async () => {
  const { createHash } = await import('node:crypto')
  const { readFileSync } = await import('node:fs')
  const { parseWorlds } = await import('../src/worlds-spec.ts')
  const { worlds } = parseWorlds(readFileSync('examples/iris-worlds/game.json', 'utf8'))
  assert.equal(
    createHash('sha256').update(JSON.stringify(worlds)).digest('hex'),
    '1b407b802d09dc9e5e87e1bf704a62ec34f3d854f58d857e4301daf2c70eafdb',
  )
  for (const w of worlds) {
    const bytes = JSON.stringify(w)
    assert.equal(bytes, JSON.stringify(parseWorld(bytes)))
  }
})
