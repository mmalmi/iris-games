import { readFile } from 'node:fs/promises'
import { expect, test, type Page } from '@playwright/test'
import { loadSharedLoginBundle } from './fixtures/sharedLoginBundle'
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type Event } from 'nostr-tools/pure'
import { npubEncode } from 'nostr-tools/nip19'
import { listingPath, profilePath } from '../src/haps-address'
import { buildSessionEvent, SESSION_TAG, sessionGameKeyFromSearch } from '../src/sandbox/lobby'
import { buildPublishedWasmGame } from '../tests/wasm-fixture'
import { seedPublicGraphAuthors } from './fixtures/socialGraph'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

async function installClsObserver(page: Page) {
  await page.addInitScript(() => {
    const entries: Array<{ value: number; hadRecentInput: boolean }> = []
    ;(window as unknown as { __clsEntries?: typeof entries }).__clsEntries = entries
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as Array<PerformanceEntry & { value?: number; hadRecentInput?: boolean }>) {
        entries.push({ value: entry.value ?? 0, hadRecentInput: Boolean(entry.hadRecentInput) })
      }
    }).observe({ type: 'layout-shift', buffered: true })
  })
}

async function unexpectedCls(page: Page): Promise<number> {
  return page.evaluate(() => {
    const entries = (window as unknown as { __clsEntries?: Array<{ value: number; hadRecentInput: boolean }> })
      .__clsEntries ?? []
    return entries.filter((e) => !e.hadRecentInput).reduce((sum, e) => sum + e.value, 0)
  })
}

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

  const example = await page.locator('.example blockquote').innerText()
  await page.getByRole('button', { name: 'Copy example' }).click()
  await expect(page.getByRole('button', { name: 'Example copied' })).toBeVisible()
  expect(await page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts.at(-1))).toBe(example)
  await expect(page.getByRole('link', { name: 'Try Iris Worlds' })).toHaveAttribute('href', /^\/npub1[a-z0-9]+\/iris-worlds$/)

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

  // Game listing Favorite/Favorited toggle retains width and Invite alignment.
  const favoriteBtn = page.getByRole('button', { name: 'Favorite', exact: true })
  const inviteBtn = page.getByRole('button', { name: 'Invite', exact: true })
  await expect(favoriteBtn).toBeVisible()
  await expect(inviteBtn).toBeVisible()
  const favBefore = (await favoriteBtn.boundingBox())!
  const inviteListingBefore = (await inviteBtn.boundingBox())!
  await favoriteBtn.click()
  const favoritedBtn = page.getByRole('button', { name: 'Favorited', exact: true })
  await expect(favoritedBtn).toBeVisible()
  const favAfter = (await favoritedBtn.boundingBox())!
  const inviteListingAfter = (await inviteBtn.boundingBox())!
  expect(Math.abs(favAfter.width - favBefore.width)).toBeLessThanOrEqual(0.5)
  expect(Math.abs(inviteListingAfter.x - inviteListingBefore.x)).toBeLessThanOrEqual(0.5)

  // Profile page Copy profile link button retains width when clicked.
  await page.goto(profilePath({ author: starCatch.author }))
  const copyProfileBtn = page.getByRole('button', { name: 'Copy profile link' })
  await expect(copyProfileBtn).toBeVisible()
  const profileCopyBefore = (await copyProfileBtn.boundingBox())!
  await copyProfileBtn.click()
  const copiedProfileBtn = page.getByRole('button', { name: 'Link copied' })
  await expect(copiedProfileBtn).toBeVisible()
  const profileCopyAfter = (await copiedProfileBtn.boundingBox())!
  expect(Math.abs(profileCopyAfter.width - profileCopyBefore.width)).toBeLessThanOrEqual(0.5)
  expect(Math.abs(profileCopyAfter.height - profileCopyBefore.height)).toBeLessThanOrEqual(0.5)

  // Settings Reset taste & Clear cache buttons retain width when clicked.
  await page.goto('/#/settings')
  const resetTasteBtn = page.getByRole('button', { name: 'Reset taste', exact: true })
  const clearCacheBtn = page.getByRole('button', { name: 'Clear cache', exact: true })
  await expect(resetTasteBtn).toBeVisible()
  await expect(clearCacheBtn).toBeVisible()
  const resetBefore = (await resetTasteBtn.boundingBox())!
  const clearBefore = (await clearCacheBtn.boundingBox())!
  await resetTasteBtn.click()
  const resetAfter = (await page.getByRole('button', { name: 'Taste reset', exact: true }).boundingBox())!
  expect(Math.abs(resetAfter.width - resetBefore.width)).toBeLessThanOrEqual(0.5)
  await clearCacheBtn.click()
  const clearAfter = (await page.getByRole('button', { name: 'Cache cleared', exact: true }).boundingBox())!
  expect(Math.abs(clearAfter.width - clearBefore.width)).toBeLessThanOrEqual(0.5)

  // Invite modal copy button (Copy invite -> Copied)
  await page.getByRole('button', { name: 'Friends', exact: true }).click()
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

test('store, listing, profile, and settings avoid layout shifts across desktop and mobile as async data loads', async ({
  browser,
  baseURL,
}) => {
  const now = Math.floor(Date.now() / 1000)
  const authorSk = generateSecretKey()
  const authorPk = getPublicKey(authorSk)
  const viewerPk = getPublicKey(generateSecretKey())
  const heroShot = `https://cdn.iris.to/${'ab'.repeat(32)}.png`
  const avatarPic = `https://cdn.iris.to/${'cd'.repeat(32)}.png`
  const starCatch = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Catch stars across galaxies in multiplayer.',
    createdAt: now,
    images: [heroShot],
    key: authorSk,
  })
  const profileEvent = finalizeEvent(
    {
      kind: 0,
      created_at: now,
      tags: [],
      content: JSON.stringify({
        name: 'Aurora Studio',
        about: 'Building tiny zero-import WebAssembly browser games on Haps.',
        picture: avatarPic,
        lud16: 'aurora@getalby.com',
      }),
    },
    authorSk,
  )
  const gameQuery = starCatch.legacyPlayPath.slice(1)
  const sessionEvent = finalizeEvent(
    buildSessionEvent({
      gameKey: sessionGameKeyFromSearch(gameQuery)!,
      gameQuery,
      title: 'Star Catch',
      peer: '02' + '1'.repeat(64),
      secret: 'a'.repeat(48),
      access: 'open',
      anonymous: false,
      players: 1,
      maxPlayers: 4,
      startedAt: now,
      nowSec: now,
    }),
    authorSk,
  )

  async function openObservedPage(viewport: { width: number; height: number }, signedIn = false) {
    const ctx = await browser.newContext({ viewport })
    const page = await ctx.newPage()
    await installClsObserver(page)
    await seedPublicGraphAuthors(page, [authorPk, viewerPk])
    if (signedIn) {
      await page.addInitScript((pk: string) => {
        localStorage.setItem(
          'iris:shared-login:selection',
          JSON.stringify({ kind: 'local', pubkey: pk, name: 'Test Player' }),
        )
      }, viewerPk)
    }
    await page.route('**imgproxy**', async (route) => {
      await new Promise((r) => setTimeout(r, 50))
      await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG })
    })
    await page.route('https://cdn.iris.to/**', async (route) => {
      await new Promise((r) => setTimeout(r, 50))
      await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG })
    })
    await page.route('**/assets/*.js', async (route) => {
      await new Promise((r) => setTimeout(r, 40))
      await route.continue()
    })
    await page.routeWebSocket('**/*', (ws) => {
      if (ws.url().includes('/fips')) return ws.close()
      ws.onMessage((raw) => {
        let msg: [string, string, ...Array<Record<string, unknown>>]
        try {
          msg = JSON.parse(String(raw))
        } catch {
          return
        }
        if (msg[0] !== 'REQ') return
        const [, id, ...filters] = msg
        setTimeout(() => {
          try {
            for (const f of filters) {
              const kinds = Array.isArray(f?.kinds) ? (f.kinds as number[]) : []
              const tags = Array.isArray(f?.['#t']) ? (f['#t'] as string[]) : []
              if (kinds.includes(32267)) ws.send(JSON.stringify(['EVENT', id, starCatch.listingEvent]))
              if (kinds.includes(0)) ws.send(JSON.stringify(['EVENT', id, profileEvent]))
              if (tags.some((t) => t === SESSION_TAG || t.startsWith('iris-game:'))) {
                ws.send(JSON.stringify(['EVENT', id, sessionEvent]))
              }
            }
            ws.send(JSON.stringify(['EOSE', id]))
          } catch {
            /* Socket closed. */
          }
        }, 120)
      })
    })
    return { ctx, page }
  }

  for (const viewport of [
    { width: 1170, height: 760 },
    { width: 390, height: 844 },
  ]) {
    // 1. Store cold load: hero placeholder prevents filter bar & grid shift when hero games load.
    {
      const { ctx, page } = await openObservedPage(viewport)
      try {
        await page.goto(baseURL + '/')
        const filter = page.locator('.filter')
        await expect(filter).toBeVisible()
        const filterBefore = (await filter.boundingBox())!
        await expect(page.getByTestId('featured-carousel')).toBeVisible()
        await expect(page.getByRole('navigation').getByRole('button', { name: 'Open sessions' })).toContainText('1')
        const filterAfter = (await filter.boundingBox())!
        expect(Math.abs(filterAfter.y - filterBefore.y)).toBeLessThanOrEqual(1)
        expect(await unexpectedCls(page)).toBeLessThanOrEqual(0.01)
      } finally {
        await ctx.close()
      }
    }

    // 2. GameListing cold load: Tip button and Open sessions arrive without shifting Playtime or Screenshots.
    {
      const { ctx, page } = await openObservedPage(viewport)
      try {
        await page.goto(baseURL + listingPath({ author: authorPk, name: starCatch.name }))
        await expect(page.getByTestId('game-tip-button')).toBeVisible()
        await expect(page.locator('section[aria-label="Open sessions"]')).toContainText('1 / 4 players')
        expect(await unexpectedCls(page)).toBeLessThanOrEqual(0.01)
      } finally {
        await ctx.close()
      }
    }

    // 3. ProfilePage cold load: avatar slot and action buttons stay anchored when profile, picture, and Tip load.
    {
      const { ctx, page } = await openObservedPage(viewport)
      try {
        await page.goto(baseURL + profilePath({ author: authorPk }))
        const avatarWrap = page.locator('.avatar-wrap')
        const actions = page.locator('.profile-hero .actions')
        await expect(avatarWrap).toBeVisible()
        await expect(actions).toBeVisible()
        const avatarBefore = (await avatarWrap.boundingBox())!
        const actionsBefore = (await actions.boundingBox())!
        await expect(page.getByTestId('profile-page-about')).toBeVisible()
        await expect(page.getByTestId('profile-tip-button')).toBeVisible()
        const avatarAfter = (await avatarWrap.boundingBox())!
        const actionsAfter = (await actions.boundingBox())!
        expect(Math.round(avatarBefore.width)).toBe(84)
        expect(Math.round(avatarBefore.height)).toBe(84)
        expect(Math.round(avatarAfter.width)).toBe(84)
        expect(Math.round(avatarAfter.height)).toBe(84)
        expect(Math.abs(actionsAfter.y - actionsBefore.y)).toBeLessThanOrEqual(1)
        expect(Math.abs(actionsAfter.height - actionsBefore.height)).toBeLessThanOrEqual(1)
        expect(await unexpectedCls(page)).toBeLessThanOrEqual(0.03)
      } finally {
        await ctx.close()
      }
    }

    // 4. Settings signed-in load + mouse sensitivity slider drag: zero ProfileEditor jump & zero slider jump.
    {
      const { ctx, page } = await openObservedPage(viewport, true)
      try {
        await page.goto(baseURL + '/#/settings')
        await expect(page.getByTestId('profile-editor')).toBeVisible()
        await page.waitForTimeout(200)
        expect(await unexpectedCls(page)).toBeLessThanOrEqual(0.01)

        const slider = page.getByRole('slider', { name: 'Mouse sensitivity' })
        await slider.scrollIntoViewIfNeeded()
        const sliderBefore = (await slider.boundingBox())!
        await slider.fill('0.7')
        await expect(page.locator('.sens-value')).toHaveText('0.70×')
        const sliderAfter = (await slider.boundingBox())!
        expect(Math.abs(sliderAfter.x - sliderBefore.x)).toBeLessThanOrEqual(0.5)
        expect(Math.abs(sliderAfter.y - sliderBefore.y)).toBeLessThanOrEqual(0.5)
        expect(Math.abs(sliderAfter.width - sliderBefore.width)).toBeLessThanOrEqual(0.5)
      } finally {
        await ctx.close()
      }
    }
  }
})

test('follow, favorite, load friends, and save profile buttons keep fixed geometry across text states', async ({
  browser,
  baseURL,
}) => {
  const gamesOrigin = 'https://games.iris.to'
  const loginOrigin = 'https://login.iris.to'
  const headers = await readFile('dist/_headers', 'utf8')
  const csp = headers.match(/Content-Security-Policy: (.+)/i)?.[1]
  if (!csp) throw new Error('Missing production CSP')
  const kitCode = await loadSharedLoginBundle()
  const bridgeHtml = `<!doctype html><script type="module">
    import { createSharedLoginBridgeHost, createSharedLoginVault } from '/identity.js'
    const vault = createSharedLoginVault({
      readState: async () => JSON.parse(sessionStorage.getItem('test-vault')) || { identities: [] },
      writeState: async value => sessionStorage.setItem('test-vault', JSON.stringify(value)),
    })
    createSharedLoginBridgeHost({ vault, allowedOrigins: ['${gamesOrigin}'] }).start()
  </script>`

  const now = Math.floor(Date.now() / 1000)
  const viewerSk = generateSecretKey()
  const viewerPk = getPublicKey(viewerSk)
  const authorSk = generateSecretKey()
  const authorPk = getPublicKey(authorSk)
  const starCatch = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Catch stars.',
    createdAt: now,
    key: authorSk,
  })
  const authorProfile = finalizeEvent(
    {
      kind: 0,
      created_at: now,
      tags: [],
      content: JSON.stringify({ display_name: 'Aurora Studio', about: 'Arcade builder.' }),
    },
    authorSk,
  )
  const viewerProfile = finalizeEvent(
    {
      kind: 0,
      created_at: now,
      tags: [],
      content: JSON.stringify({ display_name: 'Alice', about: 'Player bio.' }),
    },
    viewerSk,
  )

  const expectSameBox = (
    actual: { x: number; y: number; width: number; height: number },
    expected: { x: number; y: number; width: number; height: number },
  ) => {
    expect(Math.abs(actual.width - expected.width)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(actual.height - expected.height)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(actual.x - expected.x)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(actual.y - expected.y)).toBeLessThanOrEqual(0.5)
  }

  for (const viewport of [
    { width: 1170, height: 760 },
    { width: 390, height: 844 },
  ]) {
    const ctx = await browser.newContext({ viewport, serviceWorkers: 'block' })
    try {
      const page = await ctx.newPage()
      await seedPublicGraphAuthors(page, [viewerPk, authorPk])
      await page.exposeFunction('__signDelayed', async (draft: Parameters<typeof finalizeEvent>[0]) => {
        await new Promise((r) => setTimeout(r, 220))
        return finalizeEvent(draft, viewerSk)
      })
      await page.addInitScript((pubkey: string) => {
        if (location.hostname === 'games.iris.to') {
          Object.assign(window, {
            nostr: {
              getPublicKey: async () => pubkey,
              signEvent: async (draft: unknown) =>
                (window as unknown as { __signDelayed: (d: unknown) => Promise<unknown> }).__signDelayed(draft),
            },
          })
        }
      }, viewerPk)
      await ctx.route('**/*', async (route) => {
        const url = new URL(route.request().url())
        if (url.origin === gamesOrigin) {
          const response = await ctx.request.get(baseURL! + url.pathname + url.search, { maxRedirects: 0 })
          return route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': csp } })
        }
        if (url.href === loginOrigin + '/bridge.html') {
          return route.fulfill({ contentType: 'text/html', body: bridgeHtml })
        }
        if (url.href === loginOrigin + '/identity.js') {
          return route.fulfill({ contentType: 'text/javascript', body: kitCode })
        }
        return route.abort()
      })
      const storedEvents: Event[] = [starCatch.listingEvent, authorProfile, viewerProfile]
      await ctx.routeWebSocket('**/*', (ws) => {
        if (ws.url().includes('/fips')) return ws.close()
        ws.onMessage((raw) => {
          if (typeof raw !== 'string') return
          const [op, a, ...rest] = JSON.parse(raw)
          if (op === 'REQ') {
            const filters = rest as Array<{ kinds?: number[]; authors?: string[] }>
            const delay = filters.some((f) => f.kinds?.includes(3)) ? 260 : 20
            setTimeout(() => {
              try {
                for (const ev of storedEvents) {
                  if (
                    filters.some(
                      (f) =>
                        (!f.kinds || f.kinds.includes(ev.kind)) &&
                        (!f.authors || f.authors.includes(ev.pubkey)),
                    )
                  ) {
                    ws.send(JSON.stringify(['EVENT', a, ev]))
                  }
                }
                ws.send(JSON.stringify(['EOSE', a]))
              } catch {
                /* Socket closed. */
              }
            }, delay)
          } else if (op === 'EVENT') {
            const ev = a as Event
            const ok = verifyEvent(ev)
            if (ok) storedEvents.push(ev)
            setTimeout(() => {
              try {
                ws.send(JSON.stringify(['OK', ev.id, ok, ok ? '' : 'bad sig']))
              } catch {
                /* Socket closed. */
              }
            }, 180)
          }
        })
      })

      await page.goto(gamesOrigin + '/?games')
      await page.getByRole('button', { name: 'Sign in', exact: true }).click()
      await page.getByRole('button', { name: 'Sign in with extension', exact: true }).click()
      await expect(page.getByRole('button', { name: 'Your profile', exact: true })).toBeVisible()

      // 1. ProfileCard modal: Follow -> Updating… -> Following -> Updating… -> Follow
      const publisherTrigger = page.locator(`article [data-publisher="${authorPk}"]`).first()
      await expect(publisherTrigger).toBeVisible()
      await publisherTrigger.click()
      const card = page.getByTestId('profile-card')
      await expect(card).toBeVisible()
      const cardFollow = card.getByTestId('profile-follow')
      const cardMsg = card.getByTestId('profile-message')
      await expect(cardFollow).toHaveText('Follow')
      const cardFollowBefore = (await cardFollow.boundingBox())!
      const cardMsgBefore = (await cardMsg.boundingBox())!

      await cardFollow.click()
      await expect(cardFollow).toHaveText('Updating…')
      expectSameBox((await cardFollow.boundingBox())!, cardFollowBefore)
      expectSameBox((await cardMsg.boundingBox())!, cardMsgBefore)

      await expect(cardFollow).toHaveText('Following', { timeout: 10_000 })
      expectSameBox((await cardFollow.boundingBox())!, cardFollowBefore)
      expectSameBox((await cardMsg.boundingBox())!, cardMsgBefore)

      await cardFollow.click()
      await expect(cardFollow).toHaveText('Follow', { timeout: 10_000 })
      expectSameBox((await cardFollow.boundingBox())!, cardFollowBefore)
      expectSameBox((await cardMsg.boundingBox())!, cardMsgBefore)

      // Verify Iris Social links on ProfileCard and ProfilePage target social.iris.to
      const expectedSocialUrl = `https://social.iris.to/${npubEncode(authorPk)}`
      await expect(card.locator('a.social-link[target="_blank"]')).toHaveAttribute('href', expectedSocialUrl)

      // 2. ProfilePage: Follow & Favorite keep siblings AND Published games anchored.
      await card.getByTestId('profile-page-link').click()
      const pageFollow = page.getByTestId('profile-page-follow')
      const pageFav = page.getByTestId('profile-page-favorite')
      const gamesSection = page.locator('section[aria-label="Published games"]')
      const irisLink = page.locator('.profile-hero .actions a').last()
      await expect(irisLink).toHaveAttribute('href', expectedSocialUrl)
      await expect(pageFollow).toHaveText('Follow')
      await expect(pageFav).toHaveText('Favorite')
      await expect(gamesSection).toBeVisible()

      const pFollowBefore = (await pageFollow.boundingBox())!
      const pFavBefore = (await pageFav.boundingBox())!
      const pIrisBefore = (await irisLink.boundingBox())!
      const pGamesBefore = (await gamesSection.boundingBox())!

      await pageFollow.click()
      await expect(pageFollow).toHaveText('Updating…')
      expectSameBox((await pageFollow.boundingBox())!, pFollowBefore)
      expectSameBox((await pageFav.boundingBox())!, pFavBefore)
      expectSameBox((await irisLink.boundingBox())!, pIrisBefore)
      expect(Math.abs((await gamesSection.boundingBox())!.y - pGamesBefore.y)).toBeLessThanOrEqual(0.5)

      await expect(pageFollow).toHaveText('Following', { timeout: 10_000 })
      expectSameBox((await pageFollow.boundingBox())!, pFollowBefore)
      expectSameBox((await pageFav.boundingBox())!, pFavBefore)
      expectSameBox((await irisLink.boundingBox())!, pIrisBefore)
      expect(Math.abs((await gamesSection.boundingBox())!.y - pGamesBefore.y)).toBeLessThanOrEqual(0.5)

      await pageFav.click()
      await expect(pageFav).toHaveText('Favorited')
      expectSameBox((await pageFav.boundingBox())!, pFavBefore)
      expectSameBox((await irisLink.boundingBox())!, pIrisBefore)
      expect(Math.abs((await gamesSection.boundingBox())!.y - pGamesBefore.y)).toBeLessThanOrEqual(0.5)

      // 3. Friends modal: Load friends -> Loading… keeps button width fixed.
      await page.getByRole('button', { name: 'Friends', exact: true }).click()
      const loadBtn = page.getByRole('dialog').getByRole('button', { name: 'Load friends' })
      await expect(loadBtn).toBeVisible()
      const loadBefore = (await loadBtn.boundingBox())!
      await loadBtn.click()
      const loadingBtn = page.getByRole('dialog').locator('.load-btn')
      if (await loadingBtn.isVisible()) {
        const loadDuring = await loadingBtn.boundingBox()
        if (loadDuring) expectSameBox(loadDuring, loadBefore)
      }
      await page.keyboard.press('Escape')

      // 4. Settings ProfileEditor: Save profile -> Saving… keeps button width fixed.
      await page.goto(gamesOrigin + '/?settings')
      const aboutInput = page.getByTestId('profile-editor-about')
      const saveBtn = page.getByTestId('profile-editor-save')
      await expect(aboutInput).toBeVisible()
      await aboutInput.fill('Updated bio for layout check.')
      await expect(saveBtn).toBeEnabled()
      await saveBtn.scrollIntoViewIfNeeded()
      const saveBefore = (await saveBtn.boundingBox())!
      await saveBtn.click()
      await expect(saveBtn).toHaveText('Saving…')
      expectSameBox((await saveBtn.boundingBox())!, saveBefore)
      await expect(saveBtn).toHaveText('Save profile', { timeout: 10_000 })
      expectSameBox((await saveBtn.boundingBox())!, saveBefore)
    } finally {
      await ctx.close()
    }
  }
})

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
const BECH32_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]

function makeTestBolt11(amountPart: string, paymentHashHex = 'ab'.repeat(32)): string {
  const bytesToWords = (bytes: Uint8Array) => {
    let acc = 0
    let bits = 0
    const out: number[] = []
    for (const b of bytes) {
      acc = (acc << 8) | b
      bits += 8
      while (bits >= 5) {
        bits -= 5
        out.push((acc >>> bits) & 31)
      }
    }
    if (bits > 0) out.push((acc << (5 - bits)) & 31)
    return out
  }
  const hrp = `lnbc${amountPart}`
  const hashBytes = Uint8Array.from(paymentHashHex.match(/../g)!.map((h) => parseInt(h, 16)))
  const hashWords = bytesToWords(hashBytes)
  const pTag = BECH32_CHARSET.indexOf('p')
  const words = [
    0, 0, 0, 0, 0, 0, 1,
    pTag, Math.floor(hashWords.length / 32), hashWords.length % 32, ...hashWords,
    ...new Array<number>(104).fill(0),
  ]
  const expand = [
    ...[...hrp].map((c) => c.charCodeAt(0) >> 5),
    0,
    ...[...hrp].map((c) => c.charCodeAt(0) & 31),
  ]
  let chk = 1
  for (const v of [...expand, ...words, 0, 0, 0, 0, 0, 0]) {
    const top = chk >>> 25
    chk = ((chk & 0x1ff_ffff) << 5) ^ v
    for (let i = 0; i < 5; i += 1) if ((top >>> i) & 1) chk ^= BECH32_GEN[i]
  }
  const mod = chk ^ 1
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31)
  return `${hrp}1${[...words, ...checksum].map((w) => BECH32_CHARSET[w]).join('')}`
}

test('TipModal keeps stable geometry with zero layout shift across async rates, shared wallet, options, and invoice views', async ({
  browser,
  baseURL,
}) => {
  const now = Math.floor(Date.now() / 1000)
  const authorSk = generateSecretKey()
  const authorPk = getPublicKey(authorSk)
  const starCatch = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Catch stars.',
    createdAt: now,
    key: authorSk,
  })
  const profileEvent = finalizeEvent(
    {
      kind: 0,
      created_at: now,
      tags: [],
      content: JSON.stringify({
        name: 'Aurora Studio',
        about: 'Arcade builder.',
        picture: `https://cdn.iris.to/${'c'.repeat(64)}.png`,
        lud16: 'aurora@getalby.com',
      }),
    },
    authorSk,
  )

  for (const viewport of [
    { width: 1170, height: 760 },
    { width: 390, height: 844 },
  ]) {
    const ctx = await browser.newContext({ viewport })
    const page = await ctx.newPage()
    try {
      await installClsObserver(page)
      await seedPublicGraphAuthors(page, [authorPk])
      await page.addInitScript(() => {
        localStorage.setItem('iris:shared-wallet:enabled', '1')
      })

      await page.route('https://wallet.iris.to/bridge.html**', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: `<!doctype html><script>
            window.addEventListener('message', (ev) => {
              const d = ev.data;
              if (!d || d.protocol !== 'iris-wallet-v1' || !d.id) return;
              if (d.method === 'ping') {
                ev.source.postMessage({ protocol: 'iris-wallet-v1', id: d.id, ok: true, result: { pong: true } }, ev.origin);
              } else if (d.method === 'getSnapshot') {
                setTimeout(() => {
                  ev.source.postMessage({
                    protocol: 'iris-wallet-v1',
                    id: d.id,
                    ok: true,
                    result: {
                      snapshot: {
                        walletId: 'default', walletName: 'Main', initialized: true, active: true,
                        spendableBits: 500, reservedBits: 0, totalBits: 500,
                        balances: [], mints: [], history: [], updatedAt: Date.now()
                      }
                    }
                  }, ev.origin);
                }, 250);
              }
            });
          </script>`,
        }),
      )
      await page.route('**imgproxy**', async (route) => {
        await new Promise((r) => setTimeout(r, 80))
        await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG })
      })
      await page.route('https://cdn.iris.to/**', (route) =>
        route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG }),
      )
      await page.route('https://api.coinbase.com/**', async (route) => {
        await new Promise((r) => setTimeout(r, 180))
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            data: {
              currency: 'BTC',
              rates: { USD: '100000', EUR: '92000', GBP: '79000', CAD: '136000', AUD: '150000', JPY: '15000000', CHF: '88000' },
            },
          }),
        })
      })
      await page.route('https://api.kraken.com/**', async (route) => {
        await new Promise((r) => setTimeout(r, 180))
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            error: [],
            result: {
              XXBTZUSD: { c: ['100000.0', '1'] },
              XXBTZEUR: { c: ['92000.0', '1'] },
              XXBTZGBP: { c: ['79000.0', '1'] },
              XXBTZCAD: { c: ['136000.0', '1'] },
              XXBTZAUD: { c: ['150000.0', '1'] },
              XXBTZJPY: { c: ['15000000.0', '1'] },
              XBTCHF: { c: ['88000.0', '1'] },
            },
          }),
        })
      })
      await page.route('https://getalby.com/.well-known/lnurlp/aurora', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            callback: 'https://getalby.com/lnurlp/aurora/callback',
            minSendable: 1000,
            maxSendable: 100000000000,
            metadata: '[["text/plain","Tip Aurora"]]',
            tag: 'payRequest',
            allowsNostr: true,
            nostrPubkey: authorPk,
            commentAllowed: 200,
          }),
        }),
      )
      await page.route('https://getalby.com/lnurlp/aurora/callback**', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ pr: makeTestBolt11('10u') }),
        }),
      )
      await page.routeWebSocket('**/*', (ws) => {
        if (ws.url().includes('/fips')) return ws.close()
        ws.onMessage((raw) => {
          const msg = JSON.parse(String(raw))
          if (msg[0] !== 'REQ') return
          const [, id, ...filters] = msg
          for (const f of filters) {
            const kinds = Array.isArray(f?.kinds) ? f.kinds : []
            if (kinds.includes(32267)) ws.send(JSON.stringify(['EVENT', id, starCatch.listingEvent]))
            if (kinds.includes(0)) ws.send(JSON.stringify(['EVENT', id, profileEvent]))
          }
          ws.send(JSON.stringify(['EOSE', id]))
        })
      })

      await page.goto(baseURL + listingPath({ author: authorPk, name: starCatch.name }))
      const tipBtn = page.getByTestId('game-tip-button')
      await expect(tipBtn).toBeVisible()

      // Reset CLS observer and start sampling TipModal geometry before opening.
      await page.evaluate(() => {
        const win = window as unknown as {
          __clsEntries?: Array<{ value: number; hadRecentInput: boolean }>
          __tipRects?: Array<{ x: number; y: number; w: number; h: number }>
          __tipTimer?: number
        }
        win.__clsEntries = []
        win.__tipRects = []
        win.__tipTimer = window.setInterval(() => {
          const d = document.querySelector('[data-testid="tip-modal"]')
          if (!d) return
          const r = d.getBoundingClientRect()
          const next = { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }
          const prev = win.__tipRects!.at(-1)
          if (!prev || prev.x !== next.x || prev.y !== next.y || prev.w !== next.w || prev.h !== next.h) {
            win.__tipRects!.push(next)
          }
        }, 16)
      })

      await tipBtn.click()
      const modal = page.getByTestId('tip-modal')
      await expect(modal).toBeVisible()
      await expect(page.getByTestId('tip-modal-conversion')).toContainText('1,000 sats')
      await expect(page.getByTestId('tip-modal-wallet-bar')).toContainText('500 sats')
      await page.waitForTimeout(150)

      const openRects = await page.evaluate(() => {
        const win = window as unknown as {
          __tipRects?: Array<{ x: number; y: number; w: number; h: number }>
          __tipTimer?: number
        }
        window.clearInterval(win.__tipTimer)
        return win.__tipRects ?? []
      })
      expect(openRects.length).toBe(1)
      expect(await unexpectedCls(page)).toBeLessThanOrEqual(0.001)

      const dialogOpen = (await modal.boundingBox())!
      expect(dialogOpen.x).toBeGreaterThanOrEqual(12)
      expect(dialogOpen.x + dialogOpen.width).toBeLessThanOrEqual(viewport.width - 12)

      // Note input stays cleanly inside its container (border-box sizing).
      const noteWrap = (await page.locator('.iris-tip-note-wrap').boundingBox())!
      const noteInput = (await page.getByTestId('tip-modal-comment').boundingBox())!
      expect(noteInput.x + noteInput.width).toBeLessThanOrEqual(noteWrap.x + noteWrap.width + 0.5)

      // Unit toggle keeps identical x and width between USD and sats.
      const unitToggle = page.getByTestId('tip-modal-unit-toggle')
      const toggleBefore = (await unitToggle.boundingBox())!
      await unitToggle.click()
      await expect(unitToggle).toContainText('sats')
      const toggleSats = (await unitToggle.boundingBox())!
      expect(Math.abs(toggleSats.x - toggleBefore.x)).toBeLessThanOrEqual(0.5)
      expect(Math.abs(toggleSats.width - toggleBefore.width)).toBeLessThanOrEqual(0.5)
      await unitToggle.click()
      await expect(unitToggle).toContainText('USD')

      // Opening options and switching visibility keeps dialog top anchored and visibility height stable.
      await page.getByTestId('tip-modal-options-toggle').click()
      await expect(page.getByTestId('tip-modal-options')).toBeVisible()
      const dialogOptions = (await modal.boundingBox())!
      expect(Math.abs(dialogOptions.y - dialogOpen.y)).toBeLessThanOrEqual(1)

      await page.getByTestId('tip-visibility-direct').click()
      const dialogDirect = (await modal.boundingBox())!
      expect(Math.abs(dialogDirect.y - dialogOpen.y)).toBeLessThanOrEqual(1)
      expect(Math.abs(dialogDirect.height - dialogOptions.height)).toBeLessThanOrEqual(1)

      await page.getByTestId('tip-visibility-anonymous').click()
      await page.getByTestId('tip-modal-options-toggle').click()

      // Submitting to the invoice QR view and returning keeps the dialog top edge anchored.
      await page.getByTestId('tip-modal-submit').click()
      await expect(page.getByTestId('tip-modal-invoice')).toBeVisible()
      const dialogInvoice = (await modal.boundingBox())!
      expect(Math.abs(dialogInvoice.y - dialogOpen.y)).toBeLessThanOrEqual(1)
      expect(dialogInvoice.x + dialogInvoice.width).toBeLessThanOrEqual(viewport.width - 12)

      await page.getByRole('button', { name: /Change amount/ }).click()
      await expect(page.getByTestId('tip-modal-submit')).toBeVisible()
      const dialogBack = (await modal.boundingBox())!
      expect(Math.abs(dialogBack.y - dialogOpen.y)).toBeLessThanOrEqual(1)
    } finally {
      await ctx.close()
    }
  }
})
