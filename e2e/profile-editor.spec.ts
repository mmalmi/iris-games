import { expect, test, type BrowserContext } from '@playwright/test'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { loadSharedLoginBundle } from './fixtures/sharedLoginBundle'
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type Event } from 'nostr-tools/pure'
import { npubEncode } from 'nostr-tools/nip19'
import { fromHex } from '@hashtree/core'
import { BLOSSOM_AUTH_KIND } from '../src/profile-editor'
import { catalog as buildCatalog, json, upload } from '../tests/haps-fixture'
import { makeWasmFiles } from '../tests/wasm-fixture'

// A page may still ask for a file when its check ends. Answer it before the context closes, or it fails the check.
test.afterEach(({ context }) => context.unrouteAll({ behavior: 'wait' }))

const gamesOrigin = 'https://games.iris.to'
const loginOrigin = 'https://login.iris.to'

// Minimal valid 1x1 lime PNG for upload testing.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4/58BAAMBAQDA9W1dAAAAAElFTkSuQmCC',
  'base64',
)

const bridge = `<!doctype html><script type="module">
  import { createSharedLoginBridgeHost, createSharedLoginVault } from '/identity.js'
  const vault = createSharedLoginVault({
    readState: async () => JSON.parse(sessionStorage.getItem('test-vault')) || { identities: [] },
    writeState: async value => sessionStorage.setItem('test-vault', JSON.stringify(value)),
  })
  createSharedLoginBridgeHost({ vault, allowedOrigins: ['${gamesOrigin}'] }).start()
</script>`

async function setupSignedInContext(
  context: BrowserContext,
  baseURL: string,
  extraRoutes?: (route: Parameters<Parameters<BrowserContext['route']>[1]>[0]) => Promise<boolean>,
) {
  const headers = await readFile('dist/_headers', 'utf8')
  const csp = headers.match(/Content-Security-Policy: (.+)/i)?.[1]
  if (!csp) throw new Error('Missing production CSP')
  const kit = await loadSharedLoginBundle()
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (extraRoutes && (await extraRoutes(route))) return
    if (url.origin === gamesOrigin) {
      const response = await context.request.get(baseURL + url.pathname, { maxRedirects: 0, maxRetries: 3 })
      return route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': csp } })
    }
    if (url.href === loginOrigin + '/bridge.html') {
      return route.fulfill({ contentType: 'text/html', body: bridge })
    }
    if (url.href === loginOrigin + '/identity.js') {
      return route.fulfill({ contentType: 'text/javascript', body: kit })
    }
    return route.abort()
  })
}

test('signed-in user can edit name, picture (via Blossom upload), and about in Settings and Your profile modal while preserving existing metadata', async ({
  context,
  page,
  baseURL,
}) => {
  const sk = generateSecretKey()
  const pk = getPublicKey(sk)
  const now = Math.floor(Date.now() / 1000)

  let latestKind0: Event = finalizeEvent(
    {
      kind: 0,
      created_at: now - 30,
      tags: [
        ['i', 'github:arcade', 'verified'],
        ['imeta', 'url https://cdn.iris.to/old-avatar.png', 'm image/png'],
      ],
      content: JSON.stringify({
        name: 'arcade_handle',
        display_name: 'Arcade Hero',
        about: 'Old bio',
        picture: 'https://cdn.iris.to/old-avatar.png',
        website: 'https://arcade.example',
        nip05: 'arcade@example.com',
        lud16: 'arcade@npub.cash',
      }),
    },
    sk,
  )

  const published: Event[] = []
  const uploadCalls: Array<{ sha256: string; authKind: number; authPubkey: string; contentType: string; isPlainPng: boolean }> = []
  const uploadedBlobs = new Map<string, Buffer>()

  await setupSignedInContext(context, baseURL!, async (route) => {
    const req = route.request()
    if (req.url() === 'https://upload.iris.to/upload' && req.method() === 'PUT') {
      const headers = req.headers()
      const authHeader = headers['authorization'] ?? ''
      expect(authHeader.startsWith('Nostr ')).toBe(true)
      const authEvent = JSON.parse(Buffer.from(authHeader.slice(6), 'base64').toString('utf8')) as Event
      expect(verifyEvent(authEvent)).toBe(true)
      const bodyBuf = req.postDataBuffer() ?? Buffer.alloc(0)
      const cipherHash = createHash('sha256').update(bodyBuf).digest('hex')
      uploadedBlobs.set(cipherHash, bodyBuf)
      uploadCalls.push({
        sha256: headers['x-sha-256'] ?? '',
        authKind: authEvent.kind,
        authPubkey: authEvent.pubkey,
        contentType: headers['content-type'] ?? '',
        isPlainPng: bodyBuf.equals(TINY_PNG),
      })
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify({
          url: `https://upload.iris.to/${cipherHash}`,
          sha256: cipherHash,
          type: 'application/octet-stream',
          size: bodyBuf.byteLength,
        }),
      })
      return true
    }
    if (req.url().startsWith('https://cdn.iris.to/') && req.method() === 'GET') {
      const hash = req.url().slice('https://cdn.iris.to/'.length).split('.')[0] ?? ''
      const hit = uploadedBlobs.get(hash)
      if (hit) {
        await route.fulfill({
          status: 200,
          contentType: 'application/octet-stream',
          headers: { 'access-control-allow-origin': '*' },
          body: hit,
        })
        return true
      }
    }
    if (req.url().startsWith('https://imgproxy.iris.to/')) {
      await route.fulfill({
        status: 200,
        contentType: 'image/png',
        headers: { 'access-control-allow-origin': '*' },
        body: TINY_PNG,
      })
      return true
    }
    return false
  })

  await page.exposeFunction('__signProfileEvent', (draft: { kind: number; created_at: number; tags: string[][]; content: string }) => {
    return finalizeEvent(draft, sk)
  })
  await page.addInitScript((pubkey) => {
    if (location.hostname === 'games.iris.to') {
      Object.assign(window, {
        nostr: {
          getPublicKey: async () => pubkey,
          signEvent: async (draft: unknown) =>
            (window as unknown as { __signProfileEvent: (d: unknown) => Promise<unknown> }).__signProfileEvent(draft),
        },
      })
    }
  }, pk)

  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) {
      ws.close()
      return
    }
    ws.onMessage((raw) => {
      if (typeof raw !== 'string') return
      const [type, a, b] = JSON.parse(raw)
      if (type === 'EVENT') {
        const ev = a as Event
        if (verifyEvent(ev)) {
          published.push(ev)
          if (ev.kind === 0 && ev.pubkey === pk && ev.created_at >= latestKind0.created_at) {
            latestKind0 = ev
          }
          ws.send(JSON.stringify(['OK', ev.id, true, '']))
        }
        return
      }
      if (type !== 'REQ') return
      const subId = a as string
      const filter = b as { kinds?: number[]; authors?: string[] }
      if (filter.kinds?.includes(0) && filter.authors?.includes(pk)) {
        ws.send(JSON.stringify(['EVENT', subId, latestKind0]))
      }
      ws.send(JSON.stringify(['EOSE', subId]))
    })
  })

  // 1. Open Settings as guest: no profile editor visible until signed in.
  await page.goto(gamesOrigin + '/?settings')
  await expect(page.getByTestId('profile-editor')).toHaveCount(0)

  // Sign in via extension.
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByRole('button', { name: 'Sign in with extension', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Your profile', exact: true })).toBeVisible()

  // 2. Profile editor loads existing Name, Picture, About in Settings.
  const editor = page.getByTestId('profile-editor')
  await expect(editor).toBeVisible()
  await expect(editor.getByTestId('profile-editor-name')).toHaveValue('Arcade Hero')
  await expect(editor.getByTestId('profile-editor-about')).toHaveValue('Old bio')
  await expect(editor.getByTestId('profile-editor-picture')).toHaveValue('https://cdn.iris.to/old-avatar.png')
  await expect(editor.getByTestId('profile-editor-save')).toBeDisabled()

  // Upload a picture via Hashtree -> CHK-encrypts for upload.iris.to and sets htree://<nhash>/arcade-icon.png.
  await editor.getByTestId('profile-editor-picture-file').setInputFiles({
    name: 'arcade-icon.png',
    mimeType: 'image/png',
    buffer: TINY_PNG,
  })
  await expect(editor.getByTestId('profile-editor-picture')).toHaveValue(/^htree:\/\/nhash1[a-z0-9]+\/arcade-icon\.png$/)
  const uploadedHtreeUrl = await editor.getByTestId('profile-editor-picture').inputValue()
  expect(uploadCalls.length).toBe(1)
  expect(uploadCalls[0]).toMatchObject({
    authKind: BLOSSOM_AUTH_KIND,
    authPubkey: pk,
    contentType: 'application/octet-stream',
    isPlainPng: false,
  })
  expect(uploadCalls[0]!.sha256).toMatch(/^[0-9a-f]{64}$/)

  // Edit Name & About, then save.
  await editor.getByTestId('profile-editor-name').fill('Neon Hopper')
  await editor.getByTestId('profile-editor-about').fill('Building tiny browser games.')
  await expect(editor.getByTestId('profile-editor-save')).toBeEnabled()
  await editor.getByTestId('profile-editor-save').click()

  await expect(editor.getByTestId('profile-editor-success')).toContainText('Profile saved.')

  // Verify published kind 0 preserves untouched fields and removes stale picture imeta only.
  const kind0Published = published.filter((e) => e.kind === 0)
  expect(kind0Published.length).toBeGreaterThanOrEqual(1)
  const savedMeta = JSON.parse(kind0Published[0].content) as Record<string, unknown>
  expect(savedMeta).toEqual({
    name: 'arcade_handle',
    display_name: 'Neon Hopper',
    about: 'Building tiny browser games.',
    picture: uploadedHtreeUrl,
    website: 'https://arcade.example',
    nip05: 'arcade@example.com',
    lud16: 'arcade@npub.cash',
  })
  expect(kind0Published[0].tags).toEqual([['i', 'github:arcade', 'verified']])

  // Settings header pill updates immediately with the new name and renders the htree:// avatar via blob URL.
  await expect(page.locator('.viewer-pill')).toContainText('Neon Hopper')
  await expect(page.locator('.viewer-pill img.iris-avatar-image')).toHaveAttribute('src', /^blob:/)

  // 3. Edit profile from the top-right "Your profile" modal as well.
  await page.getByRole('button', { name: 'Your profile', exact: true }).click()
  const accountDialog = page.getByRole('dialog', { name: 'Your profile' })
  await expect(accountDialog.getByTestId('account-edit-profile')).toBeVisible()
  await accountDialog.getByTestId('account-edit-profile').click()

  const modalDialog = page.getByRole('dialog', { name: 'Edit profile' })
  await expect(modalDialog.getByTestId('profile-editor-name')).toHaveValue('Neon Hopper')
  await modalDialog.getByTestId('profile-editor-about').fill('Updated from quick modal.')
  await modalDialog.getByTestId('profile-editor-save').click()

  // Returns cleanly to Your profile modal and updates Settings editor/state.
  await expect(page.getByRole('dialog', { name: 'Your profile' })).toBeVisible()
  await page.keyboard.press('Escape')

  const latestMeta = JSON.parse(latestKind0.content) as Record<string, unknown>
  expect(latestMeta.about).toBe('Updated from quick modal.')
  expect(latestMeta.website).toBe('https://arcade.example')

  // 4. Narrow mobile viewports (320px and 360px) have zero horizontal overflow in Settings and Edit profile modal.
  for (const width of [320, 360]) {
    await page.setViewportSize({ width, height: 680 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
    await page.getByRole('button', { name: 'Your profile', exact: true }).click()
    await page.getByTestId('account-edit-profile').click()
    await expect(page.getByRole('dialog', { name: 'Edit profile' })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
    await page.keyboard.press('Escape')
  }
})

test('signed-in publisher can edit their own profile inline from their profile page via Store creator link', async ({
  context,
  page,
  baseURL,
}) => {
  const sk = generateSecretKey()
  const pk = getPublicKey(sk)
  const now = Math.floor(Date.now() / 1000)

  let latestKind0: Event = finalizeEvent(
    {
      kind: 0,
      created_at: now - 30,
      tags: [],
      content: JSON.stringify({
        name: 'Indie Dev',
        display_name: 'Indie Dev',
        about: 'First bio',
      }),
    },
    sk,
  )

  const { blocks, release, put } = await buildCatalog(
    makeWasmFiles({ title: 'Pixel Dash', objective: 'Dash across neon tiles.' }),
  )
  const pkg = { ...release.package, name: 'pixel-dash' }
  const releaseEvent = finalizeEvent(
    {
      kind: 30078,
      created_at: now - 10,
      tags: [['d', `haps/release/${pkg.name}/1.0.0/iris-game-v1`]],
      content: JSON.stringify({ ...release, package: pkg }),
    },
    sk,
  )
  const cid = await put(json(releaseEvent))
  const { payload } = await upload(blocks)
  const head = finalizeEvent(
    {
      kind: 32267,
      created_at: now - 10,
      tags: [
        ['d', pkg.name],
        ['name', 'Pixel Dash'],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload,
        description: 'Dash across neon tiles.',
        card: cid,
        releases: [{ id: releaseEvent.id, cid, target: pkg.target, version: pkg.version }],
      }),
    },
    sk,
  )

  await setupSignedInContext(context, baseURL!)
  await page.exposeFunction('__signSelfCardEvent', (draft: { kind: number; created_at: number; tags: string[][]; content: string }) => {
    return finalizeEvent(draft, sk)
  })
  await page.addInitScript((pubkey) => {
    if (location.hostname === 'games.iris.to') {
      Object.assign(window, {
        nostr: {
          getPublicKey: async () => pubkey,
          signEvent: async (draft: unknown) =>
            (window as unknown as { __signSelfCardEvent: (d: unknown) => Promise<unknown> }).__signSelfCardEvent(draft),
        },
      })
    }
  }, pk)

  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) {
      ws.close()
      return
    }
    ws.onMessage((raw) => {
      if (typeof raw !== 'string') return
      const [type, a, b] = JSON.parse(raw)
      if (type === 'EVENT') {
        const ev = a as Event
        if (verifyEvent(ev)) {
          if (ev.kind === 0 && ev.pubkey === pk) latestKind0 = ev
          ws.send(JSON.stringify(['OK', ev.id, true, '']))
        }
        return
      }
      if (type !== 'REQ') return
      const subId = a as string
      const filter = b as { kinds?: number[]; authors?: string[] }
      if (filter.kinds?.includes(32267)) {
        ws.send(JSON.stringify(['EVENT', subId, head]))
      } else if (filter.kinds?.includes(0) && filter.authors?.includes(pk)) {
        ws.send(JSON.stringify(['EVENT', subId, latestKind0]))
      }
      ws.send(JSON.stringify(['EOSE', subId]))
    })
  })

  await page.goto(gamesOrigin + '/')
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByRole('button', { name: 'Sign in with extension', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Your profile', exact: true })).toBeVisible()

  // Click own publisher link on discovered game card -> navigates straight to profile page with Edit profile button (no modal).
  const pubBadge = page.locator(`article [data-publisher="${pk}"]`).first()
  await expect(pubBadge).toBeVisible()
  await pubBadge.click()

  await expect(page.getByTestId('profile-card')).toHaveCount(0)
  const profilePage = page.getByTestId('profile-page')
  await expect(profilePage).toBeVisible()
  await expect(profilePage.getByTestId('profile-page-edit')).toBeVisible()
  await profilePage.getByTestId('profile-page-edit').click()

  const editor = profilePage.getByTestId('profile-editor')
  await expect(editor).toBeVisible()
  await editor.getByTestId('profile-editor-name').fill('Pixel Studio')
  await editor.getByTestId('profile-editor-about').fill('Updated inline from ProfilePage.')
  await editor.getByTestId('profile-editor-save').click()

  await expect(profilePage.getByTestId('profile-page-about')).toContainText('Updated inline from ProfilePage.')
  await expect(profilePage.getByRole('heading', { name: 'Pixel Studio' })).toBeVisible()
  expect(JSON.parse(latestKind0.content)).toMatchObject({
    name: 'Pixel Studio',
    display_name: 'Pixel Studio',
    about: 'Updated inline from ProfilePage.',
  })
})

test('Shift+Tab overlay highlights Sign in when signed out and supports quick inline Edit profile when signed in', async ({
  context,
  page,
  baseURL,
}) => {
  const sk = generateSecretKey()
  const pk = getPublicKey(sk)
  const now = Math.floor(Date.now() / 1000)

  let latestKind0: Event = finalizeEvent(
    {
      kind: 0,
      created_at: now - 30,
      tags: [],
      content: JSON.stringify({
        name: 'Arena Ace',
        display_name: 'Arena Ace',
        about: 'In-game bio',
      }),
    },
    sk,
  )

  const { blocks, release, put } = await buildCatalog(
    makeWasmFiles({ title: 'Overlay Dash', objective: 'Test Shift+Tab profile UI.' }),
  )
  const pkg = { ...release.package, name: 'overlay-dash' }
  const releaseEvent = finalizeEvent(
    {
      kind: 30078,
      created_at: now - 10,
      tags: [['d', `haps/release/${pkg.name}/1.0.0/iris-game-v1`]],
      content: JSON.stringify({ ...release, package: pkg }),
    },
    sk,
  )
  const cid = await put(json(releaseEvent))
  const { payload, store } = await upload(blocks)
  const head = finalizeEvent(
    {
      kind: 32267,
      created_at: now - 10,
      tags: [
        ['d', pkg.name],
        ['name', 'Overlay Dash'],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload,
        description: 'Test Shift+Tab profile UI.',
        card: cid,
        releases: [{ id: releaseEvent.id, cid, target: pkg.target, version: pkg.version }],
      }),
    },
    sk,
  )

  await setupSignedInContext(context, baseURL!, async (route) => {
    const url = route.request().url()
    const hex = url.match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    if (!hex) return false
    const bytes =
      blocks.get('blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4)) ??
      (await store.get(fromHex(hex)))
    if (!bytes) return false
    await route.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
    return true
  })

  await page.exposeFunction(
    '__signOverlayProfileEvent',
    (draft: { kind: number; created_at: number; tags: string[][]; content: string }) => finalizeEvent(draft, sk),
  )
  await page.addInitScript((pubkey) => {
    if (location.hostname === 'games.iris.to') {
      Object.assign(window, {
        nostr: {
          getPublicKey: async () => pubkey,
          signEvent: async (draft: unknown) =>
            (window as unknown as { __signOverlayProfileEvent: (d: unknown) => Promise<unknown> }).__signOverlayProfileEvent(draft),
        },
      })
    }
  }, pk)

  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) {
      ws.close()
      return
    }
    ws.onMessage((raw) => {
      if (typeof raw !== 'string') return
      const [type, a, b] = JSON.parse(raw)
      if (type === 'EVENT') {
        const ev = a as Event
        if (verifyEvent(ev)) {
          if (ev.kind === 0 && ev.pubkey === pk) latestKind0 = ev
          ws.send(JSON.stringify(['OK', ev.id, true, '']))
        }
        return
      }
      if (type !== 'REQ') return
      const subId = a as string
      const filter = b as { kinds?: number[]; authors?: string[] }
      if (filter.kinds?.includes(32267)) {
        ws.send(JSON.stringify(['EVENT', subId, head]))
      } else if (filter.kinds?.includes(0) && filter.authors?.includes(pk)) {
        ws.send(JSON.stringify(['EVENT', subId, latestKind0]))
      }
      ws.send(JSON.stringify(['EOSE', subId]))
    })
  })

  await page.goto(`${gamesOrigin}/${npubEncode(pk)}/overlay-dash/play`)
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 20000 })

  // 1. Open Shift+Tab overlay while signed out: Sign in button uses lime highlight fill.
  await page.keyboard.press('Shift+Tab')
  const overlayBar = page.getByTestId('iris-overlay-bar')
  await expect(overlayBar).toBeVisible()
  const signInBtn = overlayBar.locator('button.profile')
  await expect(signInBtn).toHaveText('Sign in')
  await expect(signInBtn).toHaveClass(/\bsignin\b/)
  await expect(signInBtn).toHaveCSS('background-color', 'rgb(213, 255, 120)')

  // Sign in from the overlay dialog.
  await signInBtn.click()
  const signInDialog = page.getByRole('dialog', { name: 'Sign in' })
  await expect(signInDialog).toBeVisible()
  await signInDialog.getByRole('button', { name: 'Sign in with extension', exact: true }).click()
  await expect(signInDialog).toBeHidden()

  // 2. Reopen Shift+Tab overlay: profile pill now shows display name without highlight class.
  await page.keyboard.press('Shift+Tab')
  await expect(overlayBar).toBeVisible()
  await expect(signInBtn).toContainText('Arena Ace')
  await expect(signInBtn).not.toHaveClass(/\bsignin\b/)

  // 3. Open Your profile modal from Shift+Tab overlay and quick-edit inline.
  await signInBtn.click()
  const profileDialog = page.getByRole('dialog', { name: 'Your profile' })
  await expect(profileDialog).toBeVisible()
  await expect(profileDialog.getByTestId('account-view-profile')).toBeVisible()
  await expect(profileDialog.getByTestId('account-edit-profile')).toBeVisible()
  await profileDialog.getByTestId('account-edit-profile').click()

  const editDialog = page.getByRole('dialog', { name: 'Edit profile' })
  await expect(editDialog).toBeVisible()
  await expect(editDialog.getByTestId('profile-editor-name')).toHaveValue('Arena Ace')
  await editDialog.getByTestId('profile-editor-name').fill('Quake Legend')
  await editDialog.getByTestId('profile-editor-about').fill('Edited from Shift+Tab.')
  await editDialog.getByTestId('profile-editor-save').click()

  // Returns to Your profile modal with confirmation notice and updates overlay pill live.
  await expect(page.getByRole('dialog', { name: 'Your profile' })).toBeVisible()
  await expect(page.getByTestId('overlay-profile-notice')).toContainText('Profile saved.')
  expect(JSON.parse(latestKind0.content)).toMatchObject({
    name: 'Quake Legend',
    display_name: 'Quake Legend',
    about: 'Edited from Shift+Tab.',
  })

  // 4. View profile opens in-game ProfileCard without leaving the game.
  await page.getByTestId('account-view-profile').click()
  const card = page.getByTestId('profile-card')
  await expect(card).toBeVisible()
  await expect(card.getByRole('heading', { name: 'Quake Legend' })).toBeVisible()
  await expect(card.getByTestId('profile-about')).toContainText('Edited from Shift+Tab.')
  await page.keyboard.press('Escape')
  await expect(card).toBeHidden()
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')

  // 5. Reopen Shift+Tab overlay at mobile width (360px): updated name visible, zero horizontal overflow.
  await page.setViewportSize({ width: 360, height: 680 })
  await page.keyboard.press('Shift+Tab')
  await expect(signInBtn).toContainText('Quake Legend')
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
})

test('opening a local item stays private until the signed-in publisher confirms', async ({ context, page, baseURL }) => {
  const sk = generateSecretKey()
  const pk = getPublicKey(sk)
  const listings: Event[] = []
  let uploads = 0
  await setupSignedInContext(context, baseURL!, async route => {
    const req = route.request()
    if (req.url() !== 'https://upload.iris.to/upload' || req.method() !== 'PUT') return false
    uploads++
    const sha256 = createHash('sha256').update(req.postDataBuffer()!).digest('hex')
    await route.fulfill({
      status: 201,
      headers: { 'access-control-allow-origin': '*' },
      json: { url: 'https://upload.iris.to/' + sha256, sha256, size: req.postDataBuffer()!.length },
    })
    return true
  })
  await page.exposeFunction('__signItem', (draft: Parameters<typeof finalizeEvent>[0]) => finalizeEvent(draft, sk))
  await page.addInitScript(pubkey => {
    if (location.hostname === 'games.iris.to') Object.assign(window, {
      nostr: {
        getPublicKey: async () => pubkey,
        signEvent: (window as unknown as { __signItem: (draft: unknown) => Promise<unknown> }).__signItem,
      },
    })
  }, pk)
  await page.routeWebSocket('**/*', ws => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage(raw => {
      if (typeof raw !== 'string') return
      const [type, arg] = JSON.parse(raw)
      if (type === 'REQ') ws.send(JSON.stringify(['EOSE', arg]))
      if (type === 'EVENT' && verifyEvent(arg)) {
        if (arg.kind === 30402) listings.push(arg)
        ws.send(JSON.stringify(['OK', arg.id, true, '']))
      }
    })
  })
  await page.goto(gamesOrigin + '/create')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('Sign in').click()
  await button('Sign in with extension').click()
  await expect(button('Your profile')).toBeVisible()
  await button('Browse 3D items').click()
  const dialog = page.getByRole('dialog', { name: 'Item catalog' })
  await dialog.locator('input[type=file]').setInputFiles('src/items/grove.glb')
  await dialog.getByText('Share in the public catalog').click()
  await dialog.getByLabel('Public title').fill('Pine tree')
  await dialog.getByLabel('License', { exact: true }).fill('CC0-1.0')
  await expect(button('Publish publicly')).toBeDisabled()
  await dialog.getByLabel(/I can share/).check()
  expect(uploads).toBe(0)
  expect(listings).toHaveLength(0)
  await button('Publish publicly').click()
  await expect(dialog.getByText(/^Published\./)).toBeVisible({ timeout: 15000 })
  expect(uploads).toBeGreaterThan(0)
  expect(listings[0].pubkey).toBe(pk)
  expect(listings[0].tags).toContainEqual(['title', 'Pine tree'])
})
