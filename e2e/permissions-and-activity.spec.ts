import { expect, test, type Page } from '@playwright/test'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { fromHex } from '@hashtree/core'
import { catalog, json, upload } from '../tests/haps-fixture'
import { buildTestWasm } from '../tests/wasm-fixture'
import { playPath } from '../src/haps-address'

// Zero-import wasm-v1 test module exercising:
// - Package-scoped lazy read (IO_OP_PKG_READ, slot 1, offset 0, len 4) automatically on step 1
// - Extra storage write (IO_OP_STORAGE_WRITE, 256 bytes) when KeyW (keys_pressed_lo bit 0) is pressed
// - Mirrors last received io_in status + payload len into HUD text (no external imports)
function buildIoTestWasm(): Uint8Array {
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

  // Types: 0 = (i32, i32) -> i32; 1 = (f32) -> i32
  section(1, [2, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x7d, 1, 0x7f])
  section(3, [2, 0, 1])
  section(5, [1, 1, 2, 4])
  section(7, [3, ...str('memory'), 2, 0, ...str('init'), 0, 0, ...str('step'), 0, 1])

  // init: AbiHeader at 64, input at 256, scene at 512, hud at 1024, io_in at 2048 (cap 1024), io_out at 4096 (cap 1024)
  const initCode: number[] = [
    0,
    ...i32Const(64), ...i32Const(0x5741534d), ...i32Store(0),
    ...i32Const(64), ...i32Const(1), ...i32Store(4),
    ...i32Const(64), ...i32Const(256), ...i32Store(8),
    ...i32Const(64), ...i32Const(512), ...i32Store(12),
    ...i32Const(64), ...i32Const(1024), ...i32Store(40),
    ...i32Const(64), ...i32Const(2048), ...i32Store(100),
    ...i32Const(64), ...i32Const(1024), ...i32Store(104),
    ...i32Const(64), ...i32Const(4096), ...i32Store(112),
    ...i32Const(64), ...i32Const(1024), ...i32Store(116),
    // scene sky gradient
    ...i32Const(512), ...i32Const(2), ...i32Store(76),
    ...i32Const(512), ...i32Const(0xff884422 | 0), ...i32Store(100),
    ...i32Const(512), ...i32Const(0xffccaa88 | 0), ...i32Store(104),
    ...i32Const(64),
    0x0b,
  ]

  // step(dt):
  // - local 1 = frame counter (stored at 16000)
  // - On frame 1: emit IO_OP_PKG_READ (reqId=1, op=2, slot=1, offset=0, len=4)
  // - When KeyW pressed (input.keysPressedLo at 256+24=280 bit 0): emit IO_OP_STORAGE_WRITE (reqId=2, op=4, len=256)
  // - Always emit a small HUD rect reflecting whether lazy read succeeded (green if mem[16004]==1 else gray)
  const stepCode: number[] = [
    1, 2, 0x7f, // 2 i32 locals: local 1 = $n, local 2 = $ioPtr (initialized to 4096)
    ...i32Const(4096), 0x21, 2,
    // $n = ++mem[16000]
    ...i32Const(16000),
    ...i32Const(16000), ...i32Load(0), ...i32Const(1), 0x6a,
    0x22, 1, // local.tee 1
    ...i32Store(0),
    // If io_in_len (mem[64+108=172]) >= 12 and reqId (mem[2048]) == 1 and status (mem[2052]&0xffff) == 0 -> mem[16004] = 1
    ...i32Const(172), ...i32Load(0), ...i32Const(12), 0x4f, // >= 12
    0x04, 0x40,
      ...i32Const(2048), ...i32Load(0), ...i32Const(1), 0x46, // reqId == 1
      0x04, 0x40,
        ...i32Const(2052), ...i32Load(0), ...i32Const(0xffff), 0x71, 0x45, // status == 0
        0x04, 0x40,
          ...i32Const(16004), ...i32Const(1), ...i32Store(0),
        0x0b,
      0x0b,
    0x0b,
    // On frame 1: request package-scoped lazy read for slot 1 (first lazyAsset when assets=[])
    0x20, 1, ...i32Const(1), 0x46,
    0x04, 0x40,
      0x20, 2, ...i32Const(1), ...i32Store(0), // reqId = 1
      0x20, 2, ...i32Const(2), ...i32Store(4), // op = 2 (IO_OP_PKG_READ), flags = 0
      0x20, 2, ...i32Const(12), ...i32Store(8), // len = 12
      0x20, 2, ...i32Const(1), ...i32Store(12), // slot = 1
      0x20, 2, ...i32Const(0), ...i32Store(16), // offset = 0
      0x20, 2, ...i32Const(4), ...i32Store(20), // readLen = 4
      0x20, 2, ...i32Const(24), 0x6a, 0x21, 2,
    0x0b,
    // On frame 2: emit IO_OP_STORAGE_READ (reqId=4, op=3, len=72) to verify external storage reads do not prompt.
    0x20, 1, ...i32Const(2), 0x46,
    0x04, 0x40,
      0x20, 2, ...i32Const(4), ...i32Store(0), // reqId = 4
      0x20, 2, ...i32Const(3), ...i32Store(4), // op = 3 (IO_OP_STORAGE_READ), flags = 0
      0x20, 2, ...i32Const(72), ...i32Store(8), // len = 72
      0x20, 2, ...i32Const(0x12345678), ...i32Store(12), // hash[0..4]
      0x20, 2, ...i32Const(0), ...i32Store(76), // offset = 0
      0x20, 2, ...i32Const(4), ...i32Store(80), // readLen = 4
      0x20, 2, ...i32Const(84), 0x6a, 0x21, 2,
    0x0b,
    // If KeyW pressed (mem[280] & 1): append IO_OP_STORAGE_WRITE (256 bytes)
    ...i32Const(280), ...i32Load(0), ...i32Const(1), 0x71,
    0x04, 0x40,
      0x20, 2, ...i32Const(2), ...i32Store(0), // reqId = 2
      0x20, 2, ...i32Const(4), ...i32Store(4), // op = 4 (IO_OP_STORAGE_WRITE)
      0x20, 2, ...i32Const(256), ...i32Store(8), // len = 256
      // Always the same bytes, or a press on the first frames would save what those left here as a second block.
      0x20, 2, ...i32Const(12), 0x6a, ...i32Const(0x44), ...i32Const(256), 0xfc, 0x0b, 0x00, // memory.fill
      0x20, 2, ...i32Const(268), 0x6a, 0x21, 2,
    0x0b,
    // If KeyG pressed (mem[280] & 4096): append IO_OP_SOCIAL_GRAPH (page offset 0)
    ...i32Const(280), ...i32Load(0), ...i32Const(4096), 0x71,
    0x04, 0x40,
      0x20, 2, ...i32Const(3), ...i32Store(0), // reqId = 3
      0x20, 2, ...i32Const(9), ...i32Store(4), // op = 9 (IO_OP_SOCIAL_GRAPH)
      0x20, 2, ...i32Const(4), ...i32Store(8), // len = 4
      0x20, 2, ...i32Const(0), ...i32Store(12), // offset = 0
      0x20, 2, ...i32Const(16), 0x6a, 0x21, 2,
    0x0b,
    // If KeyU pressed (keysPressedHi, mem[284] & 512): append IO_OP_UPLOAD_FILE (any file, default limit)
    ...i32Const(284), ...i32Load(0), ...i32Const(512), 0x71,
    0x04, 0x40,
      0x20, 2, ...i32Const(5), ...i32Store(0), // reqId = 5
      0x20, 2, ...i32Const(12), ...i32Store(4), // op = 12 (IO_OP_UPLOAD_FILE), flags = 0
      0x20, 2, ...i32Const(0), ...i32Store(8), // len = 0
      0x20, 2, ...i32Const(12), 0x6a, 0x21, 2,
    0x0b,
    // header.io_out_len = $ioPtr - 4096
    ...i32Const(64), 0x20, 2, ...i32Const(4096), 0x6b, ...i32Store(120),
    ...i32Const(1), // STEP_RENDER
    0x0b,
  ]

  section(10, [2, ...uleb(initCode.length), ...initCode, ...uleb(stepCode.length), ...stepCode])
  return new Uint8Array(bytes)
}

async function setupLazyGame(page: Page) {
  const key = generateSecretKey()
  const buildRelease = async (version: string, fillByte: number, createdAt: number) => {
    const lazyBytes = new Uint8Array(8192).fill(fillByte)
    const manifest = {
      engine: 'wasm-v1',
      title: 'Lazy Vault',
      objective: `Verify package lazy reads, permissions, and activity monitor (${version}).`,
      multiplayer: true,
      touchControls: 'fps',
      assets: [],
      lazyAssets: ['assets/lazy.pak'],
      controls: [
        { action: 'Write data', key: 'KeyW' },
        { action: 'Social graph', key: 'KeyG' },
        { action: 'Upload file', key: 'KeyU' },
      ],
    }
    const files = {
      'game.json': json(manifest),
      'game.wasm': buildIoTestWasm(),
      'assets/lazy.pak': lazyBytes,
    }
    const { blocks, release, put } = await catalog(files, { version })
    const pkg = release.package
    const event = finalizeEvent(
      {
        kind: 30078,
        created_at: createdAt,
        tags: [['d', `haps/release/${pkg.name}/${version}/iris-game-v1`]],
        content: JSON.stringify(release),
      },
      key,
    )
    const cid = await put(json(event))
    const { payload, store } = await upload(blocks)
    const head = finalizeEvent(
      {
        kind: 32267,
        created_at: createdAt,
        tags: [
          ['d', pkg.name],
          ['name', 'Lazy Vault'],
          ['t', 'haps'],
          ['t', 'iris-game'],
          ['haps_head', '1'],
        ],
        content: JSON.stringify({
          schema: 'haps.package-head.v1',
          payload,
          description: manifest.objective,
          card: cid,
          releases: [{ id: event.id, cid, target: pkg.target, version: pkg.version }],
        }),
      },
      key,
    )
    return { blocks, store, head, pin: playPath({ author: event.pubkey, name: pkg.name }) }
  }

  let current = await buildRelease('1.0.0', 65, Math.floor(Date.now() / 1000))
  const blockRequests: string[] = []
  page.on('pageerror', (err) => {
    throw err
  })
  await page.routeWebSocket('**/*', (ws) => {
    if (new URL(ws.url()).pathname === '/fips') return void ws.close()
    ws.onMessage((message) => {
      const [type, id] = JSON.parse(String(message))
      if (type !== 'REQ') return
      ws.send(JSON.stringify(['EVENT', id, current.head]))
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.route(/^https:/, async (r) => {
    const hex = r.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    if (!hex) return r.abort()
    blockRequests.push(hex)
    const body =
      current.blocks.get('blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4)) ??
      (await current.store.get(fromHex(hex)))
    if (!body) return r.abort()
    return r.fulfill({ body: Buffer.from(body), headers: { 'access-control-allow-origin': '*' } })
  })
  const publishUpdate = async (version: string, fillByte: number) => {
    current = await buildRelease(version, fillByte, current.head.created_at + 10)
  }
  return { pin: current.pin, author: getPublicKey(key), blockRequests, publishUpdate }
}

const FORBIDDEN_JARGON = /\b(hashtree|fips|nostr|blossom|nhash|wasm|merkle|webrtc|cid)\b/i

test('package-scoped lazy reads work without prompts; permissions default off; activity monitor shows live stats', async ({ page }) => {
  const { pin } = await setupLazyGame(page)
  await page.goto(pin)

  const canvas = page.locator('canvas[data-sandbox]')
  await expect(canvas).toHaveAttribute('data-state', 'ready', { timeout: 15000 })

  // 1. Package-scoped lazy read completes silently with zero permission prompts.
  await expect(page.getByTestId('permission-prompt')).toBeHidden()

  // 2. Activity monitor is OFF by default.
  await expect(page.getByTestId('activity-monitor')).toBeHidden()

  // 3. Open overlay -> toggle Activity ON -> inspect live CPU / Memory / Network / Storage HUD.
  await page.keyboard.press('Shift+Tab')
  await expect(page.getByTestId('iris-overlay-bar')).toBeVisible()
  await page.getByTestId('overlay-activity-toggle').click()
  const hud = page.getByTestId('activity-monitor')
  await expect(hud).toBeVisible()
  await expect(page.getByTestId('activity-cpu')).toContainText('ms')
  await expect(page.getByTestId('activity-memory')).toContainText('MB')
  await expect(page.getByTestId('activity-network')).toHaveText('Off')
  await expect(page.getByTestId('activity-storage')).toContainText('KB')
  const hudText = (await hud.textContent()) ?? ''
  expect(FORBIDDEN_JARGON.test(hudText)).toBe(false)

  // 4. Open Permissions modal -> verify defaults (Game files always on, Social graph + Read external storage ON, others OFF, zero jargon).
  await page.getByTestId('overlay-permissions').click()
  const permsDialog = page.getByTestId('permissions-dialog')
  await expect(permsDialog).toBeVisible()
  const permsText = (await permsDialog.textContent()) ?? ''
  expect(permsText).toContain('Game files')
  expect(permsText).toContain('Always on')
  expect(FORBIDDEN_JARGON.test(permsText)).toBe(false)
  await expect(page.getByTestId('perm-toggle-networking')).not.toBeChecked()
  await expect(page.getByTestId('perm-toggle-socialGraph')).toBeChecked()
  await expect(page.getByTestId('perm-toggle-storageRead')).toBeChecked()
  await expect(page.getByTestId('perm-toggle-storageWrite')).not.toBeChecked()

  // Close Permissions -> returns directly to active game.
  await permsDialog.getByRole('button', { name: 'Close permissions' }).click()
  await expect(permsDialog).toBeHidden()
  await expect(page.getByTestId('iris-overlay-bar')).toBeHidden()

  // 5. Trigger IO_OP_STORAGE_WRITE (KeyW) -> jargon-free permission prompt appears!
  await page.keyboard.press('w')
  const prompt = page.getByTestId('permission-prompt')
  await expect(prompt).toBeVisible()
  const promptText = (await prompt.textContent()) ?? ''
  expect(promptText).toContain('Allow Lazy Vault to write extra storage?')
  expect(FORBIDDEN_JARGON.test(promptText)).toBe(false)

  // Allow writing -> extra storage usage updates to 256 B!
  await expect(prompt.getByRole('button', { name: 'Deny', exact: true })).toBeVisible()
  const remember = prompt.getByRole('checkbox', { name: 'Remember my decision' })
  await expect(remember).not.toBeChecked()
  await remember.check()
  await prompt.getByRole('button', { name: 'Allow', exact: true }).click()
  await expect(prompt).toBeHidden()
  await expect(page.getByTestId('activity-storage')).toContainText('+256 B')

  // 6. Verify Permissions modal reflects Write extra storage ON + Clear extra storage resets usage.
  await page.keyboard.press('Shift+Tab')
  await page.getByTestId('overlay-permissions').click()
  await expect(page.getByTestId('perm-toggle-storageWrite')).toBeChecked()
  await expect(page.getByTestId('perm-storage-usage')).toContainText('256 B')
  await page.getByTestId('perm-clear-storage').click()
  await expect(page.getByTestId('perm-storage-usage')).toContainText('0 B')

  // 7. Navigate to Settings -> verify Show activity monitor and Game permissions section.
  await permsDialog.getByRole('button', { name: 'Close permissions' }).click()
  await page.goto('/#/settings')
  await expect(page.getByTestId('settings-show-activity')).toBeChecked()
  await expect(page.getByText('Game permissions')).toBeVisible()
  await expect(page.getByRole('group', { name: 'Permissions for Lazy Vault' })).toBeVisible()
})

test('an upload that reaches no server offers a retry instead of closing as done', async ({ page }) => {
  const { pin } = await setupLazyGame(page)
  let online = false
  let refused = 0
  const stored: string[] = []
  await page.route((url) => url.protocol === 'https:' && url.pathname === '/upload', async (r) => {
    if (!online) {
      refused++
      return r.abort('namenotresolved')
    }
    const sha256 = r.request().headers()['x-sha-256']
    stored.push(sha256)
    return r.fulfill({ status: 201, json: { sha256 }, headers: { 'access-control-allow-origin': '*' } })
  })
  await page.goto(pin)
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15000 })
  await page.keyboard.press('u')
  const dialog = page.getByTestId('upload-file-dialog')
  await expect(dialog).toBeVisible()
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'song.mp3', mimeType: 'audio/mpeg', buffer: Buffer.alloc(4096, 'song'),
  })
  await expect(dialog.getByRole('alert')).toHaveText('Could not reach upload servers. Retry or use on this device only.')
  await expect(dialog.getByRole('button', { name: 'Use on this device only' })).toBeVisible()
  expect(refused).toBeGreaterThan(0)

  online = true
  await dialog.getByRole('button', { name: 'Retry upload' }).click()
  await expect(dialog).toBeHidden()
  expect(stored.length).toBeGreaterThan(0)
})

test('touch viewport renders Activity Monitor and Permissions cleanly without overlap', async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  })
  const page = await ctx.newPage()
  try {
    const { pin } = await setupLazyGame(page)
    await page.goto(baseURL! + pin)
    await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15000 })
    await expect(page.getByTestId('activity-monitor')).toBeHidden()
    await page.getByTestId('touch-overlay-trigger').tap()
    await expect(page.getByTestId('iris-overlay-bar')).toBeVisible()
    await page.getByTestId('overlay-activity-toggle').tap()
    await expect(page.getByTestId('activity-monitor')).toBeVisible()
    await page.getByTestId('overlay-permissions').tap()
    await expect(page.getByTestId('permissions-dialog')).toBeVisible()
    await page.getByTestId('permissions-dialog').getByRole('button', { name: 'Close permissions' }).tap()
    await expect(page.getByTestId('permissions-dialog')).toBeHidden()
  } finally {
    await ctx.close()
  }
})

test('permission decisions expire unless remembered and a remembered denial can be forgotten', async ({ page }) => {
  const { pin } = await setupLazyGame(page)
  const open = async () => {
    await page.goto(pin)
    await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15000 })
    await page.keyboard.press('w')
  }
  const prompt = page.getByTestId('permission-prompt')
  await open()
  await page.getByTestId('permission-deny').click()
  await page.goto('about:blank')
  await open()
  await expect(prompt).toBeVisible()
  await page.getByTestId('permission-remember').check()
  await page.getByTestId('permission-deny').click()
  await page.goto('about:blank')
  await open()
  await page.keyboard.press('Shift+Tab')
  await page.getByTestId('overlay-permissions').click()
  await expect(prompt).toBeHidden()
  await expect(page.getByTestId('perm-toggle-storageWrite')).not.toBeChecked()
  await page.getByRole('button', { name: 'Forget Write extra storage decision' }).click()
  await page.getByRole('button', { name: 'Close permissions' }).click()
  await page.goto('about:blank')
  await open()
  await expect(prompt).toBeVisible()
  await expect(page.getByTestId('permission-remember')).not.toBeChecked()
})

test('remembered permissions and extra storage persist across new versions of the same npub/game', async ({ page }) => {
  const { pin, publishUpdate } = await setupLazyGame(page)
  const prompt = page.getByTestId('permission-prompt')

  // Version 1.0.0: Social graph is allowed by default without prompting; remember Write extra storage grant.
  await page.goto(pin)
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15000 })

  await page.keyboard.press('g')
  await expect(prompt).toBeHidden()

  await page.keyboard.press('w')
  await expect(prompt).toBeVisible()
  await page.getByTestId('permission-remember').check()
  await page.getByTestId('permission-allow').click()
  await expect(prompt).toBeHidden()
  // Confirm social graph is enabled by default and the v1.0.0 extra-storage write committed to IndexedDB.
  await page.keyboard.press('Shift+Tab')
  await page.getByTestId('overlay-permissions').click()
  await expect(page.getByTestId('perm-toggle-socialGraph')).toBeChecked()
  await expect(page.getByTestId('perm-storage-usage')).toContainText('256 B')
  await page.getByRole('button', { name: 'Close permissions' }).click()

  // Publish version 2.0.0 with a new package hash under the same npub/name.
  await publishUpdate('2.0.0', 66)
  await page.goto('about:blank')
  await page.goto(pin)
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15000 })

  // Triggering both social graph and storage write on v2.0.0 must not prompt.
  await page.keyboard.press('g')
  await page.keyboard.press('w')
  await expect(prompt).toBeHidden()

  await page.keyboard.press('Shift+Tab')
  await page.getByTestId('overlay-permissions').click()
  await expect(page.getByTestId('perm-toggle-socialGraph')).toBeChecked()
  await expect(page.getByTestId('perm-toggle-storageRead')).toBeChecked()
  await expect(page.getByTestId('perm-toggle-storageWrite')).toBeChecked()
  await expect(page.getByTestId('perm-storage-usage')).toContainText('256 B')
  // Disabling Social graph and Read external storage in Permissions revokes without prompting on subsequent requests.
  await page.getByTestId('perm-toggle-socialGraph').click()
  await expect(page.getByTestId('perm-toggle-socialGraph')).not.toBeChecked()
  await page.getByTestId('perm-toggle-storageRead').click()
  await expect(page.getByTestId('perm-toggle-storageRead')).not.toBeChecked()
  await page.getByRole('button', { name: 'Close permissions' }).click()
  await page.keyboard.press('g')
  await expect(prompt).toBeHidden()

  // Settings lists a single entry for Lazy Vault (keyed by pkg:<npub>/<name>) with Social graph and Read storage revoked.
  await page.goto('/#/settings')
  const lazyGroup = page.getByRole('group', { name: 'Permissions for Lazy Vault' })
  await expect(lazyGroup).toHaveCount(1)
  await expect(lazyGroup.getByRole('button', { name: 'Social graph' })).toHaveAttribute('aria-pressed', 'false')
  await expect(lazyGroup.getByRole('button', { name: 'Read storage' })).toHaveAttribute('aria-pressed', 'false')
})

test('compatible forks isolate saves by default, offer unobtrusive copy/share in Saves, and disconnect in Settings', async ({ page }) => {
  const buildForkRelease = async (title: string, pkgName: string) => {
    const key = generateSecretKey()
    const wasm = buildTestWasm({ saveBytes: 16 })
    const manifest = {
      engine: 'wasm-v1',
      title,
      objective: 'Test compatible fork save folders.',
      saveFormat: 'worlds-fork-test/v1',
    }
    const { blocks, release, put } = await catalog(
      { 'game.json': json(manifest), 'game.wasm': wasm },
      { name: pkgName, version: '1.0.0' },
    )
    const pkg = release.package
    const createdAt = Math.floor(Date.now() / 1000)
    const event = finalizeEvent(
      {
        kind: 30078,
        created_at: createdAt,
        tags: [['d', `haps/release/${pkg.name}/${pkg.version}/iris-game-v1`]],
        content: JSON.stringify(release),
      },
      key,
    )
    const cid = await put(json(event))
    const { payload, store } = await upload(blocks)
    const head = finalizeEvent(
      {
        kind: 32267,
        created_at: createdAt,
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
          description: manifest.objective,
          card: cid,
          releases: [{ id: event.id, cid, target: pkg.target, version: pkg.version }],
        }),
      },
      key,
    )
    return { blocks, store, head, pin: playPath({ author: event.pubkey, name: pkg.name }) }
  }

  const upstream = await buildForkRelease('Worlds Upstream', 'worlds-upstream')
  const fork = await buildForkRelease('Worlds Fork', 'worlds-fork')
  const all = [upstream, fork]

  page.on('pageerror', (err) => {
    throw err
  })
  await page.routeWebSocket('**/*', (ws) => {
    if (new URL(ws.url()).pathname === '/fips') return void ws.close()
    ws.onMessage((message) => {
      const [type, id] = JSON.parse(String(message))
      if (type !== 'REQ') return
      for (const rel of all) ws.send(JSON.stringify(['EVENT', id, rel.head]))
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.route(/^https:/, async (r) => {
    const hex = r.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    if (!hex) return r.abort()
    for (const rel of all) {
      const body =
        rel.blocks.get('blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4)) ??
        (await rel.store.get(fromHex(hex)))
      if (body) return r.fulfill({ body: Buffer.from(body), headers: { 'access-control-allow-origin': '*' } })
    }
    return r.abort()
  })

  // 1. Play upstream and save locally.
  await page.goto(upstream.pin)
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15000 })
  await page.keyboard.press('Shift+Tab')
  await page.getByRole('button', { name: 'Saves', exact: true }).click()
  await page.getByRole('button', { name: 'Save now', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Saves' })).toContainText('Saved locally')
  await page.getByRole('dialog', { name: 'Saves' }).getByRole('button', { name: 'Close' }).click()

  // 2. Launch fork: zero blocking permission modal on launch; compatible saves appear inside Saves menu.
  await page.goto('about:blank')
  await page.goto(fork.pin)
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15000 })
  await expect(page.getByTestId('permission-prompt')).toBeHidden()
  await page.keyboard.press('Shift+Tab')
  await page.getByRole('button', { name: 'Saves', exact: true }).click()
  const sharedSection = page.getByTestId('saves-shared-folder')
  await expect(sharedSection).toBeVisible()
  const sharedText = (await sharedSection.textContent()) ?? ''
  expect(sharedText).toContain('Compatible saves on this device')
  expect(sharedText).toContain('Worlds Upstream')
  expect(FORBIDDEN_JARGON.test(sharedText)).toBe(false)

  // 3. Explicitly allow live sharing -> updates state cleanly and shows Unshare in Settings.
  await sharedSection.getByRole('button', { name: 'Share live', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Saves' })).toBeHidden()
  await page.keyboard.press('Shift+Tab')
  await page.getByRole('button', { name: 'Saves', exact: true }).click()
  await expect(sharedSection).toContainText('Using saves from Worlds Upstream')
  await expect(page.getByTestId('saves-disconnect-shared')).toBeVisible()
  await page.getByRole('dialog', { name: 'Saves' }).getByRole('button', { name: 'Close' }).click()

  // 4. Settings -> Game permissions shows Unshare saves and disconnects cleanly.
  await page.goto('/#/settings')
  const unshareBtn = page.getByRole('button', { name: 'Unshare saves (Worlds Upstream)' })
  await expect(unshareBtn).toBeVisible()
  await unshareBtn.click()
  await expect(unshareBtn).toBeHidden()
})
