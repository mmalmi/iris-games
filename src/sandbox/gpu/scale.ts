// Protect the HUD's native resolution. Only the 3D canvas changes size.
// Use fine 8% steps (0.92x) over 500 ms windows so DRS absorbs GPU load smoothly
// with minimal visible popping, while 60 Hz recovery backs off to avoid oscillation.
const STEP = 0.92
const WINDOW_MS = 500

export class RenderScale {
  private last = 0
  private elapsed = 0
  private frames = 0
  private slow = 0
  private fast = 0
  private level = 0
  private recoverWindows = 6
  private sinceRecoverMs = 60000

  private width = 0
  private height = 0
  private base = 1
  private floor = 1
  private ceiling = 1
  private scale = 1
  outW = 1
  outH = 1

  private readonly pixels: number
  private readonly maxPixels: number
  private readonly minPixels: number
  constructor(pixels: number, maxPixels = pixels, minPixels = Math.round(Math.min(pixels, 1920 * 1080) * 0.64)) {
    this.pixels = pixels
    this.maxPixels = maxPixels
    this.minPixels = Math.min(pixels, Math.max(1, minPixels))
  }

  static forDisplay(coarsePointer: boolean) {
    return coarsePointer
      ? new RenderScale(900000, 900000, 360000)
      : new RenderScale(2560 * 1440, 3840 * 2160, Math.round(1920 * 1080 * 0.64))
  }

  get currentScale() {
    return this.scale
  }

  pause() {
    this.last = this.elapsed = this.frames = this.slow = this.fast = 0
  }

  updateSize(now: number, w: number, h: number) {
    if (w !== this.width || h !== this.height) {
      // Do not carry timing from the throttled, docked preview into full-screen play.
      this.pause()
      this.width = w
      this.height = h
      const fit = (pixels: number) => Math.min(1, Math.sqrt(pixels / (w * h)))
      this.base = this.scale = fit(this.pixels)
      this.ceiling = fit(this.maxPixels)
      const floorRef = Math.min(this.pixels, 1920 * 1080)
      const floorRatio = Math.sqrt(Math.min(this.minPixels, floorRef) / floorRef)
      // Desktop stays >= 80% of 1080p (1536x864); touch can smoothly shed down to 360k px while HUD stays native.
      this.floor = fit(floorRef) * floorRatio
      this.level = 0
      this.recoverWindows = 6
      this.sinceRecoverMs = 60000
    }
    const dt = now - this.last
    if (!this.last || dt > 150) this.pause()
    else if (dt > 0) {
      this.elapsed += dt
      this.sinceRecoverMs = Math.min(60000, this.sinceRecoverMs + dt)
      this.frames++
      if (this.elapsed >= WINDOW_MS) {
        const mean = this.elapsed / this.frames
        const aboveBase = this.scale > this.base + 1e-4
        const recovering = this.scale < this.base - 1e-4
        // Release 4K headroom above 18 ms so Retina/4K screens never sit stuck at 19-21 ms.
        const slowLimit = aboveBase ? 18.0 : 20.0
        const severe = mean > 32.0
        this.slow = mean > slowLimit ? this.slow + (severe ? 2 : 1) : 0
        const fastLimit = recovering ? 17.4 : 16.5
        this.fast = mean < fastLimit ? this.fast + 1 : Math.max(0, this.fast - 1)
        this.frames = this.elapsed = 0
        if (this.slow >= 2 && this.scale > this.floor) {
          if (this.sinceRecoverMs < 12000) {
            this.recoverWindows = Math.min(60, this.recoverWindows * 3)
          }
          this.level++
          this.pause()
        } else if (this.scale < this.ceiling) {
          const need = recovering ? this.recoverWindows : 16
          if (this.fast >= need) {
            this.level--
            this.sinceRecoverMs = 0
            if (this.level <= 0) this.recoverWindows = 6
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

  update(now: number, w: number, h: number): [number, number] {
    this.updateSize(now, w, h)
    return [this.outW, this.outH]
  }
}
