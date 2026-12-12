import { random, tau } from './math'

// A wrapping panorama painted once. The shader recolors the clouds for sunset
// and moonlight, keeping each view attached to the local horizon.
export function panorama() {
  const c = document.createElement('canvas'),
    rand = random(1343)
  const width = (c.width = 4096),
    height = (c.height = 512)
  const g = c.getContext('2d')!
  function puff(x: number, y: number, rx: number, ry: number, color: string) {
    g.fillStyle = color
    g.beginPath()
    g.ellipse(x, y, rx, ry, 0, 0, tau)
    g.fill()
  }
  for (let i = 0; i < 60; i++) {
    const x = rand() * width,
      y = 50 + rand() * 380
    puff(x, y, rand() * 139 + 39, rand() * 2.2 + 1, '#ffffff27')
  }
  for (let i = 0; i < 34; i++) {
    const x = ((i + 0.5) * width) / 34
    const y = 390 - rand() * rand() * 270
    const s = (y < 260 ? 0.87 : 0.5) + rand() * 0.65
    const pieces = Array.from({ length: 11 }, (_, j) => {
      const dx = (j - 5) * 14,
        r = 8 + rand() * 13 + (1 - Math.abs(dx) / 72) * 23
      return { dx, r, dy: 4 + rand() * r * 0.54 }
    })
    for (const offset of [-width, 0, width]) {
      if (x + offset < -180 || x + offset > width + 180) continue
      g.save()
      g.translate(x + offset, y)
      g.scale(s, s * 0.85)
      const grad = g.createLinearGradient(0, -55, 0, 17)
      grad.addColorStop(0, '#fffefa')
      grad.addColorStop(0.58, '#fffdf4')
      grad.addColorStop(1, '#d3e2f5')
      for (const { dx, r, dy } of pieces) {
        g.fillStyle = grad
        g.beginPath()
        g.ellipse(dx, -dy, r * 1.12, r * 0.84, 0, 0, tau)
        g.fill()
      }
      puff(2, 7, 92, 9, '#dbe7f6')
      puff(-29, 13, 91, 3, '#e1eaf8')
      puff(74, 19, 38, 1.8, '#ecf5ff')
      g.restore()
    }
  }
  // Two overlapping ridges broken into sunlit facets.
  for (let i = 0; i < 2; i++) {
    const N = 146
    const peaks = Array.from({ length: N }, (_, j) => 465 + i * 17 - 38 * rand() - 15 * Math.sin(j * 0.83))
    for (let j = 0; j < N; j++) {
      const x = (j * width) / N,
        y = peaks[j],
        x2 = ((j + 1) * width) / N,
        y2 = peaks[(j + 1) % N]
      g.beginPath()
      g.moveTo(x, y)
      g.lineTo(x2, y2)
      g.lineTo(x2, height)
      g.lineTo(x, height)
      g.closePath()
      g.fillStyle = i === 0 ? (y > y2 ? '#aac9e0' : '#bcddee') : y > y2 ? '#8fb4c5' : '#9ec7d4'
      g.fill()
    }
  }
  return c
}

// Seamless multi-scale patches with smaller grass strokes and pebbles.
export function meadow() {
  const c = document.createElement('canvas'),
    rand = random(671)
  const size = (c.width = c.height = 512)
  const ctx = c.getContext('2d')!
  ctx.fillStyle = '#888'
  ctx.fillRect(0, 0, size, size)
  for (const [count, radius, opacity] of [
    [150, 51, 0.1],
    [2300, 9, 0.14],
    [6500, 2, 0.29],
  ]) {
    ctx.globalAlpha = opacity
    for (let i = 0; i < count; i++) {
      const x = rand() * size,
        y = rand() * size,
        r = (0.1 + rand()) * radius
      ctx.fillStyle = rand() > 0.5 ? '#000' : '#fff'
      for (let j = x + r * 2 > size ? -1 : 0; j <= (x < r * 2 ? 1 : 0); j++)
        for (let k = y + r > size ? -1 : 0; k <= (y < r ? 1 : 0); k++) {
          ctx.beginPath()
          const a = x + j * size,
            b = y + k * size
          ctx.moveTo(a - r, b)
          ctx.lineTo(a + r * 0.5, b - r * 0.76)
          ctx.lineTo(a + r * 1.4, b + r * 0.1)
          ctx.lineTo(a, b + r * 0.43)
          ctx.fill()
        }
    }
  }
  return c
}
