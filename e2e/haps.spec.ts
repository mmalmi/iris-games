import { SESSION_KIND, SESSION_TAG } from '../src/sandbox/lobby'
import { expect, test, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
import { fromHex, decodeTreeNode, nhashDecode, toHex } from '@hashtree/core'
import { catalog, json, upload } from '../tests/haps-fixture'
import { gameQuery, manifestHash } from '../src/haps-address'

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
  const game = {
    ...JSON.parse(readFileSync('examples/pond-hop/game.json', 'utf8')),
    title: 'Moon Pond',
    points: 7,
    perfectPoints: 10,
  }
  const { blocks, release, put } = await catalog(files ?? { 'game.json': json(game) })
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
    requests.push(ws.url())
    ws.onMessage((message) => {
      const [type, id, filter] = JSON.parse(String(message))
      if (type !== 'REQ') return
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
      return r.fulfill({ contentType: 'image/png', body: artworkPng })
    }
    const hex = url.match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    if (!hex) return r.abort()
    const bytes = direct
      ? blocks.get('blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4))
      : await store.get(fromHex(hex))
    if (!bytes) return r.abort()
    return r.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
  })
  return {
    requests,
    link: gameQuery(address),
    pin: gameQuery({ ...address, nhash: manifestHash(release.manifest) }),
  }
}

test('Haps Play link waits for consent, resolves only its publisher and pins the file manifest', async ({
  page,
}) => {
  const { requests, link, pin } = await fixture(page)
  await page.goto('/' + link)
  const dialog = page.getByRole('dialog', { name: 'Open game' })
  await expect(dialog).toBeVisible()
  expect(requests).toEqual([])
  await dialog.getByRole('button', { name: 'Play' }).click()
  const pond = page.locator('canvas[data-pond]')
  await expect(pond).toHaveAttribute('data-state', 'ready')
  await expect(page).toHaveTitle('Moon Pond · Iris Games')
  expect(new URL(page.url()).search).toBe(pin)
  await page.keyboard.press('Space')
  await expect(pond).toHaveAttribute('data-score', '7')
  expect(await page.evaluate(() => localStorage.getItem('iris-games.pond.best'))).toBeNull()
  expect(requests.some((r) => r.startsWith('https://cdn.iris.to/'))).toBe(true)
  expect(requests.some((r) => r.includes('invalid.example'))).toBe(false)
  const first = requests.length
  await page.reload()
  await dialog.getByRole('button', { name: 'Play' }).click()
  await expect(pond).toHaveAttribute('data-state', 'ready')
  expect(requests.slice(first).some((r) => r.startsWith('wss:'))).toBe(false)
  const before = requests.length
  await page.goto('/' + link + '&version=9.9.9')
  await dialog.getByRole('button', { name: 'Play' }).click()
  await expect(dialog.getByRole('status')).toContainText('version')
  expect(requests.slice(before).every((r) => r.startsWith('wss:'))).toBe(true)
  await page.goto('/' + link + '&version=0.8.0')
  await dialog.getByRole('button', { name: 'Play' }).click()
  await expect(pond).toHaveAttribute('data-state', 'ready')
  expect(new URL(page.url()).search).toBe(pin)
  await page.goto('/?game=bad')
  await expect(dialog.getByRole('status')).toContainText('invalid')
})

test('store automatically discovers Haps games without downloading payloads until Play, and opens local Pond folders', async ({
  page,
}) => {
  const { requests, pin } = await fixture(page)
  await page.goto('/?games')
  // Discovered game appears directly in the main store grid without fetching any CDN payload blocks.
  const discoveredCard = page.getByRole('link', { name: 'Game', exact: true })
  await expect(discoveredCard).toBeVisible()
  expect(requests.some((r) => r.startsWith('https://'))).toBe(false)
  await page.locator('input[webkitdirectory]').setInputFiles('examples/pond-hop')
  await expect(page.locator('canvas[data-pond]')).toBeVisible()
  await page.goto('/?games')
  await expect(discoveredCard).toBeVisible()
  await discoveredCard.click()
  await expect(page).toHaveURL(/\?listing=npub1[a-z0-9]{58}\/game$/)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('main')).toContainText('Hop under the stars.')
  await expect(page.locator('main')).not.toContainText(/community/i)
  await page.getByRole('button', { name: 'Play Game' }).click()
  await expect(page.locator('canvas[data-pond]')).toBeVisible()
  expect(new URL(page.url()).search).toBe(pin)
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
  await expect(page).toHaveURL(/\?listing=npub1[a-z0-9]{58}\/game$/)
  await expect(page.getByRole('button', { name: 'View Game screenshot 1' })).toBeVisible()
  await expect(page.getByRole('button', { name: /View Game screenshot/ })).toHaveCount(1)
  await expect(page.locator('main')).not.toContainText(/community/i)
  await page.getByRole('button', { name: 'View Game screenshot 1' }).click()
  await expect(page.getByRole('button', { name: 'Close preview' })).toBeVisible()
  await page.getByRole('button', { name: 'Close preview' }).click()
  await expect(page.getByRole('button', { name: 'Close preview' })).toHaveCount(0)
})

test('a shared 3D Haps game keeps the release link, room and worker sandbox', async ({ page, baseURL }) => {
  const root = nhashDecode(JSON.parse(readFileSync('dist/game.json', 'utf8')).nhash)
  const block = (hash: Uint8Array) => readFileSync('dist/blocks/' + toHex(hash))
  const files = Object.fromEntries(decodeTreeNode(block(root.hash)).links.map((f) => [f.name, block(f.hash)]))
  const { pin } = await fixture(page, files)
  await page.goto('/' + pin)
  await page.getByRole('dialog', { name: 'Open game' }).getByRole('button', { name: 'Play' }).click()
  await expect(page.getByRole('heading', { name: 'Star Run' })).toBeVisible()
  expect(page.workers()).toHaveLength(0)
  await page.getByRole('button', { name: 'Share game' }).click()
  await expect(page.getByLabel('Game link')).toHaveValue(baseURL + '/' + pin)
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await page.getByRole('button', { name: 'Play', exact: true }).click()
  await expect(page.getByLabel('Game score')).toHaveText('0 / 50')
  expect(page.workers()).toHaveLength(1)
})

test('a pinned manifest reads two direct objects with no relay or version lookup', async ({ page }) => {
  const { requests, pin } = await fixture(page, undefined, true)
  await page.goto('/' + pin)
  const modal = page.getByRole('dialog', { name: 'Open game' })
  await expect(modal).toContainText('Content link')
  expect(requests).toEqual([])
  await modal.getByRole('button', { name: 'Play' }).click()
  await expect(page.locator('canvas[data-pond]')).toHaveAttribute('data-state', 'ready')
  expect(requests).toHaveLength(2)
  expect(requests.every((r) => r.startsWith('https://cdn.iris.to/'))).toBe(true)
  await page.keyboard.press('j')
  await expect(page.getByLabel('Invite link')).toHaveValue(page.url())
  expect(new URL(page.url()).search).toBe(pin)
})
test('a missing pin cannot silently play the latest available game', async ({ page }) => {
  const { link } = await fixture(page)
  const bad = manifestHash('cc'.repeat(32))
  await page.goto('/' + link + '&nhash=' + bad)
  const modal = page.getByRole('dialog', { name: 'Open game' })
  await modal.getByRole('button', { name: 'Play' }).click()
  await expect(modal.getByRole('status')).toContainText('Couldn’t open')
  await expect(page.locator('canvas')).toHaveCount(0)
})

test('a cold pinned link can read the exact files from a catalog-only publisher', async ({ page }) => {
  const { requests, pin } = await fixture(page)
  await page.goto('/' + pin)
  const modal = page.getByRole('dialog', { name: 'Open game' })
  await modal.getByRole('button', { name: 'Play' }).click()
  await expect(page.locator('canvas[data-pond]')).toHaveAttribute('data-state', 'ready')
  expect(requests.some((r) => r.startsWith('wss:'))).toBe(true)
  expect(new URL(page.url()).search).toBe(pin)
})
