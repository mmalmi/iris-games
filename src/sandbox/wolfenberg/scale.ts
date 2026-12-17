// Protect the HUD's native resolution. Only the 3D canvas changes size.
// Use sustained intervals, with a much longer recovery than cutback.
export class RenderScale {
  private last = 0
  private elapsed = 0
  private frames = 0
  private slow = 0
  private fast = 0
  private level = 0

  private readonly pixels: number
  constructor(pixels: number) { this.pixels = pixels }

  pause() {
    this.last = this.elapsed = this.frames = this.slow = this.fast = 0
  }

  update(now: number, w: number, h: number) {
    const dt = now - this.last
    if (!this.last || dt > 150) this.pause()
    else if (dt > 0) {
      this.elapsed += dt
      this.frames++
      if (this.elapsed >= 1000) {
        const mean = this.elapsed / this.frames
        this.slow = mean > 22 ? this.slow + 1 : 0
        this.fast = mean < 18.5 ? this.fast + 1 : 0
        this.frames = this.elapsed = 0
        if (this.slow >= 2 && this.level < 2) {
          this.level++
          this.pause()
        } else if (this.fast >= 8 && this.level) {
          this.level--
          this.pause()
        }
      }
    }
    this.last = now
    const scale = Math.min(1, Math.sqrt(this.pixels / (w * h))) * 0.8 ** this.level
    return [Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))]
  }
}
