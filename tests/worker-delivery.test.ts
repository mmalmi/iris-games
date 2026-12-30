import assert from 'node:assert/strict'
import test from 'node:test'
import { buildTestWasm } from './wasm-fixture.ts'

type Post = { type: string; reqId?: number; ok?: boolean; message?: string }
const posts: Post[] = []
const scope = { postMessage: (message: Post) => posts.push(message) } as unknown as {
  onmessage: (event: { data: unknown }) => Promise<void>
}
Object.assign(globalThis, { self: scope })
await import('../src/sandbox/worker.ts')

const PAGE = 65536

// A game that keeps one buffer for the file on its way in, as games built before this test do.
async function startGame() {
  const real = WebAssembly.instantiate
  let memory!: WebAssembly.Memory
  const loaded = new Map<number, Uint8Array>()
  let top = 0
  let staging = { ptr: 0, len: 0 }
  const extra = {
    alloc_asset(len: number) {
      staging = { ptr: top, len }
      top += len
      return staging.ptr
    },
    load_asset(slot: number, ptr: number, len: number) {
      const ok = staging.ptr === ptr && staging.len === len
      if (ok) loaded.set(slot, new Uint8Array(memory.buffer).slice(ptr, ptr + len))
      staging = { ptr: 0, len: 0 }
      return ok ? 1 : 0
    },
  }
  Object.assign(WebAssembly, {
    instantiate: async (module: WebAssembly.Module, imports: WebAssembly.Imports) => {
      const { exports } = await real(module, imports)
      memory = exports.memory as WebAssembly.Memory
      top = memory.grow(200) * PAGE
      return { exports: { ...exports, ...extra } }
    },
  })
  posts.length = 0
  try {
    await scope.onmessage({ data: { type: 'init', wasm: buildTestWasm({ maxPages: 300 }), seed: 1, role: 0 } })
  } finally {
    Object.assign(WebAssembly, { instantiate: real })
  }
  assert.equal(posts.at(-1)?.type, 'ready', posts.at(-1)?.message)
  return { memory, loaded }
}

const deliver = (reqId: number, slot: number, bytes: Uint8Array) =>
  scope.onmessage({ data: { type: 'deliverAsset', reqId, slot, bytes: new Blob([bytes as BlobPart]) } })

test('files that arrive together all reach the game', async () => {
  const { loaded } = await startGame()
  const files = [1, 2, 3].map((n) => new Uint8Array(1000 * n).fill(n))
  await Promise.all(files.map((bytes, i) => deliver(i + 1, i + 7, bytes)))
  const answers = posts.filter((p) => p.type !== 'ready')
  assert.deepEqual(answers.map(({ type, reqId, ok }) => ({ type, reqId, ok })), [1, 2, 3].map((reqId) => ({ type: 'assetDelivered', reqId, ok: true })))
  files.forEach((bytes, i) => assert.deepEqual(loaded.get(i + 7), bytes))
})

test('a game that grows its memory during a delivery still gets the file', async () => {
  const { memory, loaded } = await startGame()
  const bytes = new Uint8Array(5 * 1024 * 1024).fill(9)
  const blob = new Blob([bytes])
  const slice = blob.slice.bind(blob)
  blob.slice = (...range) => {
    const part = slice(...range)
    const read = part.arrayBuffer.bind(part)
    part.arrayBuffer = async () => {
      memory.grow(1)
      return read()
    }
    return part
  }
  await scope.onmessage({ data: { type: 'deliverAsset', reqId: 1, slot: 7, bytes: blob } })
  assert.equal(posts.at(-1)?.type, 'assetDelivered', posts.at(-1)?.message)
  assert.equal(loaded.get(7)?.every((b) => b === 9), true)
})
