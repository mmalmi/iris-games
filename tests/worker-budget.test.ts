import assert from 'node:assert/strict'
import test from 'node:test'
import { buildTestWasm } from './wasm-fixture.ts'

type Post = { type: string; message?: string }
const posts: Post[] = []
const scope = { postMessage: (message: Post) => posts.push(message) } as unknown as {
  onmessage: (event: { data: unknown }) => Promise<void>
}
Object.assign(globalThis, { self: scope })
await import('../src/sandbox/worker.ts')

// Every other reading of the clock ends a step, so a step appears to take `stepMs`.
async function play(steps: number, dtMs: number, stepMs: number, initMs = 0) {
  const real = performance.now
  let clock = 0
  let reading = 0
  posts.length = 0
  performance.now = () => (clock += initMs)
  try {
    await scope.onmessage({ data: { type: 'init', wasm: buildTestWasm(), seed: 1, role: 0 } })
  } finally {
    performance.now = real
  }
  assert.equal(posts.at(-1)?.type, 'ready', posts.at(-1)?.message)
  performance.now = () => (clock += reading++ % 2 ? stepMs : 0)
  try {
    const input = { keysPressedLo: 0, keysPressedHi: 0, mouseButtons: 0 }
    for (let i = 0; i < steps; i++) {
      await scope.onmessage({ data: { type: 'step', dtMs, input, netIn: undefined, ioIn: undefined } })
      if (posts.at(-1)?.type === 'error') return { stoppedAt: i, message: posts.at(-1)?.message }
    }
  } finally {
    performance.now = real
  }
  return { stoppedAt: -1, message: '' }
}

test('a slow device that keeps up at 15 frames a second is not stopped', async () => {
  assert.deepEqual(await play(2000, 1000 / 15, 45), { stoppedAt: -1, message: '' })
})

test('sustained slow steps and multi-second bursts never kill the game', async () => {
  assert.deepEqual(await play(500, 1000 / 60, 200), { stoppedAt: -1, message: '' })
  assert.deepEqual(await play(10, 160, 5000), { stoppedAt: -1, message: '' })
})

test('slow startup initialization never hits a hard deadline', async () => {
  assert.deepEqual(await play(5, 16.67, 10, 15000), { stoppedAt: -1, message: '' })
})
