import { expect, test, type Page } from '@playwright/test'
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
import { fromHex } from '@hashtree/core'
import { catalog, json, upload } from '../tests/haps-fixture'
import { gameQuery, manifestHash } from '../src/haps-address'

// Hand-assembled zero-import wasm-v1 module:
// - exports memory (min 2, max 4 pages), init(seed, role) -> 64, step(dt) -> 1
// - populates AbiHeader at byte 64, sky gradient in SceneState at byte 512,
//   and emits a HUD rect + network ping frame when connected.
function buildSandboxTestWasm(): Uint8Array {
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
  const i32Store = (offset: number) => [0x36, 2, ...uleb(offset)]

  // Types: 0 = (i32, i32) -> i32; 1 = (f32) -> i32
  section(1, [2, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x7d, 1, 0x7f])
  section(3, [2, 0, 1])
  section(5, [1, 1, 2, 4])
  section(7, [3, ...str('memory'), 2, 0, ...str('init'), 0, 0, ...str('step'), 0, 1])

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

  // step(dt): write 1 HUD_RECT (24 bytes) at 1024, set header.hud_len = 24, return 1 (STEP_RENDER)
  const stepCode: number[] = [
    0,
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
    ...i32Const(64),
    ...i32Const(24),
    ...i32Store(44), // header.hud_len = 24
    ...i32Const(1),
    0x0b,
  ]

  section(10, [2, ...uleb(initCode.length), ...initCode, ...uleb(stepCode.length), ...stepCode])
  return new Uint8Array(bytes)
}

async function setupHapsSandbox(pages: Page[]) {
  const key = generateSecretKey()
  const manifest = {
    engine: 'wasm-v1',
    title: 'Sandbox Cube',
    objective: 'Zero-import WASM multiplayer check.',
    multiplayer: true,
    pointerLock: true,
    touchControls: 'fps',
    assets: [],
  }
  const files = {
    'game.json': json(manifest),
    'game.wasm': buildSandboxTestWasm(),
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
    pin: gameQuery({ ...address, nhash: manifestHash(release.manifest) }),
  }
}

test('wasm-v1 Haps package runs in worker sandbox and connects host and guest tabs P2P', async ({
  context,
  baseURL,
}) => {
  const hostPage = await context.newPage()
  const guestPage = await context.newPage()
  try {
    const { pin } = await setupHapsSandbox([hostPage, guestPage])

    await hostPage.goto(baseURL + '/' + pin)
    await hostPage.getByRole('dialog', { name: 'Open game' }).getByRole('button', { name: 'Play' }).click()
    const hostCanvas = hostPage.locator('canvas[data-sandbox]')
    await expect(hostCanvas).toHaveAttribute('data-state', 'ready')
    expect(hostPage.workers()).toHaveLength(1)

    // Start browser-hosted local multiplayer and copy invite link.
    await hostPage.getByRole('button', { name: 'Multiplayer' }).click()
    await hostPage.getByRole('button', { name: /Host local tabs/ }).click()
    const inviteInput = hostPage.getByLabel('Invite link')
    await expect(inviteInput).toHaveValue(/#join=local\.[0-9a-f]+$/)
    const inviteUrl = await inviteInput.inputValue()
    await hostPage.getByRole('dialog', { name: 'Multiplayer' }).getByRole('button', { name: 'Close' }).click()

    // Guest opens the invite link, verifies Haps consent, and joins host's browser directly.
    await guestPage.goto(inviteUrl)
    const dialog = guestPage.getByRole('dialog', { name: 'Open game' })
    await expect(dialog).toContainText('connect directly to the host browser')
    await dialog.getByRole('button', { name: 'Play' }).click()
    const guestCanvas = guestPage.locator('canvas[data-sandbox]')
    await expect(guestCanvas).toHaveAttribute('data-state', 'ready')
    await expect(guestCanvas).toHaveAttribute('data-role', 'client')
    await expect(guestCanvas).toHaveAttribute('data-net', 'connected')
    await expect(hostCanvas).toHaveAttribute('data-role', 'host')
    await expect(hostCanvas).toHaveAttribute('data-peers', '1')
    expect(guestPage.workers()).toHaveLength(1)
  } finally {
    await hostPage.close()
    await guestPage.close()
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
    await page.getByRole('dialog', { name: 'Open game' }).getByRole('button', { name: 'Play' }).click()
    await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
    await expect(page.getByRole('group', { name: 'Move' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Mine' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Place' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Jump' })).toBeVisible()
  } finally {
    await page.close()
  }
})
