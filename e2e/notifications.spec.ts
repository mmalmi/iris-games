import { expect, test, type BrowserContext, type Page, type WebSocketRoute } from '@playwright/test'
import { buildPublishedWasmGame } from '../tests/wasm-fixture'

async function routeRelay(context: BrowserContext) {
  const subs = new Map<WebSocketRoute, { id: string; tag: string }>()
  await context.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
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

test('prompts notification permission once on first chat open, notifies in background, clicks focus chat, and respects Settings toggle', async ({
  page,
  context,
}) => {
  await routeRelay(context)
  await installNotificationHarness(page, 'default')

  await page.goto('/?games')
  await expect(page.getByRole('button', { name: 'All games', exact: true })).toBeVisible()

  // Never prompts on page load.
  expect((await readHarness(page)).permissionRequests).toBe(0)

  // Opening Chat for the first time prompts once and grants permission.
  await page.getByRole('button', { name: 'Chat', exact: true }).click()
  await expect(page.getByLabel('Chat message')).toBeFocused()
  await expect.poll(async () => (await readHarness(page)).permissionRequests).toBe(1)
  expect((await readHarness(page)).permission).toBe('granted')

  // Closing and reopening Chat never nags again.
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Chat', exact: true }).click()
  expect((await readHarness(page)).permissionRequests).toBe(1)

  // Connect both tabs to Store lobby chat.
  await page.getByRole('button', { name: 'Join online', exact: true }).click()
  const second = await context.newPage()
  try {
    await second.goto('/?games')
    await second.getByRole('button', { name: 'Chat', exact: true }).click()
    await second.getByRole('button', { name: 'Join online', exact: true }).click()
    await expect(page.getByText('2 here')).toBeVisible()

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
    expect(firstNotif.body).toBe('background ping!')
    expect(firstNotif.title).toContain('Store lobby')

    // Clicking the notification focuses the window, opens Chat, and focuses the message input.
    await page.evaluate(() => {
      ;(window as unknown as { __notifHarness: { clickLast: () => boolean } }).__notifHarness.clickLast()
    })
    await expect(page.getByLabel('Chat message')).toBeFocused()
    await expect(page.getByRole('log')).toContainText('background ping!')
    const afterClick = await readHarness(page)
    expect(afterClick.focusCalls).toBe(1)
    expect(afterClick.notifications[0].closed).toBe(true)

    // Message notifications switch in Settings is ON by default; turning it OFF mutes background alerts.
    await page.keyboard.press('Escape')
    await page.getByRole('link', { name: 'Settings', exact: true }).click()
    const notifSwitch = page.getByRole('switch', { name: 'Message notifications' })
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
    await page.waitForTimeout(300)
    expect((await readHarness(page)).notifications).toHaveLength(1)
  } finally {
    await second.close()
  }
})

test('clicking a background chat notification from a docked game expands the game and focuses its chat', async ({
  page,
  context,
}) => {
  const starCatch = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Docked game chat notification test.',
  })
  await context.route(/^https:\/\/cdn\.iris\.to\//, async (r) => {
    const hex = r.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    const bytes = hex ? await starCatch.getBlock(hex) : null
    if (!bytes) return r.abort()
    return r.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
  })
  await routeRelay(context)
  await installNotificationHarness(page, 'granted')

  await page.goto(starCatch.playPath)
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
  await page.keyboard.press('Shift+Tab')
  await page.getByRole('button', { name: 'Chat', exact: true }).click()
  await page.getByRole('button', { name: 'Join online', exact: true }).click()

  const second = await context.newPage()
  try {
    await second.goto(starCatch.playPath)
    await expect(second.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
    await second.keyboard.press('Shift+Tab')
    await second.getByRole('button', { name: 'Chat', exact: true }).click()
    await second.getByRole('button', { name: 'Join online', exact: true }).click()
    await expect(page.getByText('2 here')).toBeVisible()

    // Return to Store so Star Catch stays alive docked in the corner mini-player.
    await page.keyboard.press('Escape')
    await page.keyboard.press('Shift+Tab')
    await page.getByRole('link', { name: 'Games', exact: true }).click()
    await expect(page.getByTestId('mini-player')).toBeVisible()

    // Background the tab and send a Star Catch chat message from the second tab.
    await page.evaluate(() => {
      ;(window as unknown as { __notifHarness: { setBackground: (h: boolean, f: boolean) => void } }).__notifHarness.setBackground(
        true,
        false,
      )
    })
    await second.getByLabel('Chat message').fill('hop back in!')
    await second.getByLabel('Chat message').press('Enter')

    await expect.poll(async () => (await readHarness(page)).notifications.length).toBe(1)
    expect((await readHarness(page)).notifications[0].body).toBe('hop back in!')

    // Clicking the notification expands Star Catch back to fullscreen and focuses its Chat input.
    await page.evaluate(() => {
      ;(window as unknown as { __notifHarness: { clickLast: () => boolean } }).__notifHarness.clickLast()
    })
    await expect(page.getByTestId('game-player')).toBeVisible()
    await expect(page.getByLabel('Chat message')).toBeFocused()
    await expect(page.getByRole('log')).toContainText('hop back in!')
  } finally {
    await second.close()
  }
})
