import type { MeshOp, TexUpload } from '../abi.ts'

export const LOSSES: number
export const FORGET_MS: number
export const WAITS_MS: number[]
export function mayReopen(times: number[], now: number): boolean
export class Kept {
  mesh(op: MeshOp, spare: ArrayBuffer[]): void
  picture(op: TexUpload, spare: ArrayBuffer[]): void
  dropPicture(texId: number): void
  meshOps(): MeshOp[]
  pictureOps(): TexUpload[]
  readonly bytes: number
}
