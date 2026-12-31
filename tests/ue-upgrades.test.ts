import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_STEP_UPLOAD_BYTES,
  MESH_MATERIAL_MASK,
  MESH_MATERIAL_SHIFT,
  MESH_OP_UPLOAD,
  MESH_SHADER_TAG_MASK,
  MESH_SHADER_TAG_SHIFT,
  MESH_SKINNED,
  MESH_TANGENT,
  SKINNED_TANGENT_VERTEX_BYTES,
  TANGENT_VERTEX_BYTES,
  TEX_ASTC_4X4,
  TEX_BC3,
  TEX_BC7,
  TEX_INDEXED,
  TEX_MIPMAP,
  TEX_NEAREST,
  TEX_OP_UPLOAD,
  compressedTextureBytes,
  readMeshOps,
  readTexOps,
  vertexStride,
} from '../src/sandbox/abi.ts'
import { gameShaders } from '../src/sandbox/lighting.ts'
import {
  IMD3_FLAG_ANIM,
  IMD3_FLAG_MORPH,
  IMD3_FLAG_SKIN,
  IMD3_FLAG_SOCKETS,
  IMD3_FLAG_TANGENT,
  IMD3_FLAG_UV,
  convertRichGlb,
} from '../src/items/glb.ts'

const okWgsl = 'fn main() { for(var i=0u;i<4u;i++){let x=i;} }'

function packShaders(extra: Record<string, unknown>) {
  function leb(n: number): number[] {
    return n < 128 ? [n] : [(n & 127) | 128, ...leb(n >>> 7)]
  }
  const bytes = Buffer.from(JSON.stringify({ world: okWgsl, lens: okWgsl, ...extra }))
  const section = [11, ...Buffer.from('iris.gpu.v1'), ...bytes]
  return new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 0, ...leb(section.length), ...section])
}

test('iris.gpu.v1 validates named material shaders and rejects unsafe WGSL inside materials', () => {
  const valid = gameShaders(
    packShaders({
      tierVariants: true,
      materials: [
        { name: 'ocean', stage: 'mist', fragment: 'oceanFrag', wgsl: okWgsl, lean: true },
        { name: 'character_pbr', stage: 'solid', fragment: 'charFrag', vertex: 'charVert', skinVertex: 'charSkin', tangent: true },
      ],
    }),
  )
  assert.ok(valid)
  assert.equal(valid.materials?.length, 2)
  assert.equal(valid.materials![0]!.name, 'ocean')
  assert.equal(valid.materials![0]!.stage, 'mist')
  assert.equal(valid.materials![0]!.tierVariants, true)
  assert.equal(valid.materials![0]!.lean, true)
  assert.equal(valid.materials![1]!.tangent, true)
  assert.equal(valid.materials![1]!.skinVertex, 'charSkin')

  // Rejects compute/loop inside standalone material wgsl, bad names, bad stages, or >15 materials.
  assert.equal(
    gameShaders(packShaders({ materials: [{ name: 'bad', stage: 'solid', fragment: 'f', wgsl: 'fn f(){while(true){}}' }] })),
    undefined,
  )
  assert.equal(
    gameShaders(packShaders({ materials: [{ name: 'bad', stage: 'compute', fragment: 'f' }] })),
    undefined,
  )
  assert.equal(
    gameShaders(packShaders({ materials: [{ name: 'bad name', stage: 'solid', fragment: 'f' }] })),
    undefined,
  )
  assert.equal(
    gameShaders(
      packShaders({
        materials: Array.from({ length: 16 }, (_, i) => ({ name: `m${i}`, stage: 'solid', fragment: 'f' })),
      }),
    ),
    undefined,
  )
})

test('ABI decodes MESH_TANGENT (52 B / 60 B) and compressed BC7/BC3/ASTC textures', () => {
  assert.equal(vertexStride(0), 36)
  assert.equal(vertexStride(MESH_SKINNED), 44)
  assert.equal(vertexStride(MESH_TANGENT), TANGENT_VERTEX_BYTES)
  assert.equal(vertexStride(MESH_SKINNED | MESH_TANGENT), SKINNED_TANGENT_VERTEX_BYTES)

  const mem = new Uint8Array(4096)
  const view = new DataView(mem.buffer)
  // Upload 2 skinned+tangent vertices (120 bytes) at offset 256 with a 16-bit semantic shader tag.
  assert.equal(MESH_SHADER_TAG_SHIFT, 16)
  assert.equal(MESH_SHADER_TAG_MASK, 0xffff0000)
  assert.equal((MESH_SHADER_TAG_MASK & MESH_MATERIAL_MASK) >>> 0, 0)
  const taggedFlags = (MESH_SKINNED | MESH_TANGENT | (3 << MESH_MATERIAL_SHIFT) | (0x80a5 << MESH_SHADER_TAG_SHIFT)) >>> 0
  assert.equal(vertexStride(taggedFlags), SKINNED_TANGENT_VERTEX_BYTES)
  view.setUint16(0, MESH_OP_UPLOAD, true)
  view.setUint16(2, 1, true)
  view.setUint32(4, 7, true)
  view.setUint32(8, taggedFlags, true)
  view.setUint32(12, 256, true)
  view.setUint32(16, 2, true)
  view.setUint32(20, 0, true)
  view.setUint32(24, 0, true)
  const transfer: Transferable[] = []
  const meshes = readMeshOps(view, mem, 0, 28, transfer)
  assert.equal(meshes.length, 1)
  assert.equal(meshes[0]!.op === MESH_OP_UPLOAD && meshes[0]!.vertices.byteLength, 120)
  assert.equal(meshes[0]!.op === MESH_OP_UPLOAD && (meshes[0]!.flags >>> MESH_SHADER_TAG_SHIFT), 0x80a5)

  // 8x8 BC7 with mipmap chain: 8x8 (4 blks=64B) + 4x4 (1 blk=16B) + 2x2 (1 blk=16B) + 1x1 (1 blk=16B) = 112 B.
  assert.equal(compressedTextureBytes(8, 8, false), 64)
  assert.equal(compressedTextureBytes(8, 8, true), 112)
  view.setUint16(512, TEX_OP_UPLOAD, true)
  view.setUint16(514, 3, true)
  view.setUint16(516, 8, true)
  view.setUint16(518, 8, true)
  view.setUint32(520, TEX_BC7 | TEX_MIPMAP, true)
  view.setUint32(524, 600, true)
  const tOps = readTexOps(view, mem, 512, 16, [])
  assert.equal(tOps.length, 1)
  assert.equal(tOps[0]!.rgba.byteLength, 112)

  // Reject conflicting compression flags or non-multiple-of-4 dimensions.
  view.setUint32(520, TEX_BC7 | TEX_ASTC_4X4, true)
  assert.throws(() => readTexOps(view, mem, 512, 16, []))
  view.setUint32(520, TEX_BC3 | TEX_INDEXED | TEX_NEAREST, true)
  assert.throws(() => readTexOps(view, mem, 512, 16, []))
  view.setUint16(516, 6, true)
  view.setUint32(520, TEX_ASTC_4X4, true)
  assert.throws(() => readTexOps(view, mem, 512, 16, []))

  // Shared per-step upload byte budget blocks aliased ptr=0 OOM across mesh and texture ops.
  const hugeTexMem = new Uint8Array(64 * 1024)
  const hugeView = new DataView(hugeTexMem.buffer)
  const count = 40
  for (let i = 0; i < count; i++) {
    const off = i * 16
    hugeView.setUint16(off, TEX_OP_UPLOAD, true)
    hugeView.setUint16(off + 2, 1, true)
    hugeView.setUint16(off + 4, 128, true)
    hugeView.setUint16(off + 6, 128, true)
    hugeView.setUint32(off + 8, 0, true)
    hugeView.setUint32(off + 12, 0, true) // 64 KiB aliased slice each
  }
  const smallBudget = { remaining: 512 * 1024 }
  assert.throws(
    () => readTexOps(hugeView, hugeTexMem, 0, count * 16, [], undefined, smallBudget),
    /Frame upload budget exceeded/,
  )
  assert.ok(MAX_STEP_UPLOAD_BYTES >= 64 * 1024 * 1024)
})

function buildSyntheticRichGlb(): Uint8Array {
  const parts: Uint8Array[] = []
  const views: Array<{ buffer: number; byteOffset: number; byteLength: number }> = []
  const accessors: Array<{ bufferView: number; componentType: number; count: number; type: string }> = []
  let off = 0
  const push = (arr: ArrayBufferView, componentType: number, count: number, type: string) => {
    const pad = (4 - (off % 4)) % 4
    if (pad) {
      parts.push(new Uint8Array(pad))
      off += pad
    }
    const u8 = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength)
    views.push({ buffer: 0, byteOffset: off, byteLength: u8.byteLength })
    accessors.push({ bufferView: views.length - 1, componentType, count, type })
    parts.push(u8)
    off += u8.byteLength
    return accessors.length - 1
  }

  const pos = push(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 5126, 3, 'VEC3')
  const norm = push(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), 5126, 3, 'VEC3')
  const uv = push(new Float32Array([0, 0, 1, 0, 0, 1]), 5126, 3, 'VEC2')
  const jnt = push(new Uint8Array([0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]), 5121, 3, 'VEC4')
  const wgt = push(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]), 5126, 3, 'VEC4')
  const idx = push(new Uint16Array([0, 1, 2]), 5123, 3, 'SCALAR')
  const morphPos = push(new Float32Array([0, 0, 0, 0, 0.25, 0, 0, 0, 0.1]), 5126, 3, 'VEC3')
  const ibm = push(
    new Float32Array([
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -0.5, 0, 1,
    ]),
    5126,
    2,
    'MAT4',
  )
  const times = push(new Float32Array([0, 1]), 5126, 2, 'SCALAR')
  const rots = push(new Float32Array([0, 0, 0, 1, 0, 0.7071068, 0, 0.7071068]), 5126, 2, 'VEC4')

  const binLen = off
  const binPad = (4 - (binLen % 4)) % 4
  const binBuf = new Uint8Array(binLen + binPad)
  let p = 0
  for (const part of parts) {
    binBuf.set(part, p)
    p += part.byteLength
  }

  const doc = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0, 1, 3] }],
    nodes: [
      { mesh: 0, skin: 0 },
      { name: 'Root', translation: [0, 0, 0], children: [2] },
      { name: 'Upper', translation: [0, 0.5, 0] },
      { name: 'Snap_Hand', translation: [0.5, 0.8, 0] },
    ],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: pos, NORMAL: norm, TEXCOORD_0: uv, JOINTS_0: jnt, WEIGHTS_0: wgt },
            indices: idx,
            material: 0,
            targets: [{ POSITION: morphPos }],
          },
        ],
      },
    ],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [0.8, 0.4, 0.2, 1], metallicFactor: 0.5, roughnessFactor: 0.3 } }],
    skins: [{ joints: [1, 2], inverseBindMatrices: ibm }],
    animations: [
      {
        name: 'wave',
        samplers: [{ input: times, output: rots }],
        channels: [{ sampler: 0, target: { node: 2, path: 'rotation' } }],
      },
    ],
    buffers: [{ byteLength: binLen }],
    bufferViews: views,
    accessors,
  }
  const jsonRaw = new TextEncoder().encode(JSON.stringify(doc))
  const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4
  const jsonBuf = new Uint8Array(jsonRaw.byteLength + jsonPad)
  jsonBuf.set(jsonRaw)
  jsonBuf.fill(0x20, jsonRaw.byteLength)

  const total = 12 + 8 + jsonBuf.byteLength + 8 + binBuf.byteLength
  const out = new Uint8Array(total)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, 0x46546c67, true)
  dv.setUint32(4, 2, true)
  dv.setUint32(8, total, true)
  dv.setUint32(12, jsonBuf.byteLength, true)
  dv.setUint32(16, 0x4e4f534a, true)
  out.set(jsonBuf, 20)
  const binStart = 20 + jsonBuf.byteLength
  dv.setUint32(binStart, binBuf.byteLength, true)
  dv.setUint32(binStart + 4, 0x004e4942, true)
  out.set(binBuf, binStart + 8)
  return out
}

test('convertRichGlb encodes IMD3 with UV0, auto-derived tangents, skin, sparse morphs, clips, and sockets', () => {
  const glb = buildSyntheticRichGlb()
  const imd3 = convertRichGlb(glb, 'Hero')
  const dv = new DataView(imd3.buffer, imd3.byteOffset, imd3.byteLength)
  assert.equal(new TextDecoder().decode(imd3.subarray(0, 4)), 'IMD3')
  assert.ok(dv.getUint32(4, true) >= 256)
  assert.equal(dv.getUint16(8, true), 3)
  assert.equal(dv.getUint32(10, true), 3)
  const flags = imd3[14]!
  assert.equal(
    flags,
    IMD3_FLAG_UV | IMD3_FLAG_TANGENT | IMD3_FLAG_SKIN | IMD3_FLAG_MORPH | IMD3_FLAG_ANIM | IMD3_FLAG_SOCKETS,
  )
  const nameLen = imd3[15]!
  assert.equal(new TextDecoder().decode(imd3.subarray(16, 16 + nameLen)), 'Hero')
  // Verify PBR metallic (~128) and roughness (~77) follow title.
  assert.equal(imd3[16 + nameLen], 128)
  assert.equal(imd3[16 + nameLen + 1], 77)
})
