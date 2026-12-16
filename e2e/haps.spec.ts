import { SESSION_KIND, SESSION_TAG } from '../src/sandbox/lobby'
import { HASHTREE_ROOT_KIND } from '@hashtree/nostr'
import { HASHTREE_INDEX_ARCHIVE_AUTHOR, HASHTREE_INDEX_NAME } from '../src/nostr-bus'
import { expect, test, type Page } from '@playwright/test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
import { fromHex } from '@hashtree/core'
import { catalog, json, upload } from '../tests/haps-fixture'
import { makeWasmFiles } from '../tests/wasm-fixture'
import { gameQuery, manifestHash, nhashHash, playPath } from '../src/haps-address'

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
      if (filter.kinds[0] === SESSION_KIND && filter['#t']?.[0] === SESSION_TAG) {
        expect(filter.kinds).toEqual([SESSION_KIND])
        expect(filter['#t']).toEqual([SESSION_TAG])
        expect(filter.authors).toBeUndefined()
        ws.send(JSON.stringify(['EOSE', id]))
        return
      }
      if (filter.kinds[0] === 0) {
        expect(filter.authors).toEqual([event.pubkey])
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
    const bytes = direct
      ? blocks.get('blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4))
      : await store.get(fromHex(hex))
    if (!bytes) return r.abort()
    return r.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
  })
  const nhash = manifestHash(release.manifest)
  return {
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
  const { requests, play } = await fixture(page)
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
  const shot = `https://cdn.iris.to/${'2b'.repeat(32)}.png`
  const { requests } = await fixture(page, undefined, false, [
    ['icon', icon],
    ['image', shot],
    ['image', 'https://untrusted.example/leak.png'],
  ])
  await page.goto('/?games')
  const card = page.getByRole('link', { name: 'Game', exact: true })
  await expect(card.locator('img.cover-img')).toHaveAttribute('src', /^https:\/\/imgproxy\.iris\.to\//)
  expect(requests.some((r) => r.startsWith('https://cdn.iris.to/'))).toBe(false)
  expect(requests.some((r) => r.includes('untrusted.example'))).toBe(false)

  await card.click()
  await expect(page).toHaveURL(/\/npub1[a-z0-9]{58}\/game$/)
  await expect(page.getByRole('button', { name: 'View Game screenshot 1' })).toBeVisible()
  await expect(page.getByRole('button', { name: /View Game screenshot/ })).toHaveCount(1)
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

  const { requests } = await fixture(
    page,
    undefined,
    false,
    shots.map((url) => ['image', url]),
  )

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
  expect(requests.some((r) => r.startsWith('https://cdn.iris.to/'))).toBe(false)

  // Moving to next (index 1) reuses preloaded shot 1 without a new network fetch and preloads shot 2.
  const shot1CountBefore = lightboxRequestsFor(1).length
  await page.getByRole('button', { name: 'Next screenshot' }).click()
  await expect(dialog).toContainText('2 / 4')
  await expect(dialog.locator('img.lightbox-img')).toHaveAttribute('src', new RegExp(`${encodedShots[1]}$`))
  await expect.poll(() => lightboxRequestsFor(2).length).toBeGreaterThanOrEqual(1)
  expect(lightboxRequestsFor(1).length).toBe(shot1CountBefore)

  // Moving back via keyboard to index 0 and wrapping to index 3 reuses preloaded shot 3.
  const shot3CountBefore = lightboxRequestsFor(3).length
  await page.keyboard.press('ArrowLeft')
  await expect(dialog).toContainText('1 / 4')
  await page.keyboard.press('ArrowLeft')
  await expect(dialog).toContainText('4 / 4')
  await expect(dialog.locator('img.lightbox-img')).toHaveAttribute('src', new RegExp(`${encodedShots[3]}$`))
  expect(lightboxRequestsFor(3).length).toBe(shot3CountBefore)
  expect(requests.some((r) => r.startsWith('https://cdn.iris.to/'))).toBe(false)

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
  expect(requests).toHaveLength(3)
  expect(requests.every((r) => r.startsWith('https://cdn.iris.to/'))).toBe(true)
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
