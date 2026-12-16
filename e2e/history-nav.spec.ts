import { expect, test, type Page } from '@playwright/test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildPublishedWasmGame, makeWasmFiles, type PublishedWasmGame } from '../tests/wasm-fixture'
import { seedPublicGraphAuthors } from './fixtures/socialGraph'

async function mountRelayGames(page: Page, games: PublishedWasmGame[]) {
  await seedPublicGraphAuthors(page, games.map((g) => g.author))
  const cdnRequests: string[] = []
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter.kinds?.includes(32267)) {
        for (const g of games) ws.send(JSON.stringify(['EVENT', id, g.listingEvent]))
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.route(/^https:\/\/cdn\.iris\.to\//, async (r) => {
    cdnRequests.push(r.request().url())
    const hex = r.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    if (!hex) return r.abort()
    for (const g of games) {
      const bytes = await g.getBlock(hex)
      if (bytes) {
        return r.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
      }
    }
    return r.abort()
  })
  return { cdnRequests }
}

test('browser back/forward preserves history from third-party Haps games and keeps the game running in a corner mini-player', async ({
  page,
}) => {
  const moonStar = await buildPublishedWasmGame({
    name: 'moon-star',
    title: 'Moon Star',
    description: 'History navigation fixture game.',
  })
  const { cdnRequests } = await mountRelayGames(page, [moonStar])
  const listing = moonStar.listingPath
  const pin = moonStar.playPath

  await page.goto('/?games')
  const card = page.getByRole('link', { name: 'Moon Star', exact: true })
  await expect(card).toBeVisible()

  // Store -> Listing -> Play (pushes /npub/game/play without erasing listing history)
  await card.click()
  await expect(page).toHaveURL(new RegExp(listing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'))
  await page.getByRole('button', { name: 'Play Moon Star' }).click()
  const canvas = page.locator('canvas[data-sandbox]')
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  expect(new URL(page.url()).pathname).toBe(pin)

  await expect.poll(async () => Number((await canvas.getAttribute('data-frames')) || '0')).toBeGreaterThan(2)
  const cdnAfterLaunch = cdnRequests.length
  expect(cdnAfterLaunch).toBeGreaterThan(0)

  // Browser Back returns to Listing AND docks Moon Star in the corner mini-player.
  await page.goBack()
  await expect(page).toHaveURL(new RegExp(listing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'))
  await expect(page.getByRole('heading', { name: 'Moon Star' })).toBeVisible()
  const mini = page.getByTestId('mini-player')
  await expect(mini).toBeVisible()
  await expect(mini).toContainText('Moon Star')
  expect(page.workers()).toHaveLength(1)

  // Browser Back again returns to Store while keeping the mini-player alive in the corner.
  await page.goBack()
  await expect(page).toHaveURL(/\/\?games$/)
  await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
  await expect(mini).toBeVisible()
  await expect(page).toHaveTitle('Iris Games — Play browser games with friends')

  // Store keyboard shortcut '/' still works cleanly while a game is docked in the corner.
  await page.keyboard.press('/')
  await expect(page.getByRole('searchbox', { name: 'Search games' })).toBeFocused()
  await page.keyboard.press('Escape')

  // Browser Forward to Listing keeps mini-player running; Forward again expands live game with zero reload!
  await page.goForward()
  await expect(page).toHaveURL(new RegExp(listing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'))
  await expect(mini).toBeVisible()

  await page.goForward()
  expect(new URL(page.url()).pathname).toBe(pin)
  await expect(mini).toHaveCount(0)
  await expect(page.getByTestId('game-player')).toBeVisible()
  await expect(page).toHaveTitle('Moon Star · Iris Games')
  expect(cdnRequests.length).toBe(cdnAfterLaunch)

  // Back again -> test Mute toggle & click-to-expand on the corner preview.
  await page.goBack()
  await expect(mini).toBeVisible()
  await mini.getByRole('button', { name: 'Mute Moon Star' }).click()
  await expect(mini.getByRole('button', { name: 'Unmute Moon Star' })).toBeVisible()
  await mini.getByRole('button', { name: 'Return to Moon Star' }).click()
  expect(new URL(page.url()).pathname).toBe(pin)
  await expect(mini).toHaveCount(0)

  // Back again -> Close mini-player completely unmounts the game and terminates its worker.
  await page.goBack()
  await expect(mini).toBeVisible()
  await mini.getByRole('button', { name: 'Close Moon Star' }).click()
  await expect(mini).toHaveCount(0)
  await expect(page.locator('canvas[data-sandbox]')).toHaveCount(0)
  await expect.poll(() => page.workers().length).toBe(0)
})

test('back nav keeps wasm-v1 sandbox worker live in the corner and terminates cleanly on close', async ({
  page,
}) => {
  const orbit = await buildPublishedWasmGame({
    name: 'orbit-arena',
    title: 'Orbit Arena',
    description: 'Test sandbox mini-player',
    memoryMiB: 512,
  })
  await mountRelayGames(page, [orbit])
  const listing = orbit.listingPath
  const pin = orbit.playPath

  await page.goto('/?games')
  await page.getByRole('link', { name: 'Orbit Arena', exact: true }).click()
  await expect(page).toHaveURL(new RegExp(listing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'))
  await page.getByRole('button', { name: 'Play Orbit Arena' }).click()

  const canvas = page.locator('canvas[data-sandbox]')
  await expect(canvas).toHaveAttribute('data-state', 'ready')
  expect(new URL(page.url()).pathname).toBe(pin)
  expect(page.workers()).toHaveLength(1)

  // Browser Back docks the live wasm-v1 sandbox in the corner while frames keep advancing.
  await page.goBack()
  await expect(page).toHaveURL(new RegExp(listing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'))
  const mini = page.getByTestId('mini-player')
  await expect(mini).toBeVisible()
  await expect(mini).toContainText('Orbit Arena')
  expect(page.workers()).toHaveLength(1)

  const framesBefore = Number((await canvas.getAttribute('data-frames')) || '0')
  await expect
    .poll(async () => Number((await canvas.getAttribute('data-frames')) || '0'))
    .toBeGreaterThan(framesBefore)

  // The docked solo player should still animate without rendering at the
  // display's full rate. Count frames in the page to exclude test-driver delay.
  const rate = await canvas.evaluate(async (element) => {
    const frames = () => Number(element.getAttribute('data-frames'))
    const before = frames()
    const begin = performance.now()
    await new Promise<void>((resolve) => {
      const sample = () => performance.now() - begin >= 900 ? resolve() : requestAnimationFrame(sample)
      requestAnimationFrame(sample)
    })
    return ((frames() - before) * 1000) / (performance.now() - begin)
  })
  expect(rate).toBeGreaterThan(0)
  expect(rate).toBeLessThanOrEqual(24)

  // Closing the corner mini-player terminates the sandbox worker cleanly.
  await mini.getByRole('button', { name: 'Close Orbit Arena' }).click()
  await expect(mini).toHaveCount(0)
  await expect.poll(() => page.workers().length).toBe(0)
})

test('switching games, local folder history, and mobile viewport layout work cleanly with corner mini-player', async ({
  page,
}) => {
  const orbit = await buildPublishedWasmGame({
    name: 'orbit-arena',
    title: 'Orbit Arena',
    description: 'Test sandbox switching',
  })
  const starDash = await buildPublishedWasmGame({
    name: 'star-dash',
    title: 'Star Dash',
    description: 'Second wasm-v1 game',
  })
  await mountRelayGames(page, [orbit, starDash])

  const localDir = mkdtempSync(join(tmpdir(), 'iris-hist-local-'))
  try {
    const localFiles = makeWasmFiles({ title: 'Local Dash', objective: 'Local folder game.' })
    writeFileSync(join(localDir, 'game.json'), localFiles['game.json'])
    writeFileSync(join(localDir, 'game.wasm'), localFiles['game.wasm'])

    // Open Orbit Arena from Store -> Shift+Tab -> Games link back to Store -> docks in corner.
    await page.goto('/')
    await page.getByRole('link', { name: 'Orbit Arena', exact: true }).click()
    await page.getByRole('button', { name: 'Play Orbit Arena' }).click()
    await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
    expect(new URL(page.url()).pathname).toBe(orbit.playPath)

    await page.keyboard.press('Shift+Tab')
    await page.getByRole('link', { name: 'Games', exact: true }).click()
    await expect(page).toHaveURL(/\/$/)
    await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
    const mini = page.getByTestId('mini-player')
    await expect(mini).toBeVisible()
    await expect(mini).toContainText('Orbit Arena')

    // Settings navigation keeps mini-player alive; mobile 320px/360px has zero horizontal overflow.
    await page.getByRole('link', { name: 'Settings', exact: true }).click()
    await expect(page).toHaveURL(/\/#\/settings$/)
    await expect(mini).toBeVisible()
    for (const width of [320, 360]) {
      await page.setViewportSize({ width, height: 680 })
      expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
    }
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goBack()
    await expect(page).toHaveURL(/\/$/)
    await expect(mini).toBeVisible()

    // Launching a DIFFERENT game (Star Dash) replaces the minimized Orbit Arena cleanly.
    await page.getByRole('link', { name: 'Star Dash', exact: true }).click()
    await page.getByRole('button', { name: 'Play Star Dash' }).click()
    await expect(page).toHaveTitle('Star Dash · Iris Games')
    await expect(page.getByTestId('game-player').locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
    expect(new URL(page.url()).pathname).toBe(starDash.playPath)
    await expect(mini).toHaveCount(0)

    // Shift+Tab -> Games docks Star Dash; closing preview unmounts cleanly.
    await page.keyboard.press('Shift+Tab')
    await page.getByRole('link', { name: 'Games', exact: true }).click()
    await expect(page).toHaveURL(/\/$/)
    await expect(mini).toBeVisible()
    await expect(mini).toContainText('Star Dash')
    await mini.getByRole('button', { name: 'Close Star Dash' }).click()
    await expect(mini).toHaveCount(0)

    // Local folder game supports Back -> mini-player -> Forward -> fullscreen via history.state.
    await page.locator('input[webkitdirectory]').setInputFiles(localDir)
    await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
    await page.goBack()
    await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
    await expect(mini).toBeVisible()
    await page.goForward()
    await expect(mini).toHaveCount(0)
    await expect(page.getByTestId('game-player')).toBeVisible()
  } finally {
    rmSync(localDir, { recursive: true, force: true })
  }
})

test('back/forward preserves store content without reloading and restores exact scroll positions both ways', async ({
  page,
}) => {
  await page.setViewportSize({ width: 960, height: 520 })
  const games: PublishedWasmGame[] = []
  for (let i = 1; i <= 12; i++) {
    games.push(
      await buildPublishedWasmGame({
        name: `scroll-game-${i}`,
        title: `Scroll Game ${i}`,
        description: `Long catalog item ${i} with enough copy to make the listing and store pages cleanly scrollable across desktop viewports.`,
      }),
    )
  }
  await seedPublicGraphAuthors(page, games.map((g) => g.author))
  let catalogReqs = 0
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter.kinds?.includes(32267)) {
        if (!filter['#d']) catalogReqs++
        for (const g of games) {
          if (filter['#d'] && !filter['#d'].includes(g.name)) continue
          if (filter.authors && !filter.authors.includes(g.author)) continue
          ws.send(JSON.stringify(['EVENT', id, g.listingEvent]))
        }
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })

  await page.goto('/')
  await expect(page.locator('article a.tile')).toHaveCount(12)
  const targetCard = page.locator('article a.tile').last()
  const targetTitle = (await targetCard.getAttribute('aria-label')) || ''
  expect(targetTitle).toBeTruthy()
  const reqsAfterLoad = catalogReqs

  // Install a LayoutShift PerformanceObserver to detect any unexpected CLS on Back/Forward.
  await page.evaluate(() => {
    const w = window as unknown as { __cls: number; __clsObs?: PerformanceObserver }
    w.__cls = 0
    w.__clsObs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as Array<{ value?: number; hadRecentInput?: boolean }>) {
        if (!entry.hadRecentInput && typeof entry.value === 'number') {
          w.__cls += entry.value
        }
      }
    })
    w.__clsObs.observe({ type: 'layout-shift', buffered: false })
  })

  // Scroll down to the bottom Store card and record exact position + element screen Y right before clicking.
  await targetCard.scrollIntoViewIfNeeded()
  await page.waitForTimeout(80)
  const storeScroll = await page.evaluate(() => Math.round(window.scrollY))
  const cardTopBefore = await targetCard.evaluate((el) => el.getBoundingClientRect().top)
  expect(storeScroll).toBeGreaterThan(200)

  // Open listing -> starts at top (0).
  await targetCard.click()
  await expect(page.getByRole('heading', { name: targetTitle })).toBeVisible()
  await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBe(0)

  // Scroll down on Listing page too (naturally > 520px tall at this viewport).
  await page.evaluate(() => window.scrollTo(0, 220))
  await page.waitForTimeout(80)
  const listingScroll = await page.evaluate(() => Math.round(window.scrollY))
  expect(listingScroll).toBeGreaterThan(80)

  // Reset CLS right before Back navigation so we measure shift strictly during Back/Forward.
  await page.evaluate(() => {
    ;(window as unknown as { __cls: number }).__cls = 0
  })

  // Browser Back -> Store restores exact scrollY & card viewport Y with ZERO reload and ZERO layout shift.
  await page.goBack()
  await expect(targetCard).toBeVisible()
  await expect
    .poll(() => page.evaluate((expected) => Math.abs(window.scrollY - expected), storeScroll))
    .toBeLessThan(2)
  const cardTopAfterBack = await targetCard.evaluate((el) => el.getBoundingClientRect().top)
  expect(Math.abs(cardTopAfterBack - cardTopBefore)).toBeLessThan(2)
  await page.waitForTimeout(220)
  const cardTopSettled = await targetCard.evaluate((el) => el.getBoundingClientRect().top)
  expect(Math.abs(cardTopSettled - cardTopBefore)).toBeLessThan(2)
  expect(await page.evaluate(() => (window as unknown as { __cls: number }).__cls)).toBeLessThan(0.001)
  expect(catalogReqs).toBe(reqsAfterLoad)

  // Browser Forward -> Listing renders immediately from cache and restores its scrollY with ZERO layout shift.
  await page.goForward()
  await expect(page.getByRole('heading', { name: targetTitle })).toBeVisible()
  await expect
    .poll(() => page.evaluate((expected) => Math.abs(window.scrollY - expected), listingScroll))
    .toBeLessThan(2)
  await page.waitForTimeout(220)
  const listingScrollSettled = await page.evaluate(() => Math.round(window.scrollY))
  expect(Math.abs(listingScrollSettled - listingScroll)).toBeLessThan(2)
  expect(await page.evaluate(() => (window as unknown as { __cls: number }).__cls)).toBeLessThan(0.001)

  // Clicking the Iris Games logo returns home to Store at scroll 0.
  await page.getByRole('link', { name: 'Iris Games', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Iris Games' })).toBeVisible()
  await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBe(0)
})
