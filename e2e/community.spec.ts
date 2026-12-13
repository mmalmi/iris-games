import { test, expect, type BrowserContext, type Page, type WebSocketRoute } from '@playwright/test'
import { playPath } from './fixtures/featured'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const field = (page: Page) => page.getByLabel('Chat message')

async function routeRelay(context: BrowserContext) {
  const sockets: string[] = []
  const subs = new Map<WebSocketRoute, { id: string; tag: string }>()
  await context.routeWebSocket('**/*', (ws) => {
    sockets.push(ws.url())
    ws.onMessage((raw) => {
      const frame = JSON.parse(String(raw))
      if (frame[0] === 'REQ') {
        const [, id, filter] = frame
        subs.set(ws, { id, tag: filter?.['#x']?.[0] ?? '' })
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
  const httpRequests: string[] = []
  await page.routeWebSocket('**/*', (ws) => {
    ws.onMessage((raw) => {
      const [type, id] = JSON.parse(String(raw))
      if (type === 'REQ') ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  page.on('request', (r) => {
    if (!r.url().startsWith(baseURL + '/')) httpRequests.push(r.url())
  })
  await page.goto('/?games')
  await expect(button(page, 'All games')).toBeVisible()
  await page.keyboard.press('/')
  const search = page.getByRole('searchbox')
  await expect(search).toBeFocused()
  await page.keyboard.type('multiplayer')
  await expect(page.getByRole('link', { name: 'Pond Hop', exact: true })).toHaveCount(0)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await button(page, 'Save Pond Hop').click()
  await page.reload()
  await button(page, 'Saved').click()
  await expect(page.getByRole('link', { name: 'Iris Worlds', exact: true })).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Pond Hop', exact: true })).toBeVisible()
  await button(page, 'Next featured game').click()
  await expect(page.getByRole('link', { name: 'Play featured game' })).toHaveAttribute(
    'href',
    '.' + playPath('pond-hop'),
  )
  await page.keyboard.press('j')
  await expect(page.getByLabel('Invite link')).toHaveValue(baseURL + playPath('pond-hop'))
  await button(page, 'Choose a friend').click()
  await expect(button(page, 'Sign in')).toBeVisible()
  await page.keyboard.press('Escape')
  await button(page, 'Unsave Pond Hop').click()
  await expect(page.getByRole('status')).toContainText('save a game')
  expect(httpRequests).toEqual([])
})

test('Pond chat starts offline until requested, connects online, and does not intercept game controls or typing', async ({
  page,
  context,
  baseURL,
}) => {
  const second = await context.newPage()
  const sockets = await routeRelay(context)
  for (const p of [page, second]) {
    await p.goto('/?pond')
    await expect(p.locator('canvas')).toHaveAttribute('data-state', 'ready')
    await expect(button(p, 'Chat')).not.toBeVisible()
    if (p === page) {
      await p.keyboard.press('t')
    } else {
      await p.keyboard.press('Shift+Tab')
      await expect(button(p, 'Chat')).toBeVisible()
      await button(p, 'Chat').click()
    }
    await expect(field(p)).toBeFocused()
    await expect(p.locator('canvas')).toHaveAttribute('data-paused', 'true')
    await expect(p.getByText('Offline')).toBeVisible()
    await expect(button(p, 'Send')).toBeDisabled()
  }
  expect(sockets).toEqual([])
  await page.keyboard.press('Escape')
  await expect(page.locator('canvas')).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(button(page, 'Friends')).toBeVisible()
  await expect(page.locator('canvas')).toHaveAttribute('data-paused', 'true')
  await button(page, 'Friends').click()
  await expect(page.getByRole('dialog', { name: 'Friends' })).toBeVisible()
  await expect(page.getByLabel('Invite link')).toHaveValue(baseURL + playPath('pond-hop'))
  await page.keyboard.press('Shift+Tab')
  await expect(page.getByRole('dialog', { name: 'Friends' })).toHaveCount(0)
  await expect(page.locator('canvas')).toHaveAttribute('data-paused', 'false')
  await page.keyboard.press('Enter')
  await expect(page.locator('canvas')).toHaveAttribute('data-score', '1')
  expect(sockets).toEqual([])
  await page.keyboard.press('t')
  await button(page, 'Join online').click()
  await button(second, 'Join online').click()
  await expect.poll(() => sockets.length).toBe(2)
  await expect(page.getByText('2 here')).toBeVisible()
  await field(page).click()
  await page.keyboard.type('jump together? ptj /')
  await page.keyboard.press('Enter')
  await expect(second.getByRole('log')).toContainText('jump together? ptj /')
  // Ambient chat toast appears while playing without stealing focus; Shift+Tab jumps straight to Chat.
  await page.keyboard.press('Escape')
  await expect(page.locator('canvas')).toHaveAttribute('data-paused', 'false')
  await field(second).click()
  await second.keyboard.type('ambient ping!')
  await second.keyboard.press('Enter')
  await expect(page.getByTestId('overlay-toast-chat')).toContainText('ambient ping!')
  await expect(page.locator('canvas')).toHaveAttribute('data-paused', 'false')
  await page.keyboard.press('Shift+Tab')
  await expect(page.getByRole('log')).toContainText('ambient ping!')
  await button(second, 'Leave chat').click()
  await expect(second.getByText('Offline')).toBeVisible()
  await second.close()
})

test('a Worlds invite preserves the landing point, releases mouse capture and joins the same planet', async ({
  page,
  context,
}) => {
  const sockets = await routeRelay(context)
  await page.goto('/?worlds')
  await button(page, 'Land').click()
  const canvas = page.locator('canvas')
  await canvas.click()
  await expect.poll(() => page.evaluate(() => !!document.pointerLockElement)).toBeTruthy()
  await page.keyboard.press('j')
  const link = page.getByLabel('Invite link')
  await expect(link).toHaveValue(/#nhash1.+\?at=/)
  await expect.poll(() => page.evaluate(() => !!document.pointerLockElement)).toBeFalsy()
  const other = await context.newPage()
  await other.goto(await link.inputValue())
  await button(other, 'Land').click()
  expect(sockets).toEqual([])
  await other.keyboard.press('t')
  await expect(field(other)).toBeFocused()
  await button(other, 'Join online').click()
  await page.bringToFront()
  await page.keyboard.press('Escape')
  await page.keyboard.press('t')
  await expect(field(page)).toBeFocused()
  await button(page, 'Join online').click()
  await expect.poll(() => sockets.length).toBe(2)
  await expect(page.getByText('2 here')).toBeVisible()
  await field(page).click()
  await page.keyboard.type('invite ptj')
  await page.keyboard.press('Enter')
  await expect(other.locator('.log')).toContainText('invite ptj')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Shift+Tab')
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: 'Friends' })).toBeVisible()
  await expect(dialog).toContainText('2 here')
  await dialog.getByRole('button', { name: 'Planet chat' }).click()
  await expect(field(page)).toBeFocused()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Tab')
  await expect(page.getByRole('heading', { name: 'Inventory' })).toBeVisible()
  await other.close()
})

test('the narrow store keeps search and the featured game actions on one line', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 680 })
  await page.goto('/?games')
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
  await expect(page.getByLabel('Invite link')).toHaveValue(/iris-worlds&nhash=nhash1/)
  await page.getByRole('combobox').selectOption({ label: 'Pond Hop' })
  await expect(page.getByLabel('Invite link')).toHaveValue(/pond-hop&nhash=nhash1/)
})
