import assert from 'node:assert/strict'
import test from 'node:test'
import {
  INPUT_COMPUTE,
  IO_OP_COMPUTE,
  IO_OP_STATUS,
  IO_STATUS_OK,
  mergeIoInSlabs,
  packIoIn,
  parseIoOut,
  splitComputeIoOut,
  writeInput,
} from '../src/sandbox/abi.ts'

function packIoOutFrames(frames: Array<{ reqId: number; op: number; flags?: number; payload?: Uint8Array }>): ArrayBuffer {
  let total = 0
  for (const f of frames) total += ((12 + (f.payload?.byteLength ?? 0) + 3) & ~3)
  const buf = new ArrayBuffer(total)
  const view = new DataView(buf)
  const bytes = new Uint8Array(buf)
  let off = 0
  for (const f of frames) {
    const len = f.payload?.byteLength ?? 0
    view.setUint32(off + 0, f.reqId, true)
    view.setUint16(off + 4, f.op, true)
    view.setUint16(off + 6, f.flags ?? 0, true)
    view.setUint32(off + 8, len, true)
    if (f.payload && len > 0) bytes.set(f.payload, off + 12)
    off += ((12 + len + 3) & ~3)
  }
  return buf
}

test('splitComputeIoOut is zero-copy when no compute frames exist and splits mixed slabs cleanly', () => {
  const hostOnly = packIoOutFrames([{ reqId: 1, op: IO_OP_STATUS }])
  const noCompute = splitComputeIoOut(hostOnly)
  assert.equal(noCompute.compute.length, 0)
  assert.equal(noCompute.host, hostOnly)

  const mixed = packIoOutFrames([
    { reqId: 10, op: IO_OP_COMPUTE, flags: 7, payload: new Uint8Array([1, 2, 3]) },
    { reqId: 11, op: IO_OP_STATUS, payload: new Uint8Array([9]) },
    { reqId: 12, op: IO_OP_COMPUTE, flags: 3, payload: new Uint8Array([4, 5, 6, 7]) },
  ])
  const split = splitComputeIoOut(mixed)
  assert.equal(split.compute.length, 2)
  assert.equal(split.compute[0].reqId, 10)
  assert.equal(split.compute[0].kind, 7)
  assert.deepEqual(new Uint8Array(split.compute[0].payload), new Uint8Array([1, 2, 3]))
  assert.equal(split.compute[1].reqId, 12)
  assert.equal(split.compute[1].kind, 3)
  assert.deepEqual(new Uint8Array(split.compute[1].payload), new Uint8Array([4, 5, 6, 7]))
  assert.ok(split.host)
  const hostFrames = parseIoOut(split.host!)
  assert.equal(hostFrames.length, 1)
  assert.equal(hostFrames[0].reqId, 11)
  assert.equal(hostFrames[0].op, IO_OP_STATUS)
  assert.deepEqual(hostFrames[0].payload, new Uint8Array([9]))

  const computeOnly = packIoOutFrames([{ reqId: 20, op: IO_OP_COMPUTE, flags: 1 }])
  const only = splitComputeIoOut(computeOnly)
  assert.equal(only.compute.length, 1)
  assert.equal(only.host, undefined)
})

test('mergeIoInSlabs appends compute replies deterministically up to io_in capacity', () => {
  const host = packIoIn([{ reqId: 1, op: IO_OP_STATUS, status: IO_STATUS_OK, payload: new Uint8Array([1, 2, 3, 4]) }]).slab!
  const compute = [
    { reqId: 2, op: IO_OP_COMPUTE, status: IO_STATUS_OK, payload: new Uint8Array([10, 20, 30, 40]) },
    { reqId: 3, op: IO_OP_COMPUTE, status: IO_STATUS_OK, payload: new Uint8Array([50, 60, 70, 80]) },
  ]
  // Exact room for host (16 B) + 1 compute reply (16 B) = 32 B; second compute reply stays queued.
  const partial = mergeIoInSlabs(host, compute, 32)
  assert.equal(partial.taken, 1)
  assert.equal(partial.slab?.byteLength, 32)
  const full = mergeIoInSlabs(host, compute, 64)
  assert.equal(full.taken, 2)
  assert.equal(full.slab?.byteLength, 48)
  const v = new DataView(full.slab!)
  assert.equal(v.getUint32(0, true), 1)
  assert.equal(v.getUint32(16, true), 2)
  assert.equal(v.getUint16(22, true), IO_OP_COMPUTE)
  assert.equal(v.getUint32(32, true), 3)
})

test('writeInput writes INPUT_COMPUTE flag and computeWorkers byte at offset 94', () => {
  const buf = new ArrayBuffer(128)
  const view = new DataView(buf)
  writeInput(view, 0, {
    width: 800,
    height: 600,
    dpr: 1,
    flags: INPUT_COMPUTE,
    keysLo: 0,
    keysHi: 0,
    keysPressedLo: 0,
    keysPressedHi: 0,
    mouseDx: 0,
    mouseDy: 0,
    mouseX: 0,
    mouseY: 0,
    wheelY: 0,
    mouseButtons: 0,
    touchMoveX: 0,
    touchMoveY: 0,
    netRole: 0,
    netPeerId: 0,
    netPeerCount: 0,
    netConnected: 0,
    timeMs: 0,
    computeWorkers: 6,
  })
  assert.notEqual(view.getUint32(12, true) & INPUT_COMPUTE, 0)
  assert.equal(view.getUint8(94), 6)
  assert.equal(view.getUint8(95), 0)
})

test('worker.ts dispatches IO_OP_COMPUTE across attached MessagePorts and delivers sorted replies', async () => {
  const { buildTestWasm } = await import('./wasm-fixture.ts')
  type Posted = { type: string; hasCompute?: boolean; frame?: { ioOut?: ArrayBuffer }; message?: string }
  const posts: Posted[] = []
  const scope = {
    postMessage: (message: Posted) => posts.push(message),
  } as unknown as {
    onmessage: (event: { data: unknown }) => Promise<void>
  }
  const prevSelf = (globalThis as { self?: unknown }).self
  Object.assign(globalThis, { self: scope })
  const realInst = WebAssembly.instantiate
  let simMem!: WebAssembly.Memory
  let stepIndex = 0
  let sawFlags = 0
  let sawWorkers = 0
  const receivedIoIn: Array<{ reqId: number; status: number; op: number; val?: number }> = []
  try {
    await import('../src/sandbox/worker.ts')
    Object.assign(WebAssembly, {
      instantiate: async (module: WebAssembly.Module, imports: WebAssembly.Imports) => {
        const inst = await realInst(module, imports)
        const ex = inst.exports as Record<string, unknown>
        simMem = ex.memory as WebAssembly.Memory
        const origInit = ex.init as (seed: number, role: number) => number
        const origStep = ex.step as (dt: number) => number
        return {
          exports: {
            ...ex,
            alloc_job: () => 4096,
            run_job: () => 4096,
            init: (seed: number, role: number) => {
              const hdr = origInit(seed, role)
              const v = new DataView(simMem.buffer)
              // Configure io_in at 16384 (cap 4096) and io_out at 20480 (cap 4096).
              v.setUint32(hdr + 100, 16384, true)
              v.setUint32(hdr + 104, 4096, true)
              v.setUint32(hdr + 112, 20480, true)
              v.setUint32(hdr + 116, 4096, true)
              return hdr
            },
            step: (dt: number) => {
              const v = new DataView(simMem.buffer)
              sawFlags = v.getUint32(256 + 12, true)
              sawWorkers = v.getUint8(256 + 94)
              const ioInLen = v.getUint32(64 + 108, true)
              let off = 0
              while (off + 12 <= ioInLen) {
                const reqId = v.getUint32(16384 + off, true)
                const status = v.getUint16(16384 + off + 4, true)
                const op = v.getUint16(16384 + off + 6, true)
                const len = v.getUint32(16384 + off + 8, true)
                const val = len === 4 ? v.getUint32(16384 + off + 12, true) : undefined
                receivedIoIn.push({ reqId, status, op, val })
                off += (12 + len + 3) & ~3
              }
              if (stepIndex === 0) {
                // Submit two compute jobs (reqId 20 then reqId 10) + one non-compute op (reqId 99, op 5).
                v.setUint32(20480 + 0, 20, true)
                v.setUint16(20480 + 4, IO_OP_COMPUTE, true)
                v.setUint16(20480 + 6, 1, true)
                v.setUint32(20480 + 8, 4, true)
                v.setUint32(20480 + 12, 7, true)
                v.setUint32(20480 + 16, 10, true)
                v.setUint16(20480 + 20, IO_OP_COMPUTE, true)
                v.setUint16(20480 + 22, 1, true)
                v.setUint32(20480 + 24, 4, true)
                v.setUint32(20480 + 28, 21, true)
                v.setUint32(20480 + 32, 99, true)
                v.setUint16(20480 + 36, IO_OP_STATUS, true)
                v.setUint16(20480 + 38, 0, true)
                v.setUint32(20480 + 40, 0, true)
                v.setUint32(64 + 120, 44, true)
              }
              stepIndex++
              return origStep(dt)
            },
          },
        }
      },
    })
    await scope.onmessage({ data: { type: 'init', wasm: buildTestWasm(), seed: 1, role: 0 } })
    const ready = posts.at(-1)
    assert.equal(ready?.type, 'ready', ready?.message)
    assert.equal(ready?.hasCompute, true)

    const ch0 = new MessageChannel()
    const ch1 = new MessageChannel()
    const portHits = [0, 0]
    let doneCount = 0
    let resolveBoth!: () => void
    const bothDone = new Promise<void>((r) => {
      resolveBoth = r
    })
    try {
      for (const [idx, p] of [ch0.port1, ch1.port1].entries()) {
        p.onmessage = ({ data }: MessageEvent<{ reqId: number; kind: number; payload: ArrayBuffer }>) => {
          portHits[idx]++
          const x = new DataView(data.payload).getUint32(0, true)
          const out = new ArrayBuffer(4)
          new DataView(out).setUint32(0, x * 2, true)
          // Deliberately finish port 0 after port 1 to verify deterministic reqId sorting.
          setTimeout(() => {
            p.postMessage({ reqId: data.reqId, status: IO_STATUS_OK, payload: out }, [out])
            if (++doneCount === 2) resolveBoth()
          }, idx === 0 ? 15 : 2)
        }
      }
      await scope.onmessage({ data: { type: 'attachCompute', ports: [ch0.port2, ch1.port2] } })

      const input = {
        width: 640, height: 360, dpr: 1, flags: 0,
        keysLo: 0, keysHi: 0, keysPressedLo: 0, keysPressedHi: 0,
        mouseDx: 0, mouseDy: 0, mouseX: 0, mouseY: 0, wheelY: 0, mouseButtons: 0,
        touchMoveX: 0, touchMoveY: 0, netRole: 0, netPeerId: 0, netPeerCount: 0, netConnected: 0, timeMs: 16,
      }
      await scope.onmessage({ data: { type: 'step', dtMs: 16, input } })
      assert.notEqual(sawFlags & INPUT_COMPUTE, 0)
      assert.equal(sawWorkers, 2)
      // Only the non-compute op=5 frame should remain in frame.ioOut.
      const f1 = posts.at(-1)?.frame
      assert.ok(f1?.ioOut)
      const remaining = parseIoOut(f1!.ioOut!)
      assert.equal(remaining.length, 1)
      assert.equal(remaining[0].reqId, 99)
      assert.equal(remaining[0].op, IO_OP_STATUS)

      // Wait for both ports to reply (plus a microtask tick for worker port delivery), then step again.
      await bothDone
      await new Promise((r) => setTimeout(r, 15))
      await scope.onmessage({ data: { type: 'step', dtMs: 16, input } })
      assert.deepEqual(portHits, [1, 1], 'burst jobs must spread evenly across both compute workers')
      assert.deepEqual(receivedIoIn, [
        { reqId: 10, status: IO_STATUS_OK, op: IO_OP_COMPUTE, val: 42 },
        { reqId: 20, status: IO_STATUS_OK, op: IO_OP_COMPUTE, val: 14 },
      ])
    } finally {
      await scope.onmessage({ data: { type: 'attachCompute', ports: [] } })
      ch0.port1.close()
      ch1.port1.close()
      ch0.port2.close()
      ch1.port2.close()
    }
  } finally {
    Object.assign(WebAssembly, { instantiate: realInst })
    Object.assign(globalThis, { self: prevSelf })
  }
})
