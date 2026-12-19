import { once } from 'node:events'
import { expect, test, type BrowserContext, type Page, type WebSocketRoute } from '@playwright/test'
import { WebSocket } from 'ws'
import { buildPublishedWasmGame } from '../tests/wasm-fixture'
import { startLocalFipsWebSocketSeed } from './fixtures/localFipsWebSocketSeed'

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

async function installNotificationHarness(page: Page, initialPermission: NotificationPermission = 'default') {
  await page.addInitScript((perm: NotificationPermission) => {
    const state = {
      permission: perm as NotificationPermission,
      permissionRequests: 0,
      focusCalls: 0,
      visibility: 'visible' as DocumentVisibilityState,
      focused: true,
      notifications: [] as Array<{ title: string; body: string; tag: string; closed: boolean }>,
      instances: [] as Array<{ onclick: ((ev: Event) => unknown) | null; close: () => void }>,
    }

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => state.visibility,
    })
    Object.defineProperty(document, 'hasFocus', {
      configurable: true,
      value: () => state.focused,
    })
    const origFocus = window.focus.bind(window)
    Object.defineProperty(window, 'focus', {
      configurable: true,
      value: () => {
        state.focusCalls++
        try {
          origFocus()
        } catch {
          /* Ignore headless focus restriction. */
        }
      },
    })

    class MockNotification {
      static get permission() {
        return state.permission
      }
      static async requestPermission() {
        state.permissionRequests++
        if (state.permission === 'default') state.permission = 'granted'
        return state.permission
      }
      onclick: ((ev: Event) => unknown) | null = null
      onclose: ((ev: Event) => unknown) | null = null
      private readonly record: { title: string; body: string; tag: string; closed: boolean }
      constructor(title: string, options: NotificationOptions = {}) {
        this.record = { title, body: options.body ?? '', tag: options.tag ?? '', closed: false }
        state.notifications.push(this.record)
        state.instances.push(this)
      }
      close() {
        this.record.closed = true
        this.onclose?.(new Event('close'))
      }
    }

    Object.assign(window, {
      Notification: MockNotification,
      __notifHarness: {
        state,
        setBackground(hidden: boolean, focused: boolean) {
          state.visibility = hidden ? 'hidden' : 'visible'
          state.focused = focused
        },
        clickLast() {
          const last = state.instances.at(-1)
          if (!last) return false
          state.visibility = 'visible'
          state.focused = true
          last.onclick?.(new Event('click'))
          return true
        },
      },
    })
  }, initialPermission)
}

type HarnessRead = {
  permission: NotificationPermission
  permissionRequests: number
  focusCalls: number
  notifications: Array<{ title: string; body: string; tag: string; closed: boolean }>
}

async function readHarness(page: Page): Promise<HarnessRead> {
  return page.evaluate(() => {
    const s = (window as unknown as { __notifHarness: { state: HarnessRead } }).__notifHarness.state
    return {
      permission: s.permission,
      permissionRequests: s.permissionRequests,
      focusCalls: s.focusCalls,
      notifications: s.notifications,
    }
  })
}

test('never prompts on chat open, enables notifications via explicit button in chat, notifies in background, clicks focus chat, and respects Settings toggle', async ({
  browser,
  baseURL,
}) => {
  const seed = await startLocalFipsWebSocketSeed()
  const starCatch = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Multiplayer FIPS chat notification test.',
    multiplayer: true,
  })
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
          const [type, id, filter] = JSON.parse(String(raw))
          if (type !== 'REQ') return
          if (filter?.kinds?.includes(32267)) ws.send(JSON.stringify(['EVENT', id, starCatch.listingEvent]))
          ws.send(JSON.stringify(['EOSE', id]))
        })
      })
    }

    await wire(hostCtx)
    await wire(guestCtx)

    const page = await hostCtx.newPage()
    const second = await guestCtx.newPage()
    await installNotificationHarness(page, 'default')

    await page.goto(baseURL + starCatch.playPath)
    await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')

    // Never prompts on page load.
    expect((await readHarness(page)).permissionRequests).toBe(0)

    // Opening Chat never triggers an unsolicited browser permission prompt.
    await page.keyboard.press('t')
    await expect(page.getByLabel('Chat message')).toBeFocused()
    expect((await readHarness(page)).permissionRequests).toBe(0)
    const enableBtn = page.getByTestId('enable-notifications-btn')
    await expect(enableBtn).toBeVisible()

    // Clicking Enable notifications prompts once, grants permission, and hides the button.
    await enableBtn.click()
    await expect.poll(async () => (await readHarness(page)).permissionRequests).toBe(1)
    expect((await readHarness(page)).permission).toBe('granted')
    await expect(enableBtn).toBeHidden()

    // Closing and reopening Chat never nags again.
    await page.keyboard.press('Escape')
    await page.keyboard.press('t')
    expect((await readHarness(page)).permissionRequests).toBe(1)
    await expect(enableBtn).toBeHidden()

    // Start hosting and connect a guest over FIPS.
    await page.getByRole('button', { name: 'Set up multiplayer', exact: true }).click()
    await page.getByRole('button', { name: 'Host online', exact: true }).click()
    const inviteInput = page.getByLabel('Invite link')
    await expect(inviteInput).toBeVisible({ timeout: 15_000 })
    const inviteHref = await inviteInput.inputValue()
    await page.keyboard.press('Escape')

    await second.goto(inviteHref)
    await expect(second.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })
    await page.keyboard.press('t')
    await expect(page.getByRole('dialog', { name: 'Chat' }).getByText('2 players', { exact: true })).toBeVisible({ timeout: 10_000 })
    await second.keyboard.press('t')
    await expect(second.getByRole('dialog', { name: 'Chat' }).getByText('2 players', { exact: true })).toBeVisible({ timeout: 10_000 })

    // While in foreground, incoming messages do NOT trigger OS notifications.
    await second.getByLabel('Chat message').fill('foreground message')
    await second.getByLabel('Chat message').press('Enter')
    await expect(page.getByRole('log')).toContainText('foreground message')
    expect((await readHarness(page)).notifications).toHaveLength(0)

    // Close Chat and put page in background (unfocused window).
    await page.keyboard.press('Escape')
    await page.evaluate(() => {
      ;(window as unknown as { __notifHarness: { setBackground: (h: boolean, f: boolean) => void } }).__notifHarness.setBackground(
        false,
        false,
      )
    })

    // Incoming message while not in foreground triggers a desktop notification.
    await second.getByLabel('Chat message').fill('background ping!')
    await second.getByLabel('Chat message').press('Enter')
    await expect.poll(async () => (await readHarness(page)).notifications.length).toBe(1)
    const firstNotif = (await readHarness(page)).notifications[0]
    expect(firstNotif.body).toBe('New game chat message')
    expect(firstNotif.title).toBe('Iris Games')

    // Clicking the notification focuses the window, opens Chat, and focuses the message input.
    await page.evaluate(() => {
      ;(window as unknown as { __notifHarness: { clickLast: () => boolean } }).__notifHarness.clickLast()
    })
    await expect(page.getByLabel('Chat message')).toBeFocused()
    await expect(page.getByRole('log')).toContainText('background ping!')
    const afterClick = await readHarness(page)
    expect(afterClick.focusCalls).toBe(1)
    expect(afterClick.notifications[0].closed).toBe(true)

    // Desktop notifications switch in Settings is ON by default; turning it OFF mutes background alerts.
    await page.keyboard.press('Escape')
    await page.keyboard.press('Shift+Tab')
    await page.getByRole('link', { name: 'Games', exact: true }).click()
    await page.getByRole('link', { name: 'Settings', exact: true }).click()
    const notifSwitch = page.getByRole('switch', { name: 'Desktop notifications' })
    await expect(notifSwitch).toBeChecked()
    await notifSwitch.click()
    await expect(notifSwitch).not.toBeChecked()

    await page.evaluate(() => {
      ;(window as unknown as { __notifHarness: { setBackground: (h: boolean, f: boolean) => void } }).__notifHarness.setBackground(
        true,
        false,
      )
    })
    await second.getByLabel('Chat message').fill('muted background ping')
    await second.getByLabel('Chat message').press('Enter')
    await page.waitForTimeout(350)
    expect((await readHarness(page)).notifications).toHaveLength(1)
  } finally {
    await hostCtx.close()
    await guestCtx.close()
    await seed.close()
  }
})

test('clicking a background chat notification from a docked game expands the game and focuses its chat', async ({
  browser,
  baseURL,
}) => {
  const seed = await startLocalFipsWebSocketSeed()
  const starCatch = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Docked game chat notification test.',
    multiplayer: true,
  })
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
          const [type, id, filter] = JSON.parse(String(raw))
          if (type !== 'REQ') return
          if (filter?.kinds?.includes(32267)) ws.send(JSON.stringify(['EVENT', id, starCatch.listingEvent]))
          ws.send(JSON.stringify(['EOSE', id]))
        })
      })
    }

    await wire(hostCtx)
    await wire(guestCtx)

    const page = await hostCtx.newPage()
    const second = await guestCtx.newPage()
    await installNotificationHarness(page, 'granted')

    await page.goto(baseURL + starCatch.playPath)
    await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
    await page.keyboard.press('Shift+Tab')
    await page.getByRole('button', { name: 'Multiplayer', exact: true }).click()
    await page.getByRole('button', { name: 'Host online', exact: true }).click()
    const inviteInput = page.getByLabel('Invite link')
    await expect(inviteInput).toBeVisible({ timeout: 15_000 })
    const inviteHref = await inviteInput.inputValue()
    await page.keyboard.press('Escape')

    await second.goto(inviteHref)
    await expect(second.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })
    await second.keyboard.press('t')
    await expect(second.getByRole('dialog', { name: 'Chat' }).getByText('2 players', { exact: true })).toBeVisible({ timeout: 10_000 })

    // Return to Store so Star Catch stays alive docked in the corner mini-player.
    await page.keyboard.press('Shift+Tab')
    await page.getByRole('link', { name: 'Games', exact: true }).click()
    await expect(page.getByTestId('mini-player')).toBeVisible()

    // Background the tab and send a Star Catch FIPS chat message from the guest.
    await page.evaluate(() => {
      ;(window as unknown as { __notifHarness: { setBackground: (h: boolean, f: boolean) => void } }).__notifHarness.setBackground(
        true,
        false,
      )
    })
    await second.getByLabel('Chat message').fill('hop back in!')
    await second.getByLabel('Chat message').press('Enter')

    await expect.poll(async () => (await readHarness(page)).notifications.length).toBe(1)
    expect((await readHarness(page)).notifications[0].body).toBe('New game chat message')

    // Clicking the notification expands Star Catch back to fullscreen and focuses its Chat input.
    await page.evaluate(() => {
      ;(window as unknown as { __notifHarness: { clickLast: () => boolean } }).__notifHarness.clickLast()
    })
    await expect(page.getByTestId('game-player')).toBeVisible()
    await expect(page.getByLabel('Chat message')).toBeFocused()
    await expect(page.getByRole('log')).toContainText('hop back in!')
  } finally {
    await hostCtx.close()
    await guestCtx.close()
    await seed.close()
  }
})

test('multiplayer host gets native notifications when a player joins or leaves while window is unfocused', async ({
  browser,
  baseURL,
}) => {
  const seed = await startLocalFipsWebSocketSeed()
  const starCatch = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Multiplayer join/leave native notification test.',
    multiplayer: true,
  })
  const hostCtx = await browser.newContext()
  const guestCtx = await browser.newContext()
  try {
    const wireContext = async (ctx: BrowserContext) => {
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
          const [type, id, filter] = JSON.parse(String(raw))
          if (type !== 'REQ') return
          if (filter?.kinds?.includes(32267)) ws.send(JSON.stringify(['EVENT', id, starCatch.listingEvent]))
          ws.send(JSON.stringify(['EOSE', id]))
        })
      })
    }

    await wireContext(hostCtx)
    await wireContext(guestCtx)

    const host = await hostCtx.newPage()
    const guest = await guestCtx.newPage()
    await installNotificationHarness(host, 'default')

    await host.goto(baseURL + starCatch.playPath)
    await expect(host.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')

    // Start hosting -> does NOT trigger an unsolicited browser notification prompt.
    await host.keyboard.press('Shift+Tab')
    await host.getByRole('button', { name: 'Multiplayer', exact: true }).click()
    await host.getByRole('button', { name: 'Host online', exact: true }).click()
    const inviteInput = host.getByLabel('Invite link')
    await expect(inviteInput).toBeVisible({ timeout: 15_000 })
    const inviteHref = await inviteInput.inputValue()
    expect((await readHarness(host)).permissionRequests).toBe(0)

    // Enable notifications explicitly via the button in Session Chat.
    await host.keyboard.press('Escape')
    await expect(inviteInput).toBeHidden()
    await host.getByTestId('hud-chat').click()
    const enableBtn = host.getByTestId('enable-notifications-btn')
    await expect(enableBtn).toBeVisible()
    await enableBtn.click()
    await expect.poll(async () => (await readHarness(host)).permissionRequests).toBe(1)
    expect((await readHarness(host)).permission).toBe('granted')
    await expect(enableBtn).toBeHidden()
    await host.keyboard.press('Escape')

    // Unfocus host window (still visible on screen, just not focused).
    await host.evaluate(() => {
      ;(window as unknown as { __notifHarness: { setBackground: (h: boolean, f: boolean) => void } }).__notifHarness.setBackground(
        false,
        false,
      )
    })

    // Guest joins via invite link -> host receives native "A player joined" notification.
    await guest.goto(inviteHref)
    await expect(guest.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })
    await expect.poll(async () => (await readHarness(host)).notifications.length, { timeout: 10_000 }).toBe(1)
    const joinNotif = (await readHarness(host)).notifications[0]
    expect(joinNotif.title).toBe('Star Catch')
    expect(joinNotif.body).toBe('A player joined')

    // Guest leaves cleanly -> host receives native "A player left" notification under the same per-peer tag.
    await guest.keyboard.press('Shift+Tab')
    await guest.getByRole('button', { name: 'Session', exact: true }).click()
    await guest.getByRole('button', { name: 'Play solo', exact: true }).click()
    await expect(guest.locator('canvas[data-sandbox]')).toHaveAttribute('data-role', 'solo')
    await expect(guest.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
    await expect(guest).not.toHaveURL(/#join=/)
    await expect.poll(async () => (await readHarness(host)).notifications.length, { timeout: 10_000 }).toBe(2)
    const leaveNotif = (await readHarness(host)).notifications[1]
    expect(leaveNotif.title).toBe('Star Catch')
    expect(leaveNotif.body).toBe('A player left')
    expect(leaveNotif.tag).toBe(joinNotif.tag)

    // Clicking the notification focuses the host window and closes the notification.
    await host.evaluate(() => {
      ;(window as unknown as { __notifHarness: { clickLast: () => boolean } }).__notifHarness.clickLast()
    })
    const afterClick = await readHarness(host)
    expect(afterClick.focusCalls).toBe(1)
    expect(afterClick.notifications[1].closed).toBe(true)
  } finally {
    await hostCtx.close()
    await guestCtx.close()
    await seed.close()
  }
})
