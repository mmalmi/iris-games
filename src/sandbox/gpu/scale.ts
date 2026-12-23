// Protect the HUD's native resolution. Only the 3D canvas changes size.
// Use gentle steps, a crisp floor so WebGPU never degrades into blocky low-res,
// and 60 Hz-tolerant recovery with backoff so slow GPUs do not oscillate.
const STEP = 0.85

export class RenderScale {
  private last = 0
  private elapsed = 0
  private frames = 0
  private slow = 0
  private fast = 0
  private level = 0
  private recoverWindows = 4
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
      // Keep internal 3D resolution crisp (>= 85% of 1080p budget) so half-res GI/CAS never pixelates.
      this.floor = fit(Math.min(this.pixels, 1920 * 1080)) * STEP
      this.level = 0
      this.recoverWindows = 4
      this.sinceRecoverMs = 60000
    }
    const dt = now - this.last
    if (!this.last || dt > 150) this.pause()
    else if (dt > 0) {
      this.elapsed += dt
      this.sinceRecoverMs = Math.min(60000, this.sinceRecoverMs + dt)
      this.frames++
      if (this.elapsed >= 1000) {
        const mean = this.elapsed / this.frames
        const recovering = this.scale < this.base - 1e-4
        this.slow = mean > 22.0 ? this.slow + 1 : 0
        const fastLimit = recovering ? 17.6 : 16.8
        this.fast = mean < fastLimit ? this.fast + 1 : Math.max(0, this.fast - 1)
        this.frames = this.elapsed = 0
        if (this.slow >= 3 && this.scale > this.floor) {
          if (this.sinceRecoverMs < 12000) {
            this.recoverWindows = Math.min(30, this.recoverWindows * 3)
          }
          this.level++
          this.pause()
        } else if (this.scale < this.ceiling) {
          const need = recovering ? this.recoverWindows : 8
          if (this.fast >= need) {
            this.level--
            this.sinceRecoverMs = 0
            if (this.level <= 0) this.recoverWindows = 4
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
