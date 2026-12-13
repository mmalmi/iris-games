import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { PondGame, leap, target } from '../src/pond/game.ts'

test('the first hop is safe and repeated input never skips a pad', () => {
  const game = new PondGame()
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
  const game = new PondGame(11)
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
      const { x, r } = target(row, i / 60)
      assert.ok(Math.abs(x) + r < 1)
      if (Math.abs(x) <= r * 0.92) longest = Math.max(longest, ++run)
      else {
        run = 0
        unsafe = true
      }
    }
    assert.ok(unsafe)
    assert.ok(longest >= 12)
  }
})
