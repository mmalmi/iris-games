// Render the library portrait with exactly the same drawing primitives as the game.
import { chromium } from '@playwright/test'
import { readFileSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'

const browser = await chromium.launch()
try {
  const page = await browser.newPage({ viewport: { width: 864, height: 1080 } })
  const code = stripTypeScriptTypes(readFileSync('src/pond/art.ts', 'utf8'))
  const cover = await page.evaluate(async (code) => {
    const { bank, pad, frog, koi, star } = await import(
      URL.createObjectURL(new Blob([code], { type: 'text/javascript' }))
    )
    const canvas = document.createElement('canvas')
    canvas.width = 864
    canvas.height = 1080
    const c = canvas.getContext('2d')
    c.scale(2, 2)
    bank(c, 432, 540, 0.95)
    koi(c, 82, 312, 1.08, -0.32, 2)
    koi(c, 316, 72, 0.72, 0.3, 2)
    pad(c, 86, 63, 50, 2.1, true)
    pad(c, 358, 228, 48, 0.21, true)
    pad(c, 224, 234, 103, 2.6)
    pad(c, 297, 409, 79, -0.62)
    for (const [x, y, r] of [
      [85, 172, 8],
      [110, 213, 3],
      [335, 118, 7],
      [367, 97, 3],
      [160, 51, 5],
      [297, 311, 5],
      [246, 32, 3],
    ])
      star(c, x, y, r, '#ffffdf')
    frog(c, 217, 204, 1.62, 0.76, 0.55, 0)
    return canvas.toDataURL('image/webp', 0.8).split(',')[1]
  }, code)
  writeFileSync('src/covers/pond.webp', Buffer.from(cover, 'base64'))
} finally {
  await browser.close()
}
