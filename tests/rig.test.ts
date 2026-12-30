import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MODEL_LIMIT, prepareGlb } from '../src/items/glb.ts'
import { isRigged, prepareRig } from '../src/items/rig.ts'
import { riggedOutfit } from './rigged-outfit.ts'

/** Reads the record as a game does. */
function decode(bytes: Uint8Array) {
  const b = Buffer.from(bytes)
  assert.equal(b.toString('latin1', 0, 4), 'IMD3')
  const n = b.readUInt16LE(8),
    count = b.readUInt32LE(10)
  assert.equal(b[14], 68, 'only a skin and names')
  let p = 18 + b[15]!
  const text = () => {
    const s = b.toString('utf8', p + 1, p + 1 + b[p]!)
    p += 1 + b[p]!
    return s
  }
  const verts = Array.from({ length: n }, (_, i) => {
    const at = p + i * 18,
      skin = p + n * 18 + i * 8
    return {
      at: [0, 4, 8].map((k) => b.readFloatLE(at + k)),
      normal: [12, 13, 14].map((k) => b.readInt8(at + k)),
      rgb: [...b.subarray(at + 15, at + 18)],
      joints: [...b.subarray(skin, skin + 4)],
      weights: [...b.subarray(skin + 4, skin + 8)],
    }
  })
  p += n * 26
  const indices = Array.from({ length: count }, (_, i) => b.readUInt16LE(p + i * 2))
  p += count * 2
  const joints = Array.from({ length: b[p++]! }, () => {
    const f = Array.from({ length: 26 }, (_, k) => b.readFloatLE(p + 1 + k * 4))
    const joint = { parent: b.readInt8(p), t: f.slice(0, 3), r: f.slice(3, 7), s: f.slice(7, 10), bind: f.slice(10), name: '' }
    p += 105
    return joint
  })
  assert.equal(b[p++], joints.length)
  for (const j of joints) j.name = text()
  const parts = Array.from({ length: b[p++]! }, () => {
    const part = { name: text(), first: b.readUInt32LE(p), count: b.readUInt32LE(p + 4) }
    p += 8
    return part
  })
  assert.equal(p, b.length)
  return { id: b.readUInt32LE(4), verts, indices, joints, parts }
}
const near = (a: number[], b: number[], most = 1e-4) =>
  assert.ok(a.every((v, i) => Math.abs(v - b[i]!) < most), a.join() + ' is not ' + b.join())

test('a rigged outfit keeps its shape, colors, bones and names', () => {
  const glb = riggedOutfit()
  assert.ok(isRigged(glb) && !isRigged(new Uint8Array(40)))
  assert.throws(() => prepareGlb(glb, 'Hero'), /Apply rigging/)
  const model = prepareRig(glb, 'Hero')
  assert.equal(model.axis, 1)
  assert.ok(Math.abs(model.source - 1.807) < 0.01, 'metres, ' + model.source)
  const bytes = model.encode()
  assert.ok(bytes.length <= MODEL_LIMIT, bytes.length + ' bytes')
  assert.deepEqual(bytes, prepareRig(glb, 'Hero').encode())
  const { id, verts, indices, joints, parts } = decode(bytes)
  assert.ok(id >= 256 && Math.max(...indices) === verts.length - 1)
  assert.deepEqual(parts.map((p) => p.name), ['Armature/Outfit_Man/Man outfit', 'Armature/Outfit_Woman/Woman outfit'])
  assert.deepEqual(parts.map((p) => p.first + p.count), [parts[1]!.first, indices.length])
  assert.equal(joints.length, 42)
  // +Y is up and +Z ahead, whatever the armature is turned by. The left is on +X.
  const spots = joints.map((j) => j.bind.slice(12, 15).map((c) => -c))
  const foot = Math.min(...verts.map((v) => v.at[1]!))
  assert.ok(Math.abs(foot) < 1e-6)
  const find = (name: string) => joints.findIndex((j) => j.name === 'mixamorig:' + name)
  near(spots[find('LeftForeArm')]!.map((c, k) => c - spots[find('RightForeArm')]![k]!), [0.94, 0, 0])
  near(spots[find('LeftToeBase')]!.map((c, k) => c - spots[find('LeftFoot')]![k]!), [0, -0.06, 0.14])
  joints.forEach((j, i) => {
    assert.ok(j.parent < i, 'parents come first')
    near([...j.r, ...j.s], [0, 0, 0, 1, 1, 1, 1])
    near(j.t, j.parent < 0 ? spots[i]! : spots[i]!.map((c, k) => c - spots[j.parent]![k]!))
  })
  for (const v of verts) {
    assert.equal(v.weights.reduce((a, b) => a + b), 255)
    assert.ok(Math.abs(Math.hypot(...v.normal) - 127) < 2)
  }
  assert.ok(new Set(verts.map((v) => v.rgb.join())).size >= 8)
  // The middle of the elbow follows both halves of the arm.
  assert.ok(verts.some((v) => v.weights[0]! < 140 && [v.joints[0], v.joints[1]].includes(find('LeftArm')) && [v.joints[0], v.joints[1]].includes(find('LeftForeArm'))))
})

test('the finest bones give way where there are too many, and their skin goes on with the hand', () => {
  const { joints, verts } = decode(prepareRig(riggedOutfit({ sexes: ['Man'], fingers: 5 }), 'Hero').encode())
  assert.equal(joints.length, 61)
  const many = decode(prepareRig(riggedOutfit({ fingers: 3 }), 'Heroes').encode())
  assert.equal(many.joints.length, 64)
  for (const name of ['Hips', 'Head', 'LeftHand', 'RightToeBase'])
    assert.equal(many.joints.filter((j) => j.name === 'mixamorig:' + name).length, 2, name)
  for (const v of [...verts, ...many.verts]) assert.ok(Math.max(...v.joints) < 64)
})

test('a mesh without weights goes with the bone that it hangs on', () => {
  const glb = riggedOutfit({ sexes: ['Man'] })
  const view = new DataView(glb.buffer)
  const end = 20 + view.getUint32(12, true)
  const doc = JSON.parse(new TextDecoder().decode(glb.subarray(20, end)))
  const head = doc.nodes.findIndex((n: { name: string }) => n.name === 'mixamorig:Head')
  const { JOINTS_0: _j, WEIGHTS_0: _w, ...attributes } = doc.meshes[0].primitives[0].attributes
  doc.meshes.push({ name: 'Crown', primitives: [{ ...doc.meshes[0].primitives[0], attributes }] })
  doc.nodes.push({ name: 'Crown', mesh: 1, scale: [0.1, 0.1, 0.1] })
  doc.nodes[head].children = [doc.nodes.length - 1]
  const json = new TextEncoder().encode(JSON.stringify(doc))
  const length = (json.length + 3) & ~3
  const out = new Uint8Array(20 + length + glb.length - end).fill(32)
  out.set(glb.subarray(0, 20))
  out.set(json, 20)
  out.set(glb.subarray(end), 20 + length)
  new DataView(out.buffer).setUint32(8, out.length, true)
  new DataView(out.buffer).setUint32(12, length, true)
  const { verts, indices, parts, joints } = decode(prepareRig(out, 'Hero').encode())
  const part = parts.find((p) => /mixamorig:Head\/Crown\/Crown$/.test(p.name))!
  const crown = new Set(indices.slice(part.first, part.first + part.count))
  for (const i of crown) {
    assert.equal(joints[verts[i]!.joints[0]!]!.name, 'mixamorig:Head')
    assert.equal(verts[i]!.weights[0], 255)
  }
})

test('broken and boundless files are refused', () => {
  const glb = riggedOutfit({ sexes: ['Man'] })
  const end = 20 + new DataView(glb.buffer).getUint32(12, true)
  const patched = (change: (doc: any) => void) => {
    const doc = JSON.parse(new TextDecoder().decode(glb.subarray(20, end)))
    change(doc)
    const json = Buffer.from(JSON.stringify(doc))
    const length = (json.length + 3) & ~3
    const out = Buffer.concat([glb.subarray(0, 20), json, Buffer.alloc(length - json.length, 32), glb.subarray(end)])
    out.writeUInt32LE(out.length, 8)
    out.writeUInt32LE(length, 12)
    return new Uint8Array(out)
  }
  assert.ok(prepareRig(patched(() => {}), 'Hero'))
  for (const change of [
    (d: any) => d.scenes[0].nodes.push(d.scenes[0].nodes[0]),
    (d: any) => (d.skins[0].joints[3] = 999),
    (d: any) => (d.skins[0].joints = d.skins[0].joints.slice(0, 3)),
    (d: any) => (d.accessors[2].count = 1e9),
    (d: any) => (d.nodes[1].translation = [0, 0, null]),
    (d: any) => (d.extensionsRequired = ['KHR_draco_mesh_compression']),
    (d: any) => delete d.nodes.at(-2).skin,
  ])
    assert.throws(() => prepareRig(patched(change), 'Hero'))
})
