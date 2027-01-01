import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'
import { WebSocket as WsClient } from 'ws'
import { ACTIVE_SESSION_STORAGE_KEY, ACTIVE_SESSION_TTL_MS } from '../src/active-session'
import { buildPublishedWasmGame, type PublishedWasmGame } from '../tests/wasm-fixture'
import { startLocalFipsWebSocketSeed } from './fixtures/localFipsWebSocketSeed'
import { seedPublicGraphAuthors } from './fixtures/socialGraph'

async function mountRelayGames(page: Page, games: PublishedWasmGame[], fipsSeedUrl?: string) {
  await seedPublicGraphAuthors(page, games.map((g) => g.author))
  const cdnRequests: string[] = []
  await page.routeWebSocket('**/*', (ws: WebSocketRoute) => {
    const url = new URL(ws.url()).href
    if (url.includes('/fips')) {
      if (fipsSeedUrl && url === 'wss://fips1.iris.to/fips') {
        const upstream = new WsClient(fipsSeedUrl)
        const pending: Array<Buffer | string> = []
        upstream.on('error', () => {
          try {
            ws.close()
          } catch {
            /* Ignore. */
          }
        })
        upstream.on('open', () => {
          for (const item of pending.splice(0)) upstream.send(item)
        })
        upstream.on('message', (data, isBinary) => {
          try {
            if (isBinary) {
              const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
              ws.send(buf)
            } else {
              ws.send(String(data))
            }
          } catch {
            /* Browser socket closed. */
          }
        })
        upstream.on('close', () => {
          try {
            ws.close()
          } catch {
            /* Ignore. */
          }
        })
        ws.onMessage((msg) => {
          const payload = typeof msg === 'string' ? msg : Buffer.from(msg)
          if (upstream.readyState === WsClient.OPEN) upstream.send(payload)
          else pending.push(payload)
        })
        ws.onClose(() => upstream.close())
        return
      }
      ws.close()
      return
    }
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter?.kinds?.includes(32267)) {
        for (const g of games) ws.send(JSON.stringify(['EVENT', id, g.listingEvent]))
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.route(/^https:\/\/cdn\.iris\.to\//, async (r) => {
    cdnRequests.push(r.request().url())
    const hex = r.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    if (!hex) return r.abort()
    for (const g of games) {
      const bytes = await g.getBlock(hex)
      if (bytes) {
        return r.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
      }
    }
    return r.abort()
  })
  return { cdnRequests }
}

test('refreshing while minimized or reopening the store shows a compact expiring Resume dock without auto-booting WASM', async ({
  context,
  page,
}) => {
  const starCatch = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Active session resume fixture.',
  })
  const { cdnRequests } = await mountRelayGames(page, [starCatch])
  const playUrlPath = starCatch.playPath

  await page.goto('/')
  await expect(page.getByTestId('resume-session-dock')).toHaveCount(0)

  // Open game from listing -> ready -> navigate back to store (minimized corner player).
  await page.getByRole('link', { name: 'Star Catch', exact: true }).click()
  await page.getByRole('button', { name: 'Play Star Catch' }).click()
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
  expect(new URL(page.url()).pathname).toBe(playUrlPath)

  await page.keyboard.press('Shift+Tab')
  await page.getByRole('link', { name: 'Games', exact: true }).click()
  await expect(page.getByTestId('mini-player')).toBeVisible()
  // Live mini-player owns the corner; Resume dock stays hidden while game is still running.
  await expect(page.getByTestId('resume-session-dock')).toHaveCount(0)

  // Refresh while minimized on /: game does not auto-boot WASM, and Resume dock appears in the corner.
  const downloadsBeforeReload = cdnRequests.length
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
  expect(page.workers()).toHaveLength(0)
  expect(cdnRequests.length).toBe(downloadsBeforeReload)

  const dock = page.getByTestId('resume-session-dock')
  await expect(dock).toBeVisible()
  await expect(dock).toHaveAttribute('data-session-kind', 'solo')
  await expect(dock).toContainText('Star Catch')
  await expect(dock).toContainText('Resume game')

  // Clicking Resume relaunches the game cleanly.
  await dock.getByRole('button', { name: 'Resume Star Catch' }).click()
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
  expect(new URL(page.url()).pathname).toBe(playUrlPath)
  await expect(dock).toHaveCount(0)

  // Closing the tab and reopening / in a new page keeps the Resume dock (and fits 360px touch screens cleanly).
  const reopened = await context.newPage()
  await mountRelayGames(reopened, [starCatch])
  await reopened.setViewportSize({ width: 360, height: 740 })
  await reopened.goto('/')
  const reopenedDock = reopened.getByTestId('resume-session-dock')
  await expect(reopenedDock).toBeVisible()
  await expect(reopenedDock).toContainText('Star Catch')
  expect(await reopened.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)

  // Closing the live mini-player explicitly clears the stored session across reloads.
  await page.keyboard.press('Shift+Tab')
  await page.getByRole('link', { name: 'Games', exact: true }).click()
  await page.getByTestId('mini-player').getByRole('button', { name: 'Close Star Catch' }).click()
  await expect(page.getByTestId('mini-player')).toHaveCount(0)
  await expect(page.getByTestId('resume-session-dock')).toHaveCount(0)
  await expect(reopenedDock).toHaveCount(0)

  await page.reload()
  await expect(page.getByTestId('resume-session-dock')).toHaveCount(0)
  await reopened.close()
})

test('Resume dock preserves shared world links, can be dismissed, and clears automatically on expiry', async ({
  page,
}) => {
  const seed = await startLocalFipsWebSocketSeed()
  try {
    const voxelWorld = await buildPublishedWasmGame({
      name: 'voxel-world',
      title: 'Voxel World',
      description: 'Shared world resume fixture.',
      multiplayer: true,
    })
    await mountRelayGames(page, [voxelWorld], seed.url)

    await page.goto(voxelWorld.playPath)
    const canvas = page.locator('canvas[data-sandbox]')
    await expect(canvas).toHaveAttribute('data-state', 'ready')

    // Start a shared world so the URL gains ?world=<secret>.
    await page.keyboard.press('Shift+Tab')
    await page.getByRole('button', { name: 'Multiplayer' }).click()
    const mp = page.getByRole('dialog', { name: 'Multiplayer' })
    await mp.getByRole('tab', { name: 'Shared world' }).click()
    await mp.getByRole('button', { name: 'Create shared world', exact: true }).click()
    const worldInput = mp.getByLabel('Shared world link')
    await expect(worldInput).toHaveValue(/[&#?]world=[0-9a-f]{64}$/, { timeout: 15000 })
    const worldUrl = await worldInput.inputValue()
    const worldHash = new URL(worldUrl).hash
    await mp.getByRole('button', { name: 'Close' }).click()
    await expect(canvas).toHaveAttribute('data-state', 'ready')
    await expect(canvas).toHaveAttribute('data-world', 'elected')
    await expect(canvas).toHaveAttribute('data-net', 'hosting')

    // Simulate closing browser and reopening / -> Resume dock points back to the exact ?world= link.
    await page.goto('/')
    const dock = page.getByTestId('resume-session-dock')
    await expect(dock).toBeVisible()
    await expect(dock).toHaveAttribute('data-session-kind', 'world')
    await expect(dock).toContainText('Voxel World')
    await expect(dock).toContainText('Resume shared world')

    await dock.getByRole('button', { name: 'Resume Voxel World' }).click()
    await expect(canvas).toHaveAttribute('data-state', 'ready')
    await expect(canvas).toHaveAttribute('data-world', 'elected')
    expect(new URL(page.url()).hash).toBe(worldHash)

    // Dismissing the dock clears localStorage immediately.
    await page.goto('/')
    await expect(dock).toBeVisible()
    await dock.getByRole('button', { name: 'Dismiss Voxel World' }).click()
    await expect(dock).toHaveCount(0)
    expect(
      await page.evaluate((key) => localStorage.getItem(key), ACTIVE_SESSION_STORAGE_KEY),
    ).toBeNull()

    // Expired records are pruned on load and live expiry removes an open dock automatically.
    await page.evaluate(
      ({ key, url, ttl }) => {
        const now = Date.now()
        localStorage.setItem(
          key,
          JSON.stringify({
            url,
            title: 'Voxel World',
            kind: 'world',
            updatedAt: now - ttl - 5000,
            expiresAt: now - 5000,
          }),
        )
      },
      { key: ACTIVE_SESSION_STORAGE_KEY, url: voxelWorld.playPath + worldHash, ttl: ACTIVE_SESSION_TTL_MS.world },
    )
    await page.reload()
    await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
    await expect(dock).toHaveCount(0)
    expect(
      await page.evaluate((key) => localStorage.getItem(key), ACTIVE_SESSION_STORAGE_KEY),
    ).toBeNull()

    // Stop the clock across reload. A slow store startup can use up the entire
    // remaining lifetime before the test gets a chance to observe the dock.
    const now = Date.now()
    await page.clock.install({ time: now })
    await page.clock.pauseAt(now + 1000)
    await page.evaluate(
      ({ key, url }) => {
        const now = Date.now()
        localStorage.setItem(
          key,
          JSON.stringify({
            url,
            title: 'Voxel World',
            kind: 'world',
            updatedAt: now,
            expiresAt: now + 800,
          }),
        )
      },
      { key: ACTIVE_SESSION_STORAGE_KEY, url: voxelWorld.playPath + worldHash },
    )
    await page.reload()
    await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
    await expect(dock).toBeVisible()
    await page.clock.fastForward(799)
    await expect(dock).toBeVisible()
    await page.clock.fastForward(1)
    await expect(dock).toHaveCount(0, { timeout: 3000 })
    expect(
      await page.evaluate((key) => localStorage.getItem(key), ACTIVE_SESSION_STORAGE_KEY),
    ).toBeNull()
  } finally {
    await seed.close()
  }
})
