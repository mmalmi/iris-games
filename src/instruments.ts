import { cross, mul, norm, rgb, tau, up } from './math'
import { Frame, Mesh } from './mesh'

const ink = rgb('#202039'),
  ivory = rgb('#fff6d8'),
  gold = rgb('#ffba36')
const copper = rgb('#bf6329'),
  mahogany = rgb('#753c35'),
  oak = rgb('#ba6640')
const sides = [-1, 1]

function piano(f: Frame) {
  const jade = rgb('#20b29c'),
    deep = rgb('#19505e')
  f.box([0, 0.73, -0.15], [1.73, 1.28, 0.43], deep)
  f.box([0, 1.1, 0.08], [1.61, 0.44, 0.09], jade)
  f.box([0, 1.38, -0.14], [1.85, 0.07, 0.56], deep)
  f.box([0, 1.33, -0.14], [1.79, 0.035, 0.51], gold)
  f.box([0, 0.12, -0.14], [1.8, 0.12, 0.49], jade)
  f.box([0, 0.75, 0.28], [1.8, 0.095, 0.54], deep)
  f.box([0, 0.82, 0.12], [1.61, 0.12, 0.08], rgb('#ef4956'))
  for (const s of sides) {
    const x = s * 0.835
    f.box([x, 0.83, 0.3], [0.119, 0.13, 0.47], jade)
    f.box([x, 0.385, 0.41], [0.106, 0.66, 0.106], jade)
    f.box([x, 0.08, 0.03], [0.116, 0.08, 0.93], deep)
    for (const z of [-0.29, 0.41]) f.box([x, 0.035, z], [0.13, 0.07, 0.13], gold)
    f.box([s * 0.44, 1.105, 0.13], [0.49, 0.015, 0.014], gold)
  }
  f.box([0, 0.74, -0.371], [1.57, 1.064, 0.018], mahogany)
  for (let i = -2; i <= 2; i++) f.box([i * 0.377, 0.74, -0.39], [0.063, 1.064, 0.053], jade)

  // Four octaves with accidentals in pairs and triples, finished by a high C.
  for (let i = 0; i < 29; i++) {
    const x = (i - 14) * 0.053
    f.box([x, 0.822, 0.349], [0.049, 0.05, 0.37], ivory)
    if (i < 28 && i % 7 !== 2 && i % 7 !== 6) f.box([x + 0.0265, 0.873, 0.275], [0.031, 0.056, 0.23], ink)
  }
  for (const x of [-0.1, 0, 0.1]) f.box([x, 0.089, 0.17], [0.06, 0.036, 0.21], gold)
  const badge = f.offset([0, 1.105, 0.135]).spin(tau / 8)
  badge.box([0, 0, 0], [0.148, 0.148, 0.023], gold)
  badge.box([0, 0, 0.015], [0.072, 0.072, 0.02], ivory)
}

function gramophone(f: Frame) {
  for (const s of sides) {
    for (const t of sides) {
      f.box([s * 0.39, 0.08, t * 0.32], [0.15, 0.16, 0.15], ink)
      f.box([s * 0.436, 0.445, t * 0.364], [0.108, 0.49, 0.1], copper)
    }
    f.box([s * 0.32, 0.445, 0.42], [0.025, 0.325, 0.024], gold)
  }
  f.box([0, 0.445, 0], [0.93, 0.55, 0.81], mahogany)
  for (const h of [0.17, 0.716]) {
    f.box([0, h, 0], [1.042, 0.092, 0.919], oak)
    f.box([0, h + 0.059, 0], [1.007, 0.026, 0.88], gold)
  }
  for (const y of [0.34, 0.445, 0.55]) f.box([0, y, 0.407], [0.53, 0.052, 0.024], ink)
  f.box([0, 0.44, -0.411], [0.6, 0.297, 0.018], oak)
  for (const x of [-0.24, 0, 0.24]) f.box([x, 0.44, -0.423], [0.025, 0.211, 0.013], gold)
  f.cone(0.788, 0.023, 0.363, 0.363, ink, 28)
  f.cone(0.811, 0.009, 0.112, 0.112, rgb('#ef4348'), 16)
  f.cone(0.82, 0.044, 0.018, 0.018, gold)
  const arm = f.offset([-0.351, 0.78, -0.29])
  arm.cone(0, 0.139, 0.059, 0.049, copper)
  arm.box([0, 0.126, 0.19], [0.034, 0.033, 0.4], gold)
  arm.box([0.081, 0.126, 0.374], [0.18, 0.033, 0.035], gold)
  arm.oval([0.167, 0.087, 0.374], [0.067, 0.056, 0.05], ink, 1)

  // A hollow flared bell. Use separate inside faces to keep the throat
  // dark and the folds of the brass readable from either side.
  const stem = f.offset([0.331, 0.78, -0.317])
  stem.cone(0, 0.394, 0.071, 0.063, copper)
  stem.oval([0, 0.394, 0], [0.084, 0.084, 0.084], gold, 1)
  const axis = norm([-0.58, 0.41, 0.73]),
    x = norm(cross(up, axis))
  const bell = new Frame(f.mesh, stem.point(0, 0.394, 0), x, cross(axis, x), axis)
  const rings = [
    [0.015, 0.068],
    [0.29, 0.101],
    [0.47, 0.183],
    [0.64, 0.347],
    [0.74, 0.503],
  ]
  function point(j: number, i: number, inner: boolean) {
    const [z, r] = rings[j]
    const angle = (i * tau) / 20
    const radius = r * (i % 2 ? 0.93 : 1) - (inner ? 0.022 : 0)
    return bell.point(Math.cos(angle) * radius, Math.sin(angle) * radius, z)
  }
  for (let i = 0; i < 20; i++) {
    const a = (k: number) => point(k, i, false),
      b = (k: number) => point(k, i + 1, false)
    const c = (k: number) => point(k, i, true),
      d = (k: number) => point(k, i + 1, true)
    for (let j = 1; j < rings.length; j++) {
      f.mesh.quad(a(j - 1), b(j - 1), b(j), a(j), i % 2 ? gold : rgb('#e7931f'))
      f.mesh.quad(c(j - 1), c(j), d(j), d(j - 1), mul(gold, (0.18 + j * 0.19) * (i % 2 ? 0.87 : 1)))
      if (j === rings.length - 1) f.mesh.quad(a(j), b(j), d(j), c(j), ivory)
    }
  }
}

function dog(f: Frame) {
  const fur = rgb('#f49341'),
    ear = rgb('#a0482a'),
    red = rgb('#ff423e')
  f.oval([0, 0.382, -0.1], [0.3, 0.332, 0.391], fur, 1)
  f.oval([0, 0.385, 0.11], [0.241, 0.292, 0.231], ivory, 1)
  for (const s of sides) {
    f.oval([s * 0.244, 0.22, -0.132], [0.153, 0.22, 0.22], fur, 1)
    f.oval([s * 0.143, 0.234, 0.229], [0.092, 0.23, 0.11], fur, 1)
    f.oval([s * 0.143, 0.074, 0.276], [0.103, 0.074, 0.151], ivory, 1)
  }
  const tail = f.offset([0.16, 0.279, -0.35]).spin(-0.88)
  tail.cone(0, 0.462, 0.059, 0.084, fur)
  tail.oval([0, 0.5, 0], [0.088, 0.13, 0.085], ivory, 1)
  f.offset([0, 0, 0.035]).cone(0.542, 0.105, 0.318, 0.307, red, 12)
  f.oval([0, 0.496, 0.377], [0.066, 0.077, 0.024], gold, 1)
  const head = f.offset([0, 0.863, 0.131]).spin(-0.12)
  head.oval([0, 0, 0], [0.405, 0.383, 0.358], fur, 2)
  head.oval([0, 0.054, 0.282], [0.077, 0.202, 0.089], ivory, 1)
  head.oval([0, -0.233, 0.378], [0.064, 0.104, 0.038], rgb('#ff7594'), 1)
  for (const s of sides) {
    head
      .offset([s * 0.364, -0.013, -0.022])
      .spin(s * 0.27)
      .oval([0, 0, 0], [0.159, 0.314, 0.174], ear, 1)
    head.oval([s * 0.145, 0.014, 0.322], [0.045, 0.069, 0.026], ink, 1)
    head.oval([s * 0.145 - 0.008, 0.038, 0.345], [0.015, 0.018, 0.01], ivory, 0, 1)
    head.oval([s * 0.075, -0.121, 0.328], [0.126, 0.105, 0.126], ivory, 1)
  }
  head.oval([0, -0.07, 0.439], [0.088, 0.054, 0.061], ink, 1)
}

function stump(f: Frame) {
  // Brass pivot holding the swinging handle at the edge of the stump.
  f.box([-0.7, 0.07, 0], [0.44, 0.14, 0.51], mahogany)
  for (const s of sides) {
    f.box([-0.7, 0.47, s * 0.105], [0.14, 0.8, 0.08], copper)
    f.oval([-0.7, 0.81, s * 0.11], [0.116, 0.116, 0.085], gold, 1)
  }
  f.cone(0, 0.632, 0.489, 0.41, mahogany, 12)
  for (let i = 0; i < 12; i++) {
    const angle = (i * tau) / 12
    const bark = f.offset([0.405 * Math.cos(angle), 0, 0.405 * Math.sin(angle)])
    bark.cone(0, 0.607 - 0.034 * (i % 3), 0.13, 0.04, i % 2 ? oak : copper, 5)
    if (i % 2) bark.cone(0, 0.217, 0.218, 0.072, mahogany, 6)
  }
  for (let i = 0; i < 4; i++) {
    const r = 0.38 - i * 0.096
    f.cone(0.632 + i * 0.0045, 0.0045, r, r, i % 2 ? rgb('#efaf64') : rgb('#ffda93'), 14)
  }
}

export function mallet(): Mesh {
  const f = new Frame(new Mesh())
  const handle = f.spin(-tau / 4)
  handle.cone(0, 0.717, 0.053, 0.038, oak)
  for (let i = 0; i < 4; i++) handle.cone(0.057 * i, 0.05, 0.058, 0.058, mahogany)
  handle.cone(0.521, 0.096, 0.049, 0.07, gold)
  const head = f.offset([0.7, 0, 0])
  head.box([0, 0, 0], [0.212, 0.26, 0.196], rgb('#405379'))
  for (const s of sides) head.box([0, s * 0.135, 0], [0.234, 0.05, 0.212], rgb('#98b4cd'))
  head.box([0, 0, 0], [0.085, 0.218, 0.201], gold)
  return f.mesh
}

export function instrument(kind: 'piano' | 'gramophone' | 'hammer' | 'dog'): Mesh {
  const f = new Frame(new Mesh())
  if (kind === 'piano') piano(f)
  else if (kind === 'gramophone') gramophone(f)
  else if (kind === 'dog') dog(f)
  else stump(f)
  return f.mesh
}
