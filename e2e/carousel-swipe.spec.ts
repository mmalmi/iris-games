import { expect, test, type Locator, type Page } from '@playwright/test'
import { SESSION_KIND, SESSION_TAG } from '../src/sandbox/lobby'
import { buildPublishedWasmGame, type PublishedWasmGame } from '../tests/wasm-fixture'
import { seedPublicGraphAuthors } from './fixtures/socialGraph'

const svgFor = (color: string, label: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="450"><rect width="800" height="450" fill="${color}"/><text x="400" y="235" text-anchor="middle" fill="#fff" font-size="48" font-family="sans-serif">${label}</text></svg>`

async function mountCarouselGames(page: Page, games: PublishedWasmGame[], shots: string[]) {
  await seedPublicGraphAuthors(page, games.map((g) => g.author))
  const requests: string[] = []
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter.kinds?.[0] === 32267) {
        for (const g of games) ws.send(JSON.stringify(['EVENT', id, g.listingEvent]))
      } else if (filter.kinds?.[0] === SESSION_KIND && filter['#t']?.[0] === SESSION_TAG) {
        // No sessions needed.
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })

  const colors = ['#1e3a8a', '#0f766e', '#7c2d12', '#6b21a8']
  await page.route(/^https:/, async (route) => {
    const url = route.request().url()
    requests.push(url)
    if (url.startsWith('https://imgproxy.iris.to/')) {
      const encoded = url.split('/').at(-1) ?? ''
      const decoded = Buffer.from(encoded, 'base64url').toString('utf8')
      const idx = Math.max(0, shots.indexOf(decoded))
      return route.fulfill({
        contentType: 'image/svg+xml',
        headers: { 'cache-control': 'public, max-age=31536000, immutable' },
        body: svgFor(colors[idx % colors.length], `Shot ${idx + 1}`),
      })
    }
    const hex = url.match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    if (hex) {
      for (const g of games) {
        const bytes = await g.getBlock(hex)
        if (bytes) {
          return route.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
        }
      }
    }
    return route.abort()
  })

  return { requests }
}

async function mouseDrag(page: Page, locator: Locator, deltaX: number, deltaY = 0, steps = 8) {
  await locator.scrollIntoViewIfNeeded()
  const box = (await locator.boundingBox())!
  const startX = box.x + box.width * 0.65
  const startY = box.y + box.height * 0.5
  await page.mouse.move(startX, startY)
  await page.mouse.down()
  await page.mouse.move(startX + deltaX, startY + deltaY, { steps })
  await page.mouse.up()
}

async function dispatchTouchSwipe(locator: Locator, deltaX: number, deltaY = 0) {
  await locator.scrollIntoViewIfNeeded()
  const box = (await locator.boundingBox())!
  const startX = Math.round(box.x + box.width * 0.6)
  const startY = Math.round(box.y + box.height * 0.5)
  const base = { pointerId: 7, pointerType: 'touch', isPrimary: true, button: 0 }
  await locator.dispatchEvent('pointerdown', { ...base, clientX: startX, clientY: startY })
  await locator.dispatchEvent('pointermove', {
    ...base,
    clientX: startX + Math.round(deltaX * 0.35),
    clientY: startY + Math.round(deltaY * 0.35),
  })
  await locator.dispatchEvent('pointermove', { ...base, clientX: startX + deltaX, clientY: startY + deltaY })
  await locator.dispatchEvent('pointerup', { ...base, clientX: startX + deltaX, clientY: startY + deltaY })
}

test('featured hero cards support mouse drag, touch swipe, click suppression, and seamless 2-card handoff', async ({
  page,
}) => {
  const now = Math.floor(Date.now() / 1000)
  const firstShot = `https://cdn.iris.to/${'bb'.repeat(32)}.png`
  const secondShot = `https://cdn.iris.to/${'aa'.repeat(32)}.png`
  const firstGame = await buildPublishedWasmGame({
    name: 'alpha-orbit',
    title: 'Alpha Orbit',
    description: 'First featured wasm-v1 game.',
    images: [firstShot],
    createdAt: now,
  })
  const secondGame = await buildPublishedWasmGame({
    name: 'swipe-gallery',
    title: 'Swipe Gallery',
    description: 'Gallery swipe and drag test fixture.',
    images: [secondShot],
    createdAt: now - 120,
  })
  await mountCarouselGames(page, [firstGame, secondGame], [firstShot, secondShot])

  await page.goto('/?games')
  const carousel = page.getByTestId('featured-carousel')
  const active = page.getByTestId('featured-carousel-active')
  const play = page.getByRole('link', { name: 'Play featured game' })

  await expect(active.getByRole('heading', { level: 2 })).toHaveText('Alpha Orbit')
  await expect(play).toHaveAttribute('href', firstGame.unpinnedPlayPath)
  await expect(page.getByRole('button', { name: 'Feature Swipe Gallery' })).toBeVisible()

  // Ensure all 3 slides (active, prev, next) are decoded before dragging.
  await expect
    .poll(() =>
      carousel.evaluate(
        (node) => [...node.querySelectorAll('img')].filter((img) => img.complete && img.naturalWidth > 0).length,
      ),
    )
    .toBe(3)

  // Drag left from the right side to switch to Swipe Gallery while keeping the incoming <img> mounted.
  const incomingNext = await carousel.evaluateHandle((node) => {
    const center = node.getBoundingClientRect().x + node.clientWidth / 2
    return [...node.querySelectorAll('img')].find((img) => {
      const r = img.getBoundingClientRect()
      return r.x + r.width / 2 - center > node.clientWidth / 2
    })!
  })
  await mouseDrag(page, carousel, -180)
  await expect(active.getByRole('heading', { level: 2 })).toHaveText('Swipe Gallery')
  await expect(play).toHaveAttribute('href', secondGame.unpinnedPlayPath)
  await expect(page.getByRole('button', { name: 'Feature Swipe Gallery' })).toHaveAttribute('aria-pressed', 'true')
  expect(
    await active
      .locator('img')
      .evaluate((img, preview) => img === preview && preview.complete && preview.naturalWidth > 0, incomingNext),
  ).toBe(true)
  await incomingNext.dispose()

  // Dragging starting directly over the Play now CTA switches cards without navigating away.
  const urlBefore = page.url()
  await mouseDrag(page, play, 180)
  await expect(active.getByRole('heading', { level: 2 })).toHaveText('Alpha Orbit')
  await expect(play).toHaveAttribute('href', firstGame.unpinnedPlayPath)
  expect(page.url()).toBe(urlBefore)

  // Short slow drag below threshold snaps back to the current card without switching or navigating.
  const playBox = (await play.boundingBox())!
  await page.mouse.move(playBox.x + playBox.width / 2, playBox.y + playBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(playBox.x + playBox.width / 2 - 20, playBox.y + playBox.height / 2, { steps: 6 })
  await page.waitForTimeout(300)
  await page.mouse.up()
  await expect(active.getByRole('heading', { level: 2 })).toHaveText('Alpha Orbit')
  expect(page.url()).toBe(urlBefore)

  // Clicking Prev/Next buttons changes immediately without transform animation.
  await carousel.evaluate((node) => {
    const events: string[] = []
    ;(window as unknown as { __heroTransitions?: string[] }).__heroTransitions = events
    node.addEventListener('transitionrun', (ev) => {
      if (ev instanceof TransitionEvent && ev.propertyName === 'transform') events.push(ev.propertyName)
    })
  })
  await page.getByRole('button', { name: 'Next featured game' }).click()
  await expect(active.getByRole('heading', { level: 2 })).toHaveText('Swipe Gallery')
  expect(await page.evaluate(() => (window as unknown as { __heroTransitions?: string[] }).__heroTransitions)).toEqual(
    [],
  )

  // Arrow keys navigate when focus is inside the featured carousel.
  await page.keyboard.press('ArrowLeft')
  await expect(active.getByRole('heading', { level: 2 })).toHaveText('Alpha Orbit')

  // Clicking the featured card (background or title) opens the game's listing page,
  // while Invite stays on the store and opens the invite dialog.
  await page.getByRole('button', { name: 'Invite to play' }).click()
  await expect(page.getByLabel('Invite link')).toBeVisible()
  expect(new URL(page.url()).hash).toBe('')
  await page.keyboard.press('Escape')
  await expect(page.getByLabel('Invite link')).toHaveCount(0)

  const activeBox = (await active.boundingBox())!
  await page.mouse.click(activeBox.x + activeBox.width * 0.72, activeBox.y + activeBox.height * 0.4)
  await expect(page).toHaveURL(/\/npub1[a-z0-9]{58}\/alpha-orbit$/)
  await expect(page.locator('canvas[data-sandbox]')).toHaveCount(0)
  await page.goBack()
  await expect(active.getByRole('heading', { level: 2 })).toHaveText('Alpha Orbit')

  // Clicking directly on the featured heading coordinates also opens the game's listing page.
  const headingBox = (await active.getByRole('heading', { level: 2 }).boundingBox())!
  await page.mouse.click(headingBox.x + headingBox.width / 2, headingBox.y + headingBox.height / 2)
  await expect(page).toHaveURL(/\/npub1[a-z0-9]{58}\/alpha-orbit$/)
  await page.goBack()
  await expect(active.getByRole('heading', { level: 2 })).toHaveText('Alpha Orbit')

  // Mobile touch viewport: horizontal touch swipe advances, vertical touch gesture does not, zero overflow.
  await page.setViewportSize({ width: 375, height: 667 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
  await dispatchTouchSwipe(carousel, 10, -140)
  await expect(active.getByRole('heading', { level: 2 })).toHaveText('Alpha Orbit')
  await dispatchTouchSwipe(carousel, -130, 6)
  await expect(active.getByRole('heading', { level: 2 })).toHaveText('Swipe Gallery')
  await dispatchTouchSwipe(carousel, 130, -4)
  await expect(active.getByRole('heading', { level: 2 })).toHaveText('Alpha Orbit')
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)

  // Tapping the featured card on mobile also opens the game's listing page.
  const mobileBox = (await active.boundingBox())!
  await page.mouse.click(mobileBox.x + mobileBox.width * 0.5, mobileBox.y + mobileBox.height * 0.25)
  await expect(page).toHaveURL(/\/npub1[a-z0-9]{58}\/alpha-orbit$/)
  await page.goBack()
  await expect(active.getByRole('heading', { level: 2 })).toHaveText('Alpha Orbit')

  // Clicking Play now on a discovered featured card launches the game directly (not its listing page).
  await page.getByRole('button', { name: 'Feature Swipe Gallery' }).click()
  await expect(active.getByRole('heading', { level: 2 })).toHaveText('Swipe Gallery')
  await play.click()
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
  expect(new URL(page.url()).pathname).toBe(secondGame.playPath)
  await page.goBack()
  await expect(page.getByTestId('mini-player')).toContainText('Swipe Gallery')
})

test('listing screenshots strip drags cleanly and lightbox supports mouse drag and touch swipe with preloaded handoff', async ({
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
  const galleryGame = await buildPublishedWasmGame({
    name: 'swipe-gallery',
    title: 'Swipe Gallery',
    description: 'Gallery swipe and drag test fixture.',
    images: shots,
  })
  const { requests } = await mountCarouselGames(page, [galleryGame], shots)
  const lightboxRequestsFor = (idx: number) =>
    requests.filter((u) => u.includes('/rs:fit:1280:720/') && u.endsWith('/' + encodedShots[idx]))

  await page.goto('/?games')
  await page.getByRole('link', { name: 'Swipe Gallery', exact: true }).click()
  await expect(page).toHaveURL(/\/npub1[a-z0-9]{58}\/swipe-gallery$/)

  const strip = page.getByTestId('screenshots-strip')
  await expect(strip).toBeVisible()
  await expect(strip).toHaveAttribute('data-scrollable', 'true')

  // Mouse dragging the screenshot strip scrolls horizontally and suppresses opening the lightbox.
  const scrollBefore = await strip.evaluate((el) => el.scrollLeft)
  await mouseDrag(page, strip, -240)
  const scrollAfterDrag = await strip.evaluate((el) => el.scrollLeft)
  expect(scrollAfterDrag).toBeGreaterThan(scrollBefore + 100)
  await expect(page.getByRole('dialog', { name: 'Screenshot preview' })).toHaveCount(0)

  // Header scroll buttons also scroll back cleanly.
  await page.getByRole('button', { name: 'Scroll screenshots left' }).click()
  await expect.poll(() => strip.evaluate((el) => el.scrollLeft)).toBeLessThan(scrollAfterDrag)

  // Clicking a screenshot without dragging opens the lightbox.
  await page.getByRole('button', { name: 'View Swipe Gallery screenshot 1' }).click()
  const dialog = page.getByRole('dialog', { name: 'Screenshot preview' })
  const stage = page.getByTestId('screenshot-carousel')
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('1 / 4')

  await expect
    .poll(() =>
      stage.evaluate(
        (node) => [...node.querySelectorAll('img')].filter((img) => img.complete && img.naturalWidth > 0).length,
      ),
    )
    .toBe(3)
  expect(lightboxRequestsFor(2)).toHaveLength(0)

  // Mouse drag left advances 1/4 -> 2/4, reusing the preloaded incoming DOM image with no new network fetch.
  const shot1CountBefore = lightboxRequestsFor(1).length
  const incomingShot1 = await stage.evaluateHandle((node) => {
    const center = node.getBoundingClientRect().x + node.clientWidth / 2
    return [...node.querySelectorAll('img')].find((img) => {
      const r = img.getBoundingClientRect()
      return r.x + r.width / 2 - center > node.clientWidth / 2
    })!
  })
  await mouseDrag(page, stage, -220)
  await expect(dialog).toContainText('2 / 4')
  await expect(dialog.locator('img.lightbox-img')).toHaveAttribute('src', new RegExp(`${encodedShots[1]}$`))
  expect(
    await dialog
      .locator('img.lightbox-img')
      .evaluate((img, preview) => img === preview && preview.complete && preview.naturalWidth > 0, incomingShot1),
  ).toBe(true)
  await incomingShot1.dispose()
  expect(lightboxRequestsFor(1).length).toBe(shot1CountBefore)

  // Releasing a drag out over the dark backdrop still switches slides and does NOT close the lightbox.
  const stageBox = (await stage.boundingBox())!
  await page.mouse.move(stageBox.x + stageBox.width * 0.5, stageBox.y + stageBox.height * 0.5)
  await page.mouse.down()
  await page.mouse.move(10, 10, { steps: 8 })
  await page.mouse.up()
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('3 / 4')

  // Dragging right steps back to 2/4, then mobile touch swipe wraps and keeps zero overflow.
  await mouseDrag(page, stage, 220)
  await expect(dialog).toContainText('2 / 4')

  await page.setViewportSize({ width: 375, height: 667 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
  await dispatchTouchSwipe(stage, 12, -130)
  await expect(dialog).toContainText('2 / 4')
  await dispatchTouchSwipe(stage, 140, 4)
  await expect(dialog).toContainText('1 / 4')
  await dispatchTouchSwipe(stage, 140, 2)
  await expect(dialog).toContainText('4 / 4')
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)

  // Plain click on backdrop outside frame still closes the lightbox.
  await page.mouse.click(8, 8)
  await expect(dialog).toHaveCount(0)
})
