import { SESSION_KIND, SESSION_TAG } from '../src/sandbox/lobby'
import { HASHTREE_ROOT_KIND } from '@hashtree/nostr'
import { HASHTREE_INDEX_ARCHIVE_AUTHOR, HASHTREE_INDEX_NAME } from '../src/nostr-bus'
import { expect, test, type Page } from '@playwright/test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
import { fromHex, HashTree, MemoryStore, nhashEncode, toHex } from '@hashtree/core'
import { catalog, json, upload } from '../tests/haps-fixture'
import { makeWasmFiles } from '../tests/wasm-fixture'
import { gameQuery, listingPath, manifestHash, nhashHash, playPath } from '../src/haps-address'
import { seedPublicGraphAuthors } from './fixtures/socialGraph'

// Valid 1x1 PNG bytes for mocked imgproxy artwork responses.
const artworkPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
)

// A publisher, signed relay announcements and immutable double-wrapped
// Hashtree blocks, all isolated from public relays, profiles and storage.
async function fixture(
  page: Page,
  files?: Record<string, Uint8Array>,
  direct = false,
  extraTags: string[][] = [],
  externalStore?: MemoryStore,
) {
  const key = generateSecretKey()
  const { blocks, release, put } = await catalog(
    files ?? makeWasmFiles({ title: 'Moon Star', objective: 'Catch stars under the moon.' }),
  )
  const pkg = release.package
  const created_at = Math.floor(Date.now() / 1000)
  const event = finalizeEvent(
    {
      kind: 30078,
      created_at,
      tags: [['d', 'haps/release/game/1.0.0/iris-game-v1']],
      content: JSON.stringify(release),
    },
    key,
  )
  const address = { author: event.pubkey, name: pkg.name }
  const cid = await put(json(event))
  const { payload, store } = await upload(blocks)
  const content = {
    schema: 'haps.package-head.v1',
    payload,
    description: 'Hop under the stars.',
    card: cid,
    releases: [{ id: event.id, cid, target: pkg.target, version: pkg.version }],
  }
  const head = finalizeEvent(
    {
      kind: 32267,
      created_at,
      tags: [
        ['d', pkg.name],
        ['name', 'Game'],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
        ['r', 'https://invalid.example/'],
        ...extraTags,
      ],
      content: JSON.stringify(content),
    },
    key,
  )
  const requests: string[] = []
  page.on('pageerror', (err) => {
    throw err
  })
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) {
      ws.close()
      return
    }
    requests.push(ws.url())
    ws.onMessage((message) => {
      const [type, id, filter] = JSON.parse(String(message))
      if (type !== 'REQ') return
      if (filter.kinds?.[0] === 37195) {
        expect(filter['#d']).toEqual(['fips-overlay-v1'])
        ws.send(JSON.stringify(['EOSE', id]))
        return
      }
      if (filter.kinds?.[0] === HASHTREE_ROOT_KIND) {
        expect(filter.authors).toEqual([HASHTREE_INDEX_ARCHIVE_AUTHOR])
        expect(filter['#d']).toEqual([HASHTREE_INDEX_NAME])
        ws.send(JSON.stringify(['EOSE', id]))
        return
      }
      const sessionTag = filter['#t']?.[0]
      if (
        filter.kinds[0] === SESSION_KIND &&
        (sessionTag === SESSION_TAG || sessionTag === `iris-game:${event.pubkey}/${pkg.name}`)
      ) {
        expect(filter.kinds).toEqual([SESSION_KIND])
        expect(filter['#t']).toEqual([sessionTag])
        expect(filter.authors).toBeUndefined()
        ws.send(JSON.stringify(['EOSE', id]))
        return
      }
      if (filter.kinds[0] === 0 || filter.kinds[0] === 10063) {
        expect(filter.authors).toEqual([event.pubkey])
        ws.send(JSON.stringify(['EOSE', id]))
        return
      }
      if (filter.kinds[0] === 7) {
        expect(filter.kinds).toEqual([7])
        if (filter['#k']) {
          expect(filter['#k']).toEqual(['32267'])
          expect(filter.limit).toBeLessThanOrEqual(80)
        } else {
          expect(filter['#a']).toContain(`32267:${event.pubkey}:${pkg.name}`)
        }
        ws.send(JSON.stringify(['EOSE', id]))
        return
      }
      if (filter.kinds[0] === 9735) {
        expect(filter.kinds).toEqual([9735])
        expect(filter['#a']).toEqual([`32267:${event.pubkey}:${pkg.name}`])
        ws.send(JSON.stringify(['EOSE', id]))
        return
      }
      if (filter.kinds[0] === 1111) {
        expect(filter.kinds).toEqual([1111])
        if (filter['#A']) {
          expect(filter['#A']).toContain(`32267:${event.pubkey}:${pkg.name}`)
        } else {
          expect(filter['#E']).toEqual([event.id])
        }
        ws.send(JSON.stringify(['EOSE', id]))
        return
      }
      if (filter.kinds[0] === 30078) {
        expect(filter.authors).toEqual([event.pubkey])
        if (filter['#d'][0] === 'haps/release/game/0.8.0/iris-game-v1') {
          const older = finalizeEvent(
            {
              kind: 30078,
              created_at,
              tags: [['d', filter['#d'][0]]],
              content: JSON.stringify({ ...release, package: { ...pkg, version: '0.8.0' } }),
            },
            key,
          )
          ws.send(JSON.stringify(['EVENT', id, older]))
        }
        ws.send(JSON.stringify(['EOSE', id]))
        return
      }
      if (filter.kinds.every((k: number) => k === 3 || k === 10000)) {
        ws.send(JSON.stringify(['EOSE', id]))
        return
      }
      expect(filter.kinds).toEqual([32267])
      if (filter.authors) expect(filter.authors).toEqual([event.pubkey])
      else expect(filter['#t']).toEqual(['iris-game'])
      ws.send(JSON.stringify(['EVENT', id, head]))
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.route(/^https:/, async (r) => {
    const url = r.request().url()
    requests.push(url)
    if (url.startsWith('https://imgproxy.iris.to/')) {
      return r.fulfill({
        contentType: 'image/png',
        headers: { 'cache-control': 'public, max-age=31536000, immutable' },
        body: artworkPng,
      })
    }
    const hex = url.match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    if (!hex) return r.abort()
    const bytes =
      (direct
        ? blocks.get('blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4))
        : await store.get(fromHex(hex))) ?? (await externalStore?.get(fromHex(hex)))
    if (!bytes) return r.abort()
    return r.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
  })
  const nhash = manifestHash(release.manifest)
  return {
    author: event.pubkey,
    requests,
    link: gameQuery(address),
    play: playPath(address),
    nhash,
    direct: nhashHash(nhash),
  }
}

test('Haps Play link auto-launches, resolves only its publisher and stays on clean /npub/game/play', async ({
  page,
}) => {
  const { requests, link, play } = await fixture(page)
  await page.goto('/' + link)
  const sandbox = page.locator('canvas[data-sandbox]')
  await expect(sandbox).toHaveAttribute('data-state', 'ready')
  await expect(page).toHaveTitle('Moon Star · Iris Games')
  expect(new URL(page.url()).pathname).toBe(play)
  expect(requests.some((r) => r.startsWith('https://cdn.iris.to/'))).toBe(true)
  expect(requests.some((r) => r.includes('invalid.example'))).toBe(false)
  const first = requests.length
  await page.reload()
  await expect(sandbox).toHaveAttribute('data-state', 'ready')
  expect(requests.slice(first).some((r) => r.startsWith('https://cdn.iris.to/'))).toBe(false)
  const before = requests.length
  const dialog = page.getByRole('dialog', { name: 'Open game' })
  await page.goto('/' + link + '&version=9.9.9')
  await expect(dialog.getByRole('status')).toContainText('version')
  await expect(dialog.getByRole('link', { name: 'Game page' })).toBeVisible()
  await expect(dialog.getByRole('link', { name: 'Iris Games' })).toBeVisible()
  expect(requests.slice(before).every((r) => r.startsWith('wss:'))).toBe(true)
  await page.goto('/' + link + '&version=0.8.0')
  await expect(sandbox).toHaveAttribute('data-state', 'ready')
  expect(new URL(page.url()).pathname).toBe(play)
  const beforeBad = requests.length
  await page.goto('/?game=bad')
  await expect(dialog.getByRole('status')).toContainText('invalid')
  await expect(dialog.getByRole('link', { name: 'Iris Games' })).toBeVisible()
  expect(requests.slice(beforeBad)).toEqual([])
})

test('store automatically discovers Haps games without downloading payloads until Play, and opens local wasm-v1 folders', async ({
  page,
}) => {
  const { author, requests, play } = await fixture(page)
  await seedPublicGraphAuthors(page, [author])
  const dir = mkdtempSync(join(tmpdir(), 'iris-wasm-local-'))
  try {
    const localFiles = makeWasmFiles({ title: 'Local Star', objective: 'Play locally.' })
    writeFileSync(join(dir, 'game.json'), localFiles['game.json'])
    writeFileSync(join(dir, 'game.wasm'), localFiles['game.wasm'])
    await page.goto('/?games')
    // Discovered game appears directly in the main store grid without fetching any CDN payload blocks.
    const discoveredCard = page.getByRole('link', { name: 'Game', exact: true })
    await expect(discoveredCard).toBeVisible()
    expect(requests.some((r) => r.startsWith('https://'))).toBe(false)
    await page.locator('input[webkitdirectory]').setInputFiles(dir)
    await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
    await page.goto('/?games')
    await expect(discoveredCard).toBeVisible()
    await discoveredCard.click()
    await expect(page).toHaveURL(/\/npub1[a-z0-9]{58}\/game$/)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.locator('main')).toContainText('Hop under the stars.')
    await expect(page.locator('main')).not.toContainText(/community/i)
    await page.getByRole('button', { name: 'Play Game' }).click()
    await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
    expect(new URL(page.url()).pathname).toBe(play)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('discovered Haps listings render icon and screenshots through imgproxy without calling external hosts or CDN payloads', async ({
  page,
}) => {
  const icon = `https://cdn.iris.to/${'1a'.repeat(32)}.png`
  const shot = 'htree://nhash1qqsyf9e9lzwa60evkuewc8rxygfcquv7uq2ye4ezdg8mpaq7wxff24q9yyq4u0fc9k6dmq74n2jhgfun444hjq6qn6r9eqauh32gx5zf7ppmc9gufux7q'
  const { author, requests } = await fixture(page, undefined, false, [
    ['icon', icon],
    ['image', shot],
    ['image', 'https://untrusted.example/leak.png'],
  ])
  await seedPublicGraphAuthors(page, [author])
  await page.goto('/?games')
  const card = page.getByRole('link', { name: 'Game', exact: true })
  await expect(card.locator('img.cover-img')).toHaveAttribute('src', /^https:\/\/imgproxy\.iris\.to\//)
  expect(requests.some((r) => r.startsWith('https://cdn.iris.to/'))).toBe(false)
  expect(requests.some((r) => r.includes('untrusted.example'))).toBe(false)

  await card.click()
  await expect(page).toHaveURL(/\/npub1[a-z0-9]{58}\/game$/)
  await expect(page.getByRole('button', { name: 'View Game screenshot 1' })).toBeVisible()
  await expect(page.getByRole('button', { name: /View Game screenshot/ })).toHaveCount(1)
  const source = shot.replace('htree://', 'https://appstore.iris.to/artwork/')
  await expect(page.locator('img.shot-img')).toHaveAttribute('src', new RegExp(Buffer.from(source).toString('base64url')))
  await expect(page.locator('main')).not.toContainText(/community/i)
  await page.getByRole('button', { name: 'View Game screenshot 1' }).click()
  await expect(page.getByRole('button', { name: 'Close preview' })).toBeVisible()
  await page.getByRole('button', { name: 'Close preview' }).click()
  await expect(page.getByRole('button', { name: 'Close preview' })).toHaveCount(0)
})

test('gallery modal preloads only prev and next screenshots at lightbox size through imgproxy', async ({
  page,
}) => {
  const shots = [
    `https://cdn.iris.to/${'11'.repeat(32)}.png`,
    `https://cdn.iris.to/${'22'.repeat(32)}.png`,
    `https://cdn.iris.to/${'33'.repeat(32)}.png`,
    `https://cdn.iris.to/${'44'.repeat(32)}.png`,
  ]
  const encodeShot = (url: string) => Buffer.from(url, 'utf8').toString('base64url')
  const encodedShots = shots.map(encodeShot)

  const { author, requests } = await fixture(
    page,
    undefined,
    false,
    shots.map((url) => ['image', url]),
  )
  await seedPublicGraphAuthors(page, [author])

  const lightboxRequestsFor = (index: number) =>
    requests.filter((u) => u.includes('/rs:fit:1280:720/') && u.endsWith('/' + encodedShots[index]))

  await page.goto('/?games')
  await page.getByRole('link', { name: 'Game', exact: true }).click()
  await expect(page).toHaveURL(/\/npub1[a-z0-9]{58}\/game$/)
  await expect(page.getByRole('button', { name: /View Game screenshot/ })).toHaveCount(4)

  // Before opening the gallery modal, no full-size lightbox images are requested.
  for (let i = 0; i < shots.length; i++) {
    expect(lightboxRequestsFor(i)).toHaveLength(0)
  }

  // Open screenshot 1 (index 0): current (0), next (1), and wrapped prev (3) load; non-adjacent (2) does not.
  await page.getByRole('button', { name: 'View Game screenshot 1' }).click()
  const dialog = page.getByRole('dialog', { name: 'Screenshot preview' })
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('1 / 4')
  await expect(dialog.locator('img.lightbox-img')).toHaveCount(1)

  await expect.poll(() => lightboxRequestsFor(0).length).toBeGreaterThanOrEqual(1)
  await expect.poll(() => lightboxRequestsFor(1).length).toBeGreaterThanOrEqual(1)
  await expect.poll(() => lightboxRequestsFor(3).length).toBeGreaterThanOrEqual(1)
  expect(lightboxRequestsFor(2)).toHaveLength(0)
  expect(requests.some((r) => /^https:\/\/cdn\.iris\.to\/.*\.(?:png|webp|jpg|jpeg)$/i.test(r))).toBe(false)

  // Moving to next (index 1) reuses preloaded shot 1 without a new network fetch and preloads shot 2.
  const shot1CountBefore = lightboxRequestsFor(1).length
  await page.getByRole('button', { name: 'Next screenshot' }).click()
  await expect(dialog).toContainText('2 / 4')
  await expect(dialog.locator('img.lightbox-img')).toHaveAttribute('src', new RegExp(`${encodedShots[1]}$`))
  await expect.poll(() => lightboxRequestsFor(2).length).toBeGreaterThanOrEqual(1)
  expect(lightboxRequestsFor(1).length).toBe(shot1CountBefore)

  // Moving back via keyboard to index 0 preloads shot 3 again, and wrapping to index 3 reuses that preloaded slide.
  await page.keyboard.press('ArrowLeft')
  await expect(dialog).toContainText('1 / 4')
  await expect(dialog.locator('img.lightbox-img-preload[src$="' + encodedShots[3] + '"]')).toHaveCount(1)
  const shot3CountBefore = lightboxRequestsFor(3).length
  await page.keyboard.press('ArrowLeft')
  await expect(dialog).toContainText('4 / 4')
  await expect(dialog.locator('img.lightbox-img')).toHaveAttribute('src', new RegExp(`${encodedShots[3]}$`))
  expect(lightboxRequestsFor(3).length).toBe(shot3CountBefore)
  expect(requests.some((r) => /^https:\/\/cdn\.iris\.to\/.*\.(?:png|webp|jpg|jpeg)$/i.test(r))).toBe(false)

  await page.getByRole('button', { name: 'Close preview' }).click()
  await expect(dialog).toHaveCount(0)

  // Narrow mobile viewport keeps zero horizontal overflow and navigates prev/next cleanly.
  await page.setViewportSize({ width: 375, height: 667 })
  await page.getByRole('button', { name: 'View Game screenshot 2' }).click()
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('2 / 4')
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
  await page.getByRole('button', { name: 'Next screenshot' }).click()
  await expect(dialog).toContainText('3 / 4')
  await page.getByRole('button', { name: 'Previous screenshot' }).click()
  await expect(dialog).toContainText('2 / 4')
  await page.getByRole('button', { name: 'Close preview' }).click()
  await expect(dialog).toHaveCount(0)
})

test('a standalone #/nhash link reads three direct objects with no relay or version lookup', async ({ page }) => {
  const { requests, direct } = await fixture(page, undefined, true)
  await page.goto('/' + direct)
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
  // A second server may be asked for the same block when the first takes more than a moment.
  const blocks = new Set(requests.map((r) => /\/([a-f0-9]{64})(?:\.bin)?$/.exec(r)?.[1] ?? r))
  expect(blocks.size).toBe(3)
  await page.keyboard.press('Shift+Tab')
  await page.getByRole('button', { name: 'Friends', exact: true }).click()
  await expect(page.getByLabel('Invite link')).toHaveValue(page.url())
  expect(new URL(page.url()).hash).toBe(direct)
})

test('unverified ?nhash= overrides on author play routes are rejected and missing #/nhash links never fall back', async ({
  page,
}) => {
  const { link, play, nhash } = await fixture(page)
  const bad = manifestHash('cc'.repeat(32))

  // /npub/game/play?nhash=... and #/npub/game/play?nhash=... are rejected as invalid so an attacker cannot spoof a publisher build/save slot.
  await page.goto(play + '?nhash=' + nhash)
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible()
  await expect(page.locator('canvas')).toHaveCount(0)
  await page.goto('/#' + play + '?nhash=' + nhash)
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible()
  await expect(page.locator('canvas')).toHaveCount(0)

  // Legacy ?game=npub/game&nhash=... is also refused.
  await page.goto('/' + link + '&nhash=' + bad)
  const modal = page.getByRole('dialog', { name: 'Open game' })
  await expect(modal.getByRole('status')).toContainText('invalid')
  await expect(page.locator('canvas')).toHaveCount(0)

  // A missing standalone #/nhash cannot silently play the latest available game.
  await page.goto('/#/' + bad)
  await expect(modal.getByRole('status')).toContainText('Couldn’t open')
  await expect(modal.getByRole('button', { name: 'Try again' })).toBeVisible()
  await expect(page.locator('canvas')).toHaveCount(0)
})

async function buildVersionedRelease(
  key: Uint8Array,
  opts: {
    name?: string
    version: string
    title: string
    description: string
    createdAt: number
    objective?: string
  },
) {
  const pkgName = opts.name ?? 'game'
  const { blocks, release, put } = await catalog(
    makeWasmFiles({
      title: opts.title,
      objective: opts.objective ?? opts.description,
      touchControls: 'dpad',
    }),
  )
  const pkg = { ...release.package, name: pkgName, version: opts.version }
  const fullRelease = { ...release, package: pkg }
  const releaseEvent = finalizeEvent(
    {
      kind: 30078,
      created_at: opts.createdAt,
      tags: [['d', `haps/release/${pkgName}/${opts.version}/${pkg.target}`]],
      content: JSON.stringify(fullRelease),
    },
    key,
  )
  const cid = await put(json(releaseEvent))
  const { payload, store } = await upload(blocks)
  const head = finalizeEvent(
    {
      kind: 32267,
      created_at: opts.createdAt,
      tags: [
        ['d', pkgName],
        ['name', opts.title],
        ['summary', opts.description],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload,
        description: opts.description,
        card: cid,
        releases: [{ id: releaseEvent.id, cid, target: pkg.target, version: opts.version }],
      }),
    },
    key,
  )
  return {
    author: head.pubkey,
    name: pkgName,
    head,
    releaseEvent,
    payload,
    cid,
    store,
  }
}

test('game listing page refreshes stale session cache on reload and auto-updates live when a newer version arrives', async ({
  page,
}) => {
  const key = generateSecretKey()
  const now = Math.floor(Date.now() / 1000)
  const v1 = await buildVersionedRelease(key, {
    name: 'star-hop',
    version: '1.0.0',
    title: 'Star Hop',
    description: 'First release.',
    createdAt: now - 86_400 * 3,
  })
  const v2 = await buildVersionedRelease(key, {
    name: 'star-hop',
    version: '1.1.0',
    title: 'Star Hop',
    description: 'Second release after reload.',
    createdAt: now - 7_200,
  })
  const v3 = await buildVersionedRelease(key, {
    name: 'star-hop',
    version: '1.2.0',
    title: 'Star Hop',
    description: 'Third release pushed live.',
    createdAt: now,
  })
  const stores = [v1.store, v2.store, v3.store]
  let currentHead = v1.head
  const liveSubs = new Set<{ send: (ev: typeof v1.head) => void }>()

  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    const subIds = new Map<string, { send: (ev: typeof v1.head) => void }>()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type === 'CLOSE') {
        const entry = subIds.get(id)
        if (entry) {
          liveSubs.delete(entry)
          subIds.delete(id)
        }
        return
      }
      if (type !== 'REQ') return
      if (filter?.kinds?.includes(32267)) {
        const entry = {
          send: (ev: typeof v1.head) => {
            try {
              ws.send(JSON.stringify(['EVENT', id, ev]))
            } catch {
              /* Closed socket. */
            }
          },
        }
        subIds.set(id, entry)
        liveSubs.add(entry)
        entry.send(currentHead)
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
    ws.onClose(() => {
      for (const entry of subIds.values()) liveSubs.delete(entry)
      subIds.clear()
    })
  })
  await page.route(/^https:\/\/cdn\.iris\.to\//, async (r) => {
    const hex = r.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    if (!hex) return r.abort()
    for (const store of stores) {
      const bytes = await store.get(fromHex(hex))
      if (bytes) {
        return r.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
      }
    }
    return r.abort()
  })

  // 1. Browse Store so v1.0.0 is cached in sessionStorage, then open the listing page.
  await seedPublicGraphAuthors(page, [v1.author])
  await page.goto('/?games')
  const card = page.getByRole('link', { name: 'Star Hop', exact: true })
  await expect(card).toBeVisible()
  await card.click()
  const expectedListingPath = listingPath({ author: v1.author, name: v1.name })
  await expect(page).toHaveURL(new RegExp(`${expectedListingPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`))
  await expect(page.locator('main')).toContainText('v1.0.0')
  await expect(page.getByTestId('game-release-meta')).toContainText('Updated 3d ago')
  await expect(page.locator('main')).toContainText('First release.')

  // 2. Publish v1.1.0 and reload the listing page — stale sessionStorage must refresh to v1.1.0.
  currentHead = v2.head
  await page.reload()
  await expect(page.locator('main')).toContainText('v1.1.0')
  await expect(page.getByTestId('game-release-meta')).toContainText('Updated 2h ago')
  await expect(page.locator('main')).toContainText('Second release after reload.')

  // 3. Push v1.2.0 live while the listing page stays open — it auto-updates in place without manual refresh.
  currentHead = v3.head
  for (const sub of liveSubs) sub.send(v3.head)
  await expect(page.locator('main')).toContainText('v1.2.0')
  await expect(page.getByTestId('game-release-meta')).toContainText('Updated just now')
  await expect(page.locator('main')).toContainText('Third release pushed live.')

  // 4. Clicking Play launches the latest v1.2.0 build.
  await page.getByRole('button', { name: 'Play Star Hop' }).click()
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
  await expect(page).toHaveTitle('Star Hop · Iris Games')
  expect(new URL(page.url()).pathname).toBe(playPath({ author: v1.author, name: v1.name }))
})

test('active game shows a floating update pill when a newer playable build arrives and reloads cleanly on desktop and touch', async ({
  browser,
  baseURL,
}) => {
  const key = generateSecretKey()
  const now = Math.floor(Date.now() / 1000)
  const v1 = await buildVersionedRelease(key, {
    name: 'moon-star',
    version: '1.0.0',
    title: 'Moon Star v1',
    description: 'Initial build.',
    createdAt: now - 60,
  })
  // Metadata-only head update pointing at the exact same release id + payload.
  const metadataOnlyHead = finalizeEvent(
    {
      kind: 32267,
      created_at: now - 40,
      tags: [
        ['d', v1.name],
        ['name', 'Moon Star v1'],
        ['summary', 'Edited store copy only.'],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload: v1.payload,
        description: 'Edited store copy only.',
        card: v1.cid,
        releases: [{ id: v1.releaseEvent.id, cid: v1.cid, target: 'iris-game-v1', version: '1.0.0' }],
      }),
    },
    key,
  )
  const v2 = await buildVersionedRelease(key, {
    name: 'moon-star',
    version: '1.1.0',
    title: 'Moon Star v2',
    description: 'Playable update 1.1.',
    createdAt: now - 20,
  })
  const v3 = await buildVersionedRelease(key, {
    name: 'moon-star',
    version: '1.2.0',
    title: 'Moon Star v3',
    description: 'Playable update 1.2.',
    createdAt: now,
  })
  const stores = [v1.store, v2.store, v3.store]

  async function mountContext(opts: { viewport: { width: number; height: number }; hasTouch: boolean }) {
    const context = await browser.newContext({
      baseURL,
      viewport: opts.viewport,
      hasTouch: opts.hasTouch,
      isMobile: opts.hasTouch,
    })
    const page = await context.newPage()
    let currentHead = v1.head
    const liveSubs = new Set<{ send: (ev: typeof v1.head) => void }>()

    await page.routeWebSocket('**/*', (ws) => {
      if (ws.url().includes('/fips')) return ws.close()
      const subIds = new Map<string, { send: (ev: typeof v1.head) => void }>()
      ws.onMessage((raw) => {
        const [type, id, filter] = JSON.parse(String(raw))
        if (type === 'CLOSE') {
          const entry = subIds.get(id)
          if (entry) {
            liveSubs.delete(entry)
            subIds.delete(id)
          }
          return
        }
        if (type !== 'REQ') return
        if (filter?.kinds?.includes(32267)) {
          const entry = {
            send: (ev: typeof v1.head) => {
              try {
                ws.send(JSON.stringify(['EVENT', id, ev]))
              } catch {
                /* Closed socket. */
              }
            },
          }
          subIds.set(id, entry)
          liveSubs.add(entry)
          entry.send(currentHead)
        }
        ws.send(JSON.stringify(['EOSE', id]))
      })
      ws.onClose(() => {
        for (const entry of subIds.values()) liveSubs.delete(entry)
        subIds.clear()
      })
    })
    await page.route(/^https:\/\/cdn\.iris\.to\//, async (r) => {
      const hex = r.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
      if (!hex) return r.abort()
      for (const store of stores) {
        const bytes = await store.get(fromHex(hex))
        if (bytes) {
          return r.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
        }
      }
      return r.abort()
    })

    const pushHead = (ev: typeof v1.head) => {
      currentHead = ev
      for (const sub of liveSubs) sub.send(ev)
    }
    return { context, page, pushHead }
  }

  // Desktop flow: metadata-only edit stays silent, playable update shows floating pill without auto-reloading,
  // dismiss hides the pill while keeping the Shift+Tab overlay update button, and clicking updates cleanly in place.
  const desktop = await mountContext({ viewport: { width: 1280, height: 720 }, hasTouch: false })
  try {
    const { page, pushHead } = desktop
    const playRoute = playPath({ author: v1.author, name: v1.name })
    await page.goto(playRoute)
    await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
    await expect(page).toHaveTitle('Moon Star v1 · Iris Games')

    pushHead(metadataOnlyHead)
    await page.waitForTimeout(250)
    await expect(page.getByTestId('overlay-update-pill')).toHaveCount(0)

    pushHead(v2.head)
    const pill = page.getByTestId('overlay-update-pill')
    await expect(pill).toBeVisible()
    await expect(pill).toContainText('Update v1.1.0')
    // Running game is never auto-reloaded mid-session.
    await expect(page).toHaveTitle('Moon Star v1 · Iris Games')

    // Dismissing hides the floating pill while keeping the update button inside Shift+Tab overlay.
    await pill.getByRole('button', { name: 'Dismiss update' }).click()
    await expect(pill).toHaveCount(0)
    await page.keyboard.press('Shift+Tab')
    await expect(page.getByTestId('overlay-bar-update')).toContainText('Update v1.1.0')
    await page.keyboard.press('Escape')

    // A newer release (v1.2.0) re-surfaces the floating pill and clicking reloads cleanly into v1.2.0.
    pushHead(v3.head)
    await expect(pill).toBeVisible()
    await expect(pill).toContainText('Update v1.2.0')
    await pill.getByRole('button', { name: 'Update v1.2.0' }).click()
    await expect(page).toHaveTitle('Moon Star v3 · Iris Games')
    await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
    await expect(pill).toHaveCount(0)
    expect(new URL(page.url()).pathname).toBe(playRoute)
  } finally {
    await desktop.context.close()
  }

  // Touch mobile flow (375x667): floating update pill and overlay bar update button fit cleanly with no overflow.
  const mobile = await mountContext({ viewport: { width: 375, height: 667 }, hasTouch: true })
  try {
    const { page, pushHead } = mobile
    const playRoute = playPath({ author: v1.author, name: v1.name })
    await page.goto(playRoute)
    await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
    await expect(page).toHaveTitle('Moon Star v1 · Iris Games')

    pushHead(v2.head)
    const pill = page.getByTestId('overlay-update-pill')
    await expect(pill).toBeVisible()
    await expect(pill).toContainText('Update v1.1.0')
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)

    // Open touch overlay and confirm the update button keeps its readable label without clipping.
    await page.getByTestId('touch-overlay-trigger').click()
    const overlayUpdate = page.getByTestId('overlay-bar-update')
    await expect(overlayUpdate).toBeVisible()
    await expect(overlayUpdate).toContainText('Update v1.1.0')
    await overlayUpdate.click()
    await expect(page).toHaveTitle('Moon Star v2 · Iris Games')
    await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
    await expect(pill).toHaveCount(0)
  } finally {
    await mobile.context.close()
  }
})

test('Haps game loads external CHK assetSources outside the catalog and caches them in IndexedDB', async ({
  page,
}) => {
  const extStore = new MemoryStore()
  const extTree = new HashTree({ store: extStore, chunkSize: 2 * 1024 * 1024 })
  const { cid: imgCid } = await extTree.putFile(new Uint8Array(artworkPng))
  const imgUrl = 'htree://' + nhashEncode(imgCid)
  const imgHashHex = toHex(imgCid.hash)

  const baseFiles = makeWasmFiles({ title: 'Cloud Asset', objective: 'Load external texture.' })
  const manifest = JSON.parse(new TextDecoder().decode(baseFiles['game.json'])) as Record<string, unknown>
  manifest.assets = ['assets/sprite.png']
  manifest.assetSources = {
    'assets/sprite.png': { url: imgUrl, size: artworkPng.byteLength },
  }
  const files: Record<string, Uint8Array> = {
    'game.json': json(manifest),
    'game.wasm': baseFiles['game.wasm'],
  }

  const { requests, play } = await fixture(page, files, false, [], extStore)
  await page.goto(play)
  const sandbox = page.locator('canvas[data-sandbox]')
  await expect(sandbox).toHaveAttribute('data-state', 'ready')
  await expect(page).toHaveTitle('Cloud Asset · Iris Games')
  await expect
    .poll(async () => Number((await sandbox.getAttribute('data-frames')) ?? '0'))
    .toBeGreaterThan(2)
  expect(requests).toContain(`https://cdn.iris.to/${imgHashHex}.bin`)

  // Reloading serves both the Haps catalog and the external asset block from IndexedDB without HTTP fetches.
  const beforeReload = requests.length
  await page.reload()
  await expect(sandbox).toHaveAttribute('data-state', 'ready')
  expect(requests.slice(beforeReload).some((r) => r.startsWith('https://cdn.iris.to/'))).toBe(false)
})
