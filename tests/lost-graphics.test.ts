import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import type { MeshInstances, MeshUpload } from '../src/sandbox/abi.ts'
import { FORGET_MS, Kept, LOSSES, mayReopen } from '../src/sandbox/gpu/kept.js'

const shape = (meshId: number, bytes = 8): MeshUpload => ({
  op: 1, meshId, texId: 0, flags: 0, vertexCount: 3, indexCount: 3, vertices: new ArrayBuffer(bytes), indices: new ArrayBuffer(4),
})
const list = (groupId: number, instanceCount: number): MeshInstances => ({
  op: 3, groupId, targetMeshId: 7, texId: 0, auxId: 0, flags: 0, instanceCount, instances: new ArrayBuffer(16),
})
const picture = (texId: number) => ({ texId, width: 1, height: 1, flags: 0, rgba: new ArrayBuffer(4) })

describe('a lost graphics device', () => {
  it('leaves every shape, list and picture that the game still uses, and gives back what was replaced', () => {
    const kept = new Kept(), spare: ArrayBuffer[] = []
    const [first, second, other] = [shape(7), shape(7, 24), shape(9)]
    for (const op of [first, second, other]) kept.mesh(op, spare)
    assert.deepEqual(spare, [first.vertices, first.indices], 'only the replaced shape goes back to the worker')
    assert.deepEqual(kept.meshOps(), [second, other])
    kept.mesh({ op: 2, meshId: 9 }, spare)
    assert.deepEqual(kept.meshOps(), [second], 'a deleted shape is forgotten')
    const herd = list(4, 1)
    kept.mesh(herd, spare)
    assert.deepEqual(kept.meshOps(), [second, herd], 'lists come after the shapes they repeat')
    kept.mesh(list(4, 0), spare)
    assert.deepEqual(kept.meshOps(), [second])

    const [old, now] = [picture(3), picture(3)]
    spare.length = 0
    kept.picture(old, spare)
    kept.picture(now, spare)
    assert.deepEqual(spare, [old.rgba])
    assert.deepEqual(kept.pictureOps(), [now])
    assert.equal(kept.bytes, 24 + 4 + 4)
    kept.dropPicture(3)
    assert.equal(kept.pictureOps().length, 0)
  })

  it('is opened again, but not for ever when it goes at once each time', () => {
    const times: number[] = []
    for (let i = 0; i < LOSSES; i++) assert.ok(mayReopen(times, i * 1000))
    assert.ok(!mayReopen(times, LOSSES * 1000))
    assert.ok(mayReopen(times, LOSSES * 1000 + FORGET_MS + 1), 'a loss long ago counts no more')
  })

  it('leaves a simple picture that poses bodies and reads no perspective from the numbers a game hides in a matrix', () => {
    const src = readFileSync(new URL('../src/sandbox/renderer.ts', import.meta.url), 'utf8')
    assert.match(src, /vec4 wp = vec4\(\(model \* vec4\(aPos, 1\.0\)\)\.xyz, 1\.0\);/)
    assert.match(src, /model = uModel \* \(bone\(aJoints\.x\)/)
  })
})
