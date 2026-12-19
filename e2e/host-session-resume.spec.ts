import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'
import { WebSocket as WsClient } from 'ws'
import { buildPublishedWasmGame, type PublishedWasmGame } from '../tests/wasm-fixture'
import { startLocalFipsWebSocketSeed } from './fixtures/localFipsWebSocketSeed'
import { seedPublicGraphAuthors } from './fixtures/socialGraph'

type PublishedEvent = {
  id: string
  pubkey: string
  kind: number
  created_at: number
  tags: string[][]
  content: string
}

async function wireTestPage(
  page: Page,
  games: PublishedWasmGame[],
  fipsSeedUrl: string,
  publishedEvents: PublishedEvent[],
) {
  await seedPublicGraphAuthors(
    page,
    games.map((g) => g.author),
  )
  await page.routeWebSocket('**/*', (ws: WebSocketRoute) => {
    const url = new URL(ws.url()).href
    if (url.includes('/fips')) {
      if (url === 'wss://fips1.iris.to/fips') {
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
      const msg = JSON.parse(String(raw))
      const [type, a, b] = msg
      if (type === 'EVENT' && a) {
        publishedEvents.push(a as PublishedEvent)
        ws.send(JSON.stringify(['OK', a.id, true, '']))
        return
      }
      if (type !== 'REQ') return
      const id = a
      const filter = b
      if (filter?.kinds?.includes(32267)) {
        for (const g of games) ws.send(JSON.stringify(['EVENT', id, g.listingEvent]))
      }
      if (filter?.kinds?.includes(30078)) {
        for (const ev of publishedEvents) {
          if (ev.kind === 30078) ws.send(JSON.stringify(['EVENT', id, ev]))
        }
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.route(/^https:\/\/cdn\.iris\.to\//, async (r) => {
    const hex = r.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    if (!hex) return r.abort()
    for (const g of games) {
      const bytes = await g.getBlock(hex)
      if (bytes) {
        return r.fulfill({
          body: Buffer.from(bytes),
          headers: { 'access-control-allow-origin': '*' },
        })
      }
    }
    return r.abort()
  })
}

test('refresh and browser restart keep the hosting session key, auto-reconnect guests, prevent dual-tab collisions, and rotate on Stop hosting', async ({
  browser,
}) => {
  const seed = await startLocalFipsWebSocketSeed()
  const hostCtx = await browser.newContext()
  const guestCtx = await browser.newContext()
  const publishedEvents: PublishedEvent[] = []
  try {
    const game = await buildPublishedWasmGame({
      name: 'arena-resume',
      title: 'Arena Resume',
      description: 'Host session key persistence fixture.',
      multiplayer: true,
    })

    const hostPage = await hostCtx.newPage()
    const guestPage = await guestCtx.newPage()
    await Promise.all([
      wireTestPage(hostPage, [game], seed.url, publishedEvents),
      wireTestPage(guestPage, [game], seed.url, publishedEvents),
    ])

    // 1. Host opens game and starts an Open session.
    await hostPage.goto(game.playPath)
    const hostCanvas = hostPage.locator('canvas[data-sandbox]')
    await expect(hostCanvas).toHaveAttribute('data-state', 'ready')

    await hostPage.keyboard.press('Shift+Tab')
    await hostPage.getByRole('button', { name: 'Multiplayer' }).click()
    const hostMp = hostPage.getByRole('dialog', { name: 'Multiplayer' })
    await hostMp.getByRole('radio', { name: /Open/ }).click()
    await hostMp.getByRole('button', { name: 'Host online', exact: true }).click()
    const hostInviteInput = hostMp.getByLabel('Invite link')
    await expect(hostInviteInput).toHaveValue(/#join=[A-Za-z0-9_-]{76}$/, { timeout: 15000 })
    const invite1 = await hostInviteInput.inputValue()
    await expect(hostMp).toContainText('Listed in Open sessions', { timeout: 15000 })
    await hostMp.getByRole('button', { name: 'Close' }).click()
    await expect(hostCanvas).toHaveAttribute('data-role', 'host')
    await expect(hostCanvas).toHaveAttribute('data-net', 'hosting')

    const initialOpenEvents = publishedEvents.filter(
      (e) => e.kind === 30078 && e.tags.some((t) => t[0] === 'status' && t[1] === 'open'),
    )
    expect(initialOpenEvents.length).toBeGreaterThan(0)
    const initialAnonPubkey = initialOpenEvents[0].pubkey

    // 2. Guest joins via invite1.
    await guestPage.goto(invite1)
    const guestCanvas = guestPage.locator('canvas[data-sandbox]')
    await expect(guestCanvas).toHaveAttribute('data-state', 'ready', { timeout: 20000 })
    await expect(guestCanvas).toHaveAttribute('data-role', 'client')
    await expect(guestCanvas).toHaveAttribute('data-net', 'connected')
    await expect(hostCanvas).toHaveAttribute('data-peers', '1', { timeout: 15000 })

    // 3. Host refreshes the tab -> keeps the EXACT same invite link, publishes NO "ended",
    //    keeps the same anonymous listing pubkey, and Guest auto-reconnects without clicking!
    await hostPage.reload()
    await expect(hostCanvas).toHaveAttribute('data-state', 'ready', { timeout: 20000 })
    await expect(hostCanvas).toHaveAttribute('data-role', 'host', { timeout: 20000 })
    await expect(hostCanvas).toHaveAttribute('data-net', 'hosting', { timeout: 20000 })

    await hostPage.keyboard.press('Shift+Tab')
    await hostPage.getByRole('button', { name: 'Host settings' }).click()
    await expect(hostMp.getByLabel('Invite link')).toHaveValue(invite1, { timeout: 10000 })
    await hostMp.getByRole('button', { name: 'Close' }).click()

    // Guest auto-reconnects to the restarted host on the same link.
    await expect(hostCanvas).toHaveAttribute('data-peers', '1', { timeout: 20000 })
    await expect(guestCanvas).toHaveAttribute('data-net', 'connected', { timeout: 20000 })
    await expect(guestPage.getByRole('alert')).toHaveCount(0)

    const endedDuringReload = publishedEvents.filter(
      (e) => e.kind === 30078 && e.tags.some((t) => t[0] === 'status' && t[1] === 'ended'),
    )
    expect(endedDuringReload).toHaveLength(0)
    const resumedOpenEvents = publishedEvents.filter(
      (e) => e.kind === 30078 && e.tags.some((t) => t[0] === 'status' && t[1] === 'open'),
    )
    expect(resumedOpenEvents.every((e) => e.pubkey === initialAnonPubkey)).toBe(true)

    // 4. A second tab in the SAME browser context must not steal the active host lease.
    const secondTab = await hostCtx.newPage()
    await wireTestPage(secondTab, [game], seed.url, publishedEvents)
    await secondTab.goto(game.playPath)
    const secondCanvas = secondTab.locator('canvas[data-sandbox]')
    await expect(secondCanvas).toHaveAttribute('data-state', 'ready', { timeout: 15000 })
    await expect(secondCanvas).toHaveAttribute('data-role', 'solo')
    await secondTab.close()

    // 5. Minimizing to / and reloading (or reopening / on mobile) shows the "Resume hosting" dock
    //    without auto-booting WASM, and clicking Resume restores the exact same invite link.
    await hostPage.keyboard.press('Shift+Tab')
    await hostPage.getByRole('link', { name: 'Games', exact: true }).click()
    await expect(hostPage.getByTestId('mini-player')).toBeVisible()

    await hostPage.reload()
    await expect(hostPage.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
    expect(hostPage.workers()).toHaveLength(0)

    const dock = hostPage.getByTestId('resume-session-dock')
    await expect(dock).toBeVisible()
    await expect(dock).toHaveAttribute('data-session-kind', 'host')
    await expect(dock).toContainText('Arena Resume')
    await expect(dock).toContainText('Resume hosting')

    // Mobile/touch layout check on the Resume hosting dock.
    const mobilePage = await hostCtx.newPage()
    await mobilePage.setViewportSize({ width: 360, height: 740 })
    await wireTestPage(mobilePage, [game], seed.url, publishedEvents)
    await mobilePage.goto('/')
    await expect(mobilePage.getByTestId('resume-session-dock')).toContainText('Resume hosting')
    expect(
      await mobilePage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
    ).toBe(false)
    await mobilePage.close()

    // Click Resume hosting -> restores exact same invite1.
    await dock.getByRole('button', { name: 'Resume Arena Resume' }).click()
    await expect(hostCanvas).toHaveAttribute('data-state', 'ready', { timeout: 20000 })
    await expect(hostCanvas).toHaveAttribute('data-role', 'host', { timeout: 20000 })
    await expect(hostCanvas).toHaveAttribute('data-net', 'hosting', { timeout: 20000 })
    await hostPage.keyboard.press('Shift+Tab')
    await hostPage.getByRole('button', { name: 'Host settings' }).click()
    await expect(hostMp.getByLabel('Invite link')).toHaveValue(invite1, { timeout: 10000 })

    // 6. Explicit Stop hosting ends the session, publishes "ended", clears the stored host key,
    //    and hosting again creates a brand new invite link.
    await hostMp.getByRole('button', { name: 'Stop hosting' }).click()
    await expect(hostCanvas).toHaveAttribute('data-role', 'solo', { timeout: 10000 })
    await expect
      .poll(() =>
        publishedEvents.some(
          (e) => e.kind === 30078 && e.tags.some((t) => t[0] === 'status' && t[1] === 'ended'),
        ),
      )
      .toBe(true)

    // Reloading after Stop hosting stays solo (no auto-resume).
    await hostPage.reload()
    await expect(hostCanvas).toHaveAttribute('data-state', 'ready', { timeout: 15000 })
    await expect(hostCanvas).toHaveAttribute('data-role', 'solo')

    // Hosting again generates a fresh invite link.
    await hostPage.keyboard.press('Shift+Tab')
    await hostPage.getByRole('button', { name: 'Multiplayer' }).click()
    await hostMp.getByRole('button', { name: 'Host online', exact: true }).click()
    await expect(hostMp.getByLabel('Invite link')).toHaveValue(/#join=[A-Za-z0-9_-]{76}$/, {
      timeout: 15000,
    })
    const invite2 = await hostMp.getByLabel('Invite link').inputValue()
    expect(invite2).not.toBe(invite1)

    // The host can also explicitly boot the solo game instead of keeping the hosted map.
    const hostedWorkers = hostPage.workers()
    const soloWorker = hostPage.waitForEvent('worker')
    await hostMp.getByRole('button', { name: 'Play solo', exact: true }).click()
    expect(hostedWorkers).not.toContain(await soloWorker)
    await expect(hostMp).not.toBeVisible()
    await expect(hostCanvas).toHaveAttribute('data-state', 'ready')
    await expect(hostCanvas).toHaveAttribute('data-role', 'solo')
    await expect(hostCanvas).toHaveAttribute('data-net', 'idle')
    expect(await hostPage.getByText('Hosting multiplayer.', { exact: true }).isVisible()).toBe(false)
    await hostPage.reload()
    await expect(hostCanvas).toHaveAttribute('data-state', 'ready')
    await expect(hostCanvas).toHaveAttribute('data-role', 'solo')
  } finally {
    await Promise.all([hostCtx.close(), guestCtx.close()])
    await seed.close()
  }
})
