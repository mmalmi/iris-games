import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  bindQuick,
  clothing,
  defaultEquipment,
  hold,
  isWearable,
  outfitFor,
  sameItem,
  stacks,
  stats,
  wear,
} from '../src/equipment.ts'
import {
  readLibrary,
  storeSnapshot,
  place,
  take,
  packFor,
  libraryKey,
  equipmentFor,
  storeEquipment,
} from '../src/inventory.ts'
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

test('v2 backpacks get a wardrobe and quick slots without adding items or changing other profiles', () => {
  const storage = memory()
  const lantern = { kind: 'lantern', sound: 'fire' } as const
  storage.setItem(libraryKey, JSON.stringify({ worlds: [home], packs: { guest: [lantern], pilot: [] } }))
  const before = readLibrary(storage)
  const guest = equipmentFor(before, 'guest')
  assert.deepEqual(guest.quick, [null, lantern, null, null])
  assert.deepEqual(equipmentFor(before, 'pilot').quick, [null, null, null, null])
  const starter = equipmentFor(before, 'new')
  assert.deepEqual(outfitFor(starter), { head: 'hood', torso: 'jacket', feet: 'boots', back: 'pack' })
  assert.deepEqual(starter.quick, [{ kind: 'hammer' }, { kind: 'lantern' }, null, null])
  assert.equal(packFor(before, 'new').length, 2)
  const changed = hold(wear(guest, 'beanie'), lantern)
  storeEquipment(storage, before, 'guest', changed)
  const after = readLibrary(storage)
  assert.deepEqual(after.worlds, [home])
  assert.deepEqual(after.packs, before.packs)
  assert.deepEqual(equipmentFor(after, 'guest'), changed)
  assert.deepEqual(equipmentFor(after, 'pilot'), equipmentFor(before, 'pilot'))
  assert.deepEqual(equipmentFor(before, 'guest'), guest)
})

test('clothing replaces its slot, toggles off to the spacesuit and adjusts traversal', () => {
  const storage = memory(),
    library = readLibrary(storage)
  const pack = packFor(library, 'guest')
  const starter = equipmentFor(library, 'guest')
  const bare = starter.clothes.reduce(wear, starter)
  assert.deepEqual(outfitFor(bare), {})
  assert.deepEqual(stats(pack, bare), {
    weight: 2.4,
    capacity: 12,
    stamina: 100,
    regen: 15,
    sprint: 1.65,
    speed: 1,
    overloaded: false,
  })
  storeEquipment(storage, library, 'guest', bare)
  assert.deepEqual(equipmentFor(readLibrary(storage), 'guest'), bare)
  assert.equal(clothing.length, 8)
  const other = clothing.reduce((e, piece) => wear(e, piece.id), bare)
  assert.deepEqual(outfitFor(other), { head: 'hood', torso: 'coat', feet: 'runners', back: 'cape' })
  assert.equal(stats(pack, other).stamina, 125)
  assert.equal(stats(pack, other).regen, 23)
  assert.ok(stats(pack, other).sprint > stats(pack, starter).sprint)
  assert.equal(stats(pack, starter).capacity, 32)
  assert.equal(stats(pack, wear(bare, 'beanie')).stamina, 110)
  for (const id of [...clothing.map((c) => c.id), 'hammer', 'lantern']) assert.equal(isWearable(id), true)
  for (const id of ['pine', '__proto__', '', null, ['hood'], { id: 'beanie' }])
    assert.equal(isWearable(id), false)
})

test('excess weight prevents sprinting but never prevents picking up objects', () => {
  const storage = memory(),
    library = readLibrary(storage)
  const pack = [...packFor(library, 'guest'), synth, synth]
  storeSnapshot(storage, library, home, 'guest', pack)
  const loaded = readLibrary(storage)
  assert.deepEqual(packFor(loaded, 'guest'), pack)
  const e = equipmentFor(loaded, 'guest')
  const burden = stats(pack, e)
  assert.equal(burden.overloaded, true)
  assert.equal(burden.sprint, 1)
  assert.ok(burden.speed > 0 && burden.speed < 1)
  assert.equal(stats(pack.slice(0, -1), e).overloaded, false)
})

test('stacks and shortcuts match exact variants and retain original indices', () => {
  const ordinary = { kind: 'piano' } as const
  const silent = { kind: 'piano', sound: 'silent' } as const
  const copy = { kind: 'piano', sound: { formula: 'sin(1300*t)' } } as const
  const pack = [ordinary, synth, silent, copy, ordinary]
  assert.deepEqual(stacks(pack), [
    { item: ordinary, indices: [0, 4] },
    { item: synth, indices: [1, 3] },
    { item: silent, indices: [2] },
  ])
  assert.ok(sameItem(synth, copy))
  assert.ok(!sameItem(silent, ordinary))
  const e = bindQuick(bindQuick(defaultEquipment(pack), 0, synth), 1, silent)
  assert.deepEqual(bindQuick(e, 3, copy).quick, [null, silent, null, synth])
  assert.deepEqual(bindQuick(e, 0, null).quick, [null, silent, null, null])
  assert.deepEqual(e.quick, [synth, silent, null, null])
  assert.throws(() => bindQuick(e, 4, silent))
  assert.throws(() => hold(e, synth))
})

test('only dropping the last exact variant clears its hand and shortcut', () => {
  const storage = memory()
  const hammer = { kind: 'hammer', sound: { formula: 'sin(1300*t)' } } as const
  const plain = { kind: 'hammer' } as const
  const pack = [plain, hammer, hammer]
  const before = storeSnapshot(storage, readLibrary(storage), home, 'pilot', pack)
  const e = hold(bindQuick(equipmentFor(before, 'pilot'), 3, hammer), hammer)
  assert.deepEqual(hold(e, hammer), e)
  assert.equal(hold(e).hand, undefined)
  const equipped = storeEquipment(storage, before, 'pilot', e)
  assert.deepEqual(packFor(equipped, 'pilot'), pack)
  const once = storeSnapshot(storage, equipped, place(home, hammer, pos), 'pilot', pack.slice(0, 2))
  assert.deepEqual(equipmentFor(once, 'pilot'), e)
  const twice = storeSnapshot(storage, once, place(once.worlds[0], hammer, pos), 'pilot', [plain])
  assert.deepEqual(twice, readLibrary(storage))
  const after = equipmentFor(twice, 'pilot')
  assert.equal(after.hand, undefined)
  assert.deepEqual(after.quick, [plain, null, null, null])
  assert.deepEqual(packFor(twice, 'pilot'), [plain])
  assert.deepEqual(equipmentFor(storeEquipment(storage, twice, 'pilot', e), 'pilot'), after)
})

test('rejects stale gear and snapshots across legacy and current saves', () => {
  const storage = memory()
  const old = readLibrary(storage),
    gear = equipmentFor(old, 'guest')
  storage.setItem('iris-worlds.saves.v1', JSON.stringify([home]))
  assert.throws(() => storeEquipment(storage, old, 'guest', gear), /changed/)
  const before = readLibrary(storage)
  const current = storeEquipment(storage, before, 'guest', wear(gear, 'cape'))
  assert.throws(() => storeSnapshot(storage, before, home, 'guest', []), /changed/)
  assert.throws(() => storeEquipment(storage, before, 'guest', gear), /changed/)
  assert.throws(
    () =>
      storeEquipment(
        {
          ...storage,
          setItem() {
            throw Error('quota')
          },
        },
        current,
        'guest',
        gear,
      ),
    /quota/,
  )
  assert.deepEqual(equipmentFor(readLibrary(storage), 'guest'), wear(gear, 'cape'))
})

test('invalid equipment cannot inject extra fields, stack bonuses or bind invalid tools', () => {
  const storage = memory()
  const hammer = { kind: 'hammer' }
  const valid = equipmentFor(readLibrary(storage), 'guest')
  for (const patch of [
    { clothes: ['hood', 'beanie'] },
    { clothes: ['unknown'] },
    { hand: synth },
    { extra: true },
    { quick: [] },
    { quick: [hammer, hammer, null, null] },
    { hand: { ...hammer, sound: { formula: 'fetch(t)' } } },
  ]) {
    storage.setItem(
      libraryKey,
      JSON.stringify({ worlds: [], packs: {}, equipment: { guest: { ...valid, ...patch } } }),
    )
    assert.throws(() => readLibrary(storage))
  }
})
