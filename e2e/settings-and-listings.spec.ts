import { expect, test, type BrowserContext } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { decode } from 'nostr-tools/nip19'
import { catalog as buildCatalog, json, upload } from '../tests/haps-fixture'
import { listingHash } from '../src/haps-address'
import { PLAYTIME_STORAGE_KEY } from '../src/playtime'
import { PRESENCE_KIND, buildPresenceEvent } from '../src/presence'
import { featuredBlock, playPath } from './fixtures/featured'

const gamesOrigin = 'https://games.iris.to'
const loginOrigin = 'https://login.iris.to'
const lock = JSON.parse(readFileSync('games.lock.json', 'utf8')) as { publisher: string }
const shelfAuthor = decode(lock.publisher).data as string

const bridge = `<!doctype html><script type="module">
  import { createSharedLoginBridgeHost, createSharedLoginVault } from '/identity.js'
  const vault = createSharedLoginVault({
    readState: async () => JSON.parse(sessionStorage.getItem('test-vault')) || { identities: [] },
    writeState: async value => sessionStorage.setItem('test-vault', JSON.stringify(value)),
  })
  createSharedLoginBridgeHost({ vault, allowedOrigins: ['${gamesOrigin}'] }).start()
</script>`

async function kitBundle() {
  const result = await build({
    configFile: false,
    publicDir: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: { entry: fileURLToPath(import.meta.resolve('@iris/identity/sharedLogin')), formats: ['es'] },
    },
  })
  if (!Array.isArray(result)) throw new Error('Expected an in-memory Kit bundle')
  return result[0].output[0].code
}

async function offlineGamesOrigin(context: BrowserContext, baseURL: string) {
  const headers = await readFile('dist/_headers', 'utf8')
  const csp = headers.match(/Content-Security-Policy: (.+)/i)?.[1]
  if (!csp) throw new Error('Missing production CSP')
  const kit = await kitBundle()
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (await featuredBlock(route)) return
    if (url.origin === gamesOrigin) {
      const response = await context.request.get(baseURL + url.pathname, { maxRedirects: 0 })
      return route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': csp } })
    }
    if (url.href === loginOrigin + '/bridge') {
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
  const orbitKey = `${sandboxAuthor}/orbit-arena`
  const pondKey = `${shelfAuthor}/pond-hop`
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
          [pondKey]: {
            key: pondKey,
            author: shelfAuthor,
            name: 'Pond Hop',
            genre: 'Arcade',
            mode: 'Single player',
            description: 'Hop across floating lily pads.',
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
      const [type, id] = JSON.parse(String(raw))
      if (type === 'REQ') ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  page.on('request', (r) => {
    if (!r.url().startsWith(baseURL + '/')) external.push(r.url())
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
  await expect(page.locator('.game-row', { hasText: 'Pond Hop' })).toContainText('20m')

  // Clicking a played game in Settings opens its dedicated listing page showing playtime.
  await page.locator('.game-row a', { hasText: 'Pond Hop' }).click()
  await expect(page).toHaveURL(new RegExp(`${listingHash({ author: shelfAuthor, name: 'pond-hop' }).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`))
  await expect(page.getByRole('region', { name: 'Your playtime' })).toContainText('20m')
  await expect(page.getByRole('region', { name: 'Your playtime' })).toContainText('2')
  await expect(page.getByRole('link', { name: 'Play Pond Hop' })).toHaveAttribute(
    'href',
    '.' + playPath('pond-hop'),
  )

  // Return to Settings via the listing page's Playtime Settings link.
  await page.getByRole('region', { name: 'Your playtime' }).getByRole('link', { name: 'Settings' }).click()
  await expect(page).toHaveURL(/\/#\/settings$/)

  // Turn Track active playtime OFF, reload, and verify Pond Hop records zero new time or sessions.
  const trackingSwitch = page.getByRole('switch', { name: 'Track active playtime' })
  await expect(trackingSwitch).toBeChecked()
  await trackingSwitch.click()
  await expect(trackingSwitch).not.toBeChecked()
  await page.reload()
  await expect(page.getByRole('switch', { name: 'Track active playtime' })).not.toBeChecked()

  await page.goto('/?pond')
  await expect(page.locator('canvas[data-pond]')).toHaveAttribute('data-state', 'ready')
  await page.keyboard.press('Space')
  await page.waitForTimeout(1200)
  await page.keyboard.press('Shift+Tab')
  await page.getByRole('link', { name: 'Games', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()

  const recent = page.getByRole('region', { name: 'Recently played' })
  await expect(recent).toHaveCount(0)
  const afterPausedPlay = await page.evaluate(
    (key) => JSON.parse(localStorage.getItem(key) || 'null'),
    PLAYTIME_STORAGE_KEY,
  )
  expect(afterPausedPlay?.buckets?.guest?.games?.[pondKey]?.playSeconds).toBe(1200)
  expect(afterPausedPlay?.buckets?.guest?.games?.[pondKey]?.sessions).toBe(2)

  // Turn tracking back ON and verify new play session records cleanly.
  await page.getByRole('link', { name: 'Settings', exact: true }).click()
  await page.getByRole('switch', { name: 'Track active playtime' }).click()
  await expect(page.getByRole('switch', { name: 'Track active playtime' })).toBeChecked()

  await page.goto('/?pond')
  await expect(page.locator('canvas[data-pond]')).toHaveAttribute('data-state', 'ready')
  await page.keyboard.press('Space')
  await page.waitForTimeout(1200)
  await page.keyboard.press('Shift+Tab')
  await page.getByRole('link', { name: 'Games', exact: true }).click()

  await expect(recent.getByRole('link').first()).toContainText('Pond Hop')
  const afterResumedPlay = await page.evaluate(
    (key) => JSON.parse(localStorage.getItem(key) || 'null'),
    PLAYTIME_STORAGE_KEY,
  )
  expect(afterResumedPlay?.buckets?.guest?.games?.[pondKey]?.playSeconds).toBeGreaterThan(1200)
  expect(afterResumedPlay?.buckets?.guest?.games?.[pondKey]?.sessions).toBe(3)

  // Toggle Personalize For you OFF and verify Store stays free of local taste banners while keeping playtime.
  await page.getByRole('link', { name: 'Settings', exact: true }).click()
  const personalizeSwitch = page.getByRole('switch', { name: 'Personalize For you' })
  await expect(personalizeSwitch).toBeChecked()
  await personalizeSwitch.click()
  await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Store' }).click()
  await expect(page.getByText(/Tuned locally/)).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Reset taste' })).toHaveCount(0)
  await expect(page.locator('article', { hasText: 'Pond Hop' })).toContainText('20m played')

  // Clear one game's playtime and then clear all in Settings.
  await page.getByRole('link', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Clear playtime for Pond Hop' }).click()
  await expect(page.locator('.game-row', { hasText: 'Pond Hop' })).toHaveCount(0)
  await expect(page.locator('.game-row', { hasText: 'Orbit Arena' })).toHaveCount(1)

  await page.getByRole('button', { name: 'Clear all' }).click()
  await page.getByRole('button', { name: 'Confirm clear' }).click()
  await expect(page.locator('.game-row')).toHaveCount(0)
  await expect(page.getByText(/No playtime recorded yet/)).toBeVisible()

  // Narrow mobile viewports (320px and 360px) keep zero horizontal overflow across Store, Settings, and Listing.
  for (const width of [320, 360]) {
    await page.setViewportSize({ width, height: 680 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
    await page.goto('/' + listingHash({ author: shelfAuthor, name: 'pond-hop' }))
    await expect(page.getByRole('heading', { name: 'Pond Hop' })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
    await page.goto('/?games')
    await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
    await expect(recent).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
  }

  expect(external).toEqual([])
})

test('presence and currently playing toggles default off, publish NIP-38 when enabled, and show friends playing', async ({
  context,
  page,
  baseURL,
}) => {
  await offlineGamesOrigin(context, baseURL!)
  const viewerSk = generateSecretKey()
  const viewerPk = getPublicKey(viewerSk)
  const friendSk = generateSecretKey()
  const friendPk = getPublicKey(friendSk)
  const now = Math.floor(Date.now() / 1000)

  const followList = finalizeEvent(
    { kind: 3, created_at: now, tags: [['p', friendPk, '', 'River']], content: '' },
    viewerSk,
  )
  const friendPlaying = finalizeEvent(
    buildPresenceEvent({
      mode: 'playing',
      game: { author: shelfAuthor, packageName: 'pond-hop', name: 'Pond Hop' },
      nowSec: now,
    }),
    friendSk,
  )

  const publishedEvents: Array<{ kind: number; content: string; tags: string[][] }> = []

  // Provide a real NIP-07 test signer in window.nostr on games.iris.to.
  await page.exposeFunction('__signTestEvent', (draft: { kind: number; created_at: number; tags: string[][]; content: string }) => {
    return finalizeEvent(draft, viewerSk)
  })
  await page.addInitScript((pk) => {
    if (location.hostname === 'games.iris.to') {
      Object.assign(window, {
        nostr: {
          getPublicKey: async () => pk,
          signEvent: async (draft: unknown) =>
            (window as unknown as { __signTestEvent: (d: unknown) => Promise<unknown> }).__signTestEvent(draft),
        },
      })
    }
  }, viewerPk)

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
        publishedEvents.push({ kind: a.kind, content: a.content, tags: a.tags })
        ws.send(JSON.stringify(['OK', a.id, true, '']))
        return
      }
      if (type !== 'REQ') return
      const id = a
      const filter = b
      if (filter.kinds?.includes(3) && filter.authors?.includes(viewerPk)) {
        ws.send(JSON.stringify(['EVENT', id, followList]))
      } else if (filter.kinds?.includes(PRESENCE_KIND) && filter.authors?.includes(friendPk)) {
        ws.send(JSON.stringify(['EVENT', id, friendPlaying]))
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })

  await page.goto(gamesOrigin + '/?settings')
  const presenceSwitch = page.getByRole('switch', { name: 'Show online presence' })
  const playingSwitch = page.getByRole('switch', { name: 'Show what you’re playing' })
  await expect(presenceSwitch).not.toBeChecked()
  await expect(playingSwitch).not.toBeChecked()
  await expect(playingSwitch).toBeDisabled()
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

  // Sign in directly from the header Sign in button (still publishes nothing while presence is OFF).
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByRole('button', { name: 'Sign in with extension', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Your profile', exact: true })).toBeVisible()
  expect(publishedEvents).toEqual([])

  // Enable online presence + show what you're playing in Settings.
  await presenceSwitch.click()
  await expect(presenceSwitch).toBeChecked()
  await expect(playingSwitch).toBeEnabled()
  await expect.poll(() => publishedEvents.some((e) => e.kind === PRESENCE_KIND && e.content === 'Online')).toBe(true)

  await playingSwitch.click()
  await expect(playingSwitch).toBeChecked()

  // Reloading games.iris.to auto-restores the shared profile and shows Your profile in header.
  await page.reload()
  await expect(page.getByRole('button', { name: 'Your profile', exact: true })).toBeVisible()

  // Friends list shows River playing Pond Hop with link to Pond Hop's listing page.
  await page.getByRole('button', { name: 'Friends', exact: true }).click()
  await page.getByRole('button', { name: 'Load friends', exact: true }).click()
  const playingLink = page.getByRole('link', { name: 'Playing Pond Hop' })
  await expect(playingLink).toBeVisible()
  await expect(playingLink).toHaveAttribute('href', './' + listingHash({ author: shelfAuthor, name: 'pond-hop' }))
  await page.keyboard.press('Escape')

  // Turning Show online presence OFF immediately publishes a clear NIP-38 status.
  await page.getByRole('switch', { name: 'Show online presence' }).click()
  await expect.poll(() => publishedEvents.some((e) => e.kind === PRESENCE_KIND && e.content === '')).toBe(true)
  // Re-enable before launching Pond Hop.
  await page.getByRole('switch', { name: 'Show online presence' }).click()
  await expect(page.getByRole('switch', { name: 'Show what you’re playing' })).toBeChecked()

  // Launch Pond Hop and verify it publishes a NIP-38 currently-playing event with the canonical listing URL.
  await page.goto(gamesOrigin + '/?pond')
  await expect(page.locator('canvas[data-pond]')).toHaveAttribute('data-state', 'ready')
  await expect
    .poll(() =>
      publishedEvents.some(
        (e) =>
          e.kind === PRESENCE_KIND &&
          e.content === 'Pond Hop' &&
          e.tags.some(
            (t) =>
              t[0] === 'r' &&
              t[1] === 'https://games.iris.to/' + listingHash({ author: shelfAuthor, name: 'pond-hop' }),
          ),
      ),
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
  const key = generateSecretKey()
  const game = {
    ...JSON.parse(readFileSync('examples/pond-hop/game.json', 'utf8')),
    title: 'Starlight Pond',
  }
  const { blocks, release, put } = await buildCatalog({ 'game.json': json(game) })
  const pkg = { ...release.package, name: 'starlight-pond' }
  const createdAt = Math.floor(Date.now() / 1000)
  const releaseEvent = finalizeEvent(
    {
      kind: 30078,
      created_at: createdAt,
      tags: [['d', `haps/release/${pkg.name}/1.0.0/iris-game-v1`]],
      content: JSON.stringify({ ...release, package: pkg }),
    },
    key,
  )
  const cid = await put(json(releaseEvent))
  const { payload, store } = await upload(blocks)
  const head = finalizeEvent(
    {
      kind: 32267,
      created_at: createdAt,
      tags: [
        ['d', pkg.name],
        ['name', 'Starlight Pond'],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload,
        description: 'Leap across glowing starlight pads.',
        card: cid,
        releases: [{ id: releaseEvent.id, cid, target: pkg.target, version: pkg.version }],
      }),
    },
    key,
  )

  const cdnRequests: string[] = []
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter.kinds?.includes(32267)) {
        ws.send(JSON.stringify(['EVENT', id, head]))
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.route(/^https:\/\/cdn\.iris\.to\//, async (r) => {
    cdnRequests.push(r.request().url())
    const hex = r.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    if (!hex) return r.abort()
    const { fromHex } = await import('@hashtree/core')
    const bytes = await store.get(fromHex(hex))
    if (!bytes) return r.abort()
    return r.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
  })

  // Cold load the separate listing URL: renders details & playtime without fetching any game payload blocks.
  const listing = listingHash({ author: head.pubkey, name: pkg.name })
  await page.goto('/' + listing)
  await expect(page.getByRole('heading', { name: 'Starlight Pond' })).toBeVisible()
  await expect(page.locator('main')).toContainText('Leap across glowing starlight pads.')
  await expect(page.getByRole('region', { name: 'Your playtime' })).toContainText('Not played yet')
  expect(cdnRequests).toEqual([])

  // Clicking Play downloads and launches into the separate pinned #/npub/game/play?nhash= URL.
  await page.getByRole('button', { name: 'Play Starlight Pond' }).click()
  await expect(page.locator('canvas[data-pond]')).toHaveAttribute('data-state', 'ready')
  expect(new URL(page.url()).hash).toContain('/play?nhash=')
  expect(cdnRequests.length).toBeGreaterThan(0)

  // Invalid listing URL shows a clean error with Back to Store.
  await page.goto('/?listing=bad')
  await expect(page.getByRole('status')).toContainText('invalid')
  await page.getByRole('link', { name: 'Back to Store' }).click()
  await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
})
