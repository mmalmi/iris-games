// Protect the HUD's native resolution. Only the 3D canvas changes size.
// Use fine 8% steps (0.92x) over 500 ms windows for normal load, and multi-step crisis
// drops (<16 fps) down to 720p desktop / 360k mobile so struggling GPUs recover in <1.5 s.
const STEP = 0.92
const WINDOW_MS = 500
// Only ignore genuine pauses / tab switches (>1 s), never slow 2-6 fps GPUs!
const PAUSE_DT_MS = 1000
// Slower than this (31 fps) speed counts more than a sharp picture.
const SEVERE_MS = 32

export const RES_MODE_AUTO = 0
export const RES_MODE_NATIVE = 1
export const RES_MODE_75 = 2
export const RES_MODE_50 = 3

function fixedScaleForMode(mode: number): number | null {
  switch (mode & 3) {
    case RES_MODE_NATIVE:
      return 1
    case RES_MODE_75:
      return 0.75
    case RES_MODE_50:
      return 0.5
    default:
      return null
  }
}

export class RenderScale {
  private last = 0
  private elapsed = 0
  private frames = 0
  private slow = 0
  private fast = 0
  private level = 0
  private mode = RES_MODE_AUTO
  private recoverWindows = 6
  private boostWindows = 16
  private sinceRecoverMs = 60000
  private sinceBoostMs = 60000
  // Frame time and level before the latest run of steps down, and the frame time that fewer pixels did not shorten.
  private trialMs = 0
  private trialLevel = 0
  private heldMs = 0

  private width = 0
  private height = 0
  private base = 1
  private floor = 1
  private softFloor = 1
  private ceiling = 1
  private scale = 1
  outW = 1
  outH = 1

  private readonly pixels: number
  private readonly maxPixels: number
  private readonly minPixels: number
  private readonly softPixels: number
  // `softPixels` is as far as it goes while frames stay under `SEVERE_MS`.
  constructor(
    pixels: number,
    maxPixels = pixels,
    minPixels = Math.round(Math.min(pixels, 1920 * 1080) * (4 / 9)),
    softPixels = minPixels,
  ) {
    this.pixels = pixels
    this.maxPixels = maxPixels
    this.minPixels = Math.min(pixels, Math.max(1, minPixels))
    this.softPixels = Math.min(pixels, Math.max(this.minPixels, softPixels))
  }

  static forDisplay(coarsePointer: boolean, integratedGpu = false) {
    if (coarsePointer) return new RenderScale(900000, 900000, 360000)
    if (integratedGpu) {
      // Preserve crisp native resolution up to 1080p on integrated GPUs (Intel Iris Xe / UHD,
      // laptop AMD iGPUs), shedding shader quality tiers before downscaling pixels, while keeping
      // an 854x480 soft floor and 640x360 crisis floor when native pixels alone cannot hold FPS.
      return new RenderScale(1920 * 1080, 2560 * 1440, 640 * 360, 854 * 480)
    }
    return new RenderScale(2560 * 1440, 3840 * 2160, 1280 * 720, 1600 * 900)
  }

  get currentScale() {
    return this.scale
  }

  pause() {
    this.last = this.elapsed = this.frames = this.slow = this.fast = 0
  }

  updateSize(now: number, w: number, h: number, mode = RES_MODE_AUTO, preferQualityFirst = false) {
    const resMode = mode & 3
    const fixed = fixedScaleForMode(resMode)
    if (fixed !== null) {
      this.pause()
      this.trialMs = this.heldMs = 0
      this.level = 0
      this.recoverWindows = 6
      this.boostWindows = 16
      this.sinceRecoverMs = 60000
      this.sinceBoostMs = 60000
      this.mode = resMode
      this.width = w
      this.height = h
      this.scale = fixed
      this.last = now
      this.outW = Math.max(1, Math.round(w * fixed))
      this.outH = Math.max(1, Math.round(h * fixed))
      return
    }
    const wasFixed = this.mode !== RES_MODE_AUTO
    if (wasFixed) this.mode = RES_MODE_AUTO
    if (w !== this.width || h !== this.height || wasFixed) {
      // Do not carry timing from the throttled, docked preview or a fixed mode into adaptive play.
      this.pause()
      this.trialMs = this.heldMs = 0
      this.width = w
      this.height = h
      const fit = (pixels: number) => Math.min(1, Math.sqrt(pixels / (w * h)))
      this.base = this.scale = fit(this.pixels)
      this.ceiling = fit(this.maxPixels)
      // Respect the absolute pixel floor directly so small windows (<= 720p desktop / <= 360k mobile)
      // never downscale below minPixels into coarse blur, while large displays still shed to 720p/360k.
      this.floor = Math.min(this.base, fit(this.minPixels))
      this.softFloor = Math.min(this.base, fit(this.softPixels))
      this.level = 0
      this.recoverWindows = 6
      this.boostWindows = 16
      this.sinceRecoverMs = 60000
      this.sinceBoostMs = 60000
    }
    const dt = now - this.last
    if (!this.last || dt > PAUSE_DT_MS) this.pause()
    else if (dt > 0) {
      this.elapsed += dt
      this.sinceRecoverMs = Math.min(60000, this.sinceRecoverMs + dt)
      this.sinceBoostMs = Math.min(60000, this.sinceBoostMs + dt)
      this.frames++
      if (this.elapsed >= WINDOW_MS) {
        const mean = this.elapsed / this.frames
        const aboveBase = this.scale > this.base + 1e-4
        const recovering = this.scale < this.base - 1e-4
        // Release 4K headroom above 17.6 ms (matching game extras limit) so Retina/4K screens never sit at 56 fps.
        const slowLimit = aboveBase ? 17.6 : 20.0
        const severe = mean > SEVERE_MS
        // When the game can still shed shader quality tiers, hold native resolution on moderate
        // load (20-32 ms) so quality trims first; still allow gentle crisis relief if >32 ms.
        const slowHit = mean > slowLimit && (!preferQualityFirst || severe)
        this.slow = slowHit ? this.slow + (severe && !preferQualityFirst ? 2 : 1) : 0
        // 60 Hz vsync reads ~16.67 ms regardless of GPU headroom, so allow locked 60 Hz (<17.1 ms)
        // to trial-climb toward native 4K while backing off steeply if an above-base step stalls.
        const fastLimit = recovering ? 17.4 : 17.1
        this.fast = mean < fastLimit ? this.fast + 1 : Math.max(0, this.fast - 1)
        this.frames = this.elapsed = 0
        const floor = severe ? this.floor : this.softFloor
        // Three steps leave 60% of the pixels. If frames take as long as before, something else is slow.
        const futile = !severe && this.trialMs > 0 && this.level >= this.trialLevel + 3 && mean > this.trialMs * 0.92
        if (this.slow >= 2 && futile) {
          this.level = this.trialLevel
          this.heldMs = Math.max(mean, this.trialMs)
          this.trialMs = 0
          this.pause()
        } else if (this.slow >= 2 && this.scale > floor + 1e-4 && (severe || mean > this.heldMs * 1.2)) {
          this.heldMs = 0
          if (!this.trialMs) {
            this.trialMs = mean
            this.trialLevel = this.level
          }
          if (aboveBase) {
            if (this.sinceBoostMs < 16000) {
              this.boostWindows = Math.min(240, this.boostWindows * 4)
            }
          } else if (this.sinceRecoverMs < 12000) {
            this.recoverWindows = Math.min(24, this.recoverWindows * 2)
          }
          // Under <16 fps slideshow crisis, drop multiple steps at once instead of crawling 8% per second.
          const stepCount = preferQualityFirst ? 1 : mean > 120.0 ? 9 : mean > 60.0 ? 3 : 1
          const steps = Math.log(floor / Math.max(this.base, 1e-6)) / Math.log(STEP)
          const maxLevel = Math.max(0, severe ? Math.ceil(steps - 1e-6) : Math.floor(steps + 1e-6))
          this.level = Math.min(maxLevel, this.level + stepCount)
          this.pause()
        } else if (this.scale < this.ceiling) {
          const need = recovering ? this.recoverWindows : this.boostWindows
          if (this.fast >= need) {
            this.level--
            this.trialMs = this.heldMs = 0
            if (recovering) {
              this.sinceRecoverMs = 0
              if (this.level <= 0) this.recoverWindows = 6
            } else {
              this.sinceBoostMs = 0
            }
            this.pause()
          }
        }
      }
    }
    this.last = now
    const scale = (this.scale = Math.min(this.ceiling, Math.max(this.floor, this.base * STEP ** this.level)))
    this.outW = Math.max(1, Math.round(w * scale))
    this.outH = Math.max(1, Math.round(h * scale))
  }

  update(now: number, w: number, h: number, mode = RES_MODE_AUTO): [number, number] {
    this.updateSize(now, w, h, mode)
    return [this.outW, this.outH]
  }
}
