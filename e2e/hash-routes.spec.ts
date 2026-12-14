import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { fromHex } from '@hashtree/core'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { npubEncode } from 'nostr-tools/nip19'
import { catalog, json, upload } from '../tests/haps-fixture'
import { listingHash, manifestHash, nhashHash, playHash, profileHash } from '../src/haps-address'

test('#/npub profile page, #/npub/game listing, #/npub/game/play, and encrypted #/nhash revision all work client-side', async ({
  page,
}) => {
  const authorSk = generateSecretKey()
  const authorPk = getPublicKey(authorSk)
  const authorNpub = npubEncode(authorPk)

  const pondGame = {
    ...JSON.parse(readFileSync('examples/pond-hop/game.json', 'utf8')),
    title: 'Aurora Pond',
    points: 9,
    perfectPoints: 12,
  }
  const { blocks, release, put } = await catalog({ 'game.json': json(pondGame) })
  const pkg = { ...release.package, name: 'aurora-pond' }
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
        ['name', 'Aurora Pond'],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload,
        description: 'Hop across northern lights.',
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

  const profHash = profileHash({ author: authorPk })
  const listHash = listingHash({ author: authorPk, name: pkg.name })
  const playUrl = playHash({ author: authorPk, name: pkg.name })
  const pinNhash = manifestHash(release.manifest)
  const pinPlay = playHash({ author: authorPk, name: pkg.name, nhash: pinNhash })
  const directNhash = nhashHash(pinNhash)

  // 1. Cold-load #/npub1... renders the full publisher profile page and published games without sending npub to HTTP server.
  await page.goto('/' + profHash)
  const profilePage = page.getByTestId('profile-page')
  await expect(profilePage).toBeVisible()
  await expect(profilePage.getByRole('heading', { name: 'Aurora Studio' })).toBeVisible()
  await expect(profilePage.getByTestId('profile-page-about')).toContainText('Building tiny browser games on Haps.')
  await expect(profilePage).not.toContainText(/npub1|nhash1/i)
  await expect(profilePage.getByRole('button', { name: 'Copy profile link' })).toBeVisible()
  const gameTile = profilePage.getByRole('link', { name: 'Aurora Pond', exact: true })
  await expect(gameTile).toBeVisible()
  await expect(gameTile).toHaveAttribute('href', './' + listHash)
  expect(httpPaths.some((p) => p.includes(authorNpub) || p.includes('aurora-pond'))).toBe(false)

  // 2. Narrow mobile viewport (375px) on #/npub keeps zero horizontal overflow.
  await page.setViewportSize({ width: 375, height: 667 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
  await page.setViewportSize({ width: 1170, height: 760 })

  // 3. Clicking a game on the profile page opens #/npub/game; clicking publisher navigates back to #/npub.
  await gameTile.click()
  await expect(page).toHaveURL(new RegExp(listHash.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'))
  await expect(page.getByRole('heading', { name: 'Aurora Pond' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Open in app' })).toHaveAttribute('href', 'iris-games://open/' + playUrl)
  await page.locator('.pub-trigger').click()
  await expect(page).toHaveURL(new RegExp(profHash.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'))
  await expect(profilePage).toBeVisible()

  // 4. Direct #/npub/game/play launches and pins to #/npub/game/play?nhash=...
  await page.goto('/' + playUrl)
  const pond = page.locator('canvas[data-pond]')
  await expect(pond).toHaveAttribute('data-state', 'ready')
  expect(new URL(page.url()).hash).toBe(pinPlay)
  await page.keyboard.press('Space')
  await expect(pond).toHaveAttribute('data-score', '9')

  // 5. Cold-loading direct #/nhash1... immutable (CHK-encrypted) revision launches with ZERO Nostr relay queries and ZERO nhash in HTTP requests.
  await page.goto('about:blank')
  const relayCountBeforeNhash = relayReqs.length
  const httpCountBeforeNhash = httpPaths.length
  await page.goto('/' + directNhash)
  await expect(pond).toHaveAttribute('data-state', 'ready')
  expect(new URL(page.url()).hash).toBe(directNhash)
  await page.keyboard.press('Space')
  await expect(pond).toHaveAttribute('data-score', '9')
  expect(relayReqs.slice(relayCountBeforeNhash)).toEqual([])
  expect(httpPaths.slice(httpCountBeforeNhash).some((p) => p.includes(pinNhash))).toBe(false)

  // 6. Invalid #/ route renders a friendly Page not found card with Back to Store.
  await page.goto('/#/not-a-valid-route')
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible()
  await page.getByRole('link', { name: 'Back to Store' }).click()
  await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
})

test('search opens a publisher, a game and a pasted pinned Games link on desktop and touch', async ({ browser, baseURL }) => {
  const publisher = npubEncode('12'.repeat(32))
  const name = publisher + '/star-catch'
  const pin = manifestHash('ab'.repeat(32))
  const route = '#/' + name + '/play?nhash=' + pin
  for (const hasTouch of [false, true]) {
    const page = await browser.newPage({ baseURL, hasTouch, viewport: { width: hasTouch ? 390 : 1120, height: 800 } })
    for (const [query, expected] of [[publisher, '#/' + publisher], [name, '#/' + name],
        ['https://games.iris.to/' + route, route], [pin, '#/' + pin]]) {
      await page.goto('/')
      const search = page.getByRole('searchbox', { name: 'Search games' })
      await search.fill(query)
      await search.press('Enter')
      await expect.poll(() => new URL(page.url()).hash).toBe(expected)
    }
    await page.close()
  }
})
