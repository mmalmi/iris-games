import { test, expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { finalizeEvent, generateSecretKey, type Event } from 'nostr-tools/pure'
import { HashTree, MemoryStore, nhashEncode, sha256, toHex } from '@hashtree/core'
import { convertGlb } from '../src/items/glb'
import { seedPublicGraphAuthors } from './fixtures/socialGraph'

async function mockCatalog(page: Page, event: Event, store: MemoryStore) {
  await seedPublicGraphAuthors(page, [event.pubkey])
  const network = { queried: false, requested: new Set<string>() }
  await page.routeWebSocket('**/*', (socket) => {
    if (socket.url().includes('/fips')) return socket.close()
    socket.onMessage((raw) => {
      const [type, id, ...filters] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (
        filters.some(
          (f: { kinds?: number[]; '#t'?: string[] }) =>
            f.kinds?.includes(30402) && f['#t']?.includes('iris-asset'),
        )
      ) {
        network.queried = true
        socket.send(JSON.stringify(['EVENT', id, event]))
      }
      socket.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.route(/^https:/, async (route) => {
    const path = new URL(route.request().url()).pathname
    const hash = path.slice(1).replace(/\.bin$/, '')
    if (!/^[0-9a-f]{64}$/.test(hash)) return route.abort()
    const blob = await store.get(Buffer.from(hash, 'hex'))
    if (!blob) return route.abort()
    network.requested.add(hash)
    return route.fulfill({
      body: Buffer.from(blob),
      contentType: 'application/octet-stream',
      headers: { 'Access-Control-Allow-Origin': '*' },
    })
  })
  return network
}

test('browse signed items by default, preview a verified GLB and download a game mesh', async ({ page }) => {
  const store = new MemoryStore()
  const data = readFileSync('src/items/grove.glb')
  const { cid } = await new HashTree({ store }).putFile(data)
  const event = finalizeEvent(
    {
      created_at: Math.floor(Date.now() / 1000),
      kind: 30402,
      content: 'Painted pine',
      tags: [
        ['d', 'pine'],
        ['title', 'Holiday pine'],
        ['license', 'CC0-1.0'],
        ['price', '0', 'USD'],
        ['t', 'iris-asset'],
        ['mass-kg', '5'],
        ['creator', 'Forest Studio'],
        ['asset', 'glb', 'htree://' + nhashEncode(cid), String(data.length), toHex(await sha256(data))],
      ],
    },
    generateSecretKey(),
  )
  const network = await mockCatalog(page, event, store)
  await page.goto('/create')
  expect(network.queried).toBe(false)
  await page.getByRole('button', { name: 'Browse 3D items' }).click()
  const dialog = page.getByRole('dialog', { name: 'Item catalog' })
  await expect(dialog.getByText(/triangles/)).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Browse community' })).toHaveCount(0)
  const item = dialog.getByRole('button', { name: /Holiday pine/ })
  await expect(item).toBeVisible()
  expect(network.queried).toBe(true)
  await expect(dialog.getByRole('button', { name: 'Refresh' })).toBeEnabled()
  expect(network.requested.has(toHex(cid.hash))).toBe(false)
  await dialog.getByRole('searchbox').fill('studio')
  await expect(item).toBeVisible()
  await item.click()
  await expect(dialog.getByText('5 kg')).toBeVisible()
  await expect(dialog.getByText(/triangles/)).toBeVisible()
  expect(network.requested.has(toHex(cid.hash))).toBe(true)
  const height = dialog.getByRole('spinbutton', { name: /Height/ })
  await height.fill('10000')
  await expect(dialog.getByRole('button', { name: 'PAK' })).toBeDisabled()
  await dialog.getByRole('button', { name: 'Reset' }).click()
  await expect(dialog.getByRole('button', { name: 'PAK' })).toBeEnabled()
  await height.fill('20')
  const download = page.waitForEvent('download')
  await dialog.getByRole('button', { name: 'PAK' }).click()
  expect(readFileSync(await (await download).path()).equals(convertGlb(data, 'Holiday pine', 20))).toBe(true)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})

test('infinite-scroll a collection on a small screen, avoid layout shift and hold above-viewport updates until approved', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  // Preview servers normally omit the production site's image policy.
  const policy = readFileSync('public/_headers', 'utf8').match(/img-src [^;]+/)![0]
  await page.route('**/create', async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: { ...response.headers(), 'Content-Security-Policy': policy } })
  })
  const store = new MemoryStore()
  const tree = new HashTree({ store })
  async function file(data: Buffer) {
    const { cid } = await tree.putFile(data)
    return {
      hash: toHex(cid.hash),
      ref: ['htree://' + nhashEncode(cid), String(data.length), toHex(await sha256(data))],
    }
  }
  const pine = await file(readFileSync('src/items/grove.glb'))
  const items = []
  for (let n = 0; n < 24; n++) {
    // The browser must not read or try to convert these other references.
    const other = await file(Buffer.from([n]))
    items.push({ slug: 'rock-' + n, title: 'Rock ' + n, mood: 'quiet', topics: ['stone'], glb: other.ref })
  }
  items.push({
    slug: 'pine',
    title: 'Ridge pine',
    mood: 'wild',
    topics: ['evergreen', 'forest'],
    glb: pine.ref,
  })
  const index = await file(Buffer.from(JSON.stringify({ schema: 'iris-items-v1', items })))
  const image = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 768
    canvas.height = 384
    const ctx = canvas.getContext('2d')!
    ctx.fillRect(0, 0, 768, 384)
    return canvas.toDataURL('image/webp').split(',')[1]
  })
  // Chromium wraps opaque canvas exports in VP8X with a color profile.
  // Keep the simple WebP bitstream expected by the collection format.
  const webp = Buffer.from(image, 'base64')
  const frame = webp.indexOf('VP8 ')
  expect(frame).toBeGreaterThanOrEqual(12)
  const tiles = Buffer.concat([webp.subarray(0, 12), webp.subarray(frame)])
  tiles.writeUInt32LE(tiles.length - 8, 4)
  const sheet = await file(tiles)
  const authorKey = generateSecretKey()
  const now = Math.floor(Date.now() / 1000)
  const event = finalizeEvent(
    {
      created_at: now - 10,
      kind: 30402,
      content: '',
      tags: [
        ['d', 'woods'],
        ['title', 'High woods'],
        ['license', 'CC0-1.0'],
        ['price', '0', 'USD'],
        ['t', 'iris-asset'],
        ['asset', 'index', ...index.ref],
        ['asset', 'webp', ...sheet.ref],
      ],
    },
    authorKey,
  )
  const newerEvent = finalizeEvent(
    {
      created_at: now,
      kind: 30402,
      content: 'Freshly published lantern',
      tags: [
        ['d', 'lantern'],
        ['title', 'Harbor lantern'],
        ['license', 'CC0-1.0'],
        ['price', '0', 'USD'],
        ['t', 'iris-asset'],
        ['asset', 'glb', ...pine.ref],
      ],
    },
    authorKey,
  )
  let includeNewer = false
  let releaseInitial!: () => void
  const initialReady = new Promise<void>((resolve) => {
    releaseInitial = resolve
  })
  await seedPublicGraphAuthors(page, [event.pubkey])
  const network = { queried: false, requested: new Set<string>() }
  await page.routeWebSocket('**/*', (socket) => {
    if (socket.url().includes('/fips')) return socket.close()
    socket.onMessage(async (raw) => {
      const [type, id, ...filters] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (
        filters.some(
          (f: { kinds?: number[]; '#t'?: string[] }) =>
            f.kinds?.includes(30402) && f['#t']?.includes('iris-asset'),
        )
      ) {
        network.queried = true
        await initialReady
        socket.send(JSON.stringify(['EVENT', id, event]))
        if (includeNewer) socket.send(JSON.stringify(['EVENT', id, newerEvent]))
      }
      socket.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.route(/^https:/, async (route) => {
    const path = new URL(route.request().url()).pathname
    const hash = path.slice(1).replace(/\.bin$/, '')
    if (!/^[0-9a-f]{64}$/.test(hash)) return route.abort()
    const blob = await store.get(Buffer.from(hash, 'hex'))
    if (!blob) return route.abort()
    network.requested.add(hash)
    return route.fulfill({
      body: Buffer.from(blob),
      contentType: 'application/octet-stream',
      headers: { 'Access-Control-Allow-Origin': '*' },
    })
  })
  await page.goto('/create')
  await page.getByRole('button', { name: 'Browse 3D items' }).click()
  const d = page.getByRole('dialog', { name: 'Item catalog' })
  const list = d.getByTestId('items-list')
  await expect(d.getByText(/triangles/)).toBeVisible()
  const listTopBefore = await list.evaluate((el) => Math.round(el.getBoundingClientRect().top))
  releaseInitial()
  await expect(d.getByText(/25 from your network · 29 items/)).toBeVisible()
  // No pagination nav; initial window stays bounded to 24 rows until scrolled.
  await expect(d.getByRole('navigation', { name: 'Item pages' })).toHaveCount(0)
  await expect(list.locator('button.entry')).toHaveCount(24)
  // Filters row is always reserved, so loading community items causes zero vertical shift.
  const listTopAfter = await list.evaluate((el) => Math.round(el.getBoundingClientRect().top))
  expect(Math.abs(listTopAfter - listTopBefore)).toBeLessThanOrEqual(1)
  // Scroll the horizontal list strip to its end to trigger infinite scroll and load Ridge pine.
  await list.evaluate((el) => {
    el.scrollLeft = el.scrollWidth
  })
  const row = d.getByRole('button', { name: /Ridge pine/ })
  await expect(row).toBeVisible()
  await expect(row.locator('img')).toHaveJSProperty('naturalWidth', 768)
  await expect(row.locator('img')).toHaveCSS('top', '-144px')
  expect(network.requested).toEqual(new Set([index.hash, sheet.hash]))

  // A newer item arriving above/at the viewport must not shift visible rows until approved.
  await row.scrollIntoViewIfNeeded()
  const ridgeLeftBefore = await row.evaluate((el) => Math.round(el.getBoundingClientRect().left))
  includeNewer = true
  await d.getByRole('button', { name: 'Refresh' }).click()
  const pill = d.getByTestId('items-pending-update')
  await expect(pill).toContainText('1 new item')
  await expect(d.getByRole('button', { name: /Harbor lantern/ })).toHaveCount(0)
  const ridgeLeftAfter = await row.evaluate((el) => Math.round(el.getBoundingClientRect().left))
  expect(Math.abs(ridgeLeftAfter - ridgeLeftBefore)).toBeLessThanOrEqual(1)
  await pill.click()
  await expect(pill).toHaveCount(0)
  await expect(d.getByRole('button', { name: /Harbor lantern/ })).toBeVisible()

  await d.getByLabel('Mood', { exact: true }).selectOption('wild')
  await d.getByLabel('Filter items').selectOption('Tag/stone')
  await expect(d.getByText(/No matches/)).toBeVisible()
  await d.getByLabel('Filter items').selectOption('Tag/forest')
  await expect(row).toBeVisible()
  await row.click()
  await expect(d.getByRole("heading", { name: 'Ridge pine' })).toBeVisible()
  await expect(d.getByText(/triangles/)).toBeVisible()
  expect(network.requested).toEqual(new Set([index.hash, sheet.hash, pine.hash]))
  await d.getByRole('button', { name: '#evergreen' }).click()
  await expect(d.getByLabel('Filter items')).toHaveValue('Tag/evergreen')
  await d.getByRole('searchbox').fill('woods ridge')
  await expect(row).toBeVisible()
})
