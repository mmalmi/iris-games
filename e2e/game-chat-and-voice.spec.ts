import { once } from 'node:events'
import { chromium, expect, test, type BrowserContext, type Page, type WebSocketRoute } from '@playwright/test'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { WebSocket } from 'ws'
import { buildPublishedWasmGame, type PublishedWasmGame } from '../tests/wasm-fixture'
import { startLocalFipsWebSocketSeed } from './fixtures/localFipsWebSocketSeed'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const chatField = (page: Page) => page.getByLabel('Chat message')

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

function createInMemoryRelay(initialEvents: Event[] = []) {
  const stored: Event[] = [...initialEvents]
  const observed: Event[] = []
  const subs = new Map<WebSocketRoute, Map<string, Record<string, unknown>>>()

  const matches = (ev: Event, filter: Record<string, unknown>) => {
    const kinds = filter.kinds as number[] | undefined
    if (kinds && !kinds.includes(ev.kind)) return false
    const authors = filter.authors as string[] | undefined
    if (authors && !authors.includes(ev.pubkey)) return false
    const pTags = filter['#p'] as string[] | undefined
    if (pTags && !ev.tags.some((t) => t[0] === 'p' && pTags.includes(t[1]))) return false
    const dTags = filter['#d'] as string[] | undefined
    if (dTags && !ev.tags.some((t) => t[0] === 'd' && dTags.includes(t[1]))) return false
    return true
  }

  return {
    observed,
    attach(ws: WebSocketRoute) {
      const sockSubs = new Map<string, Record<string, unknown>>()
      subs.set(ws, sockSubs)
      ws.onClose(() => subs.delete(ws))
      ws.onMessage((raw) => {
        const frame = JSON.parse(String(raw))
        if (frame[0] === 'REQ') {
          const [, id, ...filters] = frame as [string, string, ...Record<string, unknown>[]]
          const filter = filters[0] ?? {}
          sockSubs.set(id, filter)
          for (const ev of stored) {
            if (filters.some((f) => matches(ev, f))) {
              ws.send(JSON.stringify(['EVENT', id, ev]))
            }
          }
          ws.send(JSON.stringify(['EOSE', id]))
        } else if (frame[0] === 'CLOSE') {
          sockSubs.delete(frame[1])
        } else if (frame[0] === 'EVENT') {
          const ev = frame[1] as Event
          observed.push(ev)
          if (ev.kind < 20000 || ev.kind >= 30000) stored.push(ev)
          ws.send(JSON.stringify(['OK', ev.id, true, '']))
          for (const [otherWs, otherSubs] of subs) {
            for (const [subId, filter] of otherSubs) {
              if (matches(ev, filter)) {
                try {
                  otherWs.send(JSON.stringify(['EVENT', subId, ev]))
                } catch {
                  /* ignore closed peer socket */
                }
              }
            }
          }
        }
      })
    },
  }
}

async function wireGameContext(
  ctx: BrowserContext,
  game: PublishedWasmGame,
  seedUrl: string,
  relay: ReturnType<typeof createInMemoryRelay>,
) {
  await ctx.route(/^https:\/\/cdn\.iris\.to\//, async (r) => {
    const hex = r.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    const bytes = hex ? await game.getBlock(hex) : null
    if (!bytes) return r.abort()
    return r.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
  })
  await ctx.routeWebSocket('**/*', (ws) => {
    const url = new URL(ws.url()).href
    if (url === 'wss://fips1.iris.to/fips') return void bridgeFipsSeed(ws, seedUrl)
    if (new URL(url).pathname === '/fips') return void ws.close()
    relay.attach(ws)
  })
}

async function attachNip07Signer(page: Page, sk: Uint8Array) {
  const pubkey = getPublicKey(sk)
  await page.exposeFunction('__testSignEvent', (draft: Parameters<typeof finalizeEvent>[0]) =>
    finalizeEvent(draft, sk),
  )
  await page.addInitScript((pk) => {
    ;(window as unknown as { nostr?: unknown }).nostr = {
      getPublicKey: async () => pk,
      signEvent: async (draft: unknown) =>
        (window as unknown as { __testSignEvent: (d: unknown) => Promise<unknown> }).__testSignEvent(draft),
    }
  }, pubkey)
  return pubkey
}

test('3-player multiplayer game chat delivers messages across host and all guests in both HUD and Chat panel', async ({
  browser,
  baseURL,
}) => {
  const seed = await startLocalFipsWebSocketSeed()
  const game = await buildPublishedWasmGame({
    name: 'chat-trio',
    title: 'Chat Trio',
    description: 'Three-player game chat verification.',
    multiplayer: true,
    maxPlayers: 6,
  })
  const relay = createInMemoryRelay([game.listingEvent])
  const hostCtx = await browser.newContext()
  const aliceCtx = await browser.newContext()
  const bobCtx = await browser.newContext()
  try {
    await Promise.all([
      wireGameContext(hostCtx, game, seed.url, relay),
      wireGameContext(aliceCtx, game, seed.url, relay),
      wireGameContext(bobCtx, game, seed.url, relay),
    ])

    const host = await hostCtx.newPage()
    const alice = await aliceCtx.newPage()
    const bob = await bobCtx.newPage()

    await host.goto(baseURL + game.playPath)
    await expect(host.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })
    await host.keyboard.press('Shift+Tab')
    await button(host, 'Multiplayer').click()
    await button(host, 'Host online').click()
    const inviteInput = host.getByLabel('Invite link')
    await expect(inviteInput).toBeVisible({ timeout: 15_000 })
    const inviteHref = await inviteInput.inputValue()
    await host.keyboard.press('Escape')

    await Promise.all([alice.goto(inviteHref), bob.goto(inviteHref)])
    await expect(alice.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })
    await expect(bob.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })

    // All three players see 3 players connected.
    await host.keyboard.press('t')
    await expect(host.getByRole('dialog', { name: 'Chat' }).getByText('3 players', { exact: true })).toBeVisible({
      timeout: 12_000,
    })

    // 1. Host sends -> Alice and Bob both see it in HUD chat.
    await chatField(host).fill('host says hi to both')
    await chatField(host).press('Enter')
    await expect(host.getByRole('log')).toContainText('host says hi to both')
    await expect(alice.getByTestId('hud-chat')).toContainText('host says hi to both', { timeout: 10_000 })
    await expect(bob.getByTestId('hud-chat')).toContainText('host says hi to both', { timeout: 10_000 })

    // 2. Alice opens chat, verifies 3 players + host's message, and sends -> Host and Bob both see it!
    await alice.keyboard.press('t')
    await expect(alice.getByRole('dialog', { name: 'Chat' }).getByText('3 players', { exact: true })).toBeVisible({
      timeout: 10_000,
    })
    await expect(alice.getByRole('log')).toContainText('host says hi to both')
    await chatField(alice).fill('alice checking in')
    await chatField(alice).press('Enter')
    await expect(alice.getByRole('log')).toContainText('alice checking in')
    await expect(host.getByRole('log')).toContainText('alice checking in', { timeout: 10_000 })
    await expect(bob.getByTestId('hud-chat')).toContainText('alice checking in', { timeout: 10_000 })

    // 3. Bob opens chat, sees both prior messages, and replies -> Host and Alice both see it!
    await bob.keyboard.press('t')
    await expect(bob.getByRole('dialog', { name: 'Chat' }).getByText('3 players', { exact: true })).toBeVisible({
      timeout: 10_000,
    })
    await expect(bob.getByRole('log')).toContainText('host says hi to both')
    await expect(bob.getByRole('log')).toContainText('alice checking in')
    await chatField(bob).fill('bob loud and clear')
    await chatField(bob).press('Enter')
    await expect(host.getByRole('log')).toContainText('bob loud and clear', { timeout: 10_000 })
    await expect(alice.getByRole('log')).toContainText('bob loud and clear', { timeout: 10_000 })
    // Alice never received a duplicate echo of her own message.
    await expect(alice.getByRole('log').getByText('alice checking in')).toHaveCount(1)

    // Zero Nostr relay events published for in-game session chat.
    expect(relay.observed).toEqual([])
  } finally {
    await hostCtx.close()
    await aliceCtx.close()
    await bobCtx.close()
    await seed.close()
  }
})

test('same-account two-tab multiplayer session keeps client roster active so both tabs see each others chat', async ({
  browser,
  baseURL,
}) => {
  const seed = await startLocalFipsWebSocketSeed()
  const sharedSk = generateSecretKey()
  const game = await buildPublishedWasmGame({
    name: 'same-acct-chat',
    title: 'Same Account Chat',
    description: 'Regression test for same-profile client roster.',
    multiplayer: true,
    maxPlayers: 6,
  })
  const relay = createInMemoryRelay([game.listingEvent])
  const hostCtx = await browser.newContext()
  const guestCtx = await browser.newContext()
  try {
    await Promise.all([
      wireGameContext(hostCtx, game, seed.url, relay),
      wireGameContext(guestCtx, game, seed.url, relay),
    ])

    const host = await hostCtx.newPage()
    const guest = await guestCtx.newPage()
    await Promise.all([attachNip07Signer(host, sharedSk), attachNip07Signer(guest, sharedSk)])

    await host.goto(baseURL + game.playPath)
    await expect(host.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })
    await host.keyboard.press('Shift+Tab')
    await button(host, 'Multiplayer').click()
    await button(host, 'Host online').click()
    const inviteInput = host.getByLabel('Invite link')
    await expect(inviteInput).toBeVisible({ timeout: 15_000 })
    const inviteHref = await inviteInput.inputValue()
    await host.keyboard.press('Escape')

    await guest.goto(inviteHref)
    await expect(guest.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })

    // Wait for signed identity proofs to exchange and verify the guest STILL keeps 2 players & session roster.
    await expect(guest.getByTestId('session-roster')).toBeVisible({ timeout: 10_000 })
    await guest.waitForTimeout(500)
    await expect(guest.getByTestId('session-roster')).toBeVisible()

    await guest.keyboard.press('t')
    await expect(guest.getByRole('dialog', { name: 'Chat' }).getByText('2 players', { exact: true })).toBeVisible({
      timeout: 10_000,
    })
    await chatField(guest).fill('guest tab same profile')
    await expect(button(guest, 'Send')).toBeEnabled()
    await chatField(guest).press('Enter')

    await expect(host.getByTestId('hud-chat')).toContainText('guest tab same profile', { timeout: 10_000 })
    await host.keyboard.press('t')
    await expect(host.getByRole('log')).toContainText('guest tab same profile')
    await chatField(host).fill('host tab replies back')
    await chatField(host).press('Enter')
    await expect(guest.getByRole('log')).toContainText('host tab replies back', { timeout: 10_000 })
  } finally {
    await hostCtx.close()
    await guestCtx.close()
    await seed.close()
  }
})

for (const netMode of ['mesh', 'elected'] as const) {
  test(`shared world (${netMode}) game chat delivers messages between players in real browsers`, async ({
    browser,
    baseURL,
  }) => {
    const seed = await startLocalFipsWebSocketSeed()
    const game = await buildPublishedWasmGame({
      name: `world-chat-${netMode}`,
      title: `World Chat ${netMode}`,
      description: `Shared world ${netMode} chat test.`,
      multiplayer: true,
      netMode,
      maxPlayers: 4,
    })
    const relay = createInMemoryRelay([game.listingEvent])
    const ctxA = await browser.newContext()
    const ctxB = await browser.newContext()
    try {
      await Promise.all([
        wireGameContext(ctxA, game, seed.url, relay),
        wireGameContext(ctxB, game, seed.url, relay),
      ])

      const pageA = await ctxA.newPage()
      const pageB = await ctxB.newPage()

      await pageA.goto(baseURL + game.playPath)
      await expect(pageA.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })
      await pageA.keyboard.press('Shift+Tab')
      await button(pageA, 'Multiplayer').click()
      const mpA = pageA.getByRole('dialog', { name: 'Multiplayer' })
      await mpA.getByRole('tab', { name: 'Shared world' }).click()
      await mpA.getByRole('button', { name: 'Create shared world', exact: true }).click()
      const worldInput = mpA.getByLabel('Shared world link')
      await expect(worldInput).toHaveValue(/[&#?]world=[0-9a-f]{64}$/, { timeout: 15_000 })
      const worldUrl = await worldInput.inputValue()
      await mpA.getByRole('button', { name: 'Close' }).click()

      await pageB.goto(worldUrl)
      await expect(pageA.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })
      await expect(pageB.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })
      await expect(pageA.locator('canvas[data-sandbox]')).toHaveAttribute('data-peers', '1', { timeout: 15_000 })
      await expect(pageB.locator('canvas[data-sandbox]')).toHaveAttribute('data-peers', '1', { timeout: 15_000 })

      await pageA.keyboard.press('t')
      await expect(pageA.getByRole('dialog', { name: 'Chat' }).getByText('2 players', { exact: true })).toBeVisible({
        timeout: 10_000,
      })
      await chatField(pageA).fill(`hello ${netMode} world!`)
      await chatField(pageA).press('Enter')
      await expect(pageB.getByTestId('hud-chat')).toContainText(`hello ${netMode} world!`, { timeout: 10_000 })

      await pageB.keyboard.press('t')
      await expect(pageB.getByRole('log')).toContainText(`hello ${netMode} world!`)
      await chatField(pageB).fill(`reply in ${netMode} world!`)
      await chatField(pageB).press('Enter')
      await expect(pageA.getByRole('log')).toContainText(`reply in ${netMode} world!`, { timeout: 10_000 })
    } finally {
      await ctxA.close()
      await ctxB.close()
      await seed.close()
    }
  })
}

test('in-game voicechat shows live mic level and speaking indicators across HUD, Overlay, Chat, and remote peers', async ({
  baseURL,
}) => {
  const seed = await startLocalFipsWebSocketSeed()
  const game = await buildPublishedWasmGame({
    name: 'voice-indicators',
    title: 'Voice Indicators',
    description: 'Multiplayer voice indicator E2E test.',
    multiplayer: true,
    maxPlayers: 6,
  })
  const relay = createInMemoryRelay([game.listingEvent])
  const voiceBrowser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--enable-unsafe-swiftshader',
    ],
  })
  const hostCtx = await voiceBrowser.newContext({ permissions: ['microphone'] })
  const guestCtx = await voiceBrowser.newContext({ permissions: ['microphone'] })
  const guest2Ctx = await voiceBrowser.newContext({ permissions: ['microphone'] })
  try {
    await Promise.all([
      wireGameContext(hostCtx, game, seed.url, relay),
      wireGameContext(guestCtx, game, seed.url, relay),
      wireGameContext(guest2Ctx, game, seed.url, relay),
    ])

    const host = await hostCtx.newPage()
    const guest = await guestCtx.newPage()
    await host.goto(baseURL + game.playPath)
    await expect(host.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })
    await host.keyboard.press('Shift+Tab')
    await button(host, 'Multiplayer').click()
    await button(host, 'Host online').click()
    const inviteInput = host.getByLabel('Invite link')
    await expect(inviteInput).toBeVisible({ timeout: 15_000 })
    const inviteHref = await inviteInput.inputValue()
    await host.keyboard.press('Escape')

    await guest.goto(inviteHref)
    await expect(guest.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })
    await expect(host.getByTestId('session-roster')).toBeVisible({ timeout: 10_000 })
    await expect(guest.getByTestId('session-roster')).toBeVisible({ timeout: 10_000 })

    // 1. Enable mic in Chat panel -> live mic level meter activates.
    await host.keyboard.press('t')
    await host.getByRole('button', { name: /Mic off/i }).click()
    const chatMeter = host.getByTestId('session-mic-meter').getByRole('meter')
    await expect(chatMeter).toBeVisible({ timeout: 10_000 })
    await expect
      .poll(async () => Number(await chatMeter.getAttribute('aria-valuenow')), { timeout: 8_000 })
      .toBeGreaterThan(0)

    // 2. Return to gameplay -> HUD mic pill shows live level bars; holding V transmits & shows speaking badges on BOTH screens.
    await host.keyboard.press('Escape')
    const micPill = host.getByTestId('mic-indicator-pill')
    await expect(micPill).toBeVisible()
    await expect(micPill.getByTestId('hud-mic-bars')).toBeVisible()
    await expect
      .poll(async () => Number(await micPill.getAttribute('data-mic-level')), { timeout: 8_000 })
      .toBeGreaterThan(0)

    await host.keyboard.down('KeyV')
    await expect(micPill).toHaveAttribute('data-transmitting', 'true', { timeout: 5_000 })
    await expect(host.getByTestId('roster-self').locator('.speaking-tag')).toBeVisible({ timeout: 5_000 })
    await expect(guest.getByTestId('session-roster').locator('.roster-player .speaking-tag')).toBeVisible({
      timeout: 8_000,
    })
    await host.keyboard.up('KeyV')
    await expect(micPill).toHaveAttribute('data-transmitting', 'false', { timeout: 5_000 })

    // 3. Open Overlay (Shift+Tab) -> live mic bars visible AND holding V works inside Overlay!
    await host.keyboard.press('Shift+Tab')
    const overlayMeter = host.getByTestId('overlay-mic-meter')
    await expect(overlayMeter).toBeVisible()
    await expect
      .poll(async () => Number(await overlayMeter.getAttribute('data-mic-level')), { timeout: 8_000 })
      .toBeGreaterThan(0)
    await host.keyboard.down('KeyV')
    await expect(host.getByTestId('overlay-voice-mic')).toHaveClass(/voice-hot/, { timeout: 5_000 })
    await expect(host.getByTestId('overlay-players-card').getByTestId('overlay-self').locator('.speaking-tag')).toBeVisible({ timeout: 5_000 })
    await host.keyboard.up('KeyV')

    // 4. Switch to continuous Voice activity (open) mic mode -> transmits automatically with HUD & remote speaking badges!
    await host.getByTestId('overlay-voice-mode').click()
    await host.keyboard.press('Escape')
    await expect
      .poll(async () => await micPill.getAttribute('data-transmitting'), { timeout: 8_000 })
      .toBe('true')
    await expect(guest.getByTestId('session-roster').locator('.roster-player .speaking-tag')).toBeVisible({
      timeout: 8_000,
    })

    // Session Chat also exposes the Hold V / Voice auto toggle directly.
    await host.getByTestId('hud-chat').click()
    const chatModeBtn = host.getByTestId('session-chat-mic-mode')
    await expect(chatModeBtn).toBeVisible()
    await expect(chatModeBtn).toHaveAttribute('aria-pressed', 'true')
    await chatModeBtn.click()
    await expect(chatModeBtn).toHaveAttribute('aria-pressed', 'false')
    await chatModeBtn.click()
    await expect(chatModeBtn).toHaveAttribute('aria-pressed', 'true')
    await host.keyboard.press('Escape')

    // 5. Fresh player with voiceSpeak pre-enabled in Settings joins via invite link -> HUD mic indicator works automatically!
    const guest2 = await guest2Ctx.newPage()
    await guest2.addInitScript(() => {
      localStorage.setItem(
        'iris-games.settings.v1',
        JSON.stringify({ voiceSpeak: true, voiceListen: true, micMode: 'open' }),
      )
    })
    await guest2.goto(inviteHref)
    await expect(guest2.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })
    const g2Pill = guest2.getByTestId('mic-indicator-pill')
    await expect(g2Pill).toBeVisible({ timeout: 10_000 })
    await expect
      .poll(async () => Number(await g2Pill.getAttribute('data-mic-level')), { timeout: 8_000 })
      .toBeGreaterThan(0)
    await expect
      .poll(async () => await g2Pill.getAttribute('data-transmitting'), { timeout: 8_000 })
      .toBe('true')
    await expect(host.getByTestId('session-roster').locator('.roster-player .speaking-tag')).toBeVisible({
      timeout: 8_000,
    })

    // 5b. Host mutes guest2 in the Players overlay -> suppresses guest2's speaking indicator & chat locally (not Nostr mute), unmute restores it!
    await guest2.keyboard.press('t')
    await guest2.getByLabel('Chat message').fill('hello before mute')
    await guest2.getByLabel('Chat message').press('Enter')
    await guest2.keyboard.press('Escape')
    await expect(host.getByTestId('hud-chat')).toContainText('hello before mute', { timeout: 8_000 })

    await host.keyboard.press('Shift+Tab')
    const muteButtons = host.getByTestId('overlay-players-card').getByTestId('overlay-mute-player')
    await expect(muteButtons).toHaveCount(2, { timeout: 8_000 })
    // Mute both remote guests so guest2's open mic + chat are silenced locally.
    await muteButtons.nth(0).click()
    await muteButtons.nth(1).click()
    await expect(muteButtons.nth(0)).toHaveAttribute('aria-pressed', 'true')
    await expect(muteButtons.nth(1)).toHaveAttribute('aria-pressed', 'true')
    await host.keyboard.press('Escape')
    await expect(host.getByTestId('session-roster').locator('.roster-player .speaking-tag')).toHaveCount(0, {
      timeout: 5_000,
    })
    await expect(host.getByTestId('hud-chat')).not.toContainText('hello before mute')

    // Unmute both players -> messages & speaking resume cleanly.
    await host.keyboard.press('Shift+Tab')
    await muteButtons.nth(0).click()
    await muteButtons.nth(1).click()
    await host.keyboard.press('Escape')
    await expect(host.getByTestId('hud-chat')).toContainText('hello before mute', { timeout: 5_000 })

    // 6. Fresh player with voiceSpeak pre-enabled in PTT mode does NOT acquire mic on join; pressing V arms it on demand.
    const pttCtx = await voiceBrowser.newContext({ permissions: ['microphone'] })
    const promptCtx = await voiceBrowser.newContext()
    try {
      await Promise.all([
        wireGameContext(pttCtx, game, seed.url, relay),
        wireGameContext(promptCtx, game, seed.url, relay),
      ])
      const pttGuest = await pttCtx.newPage()
      await pttGuest.addInitScript(() => {
        localStorage.setItem(
          'iris-games.settings.v1',
          JSON.stringify({ voiceSpeak: true, voiceListen: true, micMode: 'ptt' }),
        )
        let gumCalls = 0
        const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
        navigator.mediaDevices.getUserMedia = (constraints) => {
          gumCalls++
          ;(window as unknown as { __gumCalls: number }).__gumCalls = gumCalls
          return orig(constraints)
        }
        ;(window as unknown as { __gumCalls: number }).__gumCalls = 0
      })
      await pttGuest.goto(inviteHref)
      await expect(pttGuest.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })
      await expect(pttGuest.getByTestId('mic-standby-pill')).toBeVisible({ timeout: 10_000 })
      expect(await pttGuest.evaluate(() => (window as unknown as { __gumCalls: number }).__gumCalls)).toBe(0)

      // Pressing V activates mic capture on demand.
      await pttGuest.keyboard.down('KeyV')
      await expect(pttGuest.getByTestId('mic-indicator-pill')).toBeVisible({ timeout: 10_000 })
      expect(await pttGuest.evaluate(() => (window as unknown as { __gumCalls: number }).__gumCalls)).toBeGreaterThan(0)
      await pttGuest.keyboard.up('KeyV')

      // 7. Fresh player with voiceSpeak open mode whose mic permission is still 'prompt' does NOT prompt on join.
      const promptGuest = await promptCtx.newPage()
      await promptGuest.addInitScript(() => {
        localStorage.setItem(
          'iris-games.settings.v1',
          JSON.stringify({ voiceSpeak: true, voiceListen: true, micMode: 'open' }),
        )
        let gumCalls = 0
        Object.defineProperty(navigator, 'permissions', {
          configurable: true,
          value: {
            query: async () => ({ state: 'prompt' }),
          },
        })
        const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
        navigator.mediaDevices.getUserMedia = (constraints) => {
          gumCalls++
          ;(window as unknown as { __gumCalls: number }).__gumCalls = gumCalls
          return orig(constraints)
        }
        ;(window as unknown as { __gumCalls: number }).__gumCalls = 0
      })
      await promptGuest.goto(inviteHref)
      await expect(promptGuest.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', {
        timeout: 15_000,
      })
      await expect(promptGuest.getByTestId('mic-allow-pill')).toBeVisible({ timeout: 10_000 })
      expect(await promptGuest.evaluate(() => (window as unknown as { __gumCalls: number }).__gumCalls)).toBe(0)
    } finally {
      await pttCtx.close()
      await promptCtx.close()
    }
  } finally {
    await hostCtx.close()
    await guestCtx.close()
    await guest2Ctx.close()
    await voiceBrowser.close()
    await seed.close()
  }
})

test('touch viewport shows HUD chat and live touch mic indicator pill', async ({ baseURL }) => {
  const seed = await startLocalFipsWebSocketSeed()
  const game = await buildPublishedWasmGame({
    name: 'touch-chat-voice',
    title: 'Touch Chat Voice',
    description: 'Touch chat and voice HUD test.',
    multiplayer: true,
    maxPlayers: 4,
    touchControls: 'dpad',
  })
  const relay = createInMemoryRelay([game.listingEvent])
  const voiceBrowser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--enable-unsafe-swiftshader',
    ],
  })
  const hostCtx = await voiceBrowser.newContext({ permissions: ['microphone'] })
  const mobileCtx = await voiceBrowser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    permissions: ['microphone'],
  })
  try {
    await Promise.all([
      wireGameContext(hostCtx, game, seed.url, relay),
      wireGameContext(mobileCtx, game, seed.url, relay),
    ])

    const host = await hostCtx.newPage()
    const mobile = await mobileCtx.newPage()

    await host.goto(baseURL + game.playPath)
    await expect(host.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })
    await host.keyboard.press('Shift+Tab')
    await button(host, 'Multiplayer').click()
    await button(host, 'Host online').click()
    const inviteHref = await host.getByLabel('Invite link').inputValue({ timeout: 15_000 })
    await host.keyboard.press('Escape')

    await mobile.goto(inviteHref)
    await expect(mobile.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })

    // Host sends chat -> touch player sees it in top-left HUD chat chip and taps to reply.
    await host.keyboard.press('t')
    await expect(host.getByRole('dialog', { name: 'Chat' }).getByText('2 players', { exact: true })).toBeVisible({
      timeout: 10_000,
    })
    await chatField(host).fill('hi mobile player')
    await chatField(host).press('Enter')

    const mobileHudChat = mobile.getByTestId('hud-chat')
    await expect(mobileHudChat).toBeVisible({ timeout: 10_000 })
    await expect(mobileHudChat).toContainText('hi mobile player')
    const mobileRosterBox = await mobile.getByTestId('session-roster').boundingBox()
    const mobileChatBox = await mobileHudChat.boundingBox()
    expect(mobileChatBox!.x + mobileChatBox!.width).toBeLessThanOrEqual(mobileRosterBox!.x)
    await mobileHudChat.tap()
    await expect(mobile.getByRole('log')).toContainText('hi mobile player')
    await chatField(mobile).fill('hi from phone!')
    await mobile.getByRole('button', { name: 'Send', exact: true }).tap()
    await expect(host.getByRole('log')).toContainText('hi from phone!', { timeout: 10_000 })

    // Enable mic on touch player -> return to game -> Hold-to-talk pill with live bars is visible.
    await mobile.getByRole('button', { name: /Mic off/i }).tap()
    await mobile.getByRole('button', { name: 'Close', exact: true }).tap()
    const mobilePill = mobile.getByTestId('mic-indicator-pill')
    await expect(mobilePill).toBeVisible({ timeout: 10_000 })
    await expect(mobilePill).toContainText('Hold to talk')
    await expect(mobilePill.getByTestId('hud-mic-bars')).toBeVisible()
  } finally {
    await hostCtx.close()
    await mobileCtx.close()
    await voiceBrowser.close()
    await seed.close()
  }
})

test('host can kick a player from the Shift+Tab players list while guests cannot', async ({ browser, baseURL }) => {
  const seed = await startLocalFipsWebSocketSeed()
  const game = await buildPublishedWasmGame({
    name: 'kick-arena',
    title: 'Kick Arena',
    description: 'Host kick verification.',
    multiplayer: true,
    maxPlayers: 4,
  })
  const relay = createInMemoryRelay([game.listingEvent])
  const hostCtx = await browser.newContext()
  const guestCtx = await browser.newContext()
  try {
    await Promise.all([
      wireGameContext(hostCtx, game, seed.url, relay),
      wireGameContext(guestCtx, game, seed.url, relay),
    ])
    const host = await hostCtx.newPage()
    const guest = await guestCtx.newPage()

    await host.goto(baseURL + game.playPath)
    await expect(host.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })
    await host.keyboard.press('Shift+Tab')
    await button(host, 'Multiplayer').click()
    await button(host, 'Host online').click()
    const inviteInput = host.getByLabel('Invite link')
    await expect(inviteInput).toBeVisible({ timeout: 15_000 })
    const inviteHref = await inviteInput.inputValue()
    await host.keyboard.press('Escape')
    await expect(inviteInput).toBeHidden()

    await guest.goto(inviteHref)
    await expect(guest.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })

    // Guest opens Shift+Tab overlay -> sees Host row and Mute, but never Kick.
    await guest.keyboard.press('Shift+Tab')
    const guestPlayers = guest.locator('.overlay-players-list')
    await expect(guestPlayers.getByTestId('overlay-player-row')).toHaveCount(1, { timeout: 10_000 })
    await expect(guestPlayers.getByTestId('overlay-kick-player')).toHaveCount(0)
    await guest.keyboard.press('Escape')

    // Host opens Shift+Tab overlay -> kicks the guest cleanly.
    await host.keyboard.press('Shift+Tab')
    const hostPlayers = host.locator('.overlay-players-list')
    await expect(hostPlayers.getByTestId('overlay-player-row')).toHaveCount(1, { timeout: 10_000 })
    const kickBtn = hostPlayers.getByTestId('overlay-kick-player')
    await expect(kickBtn).toBeVisible()
    await kickBtn.click()

    // Guest is removed on host (which stays hosting) and immediately disconnected on guest.
    await expect(hostPlayers.getByTestId('overlay-player-row')).toHaveCount(0, { timeout: 10_000 })
    await expect(host.locator('canvas[data-sandbox]')).toHaveAttribute('data-net', 'hosting')
    await expect(guest.locator('canvas[data-sandbox]')).toHaveAttribute('data-net', 'closed', { timeout: 10_000 })
  } finally {
    await hostCtx.close()
    await guestCtx.close()
    await seed.close()
  }
})

test('stale lazy chunks on T chat or voice unlock never reload or drop an active multiplayer game', async ({
  browser,
  baseURL,
}) => {
  const seed = await startLocalFipsWebSocketSeed()
  const game = await buildPublishedWasmGame({
    name: 'chat-stale-chunk',
    title: 'Chat Stale Chunk',
    description: 'Stale chunk regression guard.',
    multiplayer: true,
    maxPlayers: 4,
  })
  const relay = createInMemoryRelay([game.listingEvent])
  const hostCtx = await browser.newContext()
  const guestCtx = await browser.newContext()
  try {
    await Promise.all([
      wireGameContext(hostCtx, game, seed.url, relay),
      wireGameContext(guestCtx, game, seed.url, relay),
    ])
    const host = await hostCtx.newPage()
    const guest = await guestCtx.newPage()

    await host.goto(baseURL + game.playPath)
    await expect(host.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })
    await host.keyboard.press('Shift+Tab')
    await button(host, 'Multiplayer').click()
    await button(host, 'Host online').click()
    const inviteInput = host.getByLabel('Invite link')
    await expect(inviteInput).toBeVisible({ timeout: 15_000 })
    const inviteHref = await inviteInput.inputValue()
    await host.keyboard.press('Escape')
    await expect(inviteInput).toBeHidden()

    await guest.goto(inviteHref)
    await expect(guest.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })
    await expect(guest.locator('canvas[data-sandbox]')).toHaveAttribute('data-net', 'connected', { timeout: 15_000 })
    await expect(host.locator('canvas[data-sandbox]')).toHaveAttribute('data-peers', '1', { timeout: 15_000 })

    // Mark the live page instance so any unexpected reload is caught immediately.
    await guest.evaluate(() => {
      ;(window as unknown as Record<string, boolean>).__irisNoReload = true
    })

    // Simulate a fresh deployment replacing hashed lazy chunks while the player is in-game.
    const blockLazyChunks = (route: import('@playwright/test').Route) =>
      route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not found' })
    await guest.route('**/assets/SessionChat-*.js', blockLazyChunks)
    await guest.route('**/assets/voice-engine-*.js', blockLazyChunks)
    await guest.route('**/assets/SignIn-*.js', blockLazyChunks)

    // Gesture unlock attempts lazy voice-engine import; pressing T attempts lazy SessionChat import.
    await guest.locator('canvas[data-sandbox]').click()
    await guest.keyboard.press('KeyT')

    const chatDialog = guest.locator('dialog[open]')
    await expect(chatDialog).toBeVisible({ timeout: 10_000 })
    await expect(chatDialog.getByRole('alert')).toContainText('Chat unavailable', { timeout: 10_000 })

    // Neither preload failure may reload the page or disconnect the player.
    expect(await guest.evaluate(() => Boolean((window as unknown as Record<string, boolean>).__irisNoReload))).toBe(true)
    await expect(guest.locator('canvas[data-sandbox]')).toHaveAttribute('data-net', 'connected')
    await expect(host.locator('canvas[data-sandbox]')).toHaveAttribute('data-peers', '1')

    // Opening Shift+Tab -> Sign in with a stale SignIn chunk also stays non-destructive.
    await guest.keyboard.press('Escape')
    await expect(chatDialog).toBeHidden()
    await guest.keyboard.press('Shift+Tab')
    const overlayBar = guest.getByTestId('iris-overlay-bar')
    await expect(overlayBar).toBeVisible()
    await overlayBar.locator('button.profile').click()
    const signInDialog = guest.locator('dialog[open]')
    await expect(signInDialog.getByRole('alert')).toContainText('Couldn’t load sign-in', { timeout: 10_000 })
    expect(await guest.evaluate(() => Boolean((window as unknown as Record<string, boolean>).__irisNoReload))).toBe(true)
    await expect(guest.locator('canvas[data-sandbox]')).toHaveAttribute('data-net', 'connected')
    await expect(host.locator('canvas[data-sandbox]')).toHaveAttribute('data-peers', '1')

    // Closing overlay and clearing the stale-chunk block lets the next T press recover cleanly.
    await guest.keyboard.press('Escape')
    await expect(signInDialog).toBeHidden()
    if (await overlayBar.isVisible()) await guest.keyboard.press('Shift+Tab')
    await expect(overlayBar).toBeHidden()
    await guest.unroute('**/assets/SessionChat-*.js', blockLazyChunks)
    await guest.unroute('**/assets/voice-engine-*.js', blockLazyChunks)
    await guest.unroute('**/assets/SignIn-*.js', blockLazyChunks)

    await guest.keyboard.press('KeyT')
    await expect(chatField(guest)).toBeVisible({ timeout: 10_000 })
    await chatField(guest).fill('still connected')
    await guest.getByRole('button', { name: 'Send', exact: true }).click()
    await host.keyboard.press('KeyT')
    await expect(host.getByRole('log')).toContainText('still connected', { timeout: 10_000 })
    expect(await guest.evaluate(() => Boolean((window as unknown as Record<string, boolean>).__irisNoReload))).toBe(true)
  } finally {
    await hostCtx.close()
    await guestCtx.close()
    await seed.close()
  }
})
