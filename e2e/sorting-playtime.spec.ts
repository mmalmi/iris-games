import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { decode } from 'nostr-tools/nip19'
import { catalog as buildCatalog, json, upload } from '../tests/haps-fixture'
import { playPath } from './fixtures/featured'
import { PLAYTIME_STORAGE_KEY } from '../src/playtime'

const lock = JSON.parse(readFileSync('games.lock.json', 'utf8')) as { publisher: string }
const shelfAuthor = decode(lock.publisher).data as string

async function mockListing(name: string, title: string, description: string, createdAt: number, key: Uint8Array) {
  const game = {
    ...JSON.parse(readFileSync('examples/pond-hop/game.json', 'utf8')),
    title,
  }
  const { blocks, release, put } = await buildCatalog({ 'game.json': json(game) })
  const pkg = { ...release.package, name }
  const releaseEvent = finalizeEvent(
    {
      kind: 30078,
      created_at: createdAt,
      tags: [['d', `haps/release/${name}/1.0.0/iris-game-v1`]],
      content: JSON.stringify({ ...release, package: pkg }),
    },
    key,
  )
  const cid = await put(json(releaseEvent))
  const { payload } = await upload(blocks)
  return finalizeEvent(
    {
      kind: 32267,
      created_at: createdAt,
      tags: [
        ['d', name],
        ['name', title],
        ['summary', description],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload,
        description,
        card: cid,
        releases: [{ id: releaseEvent.id, cid, target: pkg.target, version: pkg.version }],
      }),
    },
    key,
  )
}

test('store sort pills switch between For you, Hot, Latest and Most played with local linear taste and playtime', async ({
  page,
}) => {
  const now = Math.floor(Date.now() / 1000)
  const sandboxStudioSk = generateSecretKey()
  const realmStudioSk = generateSecretKey()
  const realmStudio = getPublicKey(realmStudioSk)
  const arcadeStudioSk = generateSecretKey()
  const arcadeStudio = getPublicKey(arcadeStudioSk)

  const realmListing = await mockListing(
    'block-realm',
    'Block Realm',
    'Build multiplayer sandbox worlds and explore them with friends.',
    now - 86_400 * 14,
    realmStudioSk,
  )
  const voxelListing = await mockListing(
    'voxel-orbit',
    'Voxel Orbit',
    'Build voxel islands and multiplayer worlds with friends.',
    now - 86_400 * 12,
    sandboxStudioSk,
  )
  const newestArcade = await mockListing(
    'turbo-hop',
    'Turbo Hop',
    'Fast single player arcade jumps.',
    now - 60,
    arcadeStudioSk,
  )

  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter.kinds?.includes(32267)) {
        ws.send(JSON.stringify(['EVENT', id, realmListing]))
        ws.send(JSON.stringify(['EVENT', id, voxelListing]))
        ws.send(JSON.stringify(['EVENT', id, newestArcade]))
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })

  // Seed local guest gaming history: 2.5h played in Block Realm (Sandbox / Multiplayer)
  // and 20m in Turbo Hop. Never leaves localStorage.
  const realmKey = `${realmStudio}/block-realm`
  const turboKey = `${arcadeStudio}/turbo-hop`
  const seededHistory = {
    v: 1,
    buckets: {
      guest: {
        updatedAt: now - 300,
        searches: [],
        games: {
          [realmKey]: {
            key: realmKey,
            author: realmStudio,
            name: 'Block Realm',
            genre: 'Sandbox',
            mode: 'Multiplayer',
            description: 'Build multiplayer sandbox worlds and explore them with friends.',
            playSeconds: 9000,
            sessions: 4,
            lastPlayedAt: now - 300,
          },
          [turboKey]: {
            key: turboKey,
            author: arcadeStudio,
            name: 'Turbo Hop',
            genre: 'Arcade',
            mode: 'Single player',
            description: 'Fast single player arcade jumps.',
            playSeconds: 1200,
            sessions: 1,
            lastPlayedAt: now - 90,
          },
        },
      },
    },
  }

  await page.addInitScript(
    ({ key, value }) => {
      if (!localStorage.getItem(key)) localStorage.setItem(key, value)
    },
    { key: PLAYTIME_STORAGE_KEY, value: JSON.stringify(seededHistory) },
  )

  await page.goto('/')
  await expect(page.getByRole('link', { name: 'Block Realm', exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Voxel Orbit', exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Turbo Hop', exact: true })).toBeVisible()

  const recent = page.getByRole('region', { name: 'Recently played' })
  const links = recent.getByRole('link')
  await expect(links).toHaveCount(2)
  await expect(links.first()).toContainText('Turbo Hop')
  await expect(links.last()).toContainText('Block Realm')
  await page.getByRole('searchbox').fill('voxel')
  await expect(recent).toHaveCount(0)
  await page.getByRole('searchbox').clear()
  await page.getByRole('button', { name: 'Saved', exact: true }).click()
  await expect(recent).toHaveCount(0)
  await page.getByRole('button', { name: 'All games' }).click()
  await expect(recent).toBeVisible()

  // Playtime badges render on played cards.
  const realmCard = page.locator('article', { has: page.getByRole('link', { name: 'Block Realm', exact: true }) })
  await expect(realmCard).toContainText('2.5h played')
  const turboCard = page.locator('article', { has: page.getByRole('link', { name: 'Turbo Hop', exact: true }) })
  await expect(turboCard).toContainText('20m played')

  // Default For you uses local linear taste: unseen Sandbox/Multiplayer Voxel Orbit
  // ranks ahead of newer Arcade Turbo Hop, without showing a taste banner or Reset taste button on Store.
  const titles = () => page.locator('.grid article h3').allTextContents()
  await expect(page.getByText(/Tuned locally/)).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Reset taste' })).toHaveCount(0)
  await expect.poll(async () => {
    const order = await titles()
    return order.indexOf('Voxel Orbit') < order.indexOf('Turbo Hop')
  }).toBe(true)

  // Latest puts the brand-new Turbo Hop at #1.
  await page.getByRole('button', { name: 'Latest', exact: true }).click()
  await expect.poll(async () => (await titles())[0]).toBe('Turbo Hop')

  // Most played puts Block Realm (2.5h) #1 and Turbo Hop (20m) #2.
  await page.getByRole('button', { name: 'Most played', exact: true }).click()
  await expect.poll(async () => (await titles()).slice(0, 2)).toEqual(['Block Realm', 'Turbo Hop'])

  // Selected sort persists across reload.
  await page.reload()
  await expect(page.getByRole('button', { name: 'Most played', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  )

  // Hot ranks without personal linear bias (fresh Turbo Hop outranks stale Voxel Orbit).
  await page.getByRole('button', { name: 'Hot', exact: true }).click()
  await expect.poll(async () => {
    const order = await titles()
    return order.indexOf('Turbo Hop') < order.indexOf('Voxel Orbit')
  }).toBe(true)

  // Resetting taste via Settings reverts For you ranking while keeping tracked playtime hours.
  await page.getByRole('link', { name: 'Settings', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible()
  await page.getByRole('button', { name: 'Reset taste', exact: true }).click()
  await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Store' }).click()
  await page.getByRole('button', { name: 'For you', exact: true }).click()
  await expect(page.getByText(/Tuned locally/)).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Reset taste' })).toHaveCount(0)
  await expect.poll(async () => {
    const order = await titles()
    return order.indexOf('Turbo Hop') < order.indexOf('Voxel Orbit')
  }).toBe(true)
  await expect(realmCard).toContainText('2.5h played')

  // A phone can show one full card and part of the next. Arrows must not skip the middle game.
  await page.setViewportSize({ width: 390, height: 900 })
  await page.evaluate(({ storageKey, author, now }) => {
    const data = JSON.parse(localStorage.getItem(storageKey)!)
    const key = author + '/pond-hop'
    data.buckets.guest.games[key] = { key, author, name: 'Pond Hop', sessions: 1, playSeconds: 30, lastPlayedAt: now - 900 }
    localStorage.setItem(storageKey, JSON.stringify(data))
  }, { storageKey: PLAYTIME_STORAGE_KEY, author: shelfAuthor, now })
  await page.reload()
  await expect(links).toHaveCount(3)
  await expect(links.first()).toBeInViewport({ ratio: 0.99 })
  const next = recent.getByRole('button', { name: 'Next games' })
  await next.click()
  await expect(links.nth(1)).toBeInViewport({ ratio: 0.99 })
  await next.click()
  await expect(links.last()).toBeInViewport({ ratio: 0.99 })
  await recent.getByRole('button', { name: 'Previous games' }).click()
  await expect(links.nth(1)).toBeInViewport({ ratio: 0.99 })
  await page.setViewportSize({ width: 360, height: 740 })
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
  expect(overflow).toBe(false)
})

test('playing Pond Hop records active local play session without external requests', async ({
  page,
  baseURL,
}) => {
  const external: string[] = []
  page.on('request', (r) => {
    if (!r.url().startsWith(baseURL + '/')) external.push(r.url())
  })
  await page.goto('/?pond')
  await expect(page.locator('canvas[data-pond]')).toHaveAttribute('data-state', 'ready')
  await page.keyboard.press('Space')
  await page.waitForTimeout(1200)
  // Leave Pond Hop back to the Store via Shift+Tab Iris overlay; unmount flushes active session cleanly.
  await page.keyboard.press('Shift+Tab')
  await page.getByRole('link', { name: 'Games', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()

  const stored = await page.evaluate((key) => JSON.parse(localStorage.getItem(key) || 'null'), PLAYTIME_STORAGE_KEY)
  const pondKey = `${shelfAuthor}/pond-hop`
  expect(stored?.buckets?.guest?.games?.[pondKey]?.sessions).toBeGreaterThanOrEqual(1)
  expect(stored?.buckets?.guest?.games?.[pondKey]?.playSeconds).toBeGreaterThanOrEqual(1)
  expect(external).toEqual([])
  await page.getByRole('region', { name: 'Recently played' }).getByRole('link', { name: 'Play Pond Hop' }).click()
  await expect(page).toHaveURL('.' + playPath('pond-hop'))
  await expect(page.locator('canvas[data-pond]')).toHaveAttribute('data-state', 'play')
  await expect(page.locator('canvas[data-pond]')).toHaveAttribute('data-score', '1')
  await expect(page.getByTestId('mini-player')).toHaveCount(0)
})
