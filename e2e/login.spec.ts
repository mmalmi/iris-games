import { HASHTREE_INDEX_ARCHIVE_AUTHOR, HASHTREE_INDEX_NAME, HASHTREE_INDEX_ROOT_KINDS } from '../src/nostr-bus'
import { SESSION_KIND, SESSION_TAG } from '../src/sandbox/lobby'
import { buildPublishedWasmGame } from '../tests/wasm-fixture'
import { seedPublicGraphAuthors } from './fixtures/socialGraph'
import { expect, test, type BrowserContext } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { loadSharedLoginBundle } from './fixtures/sharedLoginBundle'

// A page may still ask for a file when its check ends. Answer it before the context closes, or it fails the check.
test.afterEach(({ context }) => context.unrouteAll({ behavior: 'wait' }))

const catalog = 'https://games.iris.to'
const login = 'https://login.iris.to'

// Run the actual Kit host in a separate origin, with a disposable vault that
// survives reloads only in this test tab. No accounts or browser extensions
// from outside the fixture are involved.
const bridge = `<!doctype html><script type="module">
  import { createSharedLoginBridgeHost, createSharedLoginVault } from '/identity.js'
  const vault = createSharedLoginVault({
    readState: async () => JSON.parse(sessionStorage.getItem('test-vault')) || { identities: [] },
    writeState: async value => sessionStorage.setItem('test-vault', JSON.stringify(value)),
  })
  createSharedLoginBridgeHost({ vault, allowedOrigins: ['${catalog}'] }).start()
</script>`

async function offlineOrigins(context: BrowserContext, baseURL: string) {
  expect(new URL(baseURL).hostname).toBe('127.0.0.1')
  const headers = await readFile('dist/_headers', 'utf8')
  const csp = headers.match(/Content-Security-Policy: (.+)/i)?.[1]
  if (!csp) throw new Error('Missing production content security policy')
  const kit = await loadSharedLoginBundle()
  const activity = { visits: 0, unexpected: [] as string[] }
  const allowedRelays = new Set([
    'wss://vault.iris.to/',
    'wss://relay.primal.net/',
    'wss://relay.damus.io/',
    'wss://fips1.iris.to/fips',
    'wss://fips2.iris.to/fips',
  ])
  await context.routeWebSocket('**/*', (socket) => {
    const href = new URL(socket.url()).href
    if (!allowedRelays.has(href)) activity.unexpected.push(socket.url())
    socket.close()
  })
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (url.origin === catalog) {
      const response = await context.request.get(baseURL + url.pathname, { maxRedirects: 0, maxRetries: 3 })
      return route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': csp } })
    }
    if (url.href === login + '/bridge.html') {
      activity.visits++
      return route.fulfill({ contentType: 'text/html', body: bridge })
    }
    if (url.href === login + '/identity.js') {
      return route.fulfill({ contentType: 'text/javascript', body: kit })
    }
    activity.unexpected.push(url.origin)
    await route.abort()
  })
  return activity
}

test.use({ serviceWorkers: 'block' })

test('Games offers shared Iris profiles on request and restores the chosen one', async ({
  context,
  page,
  baseURL,
}) => {
  const activity = await offlineOrigins(context, baseURL!)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.goto(catalog)
  await expect(button('Sign in')).toBeVisible()
  expect(activity.visits).toBe(0)
  await button('Sign in').click()
  await button('Create profile').click()
  await page.getByLabel('What’s your name?').fill('Piper')
  await button('Create profile').click()
  await expect(button('Your profile')).toBeVisible()
  expect(activity.visits).toBe(1)
  await page.reload()
  await expect(button('Your profile')).toBeVisible()
  await button('Your profile').click()
  await expect(page.getByRole('dialog')).toContainText('Piper')
  expect(activity.unexpected).toEqual([])
})

test('guest visits stay local and shared profiles survive reload, switch and sign out', async ({
  context,
  page,
  baseURL,
}) => {
  const activity = await offlineOrigins(context, baseURL!)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  async function create(name: string) {
    await button('Create profile').click()
    await page.getByLabel('What’s your name?').fill(name)
    await button('Create profile').click()
    await expect(button('Your profile')).toBeVisible()
  }

  await page.goto(catalog)
  await expect(button('Sign in')).toBeVisible()
  expect(activity.visits).toBe(0)
  await button('Sign in').click()
  await expect(button('Create profile')).toBeVisible()
  await expect(page.getByRole('dialog')).not.toContainText(/nostr/i)
  await create('Vega')
  expect(activity.visits).toBe(1)
  await page.reload()
  await expect(button('Your profile')).toBeVisible()
  await button('Your profile').click()
  await expect(page.getByRole('dialog')).toContainText('Vega')
  await create('Altair')
  await button('Your profile').click()
  await expect(page.getByRole('dialog')).toContainText('Altair')
  await page.getByRole('button', { name: /Vega/ }).click()
  await expect(button('Your profile')).toBeVisible()
  await button('Your profile').click()
  await button('Sign out').click()
  await expect(button('Sign in')).toBeVisible()

  const before = activity.visits
  await page.reload()
  await expect(button('Sign in')).toBeVisible()
  expect(activity.visits).toBe(before)
  await button('Sign in').click()
  await page.getByRole('button', { name: /Altair/ }).click()
  await expect(button('Your profile')).toBeVisible()
  const leaked = await page.evaluate(() =>
    [localStorage, sessionStorage].some((storage) => /nsec1[a-z0-9]{58}/.test(JSON.stringify(storage))),
  )
  expect(leaked).toBe(false)
  expect(activity.unexpected).toEqual([])
  expect(errors).toEqual([])
})

test('extension sign-in, canceling pairing and key import stay scoped to the login screen', async ({
  page,
  context,
  baseURL,
}) => {
  const activity = await offlineOrigins(context, baseURL!)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const { generateSecretKey, getPublicKey } = await import('nostr-tools/pure')
  const { nsecEncode } = await import('nostr-tools/nip19')
  const extension = getPublicKey(generateSecretKey())
  await page.addInitScript((key) => {
    if (location.hostname === 'games.iris.to')
      Object.assign(window, {
        nostr: {
          getPublicKey: async () => key,
          signEvent: async () => {
            throw Error('No signature needed for play')
          },
        },
      })
  }, extension)
  await page.goto(catalog)
  await button('Sign in').click()
  await button('Sign in with remote signer').click()
  await expect(page.getByLabel('Signer connection link')).toBeVisible()
  await button('Cancel').click()
  await button('Sign in with extension').click()
  await expect(button('Your profile')).toBeVisible()
  await button('Your profile').click()
  await button('Sign in with a key').click()
  const key = generateSecretKey()
  await page.getByLabel('Secret key', { exact: true }).fill(nsecEncode(key))
  await expect(page.getByRole('dialog')).toBeHidden()
  await expect(button('Your profile')).toBeVisible()
  await button('Your profile').click()
  await expect(page.getByRole('dialog')).toContainText('Current')
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Sign out', exact: true })).toBeVisible()
  await expect(page.getByRole('dialog')).not.toContainText(/nostr/i)
  expect(activity.unexpected).toEqual([])
})

test('the store can invite an Iris contact without publishing anything or putting a game link in Chat’s URL', async ({
  context,
  page,
  baseURL,
}) => {
  const { generateSecretKey, getPublicKey, finalizeEvent } = await import('nostr-tools/pure')
  const { npubEncode } = await import('nostr-tools/nip19')
  const activity = await offlineOrigins(context, baseURL!)
  const owner = generateSecretKey(),
    friendSk = generateSecretKey(),
    friend = getPublicKey(friendSk)
  const starCatch = await buildPublishedWasmGame({
    key: friendSk,
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Catch stars with friends.',
  })
  await seedPublicGraphAuthors(page, [starCatch.author])
  const list = finalizeEvent(
    { kind: 3, created_at: Math.floor(Date.now() / 1000), tags: [['p', friend, '', 'River']], content: '' },
    owner,
  )
  await page.addInitScript((key) => {
    if (location.hostname === 'games.iris.to') {
      Object.assign(window, {
        nostr: {
          getPublicKey: async () => key,
          signEvent: async () => {
            throw Error('No signatures needed.')
          },
        },
      })
    }
  }, list.pubkey)
  const sent: string[] = []
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type === 'REQ' && filter.kinds?.[0] === SESSION_KIND && filter['#t']?.[0] === SESSION_TAG) {
        expect(filter.kinds).toEqual([SESSION_KIND])
        expect(filter['#t']).toEqual([SESSION_TAG])
        expect(filter.authors).toBeUndefined()
        ws.send(JSON.stringify(['EOSE', id]))
        return
      }
      if (type === 'REQ' && filter.kinds?.[0] === HASHTREE_INDEX_ROOT_KINDS[0]) {
        expect(filter.kinds).toEqual(HASHTREE_INDEX_ROOT_KINDS)
        expect(filter.authors).toEqual([HASHTREE_INDEX_ARCHIVE_AUTHOR])
        expect(filter['#d']).toEqual([HASHTREE_INDEX_NAME])
        ws.send(JSON.stringify(['EOSE', id]))
        return
      }
      if (
        type === 'REQ' &&
        Array.isArray(filter?.kinds) &&
        (filter.kinds.every((k: number) => k === 32267 || k === 37195 || k === 7) ||
          (filter.kinds.every((k: number) => k === 0) && filter.authors?.every((a: string) => a === starCatch.author)) ||
          (filter.kinds.every((k: number) => k === 3 || k === 10000) &&
            !filter.authors?.includes(list.pubkey)))
      ) {
        if (filter.kinds.includes(32267)) ws.send(JSON.stringify(['EVENT', id, starCatch.listingEvent]))
        ws.send(JSON.stringify(['EOSE', id]))
        return
      }
      if (type === 'EVENT' && id?.kind === 37195 && id?.pubkey !== list.pubkey) {
        ws.send(JSON.stringify(['OK', id.id, true, '']))
        return
      }
      if (type === 'CLOSE') return
      sent.push(type)
      if (type === 'REQ') {
        expect(filter.authors).toEqual([list.pubkey])
        ws.send(JSON.stringify(['EVENT', id, list]))
        ws.send(JSON.stringify(['EOSE', id]))
      }
    })
  })
  await context.route('https://chat.iris.to/**', (r) =>
    r.fulfill({ contentType: 'text/html', body: 'Chat fixture' }),
  )
  await page.addInitScript(() => {
    let text = ''
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (value: string) => {
          text = value
        },
        readText: async () => text,
      },
    })
  })
  await page.goto(catalog)
  await expect(page.getByRole('link', { name: 'Star Catch', exact: true })).toBeVisible()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('Friends').click()
  await button('Sign in').click()
  await button('Sign in with extension').click()
  await expect(button('Load friends')).toBeVisible()
  expect(sent).toEqual([])
  await button('Load friends').click()
  const filter = page.getByRole('searchbox', { name: 'Find a friend' })
  await filter.fill('riv')
  await button('Invite River').click()
  const invite = catalog + starCatch.unpinnedPlayPath
  const popup = context.waitForEvent('page')
  await button('Copy & open Iris Chat').click()
  const chat = await popup
  await expect(chat).toHaveURL('https://chat.iris.to/#/' + npubEncode(friend))
  await chat.close()
  await page.bringToFront()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(invite)
  expect(sent).toContain('REQ')
  expect(sent.every((t) => ['REQ', 'CLOSE'].includes(t))).toBe(true)
  expect(activity.unexpected).toEqual([])
})

test('sign-in resolves Nostr profile names with extension badge and View profile opens own profile page', async ({
  context,
  page,
  baseURL,
}) => {
  const { finalizeEvent, generateSecretKey, getPublicKey } = await import('nostr-tools/pure')
  const { npubEncode } = await import('nostr-tools/nip19')
  const activity = await offlineOrigins(context, baseURL!)
  const extSk = generateSecretKey()
  const extPk = getPublicKey(extSk)
  const extNpub = npubEncode(extPk)
  const profileEvent = finalizeEvent(
    {
      kind: 0,
      created_at: Math.floor(Date.now() / 1000),
      tags: [],
      content: JSON.stringify({ display_name: 'Sirius', about: 'Building Iris.' }),
    },
    extSk,
  )

  await page.addInitScript((key) => {
    if (location.hostname === 'games.iris.to') {
      Object.assign(window, {
        nostr: {
          getPublicKey: async () => key,
          signEvent: async () => {
            throw Error('No signatures needed.')
          },
        },
      })
    }
  }, extPk)

  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (Array.isArray(filter?.kinds) && filter.kinds.includes(0) && filter.authors?.includes(extPk)) {
        ws.send(JSON.stringify(['EVENT', id, profileEvent]))
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })

  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.goto(catalog)
  await button('Sign in').click()
  await button('Sign in with extension').click()
  await expect(button('Your profile')).toBeVisible()

  await button('Your profile').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('Sirius')
  await expect(dialog).toContainText('Extension')
  await expect(dialog).not.toContainText(/nostr/i)
  await expect(dialog.getByTestId('account-view-profile')).toHaveAttribute('href', `/${extNpub}`)

  await dialog.getByTestId('account-view-profile').click()
  await expect.poll(() => new URL(page.url()).pathname).toBe(`/${extNpub}`)
  await expect(page.getByRole('heading', { name: 'Sirius' })).toBeVisible()

  await page.getByRole('link', { name: 'Settings' }).click()
  const settingsViewProfile = page.getByRole('link', { name: 'View profile', exact: true })
  await expect(settingsViewProfile).toBeVisible()
  await settingsViewProfile.click()
  await expect.poll(() => new URL(page.url()).pathname).toBe(`/${extNpub}`)
  expect(activity.unexpected).toEqual([])
})

test('hex secret key import preserves invalid input, links backup, and removes profiles only after confirmation', async ({
  context,
  page,
  baseURL,
}) => {
  const { generateSecretKey, getPublicKey } = await import('nostr-tools/pure')
  const { npubEncode } = await import('nostr-tools/nip19')
  const activity = await offlineOrigins(context, baseURL!)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const sk = generateSecretKey()
  const hexKey = Buffer.from(sk).toString('hex')
  const npub = npubEncode(getPublicKey(sk))

  await page.goto(catalog)
  await button('Sign in').click()
  await button('Create profile').click()
  await page.getByLabel('What’s your name?').fill('First')
  await button('Create profile').click()
  await expect(button('Your profile')).toBeVisible()

  await button('Your profile').click()
  await button('Sign in with a key').click()
  const keyInput = page.getByLabel('Secret key', { exact: true })
  await keyInput.fill('not-a-valid-key')
  await page.getByRole('dialog').getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(keyInput).toHaveValue('not-a-valid-key')
  await expect(page.getByRole('dialog')).toContainText(/64-character hex/i)

  await keyInput.fill(hexKey)
  await expect(page.getByRole('dialog')).toBeHidden()
  await expect(button('Your profile')).toBeVisible()

  await button('Your profile').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).not.toContainText(/nostr/i)
  const backupLinks = dialog.getByRole('link', { name: 'Backup', exact: true })
  await expect(backupLinks).toHaveCount(2)
  await expect(dialog.locator(`a[href="${login}/#backup=${encodeURIComponent(npub)}"]`)).toBeVisible()

  // Remove inactive "First" profile with inline confirmation
  const firstRow = dialog.getByTestId('account-item').filter({ hasText: 'First' })
  await firstRow.getByTestId('remove-account').click()
  await expect(firstRow.getByTestId('confirm-remove-account')).toBeVisible()
  await firstRow.getByTestId('cancel-remove-account').click()
  await expect(firstRow).toBeVisible()

  await firstRow.getByTestId('remove-account').click()
  await firstRow.getByTestId('confirm-remove-account').click()
  await expect(dialog.getByTestId('account-item')).toHaveCount(1)
  await expect(dialog.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible()

  // Remove active profile signs out cleanly
  const activeRow = dialog.getByTestId('account-item').first()
  await activeRow.getByTestId('remove-account').click()
  await activeRow.getByTestId('confirm-remove-account').click()
  await expect(dialog.getByTestId('account-item')).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: 'Sign out', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(button('Sign in')).toBeVisible()
  expect(activity.unexpected).toEqual([])
})
