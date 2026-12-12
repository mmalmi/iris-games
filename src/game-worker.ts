import { createSimulation, type Op } from './simulation'

// This worker script ships with the player. The only executable content a
// package may contribute is the two numeric modules, each with zero imports.
type Request = { physics: Uint8Array; rules: Uint8Array; seed: number } | { ops: Op[] }
let run: Awaited<ReturnType<typeof createSimulation>> | undefined
// Allow bursts for spawning and streaming tiles. A game that repeatedly
// completes just inside the host's watchdog still has to fit a 60 Hz budget.
let credit = 150
self.onmessage = async ({ data }: MessageEvent<Request>) => {
  try {
    if ('ops' in data && run) {
      for (const [op] of data.ops) if (op === 'step') credit = Math.min(150, credit + 6)
      const start = performance.now()
      const frame = run(data.ops)
      credit -= performance.now() - start
      if (credit < 0) throw Error()
      self.postMessage(frame)
    } else if ('physics' in data && !run) {
      run = await createSimulation(data.physics, data.rules, data.seed)
      self.postMessage('ready')
    } else throw Error()
  } catch {
    self.postMessage('error')
  }
}
