export const layers = ['wind', 'surf', 'forest', 'mill', 'crystal', 'fire', 'night'] as const
export type Layer = (typeof layers)[number]

const random = (lo: number, hi: number) => lo + Math.random() * (hi - lo)

export function makeNoise(ctx: BaseAudioContext) {
  // All textures read the same short mono buffer from different offsets.
  const buffer = ctx.createBuffer(1, ctx.sampleRate * 3, ctx.sampleRate)
  const data = buffer.getChannelData(0)
  for (let i = 0; i < data.length; i++) data[i] = random(-1, 1)
  return buffer
}

function play(
  source: AudioScheduledSourceNode,
  out: AudioNode,
  at: number,
  volume: number,
  length: number,
  attack: number,
) {
  const envelope = out.context.createGain()
  envelope.gain.setValueAtTime(0, at)
  envelope.gain.linearRampToValueAtTime(volume, at + attack)
  envelope.gain.exponentialRampToValueAtTime(0.00001, at + length)
  source.connect(envelope).connect(out)
  source.start(at)
  source.stop(at + length + 0.01)
}

export function tone(
  out: AudioNode,
  at: number,
  frequency: number,
  volume: number,
  length: number,
  end = frequency,
  attack = 0.016,
) {
  const wave = out.context.createOscillator()
  wave.frequency.setValueAtTime(frequency, at)
  if (end !== frequency) wave.frequency.exponentialRampToValueAtTime(end, at + length * 0.55)
  play(wave, out, at, volume, length, attack)
}

// Each bed uses a narrow slice of noise. A slow oscillator controls the
// amplitude, while the independent filter sweep keeps gusts from repeating.
export function texture(layer: Layer, out: AudioNode, noise: AudioBuffer) {
  const ctx = out.context
  const loops: AudioScheduledSourceNode[] = []
  function modulate(target: AudioParam, rate: number, depth: number) {
    const oscillator = ctx.createOscillator()
    const amount = ctx.createGain()
    oscillator.frequency.value = rate
    amount.gain.value = depth
    oscillator.connect(amount).connect(target)
    oscillator.start()
    loops.push(oscillator)
  }
  function bed(hz: number, level: number, rate: number, depth: number, q = 0.8) {
    const hiss = ctx.createBufferSource(),
      filter = ctx.createBiquadFilter(),
      gain = ctx.createGain()
    hiss.buffer = noise
    hiss.loop = true
    hiss.playbackRate.value = random(0.85, 1)
    filter.type = 'bandpass'
    filter.frequency.value = hz
    filter.Q.value = q
    gain.gain.value = level
    modulate(filter.frequency, random(0.055, 0.15), hz * 0.28)
    modulate(gain.gain, rate, level * depth)
    hiss.connect(filter).connect(gain).connect(out)
    hiss.start(ctx.currentTime, random(0, noise.duration))
    loops.push(hiss)
  }
  switch (layer) {
    case 'wind':
      bed(330, 0.15, 0.096, 0.56)
      break
    case 'surf':
      bed(240, 0.16, 0.137, 0.8)
      bed(1450, 0.04, 0.115, 0.85)
      break
    case 'forest':
      bed(2050, 0.044, 0.19, 0.6)
      break
    case 'mill':
      bed(530, 0.105, 0.59, 0.94)
      break
    case 'crystal':
      bed(785, 0.032, 0.16, 0.6, 8)
      break
    case 'fire':
      bed(190, 0.21, 0.51, 0.33)
      bed(1750, 0.026, 0.98, 0.45)
      break
    case 'night':
      bed(2530, 0.04, 0.3, 0.5, 3)
      break
  }
  return () => {
    for (const source of loops) source.stop()
  }
}

// Schedule just one short phrase at a time. Return the delay to the next.
export function accent(layer: Layer, out: AudioNode, noise: AudioBuffer) {
  const t = out.context.currentTime + 0.02
  switch (layer) {
    case 'forest': {
      const f = random(1300, 2000)
      tone(out, t, f, 0.031, 0.22, f * 1.55, 0.05)
      tone(out, t + 0.15, f * 1.4, 0.023, 0.26, f * 0.93, 0.035)
      if (Math.random() < 0.6) tone(out, t + 0.36, f, 0.016, 0.19, f * 1.4)
      return random(2.6, 7.8)
    }
    case 'mill':
      tone(out, t, 155, 0.032, 0.19, 85, 0.007)
      tone(out, t + 0.08, 270, 0.012, 0.55, 380, 0.07)
      return 2 / 0.59
    case 'crystal': {
      const f = [523.25, 587.33, 659.25, 784, 880, 1046.5][Math.floor(Math.random() * 6)]
      tone(out, t, f, 0.043, 3.9)
      tone(out, t, f * 1.004, 0.021, 3.1)
      tone(out, t, f * 2.67, 0.009, 1.15)
      return Math.random() < 0.25 ? random(0.35, 0.74) : random(2, 4)
    }
    case 'fire': {
      const pop = out.context.createBufferSource()
      pop.buffer = noise
      pop.playbackRate.value = random(0.13, 0.45)
      play(pop, out, t, random(0.033, 0.095), random(0.045, 0.18), 0.002)
      return random(0.08, 0.56)
    }
    case 'night': {
      const f = random(2600, 3300)
      for (let i = 0; i < 5; i++) tone(out, t + i * 0.062, f, 0.014, 0.08, f * 1.028, 0.012)
      return random(0.74, 2.35)
    }
  }
}

export function piano(out: AudioNode, key: number) {
  const pitch = [0, 2, 4, 5, 7, 9, 11, 12][key]
  if (pitch === undefined) return
  const f = 261.626 * 2 ** (pitch / 12)
  const t = out.context.currentTime
  // Paired strings beat slowly. The stiffer upper partials die away first.
  tone(out, t, f, 0.073, 3.2, f, 0.005)
  tone(out, t, f * 1.002, 0.034, 2.6, f * 1.002, 0.009)
  tone(out, t, f * 2.001, 0.045, 1.55, f * 2.001, 0.003)
  tone(out, t, f * 3.005, 0.027, 1.28, f * 3.005, 0.003)
  tone(out, t, f * 5.027, 0.012, 0.58, f * 5.027, 0.002)
}

// A short heel impact followed by the scuff of the sole on the ground.
export function footfall(out: AudioNode, noise: AudioBuffer, speed: number, landing: boolean) {
  const ctx = out.context,
    t = ctx.currentTime
  const strength = landing ? 1.35 : Math.min(1, 0.32 + speed * 0.09)
  const source = ctx.createBufferSource(),
    filter = ctx.createBiquadFilter()
  source.buffer = noise
  source.playbackRate.value = random(0.81, 1.19)
  filter.type = 'lowpass'
  filter.frequency.setValueAtTime(random(640, 950), t)
  filter.frequency.exponentialRampToValueAtTime(190, t + 0.09)
  filter.connect(out)
  play(source, filter, t, 0.102 * strength, 0.16, 0.009)
  tone(out, t, random(112, 134), 0.037 * strength, 0.115, 49, 0.006)
}

export function impact(kind: 'knock' | 'bark', out: AudioNode, pan: number, noise: AudioBuffer) {
  const ctx = out.context,
    t = ctx.currentTime
  const stereo = ctx.createStereoPanner()
  stereo.pan.value = pan
  stereo.connect(out)
  const burst = ctx.createBufferSource()
  burst.buffer = noise
  burst.playbackRate.value = random(0.25, 0.37)
  if (kind === 'knock') {
    const f = random(182, 209)
    play(burst, stereo, t, 0.135, 0.085, 0.001)
    tone(stereo, t, f, 0.15, 0.27, f * 0.96, 0.002)
    tone(stereo, t, f * 2.49, 0.071, 0.2, f * 2.45, 0.002)
    return
  }

  // A short, rough voiced puff, with a dropping resonant throat.
  const throat = ctx.createBiquadFilter(),
    voice = ctx.createOscillator()
  throat.type = 'bandpass'
  throat.frequency.setValueAtTime(960, t)
  throat.frequency.exponentialRampToValueAtTime(430, t + 0.16)
  throat.Q.value = 1.25
  throat.connect(stereo)
  const pitch = random(185, 225)
  voice.type = 'sawtooth'
  voice.frequency.setValueAtTime(pitch * 0.67, t)
  voice.frequency.exponentialRampToValueAtTime(pitch, t + 0.044)
  voice.frequency.exponentialRampToValueAtTime(pitch * 0.46, t + 0.21)
  play(voice, throat, t, 0.32, 0.49, 0.046)
  play(burst, throat, t, 0.23, 0.38, 0.023)
}
