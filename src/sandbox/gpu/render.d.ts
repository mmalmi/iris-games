import type { SandboxRenderer } from '../renderer.ts'
import type { GameShaders } from '../lighting.ts'

export interface GpuBuildProgress {
  doneCount: number
  totalCount: number
}

export declare function gameRenderer(
  shaders: GameShaders,
  onProgress?: (fraction: number, info?: GpuBuildProgress) => void,
): typeof SandboxRenderer
