import { expect, test, type BrowserContext } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { loadSharedLoginBundle } from './fixtures/sharedLoginBundle'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { listingPath } from '../src/haps-address'
import * as nip44 from 'nostr-tools/nip44'
import { PLAYTIME_STORAGE_KEY } from '../src/playtime'
import {
  PRESENCE_KIND,
  buildEncryptedPresenceEvent,
  decryptPresenceEvent,
  generatePresenceChannel,
  type FriendPresenceGrant,
} from '../src/presence'
import { FRIENDS_STORE_PREFIX } from '../src/friends-store'
import { buildPublishedWasmGame, type PublishedWasmGame } from '../tests/wasm-fixture'
import { seedPublicGraphAuthors } from './fixtures/socialGraph'

// A page may still ask for a file when its check ends. Answer it before the context closes, or it fails the check.
test.afterEach(({ context }) => context.unrouteAll({ behavior: 'wait' }))

const gamesOrigin = 'https://games.iris.to'
const loginOrigin = 'https://login.iris.to'

const bridge = `<!doctype html><script type="module">
  import { createSharedLoginBridgeHost, createSharedLoginVault } from '/identity.js'
  const vault = createSharedLoginVault({
    readState: async () => JSON.parse(sessionStorage.getItem('test-vault')) || { identities: [] },
    writeState: async value => sessionStorage.setItem('test-vault', JSON.stringify(value)),
  })
  createSharedLoginBridgeHost({ vault, allowedOrigins: ['${gamesOrigin}'] }).start()
</script>`

async function offlineGamesOrigin(context: BrowserContext, baseURL: string, games: PublishedWasmGame[] = []) {
  const headers = await readFile('dist/_headers', 'utf8')
  const csp = headers.match(/Content-Security-Policy: (.+)/i)?.[1]
  if (!csp) throw new Error('Missing production CSP')
  const kit = await loadSharedLoginBundle()
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    const hex = url.href.match(/^https:\/\/(?:cdn\.iris\.to|blossom\.primal\.net)\/([a-f0-9]{64})\.bin$/)?.[1]
    if (hex) {
      for (const g of games) {
        const bytes = await g.getBlock(hex)
        if (bytes) {
          return route.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
        }
      }
      return route.abort()
    }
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
}

test('settings page manages playtime tracking toggle, displays & clears tracked times, and toggles personalization', async ({
  page,
  baseURL,
}) => {
  const now = Math.floor(Date.now() / 1000)
  const sandboxStudioSk = generateSecretKey()
  const sandboxAuthor = getPublicKey(sandboxStudioSk)
  const starCatch = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Catch falling stars.',
    createdAt: now - 3600,
  })
  await seedPublicGraphAuthors(page, [starCatch.author])
  const orbitKey = `${sandboxAuthor}/orbit-arena`
  const starKey = `${starCatch.author}/${starCatch.name}`
  const seededHistory = {
    v: 1,
    buckets: {
      guest: {
        updatedAt: now - 120,
        searches: [],
        games: {
          [orbitKey]: {
            key: orbitKey,
            author: sandboxAuthor,
            name: 'Orbit Arena',
            genre: 'Sandbox',
            mode: 'Multiplayer',
            description: 'Build arenas and explore with friends.',
            playSeconds: 9000,
            sessions: 4,
            lastPlayedAt: now - 120,
          },
          [starKey]: {
            key: starKey,
            author: starCatch.author,
            name: 'Star Catch',
            genre: 'Arcade',
            mode: 'Single player',
            description: 'Catch falling stars.',
            playSeconds: 1200,
            sessions: 2,
            lastPlayedAt: now - 3600,
          },
        },
      },
    },
  }

  const external: string[] = []
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter?.kinds?.includes(32267)) ws.send(JSON.stringify(['EVENT', id, starCatch.listingEvent]))
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.route(/^https:\/\/(?:cdn\.iris\.to|blossom\.primal\.net)\//, async (r) => {
    const hex = r.request().url().match(/^https:\/\/(?:cdn\.iris\.to|blossom\.primal\.net)\/([a-f0-9]{64})\.bin$/)?.[1]
    const bytes = hex ? await starCatch.getBlock(hex) : null
    if (!bytes) return r.abort()
    return r.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
  })
  page.on('request', (r) => {
    if (
      !r.url().startsWith(baseURL + '/') &&
      !r.url().startsWith('https://cdn.iris.to/') &&
      !r.url().startsWith('https://blossom.primal.net/')
    ) {
      external.push(r.url())
    }
  })

  await page.addInitScript(
    ({ key, value }) => {
      if (!localStorage.getItem(key)) localStorage.setItem(key, value)
    },
    { key: PLAYTIME_STORAGE_KEY, value: JSON.stringify(seededHistory) },
  )

  await page.goto('/')
  await page.getByRole('link', { name: 'Settings', exact: true }).click()
  await expect(page).toHaveURL(/\/#\/settings$/)
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible()

  // Playtime summary & per-game times are visible.
  await expect(page.locator('.stats-grid')).toContainText('2h 50m')
  await expect(page.locator('.game-row', { hasText: 'Orbit Arena' })).toContainText('2h 30m')
  await expect(page.locator('.game-row', { hasText: 'Orbit Arena' })).toContainText('4 sessions')
  await expect(page.locator('.game-row', { hasText: 'Star Catch' })).toContainText('20m')

  // Mouse sensitivity slider adjusts, persists across reload, and resets cleanly.
  const sensSlider = page.getByRole('slider', { name: 'Mouse sensitivity' })
  await expect(sensSlider).toHaveValue('1')
  await expect(page.locator('.sens-value')).toHaveText('1.00×')
  await sensSlider.fill('0.65')
  await expect(page.locator('.sens-value')).toHaveText('0.65×')
  await page.reload()
  await expect(page.getByRole('slider', { name: 'Mouse sensitivity' })).toHaveValue('0.65')
  await expect(page.locator('.sens-value')).toHaveText('0.65×')
  await page.locator('.sens-control button', { hasText: 'Reset' }).click()
  await expect(page.getByRole('slider', { name: 'Mouse sensitivity' })).toHaveValue('1')
  await expect(page.locator('.sens-value')).toHaveText('1.00×')

  // Clicking a played game in Settings opens its dedicated listing page showing playtime.
  await page.locator('.game-row a', { hasText: 'Star Catch' }).click()
  await expect(page).toHaveURL(
    new RegExp(`${listingPath({ author: starCatch.author, name: starCatch.name }).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`),
  )
  await expect(page.getByRole('region', { name: 'Your playtime' })).toContainText('20m')
  await expect(page.getByRole('region', { name: 'Your playtime' })).toContainText('2')
  await expect(page.getByRole('button', { name: 'Play Star Catch' })).toBeVisible()
  const starMeta = page.getByTestId('game-release-meta')
  await expect(starMeta).toContainText('v1.0.0')
  await expect(starMeta).toContainText('Updated 1h ago')
  await expect(starMeta.locator('time')).toHaveAttribute('datetime', new Date((now - 3600) * 1000).toISOString())
  await expect(starMeta.locator('time')).toHaveAttribute('title', /^Last updated /)
  await expect(page.locator('.tags .tag-pill')).toHaveText(['Game'])

  // Return to Settings via the listing page's Playtime Settings link.
  await page.getByRole('region', { name: 'Your playtime' }).getByRole('link', { name: 'Settings' }).click()
  await expect(page).toHaveURL(/\/#\/settings$/)

  // Turn Track active playtime OFF, reload, and verify Star Catch records zero new time or sessions.
  const trackingSwitch = page.getByRole('switch', { name: 'Track active playtime' })
  await expect(trackingSwitch).toBeChecked()
  await trackingSwitch.click()
  await expect(trackingSwitch).not.toBeChecked()
  await page.reload()
  await expect(page.getByRole('switch', { name: 'Track active playtime' })).not.toBeChecked()

  await page.goto(starCatch.playPath)
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
  await page.waitForTimeout(1200)
  await page.keyboard.press('Shift+Tab')
  await page.getByRole('link', { name: 'Games', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
  await page.getByRole('button', { name: 'Close Star Catch' }).click()

  const recent = page.getByRole('region', { name: 'Recently played' })
  await expect(recent).toHaveCount(0)
  const afterPausedPlay = await page.evaluate(
    (key) => JSON.parse(localStorage.getItem(key) || 'null'),
    PLAYTIME_STORAGE_KEY,
  )
  expect(afterPausedPlay?.buckets?.guest?.games?.[starKey]?.playSeconds).toBe(1200)
  expect(afterPausedPlay?.buckets?.guest?.games?.[starKey]?.sessions).toBe(2)

  // Turn tracking back ON and verify new play session records cleanly.
  await page.getByRole('link', { name: 'Settings', exact: true }).click()
  await page.getByRole('switch', { name: 'Track active playtime' }).click()
  await expect(page.getByRole('switch', { name: 'Track active playtime' })).toBeChecked()

  await page.goto(starCatch.playPath)
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
  await page.waitForTimeout(1200)
  await page.keyboard.press('Shift+Tab')
  await page.getByRole('link', { name: 'Games', exact: true }).click()
  await page.getByRole('button', { name: 'Close Star Catch' }).click()

  await expect(recent.getByRole('link').first()).toContainText('Star Catch')
  const afterResumedPlay = await page.evaluate(
    (key) => JSON.parse(localStorage.getItem(key) || 'null'),
    PLAYTIME_STORAGE_KEY,
  )
  expect(afterResumedPlay?.buckets?.guest?.games?.[starKey]?.playSeconds).toBeGreaterThan(1200)
  expect(afterResumedPlay?.buckets?.guest?.games?.[starKey]?.sessions).toBe(3)

  // Toggle Personalize For you OFF and verify Store stays free of local taste banners while keeping playtime.
  await page.getByRole('link', { name: 'Settings', exact: true }).click()
  const personalizeSwitch = page.getByRole('switch', { name: 'Personalize For you' })
  await expect(personalizeSwitch).toBeChecked()
  await personalizeSwitch.click()
  await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Store' }).click()
  await expect(page.getByText(/Tuned locally/)).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Reset taste' })).toHaveCount(0)
  await expect(page.locator('article', { hasText: 'Star Catch' })).toContainText('20m played')

  // Clear one game's playtime and then clear all in Settings.
  await page.getByRole('link', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Clear playtime for Star Catch' }).click()
  await expect(page.locator('.game-row', { hasText: 'Star Catch' })).toHaveCount(0)
  await expect(page.locator('.game-row', { hasText: 'Orbit Arena' })).toHaveCount(1)

  await page.getByRole('button', { name: 'Clear all' }).click()
  await page.getByRole('button', { name: 'Confirm clear' }).click()
  await expect(page.locator('.game-row')).toHaveCount(0)
  await expect(page.getByText(/No playtime recorded yet/)).toBeVisible()

  // Narrow mobile viewports (320px and 360px) keep zero horizontal overflow across Store, Settings, and Listing.
  for (const width of [320, 360]) {
    await page.setViewportSize({ width, height: 680 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
    await page.goto(starCatch.listingPath)
    await expect(page.getByRole('heading', { name: 'Star Catch' })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
    await page.goto('/?games')
    await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
    await expect(recent).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
  }

  expect(external).toEqual([])
})

test('friends-only encrypted presence defaults online, toggles invisible cleanly, and shows friends playing', async ({
  context,
  page,
  baseURL,
}) => {
  const starCatch = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Catch falling stars.',
  })
  await offlineGamesOrigin(context, baseURL!, [starCatch])
  const viewerSk = generateSecretKey()
  const viewerPk = getPublicKey(viewerSk)
  const friendSk = generateSecretKey()
  const friendPk = getPublicKey(friendSk)
  const now = Math.floor(Date.now() / 1000)
  const friendChannel = generatePresenceChannel(0, now)
  const friendGrant: FriendPresenceGrant = {
    pubkey: friendPk,
    channelPk: friendChannel.channelPk,
    readSk: friendChannel.readSk,
    epoch: friendChannel.epoch,
  }
  const friendPlaying = buildEncryptedPresenceEvent(friendChannel, {
    mode: 'playing',
    game: { author: starCatch.author, packageName: starCatch.name, name: starCatch.title },
    nowSec: now,
  })

  const publishedEvents: Array<{ kind: number; pubkey: string; content: string; tags: string[][]; id: string; sig: string; created_at: number }> = []

  // Provide a real NIP-07 test signer (with NIP-44) in window.nostr on games.iris.to.
  await page.exposeFunction('__signTestEvent', (draft: { kind: number; created_at: number; tags: string[][]; content: string }) => {
    return finalizeEvent(draft, viewerSk)
  })
  await page.exposeFunction('__nip44Encrypt', (pk: string, plaintext: string) =>
    nip44.v2.encrypt(plaintext, nip44.v2.utils.getConversationKey(viewerSk, pk)),
  )
  await page.exposeFunction('__nip44Decrypt', (pk: string, ciphertext: string) =>
    nip44.v2.decrypt(ciphertext, nip44.v2.utils.getConversationKey(viewerSk, pk)),
  )
  await page.addInitScript(
    ({ pk, storeKey, friendRecord }) => {
      if (location.hostname === 'games.iris.to') {
        if (!localStorage.getItem(storeKey)) {
          localStorage.setItem(storeKey, JSON.stringify(friendRecord))
        }
        Object.assign(window, {
          nostr: {
            getPublicKey: async () => pk,
            signEvent: async (draft: unknown) =>
              (window as unknown as { __signTestEvent: (d: unknown) => Promise<unknown> }).__signTestEvent(draft),
            nip44: {
              encrypt: async (otherPk: string, pt: string) =>
                (window as unknown as { __nip44Encrypt: (p: string, t: string) => Promise<string> }).__nip44Encrypt(
                  otherPk,
                  pt,
                ),
              decrypt: async (otherPk: string, ct: string) =>
                (window as unknown as { __nip44Decrypt: (p: string, t: string) => Promise<string> }).__nip44Decrypt(
                  otherPk,
                  ct,
                ),
            },
          },
        })
      }
    },
    {
      pk: viewerPk,
      storeKey: FRIENDS_STORE_PREFIX + viewerPk,
      friendRecord: {
        v: 1,
        friends: [{ pubkey: friendPk, addedAt: now * 1000, name: 'River', grant: friendGrant, grantedEpoch: 1 }],
        outgoing: [],
        incoming: [],
        dismissed: [],
        arrivals: [],
        seenWraps: [],
      },
    },
  )

  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) {
      ws.close()
      return
    }
    ws.onMessage((raw) => {
      if (typeof raw !== 'string') return
      const msg = JSON.parse(raw)
      const [type, a, b] = msg
      if (type === 'EVENT') {
        publishedEvents.push(a)
        ws.send(JSON.stringify(['OK', a.id, true, '']))
        return
      }
      if (type !== 'REQ') return
      const id = a
      const filter = b
      if (filter.kinds?.includes(32267)) {
        ws.send(JSON.stringify(['EVENT', id, starCatch.listingEvent]))
      } else if (filter.kinds?.includes(PRESENCE_KIND) && filter.authors?.includes(friendChannel.channelPk)) {
        ws.send(JSON.stringify(['EVENT', id, friendPlaying]))
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })

  await page.goto(gamesOrigin + '/?settings')
  const statusGroup = page.getByRole('group', { name: 'Online status' })
  const onlineBtn = statusGroup.getByRole('button', { name: 'Online', exact: true })
  const invisibleBtn = statusGroup.getByRole('button', { name: 'Invisible', exact: true })
  const playingSwitch = page.getByRole('switch', { name: 'Show what you’re playing' })
  await expect(onlineBtn).toHaveAttribute('aria-pressed', 'true')
  await expect(playingSwitch).toBeChecked()
  await expect(playingSwitch).toBeEnabled()
  expect(publishedEvents).toEqual([])

  // Sign in modal has no fieldset border and closes cleanly on Escape before signing in.
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  const signInDialog = page.getByRole('dialog', { name: 'Sign in' })
  await expect(signInDialog.getByRole('button', { name: 'Sign in with extension', exact: true })).toBeVisible()
  const fieldsetBorder = await signInDialog
    .locator('fieldset')
    .evaluate((el) => getComputedStyle(el).borderTopWidth)
  expect(fieldsetBorder).toBe('0px')
  await page.keyboard.press('Escape')
  await expect(signInDialog).toHaveCount(0)

  // Sign in -> automatically publishes encrypted friends-only presence under an opaque channel key (never viewerPk!).
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByRole('button', { name: 'Sign in with extension', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Your profile', exact: true })).toBeVisible()
  await expect
    .poll(() => publishedEvents.some((e) => e.kind === PRESENCE_KIND && e.content.length > 0))
    .toBe(true)
  const firstPresence = publishedEvents.find((e) => e.kind === PRESENCE_KIND && e.content.length > 0)!
  expect(firstPresence.pubkey).not.toBe(viewerPk)
  expect(firstPresence.content).not.toContain('Online')

  // Inspect viewer's stored local channel so we can verify decryption as a friend.
  const viewerChannel = await page.evaluate((key) => {
    const doc = JSON.parse(localStorage.getItem(key) || '{}')
    return doc.channel as { channelPk: string; readSk: string; epoch: number }
  }, FRIENDS_STORE_PREFIX + viewerPk)
  expect(firstPresence.pubkey).toBe(viewerChannel.channelPk)
  const viewerGrant: FriendPresenceGrant = {
    pubkey: viewerPk,
    channelPk: viewerChannel.channelPk,
    readSk: viewerChannel.readSk,
    epoch: viewerChannel.epoch,
  }
  const decodedOnline = decryptPresenceEvent(viewerGrant, firstPresence)
  expect(decodedOnline?.kind === 'presence' && decodedOnline.presence.status).toBe('online')

  // Reloading games.iris.to auto-restores the shared profile and shows Your profile in header.
  await page.reload()
  await expect(page.getByRole('button', { name: 'Your profile', exact: true })).toBeVisible()

  // Switching to Invisible immediately publishes an empty clear on our channel AND disables showPlaying.
  await invisibleBtn.click()
  await expect(invisibleBtn).toHaveAttribute('aria-pressed', 'true')
  await expect(playingSwitch).toBeDisabled()
  await expect.poll(() => publishedEvents.some((e) => e.kind === PRESENCE_KIND && e.content === '')).toBe(true)

  // Even while Invisible, Friends still shows River playing Star Catch!
  await page.getByRole('button', { name: 'Friends', exact: true }).click()
  const playingLink = page.getByRole('link', { name: 'Playing Star Catch' })
  await expect(playingLink).toBeVisible()
  await expect(playingLink).toHaveAttribute(
    'href',
    listingPath({ author: starCatch.author, name: starCatch.name }),
  )
  // Switch back to Online right inside Friends (Steam-style status bar)!
  await page.getByTestId('friends-status-bar').getByRole('button', { name: 'Online', exact: true }).click()
  await page.keyboard.press('Escape')

  // Launch Star Catch and verify it publishes an encrypted currently-playing event decryptable only with readSk.
  await page.goto(gamesOrigin + starCatch.playPath)
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
  await expect
    .poll(() =>
      publishedEvents.some((e) => {
        if (e.kind !== PRESENCE_KIND || !e.content) return false
        expect(e.content).not.toContain('Star Catch')
        const res = decryptPresenceEvent(viewerGrant, e)
        return (
          res?.kind === 'presence' &&
          res.presence.status === 'playing' &&
          res.presence.gameName === 'Star Catch' &&
          res.presence.listingPath === listingPath({ author: starCatch.author, name: starCatch.name })
        )
      }),
    )
    .toBe(true)

  // Return to Store and sign out from Your profile header avatar cleanly.
  await page.goto(gamesOrigin + '/')
  await expect(page.getByRole('button', { name: 'Your profile', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Your profile', exact: true }).click()
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
})

test('cold-loading a third-party Haps listing page loads metadata only until Play and handles invalid links', async ({
  page,
}) => {
  const olderPublishedAt = Math.floor(Date.UTC(2025, 9, 15, 12, 0, 0) / 1000)
  const starlight = await buildPublishedWasmGame({
    name: 'starlight-arena',
    title: 'Starlight Arena',
    description: 'Leap across glowing starlight arenas.',
    version: '2.1.0',
    createdAt: olderPublishedAt,
  })

  const cdnRequests: string[] = []
  let cdnBytes = 0
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter.kinds?.includes(32267)) {
        ws.send(JSON.stringify(['EVENT', id, starlight.listingEvent]))
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.route(/^https:\/\/cdn\.iris\.to\//, async (r) => {
    cdnRequests.push(r.request().url())
    const hex = r.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    const bytes = hex ? await starlight.getBlock(hex) : null
    if (!bytes) return r.abort()
    cdnBytes += bytes.byteLength
    return r.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
  })

  // Cold load the separate listing URL: renders details & playtime without fetching the game file manifest or WASM.
  await page.goto(starlight.listingPath)
  await expect(page.getByRole('heading', { name: 'Starlight Arena' })).toBeVisible()
  await expect(page.locator('main')).toContainText('Leap across glowing starlight arenas.')
  const starlightMeta = page.getByTestId('game-release-meta')
  await expect(starlightMeta).toContainText('v2.1.0')
  await expect(starlightMeta).toContainText(/Updated .*2025/)
  await expect(starlightMeta.locator('time')).toHaveAttribute('datetime', new Date(olderPublishedAt * 1000).toISOString())
  await expect(page.getByRole('region', { name: 'Your playtime' })).toContainText('Not played yet')
  expect(cdnBytes).toBeLessThan(8192)

  // Clicking Play downloads the game manifest/WASM and launches into the clean /npub/game/play URL without ?nhash=.
  const requestsBeforePlay = cdnRequests.length
  const bytesBeforePlay = cdnBytes
  await page.getByRole('button', { name: 'Play Starlight Arena' }).click()
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
  expect(new URL(page.url()).pathname).toBe(starlight.playPath)
  expect(cdnRequests.length).toBeGreaterThan(requestsBeforePlay + 2)
  expect(cdnBytes).toBeGreaterThan(bytesBeforePlay)

  // Invalid listing URL shows a clean error with Back to Store.
  await page.goto('/?listing=bad')
  await expect(page.getByRole('status')).toContainText('invalid')
  await page.getByRole('link', { name: 'Back to Store' }).click()
  await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
})

test('game listings render Markdown safely in About while keeping store cards plain text', async ({
  page,
  baseURL,
}) => {
  const markdownDescription = `## Controls

Play **solo** or *co-op* over FIPS.

- **Move:** arrow keys
  - Dash with \`Space\`
- See [the guide](https://games.iris.to/create)

<script>window.__gamesMarkdownXss = 1</script>
[blocked](javascript:alert(1))
![tracker](https://evil.example/track.png)`

  const starlight = await buildPublishedWasmGame({
    name: 'markdown-arena',
    title: 'Markdown Arena',
    description: 'Fast **arcade** arena.',
    tags: [
      ['summary', 'Fast **arcade** arena.'],
      ['description', markdownDescription],
    ],
  })
  await seedPublicGraphAuthors(page, [starlight.author])

  const external: string[] = []
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter.kinds?.includes(32267)) {
        ws.send(JSON.stringify(['EVENT', id, starlight.listingEvent]))
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.route(/^https:\/\/(?:cdn\.iris\.to|blossom\.primal\.net)\//, (r) => r.abort())
  page.on('request', (r) => {
    if (
      !r.url().startsWith(baseURL + '/') &&
      !r.url().startsWith('https://cdn.iris.to/') &&
      !r.url().startsWith('https://blossom.primal.net/')
    ) {
      external.push(r.url())
    }
  })

  // Store card strips raw Markdown markers cleanly.
  await page.goto('/')
  const card = page.locator('article', { hasText: 'Markdown Arena' })
  await expect(card).toContainText('Fast arcade arena.')
  await expect(card).not.toContainText('**')

  // Opening the listing renders structured Markdown safely in About with zero unauthorized requests.
  await card.getByRole('link', { name: 'Markdown Arena' }).click()
  const about = page.getByRole('region', { name: 'About this game' })
  await expect(about.locator('.desc-lead')).toHaveText('Fast arcade arena.')
  await expect(about.locator('.md-content h2')).toHaveText('Controls')
  await expect(about.locator('.md-content strong')).toContainText(['solo', 'Move:'])
  await expect(about.locator('.md-content em')).toHaveText('co-op')
  await expect(about.locator('.md-content code')).toHaveText('Space')
  await expect(about.locator('.md-content ul ul li')).toHaveCount(1)
  const guideLink = about.locator('.md-content a', { hasText: 'the guide' })
  await expect(guideLink).toHaveAttribute('href', 'https://games.iris.to/create')
  await expect(guideLink).toHaveAttribute('target', '_blank')
  await expect(guideLink).toHaveAttribute('rel', 'noopener noreferrer')
  await expect(about.locator('.md-content a[href^="javascript:"]')).toHaveCount(0)
  await expect(about.locator('.md-content script')).toHaveCount(0)
  await expect(about.locator('.md-content img')).toHaveCount(0)
  await expect(about.locator('.md-content')).toContainText('blocked')
  await expect(about.locator('.md-content')).toContainText('tracker')
  expect(await page.evaluate(() => (window as unknown as { __gamesMarkdownXss?: number }).__gamesMarkdownXss)).toBeUndefined()

  // Narrow mobile viewport keeps zero horizontal overflow.
  await page.setViewportSize({ width: 360, height: 680 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
  expect(external).toEqual([])
})

test('game listings invite players to make their own version and link source only when available', async ({
  page,
  baseURL,
}) => {
  const rev = 'c'.repeat(40)
  const closedGame = await buildPublishedWasmGame({
    name: 'closed-hop',
    title: 'Closed Hop',
    description: 'Jump across clouds.',
  })
  const releaseSourceRepo = `htree://${closedGame.npub}/release-hop`
  const releaseSourceGame = await buildPublishedWasmGame({
    key: closedGame.key,
    name: 'release-hop',
    title: 'Release Hop',
    description: 'Open-source game with source in signed release.',
    source: { git: releaseSourceRepo, rev },
  })
  const taggedRepo = `htree://${closedGame.npub}/open-catch`
  const openGame = await buildPublishedWasmGame({
    key: closedGame.key,
    name: 'open-catch',
    title: 'Open Catch',
    description: 'Open-source star catching.',
    repository: `https://git.iris.to/#/${closedGame.npub}/open-catch`,
    source: { git: taggedRepo, rev },
  })
  await seedPublicGraphAuthors(page, [closedGame.author])

  const external: string[] = []
  const cdnRequests: string[] = []
  let cdnBytes = 0
  await page.addInitScript(() => {
    const writes: string[] = []
    ;(window as unknown as { __copiedTexts: string[] }).__copiedTexts = writes
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          writes.push(text)
        },
      },
    })
  })

  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter.kinds?.includes(32267)) {
        const want = filter['#d'] as string[] | undefined
        for (const g of [closedGame, releaseSourceGame, openGame]) {
          if (!want || want.includes(g.name)) ws.send(JSON.stringify(['EVENT', id, g.listingEvent]))
        }
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.route(/^https:\/\/(?:cdn\.iris\.to|blossom\.primal\.net)\//, async (r) => {
    cdnRequests.push(r.request().url())
    const hex = r.request().url().match(/^https:\/\/(?:cdn\.iris\.to|blossom\.primal\.net)\/([a-f0-9]{64})\.bin$/)?.[1]
    const bytes = hex
      ? ((await closedGame.getBlock(hex)) ?? (await releaseSourceGame.getBlock(hex)) ?? (await openGame.getBlock(hex)))
      : null
    if (!bytes) return r.abort()
    cdnBytes += bytes.byteLength
    return r.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
  })
  page.on('request', (r) => {
    if (
      !r.url().startsWith(baseURL + '/') &&
      !r.url().startsWith('https://cdn.iris.to/') &&
      !r.url().startsWith('https://blossom.primal.net/')
    ) {
      external.push(r.url())
    }
  })

  const own = page.getByRole('region', { name: 'Make your own version' })
  const sourceLink = own.getByTestId('game-source-link')
  const lastCopied = () =>
    page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts.at(-1))

  // 1. Game without declared source copies the page URL and shows no source link.
  await page.goto(closedGame.listingPath)
  await expect(own).toContainText('Point your AI agent at this page and tell it what to change')
  await expect(sourceLink).toHaveCount(0)
  await expect(page.getByText('Remix with AI')).toHaveCount(0)
  await own.getByRole('button', { name: 'Copy URL' }).click()
  await expect(own.getByTestId('agent-url-copy')).toContainText('Copied')
  expect(await lastCopied()).toBe(new URL(closedGame.listingPath, baseURL).href)
  expect(cdnBytes).toBeLessThan(8192)

  // 2. Game with package.source in its signed release links git.iris.to without downloading WASM.
  const bytesBeforeRelease = cdnBytes
  await page.goto(releaseSourceGame.listingPath)
  await expect(sourceLink).toHaveAttribute('href', `https://git.iris.to/#/${closedGame.npub}/release-hop`)
  await expect(sourceLink).toHaveAttribute('target', '_blank')
  await expect(sourceLink).toHaveAttribute('rel', 'noopener noreferrer')
  expect(cdnBytes - bytesBeforeRelease).toBeLessThan(8192)

  // 3. Game with repository tag on kind 32267 links source immediately with zero additional CDN fetches.
  const cdnBeforeTagged = cdnRequests.length
  await page.goto(openGame.listingPath)
  await expect(sourceLink).toHaveAttribute('href', `https://git.iris.to/#/${openGame.npub}/open-catch`)
  expect(cdnRequests.length).toBe(cdnBeforeTagged)
  expect(external).toEqual([])

  // Zero horizontal overflow on narrow mobile viewport (360px).
  await page.setViewportSize({ width: 360, height: 680 })
  await expect(sourceLink).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
})
