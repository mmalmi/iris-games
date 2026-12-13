import { playPath, featuredBlock } from './fixtures/featured'
import { expect, test } from '@playwright/test'
import { decodeTreeNode, nhashDecode, toHex } from '@hashtree/core'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gameFiles } from '../src/game-directory'

const catalog = 'https://games.iris.to'
const root = JSON.parse(readFileSync('dist/game.json', 'utf8')).nhash
const link = '#game=' + root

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
  await expect(page.getByRole('link', { name: 'Create a game' })).toHaveAttribute(
    'href',
    /^https:\/\/git\.iris\.to\/#\/npub1[a-z0-9]+\/iris-games\/docs\/games\.md$/,
  )
  await expect(page.getByRole('link', { name: 'Pond Hop', exact: true })).toHaveAttribute(
    'href',
    /^\.\/\?listing=npub1[a-z0-9]{58}\/pond-hop$/,
  )
  await expect(page.getByText('Star Run')).toHaveCount(0)
  await page.evaluate(async () => {
    await Promise.all([...document.images].map((image) => image.decode()))
  })
  expect(requests.filter((path) => /\.wasm|\/blocks\/|\/(App|accounts)-/.test(path))).toEqual([])
  expect(downloads).toEqual([])
  await page.getByRole('link', { name: 'Iris Worlds', exact: true }).click()
  await expect(page).toHaveURL(/https:\/\/games\.iris\.to\/\?listing=npub1[a-z0-9]{58}\/iris-worlds$/)
  expect(downloads).toEqual([])
  await page.getByRole('link', { name: 'Play Iris Worlds' }).click()
  await expect(page).toHaveURL(catalog + playPath('iris-worlds'))
  await expect(page.getByRole('button', { name: 'Land', exact: true })).toBeVisible()
  await expect(page).toHaveTitle('Iris Worlds')
  expect(downloads).toHaveLength(3)
  await page.getByRole('button', { name: 'Share planet', exact: true }).click()
  const input = page.getByLabel('Planet link')
  await expect(input).toHaveValue(/#nhash1/)
  const planet = await input.inputValue()
  expect(planet.startsWith(catalog + '/#nhash1')).toBe(true)
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await page.getByRole('link', { name: 'Iris Worlds' }).click()
  await expect(page).toHaveURL(catalog + '/')
  await page.getByRole('link', { name: 'Pond Hop', exact: true }).click()
  await expect(page).toHaveURL(/https:\/\/games\.iris\.to\/\?listing=npub1[a-z0-9]{58}\/pond-hop$/)
  await expect(page.getByRole('link', { name: 'Play Pond Hop' })).toHaveAttribute(
    'href',
    '.' + playPath('pond-hop'),
  )
  await page.getByRole('link', { name: 'Play Pond Hop' }).click()
  await expect(page).toHaveURL(catalog + playPath('pond-hop'))
  await expect(page.locator('canvas[data-pond]')).toBeVisible()
  expect(new Set(downloads).size).toBe(5)
  expect(requests.filter((path) => path.includes('/blocks/'))).toEqual([])
  await page.getByRole('link', { name: 'Games', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
  // Existing links still open the retired sample in the package player.
  const documents = requests.filter((path) => path === '/').length
  await page.goto(catalog + '/' + link)
  await expect(page).toHaveURL(catalog + '/' + link)
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible()
  expect(requests.filter((path) => path === '/')).toHaveLength(documents)
  await page.goto(planet)
  await expect(page).toHaveURL(planet)
  await expect(page.getByRole('button', { name: 'Land', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Next planet' }).click()
  await expect(page).toHaveURL(catalog + playPath('iris-worlds'))
  await page.reload()
  await expect(page.getByRole('button', { name: 'Land', exact: true })).toBeVisible()
  await page.getByRole('link', { name: 'Iris Worlds' }).click()
  await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
  expect(unexpected).toEqual([])
})

test('open a plain game directory from the library, play it and reject oversized files', async ({ page }) => {
  const dir = mkdtempSync(join(tmpdir(), 'iris-game-'))
  try {
    const node = decodeTreeNode(readFileSync('dist/blocks/' + toHex(nhashDecode(root).hash)))
    for (const name of gameFiles) {
      const file = node.links.find((entry) => entry.name === name)!
      copyFileSync('dist/blocks/' + toHex(file.hash), join(dir, name))
    }
    const fetched: string[] = []
    page.on('request', (req) => {
      if (req.url().includes('/blocks/') || req.method() !== 'GET') fetched.push(req.url())
    })
    await page.goto('/?games')
    const picker = page.locator('input[webkitdirectory]')
    await picker.setInputFiles(dir)
    await expect(page.getByRole('heading', { name: 'Star Run' })).toBeVisible()
    expect(page.workers()).toHaveLength(0)
    expect(fetched).toEqual([])
    await page.getByRole('button', { name: 'Play', exact: true }).click()
    await expect(page.getByLabel('Game score')).toHaveText('0 / 50')
    await page.getByRole('button', { name: 'Orbit', exact: true }).click()
    await page.getByRole('button', { name: 'Games', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
    writeFileSync(join(dir, 'rules.wasm'), Buffer.alloc(256 * 1024 + 1))
    await picker.setInputFiles(dir)
    await expect(page.getByRole('status')).toContainText('Could not open')
    expect(page.workers()).toHaveLength(0)
    await page.getByRole('button', { name: 'Back to Games' }).click()
    await expect(page.getByRole('link', { name: 'Iris Worlds', exact: true })).toBeVisible()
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
  const link = catalog + playPath('iris-worlds')
  await page.goto(link)
  await expect(page.getByRole('button', { name: 'Land', exact: true })).toBeVisible()
  expect(blocks).toHaveLength(3)
  corrupt = true
  await page.goto(catalog + playPath('pond-hop'))
  await expect(page.getByRole('status')).toContainText('Couldn’t load the game')
  await expect(page.locator('canvas')).toHaveCount(0)
})

test('old featured bookmarks and saved games migrate to the same content hash', async ({ page, baseURL }) => {
  const pin = playPath('pond-hop')
  const old = pin.split('&nhash=')[0] + '&version=1.0.0'
  await page.goto(old)
  await expect(page.locator('canvas[data-pond]')).toBeVisible()
  await expect(page).toHaveURL(baseURL + pin)
  await page.evaluate((link) => localStorage.setItem('iris-games.saved', JSON.stringify(['.' + link])), old)
  await page.goto('/?games')
  await page.getByRole('button', { name: 'Saved', exact: true }).click()
  await page.getByRole('link', { name: 'Pond Hop', exact: true }).click()
  await expect(page.getByRole('link', { name: 'Play Pond Hop' })).toHaveAttribute('href', '.' + pin)
})

test('Library keeps saved and played games together across reloads and browser history', async ({ page }) => {
  await page.routeWebSocket('**/*', (ws) => ws.close())
  await page.goto('/?games')
  const library = page.getByRole('link', { name: 'Library', exact: true })
  const pond = page.getByRole('link', { name: 'Pond Hop', exact: true })
  const worlds = page.getByRole('link', { name: 'Iris Worlds', exact: true })
  await library.click()
  await expect(page.getByRole('link', { name: 'Browse the store' })).toBeVisible()
  await page.getByRole('link', { name: 'Browse the store' }).click()
  await page.getByRole('button', { name: 'Save Iris Worlds' }).click()
  await library.click()
  await expect(page).toHaveURL(/\?library$/)
  await expect(worlds).toBeVisible()
  await expect(page.getByRole('link', { name: 'Play Iris Worlds' })).toHaveAttribute('href', '.' + playPath('iris-worlds'))
  await expect(pond).toHaveCount(0)
  await page.goto('/?pond')
  await expect(page.locator('canvas[data-pond]')).toHaveAttribute('data-state', 'ready')
  await page.keyboard.press('Space')
  await expect(page.locator('canvas[data-pond]')).toHaveAttribute('data-score', '1')
  await page.getByRole('link', { name: 'Games', exact: true }).click()
  await library.click()
  await page.reload()
  await expect(library).toHaveAttribute('aria-current', 'page')
  await expect(page.locator('article h3')).toHaveText(['Pond Hop', 'Iris Worlds'])
  await page.getByRole('button', { name: 'Recently played' }).click()
  await expect(worlds).toHaveCount(0)
  await pond.click()
  await expect(page.getByRole('link', { name: 'Play Pond Hop' })).toBeVisible()
  await page.goBack()
  await expect(page.getByRole('button', { name: 'Recently played' })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: 'Saved', exact: true }).click()
  await expect(pond).toHaveCount(0)
  await expect(worlds).toBeVisible()
  await page.getByRole('button', { name: 'Unsave Iris Worlds' }).click()
  await expect(worlds).toHaveCount(0)
  await page.getByRole('button', { name: 'All games' }).click()
  await page.getByRole('link', { name: 'Play Pond Hop' }).click()
  await expect(page.locator('canvas[data-pond]')).toHaveAttribute('data-state', 'ready')
})

test('touch browsing supports artwork previews, categories and both catalog layouts', async ({ browser, baseURL }) => {
  const page = await browser.newPage({ baseURL, hasTouch: true, isMobile: true, viewport: { width: 360, height: 760 } })
  try {
    await page.routeWebSocket('**/*', (ws) => ws.close())
    await page.goto('/?games')
    const preview = page.getByRole('button', { name: 'Preview Iris Worlds screenshot 2' })
    await preview.tap()
    await expect(preview).toHaveAttribute('aria-pressed', 'true')
    await page.getByRole('button', { name: 'Next featured game' }).tap()
    await expect(page.getByRole('heading', { name: 'Pond Hop' }).first()).toBeVisible()
    await page.getByRole('combobox', { name: 'Categories' }).selectOption({ label: 'Sandbox' })
    await expect(page.locator('article h3')).toHaveText(['Iris Worlds'])
    await page.getByRole('button', { name: 'All games' }).tap()
    await page.getByRole('button', { name: 'Grid view' }).tap()
    await expect(page.locator('article')).toHaveCount(2)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360)
    await page.getByRole('button', { name: 'List view' }).tap()
    await page.getByText('Community', { exact: true }).tap()
    await page.getByRole('button', { name: 'Store chat' }).tap()
    await expect(page.getByRole('dialog', { name: 'Chat' })).toBeVisible()
  } finally {
    await page.close()
  }
})
