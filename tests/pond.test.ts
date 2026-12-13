import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { parsePond } from '../src/pond/spec.ts'
import { PondGame, target } from '../src/pond/game.ts'

const source = readFileSync(new URL('../examples/pond-hop/game.json', import.meta.url), 'utf8')
const spec = parsePond(source)
const leap = spec.jumpSeconds

test('the first hop is safe and repeated input never skips a pad', () => {
  const game = new PondGame(spec)
  game.advance(7.43)
  assert.equal(game.safe, true)
  assert.equal(game.hop(), 'hop')
  assert.equal(game.hop(), undefined)
  game.advance(leap * 0.4)
  assert.equal(game.row, 0)
  assert.equal(game.advance(leap * 0.6), 'land')
  assert.equal(game.score, 1)
  assert.equal(game.best, 1)
})

test('timing is judged at launch and generous centre hits earn an extra point', () => {
  const game = new PondGame(spec, 11)
  game.hop()
  game.advance(leap)
  for (let i = 0; i < 500 && Math.abs(game.next.x) > 0.03; i++) game.advance(0.01)
  game.hop()
  const x = game.landing
  assert.equal(game.advance(leap), 'perfect')
  assert.equal(game.centre, x)
  assert.equal(game.score, 3)
  assert.equal(game.best, 11)
  game.advance(0.3)
  assert.equal(game.centre, 0)
  for (let i = 0; i < 500 && game.safe; i++) game.advance(0.01)
  game.hop()
  assert.equal(game.advance(leap), 'splash')
  assert.equal(game.score, 3)
  assert.equal(game.hop(), undefined)
  game.advance(0.28)
  assert.equal(game.hop(), 'hop')
  assert.equal(game.score, 0)
  assert.equal(game.advance(leap), 'land')
  assert.equal(game.best, 11)
})

test('late levels remain reachable, visible and challenging, including logs', () => {
  for (const row of [2, 3, 7, 23, 98, 419, 10000]) {
    let run = 0,
      longest = 0,
      unsafe = false
    for (let i = 0; i < 420; i++) {
      const { x, r } = target(spec, row, i / 60)
      assert.ok(Math.abs(x) + r < 1)
      if (Math.abs(x) <= r * spec.landingWindow) longest = Math.max(longest, ++run)
      else {
        run = 0
        unsafe = true
      }
    }
    assert.ok(unsafe)
    assert.ok(longest >= 12)
  }
})

test('the Pond package round trips canonically, independent of input field order', () => {
  const shuffled = Object.fromEntries(Object.entries(spec).reverse())
  const bytes = JSON.stringify(spec)
  assert.equal(JSON.stringify(parsePond(bytes)), bytes)
  assert.equal(JSON.stringify(parsePond(JSON.stringify(shuffled))), bytes)
})

test('custom packages change jump timing, scoring, pattern and difficulty', () => {
  const custom = parsePond(
    JSON.stringify({
      ...spec,
      title: 'Moonlit Logs',
      jumpSeconds: 0.75,
      points: 3,
      perfectPoints: 8,
      pattern: [{ kind: 'log', radius: 0.39 }],
      speed: 0.7,
      speedGain: 0,
      shrink: 0,
    }),
  )
  const game = new PondGame(custom)
  assert.equal(game.hop(), 'hop')
  assert.equal(game.advance(leap), undefined)
  assert.equal(game.advance(0.75 - leap), 'land')
  assert.equal(game.score, 3)
  assert.equal(game.next.log, true)
  assert.equal(target(custom, 500, 7).r, 0.39)
  assert.notEqual(game.next.x, target(spec, 2, game.time).x)
  for (let i = 0; i < 500 && Math.abs(game.next.x) > 0.03; i++) game.advance(0.01)
  game.hop()
  assert.equal(game.advance(0.75), 'perfect')
  assert.equal(game.score, 11)
})

test('decimal settings at the difficulty limits are accepted', () => {
  const tuned = parsePond(
    JSON.stringify({
      ...spec,
      speed: 2.9,
      speedGain: 0.1,
      shrink: 0.1,
      pattern: [{ kind: 'pad', radius: 0.3 }],
    }),
  )
  assert.ok(Math.abs(target(tuned, 10000, 0).r - 0.2) < 1e-8)
})

test('Pond rejects oversized, malformed or unplayable settings and unknown fields', () => {
  for (const change of [
    { version: 2 },
    { engine: 'other' },
    { title: '   ' },
    { title: 'a\u202eb' },
    { objective: 'x'.repeat(101) },
    { jumpSeconds: '1' },
    { speed: -1 },
    { speedGain: 3 },
    { rampRows: 0 },
    { shrink: 0.2 },
    { points: 1.25 },
    { perfectPoints: 0 },
    { landingWindow: 0.01 },
    { perfectWindow: 1 },
    { pattern: [] },
    { pattern: [null] },
    { pattern: Array(25).fill(spec.pattern[0]) },
    { pattern: [{ kind: 'log', radius: 0.3 }] },
    { pattern: [{ ...spec.pattern[0], action: 'open' }] },
    { water: 'red' },
    { scarf: ['#ffcc11', '#00ffff', 'url(a)'] },
    { script: 'game.js' },
    { ['__proto__']: {} },
  ])
    assert.throws(() => parsePond(JSON.stringify({ ...spec, ...change })))
  assert.throws(() => parsePond(' '.repeat(2048) + source), /too large/)
})
