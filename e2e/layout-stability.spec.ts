import { expect, test } from '@playwright/test'
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
import { buildSessionEvent, SESSION_TAG, sessionGameKeyFromSearch } from '../src/sandbox/lobby'
import { buildPublishedWasmGame } from '../tests/wasm-fixture'
import { seedPublicGraphAuthors } from './fixtures/socialGraph'

test('store header and modals stay anchored without layout shifts while async chunks and relay data load', async ({
  page,
}) => {
  const now = Math.floor(Date.now() / 1000)
  const key = generateSecretKey()
  const starCatch = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Catch stars.',
    createdAt: now,
  })
  await seedPublicGraphAuthors(page, [starCatch.author])
  const gameQuery = starCatch.legacyPlayPath.slice(1)
  const sessionEvent = finalizeEvent(
    buildSessionEvent({
      gameKey: sessionGameKeyFromSearch(gameQuery)!,
      gameQuery,
      title: 'Star Room 1',
      peer: '02' + '1'.repeat(64),
      secret: 'a'.repeat(48),
      access: 'open',
      anonymous: true,
      players: 1,
      maxPlayers: 4,
      startedAt: now,
      nowSec: now,
    }),
    key,
  )

  // Delay lazy chunks and relay responses to reproduce real-world async loading.
  await page.route('**/assets/*.js', async (route) => {
    await new Promise((r) => setTimeout(r, 80))
    await route.continue()
  })
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      setTimeout(() => {
        try {
          if (filter?.kinds?.includes(32267)) {
            ws.send(JSON.stringify(['EVENT', id, starCatch.listingEvent]))
          }
          if (filter?.['#t']?.includes(SESSION_TAG)) {
            ws.send(JSON.stringify(['EVENT', id, sessionEvent]))
          }
          ws.send(JSON.stringify(['EOSE', id]))
        } catch {
          /* Socket closed. */
        }
      }, 150)
    })
  })

  await page.goto('/?games')
  const liveBtn = page.getByRole('button', { name: 'Live streams' })
  const addBtn = page.getByRole('link', { name: 'Add game' })
  await expect(liveBtn).toBeVisible()

  const liveBefore = (await liveBtn.boundingBox())!
  const addBefore = (await addBtn.boundingBox())!

  // Wait for Open sessions badge to stream in and confirm sibling nav buttons did not shift.
  const sessionsBtn = page.getByRole('navigation').getByRole('button', { name: 'Open sessions' })
  await expect(sessionsBtn).toContainText('1')
  const liveAfter = (await liveBtn.boundingBox())!
  const addAfter = (await addBtn.boundingBox())!
  expect(Math.abs(liveAfter.x - liveBefore.x)).toBeLessThanOrEqual(1)
  expect(Math.abs(addAfter.x - addBefore.x)).toBeLessThanOrEqual(1)

  async function expectStableDialogTop(openFn: () => Promise<void>, afterFn?: () => Promise<void>) {
    await page.evaluate(() => {
      const win = window as unknown as { __dlgTops?: number[]; __dlgTimer?: number }
      win.__dlgTops = []
      const record = () => {
        const d = document.querySelector('dialog[open]')
        if (!d) return
        const top = Math.round(d.getBoundingClientRect().top)
        if (win.__dlgTops!.at(-1) !== top) win.__dlgTops!.push(top)
      }
      win.__dlgTimer = window.setInterval(record, 16)
    })
    await openFn()
    await expect(page.locator('dialog[open]')).toBeVisible()
    await page.waitForTimeout(350)
    if (afterFn) {
      await afterFn()
      await page.waitForTimeout(250)
    }
    const tops = await page.evaluate(() => {
      const win = window as unknown as { __dlgTops?: number[]; __dlgTimer?: number }
      window.clearInterval(win.__dlgTimer)
      return win.__dlgTops ?? []
    })
    expect(tops.length).toBeGreaterThan(0)
    expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(1)
    await page.keyboard.press('Escape')
    await expect(page.locator('dialog[open]')).toHaveCount(0)
  }

  // Community Friends + tab switches, Sign in, Open sessions, Live streams, and Profile Card
  // must all keep a fixed top edge while async chunks/data load or tabs switch.
  await expectStableDialogTop(() => page.getByRole('button', { name: 'Sign in' }).click())
  await expectStableDialogTop(
    () => page.getByRole('button', { name: 'Friends' }).click(),
    async () => {
      await page.getByRole('dialog').getByRole('button', { name: /Invite/ }).click()
      await page.getByRole('dialog').getByRole('button', { name: /Friends/ }).click()
    },
  )
  await expectStableDialogTop(
    () => sessionsBtn.click(),
    async () => {
      await expect(page.getByRole('dialog').getByRole('link')).toHaveCount(1)
      await page.getByRole('button', { name: 'Refresh sessions' }).click()
    },
  )
  await expectStableDialogTop(() => liveBtn.click())
  await expect(page.locator(`article [data-publisher="${starCatch.author}"]`).first()).toBeVisible()
  await expectStableDialogTop(() => page.locator(`article [data-publisher="${starCatch.author}"]`).first().click())
})

test('copy buttons retain their width and sibling alignment when clicked', async ({ page }) => {
  const starCatch = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Catch stars.',
  })
  await seedPublicGraphAuthors(page, [starCatch.author])
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter?.kinds?.includes(32267)) ws.send(JSON.stringify(['EVENT', id, starCatch.listingEvent]))
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.addInitScript(() => {
    const writes: string[] = []
    ;(window as unknown as { __copiedTexts?: string[] }).__copiedTexts = writes
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          writes.push(text)
        },
      },
    })
  })

  // /create copy buttons (Copy URL -> Copied, Copy agent prompt -> Prompt copied)
  await page.goto('/create')
  const copyUrlBtn = page.getByRole('button', { name: 'Copy URL' })
  const copyPromptBtn = page.getByRole('button', { name: 'Copy agent prompt' })
  await expect(copyUrlBtn).toBeVisible()
  await expect(copyPromptBtn).toBeVisible()

  const urlBefore = (await copyUrlBtn.boundingBox())!
  const promptBefore = (await copyPromptBtn.boundingBox())!

  await copyUrlBtn.click()
  const copiedUrlBtn = page.getByRole('button', { name: 'Copied' })
  await expect(copiedUrlBtn).toBeVisible()
  const urlAfter = (await copiedUrlBtn.boundingBox())!
  const promptAfterUrlClick = (await copyPromptBtn.boundingBox())!
  expect(Math.abs(urlAfter.width - urlBefore.width)).toBeLessThanOrEqual(0.5)
  expect(Math.abs(urlAfter.height - urlBefore.height)).toBeLessThanOrEqual(0.5)
  expect(Math.abs(promptAfterUrlClick.x - promptBefore.x)).toBeLessThanOrEqual(0.5)

  await copyPromptBtn.click()
  const copiedPromptBtn = page.getByRole('button', { name: 'Prompt copied' })
  await expect(copiedPromptBtn).toBeVisible()
  const promptAfter = (await copiedPromptBtn.boundingBox())!
  const urlAfterPromptClick = (await page.getByRole('button', { name: 'Copy URL' }).boundingBox())!
  expect(Math.abs(promptAfter.width - promptBefore.width)).toBeLessThanOrEqual(0.5)
  expect(Math.abs(promptAfter.height - promptBefore.height)).toBeLessThanOrEqual(0.5)
  expect(Math.abs(urlAfterPromptClick.x - urlBefore.x)).toBeLessThanOrEqual(0.5)
  expect(
    await page.evaluate(() => (window as unknown as { __copiedTexts?: string[] }).__copiedTexts ?? []),
  ).toHaveLength(2)

  // Game listing copy buttons (Copy listing link -> Listing link copied, Copy direct play URL -> Direct play URL copied)
  await page.goto(`/?listing=${starCatch.npub}/${starCatch.name}`)
  const copyListingBtn = page.getByRole('button', { name: 'Copy listing link' })
  const copyPlayBtn = page.getByRole('button', { name: 'Copy direct play URL' })
  await expect(copyListingBtn).toBeVisible()
  await expect(copyPlayBtn).toBeVisible()

  const listingBefore = (await copyListingBtn.boundingBox())!
  const playBefore = (await copyPlayBtn.boundingBox())!

  await copyListingBtn.click()
  const copiedListingBtn = page.getByRole('button', { name: 'Listing link copied' })
  await expect(copiedListingBtn).toBeVisible()
  const listingAfter = (await copiedListingBtn.boundingBox())!
  const playAfterListingClick = (await copyPlayBtn.boundingBox())!
  expect(Math.abs(listingAfter.width - listingBefore.width)).toBeLessThanOrEqual(0.5)
  expect(Math.abs(listingAfter.height - listingBefore.height)).toBeLessThanOrEqual(0.5)
  expect(Math.abs(playAfterListingClick.x - playBefore.x)).toBeLessThanOrEqual(0.5)

  await copyPlayBtn.click()
  const copiedPlayBtn = page.getByRole('button', { name: 'Direct play URL copied' })
  await expect(copiedPlayBtn).toBeVisible()
  const playAfter = (await copiedPlayBtn.boundingBox())!
  const listingAfterPlayClick = (await page.getByRole('button', { name: 'Copy listing link' }).boundingBox())!
  expect(Math.abs(playAfter.width - playBefore.width)).toBeLessThanOrEqual(0.5)
  expect(Math.abs(playAfter.height - playBefore.height)).toBeLessThanOrEqual(0.5)
  expect(Math.abs(listingAfterPlayClick.x - listingBefore.x)).toBeLessThanOrEqual(0.5)
  expect(
    await page.evaluate(() => (window as unknown as { __copiedTexts?: string[] }).__copiedTexts ?? []),
  ).toHaveLength(2)

  // Invite modal copy button (Copy invite -> Copied)
  await page.getByRole('button', { name: 'Friends' }).click()
  const dlg = page.getByRole('dialog')
  await dlg.getByRole('button', { name: /Invite/ }).click()
  const copyInviteBtn = dlg.getByRole('button', { name: 'Copy invite' })
  await expect(copyInviteBtn).toBeVisible()
  const inviteBefore = (await copyInviteBtn.boundingBox())!
  await copyInviteBtn.click()
  const copiedInviteBtn = dlg.getByRole('button', { name: 'Copied' })
  await expect(copiedInviteBtn).toBeVisible()
  const inviteAfter = (await copiedInviteBtn.boundingBox())!
  expect(Math.abs(inviteAfter.width - inviteBefore.width)).toBeLessThanOrEqual(0.5)
  expect(Math.abs(inviteAfter.height - inviteBefore.height)).toBeLessThanOrEqual(0.5)
})

test('/create mounts directly into the full guide without flashing static fallback or blank loading shell', async ({
  page,
  browser,
  baseURL,
}) => {
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id] = JSON.parse(String(raw))
      if (type === 'REQ') ws.send(JSON.stringify(['EOSE', id]))
    })
  })
  // Delay JS assets to expose any pre-hydration static flash or post-header lazy loading flash.
  await page.route('**/assets/*.js', async (route) => {
    await new Promise((r) => setTimeout(r, 120))
    await route.continue()
  })

  await page.goto('/create', { waitUntil: 'domcontentloaded' })
  // Before JS mounts, static fallback must be collapsed/hidden for scripted browsers.
  const preMount = await page.evaluate(() => {
    const el = document.querySelector('.static-create')
    if (!el) return null
    const cs = getComputedStyle(el)
    return { opacity: cs.opacity, height: el.getBoundingClientRect().height }
  })
  if (preMount) {
    expect(preMount.opacity).toBe('0')
    expect(preMount.height).toBe(0)
  }

  // The moment header mounts, CreateGame must already be mounted with zero .view-loading flash.
  await page.waitForSelector('header')
  const firstMount = await page.evaluate(() => ({
    hasHeader: Boolean(document.querySelector('header')),
    hasCreateRoot: Boolean(document.querySelector('.create-root')),
    hasLoading: Boolean(document.querySelector('.view-loading')),
  }))
  expect(firstMount).toEqual({ hasHeader: true, hasCreateRoot: true, hasLoading: false })

  // Non-JS clients still see the full static guide immediately.
  const noJsCtx = await browser.newContext({ javaScriptEnabled: false })
  try {
    const noJsPage = await noJsCtx.newPage()
    await noJsPage.goto(baseURL + '/create')
    const staticBox = await noJsPage.locator('.static-create').boundingBox()
    expect(staticBox?.height ?? 0).toBeGreaterThan(200)
    await expect(noJsPage.locator('.static-create h1')).toContainText('Create and publish a game on Iris Games')
  } finally {
    await noJsCtx.close()
  }
})
