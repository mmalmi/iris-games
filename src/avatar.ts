import { animate, joint, type Motion } from './rig'
import type { Renderer, Shape } from './render'
import { mount, outfit } from './outfit'
import type { WearableId } from './equipment'
import type { V } from './math'
import { suit, distantSuit, Skin } from './suit'

const sides = [-1, 1]
type AvatarFrame = { model: Float32Array; bones: Float32Array; shapes: Shape[] }

export class AvatarRig {
  private cache = new Map<string, Shape>()
  private r: Renderer
  constructor(r: Renderer) {
    this.r = r
  }

  pose(
    model: Float32Array,
    motion: Motion,
    gear: readonly WearableId[] = [],
    distant = false,
    unlit = false,
  ): AvatarFrame {
    const rustic = gear.some((id) => id !== 'hammer' && id !== 'lantern')
    const shoes = gear.some((id) => mount(id) === 'leftFoot')
    const key = 'body:' + Number(distant) + Number(rustic) + Number(shoes)
    let body = this.cache.get(key)
    if (!body) {
      const mesh = distant ? distantSuit(rustic, shoes) : suit(rustic, shoes)
      body = this.r.upload(mesh, undefined, Uint8Array.from(mesh.weights))
      this.cache.set(key, body)
    }
    const shapes = [body]
    for (const id of gear) {
      for (const sign of mount(id) === 'leftFoot' ? sides : [1]) {
        const tag = id + sign + Number(distant) + (id === 'lantern' && unlit ? 'off' : '')
        let item = this.cache.get(tag)
        if (!item) {
          const piece = new Skin()
          piece.data = outfit(id, distant, sign, unlit).data
          const anchor = mount(id, sign)
          if (anchor === 'leftFoot' || anchor === 'rightFoot')
            piece.bind(joint[anchor], joint[anchor] - 1, 0.137, 0.212)
          else if (id === 'coat' || id === 'jacket') piece.coat()
          else if (id === 'cape') piece.bind(joint.hem, joint.chest, 0.45, 1.24)
          else if (id === 'lantern') piece.bind(joint.lantern)
          else piece.bind(joint[anchor])
          item = this.r.upload(piece, undefined, Uint8Array.from(piece.weights))
          this.cache.set(tag, item)
        }
        shapes.push(item)
      }
    }
    return { model, bones: animate(motion), shapes }
  }
  cast({ model, bones, shapes }: AvatarFrame) {
    this.r.pose(bones, true)
    for (const shape of shapes) this.r.cast(shape, model)
  }
  draw({ model, bones, shapes }: AvatarFrame, tint: V) {
    this.r.pose(bones, false)
    for (const shape of shapes) this.r.draw(shape, model, tint)
  }
}
