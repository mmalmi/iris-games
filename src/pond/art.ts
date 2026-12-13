// Small vector illustrations. Draw in local units so silhouettes, bevels and
// highlights stay sharp on both phone and desktop canvases.
export type Brush = CanvasRenderingContext2D
type Paint = string | CanvasGradient
export const tau = 2 * Math.PI
const { cos, sin } = Math

function stops(g: CanvasGradient, colors: string[]) {
  colors.forEach((v, i) => g.addColorStop(i / (colors.length - 1), v))
  return g
}
export function wash(c: Brush, top: number, bottom: number, ...colors: string[]) {
  return stops(c.createLinearGradient(0, top, 0, bottom), colors)
}
export function glow(c: Brush, x: number, y: number, r: number, ...colors: string[]) {
  return stops(c.createRadialGradient(x, y, 0, x, y, r), colors)
}
export function oval(c: Brush, x: number, y: number, w: number, h: number, fill: Paint, rotation = 0) {
  c.beginPath()
  c.ellipse(x, y, w, h, rotation, 0, tau)
  c.fillStyle = fill
  c.fill()
}
export function stroke(c: Brush, color: Paint, width: number) {
  c.strokeStyle = color
  c.lineWidth = width
  c.stroke()
}
export function path(c: Brush, d: string, color: Paint, line?: string, width = 2) {
  const p = new Path2D(d)
  c.fillStyle = color
  c.fill(p)
  if (line) {
    c.strokeStyle = line
    c.lineWidth = width
    c.stroke(p)
  }
}
export function star(c: Brush, x: number, y: number, r: number, color: Paint) {
  c.save()
  c.translate(x, y)
  c.scale(r, r)
  path(c, 'M0 -1Q.07 -.1 .74 0Q.07 .1 0 1Q-.07 .1 -.74 0Q-.07 -.1 0 -1', color)
  c.restore()
}

function lotus(c: Brush, x: number, y: number, size: number) {
  c.save()
  c.translate(x, y)
  c.scale(size, size * 0.73)
  oval(c, 0, 7, 30, 27, '#153f4e4a')
  for (let layer = 0; layer < 3; layer++) {
    const n = layer === 0 ? 10 : 7
    const r = 31 - layer * 7
    const pink = wash(c, -r, 1, layer ? '#fffbdd' : '#ffe6d9', '#ffb8bd', '#fa658c')
    for (let i = 0; i < n; i++) {
      c.rotate(tau / n + 0.024)
      c.beginPath()
      c.moveTo(0, 3)
      c.quadraticCurveTo(-r * 0.57, -r * 0.51, 0, -r)
      c.quadraticCurveTo(r * 0.57, -r * 0.51, 0, 3)
      c.fillStyle = pink
      c.fill()
      stroke(c, '#fff6d093', 0.85)
    }
  }
  oval(c, 0, 0, 8, 7, '#f08328')
  for (let i = 0; i < 9; i++) oval(c, 5 * cos(i * 2.39), 5 * sin(i * 2.39), 2.6, 2.7, '#ffe961')
  oval(c, 0, -1, 3, 3, '#fffac7')
  c.restore()
}

export function pad(c: Brush, x: number, y: number, r: number, a: number, side = false) {
  c.save()
  c.translate(x, y)
  c.scale(r / 100, r / 151)
  oval(c, 0, 15, 99, 98, '#063d4685')
  const blade = () => {
    c.beginPath()
    c.arc(0, 0, 100, a + 0.164, a + tau - 0.164)
    c.lineTo(17 * cos(a), 17 * sin(a))
    c.closePath()
  }
  c.translate(0, 8)
  blade()
  c.fillStyle = '#175e3f'
  c.fill()
  c.translate(0, -8)
  blade()
  c.fillStyle = side
    ? wash(c, -100, 95, '#92d55b', '#52b965', '#188865')
    : wash(c, -100, 96, '#e1fa70', '#97df39', '#50bb40')
  c.fill()
  stroke(c, side ? '#9ae068' : '#daf771', 3.3)
  c.clip()
  for (let i = 0; i < 13; i++) {
    const u = a + (i * tau) / 13
    c.beginPath()
    c.moveTo(2, -3)
    c.quadraticCurveTo(53 * cos(u - 0.145), 53 * sin(u - 0.145), 102 * cos(u), 102 * sin(u))
    stroke(c, '#16794838', 2.2)
    for (const n of [56, 70, 84]) oval(c, n * cos(u + 0.16), n * sin(u + 0.16), 5, 3, '#35784219')
  }
  c.beginPath()
  c.arc(0, 1, 94, 3.54, 4.35)
  stroke(c, '#fffeb078', 5.5)
  for (const [u, v, s] of [
    [-60, -33, 8],
    [-48, -49, 4],
    [53, 44, 5],
  ]) {
    oval(c, u, v + 3, s, s, '#2372536b')
    oval(c, u, v, s, s, '#c6ffe587')
    oval(c, u - s * 0.24, v - s * 0.3, s * 0.43, s * 0.45, '#fcfff5')
  }
  c.restore()
}

export function log(c: Brush, x: number, y: number, r: number) {
  c.save()
  c.translate(x, y)
  c.scale(r / 103, r / 103)
  oval(c, 0, 17, 101, 39, '#07384380')
  path(
    c,
    'M-86 -34 Q-109 -21 -99 17Q-96 30 -79 33L78 36L87 -32Z',
    wash(c, -34, 36, '#ffb643', '#cd6b28', '#84422a', '#602f2a'),
    '#692f22',
    3,
  )
  for (let j = 0; j < 5; j++) {
    const y = j * 12 - 24
    c.beginPath()
    c.moveTo(-92 + j, y)
    c.bezierCurveTo(-46, y - 3, 13, y + 6, 73, y)
    stroke(c, '#6d321782', 2 + j * 0.4)
  }
  for (const [u, w] of [
    [-54, 18],
    [-13, 39],
    [37, 25],
  ]) {
    oval(c, u, -20, w, 2, '#ffd678')
    oval(c, u + 17, 4, w * 0.52, 1.3, '#ffaa49')
  }
  oval(c, 83, 1, 19, 35, '#f0a244')
  stroke(c, '#783523', 4)
  oval(c, 83, 1, 14, 27, '#ffc673')
  stroke(c, '#b46737', 2)
  oval(c, 84, 1, 7, 16, '#e5924f')
  stroke(c, '#b46737', 2)
  for (let i = 0; i < 5; i++) oval(c, -81 + i * 8, -29, 11, 7 + (i % 2) * 4, i % 2 ? '#689e32' : '#a0c039')
  lotus(c, -61, -35, 0.42)
  c.restore()
}

// Painted pond margins. Cache this layer, including the many fine veins,
// stones and underwater patches, until the canvas resolution changes.
export function bank(
  c: Brush,
  w: number,
  h: number,
  s: number,
  water = ['#08899a', '#2bc6bd', '#199fb1', '#097792', '#075472'],
) {
  let seed = 339
  const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296
  c.lineCap = 'round'
  c.fillStyle = wash(c, 0, h, ...water)
  c.fillRect(0, 0, w, h)
  const reach = Math.max(w * 0.65, h * 0.73)
  c.fillStyle = glow(c, 0.54 * w, 0.28 * h, reach, '#b7ffe343', '#08889c05', '#033654af')
  c.fillRect(0, 0, w, h)
  for (let i = 0; i < 310; i++) {
    const x = rand() * w,
      y = rand() * h,
      r = (rand() * 64 + 9) * s
    oval(c, x, y, r, r * 0.44, rand() < 0.5 ? '#9dfee40c' : '#06436209', -0.17 + rand() * 0.36)
  }
  for (let i = 0; i < 132; i++) {
    const x = rand() * w,
      y = rand() * h,
      r = (11 + rand() * 53) * s
    c.beginPath()
    c.ellipse(x, y, r, r * 0.41, 0, rand() * tau, rand() * tau)
    stroke(c, '#bffff42a', s * (0.6 + rand() * 1.45))
  }
  for (let side = 0; side < 2; side++) {
    c.save()
    if (side) {
      c.translate(w, 0)
      c.scale(-1, 1)
    }
    const edge = (t: number) =>
      Math.max(w * 0.042, w * 0.5 - s * 291) + s * (21 + 11 * cos(t * 19 + side) + 13 * cos(7 * t + 2 * side))
    c.beginPath()
    c.moveTo(-8, -8)
    for (let i = -1; i <= 61; i++) {
      const t = i / 60
      c.lineTo(edge(t), h * t)
    }
    c.lineTo(-8, h + 8)
    c.fillStyle = '#105448'
    c.fill()
    for (const [size, color] of [
      [103, '#0e64753f'],
      [74, '#06566245'],
      [39, '#114c485c'],
      [18, '#367443'],
    ] as const) {
      stroke(c, color, size * s)
    }
    for (let i = 0; i < 95; i++) {
      const t = rand(),
        x = edge(t) + (rand() - 0.55) * 40 * s,
        y = t * h,
        r = (7 + 20 * rand()) * s
      oval(c, x, y + 7 * s, r, r * 0.89, '#164e44c9')
      oval(c, x, y, r, r * 0.9, wash(c, y - r, y + r, '#aac287', '#568879', '#235c57'))
      oval(c, x - r * 0.28, y - r * 0.56, 0.44 * r, 0.12 * r, '#e5e3a65c', -0.32)
    }
    // Long curved blades and ochre rushes hug the water.
    for (let i = 0; i < 38; i++) {
      const t = rand(),
        u = edge(t) - s * (3 + rand() * 42)
      c.save()
      c.translate(u, h * t)
      c.scale(s, s)
      for (let j = 0; j < 6; j++) {
        c.save()
        c.rotate((rand() - 0.35) * 1.47)
        c.scale(0.55 + rand(), 0.48 + rand() * 0.84)
        path(c, 'M0 5 Q-17 -36 7 -90Q-1 -37 6 6Z', wash(c, -90, 0, '#cfee62', '#68af45', '#125a48'))
        if (j === 0 && i % 3 === 0) {
          c.beginPath()
          c.moveTo(1, -8)
          c.lineTo(11, -105)
          stroke(c, '#795b27', 3.8)
          oval(c, 10, -97, 5, 16, '#8e4b22', 0.18)
          oval(c, 8, -101, 2.6, 11, '#eb9842', 0.18)
        }
        c.restore()
      }
      c.restore()
    }
    // Broad overlapping water leaves fill out the foreground corners.
    const count = Math.ceil(37 + w / (22 * s))
    for (let i = 0; i < count; i++) {
      const t = rand(),
        x = rand() * edge(t),
        y = t * h
      c.save()
      c.translate(x, y)
      c.rotate(rand() * tau)
      const r = (0.35 + rand() * 0.82) * s
      c.scale(r, r)
      oval(c, 0, 7, 29, 53, '#0a403b88')
      path(
        c,
        'M0 42Q-54 -6 0 -60Q51 -7 0 42',
        wash(c, -60, 42, i % 2 ? '#7fcf57' : '#55b65a', '#1c824b', '#0a5847'),
      )
      for (let j = 0; j < 4; j++) {
        c.beginPath()
        c.moveTo(-17, j * 13 - 30)
        c.lineTo(0, j * 13 - 16)
        c.lineTo(17, j * 13 - 30)
        stroke(c, '#c6f15c4a', 2)
      }
      c.beginPath()
      c.moveTo(0, 31)
      c.lineTo(0, -48)
      stroke(c, '#e3ff884f', 2.5)
      c.restore()
    }
    for (let i = 0; i < 9; i++) {
      const t = (i + rand() * 0.48 + side * 0.37) / 9
      const x = Math.min(w * 0.5 - 164 * s, edge(t) + (rand() * 59 + 7) * s)
      const r = (17 + rand() * 29) * s
      if (i % 3 === 2 && t > 0.22 && t < 0.77) continue
      pad(c, x, h * t, r, rand() * tau, true)
      if (i % 3 === 0 || i === 7) lotus(c, x - r * 0.18, h * t - r * 0.25, s * (0.63 + 0.62 * rand()))
      if (i % 2 === 0) pad(c, x + r * 0.84, h * t + r * 0.61, r * 0.59, rand() * tau, true)
    }
    c.restore()
  }
  c.fillStyle = wash(c, 0, Math.max(h * 0.215, 90), '#042c40a1', '#08384700')
  c.fillRect(0, 0, w, h)
}

export function frog(
  c: Brush,
  x: number,
  y: number,
  s: number,
  air: number,
  time: number,
  squish: number,
  scarf = ['#ff7243', '#fc7037', '#ff9840'],
) {
  c.save()
  c.translate(x, y)
  const pulse = sin(time * 3.4)
  c.scale(s * (1 - 0.09 * air + 0.06 * squish), s * (1 + 0.08 * air - 0.16 * squish + 0.016 * pulse))
  const outline = '#114d3a'
  const green = wash(c, -83, 9, '#def973', '#89df37', '#53bc39', '#27975a')
  for (const sign of [-1, 1]) {
    c.save()
    c.scale(sign, 1)
    // Springy thighs and three webbed toes on each foot.
    oval(c, 39, -6, 22, 18, '#5ec33b', -0.9)
    stroke(c, outline, 3)
    c.save()
    c.translate(38, 9)
    c.rotate(air * 0.85)
    oval(c, 4, 0, 18, 8, '#309048')
    stroke(c, outline, 2)
    for (let i = 0; i < 3; i++) oval(c, 10 + i * 8, 6 - i * 4, 7, 4.9, '#9bdf46')
    c.restore()
    c.restore()
  }
  oval(c, 0, -12, 37, 32, green)
  stroke(c, outline, 3)
  oval(c, 0, -9, 28, 25, '#fdf2a5')
  // A knotted marigold scarf lifts on the leap.
  c.save()
  c.translate(-29, -25)
  c.rotate(0.16 * sin(time * 4) - air * 0.48)
  path(c, 'M0 0 Q-16 -23 -40 -16 L-33 -6 L-37 0 Q-16 -5 0 8', scarf[0], '#973d22', 2)
  c.restore()
  oval(c, 0, -26, 38, 12, scarf[1])
  stroke(c, '#903e21', 2.2)
  oval(c, -24, -26, 10, 9, scarf[2])
  for (const sign of [-1, 1]) {
    c.save()
    c.scale(sign, 1)
    c.translate(27, -16)
    c.rotate(-air * 0.97)
    oval(c, 0, 15, 8.5, 19, '#7fda40', 0.16)
    stroke(c, outline, 2.4)
    for (let j = -1; j < 2; j++) {
      oval(c, -1 + j * 8, 30 - Math.abs(j) * 2, 5.6, 6.6, '#a2e749')
      stroke(c, '#2d8e40', 1.45)
    }
    c.restore()
  }
  const blink = time % 4.2
  const open = blink < 0.165 ? 0.06 + (0.94 * Math.abs(blink - 0.0825)) / 0.0825 : 1
  oval(c, 0, -51, 53, 33, green)
  stroke(c, outline, 3)
  oval(c, 0, -36, 43, 16, '#cdf16d')
  for (const sign of [-1, 1]) {
    const a = sign * 28
    oval(c, a, -73, 23, 24, '#a2eb47')
    stroke(c, outline, 3)
    oval(c, a, -73, 18, 18 * open, '#fffbd9')
    if (open > 0.12) {
      oval(c, a - sign * 1.6, -72, 12.7, 14.4 * open, '#153039')
      oval(c, a - 3.5, -77, 4.7, 5 * open, 'white')
      oval(c, a + 4, -68, 2.5, 2.6 * open, '#acffff')
    } else stroke(c, outline, 3.1)
    oval(c, sign * 36, -44, 8.3, 4.7, '#ff9661')
    oval(c, sign * 5, -52, 1.9, 2.8, '#35843b')
    oval(c, sign * 14, -63, 3.8, 2.7, '#d7f575')
  }
  c.beginPath()
  c.moveTo(-21, -43)
  c.quadraticCurveTo(0, -28, 21, -43)
  stroke(c, '#215538', 3.2)
  oval(c, -9, -73, 6, 2, '#edffad', -0.16)
  c.restore()
}

export function koi(c: Brush, x: number, y: number, scale: number, a: number, t: number) {
  c.save()
  c.translate(x, y)
  c.rotate(a)
  c.scale(scale, scale)
  c.globalAlpha = 0.45
  for (const sign of [-1, 1]) {
    oval(c, sign * 13, 1, 9, 15, '#ffb45c', -sign * 0.62)
    oval(c, sign * 9 + 9 * sin(t * 4.8), 39, 6, 15, '#ffe2ad', -sign * 0.6)
  }
  path(c, 'M0 -37 C28 -34 13 14 0 38 C-13 14 -28 -34 0 -37', '#ffe8b5')
  oval(c, -4, -19, 10, 12, '#ff7634')
  oval(c, 6, 7, 6, 9, '#ff7634')
  c.restore()
}
