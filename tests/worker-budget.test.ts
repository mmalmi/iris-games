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
async function play(steps: number, dtMs: number, stepMs: number) {
  const real = performance.now
  let clock = 0
  let reading = 0
  posts.length = 0
  await scope.onmessage({ data: { type: 'init', wasm: buildTestWasm(), seed: 1, role: 0 } })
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

test('a game that needs far more time than passes is still stopped', async () => {
  const { stoppedAt, message } = await play(2000, 1000 / 60, 200)
  assert.ok(stoppedAt > 5 && stoppedAt < 30, String(stoppedAt))
  assert.match(message ?? '', /more speed than this device/)
})
