import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { SandboxRuntime } from '../src/sandbox/runtime.ts'
import { parseSandbox, sandboxLimits } from '../src/sandbox/spec.ts'
import { checkModule } from '../src/wasm-policy.ts'

const i32 = 0x7f,
  f32 = 0x7d,
  f64 = 0x7c
type Fn = [name: string, args: number[], result?: number, body?: number[]]
const gameFns: Fn[] = [
  ['init', [i32, i32], i32],
  ['step', [f32], i32],
]

// Tiny modules with no external compiler. The unreachable instruction can
// stand in for every return type, and must never be executed during admission.
const sized = (xs: number[]) => [
  ...(xs.length < 128 ? [xs.length] : [128 | (xs.length & 127), xs.length >> 7]),
  ...xs,
]
const name = (s: string) => sized([...new TextEncoder().encode(s)])
function fixture(fns = gameFns, extra: Record<number, number[]> = {}, memory = true) {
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
  }
  if (memory) sections[5] = [1, 1, 1, 64]
  Object.assign(sections, extra)
  return new Uint8Array([
    0,
    97,
    115,
    109,
    1,
    0,
    0,
    0,
    ...Object.entries(sections)
      .sort(([a], [b]) => Number(a) - Number(b))
      .flatMap(([id, bytes]) => [+id, ...sized(bytes)]),
  ])
}

test('wasm-v1 games allow bounded memory, tables, optional hooks and extra exports', () => {
  checkModule(fixture(), 'game')
  const bytes = fixture(
    [
      ...gameFns,
      ['load_save', [i32], i32],
      ['write_save', [], i32],
      ['alloc_asset', [i32], i32],
      ['load_asset', [i32, i32, i32], i32],
      ['alloc_job', [i32], i32],
      ['run_job', [i32, i32, i32], i32],
      ['extra', [i32]],
    ],
    {
      4: [1, 0x70, 1, 1, 128, 32], // bounded 4096-entry function table
      5: [1, 1, 1, 128, 16], // bounded 2048-page memory (128 MiB)
      9: [1, 0, 0x41, 0, 0x0b, 1, 0],
      11: [1, 0, 0x41, 0, 0x0b, 2, 0xfb, 0xd0], // data, not instruction opcodes
    },
    true,
  )
  checkModule(Buffer.concat([Buffer.of(0xff), bytes]).subarray(1), 'game')
})

test('memoryMiB is an optional integer cap on declared memory, including growth', () => {
  const parse = (memoryMiB?: unknown) =>
    parseSandbox(JSON.stringify({ engine: 'wasm-v1', title: 'X', objective: 'Y', memoryMiB }))
  assert.equal(parse().memoryMiB, 128)
  const memory = (...max: number[]) => fixture(gameFns, { 5: [1, 1, 1, ...max] })
  for (const invalid of [-1, 0, 1.5, 2049, '256', null, false]) {
    assert.throws(() => parse(invalid), /memoryMiB/)
    assert.throws(() => checkModule(memory(1), 'game', invalid as number), /memoryMiB/)
  }
  assert.throws(() => checkModule(memory(1), 'game', Infinity), /memoryMiB/)
  const small = memory(16)
  checkModule(small, 'game', parse(1).memoryMiB)
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(small))
  const linear = exports.memory as WebAssembly.Memory
  assert.equal(linear.grow(15), 1)
  assert.equal(linear.buffer.byteLength, 1024 * 1024)
  assert.throws(() => linear.grow(1), RangeError)
  assert.throws(() => checkModule(memory(17), 'game', 1), /limit/)
  checkModule(memory(128, 64), 'game', parse(512).memoryMiB) // 8192 pages
  assert.throws(() => checkModule(memory(129, 64), 'game', 512), /limit/)
  checkModule(memory(128, 128, 2), 'game', parse(2048).memoryMiB) // 32768 pages
  assert.throws(() => checkModule(memory(129, 128, 2), 'game', 2048), /limit/)
  const large = memory(128, 32) // 4096 pages
  assert.throws(() => checkModule(large), /limit/)
  assert.throws(() => checkModule(large, 'game', 255), /limit/)
  checkModule(large, 'game', parse(256).memoryMiB)
  assert.throws(() => checkModule(memory(129, 32), 'game', 256), /limit/)
  assert.throws(() => checkModule(fixture(gameFns, { 5: [1, 0, 1] }), 'game', 256), /bounded/)
  assert.throws(() => checkModule(new Uint8Array(sandboxLimits['game.wasm'] + 1), 'game', 256), /too large/)
})

test('host rejects a lower cap before starting a sandbox worker', async () => {
  const runtime = new SandboxRuntime({ frame() {}, stopped() {} })
  await assert.rejects(runtime.start(fixture(), 0, 0, undefined, undefined, 1), /memory or table limit/)
})

test('required and optional game exports must have exact numeric signatures and names', () => {
  const bad: Fn[][] = [
    [gameFns[0]],
    [['\ufeffinit', [i32, i32], i32], gameFns[1]],
    [['init', [f64, i32], i32], gameFns[1]],
    [gameFns[0], ['step', [f64], i32]],
    [...gameFns, ['load_save', [], i32]],
    [...gameFns, ['write_save', [i32], i32]],
    [...gameFns, ['alloc_asset', [f32], i32]],
    [...gameFns, ['load_asset', [i32, i32], i32]],
    [...gameFns, ['alloc_job', [f32], i32]],
    [...gameFns, ['run_job', [i32, i32], i32]],
  ]
  for (const fns of bad) {
    const bytes = fixture(fns)
    assert.ok(WebAssembly.validate(bytes))
    assert.throws(() => checkModule(bytes, 'game'), /export/)
  }
  assert.throws(() => checkModule(fixture(gameFns, {}, false), 'game'), /memory/)
})

test('imports and start functions are forbidden even when native validation succeeds', () => {
  const imported = fixture(gameFns, { 2: [1, ...name('env'), ...name('global'), 3, i32, 0] })
  const start = fixture([...gameFns, ['start', []]], { 8: [2] })
  for (const bytes of [imported, start]) {
    assert.ok(WebAssembly.validate(bytes))
    assert.throws(() => checkModule(bytes, 'game'), /imports|start/)
  }
})

test('rejects unbounded, shared, 64-bit, oversized and multiple memories and unsafe tables', () => {
  for (const memory of [
    [1, 0, 1],
    [1, 3, 1, 2],
    [1, 5, 1, 2],
    [1, 1, 1, 129, 16], // 2049 pages > 2048 limit
    [2, 1, 1, 2, 1, 1, 2],
  ])
    assert.throws(() => checkModule(fixture(gameFns, { 5: memory }), 'game'), /bounded|limit/)
  for (const table of [
    [1, 0x70, 0, 1],
    [1, 0x70, 1, 1, 129, 128, 4], // 65537 > 65536 limit
    [1, 0x6f, 1, 1, 2],
    [2, 0x70, 1, 1, 2, 0x70, 1, 1, 2],
  ])
    assert.throws(() => checkModule(fixture(gameFns, { 4: table }), 'game'), /bounded|limit|funcref/)
})

test('allows deterministic Wasm SIMD128 and rejects relaxed SIMD', () => {
  const v128 = 0x7b
  // (func (result i32) (i32x4.extract_lane 0 (i32x4.add (v128.const i32x4 1 2 3 4) (v128.const i32x4 5 6 7 8))))
  const simdBody = [
    0, // 0 locals
    0xfd, 0x0c, 1, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0, 4, 0, 0, 0,
    0xfd, 0x0c, 5, 0, 0, 0, 6, 0, 0, 0, 7, 0, 0, 0, 8, 0, 0, 0,
    0xfd, 0xae, 0x01, // i32x4.add (0xae = 174, LEB128 = 0xae 0x01)
    0xfd, 0x1b, 0x00, // i32x4.extract_lane 0
  ]
  const simdBytes = fixture([...gameFns, ['vec_sum', [], i32, simdBody]], {
    // Also exercise v128 global initializer
    6: [1, v128, 0, 0xfd, 0x0c, ...Array(16).fill(0), 0x0b],
  })
  checkModule(simdBytes, 'game')
  // Relaxed SIMD opcode >= 0x100 (e.g. i8x16.relaxed_swizzle = 0xfd 0x80 0x02) must be rejected.
  const relaxedBody = [
    0,
    0xfd, 0x0c, ...Array(16).fill(0),
    0xfd, 0x0c, ...Array(16).fill(0),
    0xfd, 0x80, 0x02,
    0x1a, // drop
  ]
  assert.throws(() => checkModule(fixture([...gameFns, ['bad_simd', [], undefined, relaxedBody]]), 'game'), /limit|instruction/)
})

test('rejects reference storage and instructions, GC types and excessive locals', () => {
  const ref = 0x6f
  const helper = (code: number[]) => fixture([...gameFns, ['helper', [], undefined, code]])
  for (const bytes of [
    fixture([...gameFns, ['helper', [ref]]]),
    fixture(gameFns, { 6: [1, ref, 0, 0xd0, ref, 0x0b] }),
    helper([1, 1, ref]),
    helper([0, 0xd0, ref, 0x1a]),
    helper([1, 129, 128, 1, i32]),
  ]) {
    assert.ok(WebAssembly.validate(bytes))
    assert.throws(() => checkModule(bytes, 'game'), /numeric|instruction|locals/)
  }
  assert.throws(() => checkModule(fixture(gameFns, { 1: [1, 0x5f, 0] }), 'game'), /unsupported type/)
})

test('bounds module size and section reads and preserves native type checks', () => {
  assert.throws(() => checkModule(new Uint8Array(sandboxLimits['game.wasm'] + 1), 'game'), /too large/)
  const bytes = fixture()
  for (let n = 0; n < bytes.length; n++) assert.throws(() => checkModule(bytes.subarray(0, n), 'game'))
  for (const suffix of [
    [0, 0xff, 0xff, 0xff, 0xff, 0x7f],
    [0, 0x80],
    [0, 3, 0],
  ])
    assert.throws(() => checkModule(new Uint8Array([...bytes, ...suffix]), 'game'))
  const invalid = fixture([...gameFns, ['missing_result', [], i32, [0]]])
  assert.throws(() => checkModule(invalid, 'game'), /invalid module/)
})

test('slow worker operations report status without killing the game and settle on stop', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const realNow = performance.now
  let clock = 1000
  performance.now = () => clock
  t.after(() => {
    performance.now = realNow
  })
  const advance = (ms: number) => {
    clock += ms
    t.mock.timers.tick(ms)
  }
  const workers: TestWorker[] = []
  class TestWorker {
    onmessage?: (event: { data: Record<string, unknown> }) => void
    terminated = false
    constructor() { workers.push(this) }
    postMessage() {}
    terminate() { this.terminated = true }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Worker')
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: TestWorker })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'Worker', original)
    else Reflect.deleteProperty(globalThis, 'Worker')
  })
  const stops: string[] = []
  const slowPhases: Array<string | null> = []
  const game = new SandboxRuntime(
    {
      frame() {},
      stopped: reason => stops.push(reason),
      slow: phase => slowPhases.push(phase),
    },
    { slowThresholdMs: 4000 },
  )
  const cancelled = assert.rejects(game.start(fixture(), 1, 0), /cancelled/)
  const started = game.start(fixture(), 2, 0)
  advance(5000)
  assert.deepEqual(stops, [])
  assert.deepEqual(slowPhases, ['init'])
  assert.ok(workers[0].terminated && !workers[1].terminated)
  workers[1].onmessage!({ data: { type: 'ready' } })
  await started
  await cancelled
  assert.deepEqual(slowPhases, ['init', null])

  const save = game.requestSave()
  const load = game.applySave(new Uint8Array([1]))
  const asset = game.deliverAsset(1, new Uint8Array([9]))
  advance(10_000)
  assert.deepEqual(stops, [])
  assert.equal(slowPhases.at(-1), 'save')
  assert.ok(!workers[1].terminated)

  game.stop()
  assert.equal(await save, null)
  assert.equal(await load, false)
  assert.equal(await asset, false)
  assert.equal(slowPhases.at(-1), null)
  assert.deepEqual(stops, [])
  assert.ok(workers[1].terminated)
})
