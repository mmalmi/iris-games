import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { createSimulation, type Op } from '../src/simulation.ts'
import { compile, mockPhysics } from './mock-physics.ts'

const physics = mockPhysics()
const rules = compile(`
static mut MODE:i32=0;
static mut NOTE:i32=0;
#[unsafe(no_mangle)] pub extern "C" fn reset(seed:i32) { unsafe { MODE=seed; NOTE=0; } }
#[unsafe(no_mangle)] pub extern "C" fn tick(n:i32, events:i32, stars:i32,x:f64,_y:f64,_z:f64)->i32 {
  unsafe {
    NOTE = match n { 1 => 2, 3 => 1, _ => 0 };
    match MODE {
      1 => -1, 2 => 1000000, 3 => core::arch::wasm32::unreachable(),
      _ => n * 10000 + stars * 1000 + ((x*10.+0.5) as i32) * 100 + events
    }
  }
}
#[unsafe(no_mangle)] pub extern "C" fn speed()->f64 {
  unsafe { match MODE { 4 => f64::NAN, 5 => 3.1, 6 => 0.1, _ => 2. } }
}
#[unsafe(no_mangle)] pub extern "C" fn cue()->i32 {
  unsafe { match MODE { 7 => -1, 8 => 4, _ => NOTE } }
}
`)
const reset: Op = ['reset', 1000, [0, 1, 0], 9.81]
const walk: Op = ['step', [6, 0, 0], false, 7, 1]
const jump: Op = ['step', [6, 0, 0], true, 32, 2]
const toss = (slot: number, x = 1): Op => ['toss', [x, 1000, 0], [1, 0, 0], 0.4, slot]

test('fixed steps pass physics results to rules and retain transient events per batch', async () => {
  const run = await createSimulation(physics, rules, 0)
  run([
    reset,
    ['clear'],
    ['obstacle', [0, 0, 1], 1],
    ['box', [1, 2, 3], [0, 0, 1], [0, 1, 0], [1, 1, 1]],
    ['trunk', [0, 0, 1], [0, 1, 0], 1, 1],
    ['rotor', [0, 0, 1], [0, 0, 1], [0, 1, 0], 0, 1],
  ])
  const first = run([jump])
  assert.equal(first.score, 12135) // step 1, two stars, x=0.1, star + jump + rotor
  assert.equal(first.cue, 2)
  assert.equal(first.grounded, false)
  const held = run([jump])
  assert.equal(held.jumped, false)
  assert.equal(held.score, 22334) // held jump while airborne, speed multiplier from step 1
  assert.equal(held.cue, 0)
  const batch = run([reset, jump, walk])
  assert.equal(batch.score, 21304) // low bits from the caller cannot spoof a jump or hit
  assert.ok(batch.grounded && batch.jumped && batch.struck)
  assert.equal(batch.cue, 2)
  const settled = run([walk, walk])
  assert.equal(settled.cue, 1)
  assert.ok(!settled.struck && !settled.jumped)
  assert.equal(settled.score, 41704)
  assert.equal(run([reset, jump, walk, walk]).cue, 1)
  assert.deepEqual(run([reset]), {
    player: [0, 1000.45, 0],
    balls: [],
    grounded: true,
    jumped: false,
    struck: false,
    score: 0,
    cue: 0,
  })
})

test('optional rule exports, memory growth and bounded circular ball slots', async () => {
  const simple = compile(`
    #[unsafe(no_mangle)] pub extern "C" fn reset(_seed:i32) {}
    #[unsafe(no_mangle)] pub extern "C" fn tick(_:i32,_:i32,_:i32,_:f64,_:f64,_:f64)->i32 { 999999 }
  `)
  const run = await createSimulation(physics, simple, 0xffffffff)
  run([['reset', 1000, [0, 1, 0], 12], toss(0)])
  const batch = run([walk, walk, ...Array.from({ length: 24 }, (_, i) => toss((i + 1) % 24, i + 2))])
  assert.equal(batch.player[0], 0.2)
  assert.equal(batch.balls.length, 24)
  assert.deepEqual(batch.balls[0], [25, 1000, 0])
  assert.equal(batch.score, 999999)
  assert.equal(batch.cue, 0)
  assert.equal(run([reset]).balls.length, 0)
})

test('rejects invalid results and traps without forwarding game-controlled errors', async () => {
  await assert.rejects(createSimulation(rules, physics, 0), { message: 'Game modules could not be loaded' })
  const stopped = { message: 'Game simulation stopped' }
  for (let mode = 1; mode <= 8; mode++) {
    const run = await createSimulation(physics, rules, mode)
    assert.throws(() => run([reset, walk]), stopped)
    assert.throws(() => run([reset]), stopped)
  }
  for (const mode of [2, 3, 4, 5, 6, 7, 8, 10, 11, 13]) {
    const run = await createSimulation(physics, rules, 0)
    assert.throws(() => run([['reset', 1000, [0, 1, 0], mode], toss(0), walk]), stopped)
  }
  for (const ops of [
    [walk],
    [reset, toss(1)],
    [reset, toss(0, Number.NaN)],
    [reset, toss(0, 3000)],
    Array<Op>(4097).fill(reset),
  ]) {
    const run = await createSimulation(physics, rules, 0)
    assert.throws(() => run(ops), stopped)
  }
})
