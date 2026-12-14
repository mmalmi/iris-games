import { expect, test, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
import { fromHex } from '@hashtree/core'
import { catalog, json, upload } from '../tests/haps-fixture'
import { listingHash, manifestHash, playHash } from '../src/haps-address'
import { playPath } from './fixtures/featured'

function buildMinimalSandboxWasm(maxPages = 4): Uint8Array {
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

  section(1, [
    2,
    0x60, 2, 0x7f, 0x7f, 1, 0x7f,
    0x60, 1, 0x7d, 1, 0x7f,
  ])
  section(3, [2, 0, 1])
  section(5, [1, 1, 2, ...uleb(maxPages)])
  section(7, [
    3,
    ...str('memory'), 2, 0,
    ...str('init'), 0, 0,
    ...str('step'), 0, 1,
  ])

  const initCode: number[] = [
    0,
    ...i32Const(64), ...i32Const(0x5741534d), ...i32Store(0),
    ...i32Const(64), ...i32Const(1), ...i32Store(4),
    ...i32Const(64), ...i32Const(256), ...i32Store(8),
    ...i32Const(64), ...i32Const(512), ...i32Store(12),
    ...i32Const(512), ...i32Const(2), ...i32Store(76),
    ...i32Const(512), ...i32Const(0xff883322 | 0), ...i32Store(100),
    ...i32Const(512), ...i32Const(0xffffcc88 | 0), ...i32Store(104),
    ...i32Const(64),
    0x0b,
  ]
  const stepCode: number[] = [0, ...i32Const(1), 0x0b]
  const body = (code: number[]) => [...uleb(code.length), ...code]
  section(10, [2, ...body(initCode), ...body(stepCode)])
  return new Uint8Array(bytes)
}

async function hapsFixture(
  page: Page,
  options: { name: string; title: string; files: Record<string, Uint8Array> },
) {
  const key = generateSecretKey()
  const { blocks, release, put } = await catalog(options.files)
  const pkg = { ...release.package, name: options.name }
  const created_at = Math.floor(Date.now() / 1000)
  const event = finalizeEvent(
    {
      kind: 30078,
      created_at,
      tags: [['d', `haps/release/${pkg.name}/1.0.0/iris-game-v1`]],
      content: JSON.stringify({ ...release, package: pkg }),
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
        ['name', options.title],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload,
        description: 'History navigation fixture game.',
        card: cid,
        releases: [{ id: event.id, cid, target: pkg.target, version: pkg.version }],
      }),
    },
    key,
  )

  const cdnRequests: string[] = []
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter.kinds?.includes(32267)) {
        ws.send(JSON.stringify(['EVENT', id, head]))
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.route(/^https:\/\/cdn\.iris\.to\//, async (r) => {
    cdnRequests.push(r.request().url())
    const hex = r.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    if (!hex) return r.abort()
    const bytes = await store.get(fromHex(hex))
    if (!bytes) return r.abort()
    return r.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
  })

  return {
    cdnRequests,
    listing: listingHash(address),
    pin: playHash({ ...address, nhash: manifestHash(release.manifest) }),
  }
}

test('browser back/forward preserves history from third-party Haps games and keeps the game running in a corner mini-player', async ({
  page,
}) => {
  const pondGame = {
    ...JSON.parse(readFileSync('examples/pond-hop/game.json', 'utf8')),
    title: 'Moon Pond',
    points: 7,
    perfectPoints: 10,
  }
  const { cdnRequests, listing, pin } = await hapsFixture(page, {
    name: 'moon-pond',
    title: 'Moon Pond',
    files: { 'game.json': json(pondGame) },
  })

  await page.goto('/?games')
  const card = page.getByRole('link', { name: 'Moon Pond', exact: true })
  await expect(card).toBeVisible()

  // Store -> Listing -> Play (pushes ?game=...&nhash=... without erasing ?listing=...)
  await card.click()
  await expect(page).toHaveURL(new RegExp(listing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'))
  await page.getByRole('button', { name: 'Play Moon Pond' }).click()
  const pond = page.locator('canvas[data-pond]')
  await expect(pond).toHaveAttribute('data-state', 'ready')
  expect(new URL(page.url()).hash).toBe(pin)

  // Score points so we can prove live state survives minimize & restore.
  await page.keyboard.press('Space')
  await expect(pond).toHaveAttribute('data-score', '7')
  const cdnAfterLaunch = cdnRequests.length
  expect(cdnAfterLaunch).toBeGreaterThan(0)

  // Browser Back returns to Listing AND docks Moon Pond in the corner mini-player.
  await page.goBack()
  await expect(page).toHaveURL(new RegExp(listing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'))
  await expect(page.getByRole('heading', { name: 'Moon Pond' })).toBeVisible()
  const mini = page.getByTestId('mini-player')
  await expect(mini).toBeVisible()
  await expect(mini).toContainText('Moon Pond')
  await expect(pond).toHaveAttribute('data-score', '7')

  // Inputs in the Listing/Store must NOT control the minimized game.
  await page.keyboard.press('Space')
  await expect(pond).toHaveAttribute('data-score', '7')

  // Browser Back again returns to Store while keeping the mini-player alive in the corner.
  await page.goBack()
  await expect(page).toHaveURL(/\/\?games$/)
  await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
  await expect(mini).toBeVisible()
  await expect(page).toHaveTitle('Iris Games')

  // Store keyboard shortcut '/' still works cleanly while a game is docked in the corner.
  await page.keyboard.press('/')
  await expect(page.getByRole('searchbox', { name: 'Search games' })).toBeFocused()
  await page.keyboard.press('Escape')

  // Browser Forward to Listing keeps mini-player running; Forward again expands live game with zero reload!
  await page.goForward()
  await expect(page).toHaveURL(new RegExp(listing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'))
  await expect(mini).toBeVisible()

  await page.goForward()
  expect(new URL(page.url()).hash).toBe(pin)
  await expect(mini).toHaveCount(0)
  await expect(page.getByTestId('game-player')).toBeVisible()
  await expect(pond).toHaveAttribute('data-score', '7')
  await expect(page).toHaveTitle('Moon Pond · Iris Games')
  expect(cdnRequests.length).toBe(cdnAfterLaunch)

  // Back again -> test Mute toggle & click-to-expand on the corner preview.
  await page.goBack()
  await expect(mini).toBeVisible()
  await mini.getByRole('button', { name: 'Mute Moon Pond' }).click()
  await expect(mini.getByRole('button', { name: 'Unmute Moon Pond' })).toBeVisible()
  await mini.getByRole('button', { name: 'Return to Moon Pond' }).click()
  expect(new URL(page.url()).hash).toBe(pin)
  await expect(mini).toHaveCount(0)
  await expect(pond).toHaveAttribute('data-score', '7')

  // Back again -> Close mini-player completely unmounts the game.
  await page.goBack()
  await expect(mini).toBeVisible()
  await mini.getByRole('button', { name: 'Close Moon Pond' }).click()
  await expect(mini).toHaveCount(0)
  await expect(page.locator('canvas[data-pond]')).toHaveCount(0)
})

test('back nav keeps wasm-v1 sandbox worker live in the corner and terminates cleanly on close', async ({
  page,
}) => {
  const manifest = {
    engine: 'wasm-v1',
    title: 'Orbit Arena',
    objective: 'Test sandbox mini-player',
    memoryMiB: 256,
    multiplayer: false,
    pointerLock: false,
    touchControls: 'none',
    controls: [],
    assets: [],
  }
  const { listing, pin } = await hapsFixture(page, {
    name: 'orbit-arena',
    title: 'Orbit Arena',
    files: {
      'game.json': json(manifest),
      'game.wasm': buildMinimalSandboxWasm(4096),
    },
  })

  await page.goto('/?games')
  await page.getByRole('link', { name: 'Orbit Arena', exact: true }).click()
  await expect(page).toHaveURL(new RegExp(listing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'))
  await page.getByRole('button', { name: 'Play Orbit Arena' }).click()

  const canvas = page.locator('canvas[data-sandbox]')
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  expect(new URL(page.url()).hash).toBe(pin)
  expect(page.workers()).toHaveLength(1)

  // Browser Back docks the live wasm-v1 sandbox in the corner while frames keep advancing.
  await page.goBack()
  await expect(page).toHaveURL(new RegExp(listing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'))
  const mini = page.getByTestId('mini-player')
  await expect(mini).toBeVisible()
  await expect(mini).toContainText('Orbit Arena')
  expect(page.workers()).toHaveLength(1)

  const framesBefore = Number((await canvas.getAttribute('data-frames')) || '0')
  await expect
    .poll(async () => Number((await canvas.getAttribute('data-frames')) || '0'))
    .toBeGreaterThan(framesBefore)

  // Closing the corner mini-player terminates the sandbox worker cleanly.
  await mini.getByRole('button', { name: 'Close Orbit Arena' }).click()
  await expect(mini).toHaveCount(0)
  await expect.poll(() => page.workers().length).toBe(0)
})

test('switching games, local folder history, and mobile viewport layout work cleanly with corner mini-player', async ({
  page,
}) => {
  const manifest = {
    engine: 'wasm-v1',
    title: 'Orbit Arena',
    objective: 'Test sandbox switching',
    multiplayer: false,
    pointerLock: false,
    touchControls: 'none',
    controls: [],
    assets: [],
  }
  const { pin } = await hapsFixture(page, {
    name: 'orbit-arena',
    title: 'Orbit Arena',
    files: {
      'game.json': json(manifest),
      'game.wasm': buildMinimalSandboxWasm(),
    },
  })

  // Open Orbit Arena from Store -> Shift+Tab -> Games link back to Store -> docks in corner.
  await page.goto('/')
  await page.getByRole('link', { name: 'Orbit Arena', exact: true }).click()
  await page.getByRole('button', { name: 'Play Orbit Arena' }).click()
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
  expect(new URL(page.url()).hash).toBe(pin)

  await page.keyboard.press('Shift+Tab')
  await page.getByRole('link', { name: 'Games', exact: true }).click()
  await expect(page).toHaveURL(/\/$/)
  await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
  const mini = page.getByTestId('mini-player')
  await expect(mini).toBeVisible()
  await expect(mini).toContainText('Orbit Arena')

  // Settings navigation keeps mini-player alive; mobile 320px/360px has zero horizontal overflow.
  await page.getByRole('link', { name: 'Settings', exact: true }).click()
  await expect(page).toHaveURL(/\/#\/settings$/)
  await expect(mini).toBeVisible()
  for (const width of [320, 360]) {
    await page.setViewportSize({ width, height: 680 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
  }
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goBack()
  await expect(page).toHaveURL(/\/$/)
  await expect(mini).toBeVisible()

  // Launching a DIFFERENT game (Pond Hop) replaces the minimized Orbit Arena cleanly.
  await page.getByRole('link', { name: 'Pond Hop', exact: true }).click()
  await page.getByRole('link', { name: 'Play Pond Hop' }).click()
  await expect(page).toHaveURL('.' + playPath('pond-hop'))
  await expect(page.locator('canvas[data-pond]')).toHaveAttribute('data-state', 'ready')
  await expect(mini).toHaveCount(0)

  // Shift+Tab -> Games docks Pond Hop; closing preview unmounts cleanly.
  await page.keyboard.press('Shift+Tab')
  await page.getByRole('link', { name: 'Games', exact: true }).click()
  await expect(page).toHaveURL(/\/$/)
  await expect(mini).toBeVisible()
  await expect(mini).toContainText('Pond Hop')
  await mini.getByRole('button', { name: 'Close Pond Hop' }).click()
  await expect(mini).toHaveCount(0)

  // Local folder game supports Back -> mini-player -> Forward -> fullscreen via history.state.
  await page.locator('input[webkitdirectory]').setInputFiles('examples/pond-hop')
  await expect(page.locator('canvas[data-pond]')).toHaveAttribute('data-state', 'ready')
  await page.goBack()
  await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
  await expect(mini).toBeVisible()
  await page.goForward()
  await expect(mini).toHaveCount(0)
  await expect(page.getByTestId('game-player')).toBeVisible()
})
