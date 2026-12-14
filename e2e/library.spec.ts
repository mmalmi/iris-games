import { playPath, legacyPlayPath, featuredBlock } from './fixtures/featured'
import { expect, test, type WebSocketRoute } from '@playwright/test'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
import {
  buildSessionEvent,
  SESSION_PRUNE_MS,
  SESSION_TAG,
  SESSION_TTL_SEC,
  sessionGameKeyFromSearch,
} from '../src/sandbox/lobby'

const catalog = 'https://games.iris.to'

test('library, games and shared links stay on Games and load the player on demand', async ({
  page,
  baseURL,
}) => {
  const unexpected: string[] = []
  const downloads: string[] = []
  const requests: string[] = []
  const csp = readFileSync('dist/_headers', 'utf8').match(/Content-Security-Policy: (.+)/)![1]
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (await featuredBlock(route)) {
      downloads.push(url.pathname)
      return
    }
    if (url.origin !== catalog) {
      unexpected.push(url.origin)
      return route.abort()
    }
    requests.push(url.pathname)
    const response = await page.request.get(baseURL + url.pathname)
    return route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': csp } })
  })
  await page.goto(catalog)
  await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
  await expect(page.locator('footer')).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Recently played' })).toHaveCount(0)
  const add = page.getByRole('link', { name: 'Add game' })
  await expect(add).toHaveAttribute('href', '/create')
  await expect(page.getByRole('button', { name: 'Browse Haps' })).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Pond Hop', exact: true })).toHaveAttribute(
    'href',
    /^\.\/#\/npub1[a-z0-9]{58}\/pond-hop$/,
  )
  await page.evaluate(async () => {
    await Promise.all([...document.images].map((image) => image.decode()))
  })
  expect(requests.filter((path) => /\.wasm|\/blocks\/|\/accounts-/.test(path))).toEqual([])
  expect(downloads).toEqual([])
  await page.getByRole('link', { name: 'Pond Hop', exact: true }).click()
  await expect(page).toHaveURL(/https:\/\/games\.iris\.to\/#\/npub1[a-z0-9]{58}\/pond-hop$/)
  expect(downloads).toEqual([])
  await expect(page.getByRole('link', { name: 'Play Pond Hop' })).toHaveAttribute(
    'href',
    '.' + playPath('pond-hop'),
  )
  await page.getByRole('link', { name: 'Play Pond Hop' }).click()
  await expect(page).toHaveURL(catalog + playPath('pond-hop'))
  await expect(page.locator('canvas[data-pond]')).toBeVisible()
  expect(new Set(downloads).size).toBe(2)
  expect(requests.filter((path) => path.includes('/blocks/'))).toEqual([])
  await page.keyboard.press('Shift+Tab')
  await page.getByRole('link', { name: 'Games', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
  await page.unrouteAll({ behavior: 'wait' })
  expect(unexpected).toEqual([])
})

test('Add game tab renders at /create with static HTML for agents, local folder opener, and SEO files', async ({
  page,
  baseURL,
}) => {
  const pageErrors: string[] = []
  page.on('pageerror', (err) => pageErrors.push(err.message))
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id] = JSON.parse(String(raw))
      if (type === 'REQ') ws.send(JSON.stringify(['EOSE', id]))
    })
  })

  // Raw HTML response at /create contains complete instructions & SEO metadata without running JavaScript.
  const rawHtmlRes = await page.request.get(baseURL + '/create')
  expect(rawHtmlRes.status()).toBe(200)
  const rawHtml = await rawHtmlRes.text()
  expect(rawHtml).toContain('Create and publish a game on Iris Games')
  expect(rawHtml).toContain('htree://self/my-game')
  expect(rawHtml).toContain('https://appstore.iris.to/publish/#browser-games')
  expect(rawHtml).toContain('AbiHeader')
  expect(rawHtml).toContain('rel="canonical" href="https://games.iris.to/create"')
  expect(rawHtml).toContain('"@type":"TechArticle"')
  expect(rawHtml).not.toContain('github.com')

  // Plain-text Markdown, llms.txt, robots.txt, sitemap.xml, and OG image all resolve cleanly.
  const mdRes = await page.request.get(baseURL + '/create.md')
  expect(mdRes.status()).toBe(200)
  expect(await mdRes.text()).toContain('htree://self/my-game')
  const llmsRes = await page.request.get(baseURL + '/llms.txt')
  expect(llmsRes.status()).toBe(200)
  expect(await llmsRes.text()).toContain('https://games.iris.to/create')
  const robotsRes = await page.request.get(baseURL + '/robots.txt')
  expect(robotsRes.status()).toBe(200)
  expect(await robotsRes.text()).toContain('Sitemap: https://games.iris.to/sitemap.xml')
  const sitemapRes = await page.request.get(baseURL + '/sitemap.xml')
  expect(sitemapRes.status()).toBe(200)
  expect(await sitemapRes.text()).toContain('https://games.iris.to/create')
  const ogRes = await page.request.get(baseURL + '/og-image.webp')
  expect(ogRes.status()).toBe(200)

  // Clicking the Add game tab (not a dropdown) opens /create inside the app with Open game folder & zero overflow.
  await page.goto('/')
  const addTab = page.getByRole('navigation').getByRole('link', { name: 'Add game' })
  await addTab.click()
  await expect(page).toHaveURL(/\/create$/)
  await expect(addTab).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('heading', { level: 1, name: 'Create and publish a game on Iris Games' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Open game folder' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Copy URL' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Raw Markdown' })).toHaveAttribute('href', '/create.md')
  await expect(page.getByRole('link', { name: 'Publish a browser game with Haps' })).toHaveAttribute(
    'href', 'https://appstore.iris.to/publish/#browser-games',
  )
  const download = page.waitForEvent('download')
  await page.getByRole('link', { name: 'game.json', exact: true }).click()
  const pondStarter = await download
  expect(readFileSync(await pondStarter.path())).toEqual(readFileSync('examples/pond-hop/game.json'))
  await expect(page.locator('#wasm-v1-abi')).toBeHidden()
  await page.getByRole('link', { name: 'wasm-v1 reference' }).click()
  await expect(page.locator('#wasm-v1-abi')).toBeInViewport()

  // A direct link still opens the reference after hydration on a 360px screen.
  await page.setViewportSize({ width: 360, height: 740 })
  await page.reload()
  await expect(page.getByRole('navigation').getByRole('link', { name: 'Add game' })).toHaveAttribute(
    'aria-current',
    'page',
  )
  await expect(page.getByRole('button', { name: 'Open game folder' })).toBeVisible()
  await expect(page.locator('#wasm-v1-abi')).toBeInViewport()
  await expect(page.getByRole('navigation').getByRole('link', { name: 'Add game' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
  await page.getByRole('heading', { name: 'Iris Games', exact: true }).getByRole('link').click()
  await expect(page).toHaveURL(/\/$/)
  await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
  expect(pageErrors).toEqual([])
})

test('open a plain game directory from the library, play it and reject oversized files', async ({ page }) => {
  const dir = mkdtempSync(join(tmpdir(), 'iris-game-'))
  try {
    copyFileSync('examples/pond-hop/game.json', join(dir, 'game.json'))
    const fetched: string[] = []
    page.on('request', (req) => {
      if (req.url().includes('/blocks/') || req.method() !== 'GET') fetched.push(req.url())
    })
    await page.routeWebSocket('**/*', (ws) => {
      if (ws.url().includes('/fips')) return ws.close()
      ws.onMessage((raw) => {
        const [type, id] = JSON.parse(String(raw))
        if (type === 'REQ') ws.send(JSON.stringify(['EOSE', id]))
      })
    })
    await page.goto('/')
    const picker = page.locator('input[webkitdirectory]')
    await picker.setInputFiles(dir)
    const pond = page.locator('canvas[data-pond]')
    await expect(pond).toHaveAttribute('data-state', 'ready')
    expect(page.workers()).toHaveLength(0)
    expect(fetched).toEqual([])
    await page.keyboard.press('Space')
    await expect(pond).toHaveAttribute('data-score', '1')
    await page.keyboard.press('Shift+Tab')
    await page.getByRole('link', { name: 'Games', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
    writeFileSync(join(dir, 'game.json'), 'x'.repeat(2049))
    await picker.setInputFiles(dir)
    await expect(page.getByRole('alert')).toContainText('Choose a game export')
    expect(page.workers()).toHaveLength(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a remote failure falls back to the same pinned objects and refuses corrupted data', async ({
  page,
  baseURL,
}) => {
  let corrupt = false
  const blocks: string[] = []
  await page.route('**/*', async (r) => {
    const url = new URL(r.request().url())
    if (url.origin !== catalog) return r.abort()
    if (url.pathname.startsWith('/blocks/')) {
      blocks.push(url.pathname)
      if (corrupt) return r.fulfill({ body: 'invalid bytes' })
    }
    const response = await page.request.get(baseURL + url.pathname)
    return r.fulfill({ response })
  })
  const link = catalog + playPath('pond-hop')
  await page.goto(link)
  await expect(page.locator('canvas[data-pond]')).toHaveAttribute('data-state', 'ready')
  expect(blocks).toHaveLength(2)
  corrupt = true
  await page.reload()
  await expect(page.getByRole('status')).toContainText('Couldn’t load the game')
  await expect(page.locator('canvas')).toHaveCount(0)
})

test('old featured bookmarks and saved games migrate to the same content hash', async ({ page, baseURL }) => {
  const legacyPin = legacyPlayPath('pond-hop')
  const hashPin = playPath('pond-hop')
  const old = legacyPin.split('&nhash=')[0] + '&version=1.0.0'
  await page.goto(old)
  await expect(page.locator('canvas[data-pond]')).toBeVisible()
  await expect(page).toHaveURL(baseURL + legacyPin)
  await page.evaluate((link) => localStorage.setItem('iris-games.saved', JSON.stringify(['.' + link])), old)
  await page.goto('/')
  await page.getByRole('button', { name: 'Saved', exact: true }).click()
  await page.getByRole('link', { name: 'Pond Hop', exact: true }).click()
  await expect(page.getByRole('link', { name: 'Play Pond Hop' })).toHaveAttribute('href', '.' + hashPin)
})

test('the store streams open sessions live, keeps the count across listings, and expires stale sessions', async ({
  page,
}) => {
  const now = Math.floor(Date.now() / 1000)
  const key = generateSecretKey()
  await page.clock.install()
  const gameQuery = legacyPlayPath('pond-hop').slice(1)
  function announcement(id: string, players: number, nowSec = now, ended = false) {
    return finalizeEvent(
      buildSessionEvent({
        gameKey: sessionGameKeyFromSearch(gameQuery)!,
        gameQuery,
        title: 'Pond ' + id,
        peer: '02' + id.repeat(64),
        secret: 'b'.repeat(48),
        access: 'open',
        anonymous: true,
        players,
        maxPlayers: 3,
        startedAt: nowSec,
        nowSec,
        ended,
      }),
      key,
    )
  }
  const events = [announcement('1', 1), announcement('2', 2), announcement('3', 3), announcement('4', 1, now - 200)]
  const activeSubs = new Set<{ ws: WebSocketRoute; id: string }>()
  let sessionSubCount = 0
  function pushLive(...nextEvents: ReturnType<typeof announcement>[]) {
    events.push(...nextEvents)
    for (const sub of activeSubs) {
      for (const ev of nextEvents) {
        try {
          sub.ws.send(JSON.stringify(['EVENT', sub.id, ev]))
        } catch {
          activeSubs.delete(sub)
        }
      }
    }
  }
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    const subs = new Map<string, { ws: WebSocketRoute; id: string }>()
    ws.onClose(() => {
      for (const entry of subs.values()) activeSubs.delete(entry)
      subs.clear()
    })
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type === 'CLOSE') {
        const entry = subs.get(id)
        if (entry) {
          activeSubs.delete(entry)
          subs.delete(id)
        }
        return
      }
      if (type !== 'REQ') return
      if (filter['#t']?.includes(SESSION_TAG)) {
        sessionSubCount++
        const entry = { ws, id }
        subs.set(id, entry)
        activeSubs.add(entry)
        for (const event of events) ws.send(JSON.stringify(['EVENT', id, event]))
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.setViewportSize({ width: 320, height: 680 })
  await page.goto('/')
  const button = page.getByRole('navigation').getByRole('button', { name: 'Open sessions' })
  await expect(button).toContainText('2')
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)

  await button.click()
  const dialog = page.getByRole('dialog', { name: 'Open sessions' })
  await expect(dialog.getByRole('link')).toHaveCount(2)
  const subsBeforeLive = sessionSubCount

  // Live ended events update the open dialog and header count immediately over the already-open WebSocket.
  pushLive(announcement('1', 1, now + 1, true), announcement('2', 2, now + 1, true))
  await expect(dialog).toContainText('No open multiplayer sessions')
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(button).toHaveText('Open sessions')
  expect(sessionSubCount).toBe(subsBeforeLive)

  // Live new open session updates the count immediately to 1 without clicking Refresh or waiting 45s.
  pushLive(announcement('5', 1, now + 2))
  await expect(button).toContainText('1')
  expect(sessionSubCount).toBe(subsBeforeLive)

  // Navigating to a game listing keeps Open sessions, its live count, and zero overflow at 320px.
  await page.getByRole('link', { name: 'Pond Hop', exact: true }).click()
  await expect(page).toHaveURL(/#\/npub1[a-z0-9]{58}\/pond-hop$/)
  await expect(button).toContainText('1')
  expect(sessionSubCount).toBe(subsBeforeLive)
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)

  // Fast-forwarding past SESSION_TTL_SEC expires stale sessions automatically via the prune timer.
  await page.clock.fastForward(SESSION_TTL_SEC * 1000 + SESSION_PRUNE_MS + 5000)
  await expect(button).toHaveText('Open sessions')

  // Refresh still restarts the live subscription cleanly.
  const browserNowSec = await page.evaluate(() => Math.floor(Date.now() / 1000))
  events.push(announcement('6', 1, browserNowSec))
  await button.click()
  await dialog.getByRole('button', { name: 'Refresh sessions' }).click()
  await expect(dialog.getByRole('link')).toHaveCount(1)
  await expect(dialog).toContainText('Pond 6')
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(button).toContainText('1')
  expect(sessionSubCount).toBeGreaterThan(subsBeforeLive)
})
