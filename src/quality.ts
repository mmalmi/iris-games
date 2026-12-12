// Adapt to sustained frame times, ignoring loading, menus and background tabs.
// Require more headroom to raise quality than to retain it.
export class RenderBudget {
  tier = 2
  private elapsed = 0
  private frames = 0
  private fast = 0
  sample(ms: number) {
    if (!Number.isFinite(ms) || ms <= 0) return
    ms = Math.min(120, ms)
    this.elapsed += ms
    this.frames++
    if (this.elapsed < 1600) return
    const average = this.elapsed / this.frames
    this.elapsed = this.frames = 0
    if (average > 32 && this.tier > 0) this.tier--
    this.fast = average < 19 && this.tier < 2 ? this.fast + 1 : 0
    if (this.fast >= 4 && this.tier < 2) {
      this.tier++
      this.fast = 0
    }
  }
  scale(width: number, height: number, ratio: number) {
    const maxPixels = [1150000, 2240000, 4220000][this.tier]
    return Math.min(ratio, [1.15, 1.55, 2][this.tier], Math.sqrt(maxPixels / (width * height)))
  }
}
// Nearby tiles keep their details longer when receding to avoid repeated rebuilds.
export function detailed(distance: number, extent: number, tier: number, already = false) {
  return distance - extent * 0.68 < [10, 19, 30][tier] + (already ? 12 : 0)
}
