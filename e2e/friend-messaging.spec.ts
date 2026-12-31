import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { expect, test, type BrowserContext, type Page, type WebSocketRoute } from '@playwright/test'
import { loadSharedLoginBundle } from './fixtures/sharedLoginBundle'
import { npubEncode } from 'nostr-tools/nip19'
import { matchFilters, type Filter } from 'nostr-tools/filter'
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type Event } from 'nostr-tools/pure'
import { WebSocket } from 'ws'
import * as nip44 from 'nostr-tools/nip44'
import { FRIEND_WRAP_KIND, PRESENCE_KIND, generatePresenceChannel } from '../src/presence'
import { FRIENDS_STORE_PREFIX } from '../src/friends-store'
import { SETTINGS_STORAGE_KEY } from '../src/playtime'
import { gameQuery } from '../src/haps-address'
import { buildSessionEvent } from '../src/sandbox/lobby'
import { PUBLIC_SOCIAL_ROOT } from '../src/publisher-trust'
import { buildPublishedWasmGame } from '../tests/wasm-fixture'
import { startLocalFipsWebSocketSeed } from './fixtures/localFipsWebSocketSeed'
import { seedPublicGraphAuthors } from './fixtures/socialGraph'

// A page may still ask for a file when its check ends. Answer it before the context closes, or it fails the check.
test.afterEach(({ context }) => context.unrouteAll({ behavior: 'wait' }))

const gamesOrigin = 'https://games.iris.to'
const loginOrigin = 'https://login.iris.to'

test.use({
  serviceWorkers: 'block',
  launchOptions: {
    args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
  },
})
test.setTimeout(60_000)

const bridge = `<!doctype html><script type="module">
  import { createSharedLoginBridgeHost, createSharedLoginVault } from '/identity.js'
  const vault = createSharedLoginVault({
    readState: async () => JSON.parse(sessionStorage.getItem('test-vault')) || { identities: [] },
    writeState: async value => sessionStorage.setItem('test-vault', JSON.stringify(value)),
  })
  createSharedLoginBridgeHost({ vault, allowedOrigins: ['${gamesOrigin}'] }).start()
</script>`

class MemoryRelay {
  readonly events: Event[] = []
  readonly published: Event[] = []
  pauseLivePresence = false
  private readonly clients = new Map<WebSocketRoute, Map<string, Filter[]>>()

  seed(event: Event) {
    this.events.push(event)
  }

  broadcast(ev: Event) {
    this.events.push(ev)
    if (this.pauseLivePresence && ev.kind === PRESENCE_KIND) return
    for (const [client, requests] of this.clients) {
      for (const [id, filters] of requests) {
        if (matchFilters(filters, ev)) client.send(JSON.stringify(['EVENT', id, ev]))
      }
    }
  }

  accept(socket: WebSocketRoute) {
    const subs = new Map<string, Filter[]>()
    this.clients.set(socket, subs)
    socket.onClose(() => this.clients.delete(socket))
    socket.onMessage((raw) => {
      if (typeof raw !== 'string') return
      const [op, a, ...rest] = JSON.parse(raw)
      if (op === 'CLOSE') subs.delete(a)
      if (op === 'REQ') {
        const filters = rest as Filter[]
        subs.set(a, filters)
        for (const ev of this.events) {
          if (matchFilters(filters, ev)) socket.send(JSON.stringify(['EVENT', a, ev]))
        }
        socket.send(JSON.stringify(['EOSE', a]))
      }
      if (op === 'EVENT') {
        const ev = a as Event
        const valid = verifyEvent(ev)
        socket.send(JSON.stringify(['OK', ev.id, valid, valid ? '' : 'bad sig']))
        if (!valid) return
        this.published.push(ev)
        this.broadcast(ev)
      }
    })
  }
}

async function bridgeFips(socket: WebSocketRoute, seedUrl: string) {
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

async function wireOrigin(
  context: BrowserContext,
  baseURL: string,
  relay: MemoryRelay,
  fipsSeedUrl?: string,
) {
  const headers = await readFile('dist/_headers', 'utf8')
  const csp = headers.match(/Content-Security-Policy: (.+)/i)?.[1]
  if (!csp) throw new Error('Missing production CSP')
  const kit = await loadSharedLoginBundle()
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (url.origin === gamesOrigin) {
      const response = await context.request.get(baseURL + url.pathname, { maxRedirects: 0, maxRetries: 3 })
      return route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': csp } })
    }
    if (url.href === loginOrigin + '/bridge.html') {
      return route.fulfill({ contentType: 'text/html', body: bridge })
    }
    if (url.href === loginOrigin + '/identity.js') {
      return route.fulfill({ contentType: 'text/javascript', body: kit })
    }
    return route.abort()
  })
  await context.routeWebSocket('**/*', (ws) => {
    const href = new URL(ws.url()).href
    if (fipsSeedUrl && href === 'wss://fips1.iris.to/fips') return void bridgeFips(ws, fipsSeedUrl)
    if (href === 'wss://fips2.iris.to/fips') return ws.close()
    if (
      href === 'wss://vault.iris.to/' ||
      href === 'wss://relay.damus.io/' ||
      href === 'wss://relay.primal.net/' ||
      href === 'wss://temp.iris.to/'
    ) {
      relay.accept(ws)
      return
    }
    ws.close()
  })
}

async function installExtensionSigner(page: Page, sk: Uint8Array, pk: string) {
  await page.exposeFunction('__signEvent', (draft: Parameters<typeof finalizeEvent>[0]) =>
    finalizeEvent(draft, sk),
  )
  await page.exposeFunction('__nip44Encrypt', (recipientPk: string, plaintext: string) =>
    nip44.v2.encrypt(plaintext, nip44.v2.utils.getConversationKey(sk, recipientPk)),
  )
  await page.exposeFunction('__nip44Decrypt', (senderPk: string, ciphertext: string) =>
    nip44.v2.decrypt(ciphertext, nip44.v2.utils.getConversationKey(sk, senderPk)),
  )
  await page.addInitScript((pubkey) => {
    if (location.hostname === 'games.iris.to') {
      Object.assign(window, {
        nostr: {
          getPublicKey: async () => pubkey,
          signEvent: async (draft: unknown) =>
            (window as unknown as { __signEvent: (d: unknown) => Promise<unknown> }).__signEvent(draft),
          nip44: {
            encrypt: async (recipientPk: string, plaintext: string) =>
              (window as unknown as { __nip44Encrypt: (p: string, t: string) => Promise<string> }).__nip44Encrypt(
                recipientPk,
                plaintext,
              ),
            decrypt: async (senderPk: string, ciphertext: string) =>
              (window as unknown as { __nip44Decrypt: (p: string, t: string) => Promise<string> }).__nip44Decrypt(
                senderPk,
                ciphertext,
              ),
          },
        },
      })
    }
  }, pk)
}

async function signInWithExtension(page: Page) {
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByRole('button', { name: 'Sign in with extension', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Your profile', exact: true })).toBeVisible()
}

test.describe('public profile mutes', () => {
  test.use({ hasTouch: true })

  test('confirms on the profile card and lets you unmute on the full profile', async ({ page, baseURL }) => {
    const key = generateSecretKey()
    const viewer = getPublicKey(key)
    const authorKey = generateSecretKey()
    const author = getPublicKey(authorKey)
    const relay = new MemoryRelay()
    const updates = () => relay.published.filter((event) => event.kind === 10000 && event.pubkey === viewer)
    const shotDir = process.env.CAPTURE_SHOTS
    const now = Math.floor(Date.now() / 1000)
    const game = await buildPublishedWasmGame({
      key: authorKey,
      name: 'star-catch',
      title: 'Star Catch',
      description: 'Catch the stars.',
      createdAt: now,
    })
    relay.seed(game.listingEvent)
    relay.seed(finalizeEvent({
      kind: 0, created_at: now, tags: [], content: JSON.stringify({ display_name: 'Iris Games Studio' }),
    }, authorKey))
    await wireOrigin(page.context(), baseURL!, relay)
    await seedPublicGraphAuthors(page, [author])
    await installExtensionSigner(page, key, viewer)
    await page.goto(gamesOrigin + '/?games')
    const publisher = page.locator(`article [data-publisher="${author}"]`).first()
    const profile = page.getByTestId('profile-page')
    const menu = page.getByRole('button', { name: 'Profile actions' })
    await publisher.click()
    await expect(profile).toBeVisible()
    await expect(page.getByTestId('profile-card')).toHaveCount(0)
    await expect(menu).toHaveCount(0)
    await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Store' }).click()
    await signInWithExtension(page)
    await page.getByRole('button', { name: 'Your profile', exact: true }).click()
    await page.getByRole('link', { name: 'View profile', exact: true }).click()
    await expect(profile.getByRole('button', { name: 'Edit profile' })).toBeVisible()
    await expect(menu).toHaveCount(0)
    await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Store' }).click()
    await publisher.click()
    await expect(profile).toContainText('Iris Games Studio')
    await menu.click()
    const mute = page.getByRole('button', { name: 'Mute publicly' })
    await expect(mute).toBeVisible()
    if (shotDir) await page.screenshot({ path: shotDir + '/mute-menu.png' })
    await page.keyboard.press('Escape')
    await expect(mute).toHaveCount(0)
    await expect(profile).toBeVisible()
    await menu.click()
    await mute.click()
    const confirmation = page.getByRole('dialog', { name: 'Mute Iris Games Studio publicly?' })
    await expect(confirmation).toContainText('Mute Iris Games Studio publicly?')
    await expect(confirmation).toContainText('Anyone can see')
    await expect(confirmation.getByRole('button', { name: 'Cancel' })).toBeFocused()
    if (shotDir) await page.screenshot({ path: shotDir + '/mute-confirm.png' })
    await page.keyboard.press('Escape')
    await expect(confirmation).toBeHidden()
    await expect(menu).toBeFocused()
    expect(updates()).toHaveLength(0)
    await menu.click()
    await mute.click()
    await confirmation.getByRole('button', { name: 'Mute publicly' }).click()
    await expect(profile).toContainText('Muted publicly.')
    expect(updates().at(-1)?.tags).toEqual([['p', author]])
    await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Store' }).click()
    await expect(publisher).toHaveCount(0)

    await page.setViewportSize({ width: 375, height: 780 })
    await page.goBack()
    await expect(profile).toBeVisible()
    await page.reload()
    await expect(profile.getByRole('heading', { name: 'Iris Games Studio' })).toBeVisible()
    await menu.tap()
    const unmute = page.getByRole('button', { name: 'Unmute', exact: true })
    await expect(unmute).toBeVisible()
    if (shotDir) await page.screenshot({ path: shotDir + '/unmute-menu.png' })
    await unmute.tap()
    const remove = page.getByRole('dialog', { name: 'Unmute Iris Games Studio?' })
    await expect(remove).toBeVisible()
    const bounds = await remove.boundingBox()
    expect(bounds!.x).toBeGreaterThan(0)
    expect(bounds!.x + bounds!.width).toBeLessThan(375)
    if (shotDir) await page.screenshot({ path: shotDir + '/unmute-confirm.png' })
    await remove.getByRole('button', { name: 'Cancel' }).tap()
    await expect(remove).toBeHidden()
    expect(new Set(updates().map((event) => event.id)).size).toBe(1)
    await menu.tap()
    await unmute.tap()
    await remove.getByRole('button', { name: 'Unmute' }).tap()
    await expect(profile).toContainText('Removed from your public mute list.')
    expect(updates().at(-1)?.tags).toEqual([])
    await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Store' }).tap()
    await expect(publisher).toBeVisible()
    await page.goto('about:blank')
    await page.context().unrouteAll({ behavior: 'wait' })
  })
})

test('private presence follows a late host sign-in and survives background hosting without a public room', async ({
  browser,
  page,
  baseURL,
}) => {
  const seed = await startLocalFipsWebSocketSeed()
  const hostContext = await browser.newContext({ serviceWorkers: 'block' })
  try {
    const host = await hostContext.newPage()
    const game = await buildPublishedWasmGame({
      name: 'night-flight', title: 'Night Flight', multiplayer: true, maxPlayers: 4,
    })
    const relay = new MemoryRelay()
    relay.seed(game.listingEvent)
    const player = () => {
      const key = generateSecretKey()
      return { key, pubkey: getPublicKey(key), channel: generatePresenceChannel() }
    }
    const alice = player()
    const bob = player()
    for (const [tab, self, friend] of [[page, alice, bob], [host, bob, alice]] as const) {
      await wireOrigin(tab.context(), baseURL!, relay, seed.url)
      await seedPublicGraphAuthors(tab, [game.author])
      await installExtensionSigner(tab, self.key, self.pubkey)
      const { channelPk, readSk, epoch } = friend.channel
      const doc = {
        v: 1, channel: self.channel,
        friends: [{
          pubkey: friend.pubkey, addedAt: Date.now(), grantedEpoch: self.channel.epoch,
          grant: { pubkey: friend.pubkey, channelPk, readSk, epoch },
        }],
      }
      await tab.addInitScript(({ key, value }) => {
        if (location.hostname === 'games.iris.to') localStorage.setItem(key, value)
      }, { key: FRIENDS_STORE_PREFIX + self.pubkey, value: JSON.stringify(doc) })
      await tab.clock.install()
    }
    await host.route(/^https:\/\/cdn\.iris\.to\//, async (route) => {
      const hex = new URL(route.request().url()).pathname.slice(1, 65)
      const data = await game.getBlock(hex)
      return data ? route.fulfill({ body: Buffer.from(data), headers: { 'access-control-allow-origin': '*' } }) : route.abort()
    })
    await page.goto(gamesOrigin + '/?games')
    await signInWithExtension(page)
    await page.getByRole('button', { name: 'Friends', exact: true }).click()
    const row = page.locator(`[data-friend="${bob.pubkey}"]`)
    await expect(row).toContainText('Offline')
    await host.goto(gamesOrigin + game.playPath)
    await expect(host.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })
    await host.keyboard.press('Shift+Tab')
    await host.getByRole('button', { name: 'Multiplayer', exact: true }).click()
    await host.getByRole('radio', { name: /Invite link/ }).click()
    await host.getByRole('button', { name: 'Host online', exact: true }).click()
    await expect(host.getByLabel('Invite link', { exact: true })).toBeVisible({ timeout: 15_000 })
    await expect(row).toContainText('Playing Night Flight')
    await expect(row).toContainText('Message')
    await host.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true })
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    const latest = () =>
      relay.published.filter((ev) => ev.pubkey === bob.channel.channelPk && ev.content).at(-1)?.created_at ?? 0
    for (let i = 0; i < 3; i++) {
      const previous = latest()
      await host.clock.fastForward(95_000)
      await expect.poll(latest).toBeGreaterThan(previous)
      await page.clock.fastForward(95_000)
      await expect(row).toContainText('Playing Night Flight')
    }
    expect(relay.published.some((ev) => ev.kind === 30078)).toBe(false)
    if (process.env.CAPTURE_SHOTS) await page.screenshot({ path: process.env.CAPTURE_SHOTS + '/private-presence.png' })

    // Miss the live update. On reconnect the viewer should immediately recover from relay history.
    relay.pauseLivePresence = true
    const setPrivacy = (status: 'invisible' | 'online') => host.evaluate(({ key, status }) => {
      const newValue = JSON.stringify({ presenceStatus: status, showPlaying: false })
      localStorage.setItem(key, newValue)
      window.dispatchEvent(new StorageEvent('storage', { key, newValue }))
    }, { key: SETTINGS_STORAGE_KEY, status })
    const before = latest()
    await setPrivacy('online')
    await expect.poll(latest).toBeGreaterThan(before)
    await expect(row).toContainText('Playing Night Flight')
    relay.pauseLivePresence = false
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await expect(row).toContainText('Online')
    await expect(row).not.toContainText('Night Flight')
    await setPrivacy('invisible')
    await expect(row).toContainText('Offline')
    await host.clock.fastForward(190_000)
    await page.clock.fastForward(190_000)
    await expect(row).toContainText('Offline')
    await setPrivacy('online')
    await expect(row).toContainText('Online')
  } finally {
    await hostContext.close()
    await seed.close()
  }
})

test('online friends exchange encrypted FIPS messages and live game invites, plus public follow and private favorite via Profile Card', async ({
  browser,
  page,
  baseURL,
}) => {
  const aliceSk = generateSecretKey()
  const alicePk = getPublicKey(aliceSk)
  const bobSk = generateSecretKey()
  const bobPk = getPublicKey(bobSk)
  const offlineSk = generateSecretKey()
  const offlinePk = getPublicKey(offlineSk)
  const now = Math.floor(Date.now() / 1000)

  const relay = new MemoryRelay()
  // Profiles (kind 0) including bio (`about`) for the publisher and both users.
  const studioSk = generateSecretKey()
  const studioAuthor = getPublicKey(studioSk)
  const studioGame = await buildPublishedWasmGame({
    key: studioSk,
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Open browser worlds & cozy arcade games.',
    createdAt: now,
  })
  relay.seed(studioGame.listingEvent)
  relay.seed(
    finalizeEvent(
      {
        kind: 0,
        created_at: now,
        tags: [],
        content: JSON.stringify({
          display_name: 'Iris Games Studio',
          about: 'Open browser worlds & cozy arcade games.',
        }),
      },
      studioSk,
    ),
  )
  relay.seed(
    finalizeEvent(
      {
        kind: 0,
        created_at: now,
        tags: [],
        content: JSON.stringify({
          display_name: 'Alice',
          about: 'Loves spherical worlds and speedrunning Star Catch.',
        }),
      },
      aliceSk,
    ),
  )
  relay.seed(
    finalizeEvent(
      {
        kind: 0,
        created_at: now,
        tags: [],
        content: JSON.stringify({
          display_name: 'Bob',
          about: 'Multiplayer host & retro arcade fan.',
        }),
      },
      bobSk,
    ),
  )
  relay.seed(
    finalizeEvent(
      {
        kind: 0,
        created_at: now,
        tags: [],
        content: JSON.stringify({ display_name: 'Offline Sam' }),
      },
      offlineSk,
    ),
  )

  // Alice follows Bob, Offline Sam & public root (so studioAuthor is distance 2 until Alice follows directly).
  relay.seed(
    finalizeEvent(
      {
        kind: 3,
        created_at: now - 10,
        tags: [
          ['p', bobPk, '', 'Bob'],
          ['p', offlinePk, '', 'Offline Sam'],
          ['p', PUBLIC_SOCIAL_ROOT, '', 'Public Root'],
        ],
        content: '',
      },
      aliceSk,
    ),
  )
  relay.seed(
    finalizeEvent(
      {
        kind: 3,
        created_at: now - 10,
        tags: [
          ['p', alicePk, '', 'Alice'],
          ['p', studioAuthor, '', 'Iris Games Studio'],
        ],
        content: '',
      },
      bobSk,
    ),
  )

  const seed = await startLocalFipsWebSocketSeed()
  const bobContext = await browser.newContext({ serviceWorkers: 'block' })
  const errors: string[] = []
  page.on('pageerror', (err) => errors.push(`alice: ${err.message}`))

  try {
    await wireOrigin(page.context(), baseURL!, relay, seed.url)
    await wireOrigin(bobContext, baseURL!, relay, seed.url)

    const bobPage = await bobContext.newPage()
    bobPage.on('pageerror', (err) => errors.push(`bob: ${err.message}`))

    await seedPublicGraphAuthors(page, [studioAuthor])
    await seedPublicGraphAuthors(bobPage, [studioAuthor])
    await installExtensionSigner(page, aliceSk, alicePk)
    await installExtensionSigner(bobPage, bobSk, bobPk)
    await bobPage.addInitScript(() => {
      const state = {
        visibility: 'visible' as DocumentVisibilityState,
        focused: true,
        focusCalls: 0,
        notifications: [] as Array<{ title: string; body: string; tag: string; closed: boolean }>,
        instances: [] as Array<{ onclick: ((ev: globalThis.Event) => unknown) | null }>,
      }
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state.visibility })
      Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => state.focused })
      const origFocus = window.focus.bind(window)
      Object.defineProperty(window, 'focus', {
        configurable: true,
        value: () => {
          state.focusCalls++
          try {
            origFocus()
          } catch {}
        },
      })
      class MockNotification {
        static permission: NotificationPermission = 'granted'
        static async requestPermission(): Promise<NotificationPermission> {
          return 'granted'
        }
        onclick: ((ev: globalThis.Event) => unknown) | null = null
        onclose: ((ev: globalThis.Event) => unknown) | null = null
        private readonly rec: { title: string; body: string; tag: string; closed: boolean }
        constructor(title: string, options: NotificationOptions = {}) {
          this.rec = { title, body: options.body ?? '', tag: options.tag ?? '', closed: false }
          state.notifications.push(this.rec)
          state.instances.push(this)
        }
        close() {
          this.rec.closed = true
        }
      }
      Object.assign(window, {
        Notification: MockNotification,
        __dmNotif: {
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
            last.onclick?.(new globalThis.Event('click'))
            return true
          },
        },
      })
    })

    await page.goto(gamesOrigin + '/?games')
    await bobPage.goto(gamesOrigin + '/?games')

    await signInWithExtension(page)
    await signInWithExtension(bobPage)

    // 1. Alice clicks the publisher link on a Store card -> navigates straight to their ProfilePage (no modal).
    await expect(page.locator(`article [data-publisher="${studioAuthor}"]`).first()).toBeVisible()
    await page.locator(`article [data-publisher="${studioAuthor}"]`).first().click()
    await expect(page.getByTestId('profile-card')).toHaveCount(0)
    const profilePage = page.getByTestId('profile-page')
    await expect(profilePage).toBeVisible()
    await expect(profilePage.getByTestId('profile-page-favorite')).toHaveAttribute('aria-pressed', 'false')
    await expect(profilePage.getByTestId('profile-page-follow')).toHaveText('Follow')

    // Private Favorite: local-only, publishes ZERO Nostr events!
    const publishedBeforeFav = relay.published.length
    await profilePage.getByTestId('profile-page-favorite').click()
    await expect(profilePage.getByTestId('profile-page-favorite')).toHaveAttribute('aria-pressed', 'true')
    await expect(profilePage).toContainText('private favorites')
    expect(relay.published.length).toBe(publishedBeforeFav)

    // Public Follow: safely merges onto Alice's kind-3 list (keeping Bob & Offline Sam!) and adds studioAuthor.
    await profilePage.getByTestId('profile-page-follow').click()
    await expect(profilePage.getByTestId('profile-page-follow')).toHaveText('Following', { timeout: 10_000 })
    const followEvents = relay.published.filter((e) => e.kind === 3 && e.pubkey === alicePk)
    expect(followEvents.length).toBeGreaterThanOrEqual(1)
    const latestFollowTags = followEvents.at(-1)!.tags
    expect(latestFollowTags.some((t) => t[0] === 'p' && t[1] === bobPk)).toBe(true)
    expect(latestFollowTags.some((t) => t[0] === 'p' && t[1] === offlinePk)).toBe(true)
    expect(latestFollowTags.some((t) => t[0] === 'p' && t[1] === studioAuthor)).toBe(true)

    // Return to Store and confirm private favorite persists across reload.
    await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Store' }).click()
    await page.reload()
    await expect(page.getByRole('button', { name: 'Your profile', exact: true })).toBeVisible()
    await expect(page.locator(`article [data-publisher="${studioAuthor}"] .iris-favorite-star`).first()).toBeVisible()

    // 2. Alice opens Friends (already Online by default for friends only!), pastes Bob's profile address, and sends an encrypted friend request.
    await page.getByRole('button', { name: 'Friends', exact: true }).click()
    const statusBar = page.getByTestId('friends-status-bar')
    await expect(statusBar.getByRole('button', { name: 'Online', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await page.getByLabel('Find a friend').fill(npubEncode(bobPk))
    await page.getByRole('dialog', { name: 'Friends' }).getByRole('button', { name: 'Add friend', exact: true }).click()
    await expect(page.locator(`[data-friend="${bobPk}"]`)).toContainText('Request sent')
    await expect.poll(() => relay.published.some((e) => e.kind === FRIEND_WRAP_KIND)).toBe(true)

    // 3. Bob opens Friends -> sees Friend requests (1) -> Accepts -> both exchange encrypted presence grants and see each other Online!
    await bobPage.getByRole('button', { name: 'Friends', exact: true }).click()
    await expect(bobPage.getByTestId('friend-requests-btn')).toBeVisible({ timeout: 10_000 })
    await bobPage.getByTestId('friend-requests-btn').click()
    await bobPage.getByRole('button', { name: 'Accept', exact: true }).click()

    // Bob closes Friends so we also test unread indicator arriving in the background!
    await expect(bobPage.locator(`[data-friend="${alicePk}"]`).getByRole('button', { name: /Message/ })).toBeVisible({
      timeout: 10_000,
    })
    await bobPage.keyboard.press('Escape')

    // Alice sees Bob live Online with encrypted presence (neither real pubkey ever appears on a kind-30315 event!).
    const bobRow = page.locator(`[data-friend="${bobPk}"]`)
    await expect(bobRow.getByRole('button', { name: 'Message Bob' })).toBeVisible({ timeout: 10_000 })
    await expect(bobRow).toContainText('Online')
    expect(
      relay.published.some((e) => e.kind === PRESENCE_KIND && (e.pubkey === alicePk || e.pubkey === bobPk)),
    ).toBe(false)

    // Steam-style Invisible toggle: Alice goes Invisible -> still sees Bob Online, then switches back to Online!
    await statusBar.getByRole('button', { name: 'Invisible', exact: true }).click()
    await expect(statusBar.getByRole('button', { name: 'Invisible', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(bobRow).toContainText('Online')
    await statusBar.getByRole('button', { name: 'Online', exact: true }).click()
    await expect(statusBar.getByRole('button', { name: 'Online', exact: true })).toHaveAttribute('aria-pressed', 'true')

    // Clicking Bob's name opens Bob's Profile Card showing bio + "Follows you" + live Message & Remove friend buttons.
    await bobRow.getByRole('button', { name: 'View profile for Bob' }).click()
    const bobCard = page.getByTestId('profile-card')
    const shotDir = process.env.CAPTURE_SHOTS
    await expect(bobCard).toBeVisible()
    await expect(bobCard).not.toContainText(/npub1|FIPS/i)
    await expect(bobCard.getByTestId('profile-about')).toContainText('Multiplayer host')
    await expect(bobCard.getByTestId('profile-follows-you')).toBeVisible()
    await expect(bobCard.getByTestId('profile-remove-friend')).toBeVisible()
    if (shotDir) await page.screenshot({ path: `${shotDir}/profile-card.png` })

    // Clicking Message from Bob's Profile Card opens the live DM thread with Bob (no FIPS jargon)!
    await bobCard.getByTestId('profile-message').click()
    await expect(bobCard).not.toBeVisible()
    const dmInput = page.getByRole('textbox', { name: 'Direct message' })
    await expect(dmInput).toBeVisible()
    await expect(page.getByRole('dialog', { name: 'Friends' })).not.toContainText(/FIPS|npub1/i)

    // Alice sends a direct message AND a 1-click live game invite over FIPS.
    const relayCountBeforeDm = relay.published.length
    await dmInput.fill('Hey Bob, ready to play?')
    await page.getByRole('button', { name: 'Send direct message' }).click()
    await expect(page.getByRole('log', { name: 'Direct messages' })).toContainText('Hey Bob, ready to play?')
    await expect(page.getByRole('log', { name: 'Direct messages' })).toContainText('Delivered', { timeout: 10_000 })

    await page.getByRole('button', { name: /Send .* invite to Bob/ }).click()
    await expect(page.getByRole('log', { name: 'Direct messages' })).toContainText('Game invite')

    // 4. Bob sees the live unread badge on the Store Friends button, opens Friends -> Alice's message is right there!
    const bobFriendsBtn = bobPage.getByRole('button', { name: 'Friends', exact: true })
    await expect(bobFriendsBtn).toHaveClass(/unread/, { timeout: 10_000 })
    await bobFriendsBtn.click()
    const aliceQuickRow = bobPage.locator(`[data-friend="${alicePk}"]`)
    await expect(aliceQuickRow.getByRole('button', { name: /Message/ })).toBeVisible({ timeout: 10_000 })
    await aliceQuickRow.getByRole('button', { name: /Message/ }).click()

    const bobLog = bobPage.getByRole('log', { name: 'Direct messages' })
    await expect(bobLog).toContainText('Hey Bob, ready to play?')
    await expect(bobLog).toContainText('Game invite')
    await expect(bobLog.locator('a.invite-card')).toHaveAttribute('href', /^https:\/\/games\.iris\.to\//)

    // Bob replies live over FIPS -> Alice receives immediately!
    await bobPage.getByRole('textbox', { name: 'Direct message' }).fill('On my way!')
    await bobPage.getByRole('button', { name: 'Send direct message' }).click()
    await expect(page.getByRole('log', { name: 'Direct messages' })).toContainText('On my way!', { timeout: 10_000 })
    await expect(bobLog).toContainText('Delivered', { timeout: 10_000 })
    const aliceDmLog = page.getByRole('log', { name: 'Direct messages' })
    const dmTimes = aliceDmLog.locator('time.dm-time')
    await expect(dmTimes).toHaveCount(3)
    await expect(dmTimes.first()).toHaveAttribute('datetime', /^\d{4}-\d{2}-\d{2}T/)
    await expect(dmTimes.first()).toHaveAttribute('title', /\d/)
    await expect(aliceDmLog.locator('.dm-msg').first()).toHaveAttribute('title', /\d/)
    if (shotDir) await page.screenshot({ path: `${shotDir}/dm-desktop.png` })

    // 5. Bob closes Friends and backgrounds the tab -> Alice sends a DM -> Bob gets a background notification and clicking focuses Alice's DM thread!
    await bobPage.keyboard.press('Escape')
    await expect(bobPage.getByRole('dialog', { name: 'Friends' })).toHaveCount(0)
    await bobPage.evaluate(() => {
      ;(window as unknown as { __dmNotif: { setBackground: (h: boolean, f: boolean) => void } }).__dmNotif.setBackground(
        true,
        false,
      )
    })
    await dmInput.fill('Ping while backgrounded!')
    await page.getByRole('button', { name: 'Send direct message' }).click()
    await expect
      .poll(() =>
        bobPage.evaluate(
          () =>
            (window as unknown as { __dmNotif: { state: { notifications: Array<{ body: string }> } } }).__dmNotif.state
              .notifications.length,
        ),
      )
      .toBe(1)
    const dmNotif = await bobPage.evaluate(
      () =>
        (window as unknown as { __dmNotif: { state: { notifications: Array<{ title: string; body: string }> } } })
          .__dmNotif.state.notifications[0],
    )
    expect(dmNotif.title).toBe('Iris Games')
    expect(dmNotif.body).toBe('New direct message')
    await bobPage.evaluate(() => {
      ;(window as unknown as { __dmNotif: { clickLast: () => boolean } }).__dmNotif.clickLast()
    })
    await expect(bobPage.getByRole('textbox', { name: 'Direct message' })).toBeFocused()
    await expect(bobPage.getByRole('log', { name: 'Direct messages' })).toContainText('Ping while backgrounded!')
    const bobFocusCalls = await bobPage.evaluate(
      () => (window as unknown as { __dmNotif: { state: { focusCalls: number } } }).__dmNotif.state.focusCalls,
    )
    expect(bobFocusCalls).toBe(1)

    // Verify ZERO DM text ever touched the Nostr relay!
    const dmRelayEvents = relay.published.slice(relayCountBeforeDm).filter((e) => e.kind !== PRESENCE_KIND)
    expect(dmRelayEvents).toEqual([])
    expect(
      relay.published.some(
        (e) => e.content.includes('Hey Bob') || e.content.includes('On my way'),
      ),
    ).toBe(false)

    // 6. Verify narrow mobile viewport (360px) has zero horizontal overflow in Friends DM & Friends list.
    await page.setViewportSize({ width: 360, height: 740 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
    if (shotDir) await page.screenshot({ path: `${shotDir}/dm-mobile.png` })

    // Also test npub direct lookup (renders coolName, never raw npub) and verify row actions fit cleanly within 360px.
    await page.getByRole('button', { name: 'Back to friends' }).click()
    const friendsDlg = page.getByRole('dialog', { name: 'Friends' })
    await expect(friendsDlg).not.toContainText(/npub1|FIPS/i)
    const mobileDialog = await friendsDlg.boundingBox()
    const mobileMsgBtn = await page.locator(`[data-friend="${bobPk}"]`).getByRole('button', { name: 'Message Bob' }).boundingBox()
    expect(mobileDialog && mobileMsgBtn).toBeTruthy()
    expect(mobileMsgBtn!.x + mobileMsgBtn!.width).toBeLessThanOrEqual(mobileDialog!.x + mobileDialog!.width)
    if (shotDir) await page.screenshot({ path: `${shotDir}/friends-mobile.png` })
    const randomPk = getPublicKey(generateSecretKey())
    await page.getByLabel('Find a friend').fill(npubEncode(randomPk))
    await expect(friendsDlg.locator('.lookup-person strong')).toHaveText(/^[A-Z][a-z]+ [A-Z][a-z]+$/)
    await expect(friendsDlg.locator('.lookup-person')).not.toContainText('npub1')
    await expect(friendsDlg.getByRole('button', { name: 'Add friend', exact: true })).toBeVisible()

    // 7. Unfriending Bob rotates Alice's channel key and immediately shows Alice Offline to Bob.
    await page.getByLabel('Find a friend').fill('')
    await bobRow.getByRole('button', { name: 'View profile for Bob' }).click()
    await page.getByTestId('profile-remove-friend').click()
    await page.keyboard.press('Escape')
    await expect(page.locator(`[data-friend="${bobPk}"]`)).toHaveCount(0)
    await expect(bobPage.locator('.dm-status')).toContainText('Offline', { timeout: 10_000 })

    // Bob still has Alice as a friend, but no private heartbeat or direct connection.
    const startedAt = Math.floor(Date.now() / 1000)
    const announce = (offset: number, anonymous = false, ended = false) => relay.broadcast(finalizeEvent(
      buildSessionEvent({
        gameKey: `${studioAuthor}/star-catch`,
        gameQuery: gameQuery({ author: studioAuthor, name: 'star-catch' }),
        title: 'Star Catch', access: 'open', players: 1,
        peer: '02' + 'a'.repeat(64), secret: 'b'.repeat(48),
        startedAt, nowSec: startedAt + offset, anonymous, ended,
      }),
      aliceSk,
    ))
    announce(0, true)
    await expect(bobPage.locator('button.sessions .session-count')).toHaveText('1')
    await expect(bobPage.locator('.dm-status')).toContainText('Offline')
    announce(1)
    await expect(bobPage.locator('.dm-status')).toHaveText('Hosting a game')
    await expect(bobPage.locator('.dm-offline-bar')).toContainText('Messages queue')
    if (shotDir) await bobPage.screenshot({ path: `${shotDir}/hosting.png` })
    await bobPage.getByRole('button', { name: 'Back to friends' }).click()
    await bobPage.getByRole('button', { name: 'Online (1)', exact: true }).click()
    await bobPage.setViewportSize({ width: 360, height: 740 })
    await expect(aliceQuickRow).toContainText('Hosting a game')
    if (shotDir) await bobPage.screenshot({ path: `${shotDir}/hosting-mobile.png` })
    announce(2, false, true)
    await expect(aliceQuickRow).toHaveCount(0)

    expect(errors).toEqual([])
  } finally {
    await bobContext.close()
    await seed.close()
  }
})

test('friend request privacy policies gate incoming requests and work cleanly on mobile', async ({
  browser,
  page,
  baseURL,
}) => {
  const senderKey = generateSecretKey()
  const recipientKey = generateSecretKey()
  const sender = getPublicKey(senderKey)
  const recipient = getPublicKey(recipientKey)
  const relay = new MemoryRelay()
  const seed = await startLocalFipsWebSocketSeed()
  const other = await browser.newContext({ serviceWorkers: 'block' })
  try {
    await wireOrigin(page.context(), baseURL!, relay, seed.url)
    await wireOrigin(other, baseURL!, relay, seed.url)
    const receiving = await other.newPage()
    await installExtensionSigner(page, senderKey, sender)
    await installExtensionSigner(receiving, recipientKey, recipient)

    await receiving.goto(gamesOrigin + '/?settings')
    await signInWithExtension(receiving)
    const statusGroup = receiving.getByRole('group', { name: 'Online status' })
    const policy = receiving.getByRole('group', { name: 'Who can send friend requests' })
    await expect(statusGroup.getByRole('button', { name: 'Online', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(policy.getByRole('button', { name: 'Everyone' })).toHaveAttribute('aria-pressed', 'true')

    await policy.getByRole('button', { name: 'Off' }).click()
    await statusGroup.getByRole('button', { name: 'Invisible' }).click()
    await receiving.reload()
    await expect(policy.getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true')
    await expect(statusGroup.getByRole('button', { name: 'Invisible' })).toHaveAttribute('aria-pressed', 'true')

    await policy.getByRole('button', { name: 'Everyone' }).click()
    await statusGroup.getByRole('button', { name: 'Online' }).click()
    await receiving.setViewportSize({ width: 360, height: 740 })
    await policy.scrollIntoViewIfNeeded()
    expect(await receiving.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
    if (process.env.CAPTURE_SHOTS) {
      await receiving.screenshot({ path: process.env.CAPTURE_SHOTS + '/message-settings.png' })
    }
    await receiving.setViewportSize({ width: 1280, height: 800 })

    // Sender sends a private encrypted friend request; Recipient opens Friends, sees it, accepts, and both chat directly!
    await page.goto(gamesOrigin + '/?games')
    await signInWithExtension(page)
    await page.getByRole('button', { name: 'Friends', exact: true }).click()
    await page.getByLabel('Find a friend').fill(npubEncode(recipient))
    await page.getByRole('dialog', { name: 'Friends' }).getByRole('button', { name: 'Add friend', exact: true }).click()

    await receiving.getByRole('button', { name: 'Friends', exact: true }).click()
    await expect(receiving.getByTestId('friend-requests-btn')).toBeVisible({ timeout: 10_000 })
    await receiving.getByTestId('friend-requests-btn').click()
    await expect(receiving.getByRole('dialog')).not.toContainText(/npub1|FIPS/i)
    await receiving.setViewportSize({ width: 360, height: 740 })
    expect(await receiving.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
    if (process.env.CAPTURE_SHOTS) await receiving.screenshot({ path: process.env.CAPTURE_SHOTS + '/request-mobile.png' })
    await receiving.getByRole('button', { name: 'Accept', exact: true }).click()

    await expect(page.locator(`[data-friend="${recipient}"]`).getByRole('button', { name: /Message/ })).toBeVisible({
      timeout: 10_000,
    })
    await page.locator(`[data-friend="${recipient}"]`).getByRole('button', { name: /Message/ }).click()
    await page.getByRole('textbox', { name: 'Direct message' }).fill('Another round tomorrow?')
    await page.getByRole('button', { name: 'Send direct message' }).click()
    await expect(page.getByRole('log', { name: 'Direct messages' })).toContainText('Delivered', { timeout: 10_000 })

    await receiving.locator(`[data-friend="${sender}"]`).getByRole('button', { name: /Message/ }).click()
    await expect(receiving.getByRole('log', { name: 'Direct messages' })).toContainText('Another round tomorrow?')
    await receiving.getByRole('textbox', { name: 'Direct message' }).fill('See you tomorrow!')
    await receiving.getByRole('button', { name: 'Send direct message' }).click()
    await expect(page.getByRole('log', { name: 'Direct messages' })).toContainText('See you tomorrow!', { timeout: 10_000 })

    // Neither user's real pubkey ever appeared on a presence event, and no DM text ever touched relays.
    expect(relay.published.some((e) => e.kind === PRESENCE_KIND && (e.pubkey === sender || e.pubkey === recipient))).toBe(false)
    expect(JSON.stringify(relay.published)).not.toMatch(/Another round tomorrow|See you tomorrow/)
  } finally {
    await other.close()
    await seed.close()
  }
})
