import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

function createWorklet(outputRate = 48000) {
  let ProcessorCtor: any
  const ctx = vm.createContext({
    Float32Array,
    Int16Array,
    ArrayBuffer,
    Math,
    sampleRate: outputRate,
    AudioWorkletProcessor: class {
      port = {
        onmessage: null as ((ev: { data: any }) => void) | null,
        postMessage: () => {},
      }
    },
    registerProcessor(_name: string, ctor: any) {
      ProcessorCtor = ctor
    },
  })
  const src = readFileSync(new URL('../public/pcm-worklet.js', import.meta.url), 'utf8')
  vm.runInContext(src, ctx)
  assert.ok(ProcessorCtor, 'sandbox-pcm-processor should register')
  return new ProcessorCtor()
}

function makeChunk(frames: number, value = 12000) {
  const pcm = new Int16Array(frames * 2)
  for (let i = 0; i < frames; i++) {
    pcm[i * 2] = value
    pcm[i * 2 + 1] = value
  }
  return pcm.buffer
}

function pullBlock(proc: any, n = 128) {
  const outL = new Float32Array(n)
  const outR = new Float32Array(n)
  proc.process([], [[outL, outR]])
  return { outL, outR }
}

test('pcm-worklet expands jitter buffer cushion on underrun and rides through 100 ms gaps', () => {
  const proc = createWorklet(44100)
  const rate = 44100
  const initialTarget = proc.targetSec
  assert.ok(initialTarget >= 0.06, `expected >=60ms initial prime, got ${initialTarget}`)

  // Feed 80 ms of audio and confirm playback starts cleanly once primed.
  proc.port.onmessage({ data: { buf: makeChunk(Math.round(rate * 0.08)), rate } })
  const first = pullBlock(proc)
  assert.ok(first.outL[127] > 0.1, 'worklet should output audio once primed')

  // Drain past empty to force an underrun; targetSec must grow (never shrink to 20 ms).
  for (let i = 0; i < 40; i++) pullBlock(proc)
  assert.ok(
    proc.targetSec > initialTarget + 0.03,
    `expected targetSec to expand after underrun (${initialTarget} -> ${proc.targetSec})`,
  )

  // Force one more underrun so targetSec exceeds 120 ms, then verify a 110 ms visual stall stays glitch-free.
  proc.port.onmessage({ data: { buf: makeChunk(Math.round(rate * 0.12)), rate } })
  for (let i = 0; i < 60; i++) pullBlock(proc)
  assert.ok(proc.targetSec >= 0.14, `expected >=140ms cushion after repeated underruns, got ${proc.targetSec}`)

  // Re-prime with 160 ms and pull 110 ms without feeding new chunks: zero silence/dropouts.
  proc.port.onmessage({ data: { buf: makeChunk(Math.round(rate * 0.16)), rate } })
  const blocksFor110ms = Math.floor((rate * 0.11) / 128)
  for (let i = 0; i < blocksFor110ms; i++) {
    const { outL } = pullBlock(proc)
    if (i > 1) {
      assert.ok(outL[127] > 0.1, `expected uninterrupted audio at block ${i} during 110 ms stall`)
    }
  }
})

test('pcm-worklet crossfades backlog trims instead of introducing a step click', () => {
  const rate = 44100
  const proc = createWorklet(rate)
  // Prime with a steady positive level (+0.5) and pull two blocks so fade reaches 1.0.
  proc.port.onmessage({ data: { buf: makeChunk(Math.round(rate * 0.12), 16384), rate } })
  pullBlock(proc)
  const before = pullBlock(proc)
  const prevSample = before.outL[127]
  assert.ok(Math.abs(prevSample - 0.5) < 0.01)

  // Push >300 ms of inverted level (-0.5) to force a backlog trim from +0.5 into -0.5.
  proc.port.onmessage({ data: { buf: makeChunk(Math.round(rate * 0.32), -16384), rate } })
  const after = pullBlock(proc)
  let maxDelta = Math.abs(after.outL[0] - prevSample)
  for (let i = 1; i < after.outL.length; i++) {
    maxDelta = Math.max(maxDelta, Math.abs(after.outL[i] - after.outL[i - 1]))
  }
  assert.ok(
    maxDelta < 0.05,
    `backlog trim must crossfade smoothly without a hard step (max sample delta=${maxDelta.toFixed(4)})`,
  )
  assert.ok(after.outL[127] < -0.45, 'output should settle on the trimmed audio after the crossfade')
})
