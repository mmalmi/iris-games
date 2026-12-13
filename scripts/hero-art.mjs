// Run from the repository root with node scripts/hero-art.mjs.
// Bundle the actual game renderers in memory and render them without any UI.
import { readFileSync, writeFileSync } from 'node:fs'
import { chromium } from '@playwright/test'
import { build } from 'vite'

const spec = (name) => JSON.parse(readFileSync('examples/' + name + '/game.json', 'utf8'))
const width = 1470,
  height = 600
const entry = 'virtual:hero'
const result = await build({
  configFile: false,
  publicDir: false,
  logLevel: 'error',
  plugins: [
    {
      name: 'hero',
      resolveId(id) {
        if (id === entry) return entry
      },
      load(id) {
        if (id === entry)
          return ['pond/art', 'catalog', 'planet', 'math', 'render']
            .map((file) => 'export * from "/src/' + file + '.ts"')
            .join('\n')
      },
    },
  ],
  build: {
    write: false,
    rollupOptions: {
      preserveEntrySignatures: 'strict',
      input: entry,
      output: { format: 'iife', name: 'Hero', inlineDynamicImports: true },
    },
  },
})
const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] })
try {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2 })
  await page.addScriptTag({ content: result.output[0].code })
  for (const [name, draw, game] of [
    ['pond', pond, spec('pond-hop')],
    ['worlds', worlds, spec('iris-worlds').worlds],
  ]) {
    const data = await page.evaluate(draw, { width, height, game })
    writeFileSync('src/covers/' + name + '-wide.webp', Buffer.from(data.split(',')[1], 'base64'))
  }
} finally {
  await browser.close()
}

function pond({ width, height, game }) {
  const { bank, pad, frog, koi, star, oval, path, wash, glow, stroke, random } = Hero
  const canvas = document.createElement('canvas')
  canvas.width = width * 2
  canvas.height = height * 2
  const c = canvas.getContext('2d')
  c.scale(2, 2)
  c.save()
  c.translate(-215, 0)
  bank(c, width + 280, height, 2.82, game.water)
  c.restore()
  const rnd = random(42)
  oval(c, 1000, 220, 590, 500, glow(c, 1000, 220, 500, '#fff63783', '#72fff600'))
  for (let i = 0; i < 140; i++) {
    const x = rnd() * width,
      y = rnd() * height,
      r = 2 + rnd() * 14
    oval(c, x, y, r, r * 0.23, '#cfffff60')
  }
  koi(c, 655, 394, 2.15, 0.78, 2)
  koi(c, 555, 450, 1.3, 0.71, 0)
  pad(c, 710, 45, 95, 0.15, true)
  pad(c, 562, 71, 63, 0.38, true)
  pad(c, 1220, 563, 126, -0.58, true)
  pad(c, 730, 582, 102, 2.9, true)
  for (const r of [233, 251, 279]) {
    oval(c, 1005, 427, r, r * 0.59, '#a4fff606')
    stroke(c, '#eefffbb0', 4)
  }
  pad(c, 1005, 407, 209, 2.52)
  oval(c, 1006, 393, 122, 44, '#23582269')
  frog(c, 1002, 356, 2.94, 0.43, 0.6, 0, game.scarf)
  for (const [x, y, size, angle] of [
    [730, 208, 1.02, -0.48],
    [1210, 94, 0.7, 0.65],
  ]) {
    c.save()
    c.translate(x, y)
    c.rotate(angle)
    c.scale(size, size)
    for (const sign of [-1, 1]) {
      c.save()
      c.scale(sign, 1)
      path(
        c,
        'M2 4Q15 -30 44 -33 Q52 -5 26 4 Q40 23 22 31 Q5 29 2 4',
        wash(c, -34, 29, '#fff39c', '#ffbe1d', '#fd6837'),
        '#8d4435',
        3,
      )
      oval(c, 31, -16, 9, 5, '#fffbaa', -0.68)
      oval(c, 21, 15, 4, 4, '#ffe0a2')
      c.restore()
    }
    oval(c, 0, 4, 5, 16, '#60363b')
    c.restore()
  }
  for (const [x, y, r] of [
    [650, 252, 11],
    [807, 98, 19],
    [889, 55, 9],
    [1274, 353, 15],
    [1185, 283, 24],
    [815, 425, 13],
    [777, 331, 10],
    [1123, 495, 13],
    [472, 473, 9],
    [609, 125, 8],
    [728, 506, 17],
  ])
    star(c, x, y, r, '#fffcd1')
  const out = document.createElement('canvas')
  out.width = width
  out.height = height
  out.getContext('2d').drawImage(canvas, 0, 0, width, height)
  return out.toDataURL('image/webp', 0.88)
}

function worlds({ width, height, game: catalog }) {
  const game = { ...catalog[0], trees: 182, flowers: 289 }
  const {
    Renderer,
    planet,
    blades,
    palette,
    matrix,
    up,
    right,
    front,
    mul,
    rotate,
    cross,
    zero,
    add,
    norm,
    east,
    star,
    glow,
    oval,
  } = Hero
  const canvas = document.createElement('canvas')
  document.body.append(canvas)
  canvas.style.width = width + 'px'
  canvas.style.height = height + 'px'
  const r = new Renderer(canvas)
  const p = planet(game)
  const direction = norm([0.014, -0.17, 1])
  const eye = mul(direction, 134)
  const aim = add(mul(east(direction), -42), mul(up, 12))
  r.begin(eye, aim, up, 0.67, palette(game).air, game.sky, 0, 0)
  for (const [index, x, y, size] of [
    [3, -102, 67, 0.53],
    [1, 72, 58, 0.28],
    [4, -137, -15, 0.19],
  ]) {
    const moon = planet({ ...catalog[index], trees: 5, rocks: 8, flowers: 0 })
    const pos = add(
      mul(direction, -110),
      add(mul(east(direction), x), mul(cross(direction, east(direction)), y)),
    )
    r.draw(r.upload(moon.mesh), matrix(pos, mul(right, size), mul(up, size), mul(front, size)))
  }
  r.draw(r.upload(p.mesh))
  r.draw(r.upload(p.shade), undefined, undefined, true)
  r.draw(r.upload(blades()), p.hub.spin(0.68).matrix())
  const u = rotate(right, up, 0.64)
  r.draw(r.upload(p.sky), matrix(zero, u, up, cross(u, up)))
  const out = document.createElement('canvas')
  out.width = width
  out.height = height
  const c = out.getContext('2d')
  c.drawImage(canvas, 0, 0, width, height)
  for (const [x, y, size] of [
    [690, 270, 8],
    [1121, 71, 7],
    [517, 98, 5],
    [648, 475, 7],
    [1380, 212, 7],
  ]) {
    oval(c, x, y, 27, 27, glow(c, x, y, 27, '#8dcfff55', '#72fff600'))
    star(c, x, y, size, '#ffeab9')
  }
  r.dispose()
  return out.toDataURL('image/webp', 0.92)
}
