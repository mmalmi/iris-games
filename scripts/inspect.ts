import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import {
  INPUT_HUD_CLIP,
  INPUT_SKIP_RENDER,
  INPUT_TEX_INDEXED,
  INPUT_UNIX_SECONDS,
  readHeader,
  readMeshOps,
  readTexOps,
  writeInput,
  type InputPacket,
} from '../src/sandbox/abi.ts'
import { sandboxProject } from './game-pack.ts'

export interface InspectOptions {
  projectDir: string
  wasmOnly?: boolean
  frames?: number
  dtMs?: number
  seed?: number
  viewport?: [number, number]
  outDir?: string
  steps?: string[]
  timeoutMs?: number
}

export interface WasmInspectReport {
  mode: 'wasm'
  ok: boolean
  title: string
  engine: string
  wasmBytes: number
  frames: number
  dtMs: number
  initMs: number
  stepMs: { median: number; p95: number; max: number; mean: number }
  memoryBytes: { initial: number; peak: number; end: number; growth: number }
  render: {
    renderFrames: number
    maxDraws: number
    lastDraws: number
    maxHudBytes: number
    meshOps: number
    texOps: number
  }
  audio: {
    rate: number
    pcmFrames: number
    expectedFrames: number
    coverage: number
    rms: number
    cues: number
  }
  saveBytes: number | null
  computeExported: boolean
  errors: string[]
}

export interface BrowserInspectReport {
  mode: 'browser'
  ok: boolean
  title: string
  viewport: [number, number]
  startupMs: number
  canvasFrames: number
  rafMs: { count: number; median: number; p95: number; p99: number; max: number; stallsOver50ms: number }
  gpu: Record<string, unknown> | null
  screenshots: string[]
  consoleErrors: string[]
  pageErrors: string[]
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)))
  return Number(sorted[idx]!.toFixed(3))
}

function round3(n: number): number {
  return Number(n.toFixed(3))
}

export async function inspectWasmProject(opts: InspectOptions): Promise<WasmInspectReport> {
  const dir = resolve(opts.projectDir)
  const resolved = sandboxProject(dir)
  if (!resolved) throw Error('Expected a valid wasm-v1 game project.')
  const wasmBytes = resolved.files['game.wasm']
  if (!wasmBytes) throw Error('Missing game.wasm in project.')

  const frames = Math.max(1, opts.frames ?? 180)
  const dtMs = opts.dtMs ?? 1000 / 60
  const seed = opts.seed ?? 1337
  const [vw, vh] = opts.viewport ?? [1280, 720]
  const errors: string[] = []

  const t0 = performance.now()
  const wasmCopy = new Uint8Array(wasmBytes.byteLength)
  wasmCopy.set(wasmBytes)
  const module = await WebAssembly.compile(wasmCopy)
  const instance = await WebAssembly.instantiate(module, {})
  const ex = instance.exports as Record<string, unknown>
  const mem = ex.memory as WebAssembly.Memory
  const initFn = ex.init as (seed: number, role: number) => number
  const stepFn = ex.step as (dt: number) => number
  const allocAsset = ex.alloc_asset as ((len: number) => number) | undefined
  const loadAsset = ex.load_asset as ((slot: number, ptr: number, len: number) => number) | undefined
  const writeSave = ex.write_save as (() => number) | undefined
  const computeExported = typeof ex.alloc_job === 'function' && typeof ex.run_job === 'function'

  // Load eager local .pak assets if declared and present.
  const eagerAssets = resolved.spec.assets ?? []
  if (allocAsset && loadAsset) {
    for (let i = 0; i < eagerAssets.length; i++) {
      const path = eagerAssets[i]!
      if (!path.endsWith('.pak')) continue
      const data = resolved.files[path]
      if (!data) continue
      const ptr = allocAsset(data.byteLength)
      if (ptr > 0) {
        new Uint8Array(mem.buffer, ptr, data.byteLength).set(data)
        loadAsset(i + 1, ptr, data.byteLength)
      }
    }
  }

  const headerOffset = initFn(seed, 0) >>> 0
  const initMs = round3(performance.now() - t0)
  const initialMem = mem.buffer.byteLength
  let peakMem = initialMem

  // Validates magic, version, and buffer pointers.
  readHeader(new DataView(mem.buffer), headerOffset)

  const stepDurations: number[] = []
  let renderFrames = 0
  let maxDraws = 0
  let lastDraws = 0
  let maxHudBytes = 0
  let meshOpsCount = 0
  let texOpsCount = 0
  let pcmRate = 0
  let totalPcmFrames = 0
  let pcmSqSum = 0
  let pcmSamples = 0
  let cuesCount = 0

  const input: InputPacket = {
    width: vw,
    height: vh,
    dpr: 1,
    flags: 4 | INPUT_TEX_INDEXED | INPUT_SKIP_RENDER | INPUT_UNIX_SECONDS | INPUT_HUD_CLIP,
    keysLo: 0,
    keysHi: 0,
    keysPressedLo: 0,
    keysPressedHi: 0,
    mouseDx: 0,
    mouseDy: 0,
    mouseX: vw * 0.5,
    mouseY: vh * 0.5,
    wheelY: 0,
    mouseButtons: 0,
    touchMoveX: 0,
    touchMoveY: 0,
    netRole: 0,
    netPeerId: 0,
    netPeerCount: 1,
    netConnected: 0,
    timeMs: 0,
  }

  for (let i = 0; i < frames; i++) {
    const view = new DataView(mem.buffer)
    const h = readHeader(view, headerOffset)
    const u32 = new Uint32Array(mem.buffer)
    // Clear host-managed output lengths/counts before each step (matching runtime worker).
    u32[(headerOffset + 20) >> 2] = 0
    u32[(headerOffset + 28) >> 2] = 0
    u32[(headerOffset + 36) >> 2] = 0
    u32[(headerOffset + 44) >> 2] = 0
    u32[(headerOffset + 52) >> 2] = 0
    u32[(headerOffset + 76) >> 2] = 0
    u32[(headerOffset + 92) >> 2] = 0
    u32[(headerOffset + 120) >> 2] = 0
    input.timeMs = i * dtMs
    writeInput(view, h.inputPtr, input)

    const s0 = performance.now()
    const stepFlags = stepFn(dtMs) | 0
    stepDurations.push(performance.now() - s0)

    if (mem.buffer.byteLength > peakMem) peakMem = mem.buffer.byteLength
    const viewAfter = new DataView(mem.buffer)
    const bytesAfter = new Uint8Array(mem.buffer)
    const hAfter = readHeader(viewAfter, headerOffset)
    if (hAfter.meshOpsLen > 0) {
      const ops = readMeshOps(viewAfter, bytesAfter, hAfter.meshOpsPtr, hAfter.meshOpsLen, [])
      meshOpsCount += ops.length
    }
    if (hAfter.texOpsLen > 0) {
      const ops = readTexOps(viewAfter, bytesAfter, hAfter.texOpsPtr, hAfter.texOpsLen, [])
      texOpsCount += ops.length
    }
    if (stepFlags & 1) {
      renderFrames++
      lastDraws = hAfter.drawsCount
      if (lastDraws > maxDraws) maxDraws = lastDraws
      if (hAfter.hudLen > maxHudBytes) maxHudBytes = hAfter.hudLen
      cuesCount += hAfter.audioCount
    }
    if (hAfter.pcmFrames > 0) {
      pcmRate = hAfter.pcmRate
      totalPcmFrames += hAfter.pcmFrames
      const pcm = new Int16Array(mem.buffer, hAfter.pcmPtr, hAfter.pcmFrames * 2)
      for (let s = 0; s < pcm.length; s++) {
        const v = pcm[s]! / 32768
        pcmSqSum += v * v
      }
      pcmSamples += pcm.length
    }
  }

  let saveBytes: number | null = null
  if (writeSave) {
    try {
      saveBytes = writeSave() | 0
    } catch (e) {
      errors.push(`write_save failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const endMem = mem.buffer.byteLength
  const sorted = [...stepDurations].sort((a, b) => a - b)
  const mean = stepDurations.reduce((a, b) => a + b, 0) / stepDurations.length
  const expectedFrames = pcmRate > 0 ? Math.round((frames * dtMs * pcmRate) / 1000) : 0
  const coverage = expectedFrames > 0 ? round3(totalPcmFrames / expectedFrames) : 0
  const rms = pcmSamples > 0 ? round3(Math.sqrt(pcmSqSum / pcmSamples)) : 0

  return {
    mode: 'wasm',
    ok: errors.length === 0 && renderFrames > 0,
    title: resolved.spec.title,
    engine: resolved.spec.engine,
    wasmBytes: wasmBytes.byteLength,
    frames,
    dtMs: round3(dtMs),
    initMs,
    stepMs: {
      median: percentile(sorted, 0.5),
      p95: percentile(sorted, 0.95),
      max: round3(sorted[sorted.length - 1] ?? 0),
      mean: round3(mean),
    },
    memoryBytes: {
      initial: initialMem,
      peak: peakMem,
      end: endMem,
      growth: endMem - initialMem,
    },
    render: {
      renderFrames,
      maxDraws,
      lastDraws,
      maxHudBytes,
      meshOps: meshOpsCount,
      texOps: texOpsCount,
    },
    audio: {
      rate: pcmRate,
      pcmFrames: totalPcmFrames,
      expectedFrames,
      coverage,
      rms,
      cues: cuesCount,
    },
    saveBytes,
    computeExported,
    errors,
  }
}

export async function inspectBrowserProject(opts: InspectOptions): Promise<BrowserInspectReport> {
  const dir = resolve(opts.projectDir)
  const resolved = sandboxProject(dir)
  if (!resolved) throw Error('Expected a valid wasm-v1 game project.')

  const [vw, vh] = opts.viewport ?? [1280, 720]
  const outDir = opts.outDir ? resolve(opts.outDir) : null
  if (outDir) await mkdir(outDir, { recursive: true })
  const timeoutMs = opts.timeoutMs ?? 60_000
  const steps = opts.steps && opts.steps.length ? opts.steps : ['wait:1500', 'frames:60']

  const prevDir = process.env.IRIS_GAME_DIR
  process.env.IRIS_GAME_DIR = dir
  const { createServer } = await import('vite')
  const server = await createServer({
    root: resolve(import.meta.dirname, '..'),
    server: { host: '127.0.0.1', port: 0 },
    logLevel: 'silent',
  })
  await server.listen()
  const baseUrl = server.resolvedUrls!.local[0]!
  const devPath = JSON.parse(server.config.define!.__DEV_GAME__) as string
  const sep = devPath.includes('?') ? '&' : '?'
  const url = `${baseUrl}${devPath.replace(/^\//, '')}${sep}gpuProfile=1`

  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  const screenshots: string[] = []
  const { chromium } = await import('@playwright/test')
  const launchArgs = [
    '--enable-unsafe-webgpu',
    '--ignore-gpu-blocklist',
    ...(process.platform === 'darwin' ? ['--use-angle=metal'] : []),
  ]
  const browser = await chromium.launch({ headless: true, args: launchArgs })
  try {
    const context = await browser.newContext({ viewport: { width: vw, height: vh } })
    const page = await context.newPage()
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })
    page.on('pageerror', (err) => pageErrors.push(err.message))

    const t0 = performance.now()
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
    const canvas = page.locator('canvas[data-sandbox]').first()
    await canvas.waitFor({ state: 'visible', timeout: timeoutMs })
    await page.waitForFunction(
      () => {
        const c = document.querySelector('canvas[data-sandbox]')
        return c?.getAttribute('data-state') === 'ready' && Number(c?.getAttribute('data-frames') || '0') > 0
      },
      undefined,
      { timeout: timeoutMs },
    )
    const startupMs = round3(performance.now() - t0)

    // Install lightweight rAF sampler in the page.
    await page.evaluate(() => {
      const w = window as unknown as { __inspectRaf?: number[]; __inspectLast?: number }
      w.__inspectRaf = []
      w.__inspectLast = performance.now()
      const tick = (now: number) => {
        const d = now - (w.__inspectLast ?? now)
        w.__inspectLast = now
        if (d > 0 && d < 5000) w.__inspectRaf!.push(d)
        requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })

    for (const raw of steps) {
      const parts = raw.split(':')
      const kind = parts[0]
      if (kind === 'wait') {
        const ms = Math.max(0, Number(parts[1] ?? 500))
        await page.waitForTimeout(ms)
      } else if (kind === 'frames') {
        const count = Math.max(1, Number(parts[1] ?? 60))
        await page.evaluate(
          (n) =>
            new Promise<void>((resolveDone) => {
              let left = n
              const step = () => {
                if (--left <= 0) resolveDone()
                else requestAnimationFrame(step)
              }
              requestAnimationFrame(step)
            }),
          count,
        )
      } else if (kind === 'key') {
        const code = parts[1] ?? 'Space'
        await page.keyboard.press(code)
      } else if (kind === 'hold') {
        const code = parts[1] ?? 'KeyW'
        const ms = Math.max(16, Number(parts[2] ?? 400))
        await page.keyboard.down(code)
        await page.waitForTimeout(ms)
        await page.keyboard.up(code)
      } else if (kind === 'click') {
        const [cx, cy] = (parts[1] ?? `${vw / 2},${vh / 2}`).split(',').map(Number)
        await page.mouse.click(cx || vw / 2, cy || vh / 2)
      } else if (kind === 'shot') {
        const name = parts[1] ?? `shot-${screenshots.length + 1}.png`
        const dest = outDir ? join(outDir, name) : resolve(name)
        await mkdir(resolve(dest, '..'), { recursive: true })
        await page.screenshot({ path: dest })
        screenshots.push(dest)
      } else {
        throw Error(`Unknown inspect step "${raw}" (use wait:ms, frames:N, key:Code, hold:Code:ms, click:x,y, shot:file.png)`)
      }
    }

    if (outDir && screenshots.length === 0) {
      const dest = join(outDir, 'final.png')
      await page.screenshot({ path: dest })
      screenshots.push(dest)
    }

    const metrics = await page.evaluate(() => {
      const w = window as unknown as {
        __inspectRaf?: number[]
        __irisGpuStats?: () => Record<string, unknown> | null
      }
      const c = document.querySelector('canvas[data-sandbox]')
      return {
        canvasFrames: Number(c?.getAttribute('data-frames') || '0'),
        raf: w.__inspectRaf ?? [],
        gpu: typeof w.__irisGpuStats === 'function' ? w.__irisGpuStats() : null,
      }
    })

    const sortedRaf = [...metrics.raf].sort((a, b) => a - b)
    const stallsOver50ms = sortedRaf.filter((d) => d > 50).length
    const report: BrowserInspectReport = {
      mode: 'browser',
      ok: consoleErrors.length === 0 && pageErrors.length === 0 && metrics.canvasFrames > 0,
      title: resolved.spec.title,
      viewport: [vw, vh],
      startupMs,
      canvasFrames: metrics.canvasFrames,
      rafMs: {
        count: sortedRaf.length,
        median: percentile(sortedRaf, 0.5),
        p95: percentile(sortedRaf, 0.95),
        p99: percentile(sortedRaf, 0.99),
        max: round3(sortedRaf[sortedRaf.length - 1] ?? 0),
        stallsOver50ms,
      },
      gpu: metrics.gpu,
      screenshots,
      consoleErrors,
      pageErrors,
    }
    if (outDir) {
      await writeFile(join(outDir, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    }
    return report
  } finally {
    await browser.close()
    await server.close()
    if (prevDir === undefined) delete process.env.IRIS_GAME_DIR
    else process.env.IRIS_GAME_DIR = prevDir
  }
}

export async function runInspectCli(argv: string[]) {
  let wasmOnly = false
  let json = false
  let frames: number | undefined
  let dtMs: number | undefined
  let seed: number | undefined
  let viewport: [number, number] | undefined
  let outDir: string | undefined
  const steps: string[] = []
  const positional: string[] = []

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--wasm') wasmOnly = true
    else if (arg === '--json') json = true
    else if (arg.startsWith('--frames=')) frames = Number(arg.slice('--frames='.length))
    else if (arg.startsWith('--dt=')) dtMs = Number(arg.slice('--dt='.length))
    else if (arg.startsWith('--seed=')) seed = Number(arg.slice('--seed='.length))
    else if (arg.startsWith('--out=')) outDir = arg.slice('--out='.length)
    else if (arg.startsWith('--viewport=')) {
      const [w, h] = arg.slice('--viewport='.length).split('x').map(Number)
      if (!w || !h) throw Error('Invalid --viewport=WxH')
      viewport = [w, h]
    } else if (arg === '--step') {
      const next = argv[++i]
      if (!next) throw Error('--step requires an action')
      steps.push(next)
    } else if (arg.startsWith('--step=')) {
      steps.push(arg.slice('--step='.length))
    } else if (arg.startsWith('--')) {
      throw Error(`Unknown inspect option: ${arg}`)
    } else {
      positional.push(arg)
    }
  }
  if (positional.length !== 1) {
    throw Error(
      'Usage: pnpm games inspect <projectDir> [--wasm] [--frames=180] [--viewport=1280x720] [--out=<dir>] [--step <action>...] [--json]',
    )
  }
  const opts: InspectOptions = {
    projectDir: positional[0]!,
    wasmOnly,
    frames,
    dtMs,
    seed,
    viewport,
    outDir,
    steps,
  }
  const report = wasmOnly ? await inspectWasmProject(opts) : await inspectBrowserProject(opts)
  if (json) {
    console.log(JSON.stringify(report, null, 2))
  } else if (report.mode === 'wasm') {
    console.log(
      `${report.title} [wasm] · ${report.frames}f init=${report.initMs}ms step med=${report.stepMs.median}ms p95=${report.stepMs.p95}ms max=${report.stepMs.max}ms · mem=${(report.memoryBytes.peak / 1048576).toFixed(1)}MiB (+${report.memoryBytes.growth}B) · draws=${report.render.maxDraws} · pcm=${report.audio.coverage}x rms=${report.audio.rms} · ok=${report.ok}`,
    )
  } else {
    const vramTex = typeof report.gpu?.vramTexBytes === 'number' ? (report.gpu.vramTexBytes / 1048576).toFixed(1) : '?'
    const gpuMs = typeof report.gpu?.gpuFrameMs === 'number' ? report.gpu.gpuFrameMs.toFixed(2) : '?'
    console.log(
      `${report.title} [browser] · startup=${report.startupMs}ms frames=${report.canvasFrames} rAF med=${report.rafMs.median}ms p95=${report.rafMs.p95}ms stalls=${report.rafMs.stallsOver50ms} · gpu=${gpuMs}ms texVRAM=${vramTex}MiB · errors=${report.consoleErrors.length + report.pageErrors.length} · ok=${report.ok}`,
    )
  }
  if (!report.ok) process.exitCode = 1
}
