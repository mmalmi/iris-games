import { random } from './math'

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
