// Canvas gestures use the existing mouse packet. Only a completed single
// tap can press a button, so pinching over a control cannot activate it.
type Point = Pick<Touch, 'clientX' | 'clientY' | 'identifier'>
export class CanvasGestures {
  private last?: Point
  private distance = 0
  private tap = false
  private drag = false

  reset() {
    this.last = undefined
    this.distance = 0
    this.tap = this.drag = false
  }

  update(type: string, touches: ArrayLike<Point>) {
    if (type === 'touchcancel') {
      this.reset()
      return
    }
    const a = touches[0]
    const b = touches[1]
    if (b) {
      const distance = Math.max(12, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY))
      const wheel = this.distance && type === 'touchmove' ? 16 * Math.log(this.distance / distance) : 0
      this.reset()
      this.distance = distance
      return { wheel }
    }
    const last = this.last
    if (!a) {
      const tap = this.tap && last
      this.reset()
      if (tap) return { tap }
      return
    }
    if (last?.identifier !== a.identifier) {
      // A remaining finger can start dragging immediately after a pinch.
      this.tap = !this.distance && type === 'touchstart'
      this.distance = 0
      this.drag = false
      this.last = a
      return
    }
    const dx = a.clientX - last.clientX
    const dy = a.clientY - last.clientY
    if (!this.drag && Math.hypot(dx, dy) < 6) return
    this.drag = true
    this.tap = false
    this.last = a
    return { drag: a, dx, dy }
  }
}
