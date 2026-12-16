import { expect, test } from '@playwright/test'
import { fromHex } from '@hashtree/core'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { npubEncode } from 'nostr-tools/nip19'
import { catalog, json, upload } from '../tests/haps-fixture'
import { makeWasmFiles } from '../tests/wasm-fixture'
import { seedPublicGraphAuthors } from './fixtures/socialGraph'
import {
  encodeJoinToken,
  listingHash,
  listingPath,
  manifestHash,
  nhashHash,
  playHash,
  playPath,
  profileHash,
  profilePath,
} from '../src/haps-address'

test('clean path routes (/npub, /npub/game, /npub/game/play), legacy #/ routes, and encrypted #/nhash revisions all work', async ({
  page,
}) => {
  const authorSk = generateSecretKey()
  const authorPk = getPublicKey(authorSk)

  const { blocks, release, put } = await catalog(
    makeWasmFiles({ title: 'Aurora Star', objective: 'Catch northern lights.' }),
  )
  const pkg = { ...release.package, name: 'aurora-star' }
  const now = Math.floor(Date.now() / 1000)
  const releaseEvent = finalizeEvent(
    {
      kind: 30078,
      created_at: now,
      tags: [['d', `haps/release/${pkg.name}/1.0.0/iris-game-v1`]],
      content: JSON.stringify({ ...release, package: pkg }),
    },
    authorSk,
  )
  const cid = await put(json(releaseEvent))
  const { payload, store } = await upload(blocks)
  const head = finalizeEvent(
    {
      kind: 32267,
      created_at: now,
      tags: [
        ['d', pkg.name],
        ['name', 'Aurora Star'],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload,
        description: 'Catch northern lights.',
        card: cid,
        releases: [{ id: releaseEvent.id, cid, target: pkg.target, version: pkg.version }],
      }),
    },
    authorSk,
  )
  const profileEvent = finalizeEvent(
    {
      kind: 0,
      created_at: now,
      tags: [],
      content: JSON.stringify({ name: 'Aurora Studio', about: 'Building tiny browser games on Haps.' }),
    },
    authorSk,
  )

  const relayReqs: unknown[] = []
  const httpPaths: string[] = []
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      relayReqs.push(filter)
      if (filter.kinds?.includes(32267)) {
        ws.send(JSON.stringify(['EVENT', id, head]))
      }
      if (filter.kinds?.includes(0) && (!filter.authors || filter.authors.includes(authorPk))) {
        ws.send(JSON.stringify(['EVENT', id, profileEvent]))
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  page.on('request', (req) => {
    const u = new URL(req.url())
    if (u.hostname === '127.0.0.1') httpPaths.push(u.pathname + u.search)
  })
  await page.route(/^https:\/\/cdn\.iris\.to\//, async (route) => {
    const hex = route.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    if (!hex) return route.abort()
    const bytes = await store.get(fromHex(hex))
    if (!bytes) return route.abort()
    return route.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
  })

  const profPath = profilePath({ author: authorPk })
  const listPath = listingPath({ author: authorPk, name: pkg.name })
  const playUrlPath = playPath({ author: authorPk, name: pkg.name })
  const profHash = profileHash({ author: authorPk })
  const listHash = listingHash({ author: authorPk, name: pkg.name })
  const playUrlHash = playHash({ author: authorPk, name: pkg.name })
  const pinNhash = manifestHash(release.manifest)
  const directNhash = nhashHash(pinNhash)

  // 1. Cold-load clean /npub1... renders the full publisher profile page and published games.
  await page.goto(profPath)
  const profilePage = page.getByTestId('profile-page')
  await expect(profilePage).toBeVisible()
  await expect(profilePage.getByRole('heading', { name: 'Aurora Studio' })).toBeVisible()
  await expect(profilePage.getByTestId('profile-page-about')).toContainText('Building tiny browser games on Haps.')
  await expect(profilePage).not.toContainText(/npub1|nhash1/i)
  await expect(profilePage.getByRole('button', { name: 'Copy profile link' })).toBeVisible()
  const gameTile = profilePage.getByRole('link', { name: 'Aurora Star', exact: true })
  await expect(gameTile).toBeVisible()
  await expect(gameTile).toHaveAttribute('href', listPath)

  // 2. Narrow mobile viewport (375px) on /npub keeps zero horizontal overflow.
  await page.setViewportSize({ width: 375, height: 667 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
  await page.setViewportSize({ width: 1170, height: 760 })

  // 3. Clicking a game on the profile page opens /npub/game; clicking publisher navigates back to /npub.
  await gameTile.click()
  await expect(page).toHaveURL(new RegExp(listPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'))
  await expect(page.getByRole('heading', { name: 'Aurora Star' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Open in app' })).toHaveAttribute('href', 'iris-games://open/' + playUrlHash)
  await page.locator('.pub-trigger').click()
  await expect(page).toHaveURL(new RegExp(profPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'))
  await expect(profilePage).toBeVisible()

  // 4. Direct /npub/game/play launches and stays on clean /npub/game/play (never pinning ?nhash=).
  await page.goto(playUrlPath)
  const sandbox = page.locator('canvas[data-sandbox]')
  await expect(sandbox).toHaveAttribute('data-state', 'ready')
  await expect(page).toHaveTitle('Aurora Star · Iris Games')
  expect(new URL(page.url()).pathname).toBe(playUrlPath)

  // 5. Legacy #/npub, #/npub/game, and #/npub/game/play routes remain backward-compatible.
  await page.goto('/' + profHash)
  await expect(profilePage.getByRole('heading', { name: 'Aurora Studio' })).toBeVisible()
  await page.goto('/' + listHash)
  await expect(page.getByRole('heading', { name: 'Aurora Star' })).toBeVisible()

  // 6. Cold-loading direct #/nhash1... immutable (CHK-encrypted) revision launches with ZERO Nostr relay queries and ZERO nhash in HTTP requests.
  await page.goto('about:blank')
  const relayCountBeforeNhash = relayReqs.length
  const httpCountBeforeNhash = httpPaths.length
  await page.goto('/' + directNhash)
  await expect(sandbox).toHaveAttribute('data-state', 'ready')
  await expect(page).toHaveTitle('Aurora Star · Iris Games')
  expect(new URL(page.url()).hash).toBe(directNhash)
  expect(relayReqs.slice(relayCountBeforeNhash)).toEqual([])
  expect(httpPaths.slice(httpCountBeforeNhash).some((p) => p.includes(pinNhash))).toBe(false)

  // 7. Invalid #/ and /npub1bad routes render a friendly Page not found card with Back to Store.
  await page.goto('/#/not-a-valid-route')
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible()
  await page.goto('/npub1bad')
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible()
  await page.getByRole('link', { name: 'Back to Store' }).click()
  await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
})

test('search opens a publisher, a game, a play link and a standalone nhash on desktop and touch', async ({ browser, baseURL }) => {
  const publisher = npubEncode('12'.repeat(32))
  const name = publisher + '/star-catch'
  const pin = manifestHash('ab'.repeat(32))
  const route = '/' + name + '/play'
  for (const hasTouch of [false, true]) {
    const page = await browser.newPage({ baseURL, hasTouch, viewport: { width: hasTouch ? 390 : 1120, height: 800 } })
    for (const [query, expectedPath, expectedHash] of [
      [publisher, '/' + publisher, ''],
      [name, '/' + name, ''],
      ['https://games.iris.to' + route, route, ''],
      ['https://games.iris.to/#' + route, route, ''],
      [pin, '/', '#/' + pin],
    ] as const) {
      await page.goto('/')
      const search = page.getByRole('searchbox', { name: 'Search games' })
      await search.fill(query)
      await search.press('Enter')
      await expect.poll(() => {
        const u = new URL(page.url())
        return `${u.pathname}${u.hash}`
      }).toBe(`${expectedPath}${expectedHash}`)
    }
    await page.close()
  }
})

test('pasting a games.iris.to invite or profile URL into search navigates immediately without pressing Enter', async ({
  page,
}) => {
  const publisher = npubEncode('12'.repeat(32))
  const joinHash = `#join=${encodeJoinToken('02' + 'ab'.repeat(32), 'cd'.repeat(24))}`
  const inviteUrl = `https://games.iris.to/${publisher}/star-catch/play${joinHash}`
  const profileUrl = `https://games.iris.to/${publisher}`

  async function pasteIntoSearch(text: string) {
    const search = page.getByRole('searchbox', { name: 'Search games' })
    await search.click()
    await search.evaluate((el, value) => {
      const data = new DataTransfer()
      data.setData('text/plain', value)
      const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
      const notCancelled = el.dispatchEvent(event)
      if (notCancelled && el instanceof HTMLInputElement) {
        el.value = value
        el.dispatchEvent(new Event('input', { bubbles: true }))
      }
    }, text)
  }

  await page.goto('/')
  await pasteIntoSearch(profileUrl)
  await expect.poll(() => new URL(page.url()).pathname).toBe('/' + publisher)

  await page.goto('/')
  await pasteIntoSearch(inviteUrl)
  await expect.poll(() => {
    const u = new URL(page.url())
    return `${u.pathname}${u.hash}`
  }).toBe(`/${publisher}/star-catch/play${joinHash}`)

  await page.goto('/')
  await pasteIntoSearch('plain search text')
  await expect(page.getByRole('searchbox', { name: 'Search games' })).toHaveValue('plain search text')
  expect(new URL(page.url()).pathname).toBe('/')
})

test('play links fall back to cached signed listings when relays are unavailable', async ({ page }) => {
  const authorSk = generateSecretKey()
  const authorPk = getPublicKey(authorSk)
  await seedPublicGraphAuthors(page, [authorPk])
  const { blocks, release, put } = await catalog(
    makeWasmFiles({ title: 'Cached Star', objective: 'Loads from cache if relays drop.' }),
  )
  const pkg = { ...release.package, name: 'cached-star' }
  const now = Math.floor(Date.now() / 1000)
  const releaseEvent = finalizeEvent(
    {
      kind: 30078,
      created_at: now,
      tags: [['d', `haps/release/${pkg.name}/1.0.0/iris-game-v1`]],
      content: JSON.stringify({ ...release, package: pkg }),
    },
    authorSk,
  )
  const cid = await put(json(releaseEvent))
  const { payload, store } = await upload(blocks)
  const head = finalizeEvent(
    {
      kind: 32267,
      created_at: now,
      tags: [
        ['d', pkg.name],
        ['name', 'Cached Star'],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload,
        description: 'Loads from cache if relays drop.',
        card: cid,
        releases: [{ id: releaseEvent.id, cid, target: pkg.target, version: pkg.version }],
      }),
    },
    authorSk,
  )

  let relaysOnline = true
  await page.routeWebSocket('**/*', (ws) => {
    if (!relaysOnline || ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter.kinds?.includes(32267)) ws.send(JSON.stringify(['EVENT', id, head]))
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.route('https://cdn.iris.to/**', async (route) => {
    const hash = new URL(route.request().url()).pathname.slice(1).replace(/\.bin$/, '')
    const body = await store.get(fromHex(hash))
    if (!body) return route.abort()
    await route.fulfill({
      status: 200,
      contentType: 'application/octet-stream',
      headers: { 'access-control-allow-origin': '*' },
      body: Buffer.from(body),
    })
  })
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return route.continue()
    if (url.hostname === 'cdn.iris.to') return route.fallback()
    return route.abort()
  })

  // 1. Discover once on Store so the verified listing enters sessionStorage cache.
  await page.goto('/')
  await expect(page.getByRole('link', { name: 'Cached Star', exact: true })).toBeVisible()

  // 2. Drop all relays and open the play link directly (new page load clears in-memory Nostr cache).
  relaysOnline = false
  await page.goto(playPath({ author: authorPk, name: pkg.name }))
  const sandbox = page.locator('canvas[data-sandbox]')
  await expect(sandbox).toHaveAttribute('data-state', 'ready', { timeout: 15000 })
  await expect(page).toHaveTitle('Cached Star · Iris Games')
})
