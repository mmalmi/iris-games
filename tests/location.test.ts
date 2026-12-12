import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { locationKey, parseLocation, readLocation, samePose, writeLocation, type SavedLocation } from '../src/location.ts'
import { cross, dot, east, len, norm, type V } from '../src/math.ts'
import { parseWorld, type World } from '../src/world.ts'

const home: World = parseWorld(
  JSON.stringify({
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
    props: [{ id: 1, kind: 'piano', at: [0, 0, 10000000], sound: { formula: 'sin(440*t)' } }],
  }),
)

function memory() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value)
    },
  }
}

test('saved locations preserve double-precision spherical coordinates, canonical worlds and clamp ranges', () => {
  const spot: V = norm([0.312345678901234, -0.543210987654321, 0.778899112233445])
  const heading = cross(spot, east(spot))
  const facing = east(spot)
  const state: SavedLocation = {
    version: 1,
    world: home,
    landed: true,
    flying: true,
    spot,
    heading,
    facing,
    pitch: 0.69,
    zoom: 1.24,
    fragment: '#nhash1abc.def?at=1.2345,6.7890',
  }
  const session = memory(),
    local = memory()
  writeLocation(session, local, state)

  const fromTab = readLocation(session, local, state.fragment)
  assert.ok(fromTab)
  assert.equal(JSON.stringify(fromTab.world), JSON.stringify(home))
  assert.equal(fromTab.landed, true)
  assert.equal(fromTab.flying, true)
  assert.equal(fromTab.fragment, state.fragment)
  assert.ok(Math.abs(dot(fromTab.spot!, spot) - 1) < 1e-15)
  assert.ok(Math.abs(dot(fromTab.heading!, spot)) < 1e-14)
  assert.ok(Math.abs(dot(fromTab.heading!, heading) - 1) < 1e-14)
  assert.ok(Math.abs(dot(fromTab.facing!, facing) - 1) < 1e-14)
  assert.equal(fromTab.pitch, 0.69)
  assert.equal(fromTab.zoom, 1.24)

  // Local storage omits the tab-specific fragment so a new tab opening "/" restores the planet and spot.
  const fromLocal = readLocation(memory(), local, '')
  assert.ok(fromLocal)
  assert.equal(fromLocal.fragment, undefined)
  assert.equal(JSON.stringify(fromLocal.world), JSON.stringify(home))
  assert.ok(Math.abs(dot(fromLocal.spot!, spot) - 1) < 1e-15)

  // Clamping out-of-range camera pitch and zoom keeps restored views valid.
  const clamped = parseLocation(
    JSON.stringify({ version: 1, world: home, landed: true, spot, pitch: -5, zoom: 9 }),
  )
  assert.equal(clamped.pitch, -0.18)
  assert.equal(clamped.zoom, 1.52)
})

test('shared links in fresh tabs are never overridden by local storage, while same-tab reloads restore', () => {
  const spot: V = norm([0.2, 0.8, 0.56])
  const fragment = '#nhash1shared.block?at=10.0000,20.0000'
  const session = memory(),
    local = memory()
  writeLocation(session, local, { version: 1, world: home, landed: true, spot, fragment })

  // A new tab opening the shared link has empty sessionStorage and must start fresh.
  assert.equal(readLocation(memory(), local, fragment), undefined)
  // Changing the URL fragment in the same tab must also start fresh.
  assert.equal(readLocation(session, local, '#nhash1other.block'), undefined)
  // Reloading the same tab with the same fragment restores the player's spot.
  assert.deepEqual(readLocation(session, local, fragment)?.spot, spot)

  // Two tabs on "/" keep independent spots via sessionStorage.
  const tabA = memory(),
    tabB = memory()
  const spotA: V = norm([1, 0, 0]),
    spotB: V = norm([0, 0, 1])
  writeLocation(tabA, local, { version: 1, world: home, landed: true, spot: spotA, fragment: '' })
  writeLocation(tabB, local, { version: 1, world: home, landed: true, spot: spotB, fragment: '' })
  assert.deepEqual(readLocation(tabA, local, '')?.spot, spotA)
  assert.deepEqual(readLocation(tabB, local, '')?.spot, spotB)
  // A fresh tab opening "/" falls back to the latest localStorage location.
  assert.deepEqual(readLocation(memory(), local, '')?.spot, spotB)
})

test('stored locations reject corrupted, oversized, degenerate or host-capability fields', () => {
  const spot: V = [0, 0, 1]
  for (const bad of [
    '',
    '{',
    'null',
    '[]',
    ' '.repeat(6145),
    JSON.stringify({ version: 2, world: home, landed: false }),
    JSON.stringify({ version: 1, world: { ...home, script: 'x' }, landed: false }),
    JSON.stringify({ version: 1, world: home, landed: 'yes' }),
    JSON.stringify({ version: 1, world: home, landed: true, flying: 1 }),
    JSON.stringify({ version: 1, world: home, landed: true, relay: 'wss://evil.invalid' }),
    JSON.stringify({ version: 1, world: home, landed: true, endpoint: 'https://evil.invalid' }),
    JSON.stringify({ version: 1, world: home, landed: true, spot: [0, 0, 0] }),
    JSON.stringify({ version: 1, world: home, landed: true, spot: [10, 0, 0] }),
    JSON.stringify({ version: 1, world: home, landed: true, spot: [NaN, 0, 1] }),
    JSON.stringify({ version: 1, world: home, landed: true, spot, heading: [0, 0, 1] }),
    JSON.stringify({ version: 1, world: home, landed: true, heading: [1, 0, 0] }),
    JSON.stringify({ version: 1, world: home, landed: false, yaw: Infinity }),
    JSON.stringify({ version: 1, world: home, landed: false, yaw: 'bad' }),
    JSON.stringify({ version: 1, world: home, landed: false, pitch: 'bad' }),
    JSON.stringify({ version: 1, world: home, landed: false, zoom: null }),
    JSON.stringify({ version: 1, world: home, landed: false, fragment: '#bad' }),
    JSON.stringify({ version: 1, world: home, landed: false, fragment: '#nhash1' + 'a'.repeat(3100) }),
  ]) {
    assert.throws(() => parseLocation(bad))
  }

  // Storage failures and corrupted entries degrade cleanly to undefined without throwing.
  const broken = {
    getItem() {
      throw new Error('denied')
    },
    setItem() {
      throw new Error('quota')
    },
  }
  assert.equal(readLocation(broken, broken, ''), undefined)
  assert.doesNotThrow(() => writeLocation(broken, broken, { version: 1, world: home, landed: false }))
  const corrupted = memory()
  corrupted.setItem(locationKey, '{broken')
  assert.equal(readLocation(corrupted, corrupted, ''), undefined)
})

test('samePose avoids redundant writes when idle and detects motion or view changes', () => {
  const spot: V = norm([0.1, 0.2, 0.97])
  const heading = cross(spot, east(spot))
  const base = { landed: true, spot, heading, facing: heading, pitch: 0.2, zoom: 1 }
  assert.equal(samePose(undefined, base), false)
  assert.equal(samePose(base, { ...base }), true)
  assert.equal(samePose(base, { ...base, flying: true }), false)
  assert.equal(samePose(base, { ...base, landed: false }), false)
  assert.equal(samePose(base, { ...base, pitch: 0.21 }), false)
  assert.equal(samePose(base, { ...base, zoom: 1.05 }), false)
  const moved = norm([spot[0] + 1e-4, spot[1], spot[2]])
  assert.ok(len(moved) > 0.99)
  assert.equal(samePose(base, { ...base, spot: moved }), false)
})
