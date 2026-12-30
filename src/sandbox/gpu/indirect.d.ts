export const MAX_INDIRECT_GROUPS_PER_FRAME: number
export function extractFrustumPlanes(vp: ArrayLike<number>, out: Float32Array, offset?: number): void
export class IndirectCuller {
  groups: Map<number, unknown>
  totalBytes: number
  indirectBuf: unknown
  constructor(device: unknown)
  notifyDrawBufferChanged(): void
  upload(op: unknown, maxBudget: number, currentMeshBytes: number): number
  dispatch(
    encoder: unknown,
    viewProj: ArrayLike<number>,
    cameraPos: ArrayLike<number>,
    shadowMaxDist: number,
    drawBuffer: unknown,
    active: unknown[],
  ): void
  dispose(): void
}
