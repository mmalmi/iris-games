import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { checkModule } from '../src/wasm-policy.ts'

const i32 = 0x7f,
  f64 = 0x7c
const doubles = (n: number) => Array(n).fill(f64)
type Fn = [name: string, args: number[], result?: number, body?: number[]]
const rules: Fn[] = [
  ['reset', [i32]],
  ['tick', [i32, i32, i32, f64, f64, f64], i32],
]
const physics: Fn[] = [
  ['reset', doubles(5)],
  ['obstacle', doubles(4)],
  ['clear_obstacles', []],
  ['box_obstacle', doubles(12)],
  ['trunk', doubles(8)],
  ['rotor', doubles(11)],
  ['struck', [], i32],
  ['toss', doubles(7), i32],
  ['step', [...doubles(4), i32], i32],
  ['positions', [], i32],
]

// Tiny modules with no external compiler. The unreachable instruction can
// stand in for every return type, and must never be executed during admission.
const sized = (xs: number[]) => [
  ...(xs.length < 128 ? [xs.length] : [128 | (xs.length & 127), xs.length >> 7]),
  ...xs,
]
const name = (s: string) => sized([...new TextEncoder().encode(s)])
function fixture(fns = rules, extra: Record<number, number[]> = {}, memory = false) {
  const sections: Record<number, number[]> = {
    1: [
      fns.length,
      ...fns.flatMap(([, args, result]) => [0x60, ...sized(args), ...sized(result ? [result] : [])]),
    ],
    3: [fns.length, ...fns.map((_, i) => i)],
    7: [
      fns.length + Number(memory),
      ...fns.flatMap(([n], i) => [...name(n), 0, i]),
      ...(memory ? [...name('memory'), 2, 0] : []),
    ],
    10: [fns.length, ...fns.flatMap(([, , , code]) => sized([...(code ?? [0, 0]), 0x0b]))],
    ...extra,
  }
  return new Uint8Array([
    0,
    97,
    115,
    109,
    1,
    0,
    0,
    0,
    ...Object.entries(sections).flatMap(([id, bytes]) => [+id, ...sized(bytes)]),
  ])
}

test('numeric rules may have no memory and may export additional functions', () => {
  checkModule(fixture(), 'rules')
  const bytes = fixture(
    [...rules, ['speed', [], f64], ['cue', [], i32], ['extra', [i32]]],
    {
      4: [1, 0x70, 1, 1, 128, 32], // bounded 4096-entry function table
      5: [1, 1, 1, 64],
      9: [1, 0, 0x41, 0, 0x0b, 1, 0],
      11: [1, 0, 0x41, 0, 0x0b, 2, 0xfb, 0xd0], // data, not instruction opcodes
    },
    true,
  )
  checkModule(Buffer.concat([Buffer.of(0xff), bytes]).subarray(1), 'rules')
})

test('required and optional exports must have exact numeric signatures and names', () => {
  const bad: Fn[][] = [
    [rules[0]],
    [['\ufeffreset', [i32]], rules[1]],
    [['reset', [f64]], rules[1]],
    [rules[0], ['tick', doubles(6), i32]],
    [...rules, ['speed', [], i32]],
    [...rules, ['cue', [i32], i32]],
  ]
  for (const fns of bad) {
    const bytes = fixture(fns)
    assert.ok(WebAssembly.validate(bytes))
    assert.throws(() => checkModule(bytes, 'rules'), /export/)
  }
})

test('physics requires its full ABI and an exported bounded memory of at most 512 pages', () => {
  const mem = { 5: [1, 1, 1, 128, 4] }
  checkModule(fixture(physics, mem, true), 'physics')
  assert.throws(() => checkModule(fixture(physics, mem), 'physics'), /memory/)
  assert.throws(() => checkModule(fixture(physics, { 5: [1, 1, 1, 129, 4] }, true), 'physics'), /limit/)
  for (const [name] of physics) {
    const bytes = fixture(
      physics.filter(([n]) => n !== name),
      mem,
      true,
    )
    assert.throws(() => checkModule(bytes, 'physics'), new RegExp(name))
  }
})

test('imports and start functions are forbidden even when native validation succeeds', () => {
  const imported = fixture(rules, { 2: [1, ...name('env'), ...name('global'), 3, i32, 0] })
  const start = fixture([...rules, ['start', []]], { 8: [2] })
  for (const bytes of [imported, start]) {
    assert.ok(WebAssembly.validate(bytes))
    assert.throws(() => checkModule(bytes, 'rules'), /imports|start/)
  }
})

test('rejects unbounded, shared, 64-bit, oversized and multiple memories and unsafe tables', () => {
  for (const memory of [
    [1, 0, 1],
    [1, 3, 1, 2],
    [1, 5, 1, 2],
    [1, 1, 1, 65],
    [2, 1, 1, 2, 1, 1, 2],
  ])
    assert.throws(() => checkModule(fixture(rules, { 5: memory }), 'rules'), /bounded|limit/)
  for (const table of [
    [1, 0x70, 0, 1],
    [1, 0x70, 1, 1, 129, 32],
    [1, 0x6f, 1, 1, 2],
    [2, 0x70, 1, 1, 2, 0x70, 1, 1, 2],
  ])
    assert.throws(() => checkModule(fixture(rules, { 4: table }), 'rules'), /bounded|limit|funcref/)
})

test('rejects reference storage and instructions, GC types and excessive locals', () => {
  const ref = 0x6f
  const helper = (code: number[]) => fixture([...rules, ['helper', [], undefined, code]])
  for (const bytes of [
    fixture([...rules, ['helper', [ref]]]),
    fixture(rules, { 6: [1, ref, 0, 0xd0, ref, 0x0b] }),
    helper([1, 1, ref]),
    helper([0, 0xd0, ref, 0x1a]),
    helper([1, 129, 16, i32]),
  ]) {
    assert.ok(WebAssembly.validate(bytes))
    assert.throws(() => checkModule(bytes, 'rules'), /numeric|instruction|locals/)
  }
  assert.throws(() => checkModule(fixture(rules, { 1: [1, 0x5f, 0] }), 'rules'), /unsupported type/)
})

test('bounds module size and section reads and preserves native type checks', () => {
  for (const role of ['physics', 'rules'] as const) {
    const cap = (role === 'physics' ? 2048 : 256) * 1024
    assert.throws(() => checkModule(new Uint8Array(cap + 1), role), /too large/)
  }
  const bytes = fixture()
  for (let n = 0; n < bytes.length; n++) assert.throws(() => checkModule(bytes.subarray(0, n), 'rules'))
  for (const suffix of [
    [0, 0xff, 0xff, 0xff, 0xff, 0x7f],
    [0, 0x80],
    [0, 3, 0],
  ])
    assert.throws(() => checkModule(new Uint8Array([...bytes, ...suffix]), 'rules'))
  const invalid = fixture([...rules, ['missing_result', [], i32, [0]]])
  assert.throws(() => checkModule(invalid, 'rules'), /invalid module/)
})
