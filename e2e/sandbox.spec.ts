import { once } from 'node:events'
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'
import { matchFilters, type Filter } from 'nostr-tools/filter'
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type Event, type EventTemplate } from 'nostr-tools/pure'
import { fromHex } from '@hashtree/core'
import { WebSocket } from 'ws'
import { catalog, json, upload } from '../tests/haps-fixture'
import { encodeJoinToken, gameQuery, listingPath, playPath } from '../src/haps-address'
import type { InputPacket } from '../src/sandbox/abi'
import { SESSION_KIND } from '../src/sandbox/lobby'
import { coolName } from '../src/profile-name'
import { startLocalFipsWebSocketSeed } from './fixtures/localFipsWebSocketSeed'

// Hand-assembled zero-import wasm-v1 module:
// - exports memory (min 2, max 4 pages), init(seed, role) -> 64, step(dt) -> 1
// - populates AbiHeader at byte 64, sky gradient in SceneState at byte 512,
//   and emits a HUD rect + network ping frame when connected.
function buildSandboxTestWasm(
  requestMenu: boolean | 'quit' = false,
  pcm = false,
  playerLabels = false,
  minSaveLen = 4,
): Uint8Array {
  const bytes: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]
  const uleb = (n: number) => {
    const out: number[] = []
    do {
      let b = n & 0x7f
      n >>>= 7
      if (n !== 0) b |= 0x80
      out.push(b)
    } while (n !== 0)
    return out
  }
  const sleb = (n: number) => {
    const out: number[] = []
    for (;;) {
      let b = n & 0x7f
      n >>= 7
      const done = (n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0)
      if (!done) b |= 0x80
      out.push(b)
      if (done) break
    }
    return out
  }
  const section = (id: number, body: number[]) => bytes.push(id, ...uleb(body.length), ...body)
  const str = (s: string) => [s.length, ...Array.from(s, (c) => c.charCodeAt(0))]
  const i32Const = (v: number) => [0x41, ...sleb(v)]
  const i32Load = (offset: number) => [0x28, 2, ...uleb(offset)]
  const i32Store = (offset: number) => [0x36, 2, ...uleb(offset)]

  // Types: 0 = (i32, i32) -> i32; 1 = (f32) -> i32; 2 = () -> i32; 3 = (i32) -> i32
  section(1, [
    4,
    0x60, 2, 0x7f, 0x7f, 1, 0x7f,
    0x60, 1, 0x7d, 1, 0x7f,
    0x60, 0, 1, 0x7f,
    0x60, 1, 0x7f, 1, 0x7f,
  ])
  section(3, [4, 0, 1, 2, 3])
  section(5, [1, 1, 2, 4])
  section(7, [
    5,
    ...str('memory'), 2, 0,
    ...str('init'), 0, 0,
    ...str('step'), 0, 1,
    ...str('write_save'), 0, 2,
    ...str('load_save'), 0, 3,
  ])

  // init(seed, role): write AbiHeader at 64, SceneState sky at 512, return 64
  const initCode: number[] = [
    0, // 0 locals
    // header.magic = 0x5741534D
    ...i32Const(64),
    ...i32Const(0x5741534d),
    ...i32Store(0),
    // header.version = 1
    ...i32Const(64),
    ...i32Const(1),
    ...i32Store(4),
    // header.input_ptr = 256
    ...i32Const(64),
    ...i32Const(256),
    ...i32Store(8),
    // header.scene_ptr = 512
    ...i32Const(64),
    ...i32Const(512),
    ...i32Store(12),
    // header.hud_ptr = 1024
    ...i32Const(64),
    ...i32Const(1024),
    ...i32Store(40),
    // header.net_in_ptr = 4096, cap = 4096
    ...i32Const(64),
    ...i32Const(4096),
    ...i32Store(56),
    ...i32Const(64),
    ...i32Const(4096),
    ...i32Store(60),
    // header.net_out_ptr = 8192, cap = 4096
    ...i32Const(64),
    ...i32Const(8192),
    ...i32Store(68),
    ...i32Const(64),
    ...i32Const(4096),
    ...i32Store(72),
    // header.save_ptr = 12288, cap = 1024
    ...i32Const(64),
    ...i32Const(12288),
    ...i32Store(80),
    ...i32Const(64),
    ...i32Const(1024),
    ...i32Store(84),
    // scene.flags = 2 (sky gradient), skyTop = #2266cc, skyHorizon = #99ccff
    ...i32Const(512),
    ...i32Const(2),
    ...i32Store(76),
    ...i32Const(512),
    ...i32Const(0xffcc6622 | 0),
    ...i32Store(100),
    ...i32Const(512),
    ...i32Const(0xffffcc99 | 0),
    ...i32Store(104),
    ...i32Const(64),
    0x0b,
  ]

  // step(dt): count Escape rising edges (KEY_LO bit 21 in keysPressedLo at 256+24),
  // write 2 HUD_RECTs (48 bytes) at 1024 (2nd rect encodes Escape count in R channel), return 1
  // Two HUD_TEXT commands requesting the host / first guest. Anonymous
  // fallbacks are the only strings in game memory.
  const label = (addr: number, ref: number, y: number) => [
    ...i32Const(addr), ...i32Const(((ref << 26) | 3)), ...i32Store(0),
    ...i32Const(addr), ...i32Const(0x42000000), ...i32Store(4), // x = 32
    ...i32Const(addr), ...i32Const(y), ...i32Store(8),
    ...i32Const(addr), ...i32Const(0x41800000), ...i32Store(12), // size = 16
    ...i32Const(addr), ...i32Const(-1), ...i32Store(16),
    ...i32Const(addr), ...i32Const(1160), ...i32Store(20),
    ...i32Const(addr), ...i32Const(4), ...i32Store(24),
  ]
  const inlineTokenBytes = Array.from(new TextEncoder().encode('\x1e1:Guest 1\x1f tagged \x1e0:Host\x1f'))
  const inlineTextOp = (addr: number, y: number) => [
    ...i32Const(addr), ...i32Const((3 << 24) | 3), ...i32Store(0), // HUD_TEXT, align=0, flags=3 (bold+shadow)
    ...i32Const(addr), ...i32Const(0x42000000), ...i32Store(4), // x = 32
    ...i32Const(addr), ...i32Const(y), ...i32Store(8),
    ...i32Const(addr), ...i32Const(0x41800000), ...i32Store(12), // size = 16
    ...i32Const(addr), ...i32Const(-1), ...i32Store(16),
    ...i32Const(addr), ...i32Const(1200), ...i32Store(20),
    ...i32Const(addr), ...i32Const(inlineTokenBytes.length), ...i32Store(24),
  ]
  const stepCode: number[] = [
    0,
    ...i32Const(256),
    ...i32Load(24),
    ...i32Const(1 << 21),
    0x71, // i32.and
    0x04,
    0x40, // if (void)
    ...i32Const(16000),
    ...i32Const(16000),
    ...i32Load(0),
    ...i32Const(1),
    0x6a, // i32.add
    ...i32Store(0),
    0x0b, // end if
    ...i32Const(1024),
    ...i32Const(1), // HUD_RECT
    ...i32Store(0),
    ...i32Const(1024),
    ...i32Const(0x41a00000), // x = 20.0f
    ...i32Store(4),
    ...i32Const(1024),
    ...i32Const(0x42800000), // y = 64.0f
    ...i32Store(8),
    ...i32Const(1024),
    ...i32Const(0x42c80000), // w = 100.0f
    ...i32Store(12),
    ...i32Const(1024),
    ...i32Const(0x41c00000), // h = 24.0f
    ...i32Store(16),
    ...i32Const(1024),
    ...i32Const(0xff78ffd5 | 0), // green rect
    ...i32Store(20),
    ...i32Const(1048),
    ...i32Const(1), // HUD_RECT #2 (escape counter indicator)
    ...i32Store(0),
    ...i32Const(1048),
    ...i32Const(0x43020000), // x = 130.0f
    ...i32Store(4),
    ...i32Const(1048),
    ...i32Const(0x42800000), // y = 64.0f
    ...i32Store(8),
    ...i32Const(1048),
    ...i32Const(0x41c00000), // w = 24.0f
    ...i32Store(12),
    ...i32Const(1048),
    ...i32Const(0x41c00000), // h = 24.0f
    ...i32Store(16),
    ...i32Const(1048),
    ...i32Const(0xff000000 | 0),
    ...i32Const(16000),
    ...i32Load(0),
    ...i32Const(0xff),
    0x71, // i32.and
    0x72, // i32.or
    ...i32Store(20),
    ...(playerLabels ? [
      ...i32Const(1160), ...i32Const(0x72656550), ...i32Store(0), // "Peer"
      ...label(1072, 1, 0x43000000), // y = 128
      ...label(1100, 2, 0x43200000), // y = 160
      ...i32Const(64),
      ...i32Const(104),
      ...i32Store(44), // header.hud_len default
      // Only emit inline peer-token HUD line (y = 192) when InputState.flags & 64 is set.
      ...i32Const(256),
      ...i32Load(12),
      ...i32Const(64),
      0x71, // i32.and
      0x04,
      0x40, // if (flags & 64)
      ...inlineTextOp(1128, 0x43400000), // y = 192
      ...i32Const(64),
      ...i32Const(132),
      ...i32Store(44), // header.hud_len = 132
      0x0b, // end if
    ] : [
      ...i32Const(64),
      ...i32Const(48),
      ...i32Store(44), // header.hud_len
    ]),
    // Optional stereo silence. Write exactly dt_ms * 16 frames at 16 kHz.
    ...(pcm ? [
      ...i32Const(64), ...i32Const(16384), ...i32Store(88),
      ...i32Const(64), ...i32Const(16000), ...i32Store(96),
      ...i32Const(64), 0x20, 0, ...i32Const(16), 0xb3, 0x94, 0xa9, ...i32Store(92),
    ] : []),
    // A game requesting the menu every frame must still need a fresh input edge.
    ...i32Const(requestMenu === 'quit' ? 17 : requestMenu ? 9 : 1),
    // Odd Escape counts request pointer capture, even counts display a menu.
    ...i32Const(16000),
    ...i32Load(0),
    ...i32Const(1),
    0x71, // i32.and
    ...i32Const(1),
    0x74, // i32.shl
    0x72, // i32.or
    0x0b,
  ]

  // write_save(): write 4-byte marker at save_ptr (12288) and return 4
  const writeSaveCode: number[] = [
    0,
    ...i32Const(12288),
    ...i32Const(0x31564c49), // "ILV1"
    ...i32Store(0),
    ...i32Const(4),
    0x0b,
  ]
  // A valid save needs at least `minSaveLen` bytes (default 4-byte fixture header).
  const loadSaveCode: number[] = [0, 0x20, 0, ...i32Const(minSaveLen), 0x4f, 0x0b]

  section(10, [
    4,
    ...uleb(initCode.length), ...initCode,
    ...uleb(stepCode.length), ...stepCode,
    ...uleb(writeSaveCode.length), ...writeSaveCode,
    ...uleb(loadSaveCode.length), ...loadSaveCode,
  ])
  if (playerLabels) {
    // Active data segment at offset 1200 holding "\x1e1:Guest 1\x1f tagged \x1e0:Host\x1f"
    section(11, [
      1,
      0, ...i32Const(1200), 0x0b,
      ...uleb(inlineTokenBytes.length), ...inlineTokenBytes,
    ])
  }
  return new Uint8Array(bytes)
}

async function setupHapsSandbox(
  pages: Page[],
  fipsSeedUrl?: string,
  requestMenu: boolean | 'quit' = false,
  pcm = false,
  minSaveLen = 4,
  wasm = buildSandboxTestWasm(requestMenu, pcm, false, minSaveLen),
) {
  const key = generateSecretKey()
  const manifest = {
    engine: 'wasm-v1',
    title: 'Sandbox Cube',
    controls: [
      { action: 'Move up', key: 'KeyW' },
      { action: 'Move down', key: 'KeyS' },
      { action: 'Sprint', key: 'ShiftLeft' },
    ],
    objective: 'Zero-import WASM multiplayer check.',
    multiplayer: true,
    pointerLock: true,
    touchControls: 'fps',
    assets: [],
  }
  const files = {
    'game.json': json(manifest),
    'game.wasm': wasm,
  }
  const { blocks, release, put } = await catalog(files)
  const pkg = release.package
  const created_at = Math.floor(Date.now() / 1000)
  const event = finalizeEvent(
    {
      kind: 30078,
      created_at,
      tags: [['d', `haps/release/${pkg.name}/1.0.0/iris-game-v1`]],
      content: JSON.stringify(release),
    },
    key,
  )
  const address = { author: event.pubkey, name: pkg.name }
  const cid = await put(json(event))
  const { payload, store } = await upload(blocks)
  const head = finalizeEvent(
    {
      kind: 32267,
      created_at,
      tags: [
        ['d', pkg.name],
        ['name', 'Sandbox Cube'],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload,
        description: 'Zero-import sandbox test.',
        card: cid,
        releases: [{ id: event.id, cid, target: pkg.target, version: pkg.version }],
      }),
    },
    key,
  )

  for (const page of pages) {
    page.on('pageerror', (err) => {
      throw err
    })
    await page.routeWebSocket('**/*', (ws) => {
      const url = new URL(ws.url()).href
      if (fipsSeedUrl && url === 'wss://fips1.iris.to/fips') return void bridgeFipsSeed(ws, fipsSeedUrl)
      if (new URL(url).pathname === '/fips') return void ws.close()
      ws.onMessage((message) => {
        const [type, id] = JSON.parse(String(message))
        if (type !== 'REQ') return
        ws.send(JSON.stringify(['EVENT', id, head]))
        ws.send(JSON.stringify(['EOSE', id]))
      })
    })
    await page.route(/^https:/, async (r) => {
      const hex = r.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
      if (!hex) return r.abort()
      const bytes =
        blocks.get('blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4)) ??
        (await store.get(fromHex(hex)))
      if (!bytes) return r.abort()
      return r.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
    })
  }

  return {
    pin: gameQuery(address),
    listing: listingPath(address),
    play: playPath(address),
  }
}

test('warm frames stay within budget and slow displays keep the PCM clock', async ({ page }) => {
  const { pin } = await setupHapsSandbox([page], undefined, false, true)
  await page.goto('/' + pin)
  const canvas = page.locator('canvas[data-sandbox]')
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  await page.keyboard.press('w')
  const result = await canvas.evaluate(async (el) => {
    const frames = () => Number(el.getAttribute('data-frames'))
    const origRaf = window.requestAnimationFrame.bind(window)
    const wait = (ready: () => boolean) => new Promise<void>((resolve) => {
      const check = () => ready() ? resolve() : origRaf(check)
      check()
    })
    const warm = frames() + 5
    await wait(() => frames() >= warm)
    const start = performance.now()
    await wait(() => frames() >= warm + 10)
    const elapsed = performance.now() - start
    // Slow the real renderer and worker to one refresh per 60 ms or more.
    // The foreground audio stall guard may split a slow display interval into an
    // audio-only catch-up step plus the visual step, so verify the combined PCM
    // clock matches real elapsed wall time without oversized drops.
    const packets: number[] = []
    let recording = false
    const play = AudioBufferSourceNode.prototype.start
    AudioBufferSourceNode.prototype.start = function (...args) {
      if (recording && this.buffer?.numberOfChannels === 2) packets.push(this.buffer.duration)
      play.apply(this, args)
    }
    const postPort = MessagePort.prototype.postMessage
    MessagePort.prototype.postMessage = function (data: unknown, ...rest: unknown[]) {
      if (recording && data && typeof data === 'object' && 'buf' in data && 'rate' in data) {
        const { buf, rate } = data as { buf?: ArrayBuffer; rate?: number }
        if (buf instanceof ArrayBuffer && typeof rate === 'number' && rate > 0) {
          packets.push((buf.byteLength / 4) / rate)
        }
      }
      return (postPort as (...a: unknown[]) => void).call(this, data, ...rest)
    }
    let slowTicks = 0
    window.requestAnimationFrame = (cb) => {
      const begin = performance.now()
      const tick = (now: number) => {
        if (now - begin < 60) {
          origRaf(tick)
        } else {
          slowTicks++
          cb(now)
        }
      }
      return origRaf(tick)
    }
    await wait(() => slowTicks >= 2)
    recording = true
    const slowStart = performance.now()
    await wait(() => slowTicks >= 10)
    const slowWallSec = (performance.now() - slowStart) / 1000
    recording = false
    return { elapsed, slowWallSec, durations: packets }
  })
  expect(result.elapsed).toBeLessThan(1000)
  expect(result.slowWallSec).toBeGreaterThanOrEqual(0.45)
  expect(result.durations.length).toBeGreaterThanOrEqual(8)
  let totalPcm = 0
  for (const duration of result.durations) {
    expect(duration).toBeGreaterThan(0)
    expect(duration).toBeLessThanOrEqual(0.165)
    totalPcm += duration
  }
  expect(totalPcm).toBeGreaterThanOrEqual(result.slowWallSec - 0.1)
  expect(totalPcm).toBeLessThanOrEqual(result.slowWallSec + 0.1)
})

test('save imports must fit both limits and be accepted before replacing a game', async ({ page }) => {
  const { pin } = await setupHapsSandbox([page])
  await page.goto('/' + pin)
  const canvas = page.locator('canvas[data-sandbox]')
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  const saves = page.getByRole('dialog', { name: 'Saves' })
  const load = (size: number) => saves.locator('input[type=file]').setInputFiles({
    name: 'world.iris-save', mimeType: 'application/octet-stream', buffer: Buffer.alloc(size),
  })
  const openSaves = async () => {
    await page.keyboard.press('Shift+Tab')
    await page.getByRole('button', { name: 'Saves', exact: true }).click()
  }
  await openSaves()
  await load(1024)
  await expect(saves).toBeHidden()
  await openSaves()
  const original = page.workers()
  await load(4 * 1024 * 1024 + 1)
  await expect(saves).toContainText('Save size must be between 1 byte and 4 MiB')
  await load(1025)
  await expect(saves).toContainText('Save exceeds game capacity')
  await load(3)
  await expect(saves).toContainText('Game rejected save')
  await expect.poll(() => page.workers().length).toBe(original.length)
  expect(page.workers().every(worker => original.includes(worker))).toBe(true)
  // Reload before another valid import can mask a corrupted local root.
  await page.reload()
  await expect(canvas).toHaveAttribute('data-state', 'ready')
})

test('a stopped game offers a refresh that starts it again', async ({ page }) => {
  await page.addInitScript(() => {
    const Native = window.Worker
    window.Worker = class extends Native {
      constructor(...args: ConstructorParameters<typeof Worker>) {
        super(...args)
        Object.assign(window, { stopGame: (message: string) => this.dispatchEvent(new MessageEvent('message', { data: { type: 'error', message } })) })
      }
    }
  })
  const { pin } = await setupHapsSandbox([page])
  await page.goto('/' + pin)
  const canvas = page.locator('canvas[data-sandbox]')
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  await page.evaluate(() => (window as unknown as { stopGame(message: string): void }).stopGame('Out of breath.'))
  const alert = page.getByRole('alert')
  await expect(alert).toContainText('Game stopped')
  await expect(alert).toContainText('Out of breath.')
  await expect(alert.getByRole('link', { name: 'Back to Games', exact: true })).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('stopped.png') })
  await alert.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  await expect(alert).toBeHidden()
})

test('a slow step shows a non-blocking banner instead of killing the game', async ({ page }) => {
  await page.addInitScript(() => {
    const Native = window.Worker
    let stallSteps = false
    window.Worker = class extends Native {
      override postMessage(message: unknown, transfer?: StructuredSerializeOptions | Transferable[]) {
        if (stallSteps && (message as { type?: string })?.type === 'step') {
          return
        }
        return super.postMessage(message, transfer as Transferable[])
      }
    }
    Object.assign(window, {
      setStallSteps: (next: boolean) => {
        stallSteps = next
      },
    })
  })
  const { pin } = await setupHapsSandbox([page])
  await page.goto('/' + pin)
  const canvas = page.locator('canvas[data-sandbox]')
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  await page.evaluate(() => (window as unknown as { setStallSteps(next: boolean): void }).setStallSteps(true))
  const banner = page.getByRole('status')
  await expect(banner).toContainText('Game is taking a while…', { timeout: 7000 })
  await expect(page.getByRole('alert')).toHaveCount(0)
  await page.screenshot({ path: test.info().outputPath('slow-banner.png') })
  await banner.getByRole('button', { name: 'Wait', exact: true }).click()
  await expect(banner).toBeHidden()
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  // Reload and verify Stop cleanly terminates a stalled game.
  await page.reload()
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  await page.evaluate(() => (window as unknown as { setStallSteps(next: boolean): void }).setStallSteps(true))
  await expect(banner).toContainText('Game is taking a while…', { timeout: 7000 })
  await banner.getByRole('button', { name: 'Stop', exact: true }).click()
  const alert = page.getByRole('alert')
  await expect(alert).toContainText('Game stopped')
  await expect(alert).toContainText('Stopped by player.')
})

test('rejected local save offers download backup and start fresh recovery', async ({ page }) => {
  // Game writes 4-byte saves, while load_save requires >= 8 bytes (simulates an incompatible older save).
  const { pin } = await setupHapsSandbox([page], undefined, false, false, 8)
  await page.goto('/' + pin)
  const canvas = page.locator('canvas[data-sandbox]')
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  await page.keyboard.press('Shift+Tab')
  await page.getByRole('button', { name: 'Saves', exact: true }).click()
  const saves = page.getByRole('dialog', { name: 'Saves' })
  await saves.getByRole('button', { name: 'Save now', exact: true }).click()
  await expect(saves).toContainText('Saved locally')

  // Reloading loads the stored 4-byte save, which the game rejects on boot.
  await page.reload()
  const alert = page.getByRole('alert')
  await expect(alert).toContainText('Game stopped')
  await expect(alert).toContainText('Game rejected save.')
  await expect(alert.getByRole('button', { name: 'Download save', exact: true })).toBeVisible()
  const startFresh = alert.getByRole('button', { name: 'Start fresh', exact: true })
  await expect(startFresh).toBeVisible()

  // Starting fresh clears the broken local save slot and boots cleanly.
  await startFresh.click()
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  await expect(alert).toBeHidden()

  // A subsequent reload stays clean (the rejected save was released).
  await page.reload()
  await expect(canvas).toHaveAttribute('data-state', 'ready')
})

// Observe the packets that reach the game, including taps between rendered frames.
async function observeInput(page: Page) {
  return page.evaluateHandle(() => {
    const stats = { frames: 0, primary: 0, clicks: 0, caps: 0, forward: 0, flushes: 0, unlockedFlushes: 0, lastKeysLo: 0 }
    const flush = WebGL2RenderingContext.prototype.flush
    WebGL2RenderingContext.prototype.flush = function () {
      if (this.canvas === document.pointerLockElement) stats.flushes++
      else stats.unlockedFlushes++
      flush.call(this)
    }
    const post = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (data, ...rest: unknown[]) {
      if (data?.type === 'step') {
        const input: InputPacket = data.input
        stats.frames++
        stats.lastKeysLo = input.keysLo
        if (input.mouseButtons & 1) stats.primary++
        if (input.mouseButtons & 256) stats.clicks++
        if (input.keysPressedHi & (1 << 23)) stats.caps++
        if (input.keysPressedLo & 1) stats.forward++
      }
      Reflect.apply(post, this, [data, ...rest])
    }
    return stats
  })
}

test('Capturing the pointer consumes only the focus click, including when held', async ({ page }) => {
  const { pin } = await setupHapsSandbox([page])
  await page.goto('/' + pin)
  const canvas = page.locator('canvas[data-sandbox]')
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  const input = await observeInput(page)
  const clicks = () => input.evaluate(s => s.clicks)
  const frames = () => input.evaluate(s => s.frames)
  const locked = () => page.evaluate(() => Boolean(document.pointerLockElement))
  for (const previous of [1, 3]) {
    await canvas.click() // ordinary menu selection
    await expect.poll(clicks).toBe(previous)
    await page.keyboard.press('Escape') // fixture enters gameplay
    const start = await frames()
    await expect.poll(frames).toBeGreaterThan(start + 3)
    const held = await input.evaluate(s => s.primary)
    await page.mouse.down()
    await expect.poll(locked, { message: previous === 1 ? 'initial capture' : 'recapture' }).toBe(true)
    const captured = await frames()
    const submitted = await input.evaluate(s => s.flushes)
    await expect.poll(frames).toBeGreaterThan(captured + 3)
    await expect.poll(() => input.evaluate(s => s.flushes)).toBeGreaterThan(submitted)
    expect(await input.evaluate(s => s.unlockedFlushes)).toBe(0)
    expect(await input.evaluate(s => s.primary)).toBe(held)
    expect(await clicks()).toBe(previous)
    await page.mouse.up()
    await page.mouse.down()
    await expect.poll(clicks).toBe(previous + 1)
    await expect.poll(() => input.evaluate(s => s.primary)).toBeGreaterThan(held)
    await page.mouse.up()
    if (previous === 1) {
      await page.evaluate(() => document.exitPointerLock())
      const notice = page.getByText(/Mouse unlocked/)
      await expect(notice).toBeVisible()
      await canvas.click()
      await expect.poll(locked).toBe(true)
      await expect(notice).toBeHidden({ timeout: 1000 })
      expect(await clicks()).toBe(previous + 1)
    }
    await page.keyboard.press('Backslash') // return to menu
    await expect.poll(locked).toBe(false)
  }
})

test('Caps Lock sends one high-word press per toggle and respects rebinding', async ({ page }) => {
  const { pin } = await setupHapsSandbox([page])
  await page.goto('/' + pin)
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
  const input = await observeInput(page)
  const caps = () => input.evaluate(s => s.caps)
  await page.keyboard.press('CapsLock')
  await expect.poll(caps).toBe(1)
  // On macOS, changing the lock state can produce a single event per toggle.
  const toggle = (on: boolean) => page.evaluate(enabled => {
    window.dispatchEvent(new KeyboardEvent(enabled ? 'keydown' : 'keyup', {
      code: 'CapsLock', key: 'CapsLock', modifierCapsLock: enabled,
    }))
  }, on)
  await toggle(true)
  await expect.poll(caps).toBe(2)
  await toggle(false)
  await expect.poll(caps).toBe(3)

  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('c')
  const controls = page.getByRole('dialog', { name: 'Controls' })
  await controls.getByRole('button', { name: /Move up/ }).click()
  await toggle(true)
  await controls.getByRole('button', { name: 'Done' }).click()
  await toggle(false)
  await expect.poll(() => input.evaluate(s => s.forward)).toBe(1)
  expect(await caps()).toBe(3)
})

test('menus release pointer capture and in-game key swaps persist', async ({ page }) => {
  const { pin } = await setupHapsSandbox([page])
  await page.goto('/' + pin)
  const canvas = page.locator('canvas[data-sandbox]')
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  const locked = () => page.evaluate(() => Boolean(document.pointerLockElement))
  await canvas.click()
  await expect.poll(locked).toBe(false)
  await page.keyboard.press('Escape')
  const frame = Number(await canvas.getAttribute('data-frames'))
  await expect.poll(async () => Number(await canvas.getAttribute('data-frames'))).toBeGreaterThan(frame + 4)
  await canvas.click()
  await expect.poll(locked).toBe(true)
  await page.keyboard.press('Backslash')
  await expect.poll(locked).toBe(false)
  await canvas.click()
  await expect.poll(locked).toBe(false)

  const controls = page.getByRole('dialog', { name: 'Controls' })
  for (const reload of [false, true]) {
    if (reload) {
      await page.reload()
      await expect(canvas).toHaveAttribute('data-state', 'ready')
    }
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('c')
    await expect(controls).toBeVisible()
    const sens = controls.getByRole('slider', { name: 'Mouse sensitivity' })
    const up = controls.getByRole('button', { name: /Move up/ })
    const down = controls.getByRole('button', { name: /Move down/ })
    if (!reload) {
      await expect(sens).toHaveValue('1')
      await sens.fill('0.5')
      await expect(controls).toContainText('0.50×')
      await up.click()
      await page.keyboard.press('s')
    } else {
      await expect(sens).toHaveValue('0.5')
      await expect(controls).toContainText('0.50×')
      await controls.locator('.sens-reset').click()
      await expect(sens).toHaveValue('1')
      await expect(controls).toContainText('1.00×')
    }
    await expect(up.locator('kbd')).toHaveText('S')
    await expect(down.locator('kbd')).toHaveText('W')
    await controls.getByRole('button', { name: 'Done' }).click()
  }
})

test('F1 opens and closes Controls from play, the overlay and a pending rebind', async ({ page }) => {
  const { pin } = await setupHapsSandbox([page])
  await page.goto('/' + pin)
  const canvas = page.locator('canvas[data-sandbox]')
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  const controls = page.getByRole('dialog', { name: 'Controls' })
  const overlay = page.getByTestId('iris-overlay-bar')
  const locked = () => page.evaluate(() => Boolean(document.pointerLockElement))
  const frames = async () => Number(await canvas.getAttribute('data-frames'))
  const hint = page.getByTestId('overlay-hint')
  await expect(hint).toContainText('F1')
  if (process.env.CAPTURE_SHOTS) await page.screenshot({ path: `${process.env.CAPTURE_SHOTS}/f1-hint.png` })

  // From captured play: the mouse is released, solo play stops, and the same key resumes.
  await page.keyboard.press('Escape') // fixture enters gameplay
  const start = await frames()
  await expect.poll(frames).toBeGreaterThan(start + 3)
  await canvas.click()
  await expect.poll(locked).toBe(true)
  await page.keyboard.press('F1')
  await expect(controls).toBeVisible()
  await expect.poll(locked).toBe(false)
  await expect(controls.getByTestId('host-keys')).toHaveText(/F1\s*Controls\s*Shift\+Tab\s*Overlay\s*T\s*Chat/)
  if (process.env.CAPTURE_SHOTS) await page.screenshot({ path: `${process.env.CAPTURE_SHOTS}/f1-controls.png` })
  await page.keyboard.press('F1')
  await expect(controls).toBeHidden()
  await expect(canvas).toBeFocused()
  const resumed = await frames()
  await expect.poll(frames).toBeGreaterThan(resumed + 3)

  // From the overlay it opens Controls, and closing goes back to the game.
  await page.keyboard.press('Shift+Tab')
  await expect(overlay.getByRole('button', { name: 'Resume game' })).toBeFocused()
  await page.keyboard.press('F1')
  await expect(controls).toBeVisible()
  await page.keyboard.press('F1')
  await expect(controls).toBeHidden()
  await expect(overlay).not.toBeVisible()

  // F1 is never taken as a binding. It closes the dialog and leaves the key as it was.
  await page.keyboard.press('F1')
  const up = controls.getByRole('button', { name: /Move up/ })
  await up.click()
  await expect(up).toContainText('Press key')
  await page.keyboard.press('F1')
  await expect(controls).toBeHidden()
  await page.keyboard.press('F1')
  await expect(up.locator('kbd')).toHaveText('W')
  await page.keyboard.press('F1')

  // Another open dialog keeps the screen.
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('j')
  const invite = page.getByRole('dialog', { name: 'Invite' })
  await expect(invite).toBeVisible()
  await page.keyboard.press('F1')
  await expect(invite).toBeVisible()
  await expect(controls).toBeHidden()
})

test('reopening Controls at once ignores the late close event of the previous dialog', async ({ page }) => {
  const { pin } = await setupHapsSandbox([page])
  await page.goto('/' + pin)
  const canvas = page.locator('canvas[data-sandbox]')
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  const controls = page.getByRole('dialog', { name: 'Controls' })
  await page.keyboard.press('F1')
  await expect(controls).toBeVisible()
  // Close and reopen in one task, so the browser reports the first close after the second open.
  // Microtasks between the presses let the page update. They run before the close event.
  const reopened = await page.evaluate(async () => {
    const dialog = document.querySelector<HTMLDialogElement>('dialog[aria-label="Controls"]')!
    const closed = new Promise((resolve) => dialog.addEventListener('close', resolve, { once: true }))
    const press = () =>
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'F1', key: 'F1', cancelable: true }))
    press()
    for (let i = 0; i < 20; i++) await Promise.resolve()
    press()
    const open = dialog.open
    await closed
    return open
  })
  expect(reopened).toBe(true)
  await expect(controls).toBeVisible()
  await page.keyboard.press('F1')
  await expect(controls).toBeHidden()
  await expect(canvas).toBeFocused()
})

test('a player who already uses F1 as the Esc alias keeps it', async ({ page }) => {
  const { pin } = await setupHapsSandbox([page])
  await page.goto('/' + pin)
  const canvas = page.locator('canvas[data-sandbox]')
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  const controls = page.getByRole('dialog', { name: 'Controls' })
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) if (key.startsWith('iris-games:esc-alias:')) localStorage.removeItem(key)
  })
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('c')
  const alias = controls.getByRole('button', { name: /Game Esc alias/ })
  await alias.click()
  await page.keyboard.press('F10')
  await expect(alias.locator('kbd')).toHaveText('F10')
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) if (key.startsWith('iris-games:esc-alias:')) localStorage.setItem(key, 'F1')
  })
  await page.reload()
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  await expect(page.getByTestId('overlay-hint')).not.toContainText('F1')
  await page.keyboard.press('F1')
  await expect(controls).toBeHidden()
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('c')
  await expect(alias.locator('kbd')).toHaveText('F1')
  await expect(controls.getByTestId('host-keys')).not.toContainText('F1')
})

test('a pinned game reopens from IndexedDB with HTTP block requests blocked', async ({ page }) => {
  const { pin } = await setupHapsSandbox([page])
  // Seed the previous cache format with one verified block. Older versions
  // kept access times in the same record as the potentially large payload.
  await page.addInitScript(() => {
    const db = indexedDB.open('iris-games-p2p-blocks', 1)
    db.onupgradeneeded = () => {
      const blocks = db.result.createObjectStore('blocks', { keyPath: 'hash' })
      blocks.createIndex('lastAccess', 'lastAccess')
      blocks.put({
        hash: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
        data: new TextEncoder().encode('abc'), size: 3, lastAccess: 1,
      })
    }
    db.onsuccess = () => db.result.close()
    db.onerror = (e) => e.preventDefault() // a later visit already uses v2
  })
  let transfers = 0
  await page.route(/\/[a-f0-9]{64}(?:\.bin)?$/, route => {
    transfers++
    return route.fallback()
  })
  await page.goto('/' + pin)
  const canvas = page.locator('canvas[data-sandbox]')
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  expect(transfers).toBeGreaterThan(0)
  const stats = () => page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('iris-games-p2p-blocks')
      open.onsuccess = () => resolve(open.result)
      open.onerror = () => reject(open.error)
    })
    const tx = db.transaction(['metadata', 'blocks'])
    const usage = tx.objectStore('metadata').get('totals')
    const blocks = tx.objectStore('blocks').getAll()
    await new Promise<void>(resolve => { tx.oncomplete = () => resolve() })
    db.close()
    return {
      count: usage.result.count, bytes: usage.result.bytes,
      rows: blocks.result.length, actual: blocks.result.reduce((n, b) => n + b.data.byteLength, 0),
      migrated: blocks.result.some(b => b.size === 3 && new TextDecoder().decode(b.data) === 'abc'),
    }
  })
  const before = await stats()
  expect(before.migrated).toBe(true)
  expect(before.count).toBe(before.rows)
  expect(before.bytes).toBe(before.actual)
  transfers = 0
  await page.route(/\/[a-f0-9]{64}(?:\.bin)?$/, route => {
    transfers++
    return route.abort()
  })
  await page.reload()
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  expect(transfers).toBe(0)
  expect(await stats()).toEqual(before)
})

test('quit requires a new input and closes the player instead of docking it', async ({ page }) => {
  const { pin } = await setupHapsSandbox([page], undefined, 'quit')
  await page.goto('/' + pin)
  const canvas = page.locator('canvas[data-sandbox]')
  await expect.poll(async () => Number(await canvas.getAttribute('data-frames'))).toBeGreaterThan(8)
  await page.keyboard.press('y')
  await expect(page.getByRole('searchbox')).toBeVisible()
  await expect(canvas).toHaveCount(0)
  await expect(page.getByTestId('mini-player')).toHaveCount(0)
  expect(new URL(page.url()).search).toBe('')
})

test('game chat shortcut respects bindings and FPS is opt-in across reloads', async ({ page }) => {
  const { pin } = await setupHapsSandbox([page])
  await page.goto('/' + pin)
  const canvas = page.locator('canvas[data-sandbox]')
  const fps = page.getByTestId('fps-counter')
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  await expect(fps).toHaveCount(0)
  await page.keyboard.press('Escape') // fixture enters gameplay
  await canvas.click()
  await expect.poll(() => page.evaluate(() => Boolean(document.pointerLockElement))).toBe(true)
  await page.keyboard.press('t')
  const chat = page.getByRole('dialog', { name: 'Chat' })
  await expect(chat).toBeVisible()
  await expect(chat.getByRole('button', { name: /Set up multiplayer/i })).toBeVisible()
  await expect(chat.getByText(/Private to current players in this game/i)).toBeVisible()
  await expect(chat).not.toContainText(/FIPS|Nostr/i)
  await page.keyboard.press('Escape')
  await expect(chat).not.toBeVisible()
  await page.keyboard.press('Shift+Tab')
  const toggle = page.getByRole('button', { name: 'Show FPS' })
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Shift+Tab')
  await expect(fps).toHaveText(/^[1-9]\d* FPS$/)
  await page.reload()
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  await expect(fps).toBeVisible()
  await page.keyboard.press('Shift+Tab')
  await toggle.click()
  await expect(fps).toHaveCount(0)
  await page.keyboard.press('c')
  const controls = page.getByRole('dialog', { name: 'Controls' })
  await controls.getByRole('button', { name: /Move up/ }).click()
  await page.keyboard.press('t')
  await controls.getByRole('button', { name: 'Done' }).click()
  await page.keyboard.press('Escape')
  await canvas.click()
  await expect.poll(() => page.evaluate(() => Boolean(document.pointerLockElement))).toBe(true)
  await page.keyboard.press('t')
  await expect(chat).not.toBeVisible()
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('t')
  await expect(chat).toBeVisible()
})

test('overlay keeps resume, play and social actions accessible on small screens', async ({ page }) => {
  const { pin } = await setupHapsSandbox([page])
  await page.goto('/' + pin)
  const canvas = page.locator('canvas[data-sandbox]')
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  const panel = page.getByTestId('iris-overlay-bar')
  for (const [width, height] of [[320, 568], [740, 330], [1170, 760]]) {
    await page.setViewportSize({ width, height })
    await page.keyboard.press('Shift+Tab')
    await expect(panel.getByRole('button', { name: 'Resume game' })).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(panel.getByRole('button', { name: 'Multiplayer', exact: true })).toBeFocused()
    await page.keyboard.press('ArrowUp')
    await expect(panel.getByRole('button', { name: 'Resume game' })).toBeFocused()
    for (const name of ['Friends', 'Chat', 'Controls', 'Saves', 'Multiplayer', 'Invite']) {
      await panel.getByRole('button', { name, exact: true }).click({ trial: true })
    }
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.keyboard.press('Enter')
    await expect(canvas).toBeFocused()
    await expect(panel).not.toBeVisible()
  }
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('j')
  const invite = page.getByRole('dialog', { name: 'Invite' })
  await invite.getByRole('button', { name: 'Set up multiplayer' }).click()
  await expect(page.getByRole('dialog', { name: 'Multiplayer' })).toBeVisible()
  await page.keyboard.press('Shift+Tab')
  await expect(canvas).toBeFocused()
})

test('plain Tab stays with the game and quitting from the overlay requires confirmation', async ({ page }) => {
  const { pin } = await setupHapsSandbox([page])
  await page.goto('/' + pin)
  const canvas = page.locator('canvas[data-sandbox]')
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  await page.keyboard.press('Tab')
  await expect(page.getByTestId('iris-overlay-bar')).toBeHidden()
  await page.keyboard.press('Shift+Tab')
  const frames = () => canvas.getAttribute('data-frames')
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const frozen = await frames()
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  expect(await frames()).toBe(frozen)
  const quit = page.getByRole('button', { name: 'Quit game' })
  await quit.click()
  await expect(canvas).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(quit).toBeVisible()
  await quit.click()
  await page.getByRole('button', { name: 'Confirm quit' }).click()
  await expect(canvas).toHaveCount(0)
  await expect(page.getByTestId('mini-player')).toHaveCount(0)
})

test('a game menu can request Multiplayer on a fresh press without starting a session', async ({ page }) => {
  const { pin } = await setupHapsSandbox([page], undefined, true)
  await page.goto('/' + pin)
  const canvas = page.locator('canvas[data-sandbox]')
  const dialog = page.getByRole('dialog', { name: 'Multiplayer' })
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  await expect(dialog).toBeHidden()
  await page.keyboard.press('Enter')
  await expect(dialog).toBeVisible()
  await expect(canvas).toHaveAttribute('data-role', 'solo')
  await expect(canvas).toHaveAttribute('data-net', 'idle')
  await dialog.getByRole('button', { name: 'Close' }).click()
  const closed = Number(await canvas.getAttribute('data-frames'))
  await expect.poll(async () => Number(await canvas.getAttribute('data-frames'))).toBeGreaterThan(closed + 3)
  await expect(dialog).toBeHidden()
  await canvas.click()
  await expect(dialog).toBeVisible()
})

test('wasm-v1 Haps package runs in worker sandbox and connects host and guest over FIPS P2P', async ({
  context,
  baseURL,
}) => {
  const seed = await startLocalFipsWebSocketSeed()
  const hostPage = await context.newPage()
  const guestPage = await context.newPage()
  try {
    const { pin } = await setupHapsSandbox([hostPage, guestPage], seed.url)

    await hostPage.goto(baseURL + '/' + pin)
    const hostCanvas = hostPage.locator('canvas[data-sandbox]')
    await expect(hostCanvas).toHaveAttribute('data-state', 'ready')
    expect(hostPage.workers()).toHaveLength(1)

    // Iris overlay bar is hidden during gameplay; Shift+Tab opens it and takes focus.
    await expect(hostPage.getByRole('button', { name: 'Multiplayer' })).not.toBeVisible()
    await hostPage.keyboard.press('Shift+Tab')
    await expect(hostPage.getByRole('button', { name: 'Multiplayer' })).toBeVisible()
    await hostPage.getByRole('button', { name: 'Multiplayer' }).click()
    const mpDialog = hostPage.getByRole('dialog', { name: 'Multiplayer' })
    await expect(mpDialog).not.toContainText(/FIPS|P2P|CRDT/i)
    await expect(hostPage.getByRole('button', { name: /local tabs|local shared/i })).toHaveCount(0)
    const maxInput = mpDialog.getByLabel('Max players')
    await expect(maxInput).toHaveValue('64')
    await mpDialog.getByRole('button', { name: '16', exact: true }).click()
    await expect(maxInput).toHaveValue('16')
    await hostPage.getByRole('button', { name: 'Host online', exact: true }).click()
    await expect(mpDialog).toContainText('1 / 16 players')
    const liveMaxInput = mpDialog.getByLabel('Max players')
    await expect(liveMaxInput).toHaveValue('16')
    await liveMaxInput.fill('32')
    await liveMaxInput.press('Enter')
    await expect(mpDialog).toContainText('1 / 32 players')
    const inviteInput = hostPage.getByLabel('Invite link')
    await expect(inviteInput).toHaveValue(/[&#?]join=[A-Za-z0-9_-]{76}$/, { timeout: 15000 })
    const inviteUrl = await inviteInput.inputValue()
    await mpDialog.getByRole('button', { name: 'Close' }).click()

    // Guest opens the invite link and connects directly without an interstitial Play wall.
    await guestPage.goto(inviteUrl)
    const guestCanvas = guestPage.locator('canvas[data-sandbox]')
    await expect(guestCanvas).toHaveAttribute('data-state', 'ready', { timeout: 20000 })
    await expect(guestCanvas).toHaveAttribute('data-role', 'client')
    await expect(guestCanvas).toHaveAttribute('data-net', 'connected', { timeout: 15000 })
    await expect(hostCanvas).toHaveAttribute('data-role', 'host')
    await expect(hostCanvas).toHaveAttribute('data-peers', '1', { timeout: 15000 })
    expect(guestPage.workers()).toHaveLength(1)
    const strip = hostPage.getByTestId('session-roster')
    await expect(strip).toBeVisible()
    await expect(guestPage.getByTestId('session-roster')).toBeVisible()
    await expect(strip.getByTestId('roster-self')).toContainText('You')
    await expect(strip.locator('.pub-badge.self')).toHaveCount(0)
    for (const enabled of [false, true]) {
      await hostPage.keyboard.press('Shift+Tab')
      await hostPage.getByLabel('Show players in game').setChecked(enabled)
      await hostPage.keyboard.press('Shift+Tab')
      await expect(strip).toBeVisible({ visible: enabled })
      await expect(guestPage.getByTestId('session-roster')).toBeVisible()
    }
  } finally {
    await hostPage.close()
    await guestPage.close()
    await seed.close()
  }
})

test('wasm-v1 player shows touch controls on mobile touch viewports', async ({ browser, baseURL }) => {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  })
  try {
    const { pin } = await setupHapsSandbox([page])
    await page.goto(baseURL + '/' + pin)
    await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
    await expect(page.getByRole('group', { name: 'Move' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Mine' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Place' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Jump' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Multiplayer' })).not.toBeVisible()
    const trigger = page.getByTestId('touch-overlay-trigger')
    await expect(trigger).toBeVisible()
    await trigger.tap()
    const overlay = page.getByTestId('iris-overlay-bar')
    await overlay.getByRole('button', { name: 'Controls' }).tap()
    await page.getByRole('dialog', { name: 'Controls' }).getByRole('button', { name: 'Done' }).tap()
    await trigger.tap()
    await overlay.getByRole('button', { name: 'Resume game' }).tap()
    await expect(trigger).toBeVisible()
  } finally {
    await page.close()
  }
})

async function bridgeFipsSeed(socket: WebSocketRoute, seedUrl: string) {
  const local = new WebSocket(seedUrl, { perMessageDeflate: false })
  local.on('error', () => void socket.close())
  local.on('close', () => void socket.close())
  local.on('message', (data) =>
    socket.send(Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)),
  )
  socket.onMessage((data) => {
    if (local.readyState === WebSocket.OPEN) local.send(data)
  })
  let closed = false
  socket.onClose(() => {
    closed = true
    local.terminate()
  })
  // A page may close before its connection here is up. That is no failure of the test.
  await once(local, 'open').catch((error: unknown) => {
    if (!closed) throw error
  })
}

async function exposeSigner(page: Page, sk: Uint8Array) {
  const pubkey = getPublicKey(sk)
  await page.exposeFunction('__signNostrDraft', (draft: EventTemplate) => finalizeEvent(draft, sk))
  await page.addInitScript((pk) => {
    Object.assign(window, {
      nostr: {
        getPublicKey: async () => pk,
        signEvent: async (draft: EventTemplate) => {
          if (sessionStorage.getItem('rejectFriend') && draft.tags.some(([tag]) => tag === 'friend')) {
            throw Error('Cancelled')
          }
          return (window as unknown as { __signNostrDraft: (d: unknown) => Promise<unknown> }).__signNostrDraft(draft)
        },
      },
    })
  }, pubkey)
  return pubkey
}

test('follows-only FIPS session publishes open lobby, admits followed peer and rejects stranger', async ({
  browser,
  baseURL,
}) => {
  const seed = await startLocalFipsWebSocketSeed()
  const hostSk = generateSecretKey()
  const hostPk = getPublicKey(hostSk)
  const friendSk = generateSecretKey()
  const friendPk = getPublicKey(friendSk)
  const strangerSk = generateSecretKey()

  // Shared in-memory Nostr relay carrying the Haps package, host's follow list, and open session events.
  const relayEvents = new Map<string, Event>()
  const now = Math.floor(Date.now() / 1000)
  const hostFollows = finalizeEvent(
    { kind: 3, created_at: now, tags: [['p', friendPk]], content: '' },
    hostSk,
  )
  relayEvents.set(hostFollows.id, hostFollows)

  const wasm = buildSandboxTestWasm()
  const gameSpec = {
    engine: 'wasm-v1',
    title: 'Sky Box',
    objective: 'Host a social-graph world over FIPS.',
    multiplayer: true,
    pointerLock: true,
    touchControls: 'fps',
    assets: [],
  }
  const { blocks, release, put } = await catalog({ 'game.json': json(gameSpec), 'game.wasm': wasm })
  const pkg = release.package
  const pkgKey = generateSecretKey()
  const relEvent = finalizeEvent(
    {
      kind: 30078,
      created_at: now,
      tags: [['d', `haps/release/${pkg.name}/${pkg.version}/${pkg.target}`]],
      content: JSON.stringify(release),
    },
    pkgKey,
  )
  const cid = await put(json(relEvent))
  const { payload, store } = await upload(blocks)
  const headEvent = finalizeEvent(
    {
      kind: 32267,
      created_at: now,
      tags: [
        ['d', pkg.name],
        ['name', 'Sky Box'],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload,
        description: gameSpec.objective,
        card: cid,
        releases: [{ id: relEvent.id, cid, target: pkg.target, version: pkg.version }],
      }),
    },
    pkgKey,
  )
  relayEvents.set(headEvent.id, headEvent)
  const pin = gameQuery({ author: relEvent.pubkey, name: pkg.name })

  const wirePage = async (page: Page) => {
    await page.routeWebSocket('**/*', (ws) => {
      const url = new URL(ws.url()).href
      if (url === 'wss://fips1.iris.to/fips') return void bridgeFipsSeed(ws, seed.url)
      if (url === 'wss://fips2.iris.to/fips') return void ws.close()
      ws.onMessage((raw) => {
        const [op, id, ...rest] = JSON.parse(String(raw))
        if (op === 'REQ') {
          const filters = rest as Filter[]
          for (const ev of relayEvents.values()) {
            if (matchFilters(filters, ev)) ws.send(JSON.stringify(['EVENT', id, ev]))
          }
          ws.send(JSON.stringify(['EOSE', id]))
        } else if (op === 'EVENT') {
          const ev = id as Event
          const ok = verifyEvent(ev)
          if (ok) relayEvents.set(ev.id, ev)
          ws.send(JSON.stringify(['OK', ev.id, ok, '']))
        }
      })
    })
    await page.route(/^https:/, async (route) => {
      const url = route.request().url()
      const hex = url.match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
      if (!hex) return route.abort()
      const bytes =
        blocks.get('blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4)) ??
        (await store.get(fromHex(hex)))
      if (!bytes) return route.abort()
      return route.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
    })
  }

  const hostCtx = await browser.newContext()
  const friendCtx = await browser.newContext()
  const strangerCtx = await browser.newContext()
  try {
    const hostPage = await hostCtx.newPage()
    const friendPage = await friendCtx.newPage()
    const strangerPage = await strangerCtx.newPage()

    await exposeSigner(hostPage, hostSk)
    await exposeSigner(friendPage, friendSk)
    await exposeSigner(strangerPage, strangerSk)
    await Promise.all([wirePage(hostPage), wirePage(friendPage), wirePage(strangerPage)])

    // 1. Host boots the game and starts a Follows-only session.
    await hostPage.goto(baseURL + '/' + pin)
    const hostCanvas = hostPage.locator('canvas[data-sandbox]')
    await expect(hostCanvas).toHaveAttribute('data-state', 'ready')

    await hostPage.keyboard.press('Shift+Tab')
    await hostPage.getByRole('button', { name: 'Multiplayer' }).click()
    const mp = hostPage.getByRole('dialog', { name: 'Multiplayer' })
    await mp.getByRole('radio', { name: /Follows/ }).click()
    await mp.getByRole('button', { name: 'Host online', exact: true }).click()
    const inviteInput = mp.getByLabel('Invite link')
    await expect(inviteInput).toHaveValue(/[&#?]join=[A-Za-z0-9_-]{76}$/, { timeout: 15000 })
    await expect(mp).toContainText('Listed in Open sessions')
    const inviteUrl = await inviteInput.inputValue()
    await mp.getByRole('button', { name: 'Close' }).click()

    // 2. Followed friend discovers the session via Store -> Open sessions and connects directly.
    await friendPage.goto(baseURL + '/?games')
    await friendPage.getByRole('button', { name: 'Open sessions' }).click()
    const sessionsDialog = friendPage.getByRole('dialog', { name: 'Open sessions' })
    await expect(sessionsDialog).toContainText('Sky Box')
    await expect(sessionsDialog).toContainText('Follows')
    await sessionsDialog.getByRole('link', { name: /Sky Box/ }).click()
    const friendCanvas = friendPage.locator('canvas[data-sandbox]')
    await expect(friendCanvas).toHaveAttribute('data-state', 'ready', { timeout: 20000 })
    await expect(friendCanvas).toHaveAttribute('data-role', 'client')
    await expect(friendCanvas).toHaveAttribute('data-net', 'connected')
    await expect(hostCanvas).toHaveAttribute('data-peers', '1')

    // 2b. Connected guest can also share the session link in-app (overlay, Session modal, Invite dialog, Friends).
    await friendPage.keyboard.press('Shift+Tab')
    await expect(friendPage.getByRole('button', { name: 'Copy invite' })).toBeVisible()
    await friendPage.getByRole('button', { name: 'Session', exact: true }).click()
    const friendSessionDialog = friendPage.getByRole('dialog', { name: 'Multiplayer' })
    const guestSessionInvite = friendSessionDialog.getByLabel('Invite link')
    await expect(guestSessionInvite).toHaveValue(inviteUrl)
    await expect(friendSessionDialog.getByRole('button', { name: 'Copy invite' })).toBeVisible()
    const sharedByGuestUrl = await guestSessionInvite.inputValue()
    await friendSessionDialog.getByRole('button', { name: 'Close' }).click()
    await friendPage.keyboard.press('Shift+Tab')
    await friendPage.getByRole('button', { name: 'Invite', exact: true }).click()
    const friendInviteDialog = friendPage.getByRole('dialog', { name: 'Invite' })
    await expect(friendInviteDialog).toContainText('Anyone with access can use this link to join this')
    await expect(friendInviteDialog).not.toContainText('Ask the host')
    await expect(friendInviteDialog.getByLabel('Invite link')).toHaveValue(inviteUrl)
    await friendInviteDialog.getByRole('button', { name: /^Friends/ }).click()
    const friendFriendsDialog = friendPage.getByRole('dialog', { name: 'Friends' })
    await friendFriendsDialog.getByText('Share session invite', { exact: true }).click()
    await expect(friendFriendsDialog.getByLabel('Invite link')).toHaveValue(inviteUrl)
    await friendFriendsDialog.getByRole('button', { name: 'Close' }).click()

    // 3. Unfollowed stranger tries the link shared by the guest and is still rejected by the host.
    await strangerPage.goto(sharedByGuestUrl)
    await expect(strangerPage.getByRole('alert')).toContainText('people the host follows', { timeout: 15000 })
    await expect(hostCanvas).toHaveAttribute('data-peers', '1')
    await strangerPage.getByRole('button', { name: 'Play solo' }).click()
    await expect(strangerPage.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
    await expect(strangerPage.locator('canvas[data-sandbox]')).toHaveAttribute('data-role', 'solo')

    // 4. Stopping hosting publishes an ended tombstone so the session disappears from Open sessions.
    await hostPage.keyboard.press('Shift+Tab')
    await hostPage.getByRole('button', { name: /Host/ }).click()
    await expect(hostPage.getByRole('dialog', { name: 'Multiplayer' })).toContainText('Connected players')
    await hostPage.getByRole('dialog', { name: 'Multiplayer' }).getByRole('button', { name: 'Stop hosting' }).click()
    await expect
      .poll(() =>
        [...relayEvents.values()].some(
          (ev) =>
            ev.kind === SESSION_KIND &&
            ev.pubkey === hostPk &&
            ev.tags.some((t) => t[0] === 'status' && t[1] === 'ended') &&
            ev.tags.some((t) => t[0] === 'expiration' && /^\d+$/.test(t[1] ?? '')),
        ),
      )
      .toBe(true)
  } finally {
    await Promise.all([hostCtx.close(), friendCtx.close(), strangerCtx.close()])
    await seed.close()
  }
})

function createLiveMockRelay() {
  const stored = new Map<string, Event>()
  const observed: Event[] = []
  const subs = new Set<{ ws: WebSocketRoute; id: string; filters: Filter[]; closed: boolean }>()

  const storeEvent = (ev: Event) => {
    observed.push(ev)
    if (ev.kind >= 20000 && ev.kind < 30000) return // Ephemeral: broadcast only, never persist.
    if (ev.kind >= 30000 && ev.kind < 40000) {
      const d = ev.tags.find((t) => t[0] === 'd')?.[1] ?? ''
      const key = `${ev.kind}:${ev.pubkey}:${d}`
      const prev = stored.get(key)
      if (!prev || ev.created_at >= prev.created_at) stored.set(key, ev)
      return
    }
    stored.set(ev.id, ev)
  }

  return {
    stored,
    observed,
    broadcast(ev: Event) {
      storeEvent(ev)
      for (const sub of subs) {
        if (!sub.closed && matchFilters(sub.filters, ev)) sub.ws.send(JSON.stringify(['EVENT', sub.id, ev]))
      }
    },
    addPreloaded(ev: Event) {
      storeEvent(ev)
    },
    attach(ws: WebSocketRoute) {
      const wsSubs = new Map<string, { ws: WebSocketRoute; id: string; filters: Filter[]; closed: boolean }>()
      ws.onClose(() => {
        for (const s of wsSubs.values()) {
          s.closed = true
          subs.delete(s)
        }
        wsSubs.clear()
      })
      ws.onMessage((raw) => {
        let parsed: unknown[]
        try {
          parsed = JSON.parse(String(raw)) as unknown[]
        } catch {
          return
        }
        const [op, id, ...rest] = parsed
        if (op === 'REQ' && typeof id === 'string') {
          const filters = rest as Filter[]
          for (const ev of stored.values()) {
            if (matchFilters(filters, ev)) ws.send(JSON.stringify(['EVENT', id, ev]))
          }
          ws.send(JSON.stringify(['EOSE', id]))
          const entry = { ws, id, filters, closed: false }
          wsSubs.set(id, entry)
          subs.add(entry)
        } else if (op === 'CLOSE' && typeof id === 'string') {
          const prev = wsSubs.get(id)
          if (prev) {
            prev.closed = true
            subs.delete(prev)
            wsSubs.delete(id)
          }
        } else if (op === 'EVENT' && id && typeof id === 'object') {
          const ev = id as Event
          const ok = verifyEvent(ev)
          if (ok) {
            storeEvent(ev)
            for (const s of subs) {
              if (!s.closed && matchFilters(s.filters, ev)) {
                try {
                  s.ws.send(JSON.stringify(['EVENT', s.id, ev]))
                } catch {
                  /* Socket already closed. */
                }
              }
            }
          }
          ws.send(JSON.stringify(['OK', ev.id, ok, '']))
        }
      })
    },
  }
}

async function buildWorldTestPackage(netMode: 'mesh' | 'elected', title: string) {
  const now = Math.floor(Date.now() / 1000)
  const wasm = buildSandboxTestWasm()
  const gameSpec = {
    engine: 'wasm-v1',
    title,
    objective: `Shared world ${netMode} E2E test.`,
    multiplayer: true,
    netMode,
    pointerLock: true,
    touchControls: 'fps',
    assets: [],
  }
  const { blocks, release, put } = await catalog({ 'game.json': json(gameSpec), 'game.wasm': wasm })
  const pkg = release.package
  const pkgKey = generateSecretKey()
  const relEvent = finalizeEvent(
    {
      kind: 30078,
      created_at: now,
      tags: [['d', `haps/release/${pkg.name}/${pkg.version}/${pkg.target}`]],
      content: JSON.stringify(release),
    },
    pkgKey,
  )
  const cid = await put(json(relEvent))
  const { payload, store } = await upload(blocks)
  const headEvent = finalizeEvent(
    {
      kind: 32267,
      created_at: now,
      tags: [
        ['d', pkg.name],
        ['name', title],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload,
        description: gameSpec.objective,
        card: cid,
        releases: [{ id: relEvent.id, cid, target: pkg.target, version: pkg.version }],
      }),
    },
    pkgKey,
  )
  return {
    blocks,
    store,
    headEvent,
    pin: gameQuery({ author: relEvent.pubkey, name: pkg.name }),
  }
}

test('Option 1: hostless CRDT mesh shared world connects 3 peers over FIPS, survives departure, and persists encrypted snapshots', async ({
  browser,
  baseURL,
}) => {
  const seed = await startLocalFipsWebSocketSeed()
  const relay = createLiveMockRelay()
  const { blocks, store, headEvent, pin } = await buildWorldTestPackage('mesh', 'Classic Mesh')
  relay.addPreloaded(headEvent)

  const wirePage = async (page: Page) => {
    page.on('pageerror', (err) => {
      throw err
    })
    await page.routeWebSocket('**/*', (ws) => {
      const url = new URL(ws.url()).href
      if (url === 'wss://fips1.iris.to/fips') return void bridgeFipsSeed(ws, seed.url)
      if (url === 'wss://fips2.iris.to/fips') return void ws.close()
      relay.attach(ws)
    })
    await page.route(/^https:/, async (route) => {
      const hex = route.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
      if (!hex) return route.abort()
      const bytes =
        blocks.get('blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4)) ??
        (await store.get(fromHex(hex)))
      if (!bytes) return route.abort()
      return route.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
    })
  }

  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  const ctxC = await browser.newContext()
  const ctxD = await browser.newContext()
  try {
    const pageA = await ctxA.newPage()
    const pageB = await ctxB.newPage()
    const pageC = await ctxC.newPage()
    await Promise.all([wirePage(pageA), wirePage(pageB), wirePage(pageC)])

    // 1. Peer A creates a hostless CRDT mesh shared world over FIPS.
    await pageA.goto(baseURL + '/' + pin)
    const canvasA = pageA.locator('canvas[data-sandbox]')
    await expect(canvasA).toHaveAttribute('data-state', 'ready')

    await pageA.keyboard.press('Shift+Tab')
    await pageA.getByRole('button', { name: 'Multiplayer' }).click()
    const mpA = pageA.getByRole('dialog', { name: 'Multiplayer' })
    await mpA.getByRole('tab', { name: 'Shared world' }).click()
    await expect(mpA).not.toContainText(/FIPS|P2P|CRDT/i)
    await mpA.getByRole('button', { name: 'Create shared world', exact: true }).click()
    const worldInput = mpA.getByLabel('Shared world link')
    await expect(worldInput).toHaveValue(/[&#?]world=[0-9a-f]{64}$/, { timeout: 15000 })
    const worldUrl = await worldInput.inputValue()
    const worldSecret = worldUrl.match(/[&#?]world=([0-9a-f]{64})/)?.[1] ?? ''
    await mpA.getByRole('button', { name: 'Close' }).click()

    await expect(canvasA).toHaveAttribute('data-role', 'mesh')
    await expect(canvasA).toHaveAttribute('data-world', 'mesh')
    await expect(canvasA).toHaveAttribute('data-net', 'connected')

    // 2. Peers B and C join the #world= link in isolated browser contexts -> 3-way mesh!
    await pageB.goto(worldUrl)
    await pageC.goto(worldUrl)

    const canvasB = pageB.locator('canvas[data-sandbox]')
    const canvasC = pageC.locator('canvas[data-sandbox]')
    await expect(canvasA).toHaveAttribute('data-peers', '2', { timeout: 20000 })
    await expect(canvasB).toHaveAttribute('data-role', 'mesh', { timeout: 20000 })
    await expect(canvasB).toHaveAttribute('data-peers', '2', { timeout: 20000 })
    await expect(canvasC).toHaveAttribute('data-role', 'mesh', { timeout: 20000 })
    await expect(canvasC).toHaveAttribute('data-peers', '2', { timeout: 20000 })
    await expect(pageB.getByTestId('session-roster').locator('bdi')).toHaveCount(2)

    // Verify encrypted checkpoint (kind 30078) landed on relay with zero plaintext secret leak!
    await expect
      .poll(() => relay.observed.some((ev) => ev.kind === 30078 && ev.tags.some((t) => t[0] === 'd' && t[1].startsWith('crdt:'))), {
        timeout: 10000,
      })
      .toBe(true)
    for (const ev of relay.observed) {
      if (ev.kind === 20078 || (ev.kind === 30078 && ev.tags.some((t) => t[0] === 'd' && t[1].startsWith('crdt:')))) {
        expect(ev.content).not.toContain(worldSecret)
        expect(ev.content).not.toContain('Classic Mesh')
      }
    }

    // 3. Peer A leaves completely! Peers B & C remain directly connected in mesh with zero interruption!
    await ctxA.close()
    await expect(canvasB).toHaveAttribute('data-peers', '1', { timeout: 15000 })
    await expect(canvasC).toHaveAttribute('data-peers', '1', { timeout: 15000 })
    await expect(pageB.getByTestId('session-roster').locator('bdi')).toHaveCount(1)
    await expect(canvasB).toHaveAttribute('data-role', 'mesh')
    await expect(canvasC).toHaveAttribute('data-role', 'mesh')
    await expect(canvasB).toHaveAttribute('data-net', 'connected')
    await expect(canvasC).toHaveAttribute('data-net', 'connected')

    // 4. Close ALL peers (0 online!), then Peer D opens the #world= link and loads the encrypted snapshot!
    await ctxB.close()
    await ctxC.close()
    const pageD = await ctxD.newPage()
    await wirePage(pageD)
    await pageD.goto(worldUrl)
    const canvasD = pageD.locator('canvas[data-sandbox]')
    await expect(canvasD).toHaveAttribute('data-state', 'ready', { timeout: 15000 })
    await expect(canvasD).toHaveAttribute('data-role', 'mesh')
    await pageD.keyboard.press('Shift+Tab')
    await pageD.getByRole('button', { name: /Shared/ }).click()
    await expect(pageD.getByRole('dialog', { name: 'Multiplayer' })).toContainText(/Loaded \d+ encrypted snapshot/)
  } finally {
    await Promise.allSettled([ctxA.close(), ctxB.close(), ctxC.close(), ctxD.close()])
    await seed.close()
  }
})

test('Option 2: dynamic host election and seamless 3-peer live host failover over FIPS', async ({
  browser,
  baseURL,
}) => {
  const seed = await startLocalFipsWebSocketSeed()
  const relay = createLiveMockRelay()
  const { blocks, store, headEvent, pin } = await buildWorldTestPackage('elected', 'Survival AutoHost')
  relay.addPreloaded(headEvent)

  const wirePage = async (page: Page) => {
    page.on('pageerror', (err) => {
      throw err
    })
    await page.routeWebSocket('**/*', (ws) => {
      const url = new URL(ws.url()).href
      if (url === 'wss://fips1.iris.to/fips') return void bridgeFipsSeed(ws, seed.url)
      if (url === 'wss://fips2.iris.to/fips') return void ws.close()
      relay.attach(ws)
    })
    await page.route(/^https:/, async (route) => {
      const hex = route.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
      if (!hex) return route.abort()
      const bytes =
        blocks.get('blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4)) ??
        (await store.get(fromHex(hex)))
      if (!bytes) return route.abort()
      return route.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
    })
  }

  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  const ctxC = await browser.newContext()
  try {
    const pageA = await ctxA.newPage()
    const pageB = await ctxB.newPage()
    const pageC = await ctxC.newPage()
    await Promise.all([wirePage(pageA), wirePage(pageB), wirePage(pageC)])

    // 1. Peer A creates the auto-host shared world and is elected initial Host.
    await pageA.goto(baseURL + '/' + pin)
    const canvasA = pageA.locator('canvas[data-sandbox]')
    await expect(canvasA).toHaveAttribute('data-state', 'ready')

    await pageA.keyboard.press('Shift+Tab')
    await pageA.getByRole('button', { name: 'Multiplayer' }).click()
    const mpA = pageA.getByRole('dialog', { name: 'Multiplayer' })
    await mpA.getByRole('tab', { name: 'Shared world' }).click()
    await mpA.getByRole('button', { name: 'Create shared world', exact: true }).click()
    const worldInput = mpA.getByLabel('Shared world link')
    await expect(worldInput).toHaveValue(/[&#?]world=[0-9a-f]{64}$/, { timeout: 15000 })
    const worldUrl = await worldInput.inputValue()
    await mpA.getByRole('button', { name: 'Close' }).click()

    await expect(canvasA).toHaveAttribute('data-role', 'host')
    await expect(canvasA).toHaveAttribute('data-world', 'elected')
    await expect(canvasA).toHaveAttribute('data-net', 'hosting')

    // 2. Peers B and C join the #world= link -> both connect to Host A as clients!
    await pageB.goto(worldUrl)
    await pageC.goto(worldUrl)

    const canvasB = pageB.locator('canvas[data-sandbox]')
    const canvasC = pageC.locator('canvas[data-sandbox]')
    await expect(canvasB).toHaveAttribute('data-role', 'client', { timeout: 20000 })
    await expect(canvasB).toHaveAttribute('data-net', 'connected', { timeout: 20000 })
    await expect(canvasC).toHaveAttribute('data-role', 'client', { timeout: 20000 })
    await expect(canvasC).toHaveAttribute('data-net', 'connected', { timeout: 20000 })
    await expect(canvasA).toHaveAttribute('data-peers', '2', { timeout: 20000 })

    await expect(pageB.getByTestId('session-roster')).toContainText('Host')
    await expect(pageA.getByTestId('session-roster').locator('bdi')).toHaveCount(2)

    // Record frame counters before failover to prove WASM NEVER restarts during promotion/migration!
    const framesB0 = Number(await canvasB.getAttribute('data-frames'))
    const framesC0 = Number(await canvasC.getAttribute('data-frames'))
    expect(pageB.workers()).toHaveLength(1)
    expect(pageC.workers()).toHaveLength(1)

    // 3. Close Host A! One of B/C must seamlessly promote to Host in-place, and the other reconnects!
    await ctxA.close()

    await expect
      .poll(
        async () => {
          const rB = await canvasB.getAttribute('data-role')
          const nB = await canvasB.getAttribute('data-net')
          const pB = await canvasB.getAttribute('data-peers')
          const rC = await canvasC.getAttribute('data-role')
          const nC = await canvasC.getAttribute('data-net')
          const pC = await canvasC.getAttribute('data-peers')
          return (
            (rB === 'host' && nB === 'hosting' && pB === '1' && rC === 'client' && nC === 'connected') ||
            (rC === 'host' && nC === 'hosting' && pC === '1' && rB === 'client' && nB === 'connected')
          )
        },
        { timeout: 20000 },
      )
      .toBe(true)

    // Verify neither surviving peer rebooted its WASM worker!
    expect(pageB.workers()).toHaveLength(1)
    expect(pageC.workers()).toHaveLength(1)
    expect(Number(await canvasB.getAttribute('data-frames'))).toBeGreaterThan(framesB0)
    expect(Number(await canvasC.getAttribute('data-frames'))).toBeGreaterThan(framesC0)

    // 4. Close the newly promoted Host too -> last remaining peer seamlessly takes over as Host!
    const bIsHost = (await canvasB.getAttribute('data-role')) === 'host'
    const survivor = bIsHost ? canvasC : canvasB
    await (bIsHost ? ctxB : ctxC).close()
    await expect(survivor).toHaveAttribute('data-role', 'host', { timeout: 20000 })
    await expect(survivor).toHaveAttribute('data-net', 'hosting', { timeout: 20000 })
    await expect(survivor).toHaveAttribute('data-peers', '0', { timeout: 20000 })
  } finally {
    await Promise.allSettled([ctxA.close(), ctxB.close(), ctxC.close()])
    await seed.close()
  }
})

test('wasm-v1 supports fullscreen Escape keyboard lock, Esc alias rebinding, and Send Esc', async ({
  page,
  baseURL,
}) => {
  await page.addInitScript(() => {
    const calls: string[] = []
    let fsEl: Element | null = null
    ;(window as unknown as Record<string, unknown>).__kbCalls = calls
    Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, get: () => true })
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => fsEl })
    Element.prototype.requestFullscreen = async function () {
      fsEl = this
      document.dispatchEvent(new Event('fullscreenchange'))
    }
    document.exitFullscreen = async () => {
      fsEl = null
      document.dispatchEvent(new Event('fullscreenchange'))
    }
    Object.defineProperty(navigator, 'keyboard', {
      configurable: true,
      value: {
        async lock(keys?: readonly string[]) {
          calls.push('lock:' + (keys ?? []).join(','))
        },
        unlock() {
          calls.push('unlock')
        },
      },
    })
  })

  const { pin } = await setupHapsSandbox([page])
  await page.goto(baseURL! + '/' + pin)

  const canvas = page.locator('canvas[data-sandbox]')
  await expect(canvas).toHaveAttribute('data-state', 'ready', { timeout: 20000 })
  await expect(canvas).toHaveAttribute('data-escape-alias', 'Backslash')

  const readEscCount = () =>
    page.evaluate(() => {
      const hud = document.querySelector('canvas.hud') as HTMLCanvasElement | null
      const ctx = hud?.getContext('2d')
      if (!hud || !ctx) return -1
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      return ctx.getImageData(Math.round(140 * dpr), Math.round(74 * dpr), 1, 1).data[0]
    })

  await expect.poll(readEscCount).toBe(0)

  // 1. Direct Escape key reaches the WASM guest.
  await page.keyboard.press('Escape')
  await expect.poll(readEscCount).toBe(1)

  // 2. Default Esc alias (Backslash) reaches the WASM guest as Escape.
  await page.keyboard.press('Backslash')
  await expect.poll(readEscCount).toBe(2)

  // 3. Controls modal allows rebinding Esc alias (F10), cancelling rebind with Escape, and Send Esc.
  await page.keyboard.press('Shift+Tab')
  await page.getByRole('button', { name: 'Controls' }).click()
  const controlsDialog = page.getByRole('dialog', { name: 'Controls' })
  await expect(controlsDialog).toBeVisible()
  const aliasRow = controlsDialog.getByRole('button', { name: /Game Esc alias/ })
  await aliasRow.click()
  await expect(aliasRow).toContainText('Press key')
  // Pressing Escape while listening cancels rebinding without closing Controls.
  await page.keyboard.press('Escape')
  await expect(controlsDialog).toBeVisible()
  await expect(aliasRow).toContainText('\\')
  // Rebind Game Esc alias to F10.
  await aliasRow.click()
  await page.keyboard.press('F10')
  await expect(aliasRow).toContainText('F10')
  await expect(canvas).toHaveAttribute('data-escape-alias', 'F10')
  // Send Esc closes Controls and injects an Escape pulse into the WASM guest.
  await controlsDialog.getByRole('button', { name: 'Send Esc' }).click()
  await expect(controlsDialog).not.toBeVisible()
  await expect.poll(readEscCount).toBe(3)

  // Rebound F10 alias reaches the WASM guest; old Backslash no longer triggers Escape.
  await page.keyboard.press('Backslash')
  await page.waitForTimeout(120)
  expect(await readEscCount()).toBe(3)
  await page.keyboard.press('F10')
  await expect.poll(readEscCount).toBe(4)

  // 4. Fullscreen captures Escape via Chromium Keyboard Lock, unlocks during modals, and re-locks on close.
  await page.keyboard.press('Shift+Tab')
  await page.getByRole('button', { name: 'Fullscreen' }).click()
  await expect(canvas).toHaveAttribute('data-fullscreen', '1')
  await expect(canvas).toHaveAttribute('data-keyboard-lock', '1')
  await expect(page.getByTestId('overlay-notice')).toContainText('Tap Esc for game, hold Esc to exit')

  await page.keyboard.press('Shift+Tab')
  await page.getByRole('button', { name: 'Controls' }).click()
  await expect(canvas).toHaveAttribute('data-keyboard-lock', '0')
  await controlsDialog.getByRole('button', { name: 'Done' }).click()
  await expect(canvas).toHaveAttribute('data-keyboard-lock', '1')

  await page.keyboard.press('Shift+Tab')
  await page.getByRole('button', { name: 'Exit fullscreen' }).click()
  await expect(canvas).toHaveAttribute('data-fullscreen', '0')
  await expect(canvas).toHaveAttribute('data-keyboard-lock', '0')

  const kbCalls = await page.evaluate(() => (window as unknown as { __kbCalls: string[] }).__kbCalls)
  expect(kbCalls.filter((c) => c === 'lock:Escape').length).toBeGreaterThanOrEqual(2)
  expect(kbCalls[kbCalls.length - 1]).toBe('unlock')
})

test('Shift+Tab overlay shows multiplayer profiles and completes private mutual-favorite friend request', async ({
  browser,
  baseURL,
}) => {
  const seed = await startLocalFipsWebSocketSeed()
  const relay = createLiveMockRelay()
  const hostSk = generateSecretKey()
  const hostPk = getPublicKey(hostSk)
  const guestSk = generateSecretKey()
  const guestPk = getPublicKey(guestSk)
  const now = Math.floor(Date.now() / 1000)

  relay.addPreloaded(
    finalizeEvent(
      { kind: 0, created_at: now, tags: [], content: JSON.stringify({ name: 'Alice', about: 'Voxel builder' }) },
      hostSk,
    ),
  )
  relay.addPreloaded(
    finalizeEvent(
      { kind: 0, created_at: now, tags: [], content: JSON.stringify({ name: 'Bob', about: 'Speedrunner' }) },
      guestSk,
    ),
  )

  const otherSk = generateSecretKey()
  const otherPk = getPublicKey(otherSk)
  relay.addPreloaded(finalizeEvent({ kind: 0, created_at: now, tags: [], content: '{"name":"Carla"}' }, otherSk))
  relay.addPreloaded(finalizeEvent({ kind: 3, created_at: now, tags: [['p', hostPk]], content: '' }, guestSk))
  relay.addPreloaded(finalizeEvent({ kind: 3, created_at: now, tags: [['p', otherPk]], content: '' }, hostSk))
  // From here on record only events published by these pages.
  relay.observed.length = 0

  const wasm = buildSandboxTestWasm(false, false, true)
  const gameSpec = {
    engine: 'wasm-v1',
    title: 'Coop Arena',
    objective: 'Play together and add friends privately.',
    multiplayer: true,
    pointerLock: true,
    touchControls: 'fps',
    assets: [],
  }
  const { blocks, release, put } = await catalog({ 'game.json': json(gameSpec), 'game.wasm': wasm })
  const pkg = release.package
  const pkgKey = generateSecretKey()
  const relEvent = finalizeEvent(
    {
      kind: 30078,
      created_at: now,
      tags: [['d', `haps/release/${pkg.name}/${pkg.version}/${pkg.target}`]],
      content: JSON.stringify(release),
    },
    pkgKey,
  )
  const cid = await put(json(relEvent))
  const { payload, store } = await upload(blocks)
  const headEvent = finalizeEvent(
    {
      kind: 32267,
      created_at: now,
      tags: [
        ['d', pkg.name],
        ['name', 'Coop Arena'],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload,
        description: gameSpec.objective,
        card: cid,
        releases: [{ id: relEvent.id, cid, target: pkg.target, version: pkg.version }],
      }),
    },
    pkgKey,
  )
  relay.addPreloaded(headEvent)
  const pin = gameQuery({ author: relEvent.pubkey, name: pkg.name })

  const wirePage = async (page: Page) => {
    page.on('pageerror', (err) => {
      throw err
    })
    await page.routeWebSocket('**/*', (ws) => {
      const url = new URL(ws.url()).href
      if (url === 'wss://fips1.iris.to/fips') return void bridgeFipsSeed(ws, seed.url)
      if (url === 'wss://fips2.iris.to/fips') return void ws.close()
      relay.attach(ws)
    })
    await page.route(/^https:/, async (route) => {
      if (route.request().url().startsWith('https://imgproxy.iris.to/')) {
        return route.fulfill({
          contentType: 'image/png',
          body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64'),
        })
      }
      const hex = route.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
      if (!hex) return route.abort()
      const bytes =
        blocks.get('blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4)) ??
        (await store.get(fromHex(hex)))
      if (!bytes) return route.abort()
      return route.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
    })
  }

  const hostCtx = await browser.newContext()
  const guestCtx = await browser.newContext()
  const thirdCtx = await browser.newContext()
  try {
    const hostPage = await hostCtx.newPage()
    const guestPage = await guestCtx.newPage()
    await exposeSigner(hostPage, hostSk)
    await exposeSigner(guestPage, guestSk)
    await Promise.all([wirePage(hostPage), wirePage(guestPage)])

    await hostPage.goto(baseURL! + '/' + pin)
    const hostCanvas = hostPage.locator('canvas[data-sandbox]')
    await expect(hostCanvas).toHaveAttribute('data-state', 'ready')
    await expect(hostPage.getByRole('button', { name: 'Multiplayer' })).not.toBeVisible()

    // Host starts link session via Shift+Tab overlay and closes overlay back into gameplay.
    await hostPage.keyboard.press('Shift+Tab')
    await hostPage.getByRole('button', { name: 'Multiplayer' }).click()
    const mp = hostPage.getByRole('dialog', { name: 'Multiplayer' })
    await mp.getByRole('button', { name: 'Host online', exact: true }).click()
    const inviteInput = mp.getByLabel('Invite link')
    await expect(inviteInput).toHaveValue(/[&#?]join=[A-Za-z0-9_-]{76}$/, { timeout: 15000 })
    const inviteUrl = await inviteInput.inputValue()
    await mp.getByRole('button', { name: 'Close' }).click()
    await expect(hostPage.getByRole('button', { name: /Host/ })).not.toBeVisible()

    // Guest joins invite link and connects.
    await guestPage.goto(inviteUrl)
    const guestCanvas = guestPage.locator('canvas[data-sandbox]')
    await expect(guestCanvas).toHaveAttribute('data-state', 'ready', { timeout: 20000 })
    await expect(guestCanvas).toHaveAttribute('data-net', 'connected', { timeout: 15000 })
    await expect(hostCanvas).toHaveAttribute('data-peers', '1', { timeout: 15000 })

    for (const [page, name] of [[guestPage, 'Alice'], [hostPage, 'Bob']] as const) {
      const strip = page.getByTestId('session-roster')
      await expect(strip).toContainText(name)
      await expect(strip.locator('.pub-avatar')).toHaveCount(2)
      await expect(strip.getByTestId('roster-self')).toContainText('You')
      await expect(strip.locator('.pub-badge.self')).toBeVisible()
      await page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>('canvas.hud')!
        const ctx = canvas.getContext('2d')!
        const draw = ctx.fillText.bind(ctx)
        ctx.fillText = (text, x, y, width) => {
          if (y === 128) canvas.dataset.host = text
          if (y === 160) canvas.dataset.guest = text
          draw(text, x, y, width)
        }
      })
      await expect(page.locator('canvas.hud')).toHaveAttribute('data-host', 'Alice')
      await expect(page.locator('canvas.hud')).toHaveAttribute('data-guest', 'Bob')
    }
    const roster = guestPage.getByTestId('session-roster')
    await expect(roster.locator('.pub-badge.following')).toBeVisible()
    // Both sides remember only verified session peers, even before adding
    // friends. Looking up someone's contacts doesn't grant message access.
    const playedWith = (page: Page, owner: string) => page.evaluate((pk) => {
      const entries: [string, number][] = JSON.parse(localStorage.getItem('iris-games.played-with.v1:' + pk) || '[]')
      return entries.map(([peer]) => peer)
    }, owner)
    await expect.poll(() => playedWith(hostPage, hostPk)).toEqual([guestPk])
    await expect.poll(() => playedWith(guestPage, guestPk)).toEqual([hostPk])
    const bounds = await roster.boundingBox()
    expect(bounds!.x).toBeGreaterThan(guestPage.viewportSize()!.width * 0.7)
    expect(bounds!.y).toBeLessThan(32)
    expect(await hostPage.getByTestId('session-roster').boundingBox()).toEqual(bounds)
    await roster.getByRole('button', { name: /Alice/ }).click()
    const preview = guestPage.getByTestId('profile-card')
    await expect(preview.getByTestId('profile-page-link')).toHaveAttribute('href', /^\/npub1/)
    await preview.getByRole('button', { name: '1 follow', exact: true }).click()
    await expect(preview.getByRole('region', { name: 'Follows' }).getByRole('link', { name: /Carla/ })).toBeVisible()
    expect(await playedWith(guestPage, guestPk)).toEqual([hostPk])
    await preview.getByRole('button', { name: '1 known follower', exact: true }).click()
    await expect(preview.getByRole('region', { name: 'Known followers' }).getByRole('link', { name: /Bob/ })).toBeVisible()
    await preview.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(roster).toBeVisible()
    await expect.poll(() => roster.boundingBox()).toEqual(bounds)
    await roster.getByRole('button', { name: 'Show all players' }).click()
    await guestPage.getByLabel('Show players in game').uncheck()
    await guestPage.keyboard.press('Shift+Tab')
    await expect(guestPage.locator('canvas.hud')).toHaveAttribute('data-host', 'Peer')
    await expect(hostPage.getByTestId('session-roster')).toContainText('Bob')

    // Guest opens Shift+Tab overlay, sees Host's verified profile, opens ProfileCard, and sends private friend request.
    await guestPage.keyboard.press('Shift+Tab')
    const playersCard = guestPage.getByTestId('overlay-players-card')
    await expect(playersCard).toBeVisible({ timeout: 10000 })
    await expect(playersCard).toContainText('Alice')
    await expect(playersCard.getByTestId('peer-net-stat')).toContainText(/\d+ ms/)
    await expect(playersCard.getByTestId('peer-net-stat')).toContainText(/Direct|Relay/)
    await guestPage.getByRole('button', { name: 'Show FPS' }).click()
    await expect(guestPage.getByTestId('fps-counter')).toBeVisible({ timeout: 8000 })
    await expect(guestPage.getByTestId('hud-rtt')).toHaveText(/\d+ ms/)
    await expect(guestPage.getByTestId('hud-link')).toHaveText(/Direct|Relay/)
    await guestPage.getByRole('button', { name: 'Show FPS' }).click()
    const self = playersCard.getByTestId('overlay-self')
    await expect(self).toContainText('Bob')
    await expect(self).toContainText('You')
    await expect(self.locator('.pub-badge.self svg')).toBeVisible()
    await expect(guestPage.locator('button.profile')).toContainText('Bob')
    await expect(self.getByTestId('overlay-add-friend')).toHaveCount(0)
    await expect(self.getByRole('button', { name: /Bob/ })).toBeVisible()
    relay.broadcast(finalizeEvent({
      kind: 0, created_at: now + 1, tags: [],
      content: JSON.stringify({ display_name: 'Alice Updated', picture: 'https://avatars.example/alice.png', about: 'Voxel builder' }),
    }, hostSk))
    const alice = playersCard.getByRole('button', { name: /Alice Updated/ })
    await expect(alice).toBeVisible()
    await expect(alice.locator('.pub-avatar img')).toHaveAttribute('src', /^https:\/\/imgproxy\.iris\.to\//)
    // A cancelled signature must not mark the request sent, or break the overlay.
    await guestPage.evaluate(() => sessionStorage.setItem('rejectFriend', '1'))
    await playersCard.getByTestId('overlay-add-friend').click()
    await expect(playersCard.getByRole('alert')).toBeVisible()
    await expect(playersCard.getByTestId('overlay-add-friend')).toBeEnabled()
    await guestPage.evaluate(() => sessionStorage.removeItem('rejectFriend'))
    await playersCard.getByRole('button', { name: /Alice/ }).click()
    const card = guestPage.getByTestId('profile-card')
    await expect(card).toBeVisible()
    await expect(card).toContainText('Voxel builder')
    await card.getByTestId('profile-add-friend').waitFor({ state: 'visible' })
    const addFriendBefore = (await card.getByTestId('profile-add-friend').boundingBox())!
    const followBefore = (await card.getByTestId('profile-follow').boundingBox())!
    const messageBefore = (await card.getByTestId('profile-iris-chat').boundingBox())!
    await card.getByTestId('profile-add-friend').click()
    await expect(card.getByTestId('profile-friend-sent')).toBeVisible()
    const sentAfter = (await card.getByTestId('profile-friend-sent').boundingBox())!
    const followAfter = (await card.getByTestId('profile-follow').boundingBox())!
    const messageAfter = (await card.getByTestId('profile-iris-chat').boundingBox())!
    expect(Math.abs(sentAfter.width - addFriendBefore.width)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(sentAfter.height - addFriendBefore.height)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(sentAfter.x - addFriendBefore.x)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(sentAfter.y - addFriendBefore.y)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(followAfter.x - followBefore.x)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(followAfter.width - followBefore.width)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(messageAfter.x - messageBefore.x)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(messageAfter.y - messageBefore.y)).toBeLessThanOrEqual(0.5)
    await guestPage.keyboard.press('Shift+Tab')
    await expect(card).not.toBeVisible()

    // Host (overlay closed!) receives non-focus-stealing ambient toast, presses Shift+Tab, and accepts.
    await expect(hostPage.getByTestId('overlay-toast-friend_req')).toContainText('Bob', { timeout: 10000 })
    await expect(hostPage.getByRole('button', { name: /Host/ })).not.toBeVisible()
    await hostPage.keyboard.press('Shift+Tab')
    const hostPlayers = hostPage.getByTestId('overlay-players-card')
    await expect(hostPlayers).toBeVisible()
    await expect(hostPlayers.getByTestId('peer-net-stat')).toContainText(/\d+ ms/)
    await expect(hostPlayers.getByTestId('peer-net-stat')).toContainText(/Direct|Relay/)
    await hostPage.setViewportSize({ width: 360, height: 640 })
    await hostPage.getByRole('button', { name: 'Resume game' }).click({ trial: true })
    await hostPage.evaluate(() => sessionStorage.setItem('rejectFriend', '1'))
    await hostPlayers.getByTestId('overlay-accept-friend').click()
    await expect(hostPlayers.getByRole('alert')).toBeVisible()
    await expect(hostPlayers.getByTestId('overlay-friends-badge')).toHaveCount(0)
    await hostPage.evaluate(() => sessionStorage.removeItem('rejectFriend'))
    await hostPlayers.getByTestId('overlay-accept-friend').click()
    await expect(hostPlayers.getByTestId('overlay-friends-badge')).toBeVisible()

    // Guest receives acceptance and also shows Friends badge (mutual favorite), with zero public kind-3 published!
    await expect(guestPage.getByTestId('overlay-toast-info')).toContainText('Mutual favorite', { timeout: 10000 })
    await guestPage.keyboard.press('Shift+Tab')
    await expect(guestPage.getByTestId('overlay-players-card').getByTestId('overlay-friends-badge')).toBeVisible()
    expect(relay.observed.some((ev) => ev.kind === 3)).toBe(false)

    // Extension-authenticated players keep their new friends in the social panel.
    await hostPage.keyboard.press('p')
    const friends = hostPage.getByRole('dialog', { name: 'Friends' })
    await expect(friends.getByRole('button', { name: 'Remove Bob from favorites' })).toBeVisible()
    await hostPage.keyboard.press('Shift+Tab')
    await hostPage.keyboard.press('Shift+Tab')
    await hostPage.getByRole('button', { name: 'Invite', exact: true }).click()
    const invite = hostPage.getByRole('dialog', { name: 'Invite' })
    await expect(invite.getByLabel('Invite link')).toHaveValue(inviteUrl)
    await expect(invite).not.toContainText('own score')
    await hostPage.keyboard.press('Shift+Tab')

    // Both saved private mutual favorites locally.
    const hostMutual = await hostPage.evaluate(
      (pk) => JSON.parse(localStorage.getItem(`iris-games:mutual-favorites:v1:${pk}`) || '[]'),
      hostPk,
    )
    const guestMutual = await guestPage.evaluate(
      (pk) => JSON.parse(localStorage.getItem(`iris-games:mutual-favorites:v1:${pk}`) || '[]'),
      guestPk,
    )
    expect(hostMutual).toContain(guestPk)
    expect(guestMutual).toContain(hostPk)

    // A request between two guests is routed through the host. Ignoring it must
    // not add either person, including if the signed player leaves afterwards.
    const third = await thirdCtx.newPage()
    const thirdPk = await exposeSigner(third, generateSecretKey())
    await wirePage(third)
    await third.goto(inviteUrl)
    await expect(third.locator('canvas[data-sandbox]')).toHaveAttribute('data-net', 'connected', { timeout: 15000 })
    await third.keyboard.press('Shift+Tab')
    const bob = third.getByTestId('overlay-players-card').getByTestId('overlay-player-row').filter({ hasText: 'Bob' })
    const overlayAddBefore = (await bob.getByTestId('overlay-add-friend').boundingBox())!
    const overlayRowBefore = (await bob.boundingBox())!
    await bob.getByTestId('overlay-add-friend').click()
    await expect(bob.getByTestId('overlay-request-sent')).toBeVisible()
    const overlaySentAfter = (await bob.getByTestId('overlay-request-sent').boundingBox())!
    const overlayRowAfter = (await bob.boundingBox())!
    expect(Math.abs(overlaySentAfter.width - overlayAddBefore.width)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(overlaySentAfter.height - overlayAddBefore.height)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(overlaySentAfter.x - overlayAddBefore.x)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(overlayRowAfter.height - overlayRowBefore.height)).toBeLessThanOrEqual(0.5)
    const ignored = playersCard.getByTestId('overlay-player-row').filter({ hasText: 'Friend request' })
    await ignored.getByRole('button', { name: 'Ignore' }).click()
    await expect(ignored).toHaveCount(0)
    await expect(playersCard.getByTestId('overlay-add-friend')).toHaveCount(1)
    await third.getByRole('button', { name: 'Session', exact: true }).click()
    await third.getByRole('button', { name: 'Play solo' }).click()
    await expect(guestCanvas).toHaveAttribute('data-peers', '1', { timeout: 15000 })
    await expect(playersCard.getByTestId('overlay-player-row')).toHaveCount(1)
    const saved = await guestPage.evaluate(
      (pk) => JSON.parse(localStorage.getItem(`iris-games:mutual-favorites:v1:${pk}`) || '[]'),
      guestPk,
    )
    expect(saved).toContain(hostPk)
    expect(saved).not.toContain(thirdPk)
    expect(relay.observed.some((ev) => ev.kind === 3)).toBe(false)
  } finally {
    await Promise.all([hostCtx.close(), guestCtx.close(), thirdCtx.close()])
    await seed.close()
  }
})

test('unreachable invite host lets players play solo, open the game page, or go to Iris Games', async ({
  browser,
  baseURL,
}) => {
  const seed = await startLocalFipsWebSocketSeed()
  const hostCtx = await browser.newContext()
  const guestCtx = await browser.newContext()
  const mobileCtx = await browser.newContext({
    viewport: { width: 360, height: 740 },
    hasTouch: true,
    isMobile: true,
  })
  try {
    const hostPage = await hostCtx.newPage()
    const guestPage = await guestCtx.newPage()
    const mobilePage = await mobileCtx.newPage()
    const { pin, listing, play } = await setupHapsSandbox([hostPage, guestPage, mobilePage], seed.url)
    const deadInvite = `${baseURL}${play}#join=${encodeJoinToken('02' + 'de'.repeat(32), 'ef'.repeat(24))}`

    // 1. While connecting to an unreachable invite, Play solo cancels immediately and boots solo cleanly.
    await guestPage.goto(deadInvite)
    const statusCard = guestPage.getByRole('status')
    await expect(statusCard).toContainText('Connecting to host', { timeout: 10000 })
    await expect(statusCard.getByRole('link', { name: 'Game page' })).toHaveAttribute('href', listing)
    await expect(statusCard.getByRole('link', { name: 'Iris Games' })).toHaveAttribute('href', '/')
    await statusCard.getByRole('button', { name: 'Play solo' }).click()
    const guestCanvas = guestPage.locator('canvas[data-sandbox]')
    await expect(guestCanvas).toHaveAttribute('data-state', 'ready', { timeout: 10000 })
    await expect(guestCanvas).toHaveAttribute('data-role', 'solo')
    await expect(guestCanvas).toHaveAttribute('data-net', 'idle')
    expect(new URL(guestPage.url()).pathname).toBe(play)
    expect(new URL(guestPage.url()).hash).toBe('')

    // 2. After 3s waiting on an unreachable host, connecting card reveals Open sessions while still trying;
    // after the 60s timeout it transitions cleanly to the alert screen without a stuck mini-player.
    const previousPeers = new Set(seed.connectedPeers())
    await mobilePage.clock.install()
    await mobilePage.goto(deadInvite)
    const mobileStatus = mobilePage.getByRole('status')
    await expect(mobileStatus).toContainText('Connecting to host', { timeout: 10000 })
    await expect(mobileStatus).not.toContainText('Open sessions')

    // The host timeout starts after the real WebSocket handshake. Advancing
    // the clock too soon can time out network setup instead of the invite.
    await expect.poll(() => seed.connectedPeers().some((peer) => !previousPeers.has(peer))).toBe(true)
    await mobilePage.clock.fastForward(3500)
    await expect(mobileStatus).toContainText('Connecting to host')
    await expect(mobileStatus).toContainText(/Still trying to reach the host/i)
    await expect(mobileStatus).toContainText('Open sessions')
    await expect(mobileStatus).toContainText('No other open sessions right now.')
    expect(await mobilePage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)

    await mobilePage.clock.fastForward(60_000)
    const mobileAlert = mobilePage.getByRole('alert')
    await expect(mobileAlert).toContainText(/not reachable anymore/i, { timeout: 10000 })
    await expect(mobileAlert.getByRole('button', { name: 'Play solo' })).toBeVisible()
    await expect(mobileAlert.getByRole('button', { name: 'Try again' })).toBeVisible()
    await expect(mobileAlert.getByRole('link', { name: 'Game page' })).toBeVisible()
    await expect(mobileAlert.getByRole('link', { name: 'Iris Games' })).toBeVisible()
    expect(await mobilePage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)

    await mobileAlert.getByRole('link', { name: 'Game page' }).tap()
    await expect(mobilePage).toHaveURL(new RegExp(listing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'))
    await expect(mobilePage.getByRole('heading', { name: 'Sandbox Cube' })).toBeVisible()
    await expect(mobilePage.getByTestId('mini-player')).toHaveCount(0)

    await mobilePage.goto(deadInvite)
    await expect(mobilePage.getByRole('status')).toContainText('Connecting to host', { timeout: 10000 })
    await mobilePage.getByRole('status').getByRole('link', { name: 'Iris Games' }).tap()
    await expect(mobilePage).toHaveURL(/\/$/)
    await expect(mobilePage.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
    await expect(mobilePage.getByTestId('mini-player')).toHaveCount(0)

    // 3. When a live host stops hosting mid-session, the guest gets clear recovery actions and can play solo.
    await hostPage.goto(baseURL + '/' + pin)
    const hostCanvas = hostPage.locator('canvas[data-sandbox]')
    await expect(hostCanvas).toHaveAttribute('data-state', 'ready')
    await hostPage.keyboard.press('Shift+Tab')
    await hostPage.getByRole('button', { name: 'Multiplayer' }).click()
    const mp = hostPage.getByRole('dialog', { name: 'Multiplayer' })
    await mp.getByRole('button', { name: 'Host online', exact: true }).click()
    const inviteInput = mp.getByLabel('Invite link')
    await expect(inviteInput).toHaveValue(/[&#?]join=[A-Za-z0-9_-]{76}$/, { timeout: 15000 })
    const liveInvite = await inviteInput.inputValue()

    await guestPage.goto(liveInvite)
    await expect(guestCanvas).toHaveAttribute('data-state', 'ready', { timeout: 20000 })
    await expect(guestCanvas).toHaveAttribute('data-role', 'client')
    await expect(guestCanvas).toHaveAttribute('data-net', 'connected')

    await mp.getByRole('button', { name: 'Stop hosting' }).click()
    const endedAlert = guestPage.getByRole('alert')
    await expect(endedAlert).toContainText(/Host ended the session/i, { timeout: 10000 })
    await expect(endedAlert.getByRole('link', { name: 'Game page' })).toHaveAttribute('href', listing)
    await expect(endedAlert.getByRole('link', { name: 'Iris Games' })).toHaveAttribute('href', '/')
    await endedAlert.getByRole('button', { name: 'Play solo' }).click()
    await expect(guestCanvas).toHaveAttribute('data-state', 'ready', { timeout: 10000 })
    await expect(guestCanvas).toHaveAttribute('data-role', 'solo')
    await expect(guestCanvas).toHaveAttribute('data-net', 'idle')
    expect(new URL(guestPage.url()).hash).toBe('')
  } finally {
    await Promise.all([hostCtx.close(), guestCtx.close(), mobileCtx.close()])
    await seed.close()
  }
})

test('full or unreachable session offers live open sessions and 1-click Host open game, and game page lists live sessions', async ({
  browser,
  baseURL,
}) => {
  const seed = await startLocalFipsWebSocketSeed()
  const relayEvents = new Map<string, Event>()
  const activeSubs = new Set<{ ws: WebSocketRoute; id: string; filters: Filter[] }>()
  const now = Math.floor(Date.now() / 1000)

  const pkgKey = generateSecretKey()
  const gameSpec = {
    engine: 'wasm-v1',
    title: 'Arena Blast',
    controls: [{ action: 'Move', key: 'KeyW' }],
    objective: 'Browser arena multiplayer.',
    multiplayer: true,
    maxPlayers: 4,
    pointerLock: false,
    touchControls: 'fps',
    assets: [],
  }
  const files = {
    'game.json': json(gameSpec),
    'game.wasm': buildSandboxTestWasm(false, false),
  }
  const { blocks, release, put } = await catalog(files)
  const pkg = release.package
  const relEvent = finalizeEvent(
    {
      kind: 30078,
      created_at: now,
      tags: [['d', `haps/release/${pkg.name}/${pkg.version}/${pkg.target}`]],
      content: JSON.stringify(release),
    },
    pkgKey,
  )
  const cid = await put(json(relEvent))
  const { payload, store } = await upload(blocks)
  const headEvent = finalizeEvent(
    {
      kind: 32267,
      created_at: now,
      tags: [
        ['d', pkg.name],
        ['name', 'Arena Blast'],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload,
        description: gameSpec.objective,
        card: cid,
        releases: [{ id: relEvent.id, cid, target: pkg.target, version: pkg.version }],
      }),
    },
    pkgKey,
  )
  relayEvents.set(headEvent.id, headEvent)
  const address = { author: relEvent.pubkey, name: pkg.name }
  const listing = listingPath(address)
  const play = playPath(address)

  const wirePage = async (page: Page) => {
    page.on('pageerror', (err) => {
      throw err
    })
    await page.routeWebSocket('**/*', (ws) => {
      const url = new URL(ws.url()).href
      if (url === 'wss://fips1.iris.to/fips') return void bridgeFipsSeed(ws, seed.url)
      if (new URL(url).pathname === '/fips') return void ws.close()
      const pageSubs = new Map<string, { ws: WebSocketRoute; id: string; filters: Filter[] }>()
      ws.onClose(() => {
        for (const sub of pageSubs.values()) activeSubs.delete(sub)
      })
      ws.onMessage((raw) => {
        const [op, id, ...rest] = JSON.parse(String(raw))
        if (op === 'REQ') {
          const filters = rest as Filter[]
          const sub = { ws, id: String(id), filters }
          pageSubs.set(sub.id, sub)
          activeSubs.add(sub)
          for (const ev of relayEvents.values()) {
            if (matchFilters(filters, ev)) ws.send(JSON.stringify(['EVENT', id, ev]))
          }
          ws.send(JSON.stringify(['EOSE', id]))
        } else if (op === 'CLOSE') {
          const sub = pageSubs.get(String(id))
          if (sub) {
            activeSubs.delete(sub)
            pageSubs.delete(String(id))
          }
        } else if (op === 'EVENT') {
          const ev = id as Event
          const ok = verifyEvent(ev)
          if (ok) {
            relayEvents.set(ev.id, ev)
            for (const sub of activeSubs) {
              if (matchFilters(sub.filters, ev)) {
                try {
                  sub.ws.send(JSON.stringify(['EVENT', sub.id, ev]))
                } catch {}
              }
            }
          }
          ws.send(JSON.stringify(['OK', ev.id, ok, '']))
        }
      })
    })
    await page.route(/^https:/, async (route) => {
      const hex = route.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
      if (!hex) return route.abort()
      const bytes =
        blocks.get('blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4)) ??
        (await store.get(fromHex(hex)))
      if (!bytes) return route.abort()
      return route.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
    })
  }

  const host1Ctx = await browser.newContext()
  const host2Ctx = await browser.newContext()
  const player1Ctx = await browser.newContext()
  const player2Ctx = await browser.newContext({
    viewport: { width: 360, height: 740 },
    hasTouch: true,
    isMobile: true,
  })
  const listingCtx = await browser.newContext({
    viewport: { width: 360, height: 740 },
    hasTouch: true,
    isMobile: true,
  })
  const lateCtx = await browser.newContext({
    viewport: { width: 360, height: 740 },
    hasTouch: true,
    isMobile: true,
  })
  try {
    const [host1Page, host2Page, player1Page, player2Page, listingPage, latePage] = await Promise.all([
      host1Ctx.newPage(),
      host2Ctx.newPage(),
      player1Ctx.newPage(),
      player2Ctx.newPage(),
      listingCtx.newPage(),
      lateCtx.newPage(),
    ])
    await Promise.all([
      wirePage(host1Page),
      wirePage(host2Page),
      wirePage(player1Page),
      wirePage(player2Page),
      wirePage(listingPage),
      wirePage(latePage),
    ])

    // 1. Host 1 starts an Open session capped at 2 players; Player 1 fills it (2/2).
    await host1Page.goto(baseURL + play)
    const host1Canvas = host1Page.locator('canvas[data-sandbox]')
    await expect(host1Canvas).toHaveAttribute('data-state', 'ready')
    await host1Page.keyboard.press('Shift+Tab')
    await host1Page.getByRole('button', { name: 'Multiplayer' }).click()
    const mp1 = host1Page.getByRole('dialog', { name: 'Multiplayer' })
    await mp1.getByRole('radio', { name: /Open/ }).click()
    await mp1.getByRole('button', { name: '2', exact: true }).click()
    await mp1.getByRole('button', { name: 'Host online', exact: true }).click()
    const invite1Input = mp1.getByLabel('Invite link')
    await expect(invite1Input).toHaveValue(/[&#?]join=[A-Za-z0-9_-]{76}$/, { timeout: 15000 })
    const fullInvite = await invite1Input.inputValue()

    await player1Page.goto(fullInvite)
    await expect(player1Page.locator('canvas[data-sandbox]')).toHaveAttribute('data-net', 'connected', {
      timeout: 20000,
    })
    await expect(host1Canvas).toHaveAttribute('data-peers', '1')

    // 2. Host 2 starts a second Open session (1/4 players) for the same game.
    await host2Page.goto(baseURL + play)
    const host2Canvas = host2Page.locator('canvas[data-sandbox]')
    await expect(host2Canvas).toHaveAttribute('data-state', 'ready')
    await host2Page.keyboard.press('Shift+Tab')
    await host2Page.getByRole('button', { name: 'Multiplayer' }).click()
    const mp2 = host2Page.getByRole('dialog', { name: 'Multiplayer' })
    await mp2.getByRole('radio', { name: /Open/ }).click()
    await mp2.getByRole('button', { name: 'Host online', exact: true }).click()
    await expect(mp2).toContainText('Listed in Open sessions', { timeout: 15000 })

    // 3. Game listing page shows Host 2's live open session (and not full Host 1) on mobile without overflow.
    await listingPage.goto(baseURL + listing)
    const listingSessions = listingPage.locator('section[aria-label="Open sessions"]')
    await expect(listingSessions).toBeVisible({ timeout: 15000 })
    await expect(listingSessions).toContainText('1 / 4 players')
    expect(await listingPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)

    // 4. Player 2 clicks Host 1's full invite on mobile -> sees "This session is full.", Host 2's open session, and Host open game.
    await player2Page.goto(fullInvite)
    const fullAlert = player2Page.getByRole('alert')
    await expect(fullAlert).toContainText('This session is full.', { timeout: 20000 })
    await expect(fullAlert.getByRole('button', { name: 'Host open game' })).toBeVisible()
    await expect(fullAlert).toContainText('1 / 4 players', { timeout: 15000 })
    expect(await player2Page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)

    // Clicking the open session row connects Player 2 straight to Host 2.
    await fullAlert.getByRole('button', { name: /1 \/ 4 players/ }).click()
    const player2Canvas = player2Page.locator('canvas[data-sandbox]')
    await expect(player2Canvas).toHaveAttribute('data-state', 'ready', { timeout: 20000 })
    await expect(player2Canvas).toHaveAttribute('data-role', 'client')
    await expect(player2Canvas).toHaveAttribute('data-net', 'connected')
    await expect(host2Canvas).toHaveAttribute('data-peers', '1')

    // 4b. A late clicker on a dead/old #join= link sees Host 2's live Open session after ~3s while still connecting,
    // and can click straight into Host 2 without waiting for the 60s timeout.
    const staleInvite = `${baseURL}${play}#join=${encodeJoinToken('02' + 'cd'.repeat(32), 'ef'.repeat(24))}`
    await latePage.goto(staleInvite)
    const lateStatus = latePage.getByRole('status')
    await expect(lateStatus).toContainText('Connecting to host', { timeout: 10000 })
    await expect(lateStatus).toContainText(/Still trying to reach the host/i, { timeout: 8000 })
    await expect(lateStatus).toContainText('2 / 4 players', { timeout: 8000 })
    expect(await latePage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
    await lateStatus.getByRole('button', { name: /2 \/ 4 players/ }).click()
    const lateCanvas = latePage.locator('canvas[data-sandbox]')
    await expect(lateCanvas).toHaveAttribute('data-state', 'ready', { timeout: 20000 })
    await expect(lateCanvas).toHaveAttribute('data-role', 'client')
    await expect(lateCanvas).toHaveAttribute('data-net', 'connected')
    await expect(host2Canvas).toHaveAttribute('data-peers', '2')
    await latePage.close()

    // 5. Stop Host 2 -> Player 2 sees host-ended recovery with 1-click Host open game -> boots as live open host!
    await mp2.getByRole('button', { name: 'Stop hosting' }).click()
    const endedAlert = player2Page.getByRole('alert')
    await expect(endedAlert).toContainText(/Host ended the session/i, { timeout: 10000 })
    await endedAlert.getByRole('button', { name: 'Host open game' }).click()
    await expect(player2Canvas).toHaveAttribute('data-state', 'ready', { timeout: 15000 })
    await expect(player2Canvas).toHaveAttribute('data-role', 'host', { timeout: 15000 })
    await expect(player2Canvas).toHaveAttribute('data-net', 'hosting', { timeout: 15000 })
    expect(new URL(player2Page.url()).hash).toBe('')

    // And the game listing page live-updates to show Player 2's new open session!
    await expect(listingSessions).toContainText('1 / 4 players', { timeout: 15000 })
    await listingSessions.getByRole('link', { name: /Join/ }).first().click()
    const listingPlayerCanvas = listingPage.locator('canvas[data-sandbox]')
    await expect(listingPlayerCanvas).toHaveAttribute('data-state', 'ready', { timeout: 20000 })
    await expect(listingPlayerCanvas).toHaveAttribute('data-role', 'client')
    await expect(listingPlayerCanvas).toHaveAttribute('data-net', 'connected')
    await expect(player2Canvas).toHaveAttribute('data-peers', '1')
  } finally {
    await Promise.all([
      host1Ctx.close(),
      host2Ctx.close(),
      player1Ctx.close(),
      player2Ctx.close(),
      listingCtx.close(),
      lateCtx.close(),
    ])
    await seed.close()
  }
})

test('gamepad input has zero idle polling overhead and maps left stick + buttons to wasm-v1 InputState', async ({ page, baseURL }) => {
  // Build a minimal zero-import wasm-v1 module that encodes live touchMoveX/Y,
  // keysLo, and Space/Escape rising edges into two HUD rectangles.
  const uleb = (n: number) => {
    const out: number[] = []
    do {
      let b = n & 0x7f
      n >>>= 7
      if (n !== 0) b |= 0x80
      out.push(b)
    } while (n !== 0)
    return out
  }
  const sleb = (n: number) => {
    const out: number[] = []
    for (;;) {
      let b = n & 0x7f
      n >>= 7
      const done = (n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0)
      if (!done) b |= 0x80
      out.push(b)
      if (done) break
    }
    return out
  }
  const bytes: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]
  const section = (id: number, body: number[]) => bytes.push(id, ...uleb(body.length), ...body)
  const str = (s: string) => [s.length, ...Array.from(s, (c) => c.charCodeAt(0))]
  const i32Const = (v: number) => [0x41, ...sleb(v)]
  const i32Load = (offset: number) => [0x28, 2, ...uleb(offset)]
  const i32Store = (offset: number) => [0x36, 2, ...uleb(offset)]
  const f32Load = (offset: number) => [0x2a, 2, ...uleb(offset)]
  const f32ToByte = (offset: number) => [
    ...i32Const(256),
    ...f32Load(offset),
    0x43, 0x00, 0x00, 0x80, 0x3f, // f32.const 1.0
    0x92, // f32.add
    0x43, 0x00, 0x00, 0xc8, 0x42, // f32.const 100.0
    0x94, // f32.mul
    0xa8, // i32.trunc_f32_s
    ...i32Const(0xff),
    0x71, // i32.and
  ]

  section(1, [2, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x7d, 1, 0x7f])
  section(3, [2, 0, 1])
  section(5, [1, 1, 2, 4])
  section(7, [3, ...str('memory'), 2, 0, ...str('init'), 0, 0, ...str('step'), 0, 1])

  const initCode: number[] = [
    0,
    ...i32Const(64), ...i32Const(0x5741534d), ...i32Store(0),
    ...i32Const(64), ...i32Const(1), ...i32Store(4),
    ...i32Const(64), ...i32Const(256), ...i32Store(8),
    ...i32Const(64), ...i32Const(512), ...i32Store(12),
    ...i32Const(64), ...i32Const(1024), ...i32Store(40),
    ...i32Const(64),
    0x0b,
  ]
  const stepCode: number[] = [
    0,
    // Count Space rising edges at mem[16000]
    ...i32Const(256), ...i32Load(24), ...i32Const(1 << 4), 0x71,
    0x04, 0x40,
    ...i32Const(16000), ...i32Const(16000), ...i32Load(0), ...i32Const(1), 0x6a, ...i32Store(0),
    0x0b,
    // Count Escape rising edges at mem[16004]
    ...i32Const(256), ...i32Load(24), ...i32Const(1 << 21), 0x71,
    0x04, 0x40,
    ...i32Const(16004), ...i32Const(16004), ...i32Load(0), ...i32Const(1), 0x6a, ...i32Store(0),
    0x0b,
    // HUD_RECT #1 at (20, 64, 24, 24): R = touchMoveX, G = touchMoveY, B = keysLo & 0xff
    ...i32Const(1024), ...i32Const(1), ...i32Store(0),
    ...i32Const(1024), ...i32Const(0x41a00000), ...i32Store(4), // 20.0
    ...i32Const(1024), ...i32Const(0x42800000), ...i32Store(8), // 64.0
    ...i32Const(1024), ...i32Const(0x41c00000), ...i32Store(12), // 24.0
    ...i32Const(1024), ...i32Const(0x41c00000), ...i32Store(16), // 24.0
    ...i32Const(1024),
    ...i32Const(0xff000000 | 0),
    ...f32ToByte(56), 0x72, // R = (touchMoveX + 1) * 100
    ...f32ToByte(60), ...i32Const(8), 0x74, 0x72, // G = (touchMoveY + 1) * 100
    ...i32Const(256), ...i32Load(16), ...i32Const(0xff), 0x71, ...i32Const(16), 0x74, 0x72, // B = keysLo & 0xff
    ...i32Store(20),
    // HUD_RECT #2 at (60, 64, 24, 24): R = (keysLo >>> 16) & 0xff, G = spaceCount, B = escCount
    ...i32Const(1048), ...i32Const(1), ...i32Store(0),
    ...i32Const(1048), ...i32Const(0x42700000), ...i32Store(4), // 60.0
    ...i32Const(1048), ...i32Const(0x42800000), ...i32Store(8), // 64.0
    ...i32Const(1048), ...i32Const(0x41c00000), ...i32Store(12), // 24.0
    ...i32Const(1048), ...i32Const(0x41c00000), ...i32Store(16), // 24.0
    ...i32Const(1048),
    ...i32Const(0xff000000 | 0),
    ...i32Const(256), ...i32Load(16), ...i32Const(16), 0x76, ...i32Const(0xff), 0x71, 0x72, // R = keysLo[16..23]
    ...i32Const(16000), ...i32Load(0), ...i32Const(0xff), 0x71, ...i32Const(8), 0x74, 0x72, // G = spaceCount
    ...i32Const(16004), ...i32Load(0), ...i32Const(0xff), 0x71, ...i32Const(16), 0x74, 0x72, // B = escCount
    ...i32Store(20),
    ...i32Const(64), ...i32Const(48), ...i32Store(44),
    ...i32Const(1),
    0x0b,
  ]
  section(10, [2, ...uleb(initCode.length), ...initCode, ...uleb(stepCode.length), ...stepCode])

  const key = generateSecretKey()
  const manifest = {
    engine: 'wasm-v1',
    title: 'Snowboard Pad Test',
    objective: 'Verify gamepad input.',
    touchControls: 'none',
    assets: [],
  }
  const { blocks, release, put } = await catalog({
    'game.json': json(manifest),
    'game.wasm': new Uint8Array(bytes),
  })
  const pkg = release.package
  const created_at = Math.floor(Date.now() / 1000)
  const event = finalizeEvent(
    {
      kind: 30078,
      created_at,
      tags: [['d', `haps/release/${pkg.name}/1.0.0/iris-game-v1`]],
      content: JSON.stringify(release),
    },
    key,
  )
  const address = { author: event.pubkey, name: pkg.name }
  const cid = await put(json(event))
  const { payload, store } = await upload(blocks)
  const head = finalizeEvent(
    {
      kind: 32267,
      created_at,
      tags: [
        ['d', pkg.name],
        ['name', 'Snowboard Pad Test'],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload,
        description: 'Gamepad test.',
        card: cid,
        releases: [{ id: event.id, cid, target: pkg.target, version: pkg.version }],
      }),
    },
    key,
  )

  await page.addInitScript(() => {
    const state = {
      calls: 0,
      pad: null as {
        connected: boolean
        index: number
        id: string
        mapping: string
        axes: number[]
        buttons: { pressed: boolean; value: number }[]
      } | null,
    }
    ;(window as unknown as { __padTest: typeof state }).__padTest = state
    Object.defineProperty(navigator, 'getGamepads', {
      configurable: true,
      value: () => {
        state.calls++
        return state.pad ? [state.pad] : [null, null, null, null]
      },
    })
  })

  page.on('pageerror', (err) => {
    throw err
  })
  await page.routeWebSocket('**/*', (ws) => {
    if (new URL(ws.url()).pathname === '/fips') return void ws.close()
    ws.onMessage((message) => {
      const [type, id] = JSON.parse(String(message))
      if (type !== 'REQ') return
      ws.send(JSON.stringify(['EVENT', id, head]))
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.route(/^https:/, async (r) => {
    const hex = r.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    if (!hex) return r.abort()
    const blob =
      blocks.get('blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4)) ??
      (await store.get(fromHex(hex)))
    if (!blob) return r.abort()
    return r.fulfill({ body: Buffer.from(blob), headers: { 'access-control-allow-origin': '*' } })
  })

  await page.goto(baseURL! + '/' + gameQuery(address))
  const canvas = page.locator('canvas[data-sandbox]')
  await expect(canvas).toHaveAttribute('data-state', 'ready', { timeout: 20000 })

  // 1. With no gamepad connected, verify ZERO getGamepads() calls during active gameplay frames.
  const idleCalls = await canvas.evaluate(async (el) => {
    const testState = (window as unknown as { __padTest: { calls: number } }).__padTest
    const frames = () => Number(el.getAttribute('data-frames'))
    const startFrames = frames()
    const before = testState.calls
    await new Promise<void>((resolve) => {
      const check = () => (frames() >= startFrames + 12 ? resolve() : requestAnimationFrame(check))
      check()
    })
    return testState.calls - before
  })
  expect(idleCalls).toBe(0)

  const readHud = () =>
    page.evaluate(() => {
      const hud = document.querySelector('canvas.hud') as HTMLCanvasElement | null
      const ctx = hud?.getContext('2d')
      if (!hud || !ctx) return null
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const p1 = ctx.getImageData(Math.round(32 * dpr), Math.round(74 * dpr), 1, 1).data
      const p2 = ctx.getImageData(Math.round(72 * dpr), Math.round(74 * dpr), 1, 1).data
      return {
        moveX: p1[0],
        moveY: p1[1],
        keysByte0: p1[2],
        keysByte2: p2[0],
        spaceCount: p2[1],
        escCount: p2[2],
      }
    })

  // Neutral stick = (100, 100), no keys held.
  await expect.poll(readHud).toEqual({
    moveX: 100,
    moveY: 100,
    keysByte0: 0,
    keysByte2: 0,
    spaceCount: 0,
    escCount: 0,
  })

  // 2. Connect a standard gamepad with left stick right+up and A (Space) + L1 (Shift) + D-pad Right held.
  await page.evaluate(() => {
    const testState = (window as unknown as {
      __padTest: {
        pad: {
          connected: boolean
          index: number
          id: string
          mapping: string
          axes: number[]
          buttons: { pressed: boolean; value: number }[]
        } | null
      }
    }).__padTest
    const buttons = Array.from({ length: 16 }, () => ({ pressed: false, value: 0 }))
    buttons[0] = { pressed: true, value: 1 } // South -> Space (1 << 4 = 16)
    buttons[4] = { pressed: true, value: 1 } // L1 -> ShiftLeft (1 << 5 = 32)
    buttons[15] = { pressed: true, value: 1 } // D-pad Right -> ArrowRight (1 << 19 -> byte2 = 8)
    testState.pad = {
      connected: true,
      index: 0,
      id: 'Mock Controller',
      mapping: 'standard',
      axes: [0.59, -0.59, 0, 0], // +0.5 right, +0.5 up -> (150, 150)
      buttons,
    }
    window.dispatchEvent(new Event('gamepadconnected'))
  })

  await expect
    .poll(readHud)
    .toEqual({
      moveX: 150,
      moveY: 150,
      keysByte0: (1 << 4) | (1 << 5),
      keysByte2: 1 << 3,
      spaceCount: 1,
      escCount: 0,
    })

  // 3. Press Start (button 9) to open overlay, then press B (button 1) to close overlay without leaking Escape to WASM.
  await page.evaluate(() => {
    const pad = (window as unknown as { __padTest: { pad: { axes: number[]; buttons: { pressed: boolean; value: number }[] } } }).__padTest.pad
    pad.axes = [0, 0, 0, 0]
    for (const b of pad.buttons) {
      b.pressed = false
      b.value = 0
    }
    pad.buttons[9] = { pressed: true, value: 1 }
  })
  const resumeBtn = page.getByRole('button', { name: /Resume/ })
  await expect(resumeBtn).toBeVisible({ timeout: 5000 })

  // Release Start and press B (button 1) while overlay is open.
  await page.evaluate(() => {
    const pad = (window as unknown as { __padTest: { pad: { buttons: { pressed: boolean; value: number }[] } } }).__padTest.pad
    pad.buttons[9] = { pressed: false, value: 0 }
    pad.buttons[1] = { pressed: true, value: 1 }
  })
  await expect(resumeBtn).not.toBeVisible({ timeout: 5000 })

  // Wait several frames with B still held -> Escape count in WASM must stay 0 (suppressed until release).
  await canvas.evaluate(async (el) => {
    const frames = () => Number(el.getAttribute('data-frames'))
    const start = frames()
    await new Promise<void>((resolve) => {
      const check = () => (frames() >= start + 6 ? resolve() : requestAnimationFrame(check))
      check()
    })
  })
  const afterClose = await readHud()
  expect(afterClose?.escCount).toBe(0)

  // 4. Disconnect gamepad -> polling drops back to 0 calls/frame and stick resets to neutral.
  await page.evaluate(() => {
    const testState = (window as unknown as { __padTest: { pad: null } }).__padTest
    testState.pad = null
    window.dispatchEvent(new Event('gamepaddisconnected'))
  })
  const postDisconnectCalls = await canvas.evaluate(async (el) => {
    const testState = (window as unknown as { __padTest: { calls: number } }).__padTest
    const frames = () => Number(el.getAttribute('data-frames'))
    const startFrames = frames()
    const before = testState.calls
    await new Promise<void>((resolve) => {
      const check = () => (frames() >= startFrames + 12 ? resolve() : requestAnimationFrame(check))
      check()
    })
    return testState.calls - before
  })
  expect(postDisconnectCalls).toBe(0)
  await expect.poll(readHud).toEqual({
    moveX: 100,
    moveY: 100,
    keysByte0: 0,
    keysByte2: 0,
    spaceCount: 1,
    escCount: 0,
  })
})

test('guests in open and private sessions can share working invite links on desktop and touch, and clear them on disconnect', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(90000)
  const seed = await startLocalFipsWebSocketSeed()
  const relay = createLiveMockRelay()
  const pkgKey = generateSecretKey()
  const now = Math.floor(Date.now() / 1000)
  const gameSpec = {
    engine: 'wasm-v1',
    title: 'Guest Share Test',
    objective: 'Share session invites as a guest.',
    multiplayer: true,
    maxPlayers: 8,
    netMode: 'host',
    pointerLock: false,
    touchControls: 'fps',
    assets: [],
  }
  const files = {
    'game.json': json(gameSpec),
    'game.wasm': buildSandboxTestWasm(false, false),
  }
  const { blocks, release, put } = await catalog(files)
  const pkg = release.package
  const relEvent = finalizeEvent(
    {
      kind: 30078,
      created_at: now,
      tags: [['d', `haps/release/${pkg.name}/${pkg.version}/${pkg.target}`]],
      content: JSON.stringify(release),
    },
    pkgKey,
  )
  const cid = await put(json(relEvent))
  const { payload, store } = await upload(blocks)
  const headEvent = finalizeEvent(
    {
      kind: 32267,
      created_at: now,
      tags: [
        ['d', pkg.name],
        ['name', gameSpec.title],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload,
        description: gameSpec.objective,
        card: cid,
        releases: [{ id: relEvent.id, cid, target: pkg.target, version: pkg.version }],
      }),
    },
    pkgKey,
  )
  relay.addPreloaded(headEvent)
  const play = playPath({ author: relEvent.pubkey, name: pkg.name })

  const wirePage = async (page: Page) => {
    page.on('pageerror', (err) => {
      throw err
    })
    await page.routeWebSocket('**/*', (ws) => {
      const url = new URL(ws.url()).href
      if (url === 'wss://fips1.iris.to/fips') return void bridgeFipsSeed(ws, seed.url)
      if (new URL(url).pathname === '/fips') return void ws.close()
      relay.attach(ws)
    })
    await page.route(/^https:/, async (route) => {
      const hex = route.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
      if (!hex) return route.abort()
      const bytes =
        blocks.get('blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4)) ??
        (await store.get(fromHex(hex)))
      if (!bytes) return route.abort()
      return route.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
    })
  }

  const hostCtx = await browser.newContext()
  const guest1Ctx = await browser.newContext()
  const guest2Ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  })
  try {
    const [hostPage, guest1Page, guest2Page] = await Promise.all([
      hostCtx.newPage(),
      guest1Ctx.newPage(),
      guest2Ctx.newPage(),
    ])
    await Promise.all([wirePage(hostPage), wirePage(guest1Page), wirePage(guest2Page)])

    // 1. Signed-out host starts an Open session.
    await hostPage.goto(baseURL + play)
    const hostCanvas = hostPage.locator('canvas[data-sandbox]')
    await expect(hostCanvas).toHaveAttribute('data-state', 'ready')
    await hostPage.keyboard.press('Shift+Tab')
    await hostPage.getByRole('button', { name: 'Multiplayer' }).click()
    const hostMp = hostPage.getByRole('dialog', { name: 'Multiplayer' })
    await hostMp.getByRole('radio', { name: /Open/ }).click()
    await hostMp.getByRole('button', { name: 'Host online', exact: true }).click()
    const hostInviteInput = hostMp.getByLabel('Invite link')
    await expect(hostInviteInput).toHaveValue(/#join=[A-Za-z0-9_-]{76}$/, { timeout: 15000 })
    const hostInviteUrl = await hostInviteInput.inputValue()

    // 2. Guest 1 joins via Store -> Open sessions and copies the session invite link in-app.
    await guest1Page.goto(baseURL + '/?games')
    await guest1Page.getByRole('button', { name: /Open sessions/ }).click()
    const openDialog = guest1Page.getByRole('dialog', { name: 'Open sessions' })
    await openDialog.getByRole('link', { name: /Guest Share Test/ }).click()
    const guest1Canvas = guest1Page.locator('canvas[data-sandbox]')
    await expect(guest1Canvas).toHaveAttribute('data-state', 'ready', { timeout: 20000 })
    await expect(guest1Canvas).toHaveAttribute('data-role', 'client')
    await expect(guest1Canvas).toHaveAttribute('data-net', 'connected')
    await expect(hostCanvas).toHaveAttribute('data-peers', '1', { timeout: 15000 })

    await guest1Page.keyboard.press('Shift+Tab')
    await expect(guest1Page.getByRole('button', { name: 'Copy invite' })).toBeVisible()
    await guest1Page.getByRole('button', { name: 'Session', exact: true }).click()
    const guest1Session = guest1Page.getByRole('dialog', { name: 'Multiplayer' })
    const guest1InviteInput = guest1Session.getByLabel('Invite link')
    await expect(guest1InviteInput).toHaveValue(hostInviteUrl)
    const guest1InviteUrl = await guest1InviteInput.inputValue()
    await guest1Session.getByRole('button', { name: 'Close' }).click()

    // 3. Guest 2 (touch viewport) joins via the invite link shared by Guest 1 and can share it too without overflow.
    await guest2Page.goto(guest1InviteUrl)
    const guest2Canvas = guest2Page.locator('canvas[data-sandbox]')
    await expect(guest2Canvas).toHaveAttribute('data-state', 'ready', { timeout: 20000 })
    await expect(guest2Canvas).toHaveAttribute('data-role', 'client')
    await expect(guest2Canvas).toHaveAttribute('data-net', 'connected')
    await expect(hostCanvas).toHaveAttribute('data-peers', '2', { timeout: 15000 })

    await guest2Page.getByRole('button', { name: 'Iris overlay' }).click()
    await expect(guest2Page.getByRole('button', { name: 'Copy invite' })).toBeVisible()
    await guest2Page.getByRole('button', { name: 'Session', exact: true }).click()
    const guest2Session = guest2Page.getByRole('dialog', { name: 'Multiplayer' })
    await expect(guest2Session.getByLabel('Invite link')).toHaveValue(hostInviteUrl)
    await expect(guest2Session.getByRole('button', { name: 'Copy invite' })).toBeVisible()
    expect(await guest2Session.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await guest2Session.getByRole('button', { name: 'Close' }).click()

    // 4. When host stops hosting, Guest 1 clears the dead session invite and falls back to the plain game link in solo.
    await hostMp.getByRole('button', { name: 'Stop hosting' }).click()
    const endedAlert = guest1Page.getByRole('alert')
    await expect(endedAlert).toBeVisible({ timeout: 15000 })
    await endedAlert.getByRole('button', { name: 'Play solo' }).click()
    await expect(guest1Canvas).toHaveAttribute('data-state', 'ready', { timeout: 10000 })
    await expect(guest1Canvas).toHaveAttribute('data-role', 'solo')
    await guest1Page.keyboard.press('Shift+Tab')
    await expect(guest1Page.getByRole('button', { name: 'Copy invite' })).toHaveCount(0)
    await guest1Page.getByRole('button', { name: 'Invite', exact: true }).click()
    await expect(guest1Page.getByRole('dialog', { name: 'Invite' }).getByLabel('Invite link')).toHaveValue(
      baseURL + play,
    )
    await guest1Page.getByRole('dialog', { name: 'Invite' }).getByRole('button', { name: 'Close' }).click()

    // 5. Private Invite-link session: guest joins via link and can also share the session link in-app.
    await hostPage.keyboard.press('Shift+Tab')
    await hostPage.getByRole('button', { name: 'Multiplayer' }).click()
    await hostMp.getByRole('radio', { name: /Invite link/ }).click()
    await hostMp.getByRole('button', { name: 'Host online', exact: true }).click()
    await expect(hostInviteInput).toHaveValue(/#join=[A-Za-z0-9_-]{76}$/, { timeout: 15000 })
    const privateInviteUrl = await hostInviteInput.inputValue()
    await guest1Page.goto(privateInviteUrl)
    await expect(guest1Canvas).toHaveAttribute('data-state', 'ready', { timeout: 20000 })
    await expect(guest1Canvas).toHaveAttribute('data-role', 'client')
    await expect(guest1Canvas).toHaveAttribute('data-net', 'connected')
    await guest1Page.keyboard.press('Shift+Tab')
    await expect(guest1Page.getByRole('button', { name: 'Copy invite' })).toBeVisible()
    await guest1Page.getByRole('button', { name: 'Invite', exact: true }).click()
    await expect(guest1Page.getByRole('dialog', { name: 'Invite' }).getByLabel('Invite link')).toHaveValue(
      privateInviteUrl,
    )
  } finally {
    await Promise.all([hostCtx.close(), guest1Ctx.close(), guest2Ctx.close()])
    await seed.close()
  }
})

test('in-game HUD, inline peer tokens, and overlay chat show Nostr profile names (with >32 tags) and coolnames', async ({
  browser,
  baseURL,
}) => {
  const seed = await startLocalFipsWebSocketSeed()
  const relay = createLiveMockRelay()
  const hostSk = generateSecretKey()
  const guestSk = generateSecretKey()
  const guestPk = getPublicKey(guestSk)
  const guestCool = coolName(guestPk)
  const now = Math.floor(Date.now() / 1000)

  // Host has >32 tags on kind-0 (real-world identity proofs); Guest has NO kind-0 profile -> coolname.
  const manyTags = Array.from({ length: 40 }, (_, i) => ['i', `site:${i}`, 'proof'])
  relay.addPreloaded(
    finalizeEvent(
      { kind: 0, created_at: now, tags: manyTags, content: JSON.stringify({ display_name: 'Martti' }) },
      hostSk,
    ),
  )

  const wasm = buildSandboxTestWasm(false, false, true)
  const gameSpec = {
    engine: 'wasm-v1',
    title: 'Arena Names',
    objective: 'Verify in-game and chat player names.',
    multiplayer: true,
    pointerLock: false,
    touchControls: 'none',
    assets: [],
  }
  const { blocks, release, put } = await catalog({ 'game.json': json(gameSpec), 'game.wasm': wasm })
  const pkg = release.package
  const pkgKey = generateSecretKey()
  const relEvent = finalizeEvent(
    {
      kind: 30078,
      created_at: now,
      tags: [['d', `haps/release/${pkg.name}/${pkg.version}/${pkg.target}`]],
      content: JSON.stringify(release),
    },
    pkgKey,
  )
  const cid = await put(json(relEvent))
  const { payload, store } = await upload(blocks)
  const headEvent = finalizeEvent(
    {
      kind: 32267,
      created_at: now,
      tags: [
        ['d', pkg.name],
        ['name', 'Arena Names'],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload,
        description: gameSpec.objective,
        card: cid,
        releases: [{ id: relEvent.id, cid, target: pkg.target, version: pkg.version }],
      }),
    },
    pkgKey,
  )
  relay.addPreloaded(headEvent)
  const pin = gameQuery({ author: relEvent.pubkey, name: pkg.name })

  const wirePage = async (page: Page) => {
    page.on('pageerror', (err) => {
      throw err
    })
    await page.routeWebSocket('**/*', (ws) => {
      const url = new URL(ws.url()).href
      if (url === 'wss://fips1.iris.to/fips') return void bridgeFipsSeed(ws, seed.url)
      if (url === 'wss://fips2.iris.to/fips') return void ws.close()
      relay.attach(ws)
    })
    await page.route(/^https:/, async (route) => {
      const hex = route.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
      if (!hex) return route.abort()
      const bytes =
        blocks.get('blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4)) ??
        (await store.get(fromHex(hex)))
      if (!bytes) return route.abort()
      return route.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
    })
  }

  const installHudSpy = (page: Page) =>
    page.evaluate(() => {
      const canvas = document.querySelector<HTMLCanvasElement>('canvas.hud')!
      const ctx = canvas.getContext('2d')!
      const draw = ctx.fillText.bind(ctx)
      ctx.fillText = (text, x, y, width) => {
        if (y === 128) canvas.dataset.host = text
        if (y === 160) canvas.dataset.guest = text
        if (y === 192) canvas.dataset.feed = text
        draw(text, x, y, width)
      }
    })

  const hostCtx = await browser.newContext()
  const guestCtx = await browser.newContext()
  try {
    const hostPage = await hostCtx.newPage()
    const guestPage = await guestCtx.newPage()
    await exposeSigner(hostPage, hostSk)
    await exposeSigner(guestPage, guestSk)
    await Promise.all([wirePage(hostPage), wirePage(guestPage)])

    await hostPage.goto(baseURL! + '/' + pin)
    const hostCanvas = hostPage.locator('canvas[data-sandbox]')
    await expect(hostCanvas).toHaveAttribute('data-state', 'ready')
    await installHudSpy(hostPage)

    await hostPage.keyboard.press('Shift+Tab')
    await hostPage.getByRole('button', { name: 'Multiplayer' }).click()
    const mp = hostPage.getByRole('dialog', { name: 'Multiplayer' })
    await mp.getByRole('button', { name: 'Host online', exact: true }).click()
    const inviteInput = mp.getByLabel('Invite link')
    await expect(inviteInput).toHaveValue(/[&#?]join=[A-Za-z0-9_-]{76}$/, { timeout: 15000 })
    const inviteUrl = await inviteInput.inputValue()
    await mp.getByRole('button', { name: 'Close' }).click()

    // Even before any guest joins, host's own Nostr name (with 40 kind-0 tags!) resolves in-game.
    await expect(hostPage.locator('canvas.hud')).toHaveAttribute('data-host', 'Martti', { timeout: 10000 })

    // Guest (signed in, NO kind-0 name -> coolname) joins.
    await guestPage.goto(inviteUrl)
    const guestCanvas = guestPage.locator('canvas[data-sandbox]')
    await expect(guestCanvas).toHaveAttribute('data-state', 'ready', { timeout: 20000 })
    await expect(guestCanvas).toHaveAttribute('data-net', 'connected', { timeout: 15000 })
    await expect(hostCanvas).toHaveAttribute('data-peers', '1', { timeout: 15000 })
    await installHudSpy(guestPage)

    // Both host and guest see Martti + guest's coolname in scoreboard AND inline killfeed HUD!
    const expectedGuestScoreboard = guestCool.length > 16 ? guestCool.slice(0, 15) + '…' : guestCool
    for (const page of [hostPage, guestPage]) {
      await expect(page.locator('canvas.hud')).toHaveAttribute('data-host', 'Martti', { timeout: 10000 })
      await expect(page.locator('canvas.hud')).toHaveAttribute('data-guest', expectedGuestScoreboard, { timeout: 10000 })
      await expect(page.locator('canvas.hud')).toHaveAttribute('data-feed', `${expectedGuestScoreboard} tagged Martti`, {
        timeout: 10000,
      })
    }

    // Overlay chat shows Guest's coolname (NOT "Guest 1") and Host's Nostr name ("Martti").
    await guestPage.keyboard.press('t')
    await guestPage.getByLabel('Chat message').fill('gg from coolname')
    await guestPage.getByLabel('Chat message').press('Enter')
    const guestChatLog = guestPage.getByRole('dialog', { name: 'Chat' }).getByRole('log')
    await expect(guestChatLog).toContainText(guestCool)
    await expect(guestChatLog).not.toContainText('Guest 1')

    await hostPage.keyboard.press('t')
    const hostChatLog = hostPage.getByRole('dialog', { name: 'Chat' }).getByRole('log')
    await expect(hostChatLog).toContainText('gg from coolname', { timeout: 10000 })
    await expect(hostChatLog).toContainText(guestCool)
    await expect(hostChatLog).not.toContainText('Guest 1')
    await hostPage.getByLabel('Chat message').fill('nice shot')
    await hostPage.getByLabel('Chat message').press('Enter')
    await expect(guestChatLog).toContainText('nice shot', { timeout: 10000 })
    await expect(guestChatLog).toContainText('Martti')
    await guestPage.keyboard.press('Escape')

    // Turning off "Show players in game" cleanly falls back to "Guest 1 tagged Host" with no raw tokens.
    await guestPage.keyboard.press('Shift+Tab')
    await guestPage.getByLabel('Show players in game').uncheck()
    await guestPage.keyboard.press('Shift+Tab')
    await expect(guestPage.locator('canvas.hud')).toHaveAttribute('data-feed', 'Guest 1 tagged Host')
  } finally {
    await Promise.all([hostCtx.close(), guestCtx.close()])
    await seed.close()
  }
})

test('dropped Shift or Control keyup self-heals on next input without affecting remapped keys', async ({ page }) => {
  const { pin } = await setupHapsSandbox([page])
  await page.goto('/' + pin)
  const canvas = page.locator('canvas[data-sandbox]')
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  const input = await observeInput(page)
  const keysLo = () => input.evaluate((s) => s.lastKeysLo)

  // Simulate ShiftLeft keydown whose keyup is lost (e.g. window blur or OS shortcut).
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'ShiftLeft', key: 'Shift', shiftKey: true }))
  })
  await expect.poll(() => keysLo().then((k) => Boolean(k & (1 << 5)))).toBe(true)

  // Next gameplay key with shiftKey=false immediately reconciles Shift off while keeping KeyW active.
  await page.keyboard.down('KeyW')
  await expect.poll(() => keysLo().then((k) => ({ w: Boolean(k & 1), shift: Boolean(k & (1 << 5)) }))).toEqual({
    w: true,
    shift: false,
  })
  await page.keyboard.up('KeyW')

  // Whoever holds Shift keeps running after the window lost the focus for a moment, and after letting go of one of two.
  const held = () => keysLo().then((k) => ({ w: Boolean(k & 1), shift: Boolean(k & (1 << 5)) }))
  await page.keyboard.down('ShiftLeft')
  await page.keyboard.down('KeyW')
  await expect.poll(held).toEqual({ w: true, shift: true })
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await expect.poll(() => held().then((k) => k.shift)).toBe(false)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.keyboard.down('KeyW')
  await expect.poll(held).toEqual({ w: true, shift: true })
  await page.keyboard.down('ShiftRight')
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'ShiftRight', key: 'Shift', shiftKey: true }))
  })
  await page.mouse.move(300, 240)
  await expect.poll(held).toEqual({ w: true, shift: true })
  // An unlocked Shift+mousedown/mousemove must not poison a different mouse channel that omits shiftKey.
  await page.evaluate(() => {
    const c = document.querySelector('canvas[data-sandbox]')!
    c.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 300, clientY: 240, shiftKey: true, bubbles: true }))
  })
  await page.mouse.move(310, 245)
  await expect.poll(held).toEqual({ w: true, shift: true })
  await page.keyboard.up('ShiftRight')
  await page.keyboard.up('ShiftLeft')
  await page.keyboard.up('KeyW')
  await expect.poll(held).toEqual({ w: false, shift: false })

  // Simulate ControlLeft keydown with lost keyup; mousemove with ctrlKey=false clears it immediately.
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'ControlLeft', key: 'Control', ctrlKey: true }))
  })
  await expect.poll(() => keysLo().then((k) => Boolean(k & (1 << 6)))).toBe(true)
  await page.mouse.move(320, 260)
  await expect.poll(() => keysLo().then((k) => Boolean(k & (1 << 6)))).toBe(false)

  // Opening and closing Shift+Tab overlay never leaves Shift stuck in gameplay.
  await page.keyboard.press('Shift+Tab')
  await expect(page.getByTestId('iris-overlay-bar')).toBeVisible()
  await page.keyboard.press('Shift+Tab')
  await expect(page.getByTestId('iris-overlay-bar')).toBeHidden()
  await page.keyboard.down('KeyW')
  await expect.poll(() => keysLo().then((k) => ({ w: Boolean(k & 1), shift: Boolean(k & (1 << 5)) }))).toEqual({
    w: true,
    shift: false,
  })
  await page.keyboard.up('KeyW')
})

// Hand-assembled zero-import wasm-v1 multiplayer gameplay module:
// - Host sends a 2600-byte fragmented reliable burst (channel 7, markers 0xAB..0xCD) on NET_JOIN.
// - Guest validates the full reassembled burst, sets state bit 0, and sends unreliable KeyW input
//   frames (channel 9, marker 0x55) to the host while KeyW is held.
// - Host receives guest's unreliable movement packets, sets state bit 1, and increments movement counter.
// - Both render animated sky + HUD state indicator rect encoding stateBits (R), movement (G), and frame (B).
function buildMultiplayerGameplayWasm(): Uint8Array {
  const bytes: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]
  const uleb = (n: number) => {
    const out: number[] = []
    do {
      let b = n & 0x7f
      n >>>= 7
      if (n !== 0) b |= 0x80
      out.push(b)
    } while (n !== 0)
    return out
  }
  const sleb = (n: number) => {
    const out: number[] = []
    for (;;) {
      let b = n & 0x7f
      n >>= 7
      const done = (n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0)
      if (!done) b |= 0x80
      out.push(b)
      if (done) break
    }
    return out
  }
  const section = (id: number, body: number[]) => bytes.push(id, ...uleb(body.length), ...body)
  const str = (s: string) => [s.length, ...Array.from(s, (c) => c.charCodeAt(0))]
  const i32Const = (v: number) => [0x41, ...sleb(v)]
  const i32Load = (offset: number) => [0x28, 2, ...uleb(offset)]
  const i32Load8U = (offset: number) => [0x2d, 0, ...uleb(offset)]
  const i32Load16U = (offset: number) => [0x2f, 1, ...uleb(offset)]
  const i32Store = (offset: number) => [0x36, 2, ...uleb(offset)]
  const i32Store8 = (offset: number) => [0x3a, 0, ...uleb(offset)]
  const i32Store16 = (offset: number) => [0x3b, 1, ...uleb(offset)]

  // Types: 0 = (i32, i32) -> i32; 1 = (f32) -> i32; 2 = () -> i32; 3 = (i32) -> i32
  section(1, [
    4,
    0x60, 2, 0x7f, 0x7f, 1, 0x7f,
    0x60, 1, 0x7d, 1, 0x7f,
    0x60, 0, 1, 0x7f,
    0x60, 1, 0x7f, 1, 0x7f,
  ])
  section(3, [4, 0, 1, 2, 3])
  section(5, [1, 1, 4, 8])
  section(7, [
    5,
    ...str('memory'), 2, 0,
    ...str('init'), 0, 0,
    ...str('step'), 0, 1,
    ...str('write_save'), 0, 2,
    ...str('load_save'), 0, 3,
  ])

  const initCode: number[] = [
    0,
    // mem[16] = role, mem[20] = stateBits = 0, mem[24] = frame = 0, mem[28] = moveCount = 0
    ...i32Const(16), 0x20, 1, ...i32Store(0),
    ...i32Const(20), ...i32Const(0), ...i32Store(0),
    ...i32Const(24), ...i32Const(0), ...i32Store(0),
    ...i32Const(28), ...i32Const(0), ...i32Store(0),
    // AbiHeader at 64
    ...i32Const(64), ...i32Const(0x5741534d), ...i32Store(0),
    ...i32Const(64), ...i32Const(1), ...i32Store(4),
    ...i32Const(64), ...i32Const(256), ...i32Store(8),
    ...i32Const(64), ...i32Const(512), ...i32Store(12),
    ...i32Const(64), ...i32Const(1024), ...i32Store(40),
    ...i32Const(64), ...i32Const(4096), ...i32Store(56),
    ...i32Const(64), ...i32Const(8192), ...i32Store(60),
    ...i32Const(64), ...i32Const(16384), ...i32Store(68),
    ...i32Const(64), ...i32Const(8192), ...i32Store(72),
    ...i32Const(64), ...i32Const(32768), ...i32Store(80),
    ...i32Const(64), ...i32Const(1024), ...i32Store(84),
    // Scene sky flags
    ...i32Const(512), ...i32Const(2), ...i32Store(76),
    ...i32Const(512), ...i32Const(0xffcc6622 | 0), ...i32Store(100),
    ...i32Const(512), ...i32Const(0xffffcc99 | 0), ...i32Store(104),
    ...i32Const(64),
    0x0b,
  ]

  // Locals in step(dt):
  // 1: role (i32), 2: off (i32), 3: netInLen (i32), 4: peerId (i32), 5: kind (i32),
  // 6: chan (i32), 7: plen (i32), 8: outLen (i32), 9: frame (i32)
  const stepCode: number[] = [
    1, 9, 0x7f,
    // frame = mem[24] + 1; mem[24] = frame
    ...i32Const(24), ...i32Load(0), ...i32Const(1), 0x6a, 0x22, 9,
    ...i32Const(24), 0x20, 9, ...i32Store(0), 0x1a,
    // role = InputState.netRole (256+64)
    ...i32Const(256), ...i32Load(64), 0x21, 1,
    // outLen = 0; netInLen = header.net_in_len (64+64); off = 0
    ...i32Const(0), 0x21, 8,
    ...i32Const(64), ...i32Load(64), 0x21, 3,
    ...i32Const(0), 0x21, 2,
    // loop over net_in frames
    0x02, 0x40, // block
      0x03, 0x40, // loop
        // if off + 8 > netInLen break
        0x20, 2, ...i32Const(8), 0x6a, 0x20, 3, 0x4b, // i32.gt_u
        0x0d, 1, // br_if 1 (break block)
        // base = 4096 + off
        ...i32Const(4096), 0x20, 2, 0x6a, ...i32Load16U(0), 0x21, 4, // peerId
        ...i32Const(4096), 0x20, 2, 0x6a, ...i32Load8U(2), 0x21, 5, // kind
        ...i32Const(4096), 0x20, 2, 0x6a, ...i32Load8U(3), 0x21, 6, // chan
        ...i32Const(4096), 0x20, 2, 0x6a, ...i32Load16U(4), 0x21, 7, // plen

        // Host on NET_JOIN (role == 1 && kind == 1): emit 2600-byte reliable burst (channel 7, 0xAB..0xCD)
        0x20, 1, ...i32Const(1), 0x46, // role == 1
        0x20, 5, ...i32Const(1), 0x46, // kind == 1
        0x71, // and
        0x04, 0x40, // if
          ...i32Const(16384), 0x20, 4, ...i32Store16(0), // target = peerId
          ...i32Const(16384), ...i32Const(1), ...i32Store8(2), // reliable = 1
          ...i32Const(16384), ...i32Const(7), ...i32Store8(3), // channel = 7
          ...i32Const(16384), ...i32Const(2600), ...i32Store16(4), // len = 2600
          ...i32Const(16384), ...i32Const(0), ...i32Store16(6), // reserved
          ...i32Const(16384), ...i32Const(0xab), ...i32Store8(8), // payload[0] = 0xAB
          ...i32Const(16384), ...i32Const(0xcd), ...i32Store8(2607), // payload[2599] = 0xCD
          ...i32Const(2608), 0x21, 8, // outLen = 2608
        0x0b,

        // Guest on NET_DATA (role == 2 && kind == 0 && chan == 7 && plen == 2600): verify 0xAB and 0xCD
        0x20, 1, ...i32Const(2), 0x46,
        0x20, 5, ...i32Const(0), 0x46, 0x71,
        0x20, 6, ...i32Const(7), 0x46, 0x71,
        0x20, 7, ...i32Const(2600), 0x46, 0x71,
        0x04, 0x40,
          ...i32Const(4096), 0x20, 2, 0x6a, ...i32Load8U(8), ...i32Const(0xab), 0x46,
          ...i32Const(4096), 0x20, 2, 0x6a, ...i32Load8U(2607), ...i32Const(0xcd), 0x46,
          0x71,
          0x04, 0x40,
            ...i32Const(20), ...i32Const(20), ...i32Load(0), ...i32Const(1), 0x72, ...i32Store(0),
          0x0b,
        0x0b,

        // Host on NET_DATA (role == 1 && kind == 0 && chan == 9 && plen == 4 && payload[0] == 0x55)
        0x20, 1, ...i32Const(1), 0x46,
        0x20, 5, ...i32Const(0), 0x46, 0x71,
        0x20, 6, ...i32Const(9), 0x46, 0x71,
        0x20, 7, ...i32Const(4), 0x46, 0x71,
        0x04, 0x40,
          ...i32Const(4096), 0x20, 2, 0x6a, ...i32Load8U(8), ...i32Const(0x55), 0x46,
          0x04, 0x40,
            ...i32Const(20), ...i32Const(20), ...i32Load(0), ...i32Const(2), 0x72, ...i32Store(0),
            ...i32Const(28), ...i32Const(28), ...i32Load(0), ...i32Const(1), 0x6a, ...i32Store(0),
          0x0b,
        0x0b,

        // off += (8 + plen + 3) & ~3
        0x20, 2, ...i32Const(11), 0x20, 7, 0x6a, ...i32Const(-4), 0x71, 0x6a, 0x21, 2,
        0x0c, 0, // br 0 (continue loop)
      0x0b,
    0x0b,

    // Guest: when stateBits & 1 && KeyW held (keysLo & 1), mark local move (bit 2), bump moveCount, send unreliable pkt
    0x20, 1, ...i32Const(2), 0x46,
    ...i32Const(20), ...i32Load(0), ...i32Const(1), 0x71, 0x71,
    ...i32Const(256), ...i32Load(16), ...i32Const(1), 0x71, 0x71,
    0x04, 0x40,
      ...i32Const(20), ...i32Const(20), ...i32Load(0), ...i32Const(4), 0x72, ...i32Store(0),
      ...i32Const(28), ...i32Const(28), ...i32Load(0), ...i32Const(1), 0x6a, ...i32Store(0),
      0x20, 8, ...i32Const(0), 0x46,
      0x04, 0x40,
        ...i32Const(16384), ...i32Const(0), ...i32Store16(0), // target = host (0)
        ...i32Const(16384), ...i32Const(0), ...i32Store8(2), // reliable = 0
        ...i32Const(16384), ...i32Const(9), ...i32Store8(3), // channel = 9
        ...i32Const(16384), ...i32Const(4), ...i32Store16(4), // len = 4
        ...i32Const(16384), ...i32Const(0), ...i32Store16(6), // reserved
        ...i32Const(16384), ...i32Const(0x55), ...i32Store8(8), // payload[0] = 0x55
        ...i32Const(12), 0x21, 8,
      0x0b,
    0x0b,

    // header.net_out_len = outLen
    ...i32Const(64), 0x20, 8, ...i32Store(76),

    // Animate sky gradient smoothly with frame
    ...i32Const(512),
    ...i32Const(0xff990000 | 0),
    0x20, 9, ...i32Const(0xff), 0x71, ...i32Const(8), 0x74, 0x72,
    ...i32Const(0x33), 0x72,
    ...i32Store(100),

    // HUD_RECT at (20, 120, 140, 40) encoding:
    // R = 0x20 + ((stateBits & 7) << 5)
    // G = 0x40 + ((moveCount & 0x3f) << 1)
    // B = 0x40 + (frame & 0x7f)
    // A = 0xff
    ...i32Const(1024), ...i32Const(1), ...i32Store(0),
    ...i32Const(1024), ...i32Const(0x41a00000), ...i32Store(4), // x = 20
    ...i32Const(1024), ...i32Const(0x42f00000), ...i32Store(8), // y = 120
    ...i32Const(1024), ...i32Const(0x430c0000), ...i32Store(12), // w = 140
    ...i32Const(1024), ...i32Const(0x42200000), ...i32Store(16), // h = 40
    ...i32Const(1024),
    ...i32Const(0xff000000 | 0),
    // R
    ...i32Const(0x20),
    ...i32Const(20), ...i32Load(0), ...i32Const(7), 0x71, ...i32Const(5), 0x74,
    0x6a, 0x72,
    // G << 8
    ...i32Const(0x40),
    ...i32Const(28), ...i32Load(0), ...i32Const(0x3f), 0x71, ...i32Const(1), 0x74,
    0x6a, ...i32Const(8), 0x74, 0x72,
    // B << 16
    ...i32Const(0x40),
    0x20, 9, ...i32Const(0x7f), 0x71,
    0x6a, ...i32Const(16), 0x74, 0x72,
    ...i32Store(20),
    ...i32Const(64), ...i32Const(24), ...i32Store(44),

    ...i32Const(1),
    0x0b,
  ]

  const writeSaveCode: number[] = [0, ...i32Const(0), 0x0b]
  const loadSaveCode: number[] = [0, ...i32Const(1), 0x0b]
  section(10, [
    4,
    ...uleb(initCode.length), ...initCode,
    ...uleb(stepCode.length), ...stepCode,
    ...uleb(writeSaveCode.length), ...writeSaveCode,
    ...uleb(loadSaveCode.length), ...loadSaveCode,
  ])
  return new Uint8Array(bytes)
}

test('multiplayer WASM gameplay renders live pixels, exchanges fragmented reliable bursts and unreliable state updates across host and guest', async ({
  browser,
  baseURL,
}) => {
  const seed = await startLocalFipsWebSocketSeed()
  const key = generateSecretKey()
  const manifest = {
    engine: 'wasm-v1',
    title: 'Arena Net',
    controls: [{ action: 'Move forward', key: 'KeyW' }],
    objective: 'Verify fragmented reliable join burst and live gameplay input loop.',
    multiplayer: true,
    assets: [],
  }
  const files = {
    'game.json': json(manifest),
    'game.wasm': buildMultiplayerGameplayWasm(),
  }
  const { blocks, release, put } = await catalog(files)
  const pkg = release.package
  const created_at = Math.floor(Date.now() / 1000)
  const releaseEvent = finalizeEvent(
    {
      kind: 30078,
      created_at,
      tags: [['d', `haps/release/${pkg.name}/1.0.0/iris-game-v1`]],
      content: JSON.stringify(release),
    },
    key,
  )
  const cid = await put(json(releaseEvent))
  const { payload, store } = await upload(blocks)
  const head = finalizeEvent(
    {
      kind: 32267,
      created_at,
      tags: [
        ['d', pkg.name],
        ['name', 'Arena Net'],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload,
        description: 'Multiplayer gameplay loop E2E fixture.',
        card: cid,
        releases: [{ id: releaseEvent.id, cid, target: pkg.target, version: pkg.version }],
      }),
    },
    key,
  )
  const pin = gameQuery({ author: releaseEvent.pubkey, name: pkg.name })

  const hostCtx = await browser.newContext()
  const guestCtx = await browser.newContext()
  try {
    const wire = async (page: Page) => {
      page.on('pageerror', (err) => {
        throw err
      })
      await page.routeWebSocket('**/*', (ws) => {
        const url = new URL(ws.url()).href
        if (url === 'wss://fips1.iris.to/fips') return void bridgeFipsSeed(ws, seed.url)
        if (new URL(url).pathname === '/fips') return void ws.close()
        ws.onMessage((message) => {
          const [type, id] = JSON.parse(String(message))
          if (type !== 'REQ') return
          ws.send(JSON.stringify(['EVENT', id, head]))
          ws.send(JSON.stringify(['EOSE', id]))
        })
      })
      await page.route(/^https:/, async (r) => {
        const hex = r.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
        if (!hex) return r.abort()
        const bytes =
          blocks.get('blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4)) ??
          (await store.get(fromHex(hex)))
        if (!bytes) return r.abort()
        return r.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
      })
    }

    const hostPage = await hostCtx.newPage()
    const guestPage = await guestCtx.newPage()
    await Promise.all([wire(hostPage), wire(guestPage)])

    const readHudState = (page: Page) =>
      page.locator('canvas.hud').evaluate((el: HTMLCanvasElement) => {
        const ctx = el.getContext('2d')!
        const dpr = window.devicePixelRatio || 1
        const px = ctx.getImageData(Math.round(50 * dpr), Math.round(140 * dpr), 1, 1).data
        return { r: px[0], g: px[1], b: px[2], a: px[3] }
      })

    await hostPage.goto(baseURL! + '/' + pin)
    const hostCanvas = hostPage.locator('canvas[data-sandbox]')
    await expect(hostCanvas).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })

    // Verify live rendering on host before hosting.
    const hostPx0 = await readHudState(hostPage)
    expect(hostPx0.a).toBe(255)
    expect(hostPx0.r).toBe(0x20)
    await expect.poll(async () => (await readHudState(hostPage)).b).not.toBe(hostPx0.b)

    await hostPage.keyboard.press('Shift+Tab')
    await hostPage.getByRole('button', { name: 'Multiplayer' }).click()
    const mp = hostPage.getByRole('dialog', { name: 'Multiplayer' })
    await mp.getByRole('button', { name: 'Host online', exact: true }).click()
    const inviteInput = mp.getByLabel('Invite link')
    await expect(inviteInput).toHaveValue(/[&#?]join=[A-Za-z0-9_-]{76}$/, { timeout: 15_000 })
    const inviteUrl = await inviteInput.inputValue()
    await mp.getByRole('button', { name: 'Close' }).click()

    await guestPage.goto(inviteUrl)
    const guestCanvas = guestPage.locator('canvas[data-sandbox]')
    await expect(guestCanvas).toHaveAttribute('data-state', 'ready', { timeout: 20_000 })
    await expect(guestCanvas).toHaveAttribute('data-net', 'connected', { timeout: 15_000 })
    await expect(hostCanvas).toHaveAttribute('data-peers', '1', { timeout: 15_000 })

    // Guest must receive and validate the entire 2600-byte fragmented reliable burst (stateBits |= 1 -> R = 0x40).
    await expect.poll(async () => (await readHudState(guestPage)).r, { timeout: 10_000 }).toBe(0x40)

    // Holding KeyW on guest renders local movement (stateBits |= 4 -> R = 0xC0) and delivers unreliable input to host (stateBits |= 2 -> R = 0x60).
    await guestPage.keyboard.down('KeyW')
    await expect.poll(async () => (await readHudState(guestPage)).r, { timeout: 10_000 }).toBe(0xc0)
    await expect.poll(async () => (await readHudState(hostPage)).r, { timeout: 10_000 }).toBe(0x60)
    await expect.poll(async () => (await readHudState(hostPage)).g, { timeout: 10_000 }).toBeGreaterThan(0x44)
    await guestPage.keyboard.up('KeyW')

    // Confirm both players remain smoothly advancing frames and stay connected after active gameplay.
    const hostFrames = Number(await hostCanvas.getAttribute('data-frames'))
    const guestFrames = Number(await guestCanvas.getAttribute('data-frames'))
    await expect.poll(async () => Number(await hostCanvas.getAttribute('data-frames'))).toBeGreaterThan(hostFrames + 10)
    await expect
      .poll(async () => Number(await guestCanvas.getAttribute('data-frames')))
      .toBeGreaterThan(guestFrames + 10)
    await expect(guestCanvas).toHaveAttribute('data-net', 'connected')
    await expect(hostCanvas).toHaveAttribute('data-peers', '1')

    // Closing the guest must cleanly deliver NET_LEAVE to the host and keep the host rendering smoothly.
    await guestPage.close()
    await expect(hostCanvas).toHaveAttribute('data-peers', '0', { timeout: 15_000 })
    const hostFramesAfterLeave = Number(await hostCanvas.getAttribute('data-frames'))
    await expect
      .poll(async () => Number(await hostCanvas.getAttribute('data-frames')))
      .toBeGreaterThan(hostFramesAfterLeave + 5)
  } finally {
    await Promise.all([hostCtx.close(), guestCtx.close()])
    await seed.close()
  }
})

/**
 * Minimal wasm-v1 multiplayer module exercising the fast TEX_INDEXED fullscreen screen-quad path:
 * - Asserts InputState.flags includes INPUT_TEX_INDEXED (128)
 * - Uploads a 6-vertex fullscreen screen quad (meshId=1, texId=1, MESH_UNLIT) once
 * - Uploads a 4x4 TEX_NEAREST|TEX_INDEXED (flags=9) palette-indexed framebuffer every frame
 *   whose palette[1] color transitions across live FIPS multiplayer states:
 *     solo/waiting -> red (220, 40, 40)
 *     peer joined / reliable welcome received -> green (40, 210, 80)
 *     live guest input received -> blue (45, 110, 235)
 *     peer left (NET_LEAVE) -> amber (230, 175, 40)
 */
function buildIndexedScreenQuadMultiplayerWasm(skinned = false): Uint8Array {
  const bytes: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]
  const uleb = (n: number) => {
    const out: number[] = []
    let v = n >>> 0
    do {
      let b = v & 0x7f
      v >>>= 7
      if (v) b |= 0x80
      out.push(b)
    } while (v)
    return out
  }
  const sleb = (n: number) => {
    const out: number[] = []
    let v = n | 0
    while (true) {
      const b = v & 0x7f
      v >>= 7
      const done = (v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)
      out.push(done ? b : b | 0x80)
      if (done) break
    }
    return out
  }
  const section = (id: number, body: number[]) => bytes.push(id, ...uleb(body.length), ...body)
  const str = (s: string) => [s.length, ...Array.from(s, (c) => c.charCodeAt(0))]
  const i32Const = (n: number) => [0x41, ...sleb(n)]
  const i32Load = (offset: number) => [0x28, 2, ...uleb(offset)]
  const i32Load8U = (offset: number) => [0x2d, 0, ...uleb(offset)]
  const i32Load16U = (offset: number) => [0x2f, 1, ...uleb(offset)]
  const i32Store = (offset: number) => [0x36, 2, ...uleb(offset)]
  const i32Store8 = (offset: number) => [0x3a, 0, ...uleb(offset)]
  const i32Store16 = (offset: number) => [0x3b, 1, ...uleb(offset)]

  // Prebuilt 6-vertex fullscreen screen quad matching renderer.ts isScreenQuad() at mem[2048] (216 bytes)
  const stride = skinned ? 44 : 36
  const quadBuf = new ArrayBuffer(6 * stride)
  const qf = new Float32Array(quadBuf)
  const qu = new Uint8Array(quadBuf)
  const corners: [number, number][] = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, -1],
    [1, 1],
    [-1, 1],
  ]
  for (let i = 0; i < 6; i++) {
    const [x, y] = corners[i]
    const foff = i * stride / 4
    qf[foff] = x
    qf[foff + 1] = y
    qf[foff + 2] = 0
    qf[foff + 3] = 0
    qf[foff + 4] = 0
    qf[foff + 5] = 1
    qf[foff + 6] = (x + 1) / 2
    qf[foff + 7] = (1 - y) / 2
    const boff = i * stride + 32
    if (skinned) qu[boff + 8] = 255 // fully weighted to bone 0
    qu[boff] = 255
    qu[boff + 1] = 255
    qu[boff + 2] = 255
    qu[boff + 3] = 255
  }
  // Identity 4x4 matrix (64 bytes) for Scene draw op at mem[2304]
  const idMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
  // 4x4 indexed pixel buffer (16 bytes of index=1) at mem[2400] (loaded right after palette at mem[2560+1024])
  const idxPixels = new Uint8Array(16).fill(1)

  // Types: 0=(i32,i32)->i32, 1=(f32)->i32, 2=()->i32, 3=(i32)->i32
  section(1, [
    4,
    0x60, 2, 0x7f, 0x7f, 1, 0x7f,
    0x60, 1, 0x7d, 1, 0x7f,
    0x60, 0, 1, 0x7f,
    0x60, 1, 0x7f, 1, 0x7f,
  ])
  section(3, [4, 0, 1, 2, 3])
  section(5, [1, 1, 4, 8])
  section(7, [
    5,
    ...str('memory'), 2, 0,
    ...str('init'), 0, 0,
    ...str('step'), 0, 1,
    ...str('write_save'), 0, 2,
    ...str('load_save'), 0, 3,
  ])

  // Memory layout:
  //   16: meshUploaded (i32)
  //   20: phase (0=red, 1=green, 2=blue, 3=amber)
  //   64: AbiHeader (128B)
  //  256: InputState (128B)
  //  512: SceneData (120B)
  //  640: DrawOp (80B: meshId, texId, flags, tint, 16-float model matrix at 656)
  // 1024: mesh_ops (24B)
  // 1088: tex_ops (16B)
  // 2048: quad vertices (216B)
  // 2560: indexed texture payload (1024B palette + 16B indices)
  // 4096: net_in (8192B)
  // 16384: net_out (8192B)
  // 32768: save (1024B)
  const initCode: number[] = [
    0,
    ...i32Const(16), ...i32Const(0), ...i32Store(0),
    ...i32Const(20), ...i32Const(0), ...i32Store(0),
    // AbiHeader at 64 (exact offsets from abi.ts readHeader)
    ...i32Const(64), ...i32Const(0x5741534d), ...i32Store(0),
    ...i32Const(64), ...i32Const(1), ...i32Store(4),
    ...i32Const(64), ...i32Const(256), ...i32Store(8), // input_ptr
    ...i32Const(64), ...i32Const(512), ...i32Store(12), // scene_ptr
    ...i32Const(64), ...i32Const(1024), ...i32Store(16), // mesh_ops_ptr
    ...i32Const(64), ...i32Const(1088), ...i32Store(24), // tex_ops_ptr
    ...i32Const(64), ...i32Const(640), ...i32Store(32), // draws_ptr
    ...i32Const(64), ...i32Const(1), ...i32Store(36), // draws_count = 1
    ...i32Const(64), ...i32Const(4096), ...i32Store(56), // net_in_ptr
    ...i32Const(64), ...i32Const(8192), ...i32Store(60), // net_in_cap
    ...i32Const(64), ...i32Const(16384), ...i32Store(68), // net_out_ptr
    ...i32Const(64), ...i32Const(8192), ...i32Store(72), // net_out_cap
    ...i32Const(64), ...i32Const(32768), ...i32Store(80), // save_ptr
    ...i32Const(64), ...i32Const(1024), ...i32Store(84), // save_cap
    // Mesh upload op at 1024 (28 bytes): op=1, texId=1, meshId=1, flags=4 (MESH_UNLIT), vertPtr=2048, vertCount=6, idxPtr=0, idxCount=0
    ...i32Const(1024), ...i32Const(1), ...i32Store16(0),
    ...i32Const(1024), ...i32Const(1), ...i32Store16(2),
    ...i32Const(1024), ...i32Const(1), ...i32Store(4),
    ...i32Const(1024), ...i32Const(skinned ? 4 | 32 : 4), ...i32Store(8),
    ...i32Const(1024), ...i32Const(2048), ...i32Store(12),
    ...i32Const(1024), ...i32Const(6), ...i32Store(16),
    ...i32Const(1024), ...i32Const(0), ...i32Store(20),
    ...i32Const(1024), ...i32Const(0), ...i32Store(24),
    // Tex upload op at 1088 (16 bytes): op=1, texId=1, w=4, h=4, flags=9 (TEX_NEAREST|TEX_INDEXED), dataPtr=2560
    ...i32Const(1088), ...i32Const(1), ...i32Store16(0),
    ...i32Const(1088), ...i32Const(1), ...i32Store16(2),
    ...i32Const(1088), ...i32Const(4), ...i32Store16(4),
    ...i32Const(1088), ...i32Const(4), ...i32Store16(6),
    ...i32Const(1088), ...i32Const(9), ...i32Store(8),
    ...i32Const(1088), ...i32Const(2560), ...i32Store(12),
    // DrawItem at 640 (80 bytes): meshId=1 (u32), dFlags=2 (DRAW_UNLIT), tint=0xffffffff, texOverride=1, model=identity (at 656..719)
    ...i32Const(640), ...i32Const(1), ...i32Store(0),
    ...i32Const(640), ...i32Const(2), ...i32Store(4),
    ...i32Const(640), ...i32Const(0xffffffff | 0), ...i32Store(8),
    ...i32Const(640), ...i32Const(1), ...i32Store(12),
    ...i32Const(64),
    0x0b,
  ]

  // Locals: 1=role, 2=off, 3=netInLen, 4=peerId, 5=kind, 6=chan, 7=plen, 8=outLen, 9=palColor
  const stepCode: number[] = [
    1, 9, 0x7f,
    // Upload fullscreen quad mesh once
    ...i32Const(16), ...i32Load(0), 0x45, // eqz
    0x04, 0x40,
      ...i32Const(16), ...i32Const(1), ...i32Store(0),
      ...i32Const(64), ...i32Const(28), ...i32Store(20), // mesh_ops_len = 28
    0x05,
      ...i32Const(64), ...i32Const(0), ...i32Store(20),
    0x0b,

    // role = InputState.netRole
    ...i32Const(256), ...i32Load(64), 0x21, 1,
    ...i32Const(0), 0x21, 8,
    ...i32Const(64), ...i32Load(64), 0x21, 3,
    ...i32Const(0), 0x21, 2,
    0x02, 0x40,
      0x03, 0x40,
        0x20, 2, ...i32Const(8), 0x6a, 0x20, 3, 0x4b,
        0x0d, 1,
        ...i32Const(4096), 0x20, 2, 0x6a, ...i32Load16U(0), 0x21, 4,
        ...i32Const(4096), 0x20, 2, 0x6a, ...i32Load8U(2), 0x21, 5,
        ...i32Const(4096), 0x20, 2, 0x6a, ...i32Load8U(3), 0x21, 6,
        ...i32Const(4096), 0x20, 2, 0x6a, ...i32Load16U(4), 0x21, 7,

        // Host on NET_JOIN (role == 1 && kind == 1): phase = 1 (green), send reliable hello chan=3
        0x20, 1, ...i32Const(1), 0x46,
        0x20, 5, ...i32Const(1), 0x46, 0x71,
        0x04, 0x40,
          ...i32Const(20), ...i32Const(1), ...i32Store(0),
          ...i32Const(16384), 0x20, 4, ...i32Store16(0),
          ...i32Const(16384), ...i32Const(1), ...i32Store8(2),
          ...i32Const(16384), ...i32Const(3), ...i32Store8(3),
          ...i32Const(16384), ...i32Const(4), ...i32Store16(4),
          ...i32Const(16384), ...i32Const(0), ...i32Store16(6),
          ...i32Const(16384), ...i32Const(0x77), ...i32Store8(8),
          ...i32Const(12), 0x21, 8,
        0x0b,

        // Host on NET_LEAVE (role == 1 && kind == 2): phase = 3 (amber)
        0x20, 1, ...i32Const(1), 0x46,
        0x20, 5, ...i32Const(2), 0x46, 0x71,
        0x04, 0x40,
          ...i32Const(20), ...i32Const(3), ...i32Store(0),
        0x0b,

        // Guest on reliable hello (role == 2 && kind == 0 && chan == 3): phase = 1 (green)
        0x20, 1, ...i32Const(2), 0x46,
        0x20, 5, ...i32Const(0), 0x46, 0x71,
        0x20, 6, ...i32Const(3), 0x46, 0x71,
        0x04, 0x40,
          ...i32Const(20), ...i32Const(1), ...i32Store(0),
        0x0b,

        // Host on guest unreliable ping (role == 1 && kind == 0 && chan == 9): phase = 2 (blue)
        0x20, 1, ...i32Const(1), 0x46,
        0x20, 5, ...i32Const(0), 0x46, 0x71,
        0x20, 6, ...i32Const(9), 0x46, 0x71,
        0x04, 0x40,
          ...i32Const(20), ...i32Const(2), ...i32Store(0),
        0x0b,

        0x20, 2, ...i32Const(11), 0x20, 7, 0x6a, ...i32Const(-4), 0x71, 0x6a, 0x21, 2,
        0x0c, 0,
      0x0b,
    0x0b,

    // Guest holding KeyW after welcome: phase = 2 (blue), send unreliable packet on chan=9
    0x20, 1, ...i32Const(2), 0x46,
    ...i32Const(20), ...i32Load(0), ...i32Const(1), 0x4e, 0x71, // phase >= 1
    ...i32Const(256), ...i32Load(16), ...i32Const(1), 0x71, 0x71, // KeyW held
    0x04, 0x40,
      ...i32Const(20), ...i32Const(2), ...i32Store(0),
      0x20, 8, ...i32Const(0), 0x46,
      0x04, 0x40,
        ...i32Const(16384), ...i32Const(0), ...i32Store16(0),
        ...i32Const(16384), ...i32Const(0), ...i32Store8(2),
        ...i32Const(16384), ...i32Const(9), ...i32Store8(3),
        ...i32Const(16384), ...i32Const(4), ...i32Store16(4),
        ...i32Const(16384), ...i32Const(0), ...i32Store16(6),
        ...i32Const(16384), ...i32Const(0x99), ...i32Store8(8),
        ...i32Const(12), 0x21, 8,
      0x0b,
    0x0b,

    ...i32Const(64), 0x20, 8, ...i32Store(76), // header.net_out_len

    // Pick RGBA (little-endian u32) for palette[1] only if INPUT_TEX_INDEXED (128) is advertised!
    // Default (if missing INPUT_TEX_INDEXED): magenta (255, 0, 255) so test fails loudly.
    ...i32Const(0xffff00ff | 0), 0x21, 9,
    ...i32Const(256), ...i32Load(12), ...i32Const(128), 0x71,
    0x04, 0x40,
      // phase 0 -> red (220, 40, 40)
      ...i32Const(0xff2828dc | 0), 0x21, 9,
      // phase 1 -> green (40, 210, 80)
      ...i32Const(20), ...i32Load(0), ...i32Const(1), 0x46,
      0x04, 0x40, ...i32Const(0xff50d228 | 0), 0x21, 9, 0x0b,
      // phase 2 -> blue (45, 110, 235)
      ...i32Const(20), ...i32Load(0), ...i32Const(2), 0x46,
      0x04, 0x40, ...i32Const(0xffeb6e2d | 0), 0x21, 9, 0x0b,
      // phase 3 -> amber (230, 175, 40)
      ...i32Const(20), ...i32Load(0), ...i32Const(3), 0x46,
      0x04, 0x40, ...i32Const(0xff28afe6 | 0), 0x21, 9, 0x0b,
    0x0b,
    ...i32Const(2560), 0x20, 9, ...i32Store(4), // palette[1] = palColor
    ...i32Const(64), ...i32Const(16), ...i32Store(28), // header.tex_ops_len = 16
    ...i32Const(64), ...i32Const(1), ...i32Store(36), // header.draws_count = 1
    ...i32Const(1),
    0x0b,
  ]

  const writeSaveCode: number[] = [0, ...i32Const(0), 0x0b]
  const loadSaveCode: number[] = [0, ...i32Const(1), 0x0b]
  section(10, [
    4,
    ...uleb(initCode.length), ...initCode,
    ...uleb(stepCode.length), ...stepCode,
    ...uleb(writeSaveCode.length), ...writeSaveCode,
    ...uleb(loadSaveCode.length), ...loadSaveCode,
  ])
  // The bone shifts the quad one unit right. Only the right half should be red.
  const pose = idMat.slice()
  pose[12] = 1
  const sceneTail = (offset: number, value: number) => [
    0, ...i32Const(512 + offset), 0x0b, 4, ...new Uint8Array(new Uint32Array([value]).buffer),
  ]
  section(11, [
    skinned ? 8 : 4,
    ...(skinned ? [
      ...sceneTail(76, 256 | 512), ...sceneTail(120, 40000), ...sceneTail(124, 32 + 64),
      0, ...i32Const(40032), 0x0b, 64, ...new Uint8Array(pose.buffer),
    ] : []),
    0, ...i32Const(512), 0x0b, ...uleb(idMat.byteLength), ...Array.from(new Uint8Array(idMat.buffer)),
    0, ...i32Const(656), 0x0b, ...uleb(idMat.byteLength), ...Array.from(new Uint8Array(idMat.buffer)),
    0, ...i32Const(2048), 0x0b, ...uleb(quadBuf.byteLength), ...Array.from(new Uint8Array(quadBuf)),
    0, ...i32Const(2560 + 1024), 0x0b, ...uleb(idxPixels.length), ...Array.from(idxPixels),
  ])
  if (skinned) section(0, [...str('iris.gpu.v1'), ...new TextEncoder().encode(JSON.stringify({
    world: 'fn w() {}', lens: 'fn l() {}', skinning: true, uniformBytes: 16, lights: true, lightsBytes: 16,
  }))])
  return new Uint8Array(bytes)
}

test('without navigator.gpu WebGL still poses the mesh and reports the fallback', async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(Navigator.prototype, 'gpu')
    const draw = WebGL2RenderingContext.prototype.drawArrays
    WebGL2RenderingContext.prototype.drawArrays = function (mode, first, count) {
      draw.call(this, mode, first, count)
      if (count !== 6 || !(this.canvas instanceof HTMLCanvasElement) || this.canvas.dataset.pose) return
      const red = (x: number) => {
        const pixel = new Uint8Array(4)
        this.readPixels(this.drawingBufferWidth * x, this.drawingBufferHeight / 2, 1, 1, this.RGBA, this.UNSIGNED_BYTE, pixel)
        return pixel[0]
      }
      this.canvas.dataset.pose = [red(0.25), red(0.75)].join(',')
    }
  })
  const { pin } = await setupHapsSandbox([page], undefined, false, false, 4, buildIndexedScreenQuadMultiplayerWasm(true))
  await page.goto('/' + pin)
  expect(await page.evaluate(() => 'gpu' in navigator)).toBe(false)
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-pose', '0,220')
  await page.keyboard.press('Shift+Tab')
  await expect(page.getByTestId('overlay-renderer')).toHaveText('WebGL · WebGPU unavailable')
})

test('multiplayer TEX_INDEXED screen-quad renders live palette updates across FIPS join, gameplay, and peer leave', async ({
  browser,
  baseURL,
}) => {
  const seed = await startLocalFipsWebSocketSeed()
  const key = generateSecretKey()
  const manifest = {
    engine: 'wasm-v1',
    title: 'Indexed Arena',
    controls: [{ action: 'Ping host', key: 'KeyW' }],
    objective: 'Verify TEX_INDEXED fullscreen screen-quad rendering across live FIPS multiplayer lifecycle.',
    multiplayer: true,
    assets: [],
  }
  const files = {
    'game.json': json(manifest),
    'game.wasm': buildIndexedScreenQuadMultiplayerWasm(),
  }
  const { blocks, release, put } = await catalog(files)
  const pkg = release.package
  const created_at = Math.floor(Date.now() / 1000)
  const releaseEvent = finalizeEvent(
    {
      kind: 30078,
      created_at,
      tags: [['d', `haps/release/${pkg.name}/1.0.0/iris-game-v1`]],
      content: JSON.stringify(release),
    },
    key,
  )
  const cid = await put(json(releaseEvent))
  const { payload, store } = await upload(blocks)
  const head = finalizeEvent(
    {
      kind: 32267,
      created_at,
      tags: [
        ['d', pkg.name],
        ['name', 'Indexed Arena'],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload,
        description: 'TEX_INDEXED screen-quad multiplayer test.',
        card: cid,
        releases: [{ id: releaseEvent.id, cid, target: pkg.target, version: pkg.version }],
      }),
    },
    key,
  )
  const pin = gameQuery({ author: releaseEvent.pubkey, name: pkg.name })

  const hostCtx = await browser.newContext()
  const guestCtx = await browser.newContext()
  try {
    const wire = async (page: Page) => {
      page.on('pageerror', (err) => {
        throw err
      })
      await page.routeWebSocket('**/*', (ws) => {
        const url = new URL(ws.url()).href
        if (url === 'wss://fips1.iris.to/fips') return void bridgeFipsSeed(ws, seed.url)
        if (new URL(url).pathname === '/fips') return void ws.close()
        ws.onMessage((message) => {
          const [type, id] = JSON.parse(String(message))
          if (type !== 'REQ') return
          ws.send(JSON.stringify(['EVENT', id, head]))
          ws.send(JSON.stringify(['EOSE', id]))
        })
      })
      await page.route(/^https:/, async (r) => {
        const hex = r.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
        if (!hex) return r.abort()
        const bytes =
          blocks.get('blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4)) ??
          (await store.get(fromHex(hex)))
        if (!bytes) return r.abort()
        return r.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
      })
    }

    const hostPage = await hostCtx.newPage()
    const guestPage = await guestCtx.newPage()
    await Promise.all([wire(hostPage), wire(guestPage)])

    const readCenterWebglPixel = (page: Page) =>
      page.locator('canvas[data-sandbox]').evaluate(
        (el: HTMLCanvasElement) =>
          new Promise<{ r: number; g: number; b: number; antialias: boolean | undefined; frames: number; w: number; h: number }>((resolve) => {
            requestAnimationFrame(() => {
              const frames = Number(el.getAttribute('data-frames') || 0)
              if (frames < 1) {
                resolve({ r: 0, g: 0, b: 0, antialias: undefined, frames, w: el.width, h: el.height })
                return
              }
              const gl = el.getContext('webgl2')
              const attrs = gl?.getContextAttributes()
              const tmp = document.createElement('canvas')
              tmp.width = 4
              tmp.height = 4
              const ctx = tmp.getContext('2d')!
              ctx.drawImage(el, 0, 0, el.width, el.height, 0, 0, 4, 4)
              const px = ctx.getImageData(2, 2, 1, 1).data
              resolve({ r: px[0], g: px[1], b: px[2], antialias: attrs?.antialias, frames, w: el.width, h: el.height })
            })
          }),
      )

    await hostPage.goto(baseURL! + '/' + pin)
    const hostCanvas = hostPage.locator('canvas[data-sandbox]')
    await expect(hostCanvas).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })

    // Solo/initial phase 0 -> red (220, 40, 40) with lazy antialias=false WebGL2 context.
    await expect
      .poll(async () => {
        const p = await readCenterWebglPixel(hostPage)
        return p.r > 190 && p.g < 70 && p.b < 70 && p.antialias === false ? 'ok' : JSON.stringify(p)
      }, { timeout: 5_000 })
      .toBe('ok')

    await hostPage.keyboard.press('Shift+Tab')
    await hostPage.getByRole('button', { name: 'Multiplayer' }).click()
    const mp = hostPage.getByRole('dialog', { name: 'Multiplayer' })
    await mp.getByRole('button', { name: 'Host online', exact: true }).click()
    const inviteInput = mp.getByLabel('Invite link')
    await expect(inviteInput).toHaveValue(/[&#?]join=[A-Za-z0-9_-]{76}$/, { timeout: 15_000 })
    const inviteUrl = await inviteInput.inputValue()
    await mp.getByRole('button', { name: 'Close' }).click()

    await guestPage.goto(inviteUrl)
    const guestCanvas = guestPage.locator('canvas[data-sandbox]')
    await expect(guestCanvas).toHaveAttribute('data-state', 'ready', { timeout: 20_000 })
    await expect(guestCanvas).toHaveAttribute('data-net', 'connected', { timeout: 15_000 })
    await expect(hostCanvas).toHaveAttribute('data-peers', '1', { timeout: 15_000 })

    // Phase 1 (NET_JOIN + reliable hello) -> both host and guest render green (40, 210, 80).
    for (const page of [hostPage, guestPage]) {
      await expect
        .poll(async () => {
          const p = await readCenterWebglPixel(page)
          return p.g > 180 && p.r < 70
        }, { timeout: 10_000 })
        .toBe(true)
    }

    // Phase 2 (guest KeyW -> unreliable chan 9) -> both render blue (45, 110, 235).
    await guestPage.keyboard.down('KeyW')
    for (const page of [guestPage, hostPage]) {
      await expect
        .poll(async () => {
          const p = await readCenterWebglPixel(page)
          return p.b > 200 && p.r < 80
        }, { timeout: 10_000 })
        .toBe(true)
    }
    await guestPage.keyboard.up('KeyW')

    // Phase 3 (guest closes -> NET_LEAVE) -> host renders amber (230, 175, 40) and drops peers to 0.
    await guestPage.close()
    await expect(hostCanvas).toHaveAttribute('data-peers', '0', { timeout: 15_000 })
    await expect
      .poll(async () => {
        const p = await readCenterWebglPixel(hostPage)
        return p.r > 200 && p.g > 140 && p.b < 80
      }, { timeout: 10_000 })
      .toBe(true)
  } finally {
    await Promise.all([hostCtx.close(), guestCtx.close()])
    await seed.close()
  }
})

async function checkSavePins(page: Page) {
  const { pin } = await setupHapsSandbox([page])
  await page.goto('/' + pin)
  const canvas = page.locator('canvas[data-sandbox]')
  const saves = page.getByRole('dialog', { name: 'Saves' })
  const click = (name: string) => saves.getByRole('button', { name, exact: true }).click()
  const openSaves = async () => {
    await expect(canvas).toHaveAttribute('data-state', 'ready')
    if (page.viewportSize()!.width < 500) await page.getByTestId('touch-overlay-trigger').tap()
    else await page.keyboard.press('Shift+Tab')
    await page.getByRole('button', { name: 'Saves', exact: true }).click()
    await expect(saves).toBeVisible()
  }
  const counts = () => page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('iris-games-hashtree')
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    const tx = db.transaction(['roots', 'blocks'])
    const values = await Promise.all(['roots', 'blocks'].map(name => new Promise<number>(resolve => {
      const r = tx.objectStore(name).count()
      r.onsuccess = () => resolve(r.result)
    })))
    db.close()
    return values
  })
  await openSaves()
  await click('Save now')
  await expect(saves).toContainText('Saved locally')
  await click('Pin copy')
  await expect(saves).toContainText('Pinned on this device')
  await click('Pin copy')
  await expect.poll(counts).toEqual([2, 1])
  // A failed commit must retain both previous pointers and no new blocks.
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
      const request = put.apply(this, args)
      if (this.name === 'roots') {
        IDBObjectStore.prototype.put = put
        this.transaction.abort()
      }
      return request
    }
  })
  await saves.locator('input[type=file]').setInputFiles({
    name: 'new.iris-save', mimeType: 'application/octet-stream', buffer: Buffer.alloc(40, 9),
  })
  await expect(saves).toContainText('Storage update cancelled.')
  await expect.poll(counts).toEqual([2, 1])
  await page.reload()
  await openSaves()
  await expect(saves.getByRole('button', { name: 'Restore', exact: true })).toBeVisible()
  await click('Restore')
  await click('Replace progress')
  await expect(saves).toBeHidden()
  await openSaves()
  await click('Unpin')
  await click('Remove pin')
  await expect.poll(counts).toEqual([1, 1])
  await page.goto('/#/settings')
  const row = page.locator('.local-save').filter({ hasText: 'Sandbox Cube' })
  await row.getByRole('button', { name: 'Delete', exact: true }).click()
  await row.getByRole('button', { name: 'Confirm delete' }).click()
  await expect.poll(counts).toEqual([0, 0])
}

test('local save pins survive reload, restore, and release only their own blocks', async ({ page }) => {
  await checkSavePins(page)
})

test.describe('mobile saves', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  test('touch save pins and local deletion', async ({ page }) => {
    await checkSavePins(page)
  })
})
