import { test, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
import { HashTree, MemoryStore, nhashEncode, sha256, toHex } from '@hashtree/core'
import { convertGlb } from '../src/items/glb'
import { seedPublicGraphAuthors } from './fixtures/socialGraph'

test('browse signed items on demand, preview a verified GLB and download a game mesh', async ({ page }) => {
  const store = new MemoryStore()
  const data = readFileSync('src/items/grove.glb')
  const { cid } = await new HashTree({ store }).putFile(data)
  const hash = toHex(cid.hash)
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
  await seedPublicGraphAuthors(page, [event.pubkey])
  let queried = false,
    downloaded = false
  await page.routeWebSocket('**/*', (socket) => {
    if (socket.url().includes('/fips')) return socket.close()
    socket.onMessage((raw) => {
      const [type, id, ...filters] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filters.some((f: { kinds?: number[], '#t'?: string[] }) => f.kinds?.includes(30402) && f['#t']?.includes('iris-asset'))) {
        queried = true
        socket.send(JSON.stringify(['EVENT', id, event]))
      }
      socket.send(JSON.stringify(['EOSE', id]))
    })
  })
  const blob = Buffer.from((await store.get(cid.hash))!)
  await page.route(/^https:/, (route) => {
    const path = new URL(route.request().url()).pathname
    if (path !== '/' + hash && path !== '/' + hash + '.bin') return route.abort()
    downloaded = true
    return route.fulfill({
      body: blob,
      contentType: 'application/octet-stream',
      headers: { 'Access-Control-Allow-Origin': '*' },
    })
  })
  await page.goto('/create')
  await page.getByRole('button', { name: 'Browse 3D items' }).click()
  const dialog = page.getByRole('dialog', { name: 'Item catalog' })
  await expect(dialog.getByText(/triangles/)).toBeVisible()
  expect(queried).toBe(false)
  await dialog.getByRole('button', { name: 'Browse Nostr' }).click()
  const item = dialog.getByRole('button', { name: /Holiday pine/ })
  await expect(item).toBeVisible()
  expect(downloaded).toBe(false)
  await dialog.getByRole('searchbox').fill('studio')
  await expect(item).toBeVisible()
  await item.click()
  await expect(dialog.getByText('5 kg')).toBeVisible()
  await expect(dialog.getByText(/triangles/)).toBeVisible()
  expect(downloaded).toBe(true)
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
