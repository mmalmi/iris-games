import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { ambience, record } from '../src/ambience.ts'
import { mill } from '../src/catalog.ts'
import { readFileSync } from 'node:fs'
import { parseWorlds } from '../src/worlds-spec.ts'
import { cross, east, mul, type V } from '../src/math.ts'
import { compileSynth } from '../src/synth.ts'
import type { Prop } from '../src/world.ts'

const { worlds } = parseWorlds(readFileSync('examples/iris-worlds/game.json', 'utf8'))

test('the listening position and camera drive local ambience', () => {
  const pos = mul(mill, worlds[0].radius)
  const heading = cross(mill, east(mill))
  const day = ambience(worlds[0], pos, heading, 0, 0.6, [{ n: mill, landmark: 'windmill' }], [])
  assert.equal(day.mill?.gain, 1)
  assert.equal(day.forest?.gain, 0.6)
  assert.equal(day.surf, undefined)
  const night = ambience({ ...worlds[0], sky: 'night' }, pos, heading, 0, 0.6, [], [])
  assert.equal(night.night?.gain, 0.6)
  assert.equal(night.forest, undefined)
  assert.equal(night.mill, undefined)
})

test('only the nearest playing synth gets a voice and links retain the instrument program', () => {
  const prop: Prop = { id: 1, kind: 'gramophone', at: [0, 0, 10000000] }
  const pos: V = [0, 0, 1200],
    right: V = [2, 0, 1200]
  const player = { prop, frame: { p: right } }
  const listen = (extra: (typeof player)[] = [], id?: number, heading: V = [0, 1, 0]) =>
    ambience(worlds[0], pos, heading, 4, 0, [], [player, ...extra], id)
  assert.equal(listen().synth, undefined)
  assert.deepEqual(listen([], 1).synth, {
    id: 1,
    distance: 2,
    speed: 4,
    formula: record,
    gain: (1 - 2 / 24) ** 2,
    pan: 1,
  })
  assert.equal(listen([], 1, [0, -1, 0]).synth?.pan, -1)
  const custom: Prop = { ...prop, id: 2, kind: 'pine', sound: { formula: 'sin(t*d)' } }
  assert.equal(listen([{ prop: custom, frame: { p: [-1, 0, 1200] } }], 1).synth?.id, 2)
  assert.equal(listen([{ prop: custom, frame: { p: [26, 0, 1200] } }]).synth, undefined)
  assert.ok(WebAssembly.validate(compileSynth(record)))
})

test('hammer synth rests between strikes and overrides a nearby loop on impact', () => {
  const pos: V = [0, 0, 1200]
  const prop: Prop = { id: 1, kind: 'hammer', at: [0, 0, 10000000], sound: { formula: 'sin(t)' } }
  const hit = { prop, frame: { p: pos } }
  const listen = (strike: boolean) =>
    ambience(
      worlds[0],
      pos,
      [0, 1, 0],
      0,
      0,
      [],
      [hit],
      undefined,
      strike ? { id: 1, start: 1, rate: 1 } : undefined,
    )
  assert.equal(listen(false).synth, undefined)
  assert.equal(listen(true).synth?.trigger?.id, 1)
})
