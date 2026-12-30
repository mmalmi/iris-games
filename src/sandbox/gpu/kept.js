import { MESH_OP_INSTANCES, MESH_OP_UPLOAD } from '../abi.ts'

// What the game has handed over and still uses: shapes, instance lists and pictures. A graphics device can go at any time (a
// crash of the graphics process, a hung driver, a phone put to sleep), and all that lay in its memory goes with it, while the
// game sends each thing only once. The buffers come from the worker and would otherwise go straight back to it, so keeping
// them costs memory, but no copying. A buffer that has been replaced goes into `spare`.
export class Kept {
  meshes = new Map()
  groups = new Map()
  pictures = new Map()

  mesh(op, spare) {
    const lists = op.op === MESH_OP_INSTANCES
    const map = lists ? this.groups : this.meshes
    const id = lists ? op.groupId : op.meshId
    const old = map.get(id)
    if (old) free(old, spare)
    if (lists ? op.instanceCount > 0 : op.op === MESH_OP_UPLOAD && op.vertexCount > 0) map.set(id, op)
    else {
      map.delete(id)
      free(op, spare)
    }
  }

  picture(op, spare) {
    const old = this.pictures.get(op.texId)
    if (old) spare.push(old.rgba)
    this.pictures.set(op.texId, op)
  }

  /** The page has a picture of its own in this place now. */
  dropPicture(texId) {
    this.pictures.delete(texId)
  }

  meshOps() {
    return [...this.meshes.values(), ...this.groups.values()]
  }

  pictureOps() {
    return [...this.pictures.values()]
  }

  get bytes() {
    let n = 0
    for (const m of this.meshes.values()) n += m.vertices.byteLength + (m.indices?.byteLength ?? 0)
    for (const g of this.groups.values()) n += g.instances.byteLength
    for (const p of this.pictures.values()) n += p.rgba.byteLength
    return n
  }
}

function free(op, spare) {
  for (const b of [op.vertices, op.indices, op.instances]) if (b?.byteLength > 0) spare.push(b)
}

// How often a device may go before the game stays with the simple picture, and how long it takes to forget one.
export const LOSSES = 4
export const FORGET_MS = 5 * 60_000
// A crashed graphics process needs a moment before it hands out a device again.
export const WAITS_MS = [250, 1000, 3000, 8000]

/** Notes a loss at `now` in `times`; false when they come too often to go on. */
export function mayReopen(times, now) {
  while (times.length && now - times[0] > FORGET_MS) times.shift()
  times.push(now)
  return times.length <= LOSSES
}
