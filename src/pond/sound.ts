import type { Result } from './game.ts'

// Short pitched water drops and a noise burst through a variable low pass.
// Both outputs hear this game's bus only, never the microphone.
export function makeSound(tap: (stream: MediaStream | undefined) => void) {
  const audio = new AudioContext()
  const bus = audio.createGain()
  const capture = audio.createMediaStreamDestination()
  tap(capture.stream)
  bus.gain.value = 0.5
  bus.connect(audio.destination)
  bus.connect(capture)
  const noise = audio.createBuffer(1, Math.round(audio.sampleRate * 0.45), audio.sampleRate)
  const samples = noise.getChannelData(0)
  for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1

  function note(f: number, end: number, length: number, delay = 0, level = 0.22) {
    const t = audio.currentTime + delay
    const osc = audio.createOscillator(),
      envelope = audio.createGain()
    osc.frequency.setValueAtTime(f, t)
    osc.frequency.exponentialRampToValueAtTime(end, t + length * 0.73)
    envelope.gain.setValueAtTime(0.0001, t)
    envelope.gain.linearRampToValueAtTime(level, t + 0.011)
    envelope.gain.exponentialRampToValueAtTime(0.0001, t + length)
    osc.connect(envelope).connect(bus)
    osc.start(t)
    osc.stop(t + length)
  }
  function splash() {
    const t = audio.currentTime
    const source = audio.createBufferSource(),
      filter = audio.createBiquadFilter(),
      volume = audio.createGain()
    source.buffer = noise
    filter.frequency.setValueAtTime(330, t)
    filter.frequency.exponentialRampToValueAtTime(4200, t + 0.077)
    filter.frequency.exponentialRampToValueAtTime(650, t + 0.37)
    volume.gain.setValueAtTime(0.001, t)
    volume.gain.linearRampToValueAtTime(0.42, t + 0.083)
    volume.gain.exponentialRampToValueAtTime(0.001, t + 0.44)
    source.connect(filter).connect(volume).connect(bus)
    source.start(t)
    for (let i = 0; i < 6; i++) note(168 + i * 45, 336 + i * 104, 0.185, i * 0.065, 0.144)
  }

  return {
    wake() {
      if (audio.state !== 'running') void audio.resume().catch(() => {})
    },
    mute(muted: boolean) {
      bus.gain.setTargetAtTime(muted ? 0 : 0.5, audio.currentTime, 0.007)
    },
    play(result: Result, streak: number) {
      if (result === 'splash') splash()
      else if (result === 'hop') note(244, 810, 0.21)
      else {
        const f = [523.25, 659.25, 784, 987.77, 1046.5][Math.min(4, streak)]
        note(184, 92, 0.18)
        note(f, f, 0.32, 0.022, 0.15)
        if (result === 'perfect') note(f * 1.5, f * 1.5, 0.4, 0.094, 0.12)
      }
    },
    close() {
      capture.stream.getTracks().forEach((track) => track.stop())
      void audio.close()
    },
  }
}
