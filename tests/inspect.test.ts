import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { inspectWasmProject } from '../scripts/inspect.ts'
import { buildTestWasm } from './wasm-fixture.ts'

test('inspectWasmProject validates and profiles a wasm-v1 project headlessly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'iris-inspect-'))
  try {
    await writeFile(
      join(dir, 'game.json'),
      JSON.stringify({
        engine: 'wasm-v1',
        title: 'Inspect Test',
        objective: 'Verify headless inspection report.',
      }),
    )
    await writeFile(join(dir, 'game.wasm'), buildTestWasm())

    const report = await inspectWasmProject({ projectDir: dir, wasmOnly: true, frames: 30 })
    assert.equal(report.ok, true)
    assert.equal(report.mode, 'wasm')
    assert.equal(report.title, 'Inspect Test')
    assert.equal(report.frames, 30)
    assert.equal(report.render.renderFrames, 30)
    assert.ok(report.render.maxHudBytes >= 24)
    assert.ok(report.memoryBytes.initial >= 131072)
    assert.equal(report.memoryBytes.growth, 0)
    assert.equal(report.errors.length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
