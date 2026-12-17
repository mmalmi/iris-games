import { expect, test } from '@playwright/test'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { PLAYTIME_STORAGE_KEY } from '../src/playtime'
import { buildPublishedWasmGame } from '../tests/wasm-fixture'
import { seedPublicGraphAuthors } from './fixtures/socialGraph'

test('store sort pills switch between For you, Hot, Latest and Most played with local linear taste and playtime', async ({
  page,
}) => {
  const now = Math.floor(Date.now() / 1000)
  const sandboxStudioSk = generateSecretKey()
  const realmStudioSk = generateSecretKey()
  const realmStudio = getPublicKey(realmStudioSk)
  const arcadeStudioSk = generateSecretKey()
  const arcadeStudio = getPublicKey(arcadeStudioSk)
  const fourthStudioSk = generateSecretKey()
  const fourthStudio = getPublicKey(fourthStudioSk)

  const realmGame = await buildPublishedWasmGame({
    key: realmStudioSk,
    name: 'block-realm',
    title: 'Block Realm',
    description: 'Build multiplayer sandbox worlds and explore them with friends.',
    createdAt: now - 86_400 * 14,
  })
  const voxelGame = await buildPublishedWasmGame({
    key: sandboxStudioSk,
    name: 'voxel-orbit',
    title: 'Voxel Orbit',
    description: 'Build voxel islands and multiplayer worlds with friends.',
    createdAt: now - 86_400 * 12,
  })
  const turboGame = await buildPublishedWasmGame({
    key: arcadeStudioSk,
    name: 'turbo-hop',
    title: 'Turbo Hop',
    description: 'Fast single player arcade jumps.',
    createdAt: now - 60,
  })
  const starGame = await buildPublishedWasmGame({
    key: fourthStudioSk,
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Catch falling stars in single player arcade.',
    createdAt: now - 86_400 * 20,
  })
  await seedPublicGraphAuthors(page, [realmGame.author, voxelGame.author, turboGame.author, starGame.author])

  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter.kinds?.includes(32267)) {
        ws.send(JSON.stringify(['EVENT', id, realmGame.listingEvent]))
        ws.send(JSON.stringify(['EVENT', id, voxelGame.listingEvent]))
        ws.send(JSON.stringify(['EVENT', id, turboGame.listingEvent]))
        ws.send(JSON.stringify(['EVENT', id, starGame.listingEvent]))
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
  await page.getByRole('button', { name: 'Favorites', exact: true }).click()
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
    const key = author + '/star-catch'
    data.buckets.guest.games[key] = { key, author, name: 'Star Catch', sessions: 1, playSeconds: 30, lastPlayedAt: now - 900 }
    localStorage.setItem(storageKey, JSON.stringify(data))
  }, { storageKey: PLAYTIME_STORAGE_KEY, author: fourthStudio, now })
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

test('playing a wasm-v1 game records active local play session and resumes from Recently played', async ({
  page,
}) => {
  const starCatch = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Catch falling stars.',
  })
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter.kinds?.includes(32267)) ws.send(JSON.stringify(['EVENT', id, starCatch.listingEvent]))
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.route(/^https:\/\/cdn\.iris\.to\//, async (r) => {
    const hex = r.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    const bytes = hex ? await starCatch.getBlock(hex) : null
    if (!bytes) return r.abort()
    return r.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
  })

  await page.goto(starCatch.playPath)
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
  await page.waitForTimeout(1200)
  // Leave Star Catch back to the Store via Shift+Tab Iris overlay; docking flushes active session cleanly.
  await page.keyboard.press('Shift+Tab')
  await page.getByRole('link', { name: 'Games', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()

  const stored = await page.evaluate((key) => JSON.parse(localStorage.getItem(key) || 'null'), PLAYTIME_STORAGE_KEY)
  const gameKey = `${starCatch.author}/${starCatch.name}`
  expect(stored?.buckets?.guest?.games?.[gameKey]?.sessions).toBeGreaterThanOrEqual(1)
  expect(stored?.buckets?.guest?.games?.[gameKey]?.playSeconds).toBeGreaterThanOrEqual(1)

  await page.getByRole('region', { name: 'Recently played' }).getByRole('link', { name: 'Play Star Catch' }).click()
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
  await expect(page.getByTestId('mini-player')).toHaveCount(0)
})
