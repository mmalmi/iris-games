import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { readLibrary, storeSnapshot, place, take, packFor, libraryKey } from '../src/inventory.ts'
import { parseWorld, type World } from '../src/world.ts'

const home: World = {
  version: 1,
  name: 'Home',
  radius: 1200,
  seed: 777,
  biome: 'meadow',
  gravity: 9.81,
  trees: 50,
  rocks: 12,
  flowers: 20,
  moons: 1,
  landmark: 'windmill',
  sky: 'day',
}
const pos: [number, number, number] = [0, 0, 10000000]
const synth = { kind: 'piano', sound: { formula: 'sin(1300*t)' } } as const
function memory() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value)
    },
  }
}
test('a pickup leaves old snapshots intact and only the active explorer carries the sound', () => {
  const storage = memory()
  const original = place(home, synth, pos)
  storage.setItem('iris-worlds.saves.v1', JSON.stringify([original]))
  const first = readLibrary(storage)
  assert.deepEqual(first.worlds, [original])
  const picked = take(original, original.props![0])
  const pack = [...packFor(first, 'pilot'), picked.item]
  storeSnapshot(storage, first, picked.world, 'pilot', pack)
  const next = readLibrary(storage)
  assert.deepEqual(next.worlds, [picked.world, original])
  assert.deepEqual(packFor(next, 'pilot').at(-1), synth)
  assert.ok(!packFor(next, 'guest').some((item) => item.kind === 'piano'))
  assert.ok(!JSON.stringify(next.worlds[0]).includes('1300'))
  assert.deepEqual(place(home, packFor(next, 'pilot').at(-1)!, pos), original)
  assert.throws(() => take(picked.world, original.props![0]))
})
test('placement finds a free ID and preserves canonical bytes even with reordered IDs', () => {
  const world = parseWorld(
    JSON.stringify({
      ...home,
      props: [
        { ...synth, id: 2, at: pos },
        { kind: 'hammer', id: 1, at: pos },
      ],
    }),
  )
  const placed = place(world, { kind: 'dog' }, pos)
  assert.deepEqual(
    placed.props?.map((p) => p.id),
    [2, 1, 3],
  )
  assert.equal(JSON.stringify(parseWorld(JSON.stringify(placed))), JSON.stringify(placed))
})
test('failed saves and stale tabs cannot consume items or overwrite newer changes', () => {
  const storage = memory(),
    first = readLibrary(storage)
  const before = packFor(first, 'guest')
  const dropped = place(home, before[0], pos)
  assert.throws(
    () =>
      storeSnapshot(
        {
          ...storage,
          setItem() {
            throw Error('quota')
          },
        },
        first,
        dropped,
        'guest',
        before.slice(1),
      ),
    /quota/,
  )
  assert.deepEqual(packFor(first, 'guest'), before)
  storeSnapshot(storage, first, dropped, 'guest', before.slice(1))
  assert.throws(() => storeSnapshot(storage, first, home, 'guest', []), /changed/)
  assert.deepEqual(packFor(readLibrary(storage), 'guest'), before.slice(1))
})
test('stored inventory cannot supply world fields or arbitrary executable content', () => {
  const storage = memory()
  for (const bad of [
    { kind: 'script' },
    { ...synth, script: 'x' },
    { ...synth, sound: { formula: 'fetch(t)' } },
  ]) {
    storage.setItem(libraryKey, JSON.stringify({ worlds: [], packs: { guest: [bad] } }))
    assert.throws(() => readLibrary(storage))
  }
})
