import { clamp, tau, type V } from './math.ts'

export type Motion = {
  phase: number
  speed: number
  air: number
  vertical: number
  land: number
  action: number
  flight: boolean
  time: number
}

// Each entry maps from the suit's standing pose directly to the animated pose.
// Positive X is the wearer's left. The forearm carries the glove and held gear.
export const joint = {
  hips: 0,
  chest: 1,
  head: 2,
  rightThigh: 3,
  rightShin: 4,
  rightFoot: 5,
  rightArm: 6,
  rightHand: 7,
  leftThigh: 8,
  leftShin: 9,
  leftFoot: 10,
  leftArm: 11,
  leftHand: 12,
  hem: 13,
  lantern: 14,
}

const { sin, cos, acos, atan2, PI } = Math
const mix = (a: number, b: number, t: number) => a + (b - a) * t
export function ease(t: number) {
  t = clamp(t)
  return t * t * (3 - 2 * t)
}

// Metres per full two-step cycle. Advance phase by actual travel, not time.
export function stride(speed: number) {
  return 0.88 + 0.36 * clamp(speed, 0, 12)
}

export function point(m: Float32Array, bone: number, x: number, y: number, z: number): V {
  const k = 16 * bone
  return [
    x * m[k] + y * m[k + 4] + z * m[k + 8] + m[k + 12],
    x * m[k + 1] + y * m[k + 5] + z * m[k + 9] + m[k + 13],
    x * m[k + 2] + y * m[k + 6] + z * m[k + 10] + m[k + 14],
  ]
}

// Rotate around a bind-pose pivot, placing it on the moving parent joint.
function pivot(
  m: Float32Array,
  bone: number,
  x: number,
  y: number,
  z: number,
  at: V,
  pitch: number,
  yaw = 0,
  roll = 0,
) {
  const i = bone * 16
  const p = sin(pitch),
    P = cos(pitch),
    a = sin(yaw),
    A = cos(yaw),
    r = sin(roll),
    R = cos(roll)
  m[i] = A * R
  m[i + 1] = r
  m[i + 2] = -a * R
  m[i + 4] = a * p - A * r * P
  m[i + 5] = R * P
  m[i + 6] = A * p + a * r * P
  m[i + 8] = a * P + A * r * p
  m[i + 9] = -R * p
  m[i + 10] = A * P - a * r * p
  for (let j = 0; j < 3; j++) m[i + 12 + j] = at[j] - x * m[i + j] - y * m[i + 4 + j] - z * m[i + 8 + j]
  m[i + 15] = 1
}

const hip = 0.82,
  knee = 0.45,
  ankle = 0.145
const thigh = hip - knee,
  shin = knee - ankle

export function animate({ phase, speed, air, vertical, land, action, flight, time }: Motion) {
  const m = new Float32Array(15 * 16)
  const move = ease(speed / 0.85),
    run = ease((speed - 1.6) / 2.8),
    sprint = ease((speed - 4.3) / 3.7)
  const floating = flight ? 1 : air,
    rising = ease((vertical + 4) / 9)
  const work = Math.sin(clamp(action) * PI) ** 2
  const breath = sin(time * 2.35)
  const cycle = phase / tau
  const distance = stride(speed)
  const contact = Math.min(0.59, (0.76 + 0.018 * sprint) / distance)
  const beat = phase - contact * PI
  const swing = -sin(beat) * move * (1 - floating)
  const twist = (0.086 + 0.074 * run) * swing
  const sway = -0.021 * cos(beat) * move * (1 - floating)
  const walkHeight = 0.76 + 0.041 * cos(beat * 2)
  const runHeight = 0.751 - 0.053 * cos(beat * 2)
  let height = mix(0.813, mix(walkHeight, runHeight, run), move) - land * 0.145
  height = mix(height, flight ? 0.84 + 0.025 * breath : 0.807, floating)
  const feet = []
  for (const s of [-1, 1]) {
    const t = (cycle + (s < 0 ? 0 : 0.5)) % 1
    const support = clamp(t / contact)
    const recover = clamp((t - contact) / (1 - contact))
    const toe = 0.38 + 0.25 * run,
      heel = 0.23 - 0.082 * run
    // While planted, move backwards at exactly the speed of the body.
    // Roll heel to toe, then tuck under the thigh on the return stroke.
    let z = distance * contact * (0.5 - support + ease(recover))
    z -= (0.062 + 0.085 * run) * sin(tau * recover) * (1 - 0.82 * ease((recover - 0.42) / 0.31))
    let pitch = toe * ease((support - 0.62) / 0.38) - heel * (1 - ease(support / 0.25))
    pitch -= (toe + heel) * ease((recover - 0.36) / 0.64)
    pitch += 0.32 * run * sin(PI * recover)
    z *= move
    pitch *= move
    const lift =
      (0.065 + 0.169 * run + 0.025 * sprint) * sin(PI * recover) ** 1.5 * (1 + 0.45 * cos(PI * recover))
    let y = ankle * cos(pitch) + Math.max(0.19 * sin(pitch), -0.1 * sin(pitch)) + move * lift
    const flutter = sin(3 * time + s)
    z = mix(z, flight ? -0.35 + 0.078 * flutter : -0.05 - s * (0.11 + 0.13 * rising), floating)
    y = mix(y, flight ? 0.32 + 0.042 * flutter : 0.235 + 0.122 * rising - 0.045 * s, floating)
    pitch = mix(pitch, flight ? 0.87 : 0.24 + 0.21 * rising, floating)
    const offset = -s * 0.112 * sin(twist)
    const reach = thigh + shin - 0.002
    // Avoid stretching or sliding at full extension. Lower the pelvis a
    // little before the stride would put either ankle beyond reach.
    height = Math.min(height, y + Math.sqrt(Math.max(0, reach ** 2 - (z - offset) ** 2)))
    feet.push({ s, y, z, pitch })
  }
  pivot(m, joint.hips, 0, hip, 0, [sway, height, 0], 0, twist)
  const waist = point(m, joint.hips, 0, 0.874, 0)
  waist[1] += 0.004 * breath
  const lean = flight
    ? 0.53
    : (0.06 + 0.13 * run + 0.09 * sprint) * move + 0.24 * land + 0.09 * work + 0.065 * air
  pivot(m, joint.chest, 0, 0.874, 0, waist, lean + 0.01 * breath, -twist - 0.13 * work, swing * 0.036)
  pivot(
    m,
    joint.head,
    0,
    1.3,
    0,
    point(m, joint.chest, 0, 1.3, 0),
    0.19 * lean + 0.018 * breath,
    -0.24 * twist,
  )

  for (const { s, y, z, pitch } of feet) {
    const leg = s < 0 ? joint.rightThigh : joint.leftThigh
    const x = s * 0.112
    const socket = point(m, joint.hips, x, hip, 0)
    const dy = height - y,
      dz = z - socket[2]
    const len = Math.hypot(dy, dz)
    const axis = -atan2(dz, dy)
    const bend = (a: number, b: number) => acos(clamp((len * len + a * a - b * b) / (2 * len * a), -1, 1))
    pivot(m, leg, x, hip, 0, socket, axis - bend(thigh, shin))
    pivot(m, leg + 1, x, knee, 0, point(m, leg, x, knee, 0), axis + bend(shin, thigh))
    pivot(m, leg + 2, x, ankle, 0, point(m, leg + 1, x, ankle, 0), pitch)

    const shoulder = point(m, joint.chest, s * 0.232, 1.188, 0)
    const reach = s < 0 ? work : 0
    const pulse = -s * swing
    const swingArm = pulse * (0.44 + 0.31 * run + 0.2 * sprint) + move * (0.105 + 0.295 * run)
    const floatArm = flight ? 0.81 + 0.09 * breath : s * (0.14 + 0.52 * rising)
    const upper = mix(swingArm + floating * floatArm + 0.1 * land, -1.07, reach)
    const out = s * (0.085 + 0.034 * move + floating * (flight ? 0.73 : 0.47) + 0.32 * land + 0.022 * breath)
    const bendArm = mix(0.12 + move * (0.27 + 0.74 * run) - pulse * 0.22 + floating * 0.28, 0.74, reach)
    pivot(m, leg + 3, s * 0.232, 1.188, 0, shoulder, upper, 0, out)
    pivot(
      m,
      leg + 4,
      s * 0.246,
      0.975,
      0,
      point(m, leg + 3, s * 0.246, 0.975, 0),
      upper - bendArm,
      -s * (0.14 * run + 0.26 * reach),
      out * 0.51,
    )
  }
  // The mantle is fixed to the shoulders. Its bottom edge trails behind
  // the legs and twists a little later than the chest.
  const breeze = 0.035 * sin(time * 2.7) + 0.09 * move * cos(beat)
  pivot(
    m,
    joint.hem,
    0,
    1.22,
    -0.16,
    point(m, joint.chest, 0, 1.22, -0.16),
    lean + 0.02 + 0.29 * run + 0.16 * sprint + 0.43 * floating + 0.05 * sin(time * 4 + beat),
    breeze,
    breeze * 0.6,
  )
  // The handle swivels in the glove, keeping the lamp below the hand.
  pivot(
    m,
    joint.lantern,
    -0.261,
    0.74,
    0.047,
    point(m, joint.rightHand, -0.261, 0.74, 0.047),
    -0.14 * move * cos(beat) - 0.14 * work - 0.22 * floating,
    0,
    -0.07,
  )
  return m
}
