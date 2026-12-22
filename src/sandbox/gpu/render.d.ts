import type { SandboxRenderer } from '../renderer.ts'
import type { GameShaders } from '../lighting.ts'

export declare function gameRenderer(
  shaders: GameShaders,
  onProgress?: (fraction: number) => void,
): typeof SandboxRenderer
