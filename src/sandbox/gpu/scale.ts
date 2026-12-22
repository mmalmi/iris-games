// Protect the HUD's native resolution. Only the 3D canvas changes size.
// Use sustained intervals, with a much longer recovery than cutback.
export class RenderScale {
  private last = 0
  private elapsed = 0
  private frames = 0
  private slow = 0
  private fast = 0
  private level = 0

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
  constructor(pixels: number, maxPixels = pixels) {
    this.pixels = pixels
    this.maxPixels = maxPixels
  }

  static forDisplay(coarsePointer: boolean) {
    return coarsePointer
      ? new RenderScale(900000)
      : new RenderScale(2560 * 1440, 3840 * 2160)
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
      // Retain the old minimum budget for devices that struggle at 1080p.
      this.floor = fit(Math.min(this.pixels, 1920 * 1080)) * 0.8 ** 2
      this.level = 0
    }
    const dt = now - this.last
    if (!this.last || dt > 150) this.pause()
    else if (dt > 0) {
      this.elapsed += dt
      this.frames++
      if (this.elapsed >= 1000) {
        const mean = this.elapsed / this.frames
        this.slow = mean > 19.2 ? this.slow + 1 : 0
        this.fast = mean < 17.0 ? this.fast + 1 : 0
        this.frames = this.elapsed = 0
        if (this.slow >= 2 && this.scale > this.floor) {
          this.level++
          this.pause()
        } else if (this.fast >= 8 && this.scale < this.ceiling) {
          this.level--
          this.pause()
        }
      }
    }
    this.last = now
    const scale = (this.scale = Math.min(this.ceiling, Math.max(this.floor, this.base * 0.8 ** this.level)))
    this.outW = Math.max(1, Math.round(w * scale))
    this.outH = Math.max(1, Math.round(h * scale))
  }

  update(now: number, w: number, h: number): [number, number] {
    this.updateSize(now, w, h)
    return [this.outW, this.outH]
  }
}
