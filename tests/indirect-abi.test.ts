import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ABI_MAGIC,
  ABI_VERSION,
  DRAW_INDIRECT_GROUP,
  INPUT_GPU_INDIRECT,
  MESH_OP_INSTANCES,
  readHeader,
  readMeshOps,
} from '../src/sandbox/abi.ts'
import { extractFrustumPlanes } from '../src/sandbox/gpu/indirect.js'

test('readMeshOps decodes MESH_OP_INSTANCES (op=3) and rejects invalid bounds', () => {
  const mem = new ArrayBuffer(65536)
  const u32 = new Uint32Array(mem)
  const f32 = new Float32Array(mem)

  // AbiHeader at 0
  u32[0] = ABI_MAGIC
  u32[1] = ABI_VERSION
  u32[2] = 256 // inputPtr
  u32[3] = 512 // scenePtr
  u32[4] = 1024 // meshOpsPtr
  u32[5] = 28 // meshOpsLen (one 28-byte MESH_OP_INSTANCES record)

  // Write 2 instances (160 bytes) at offset 2048
  const instBase = 2048 >> 2
  for (let i = 0; i < 2; i++) {
    const o = instBase + i * 20
    f32[o + 0] = 2.5 + i // cullRadius
    f32[o + 1] = 250.0 // maxDist
    u32[o + 2] = 0xff804020 // tint
    u32[o + 3] = 0
    f32[o + 4] = 1
    f32[o + 9] = 1
    f32[o + 14] = 1
    f32[o + 19] = 1
    f32[o + 16] = i * 10
  }

  // Write MESH_OP_INSTANCES record at 1024
  const opBase = 1024 >> 2
  u32[opBase + 0] = MESH_OP_INSTANCES | (7 << 16) // op=3, texId=7
  u32[opBase + 1] = 42 // groupId
  u32[opBase + 2] = 4096 // drawFlags (shadow caster)
  u32[opBase + 3] = 2048 // instPtr
  u32[opBase + 4] = 2 // instCount
  u32[opBase + 5] = 9 // auxId
  u32[opBase + 6] = 12 // targetMeshId

  const view = new DataView(mem)
  const bytes = new Uint8Array(mem)
  const header = readHeader(view, 0)
  const ops = readMeshOps(view, bytes, header.meshOpsPtr, header.meshOpsLen, [])
  assert.equal(ops.length, 1)
  const op = ops[0]!
  assert.equal(op.op, MESH_OP_INSTANCES)
  if (op.op === MESH_OP_INSTANCES) {
    assert.equal(op.groupId, 42)
    assert.equal(op.texId, 7)
    assert.equal(op.auxId, 9)
    assert.equal(op.targetMeshId, 12)
    assert.equal(op.flags, 4096)
    assert.equal(op.instanceCount, 2)
    assert.equal(op.instances.byteLength, 160)
    const outF = new Float32Array(op.instances)
    assert.equal(outF[0], 2.5)
    assert.equal(outF[20], 3.5)
    assert.equal(outF[36], 10)
  }

  // Zero-instance op deletes the group even with targetMeshId=0
  u32[opBase + 4] = 0
  u32[opBase + 6] = 0
  const delOps = readMeshOps(view, bytes, header.meshOpsPtr, header.meshOpsLen, [])
  assert.equal(delOps.length, 1)
  assert.equal(delOps[0]!.op, MESH_OP_INSTANCES)

  // Non-zero instances with targetMeshId=0 must fail
  u32[opBase + 4] = 1
  u32[opBase + 6] = 0
  assert.throws(
    () => readMeshOps(view, bytes, header.meshOpsPtr, header.meshOpsLen, []),
    /Invalid target mesh ID/,
  )

  assert.equal(INPUT_GPU_INDIRECT, 1 << 23)
  assert.equal(DRAW_INDIRECT_GROUP, 1 << 30)
})

test('extractFrustumPlanes extracts 6 normalized WebGPU z=[0,1] frustum planes', () => {
  // Identity projection maps [-1,1]x[-1,1]x[0,1] directly into clip space.
  const id = new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ])
  const planes = new Float32Array(24)
  extractFrustumPlanes(id, planes, 0)
  const testPoint = (x: number, y: number, z: number, r = 0) => {
    for (let p = 0; p < 6; p++) {
      const d = planes[p * 4]! * x + planes[p * 4 + 1]! * y + planes[p * 4 + 2]! * z + planes[p * 4 + 3]!
      if (d < -r) return false
    }
    return true
  }
  assert.equal(testPoint(0, 0, 0.5), true)
  assert.equal(testPoint(0.9, -0.9, 0.05), true)
  assert.equal(testPoint(1.5, 0, 0.5), false) // outside right
  assert.equal(testPoint(-1.5, 0, 0.5), false) // outside left
  assert.equal(testPoint(0, 0, -0.2), false) // behind near plane (z < 0)
  assert.equal(testPoint(0, 0, 1.2), false) // past far plane (z > 1)
  assert.equal(testPoint(1.2, 0, 0.5, 0.3), true) // sphere radius intersects right plane
})
