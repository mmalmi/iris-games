export interface StartupProgressInput {
  hasGpuShaders: boolean
  assetCount: number
  gpu: number
  assets: number
  boot: number
  bootLabel?: string
  shaderBytes?: number
  gpuDone?: number
  gpuTotal?: number
  gpuSlow?: boolean
  previousPercent?: number
}

export interface StartupProgressView {
  label: string
  percent: number
}

const clamp01 = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0)

/**
 * Combine concurrent GPU pipeline compilation, eager asset decoding/upload, and
 * WASM worker boot into a single monotonic 5%..95% progress bar and truthful label.
 */
export function computeStartupProgress(input: StartupProgressInput): StartupProgressView {
  const gpu = input.hasGpuShaders ? clamp01(input.gpu) : 1
  const assets = input.assetCount > 0 ? clamp01(input.assets) : 1
  const boot = clamp01(input.boot)

  const shaderKb =
    typeof input.shaderBytes === 'number' && Number.isFinite(input.shaderBytes) && input.shaderBytes > 0
      ? input.shaderBytes / 1024
      : 0
  // Large WGSL bundles dominate cold startup relative to WASM worker init;
  // allocate unused asset weight and a bounded shader-size boost to GPU progress.
  const shaderBoost = shaderKb > 32 ? Math.min(10, Math.round(((shaderKb - 32) / 96) * 10)) : 0
  const gpuWeight = input.hasGpuShaders ? (input.assetCount > 0 ? 65 : 72) + shaderBoost : 0
  const assetWeight = input.assetCount > 0 ? (input.hasGpuShaders ? 10 : 40) : 0
  const bootWeight = Math.max(15, 100 - gpuWeight - assetWeight)
  const totalWeight = gpuWeight + assetWeight + bootWeight

  const fraction = (gpu * gpuWeight + assets * assetWeight + boot * bootWeight) / totalWeight
  const raw = Math.round(5 + fraction * 90)
  const percent = Math.max(input.previousPercent ?? 5, Math.min(95, raw))

  let label: string
  if (input.hasGpuShaders && gpu < 1) {
    if (
      input.gpuSlow &&
      typeof input.gpuTotal === 'number' &&
      input.gpuTotal > 0 &&
      typeof input.gpuDone === 'number' &&
      Math.floor(input.gpuDone) < input.gpuTotal
    ) {
      const done = Math.max(0, Math.floor(input.gpuDone))
      label = `Preparing graphics (${done}/${input.gpuTotal})…`
    } else {
      label = 'Preparing graphics…'
    }
  } else if (input.assetCount > 0 && assets < 1) {
    label = 'Loading assets…'
  } else if (boot < 1) {
    label = input.bootLabel || 'Generating world…'
  } else {
    label = 'Starting game…'
  }

  return { label, percent }
}
