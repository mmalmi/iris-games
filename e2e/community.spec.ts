import { once } from 'node:events'
import { test, expect, type BrowserContext, type Page, type WebSocketRoute } from '@playwright/test'
import { WebSocket } from 'ws'
import { buildPublishedWasmGame } from '../tests/wasm-fixture'
import { startLocalFipsWebSocketSeed } from './fixtures/localFipsWebSocketSeed'
import { seedPublicGraphAuthors } from './fixtures/socialGraph'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const field = (page: Page) => page.getByLabel('Chat message')
const artworkPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
)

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
  socket.onClose(() => local.terminate())
  await once(local, 'open')
}

test('store filters locally, remembers favorites, has no public store chat, and invites to the featured release', async ({
  page,
  baseURL,
}) => {
  const heroShot = `https://cdn.iris.to/${'ab'.repeat(32)}.png`
  const starCatch = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Catch falling stars in solo arcade play.',
    images: [heroShot],
  })
  await seedPublicGraphAuthors(page, [starCatch.author])
  const unexpectedHttp: string[] = []
  await page.route(/^https:\/\/imgproxy\.iris\.to\//, (route) =>
    route.fulfill({ contentType: 'image/png', body: artworkPng }),
  )
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter?.kinds?.includes(32267)) ws.send(JSON.stringify(['EVENT', id, starCatch.listingEvent]))
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  page.on('request', (r) => {
    if (!r.url().startsWith(baseURL + '/') && !r.url().startsWith('https://imgproxy.iris.to/')) {
      unexpectedHttp.push(r.url())
    }
  })
  await page.goto('/?games')
  await expect(button(page, 'All games')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Star Catch', exact: true })).toBeVisible()
  await expect(button(page, 'Chat')).toHaveCount(0)
  await page.keyboard.press('t')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.keyboard.press('/')
  const search = page.getByRole('searchbox')
  await expect(search).toBeFocused()
  await page.keyboard.type('multiplayer')
  await expect(page.getByRole('link', { name: 'Star Catch', exact: true })).toHaveCount(0)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await button(page, 'Favorite Star Catch').click()
  await page.reload()
  await button(page, 'Favorites').click()
  await expect(page.getByRole('link', { name: 'Star Catch', exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Play featured game' })).toHaveAttribute(
    'href',
    starCatch.unpinnedPlayPath,
  )
  await page.keyboard.press('j')
  await expect(page.getByLabel('Invite link')).toHaveValue(baseURL + starCatch.unpinnedPlayPath)
  await expect(page.getByRole('dialog').getByRole('button', { name: /Chat/ })).toHaveCount(0)
  await button(page, 'Choose a friend').click()
  await expect(button(page, 'Sign in')).toBeVisible()
  await page.keyboard.press('Escape')
  await button(page, 'Unfavorite Star Catch').click()
  await expect(page.getByRole('status')).toContainText('favorite a game')
  expect(unexpectedHttp).toEqual([])
})

test('in-game chat runs directly over the FIPS multiplayer session without publishing Nostr events', async ({
  browser,
  baseURL,
}) => {
  const seed = await startLocalFipsWebSocketSeed()
  const starCatch = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Catch falling stars together.',
    multiplayer: true,
  })
  const publishedRelayEvents: unknown[] = []
  const hostCtx = await browser.newContext()
  const guestCtx = await browser.newContext()
  try {
    const wire = async (ctx: BrowserContext) => {
      await ctx.route(/^https:\/\/cdn\.iris\.to\//, async (r) => {
        const hex = r.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
        const bytes = hex ? await starCatch.getBlock(hex) : null
        if (!bytes) return r.abort()
        return r.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
      })
      await ctx.routeWebSocket('**/*', (ws) => {
        const url = new URL(ws.url()).href
        if (url === 'wss://fips1.iris.to/fips') return void bridgeFipsSeed(ws, seed.url)
        if (new URL(url).pathname === '/fips') return void ws.close()
        ws.onMessage((raw) => {
          const frame = JSON.parse(String(raw))
          if (frame[0] === 'REQ') {
            const [, id, filter] = frame
            if (filter?.kinds?.includes(32267)) ws.send(JSON.stringify(['EVENT', id, starCatch.listingEvent]))
            ws.send(JSON.stringify(['EOSE', id]))
          } else if (frame[0] === 'EVENT') {
            publishedRelayEvents.push(frame[1])
          }
        })
      })
    }

    await wire(hostCtx)
    await wire(guestCtx)

    const host = await hostCtx.newPage()
    const guest = await guestCtx.newPage()

    await host.goto(baseURL + starCatch.playPath)
    await expect(host.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
    await expect(button(host, 'Chat')).not.toBeVisible()

    // Unbound T opens in-game chat; while solo, no public Nostr lobby exists.
    await host.keyboard.press('t')
    await expect(field(host)).toBeFocused()
    await expect(host.getByText('Not in a session')).toBeVisible()
    await expect(button(host, 'Send')).toBeDisabled()
    await expect(button(host, 'Join online')).toHaveCount(0)
    await expect(host.getByText(/Online chat is public/i)).toHaveCount(0)
    await expect(host.getByText(/Private to current players in this game/i)).toBeVisible()
    await expect(host.getByRole('dialog', { name: 'Chat' })).not.toContainText(/FIPS|Nostr/i)

    // Friends & share game link still work before hosting.
    await host.keyboard.press('Escape')
    await host.keyboard.press('Shift+Tab')
    await expect(button(host, 'Friends')).toBeVisible()
    await button(host, 'Friends').click()
    await expect(host.getByRole('dialog', { name: 'Friends' })).toBeVisible()
    await host.getByText('Share game link', { exact: true }).click()
    await expect(host.getByLabel('Invite link')).toHaveValue(baseURL + starCatch.playPath)
    await host.keyboard.press('Shift+Tab')
    await expect(host.getByRole('dialog', { name: 'Friends' })).toHaveCount(0)

    // Host a multiplayer session from Chat -> Set up multiplayer.
    await host.keyboard.press('t')
    await button(host, 'Set up multiplayer').click()
    await button(host, 'Host online').click()
    const inviteInput = host.getByLabel('Invite link')
    await expect(inviteInput).toBeVisible({ timeout: 15_000 })
    const inviteHref = await inviteInput.inputValue()
    await host.keyboard.press('Escape')

    // Guest joins the FIPS session via invite link.
    await guest.goto(inviteHref)
    await expect(guest.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })

    // Default HUD chat chip and top-left Shift+Tab overlay hint are visible on desktop.
    const guestHudChat = guest.getByTestId('hud-chat')
    await expect(guestHudChat).toBeVisible()
    await expect(guestHudChat).toContainText('Chat')
    const guestOverlayHint = guest.getByTestId('overlay-hint')
    await expect(guestOverlayHint).toBeVisible()
    await expect(guestOverlayHint).toContainText('Shift+Tab')

    // Host opens Chat and sends 4 messages: HUD chat shows only the latest 3 by default.
    await host.keyboard.press('t')
    await expect(host.getByRole('dialog', { name: 'Chat' }).getByText('2 players', { exact: true })).toBeVisible({
      timeout: 10_000,
    })
    for (const msg of ['msg one', 'msg two', 'msg three', 'play together? ptj /']) {
      await field(host).click()
      await host.keyboard.type(msg)
      await host.keyboard.press('Enter')
    }
    await expect(host.getByRole('log')).toContainText('play together? ptj /')
    const hostTimes = host.getByRole('log').locator('time')
    await expect(hostTimes).toHaveCount(4)
    await expect(hostTimes.first()).toHaveAttribute('datetime', /^\d{4}-\d{2}-\d{2}T/)
    await expect(hostTimes.first()).toHaveAttribute('title', /\d/)
    await expect(host.getByRole('log').locator('.line').first()).toHaveAttribute('title', /\d/)
    if (process.env.CAPTURE_SHOTS) {
      await host.screenshot({ path: `${process.env.CAPTURE_SHOTS}/session-chat-desktop.png` })
    }

    await expect(guestHudChat).toContainText('play together? ptj /')
    await expect(guestHudChat.locator('time')).toHaveCount(0)
    const hudLines = guestHudChat.getByTestId('hud-chat-line')
    await expect(hudLines).toHaveCount(3)
    await expect(guestHudChat).not.toContainText('msg one')
    await expect(guestHudChat).toContainText('msg two')
    await expect(guestHudChat).toContainText('msg three')

    // Clicking the HUD chat opens the Chat panel, where the user can disable HUD chat.
    await guestHudChat.click()
    await expect(guest.getByRole('dialog', { name: 'Chat' }).getByText('2 players', { exact: true })).toBeVisible({
      timeout: 10_000,
    })
    await expect(guest.getByRole('log')).toContainText('play together? ptj /')
    const hudToggle = guest.getByTestId('toggle-hud-chat')
    await expect(hudToggle).toBeChecked()
    await hudToggle.uncheck()
    await guest.keyboard.press('Escape')
    await expect(guestHudChat).toHaveCount(0)

    // With HUD chat disabled on guest, incoming chat falls back to the corner toast (labeled T) without overlapping roster.
    await field(host).click()
    await host.keyboard.type('fallback toast ping!')
    await host.keyboard.press('Enter')
    const toast = guest.getByTestId('overlay-toast-chat')
    await expect(toast).toContainText('fallback toast ping!')
    await expect(toast).toContainText('T')
    const roster = await guest.getByTestId('session-roster').boundingBox()
    expect((await toast.boundingBox())!.y).toBeGreaterThanOrEqual(roster!.y + roster!.height)
    await guest.keyboard.press('Shift+Tab')
    await expect(guest.getByRole('log')).toContainText('fallback toast ping!')

    // Host has HUD chat enabled: ambient messages appear in HUD chat without stealing focus, and T opens Chat.
    await host.keyboard.press('Escape')
    await field(guest).click()
    await guest.keyboard.type('ambient ping!')
    await guest.keyboard.press('Enter')
    await expect(host.getByTestId('hud-chat')).toContainText('ambient ping!')
    await host.keyboard.press('t')
    await expect(host.getByRole('log')).toContainText('ambient ping!')

    // Overlay checkbox hides the persistent top-left Shift+Tab hint.
    await host.keyboard.press('Escape')
    await host.keyboard.press('Shift+Tab')
    const hintToggle = host.getByTestId('toggle-overlay-hint')
    await expect(hintToggle).toBeChecked()
    await hintToggle.uncheck()
    await host.keyboard.press('Escape')
    await expect(host.getByTestId('overlay-hint')).toHaveCount(0)

    // Zero Nostr relay EVENT messages were published during chat!
    expect(publishedRelayEvents).toEqual([])
  } finally {
    await hostCtx.close()
    await guestCtx.close()
    await seed.close()
  }
})

test('the narrow store keeps search and the featured game actions on one line', async ({ page }) => {
  const heroShot = `https://cdn.iris.to/${'cd'.repeat(32)}.png`
  const starCatch = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch and the Lost Constellations of the Northern Sky',
    description: 'Catch falling stars and rebuild each constellation before sunrise. '.repeat(3),
    images: [heroShot],
  })
  await seedPublicGraphAuthors(page, [starCatch.author])
  await page.route(/^https:\/\/imgproxy\.iris\.to\//, (route) =>
    route.fulfill({ contentType: 'image/png', body: artworkPng }),
  )
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter?.kinds?.includes(32267)) ws.send(JSON.stringify(['EVENT', id, starCatch.listingEvent]))
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.setViewportSize({ width: 320, height: 680 })
  await page.goto('/')
  const play = page.getByRole('link', { name: 'Play featured game' })
  await expect(play).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  const active = page.getByTestId('featured-carousel-active')
  await expect(active.locator('.feature')).toBeInViewport({ ratio: 1 })
  await expect(play).toBeInViewport({ ratio: 1 })
  const lines = await play.evaluate((el) => {
    const range = document.createRange()
    range.selectNodeContents(el.lastChild!)
    return range.getClientRects().length
  })
  expect(lines).toBe(1)
  const search = page.getByRole('searchbox')
  const space = await search.evaluate((el: HTMLInputElement) => {
    const ctx = document.createElement('canvas').getContext('2d')!
    ctx.font = getComputedStyle(el, '::placeholder').font
    return el.clientWidth - ctx.measureText(el.placeholder).width
  })
  expect(space).toBeGreaterThan(15)
  await button(page, 'Invite to play').click()
  await expect(page.getByLabel('Invite link')).toHaveValue(/star-catch\/play/)
})
