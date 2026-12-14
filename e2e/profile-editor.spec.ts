import { expect, test, type BrowserContext } from '@playwright/test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type Event } from 'nostr-tools/pure'
import { BLOSSOM_AUTH_KIND } from '../src/profile-editor'
import { catalog as buildCatalog, json, upload } from '../tests/haps-fixture'
import { featuredBlock } from './fixtures/featured'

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

async function kitBundle() {
  const result = await build({
    configFile: false,
    publicDir: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: { entry: fileURLToPath(import.meta.resolve('@iris/identity/sharedLogin')), formats: ['es'] },
    },
  })
  if (!Array.isArray(result)) throw new Error('Expected an in-memory Kit bundle')
  return result[0].output[0].code
}

async function setupSignedInContext(
  context: BrowserContext,
  baseURL: string,
  extraRoutes?: (route: Parameters<Parameters<BrowserContext['route']>[1]>[0]) => Promise<boolean>,
) {
  const headers = await readFile('dist/_headers', 'utf8')
  const csp = headers.match(/Content-Security-Policy: (.+)/i)?.[1]
  if (!csp) throw new Error('Missing production CSP')
  const kit = await kitBundle()
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (extraRoutes && (await extraRoutes(route))) return
    if (await featuredBlock(route)) return
    if (url.origin === gamesOrigin) {
      const response = await context.request.get(baseURL + url.pathname, { maxRedirects: 0 })
      return route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': csp } })
    }
    if (url.href === loginOrigin + '/bridge') {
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
  const uploadCalls: Array<{ sha256: string; authKind: number; authPubkey: string; contentType: string }> = []
  const expectedHash = createHash('sha256').update(TINY_PNG).digest('hex')

  await setupSignedInContext(context, baseURL!, async (route) => {
    const req = route.request()
    if (req.url() === 'https://upload.iris.to/upload' && req.method() === 'PUT') {
      const headers = req.headers()
      const authHeader = headers['authorization'] ?? ''
      expect(authHeader.startsWith('Nostr ')).toBe(true)
      const authEvent = JSON.parse(Buffer.from(authHeader.slice(6), 'base64').toString('utf8')) as Event
      expect(verifyEvent(authEvent)).toBe(true)
      uploadCalls.push({
        sha256: headers['x-sha-256'] ?? '',
        authKind: authEvent.kind,
        authPubkey: authEvent.pubkey,
        contentType: headers['content-type'] ?? '',
      })
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify({
          url: `https://upload.iris.to/${expectedHash}.png`,
          sha256: expectedHash,
          type: 'image/png',
          size: TINY_PNG.byteLength,
        }),
      })
      return true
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

  // Upload a picture via Blossom -> normalizes upload.iris.to URL to cdn.iris.to.
  await editor.getByTestId('profile-editor-picture-file').setInputFiles({
    name: 'arcade-icon.png',
    mimeType: 'image/png',
    buffer: TINY_PNG,
  })
  await expect(editor.getByTestId('profile-editor-picture')).toHaveValue(`https://cdn.iris.to/${expectedHash}.png`)
  expect(uploadCalls).toEqual([
    {
      sha256: expectedHash,
      authKind: BLOSSOM_AUTH_KIND,
      authPubkey: pk,
      contentType: 'image/png',
    },
  ])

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
    picture: `https://cdn.iris.to/${expectedHash}.png`,
    website: 'https://arcade.example',
    nip05: 'arcade@example.com',
    lud16: 'arcade@npub.cash',
  })
  expect(kind0Published[0].tags).toEqual([['i', 'github:arcade', 'verified']])

  // Settings header pill updates immediately with the new name.
  await expect(page.locator('.viewer-pill')).toContainText('Neon Hopper')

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

test('signed-in publisher can edit their own profile inline from ProfileCard', async ({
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

  const game = {
    ...JSON.parse(readFileSync('examples/pond-hop/game.json', 'utf8')),
    title: 'Pixel Dash',
  }
  const { blocks, release, put } = await buildCatalog({ 'game.json': json(game) })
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

  // Click own publisher badge on discovered game card -> opens ProfileCard with Edit profile button.
  const pubBadge = page.locator(`article [data-publisher="${pk}"]`).first()
  await expect(pubBadge).toBeVisible()
  await pubBadge.click()

  const card = page.getByTestId('profile-card')
  await expect(card).toBeVisible()
  await expect(card.getByTestId('profile-edit')).toBeVisible()
  await card.getByTestId('profile-edit').click()

  const editor = card.getByTestId('profile-editor')
  await expect(editor).toBeVisible()
  await editor.getByTestId('profile-editor-name').fill('Pixel Studio')
  await editor.getByTestId('profile-editor-about').fill('Updated inline from ProfileCard.')
  await editor.getByTestId('profile-editor-save').click()

  await expect(card.getByTestId('profile-about')).toContainText('Updated inline from ProfileCard.')
  await expect(card.getByRole('heading', { name: 'Pixel Studio' })).toBeVisible()
  expect(JSON.parse(latestKind0.content)).toMatchObject({
    name: 'Pixel Studio',
    display_name: 'Pixel Studio',
    about: 'Updated inline from ProfileCard.',
  })
})
