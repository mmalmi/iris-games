import { playPath, featuredBlock } from './fixtures/featured'
import { expect, test, type WebSocketRoute } from '@playwright/test'
import { decodeTreeNode, nhashDecode, toHex } from '@hashtree/core'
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
  await expect(page.locator('footer')).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Recently played' })).toHaveCount(0)
  const add = page.getByRole('button', { name: 'Add game' })
  await add.click()
  await expect(page.getByRole('button', { name: 'Browse Haps' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Open game folder' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Create a game' })).toHaveAttribute(
    'href',
    /^https:\/\/git\.iris\.to\/#\/npub1[a-z0-9]+\/iris-games\/docs\/games\.md$/,
  )
  await page.keyboard.press('Escape')
  await expect(page.getByRole('link', { name: 'Create a game' })).toBeHidden()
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
  await page.keyboard.press('Shift+Tab')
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
  await page.unrouteAll({ behavior: 'wait' })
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

test('the store streams open sessions live, keeps the count across listings, and expires stale sessions', async ({
  page,
}) => {
  const now = Math.floor(Date.now() / 1000)
  const key = generateSecretKey()
  await page.clock.install()
  const gameQuery = playPath('pond-hop').slice(1)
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
  await page.goto('/?games')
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
  await expect(page).toHaveURL(/\?listing=npub1[a-z0-9]{58}\/pond-hop$/)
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
