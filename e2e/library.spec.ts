import { expect, test, type WebSocketRoute } from '@playwright/test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
import { buildPublishedWasmGame, makeWasmFiles } from '../tests/wasm-fixture'
import { seedPublicGraphAuthors } from './fixtures/socialGraph'

const catalog = 'https://games.iris.to'

test('Settings links to Iris App Store and Zapstore on small screens', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 })
  await page.routeWebSocket('**/*', socket => socket.close())
  await page.goto('/#/settings')
  await expect(page.getByRole('link', { name: 'Desktop app on Iris App Store', exact: true })).toHaveAttribute(
    'href', /^https:\/\/appstore\.iris\.to\/#\/[^/]+\/iris-games$/,
  )
  await expect(page.getByRole('link', { name: 'Android app on Zapstore' })).toHaveAttribute(
    'href', 'https://zapstore.dev/apps/to.iris.games',
  )
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
})

test('library, games and shared links stay on Games and load the player on demand', async ({
  page,
  baseURL,
}) => {
  const starCatch = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Catch five stars in a row.',
  })
  await seedPublicGraphAuthors(page, [starCatch.author])
  const unexpected: string[] = []
  const downloads: string[] = []
  const requests: string[] = []
  const csp = readFileSync('dist/_headers', 'utf8').match(/Content-Security-Policy: (.+)/)![1]
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter?.kinds?.includes(32267)) ws.send(JSON.stringify(['EVENT', id, starCatch.listingEvent]))
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    const hex = url.href.match(/^https:\/\/(?:cdn\.iris\.to|blossom\.primal\.net)\/([a-f0-9]{64})\.bin$/)?.[1]
    if (hex) {
      const body = await starCatch.getBlock(hex)
      if (body) {
        downloads.push(url.pathname)
        return route.fulfill({ body: Buffer.from(body), headers: { 'access-control-allow-origin': '*' } })
      }
      return route.abort()
    }
    if (url.origin !== catalog) {
      unexpected.push(url.origin)
      return route.abort()
    }
    requests.push(url.pathname)
    const response = await page.request.get(baseURL + url.pathname, { maxRedirects: 0, maxRetries: 3 })
    return route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': csp } })
  })
  await page.goto(catalog)
  await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
  await expect(page.locator('footer')).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Recently played' })).toHaveCount(0)
  const add = page.getByRole('link', { name: 'Add game' })
  await expect(add).toHaveAttribute('href', '/create')
  await expect(page.getByRole('button', { name: 'Browse Haps' })).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Star Catch', exact: true })).toHaveAttribute(
    'href',
    starCatch.listingPath,
  )
  await page.evaluate(async () => {
    await Promise.all([...document.images].map((image) => image.decode()))
  })
  expect(requests.filter((path) => /\.wasm|\/blocks\/|\/accounts-/.test(path))).toEqual([])
  expect(downloads).toEqual([])
  await page.getByRole('link', { name: 'Star Catch', exact: true }).click()
  await expect(page).toHaveURL(catalog + starCatch.listingPath)
  expect(downloads).toEqual([])
  await page.getByRole('button', { name: 'Play Star Catch' }).click()
  await expect(page).toHaveURL(catalog + starCatch.playPath)
  const sandbox = page.locator('canvas[data-sandbox]')
  await expect(sandbox).toHaveAttribute('data-state', 'ready')
  const frames = Number(await sandbox.getAttribute('data-frames'))
  await expect.poll(async () => Number(await sandbox.getAttribute('data-frames'))).toBeGreaterThan(frames)
  expect(downloads.length).toBeGreaterThan(0)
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
  expect(rawHtml).not.toContain('pond-v1')

  // Plain-text Markdown, llms.txt, robots.txt, sitemap.xml, OG images, icons, manifest, and 404 all resolve cleanly.
  const mdRes = await page.request.get(baseURL + '/create.md')
  expect(mdRes.status()).toBe(200)
  expect(await mdRes.text()).toContain('htree://self/my-game')
  const llmsRes = await page.request.get(baseURL + '/llms.txt')
  expect(llmsRes.status()).toBe(200)
  const llmsText = await llmsRes.text()
  expect(llmsText).toContain('https://games.iris.to/create')
  expect(llmsText).not.toContain('pond-v1')
  const robotsRes = await page.request.get(baseURL + '/robots.txt')
  expect(robotsRes.status()).toBe(200)
  expect(await robotsRes.text()).toContain('Sitemap: https://games.iris.to/sitemap.xml')
  const sitemapRes = await page.request.get(baseURL + '/sitemap.xml')
  expect(sitemapRes.status()).toBe(200)
  expect(await sitemapRes.text()).toContain('https://games.iris.to/create')
  for (const asset of [
    '/og-image.png',
    '/og-image.webp',
    '/games.svg',
    '/favicon.ico',
    '/icon-192.png',
    '/icon-512.png',
    '/apple-touch-icon.png',
    '/site.webmanifest',
  ]) {
    const res = await page.request.get(baseURL + asset)
    expect(res.status(), asset).toBe(200)
  }
  const notFoundRes = await page.request.get(baseURL + '/404.html')
  expect(notFoundRes.status()).toBe(200)
  const notFoundHtml = await notFoundRes.text()
  expect(notFoundHtml).toContain('src="/games.svg"')
  expect(notFoundHtml).not.toContain('orbit.svg')
  expect(notFoundHtml).toContain('name="robots" content="noindex"')

  // Clicking the Add game tab (not a dropdown) opens /create inside the app with Open game folder & zero overflow.
  await page.goto('/')
  await expect(page).toHaveTitle('Iris Games — Play browser games with friends')
  await expect(page.getByRole('heading', { level: 1, name: 'Iris Games' })).toBeVisible()
  expect(await page.evaluate(() => ({
    h1s: document.querySelectorAll('h1').length,
    canonicals: [...document.querySelectorAll('link[rel="canonical"]')].map((el) => el.getAttribute('href')),
    descriptions: document.querySelectorAll('meta[name="description"]').length,
    robots: document.querySelector('meta[name="robots"]')?.getAttribute('content'),
  }))).toEqual({
    h1s: 1,
    canonicals: ['https://games.iris.to/'],
    descriptions: 1,
    robots: 'index, follow, max-image-preview:large',
  })
  const addTab = page.getByRole('navigation').getByRole('link', { name: 'Add game' })
  await addTab.click()
  await expect(page).toHaveURL(/\/create$/)
  await expect(page).toHaveTitle('Create and publish a browser game · Iris Games')
  await expect(addTab).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('heading', { level: 1, name: 'Create and publish a game on Iris Games' })).toBeVisible()
  expect(await page.evaluate(() => ({
    h1s: document.querySelectorAll('h1').length,
    canonicals: [...document.querySelectorAll('link[rel="canonical"]')].map((el) => el.getAttribute('href')),
    robots: document.querySelector('meta[name="robots"]')?.getAttribute('content'),
  }))).toEqual({
    h1s: 1,
    canonicals: ['https://games.iris.to/create'],
    robots: 'index, follow, max-image-preview:large',
  })
  await expect(page.getByRole('button', { name: 'Open game folder' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Copy URL' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Raw Markdown' })).toHaveAttribute('href', '/create.md')
  await expect(page.getByRole('link', { name: 'Source on Iris Git' })).toHaveAttribute(
    'href',
    'https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games',
  )
  await expect(page.getByRole('link', { name: 'Publish a browser game with Haps' })).toHaveAttribute(
    'href', 'https://appstore.iris.to/publish/#browser-games',
  )
  await expect(page.getByRole('link', { name: 'game.rs', exact: true })).toHaveAttribute(
    'href',
    '/examples/star-catch/game.rs',
  )
  await expect(page.getByRole('link', { name: 'stage/game.json', exact: true })).toHaveAttribute(
    'href',
    '/examples/star-catch/game.json',
  )
  expect(await (await page.request.get(baseURL + '/examples/star-catch/game.rs')).text()).toEqual(
    readFileSync('examples/star-catch/game.rs', 'utf8'),
  )
  expect(await (await page.request.get(baseURL + '/examples/star-catch/game.json')).text()).toEqual(
    readFileSync('examples/star-catch/game.json', 'utf8'),
  )
  expect(existsSync('dist/examples/pond-hop/game.json')).toBe(false)
  expect(existsSync('dist/docs/pond-spec.txt')).toBe(false)
  await expect(page.getByText('Pond Hop')).toHaveCount(0)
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
  await expect(page).toHaveTitle('Iris Games — Play browser games with friends')
  await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
  expect(await page.evaluate(() => ({
    h1s: document.querySelectorAll('h1').length,
    canonicals: [...document.querySelectorAll('link[rel="canonical"]')].map((el) => el.getAttribute('href')),
    robots: document.querySelector('meta[name="robots"]')?.getAttribute('content'),
  }))).toEqual({
    h1s: 1,
    canonicals: ['https://games.iris.to/'],
    robots: 'index, follow, max-image-preview:large',
  })

  // Utility/invalid hash routes set noindex and restore indexable metadata when returning to Store.
  await page.goto('/#/not-a-valid-route')
  await expect(page).toHaveTitle('Page not found · Iris Games')
  expect(await page.evaluate(() => ({
    h1s: document.querySelectorAll('h1').length,
    robots: document.querySelector('meta[name="robots"]')?.getAttribute('content'),
  }))).toEqual({ h1s: 1, robots: 'noindex' })
  await page.getByRole('link', { name: 'Back to Store' }).click()
  await expect(page).toHaveTitle('Iris Games — Play browser games with friends')
  expect(await page.evaluate(() => document.querySelector('meta[name="robots"]')?.getAttribute('content'))).toBe(
    'index, follow, max-image-preview:large',
  )
  expect(pageErrors).toEqual([])
})

test('open a plain wasm-v1 directory from the library, play it and reject oversized or legacy pond-v1 files', async ({
  page,
}) => {
  const dir = mkdtempSync(join(tmpdir(), 'iris-game-'))
  const pondDir = mkdtempSync(join(tmpdir(), 'iris-pond-'))
  try {
    const files = makeWasmFiles({ title: 'Local Star', objective: 'Catch local stars.' })
    writeFileSync(join(dir, 'game.json'), files['game.json'])
    writeFileSync(join(dir, 'game.wasm'), files['game.wasm'])
    writeFileSync(join(pondDir, 'game.json'), JSON.stringify({ version: 1, engine: 'pond-v1', title: 'Old Pond' }))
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
    const sandbox = page.locator('canvas[data-sandbox]')
    await expect(sandbox).toHaveAttribute('data-state', 'ready')
    expect(page.workers()).toHaveLength(1)
    expect(fetched).toEqual([])
    await page.keyboard.press('Shift+Tab')
    await page.getByRole('link', { name: 'Games', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
    await page.getByRole('button', { name: 'Close Local Star' }).click()
    await expect.poll(() => page.workers().length).toBe(0)

    // Legacy single-file pond-v1 folder is rejected cleanly.
    await picker.setInputFiles(pondDir)
    await expect(page.getByRole('alert')).toContainText('Choose a game export')
    expect(page.workers()).toHaveLength(0)

    // Oversized game.json is rejected cleanly.
    writeFileSync(join(dir, 'game.json'), 'x'.repeat(4097))
    await picker.setInputFiles(dir)
    await expect(page.getByRole('alert')).toContainText('Choose a game export')
    expect(page.workers()).toHaveLength(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(pondDir, { recursive: true, force: true })
  }
})

test('corrupted remote Haps blocks are refused without launching a player', async ({
  page,
  baseURL,
}) => {
  const starCatch = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Catch stars.',
  })
  let corrupt = false
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter?.kinds?.includes(32267)) ws.send(JSON.stringify(['EVENT', id, starCatch.listingEvent]))
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.route('**/*', async (r) => {
    const url = new URL(r.request().url())
    const hex = url.href.match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    if (hex) {
      if (corrupt) return r.fulfill({ body: 'invalid bytes', headers: { 'access-control-allow-origin': '*' } })
      const body = await starCatch.getBlock(hex)
      if (body) return r.fulfill({ body: Buffer.from(body), headers: { 'access-control-allow-origin': '*' } })
      return r.abort()
    }
    if (url.origin !== catalog) return r.abort()
    const response = await page.request.get(baseURL + url.pathname, { maxRedirects: 0, maxRetries: 3 })
    // The page may have moved on meanwhile, which drops what it asked for.
    return r.fulfill({ response }).catch(() => undefined)
  })
  const link = catalog + starCatch.playPath
  await page.goto(link)
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
  corrupt = true
  // Clear IndexedDB block cache before reload so the corrupted remote bytes are fetched.
  await page.evaluate(async () => {
    const dbs = (await indexedDB.databases?.()) ?? []
    for (const db of dbs) if (db.name) indexedDB.deleteDatabase(db.name)
  })
  await page.reload()
  await expect(page.getByRole('dialog', { name: 'Open game' }).getByRole('status')).toContainText('Couldn’t open')
  await expect(page.locator('canvas')).toHaveCount(0)

  // The signed listing still resolves even though its remote payload is broken.
  await page.goto(catalog + starCatch.listingPath)
  await expect(page.getByTestId('game-release-meta')).toContainText(starCatch.version)
  await page.getByRole('button', { name: 'Play Star Catch' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Couldn’t open' })).toBeVisible()
  await expect(page.locator('canvas[data-sandbox]')).toHaveCount(0)
})

test('saved legacy ?game= bookmarks migrate to hash routes', async ({ page }) => {
  const starCatch = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Catch stars.',
  })
  await seedPublicGraphAuthors(page, [starCatch.author])
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter?.kinds?.includes(32267)) ws.send(JSON.stringify(['EVENT', id, starCatch.listingEvent]))
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.addInitScript((legacyUrl) => {
    localStorage.setItem('iris-games.saved', JSON.stringify([legacyUrl]))
  }, './?game=' + starCatch.npub + '/' + starCatch.name)
  await page.goto('/')
  await page.getByRole('button', { name: 'Favorites', exact: true }).click()
  await expect(page.getByRole('link', { name: 'Star Catch', exact: true })).toBeVisible()
})

test('the store streams open sessions live, keeps the count across listings, and expires stale sessions', async ({
  page,
}) => {
  const starCatch = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Multiplayer star catch.',
    multiplayer: true,
  })
  await seedPublicGraphAuthors(page, [starCatch.author])
  const now = Math.floor(Date.now() / 1000)
  const key = generateSecretKey()
  await page.clock.install()
  const gameQuery = starCatch.legacyPlayPath.slice(1)
  function announcement(id: string, players: number, nowSec = now, ended = false, startedAt = nowSec) {
    return finalizeEvent(
      buildSessionEvent({
        gameKey: sessionGameKeyFromSearch(gameQuery)!,
        gameQuery,
        title: 'Star Room ' + id,
        peer: '02' + id.repeat(64),
        secret: 'b'.repeat(48),
        access: 'open',
        anonymous: true,
        players,
        maxPlayers: 3,
        startedAt,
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
      if (filter.kinds?.includes(32267)) {
        ws.send(JSON.stringify(['EVENT', id, starCatch.listingEvent]))
      }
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
  const heading = dialog.getByRole('heading', { name: 'Open sessions' })
  await expect(heading).toHaveText('Open sessions 2')
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  await expect(dialog.getByRole('link')).toHaveCount(2)
  const subsBeforeLive = sessionSubCount

  // Live ended events update the open dialog and header count immediately over the already-open WebSocket.
  pushLive(announcement('1', 1, now + 1, true), announcement('2', 2, now + 1, true))
  await expect(dialog).toContainText('No open multiplayer sessions')
  await expect(heading).toHaveText('Open sessions')
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(button).toHaveText('Open sessions')
  expect(sessionSubCount).toBe(subsBeforeLive)

  // Live new open session updates the count immediately to 1 without clicking Refresh or waiting 45s.
  pushLive(announcement('5', 1, now + 2))
  await expect(button).toContainText('1')
  expect(sessionSubCount).toBe(subsBeforeLive)

  // Navigating to a game listing keeps Open sessions, its live count, and zero overflow at 320px.
  await page.getByRole('link', { name: 'Star Catch', exact: true }).click()
  await expect(page).toHaveURL(/\/npub1[a-z0-9]{58}\/star-catch$/)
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
  await expect(dialog).toContainText('Star Room 6')
  const refresh = dialog.getByRole('button', { name: 'Refresh sessions' })
  await expect(refresh).toBeEnabled()

  // New arrivals wait for an explicit refresh. The same row stays under the pointer.
  pushLive(announcement('7', 1, browserNowSec + 1))
  await expect(button).toContainText('2')
  await expect(refresh).toHaveText('1 new')
  await expect(heading).toHaveText('Open sessions 2')
  await expect(dialog.locator('.row strong')).toHaveText(['Star Room 6'])
  await refresh.click()
  const titles = ['Star Room 7', 'Star Room 6']
  await expect(dialog.locator('.row strong')).toHaveText(titles)

  // Player changes and expiry stay live without bumping the room to the top.
  pushLive(announcement('6', 2, browserNowSec + 2, false, browserNowSec))
  await expect(dialog.locator('.row').last().locator('.count')).toHaveText('2 / 3')
  await expect(dialog.locator('.row strong')).toHaveText(titles)
  pushLive(announcement('7', 3, browserNowSec + 3, false, browserNowSec + 1))
  await expect(dialog.locator('.row strong')).toHaveText(['Star Room 6'])
  await expect(heading).toHaveText('Open sessions 1')
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(button).toContainText('1')
  expect(sessionSubCount).toBeGreaterThan(subsBeforeLive)
})
