import { bank, frog, glow, koi, log, oval, pad, path, star, stroke, tau, wash, type Brush } from './art.ts'
import { PondGame, smooth, target } from './game.ts'

const { sin, cos, PI } = Math
const ink = '#073f42'
const cream = '#ffffdf'
function type(c: Brush, text: string, size: number, x: number, y: number, color: string, outline = 0) {
  c.font = '900 ' + size + 'px "Outfit Variable",sans-serif'
  c.textAlign = 'center'
  c.textBaseline = 'middle'
  if (outline) {
    c.strokeStyle = ink
    c.lineWidth = outline
    c.strokeText(text, x, y)
  }
  c.fillStyle = color
  c.fillText(text, x, y)
}
function logo(c: Brush, x: number, y: number, s: number, t: number, text: string) {
  c.save()
  c.translate(x, y)
  c.scale(s, s)
  // Long names and scripts with joined letters need a single shaped line.
  c.font = '900 62px "Outfit Variable",sans-serif'
  c.textAlign = 'center'
  c.textBaseline = 'middle'
  const width = c.measureText(text).width
  if (width > 286 || /[^ -~]/.test(text)) {
    const fit = Math.min(1, 286 / width)
    c.scale(fit, fit)
    type(c, text, 62, 0, 5, ink, 10)
    type(c, text, 62, 0, 0, cream, 8)
    c.restore()
    return
  }
  const widths = [...text].map((letter) => c.measureText(letter).width - 1)
  for (let layer = 0; layer < 3; layer++) {
    let left = -widths.reduce((a, b) => a + b) / 2
    for (let i = 0; i < text.length; i++) {
      const dx = left + widths[i] * 0.5
      left += widths[i]
      c.save()
      c.translate(dx, 0.00083 * dx * dx + sin(t * 2 + i * 0.55) * 1.8)
      c.rotate(dx * 0.0016 + 0.048 * sin(i * 3.1 + 1.3))
      if (layer < 2) type(c, text[i], 62, 0, layer ? 0 : 6, ink, 10)
      else {
        const gold = i > text.indexOf(' ')
        c.fillStyle = wash(c, -26, 21, gold ? '#fffd92' : '#fffef3', gold ? '#fdb021' : '#ddffc6')
        c.fillText(text[i], 0, 0)
      }
      c.restore()
    }
  }
  star(c, -106, -25, 10, '#fff29a')
  star(c, 119, -24, 8, '#fff29a')
  c.restore()
}
function burst(c: Brush, x: number, y: number, r: number, k: number, big: boolean) {
  if (k >= 1) return
  c.save()
  c.translate(x, y)
  c.scale(r, r)
  c.globalAlpha = 1 - k * k
  for (let i = 0; i < 3; i++) {
    const radius = 19 + 99 * k + i * 11
    oval(c, 0, 0, radius, radius * 0.48, '#ffffff08')
    stroke(c, '#cfffea', 3 - i * 0.83)
  }
  if (big) {
    for (let j = 0; j < 20; j++) {
      const a = j * 2.399
      const u = cos(a) * (36 + 96 * k)
      const v = sin(a) * 0.35 * (36 + 96 * k) - 4 * k * (1 - k) * (40 + ((j * 29) % 109))
      oval(c, u, v, 3 + (j % 5), 7 + (j % 7), j % 2 ? '#ffffff' : '#9efdef', cos(a) * 0.73)
    }
    for (let i = -1; i < 2; i += 2) {
      c.save()
      c.scale(i * (1 + 0.44 * k), sin(PI * k) ** 0.72)
      path(
        c,
        'M -5 5Q8 -39 1 -89Q19 -74 22 -41Q32 -93 68 -94Q45 -64 45 -25Q68 -56 88 -43Q66 -36 66 -10Q55 23 -5 5',
        wash(c, -78, 9, 'white', '#8dfffb', '#1acee5c4'),
      )
      c.restore()
    }
  } else {
    for (let j = 0; j < 10; j++) {
      const a = (j * tau) / 10
      star(
        c,
        cos(a) * (62 + 48 * k),
        sin(a) * (38 + 45 * k) - k * 47,
        (1 - k) * 12,
        j % 2 ? cream : '#fff369',
      )
    }
  }
  c.restore()
}

function soundIcon(c: Brush, on: boolean) {
  oval(c, 0, 0, 21, 21, '#073e49c9')
  stroke(c, '#d7fff945', 1.2)
  path(c, 'M-11 -4H-7L-1 -9V9L-7 4H-11Z', cream)
  for (const n of [1, 2]) {
    c.beginPath()
    if (on) c.arc(-2, 0, 3.8 + n * 4, -0.78, 0.78)
    else {
      c.moveTo(4, n === 1 ? -3 : 3)
      c.lineTo(10, n === 1 ? 3 : -3)
    }
    stroke(c, cream, 2.1)
  }
}

export class PondView {
  c: Brush
  back = document.createElement('canvas')
  w = 0
  h = 0
  unit = 1
  soundX = 0
  soundY = 0
  water: string[]
  constructor(canvas: HTMLCanvasElement, water: string[]) {
    this.water = water
    this.c = canvas.getContext('2d', { alpha: false })!
  }
  resize() {
    const c = this.c,
      canvas = c.canvas
    const w = (this.w = canvas.clientWidth || 1),
      h = (this.h = canvas.clientHeight || 1)
    const d = Math.min(devicePixelRatio, 2.5, Math.sqrt(3000000 / (w * h)))
    this.unit = Math.max(0.24, Math.min(w / 390, (h - 62) / 638))
    this.soundX = w - 34
    this.soundY = 91
    this.back.width = canvas.width = Math.ceil(w * d)
    this.back.height = canvas.height = Math.ceil(h * d)
    c.setTransform(d, 0, 0, d, 0, 0)
    const b = this.back.getContext('2d')!
    b.scale(d, d)
    bank(b, w, h, this.unit, this.water)
    c.lineCap = c.lineJoin = 'round'
  }
  soundAt(x: number, y: number) {
    return Math.hypot(x - this.soundX, y - this.soundY) < 26
  }
  paint(g: PondGame, on: boolean, touch: boolean) {
    const c = this.c,
      w = this.w,
      h = this.h,
      s = this.unit
    const q = Math.min(1.34, Math.max(0.79, s)),
      cx = w / 2,
      field = h - 62
    const base = 62 + field * 0.746
    const step = Math.min(196 * s, field * 0.26)
    const span = 180 * s
    const t = g.time
    const intro = g.state === 'ready'
    const lost = g.state === 'splash'
    const play = g.state === 'play'
    const fly = g.state === 'jump'
    c.drawImage(this.back, 0, 0, w, h)
    // Fish and sun flecks move in world space, below the playable pads.
    for (let i = 0; i < 3; i++) {
      const a = t * 0.22 + i * 1.72
      const x = cx + (i % 2 ? 1 : -1) * Math.min(0.33 * w, (174 + 27 * cos(a)) * s)
      const y = h - ((i * 0.31 * h + t * s * 28) % (h + 80 * s)) + 35 * s
      koi(c, x, y, s * (0.63 + i * 0.13), 0.35 * sin(a * 2.4), t + i)
    }
    for (let i = 0; i < 85; i++) {
      const a = i * 23.85
      const x = cx + 0.34 * w * sin(a * 3.05) + 5 * cos(a + t * 0.91)
      const y = (h * ((i * 0.618) % 1) + 7 * sin(a + t) + 11 * (g.row + g.scroll)) % h
      const bright = Math.max(0, cos(a * 3 + t * 1.54))
      if (bright < 0.05) continue
      if (i % 4 === 0) star(c, x, y, (5 + (i % 5)) * s * bright, '#f8ffdc')
      else oval(c, x, y, s * ((i % 9) + 3) * bright, s * bright, '#caffeaad')
    }
    const p = g.progress,
      arc = sin(PI * p)
    const landing = play ? sin(Math.min(1, g.age / 0.24) * PI) : 0
    const squash = play ? 5 * landing : 0
    const current = fly ? g.takeoff : lost ? g.landing : g.centre
    // Draw back to front. The previous pad leaves the lower frame as the
    // camera catches up with the frog's arc.
    for (let j = 4; j >= -1; j--) {
      const row = g.row + j
      if (row < 0 || (intro && j >= 3)) continue
      const depth = j - g.scroll
      const y = base - (depth - 0.18 * Math.max(0, depth - 1)) * step + (j === 0 ? squash * s : 0)
      if (y < -80 * s || y > h + 85 * s) continue
      const padData = target(g.spec, row, t)
      const x = cx + span * (j < 0 ? g.previous : j === 0 ? current : fly && j === 1 ? g.landing : padData.x)
      const r = span * padData.r
      const active = j === 1 && !fly && !lost
      const safe = active && g.safe
      c.save()
      c.globalAlpha = 0.88 * smooth((y - 28) / (field * 0.19)) + 0.12
      if (lost && j > 0) c.globalAlpha *= 0.31
      for (let i = 0; i < 2; i++) {
        c.beginPath()
        c.ellipse(
          x,
          y + 5 * s,
          r + s * (10 + i * 8 + 3 * cos(t * 3 + i)),
          r * (padData.log ? 0.35 : 0.64) + (13 + i * 5) * s,
          0,
          0.25 + i * 2.4,
          2.43 + i * 2.4,
        )
        stroke(c, '#adfff2a1', s * 1.7)
      }
      if (safe) {
        const d = r + 8 * s + cos(t * 6) * 2 * s
        oval(c, x, y, d * 1.52, d * 1.25, glow(c, x, y, d * 1.37, '#ffff94a8', '#fff55300'))
        oval(c, x, y, d, (padData.log ? 0.44 : 0.68) * d + 3 * s, '#fff76743')
        stroke(c, '#fff9b4', s * 3)
        for (let i = 0; i < 3; i++)
          star(c, x + (i - 1) * r * 1.06, y + (-0.46 - 0.31 * sin(i * 3.8 + t * 4)) * r, 8 * s, '#fffdae')
      }
      if (padData.log) log(c, x, y, r)
      else pad(c, x, y, r, (row % 2 ? -0.27 : 3.34) + 0.06 * sin(t * 1.7 + row))
      c.restore()
    }
    if (!fly && !lost) {
      // A timing beacon sits on the jump line. It fills when a pad is reachable.
      const y = base - step
      for (let j = 0; j < 3; j++) {
        const f = (t * 1.48 + j / 3) % 1
        oval(c, cx, base - 86 * s - (step - 116 * s) * f, (2.3 + f) * s, (2.3 + f) * s, '#f2ffdfaa')
      }
      c.save()
      c.translate(cx, y)
      c.scale(s, s)
      oval(c, 0, 0, 19, 14, g.safe ? '#16694061' : '#094c65a6')
      stroke(c, g.safe ? cream : '#ddffffb3', 2.4)
      c.beginPath()
      c.moveTo(-7, 1)
      c.lineTo(0, -5)
      c.lineTo(7, 1)
      stroke(c, cream, 3.4)
      c.restore()
    }
    if (!lost) {
      const x = cx + span * (fly ? current + ((g.hit ? g.landing : 0) - current) * smooth(p) : current)
      const y = base + step * (g.scroll - smooth(p))
      oval(c, x, y + 11 * s, (46 - 13 * arc) * s, (15 - 6 * arc) * s, '#063d4273')
      if (play && g.age < 0.5) burst(c, x, base, s, g.age / 0.5, false)
      frog(
        c,
        x,
        y - (arc * step * 0.49 + 6 * s) + s * squash,
        s * (intro ? 1.045 : 1 + 0.16 * arc),
        arc,
        t + 0.3,
        landing,
        g.spec.scarf,
      )
      if (play && g.age < 0.83 && g.perfect) {
        c.save()
        c.globalAlpha = 1 - smooth((g.age - 0.51) / 0.32)
        type(
          c,
          'Perfect +' + g.spec.perfectPoints,
          22 * q,
          cx,
          base - (121 + g.age * 55) * s,
          '#fff378',
          5 * q,
        )
        c.restore()
      }
    } else if (g.age < 0.85) burst(c, cx, base, s, g.age / 0.85, true)
    const titleY = 62 + 0.109 * field
    if (intro) logo(c, cx, titleY, Math.min(s * 1.15, (w - 128) / 282), t, g.spec.title)
    else if (lost && g.age > 0.24) {
      logo(c, cx, titleY + 0.106 * field, Math.min(s * 1.13, (w - 35) / 260), t, 'Splash!')
      type(
        c,
        g.score + '  ·  ' + (g.score > g.initialBest ? 'New best!' : 'Best ' + g.best),
        27 * q,
        cx,
        titleY + 0.106 * field + 61 * q,
        cream,
        7 * q,
      )
    } else {
      const k = play ? Math.max(0, 1 - g.age / 0.23) : 0
      type(c, String(g.score), (49 + k * 8) * q, cx, 62 + 34 * q, cream, 9 * q)
      type(c, 'BEST ' + g.best, 14 * q, cx, 62 + 71 * q, '#ffec82', 4 * q)
      if (g.streak >= 2 && play) type(c, g.streak + ' perfect!', 16 * q, cx, 62 + 94 * q, cream, 4 * q)
    }
    if (intro || (lost && g.age > 0.26)) {
      const y = 62 + field * 0.895
      c.save()
      c.translate(cx, y + sin(t * 4) * 2)
      const scale = Math.min(q, (w - 34) / 235, field / 355)
      c.scale(scale, scale)
      const label = lost ? 'Hop again' : touch ? 'Tap to hop' : 'Click or press Space'
      const width = label.length > 13 ? 230 : 174
      for (const depth of [5, 0]) {
        c.beginPath()
        c.roundRect(-width / 2, -24 + depth, width, 48, 24)
        c.fillStyle = depth ? '#b37727' : wash(c, -22, 27, '#fff898', '#ffc13e')
        c.fill()
        stroke(c, depth ? ink : '#fffaae', depth ? 6 : 2)
      }
      type(c, label, 19, 0, -1, ink)
      if (intro && g.best && field >= 440) type(c, 'BEST ' + g.best, 14, 0, 47, cream, 4)
      c.restore()
    } else if (play && g.row <= 2) {
      type(c, 'Hop when the pad glows', 19 * q, cx, 62 + field * 0.902, cream, 5 * q)
    }
    c.save()
    if (intro && g.best && field < 440) type(c, 'BEST ' + g.best, 14, 53, this.soundY, cream, 4)
    c.translate(this.soundX, this.soundY)
    soundIcon(c, on)
    c.restore()
  }
}
