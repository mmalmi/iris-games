import { test, expect, type BrowserContext, type Page, type WebSocketRoute } from '@playwright/test'
import { buildPublishedWasmGame } from '../tests/wasm-fixture'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const field = (page: Page) => page.getByLabel('Chat message')
const artworkPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
)

async function routeRelay(context: BrowserContext, listings: unknown[] = []) {
  const sockets: string[] = []
  const subs = new Map<WebSocketRoute, { id: string; tag: string }>()
  await context.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    sockets.push(ws.url())
    ws.onMessage((raw) => {
      const frame = JSON.parse(String(raw))
      if (frame[0] === 'REQ') {
        const [, id, filter] = frame
        if (filter?.['#x']?.[0]) {
          subs.set(ws, { id, tag: filter['#x'][0] })
          return
        }
        if (filter?.kinds?.includes(32267)) {
          for (const ev of listings) ws.send(JSON.stringify(['EVENT', id, ev]))
        }
        ws.send(JSON.stringify(['EOSE', id]))
      } else if (frame[0] === 'EVENT') {
        const ev = frame[1]
        const tag = ev?.tags?.find((x: string[]) => x[0] === 'x')?.[1] ?? ''
        for (const [peer, sub] of subs) {
          if (sub.tag === tag) {
            try {
              peer.send(JSON.stringify(['EVENT', sub.id, ev]))
            } catch {
              subs.delete(peer)
            }
          }
        }
      }
    })
    ws.onClose(() => subs.delete(ws))
  })
  return sockets
}

test('store filters locally, remembers favorites, and invites to the featured release', async ({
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
  await page.keyboard.press('/')
  const search = page.getByRole('searchbox')
  await expect(search).toBeFocused()
  await page.keyboard.type('multiplayer')
  await expect(page.getByRole('link', { name: 'Star Catch', exact: true })).toHaveCount(0)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await button(page, 'Save Star Catch').click()
  await page.reload()
  await button(page, 'Saved').click()
  await expect(page.getByRole('link', { name: 'Star Catch', exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Play featured game' })).toHaveAttribute(
    'href',
    '.' + starCatch.unpinnedPlayPath,
  )
  await page.keyboard.press('j')
  await expect(page.getByLabel('Invite link')).toHaveValue(baseURL + starCatch.unpinnedPlayPath)
  await button(page, 'Choose a friend').click()
  await expect(button(page, 'Sign in')).toBeVisible()
  await page.keyboard.press('Escape')
  await button(page, 'Unsave Star Catch').click()
  await expect(page.getByRole('status')).toContainText('save a game')
  expect(unexpectedHttp).toEqual([])
})

test('Sandbox game chat starts offline until requested, connects online, and does not intercept game controls or typing', async ({
  page,
  context,
  baseURL,
}) => {
  const starCatch = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Catch falling stars.',
  })
  await context.route(/^https:\/\/cdn\.iris\.to\//, async (r) => {
    const hex = r.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    const bytes = hex ? await starCatch.getBlock(hex) : null
    if (!bytes) return r.abort()
    return r.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
  })
  const second = await context.newPage()
  const sockets = await routeRelay(context, [starCatch.listingEvent])
  for (const p of [page, second]) {
    await p.goto(starCatch.playPath)
    await expect(p.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
    await expect(button(p, 'Chat')).not.toBeVisible()
    // Bare 't' does not steal game input in a wasm-v1 sandbox; Shift+Tab opens the overlay.
    await p.keyboard.press('t')
    await expect(p.getByRole('dialog')).toHaveCount(0)
    await p.keyboard.press('Shift+Tab')
    await expect(button(p, 'Chat')).toBeVisible()
    await button(p, 'Chat').click()
    await expect(field(p)).toBeFocused()
    await expect(p.getByText('Offline')).toBeVisible()
    await expect(button(p, 'Send')).toBeDisabled()
  }
  const socketsBeforeJoin = sockets.length
  await page.keyboard.press('Escape')
  await page.keyboard.press('Shift+Tab')
  await expect(button(page, 'Friends')).toBeVisible()
  await button(page, 'Friends').click()
  await expect(page.getByRole('dialog', { name: 'Friends' })).toBeVisible()
  await page.getByText('Share game link', { exact: true }).click()
  await expect(page.getByLabel('Invite link')).toBeVisible()
  await expect(page.getByLabel('Invite link')).toHaveValue(baseURL + starCatch.playPath)
  await page.keyboard.press('Shift+Tab')
  await expect(page.getByRole('dialog', { name: 'Friends' })).toHaveCount(0)
  expect(sockets.length).toBe(socketsBeforeJoin)

  await page.keyboard.press('Shift+Tab')
  await button(page, 'Chat').click()
  await button(page, 'Join online').click()
  await button(second, 'Join online').click()
  await expect.poll(() => sockets.length).toBe(socketsBeforeJoin + 2)
  await expect(page.getByText('2 here')).toBeVisible()
  await field(page).click()
  await page.keyboard.type('play together? ptj /')
  await page.keyboard.press('Enter')
  await expect(second.getByRole('log')).toContainText('play together? ptj /')

  // Ambient chat toast appears while playing without stealing focus; Shift+Tab jumps straight to Chat.
  await page.keyboard.press('Escape')
  await field(second).click()
  await second.keyboard.type('ambient ping!')
  await second.keyboard.press('Enter')
  await expect(page.getByTestId('overlay-toast-chat')).toContainText('ambient ping!')
  await page.keyboard.press('Shift+Tab')
  await expect(page.getByRole('log')).toContainText('ambient ping!')
  await button(second, 'Leave chat').click()
  await expect(second.getByText('Offline')).toBeVisible()
  await second.close()
})

test('the narrow store keeps search and the featured game actions on one line', async ({ page }) => {
  const heroShot = `https://cdn.iris.to/${'cd'.repeat(32)}.png`
  const starCatch = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Catch falling stars.',
    images: [heroShot],
  })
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
