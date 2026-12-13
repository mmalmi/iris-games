import { expect, test, type BrowserContext } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { SocialGraph } from 'nostr-social-graph'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { decode, npubEncode } from 'nostr-tools/nip19'
import { catalog as buildCatalog, json, upload } from '../tests/haps-fixture'
import { gameQuery, manifestHash } from '../src/haps-address'
import { PUBLIC_SOCIAL_ROOT, computeRelationship } from '../src/publisher-trust'
import { featuredBlock } from './fixtures/featured'

const gamesOrigin = 'https://games.iris.to'
const loginOrigin = 'https://login.iris.to'
const lock = JSON.parse(readFileSync('games.lock.json', 'utf8')) as { publisher: string }
const shelfAuthor = decode(lock.publisher).data as string

// Valid 1x1 PNG bytes for mocked imgproxy avatar responses.
const avatarPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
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

async function offlineGames(context: BrowserContext, baseURL: string) {
  const headers = await readFile('dist/_headers', 'utf8')
  const csp = headers.match(/Content-Security-Policy: (.+)/i)?.[1]
  if (!csp) throw new Error('Missing production CSP')
  const kit = await kitBundle()
  const unexpected: string[] = []
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url())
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
    unexpected.push(url.href)
    return route.abort()
  })
  return unexpected
}

async function samplePublicGraphPublishers() {
  const bin = new Uint8Array(readFileSync('node_modules/nostr-social-graph/data/socialGraph.bin'))
  const graph = await SocialGraph.fromBinary(PUBLIC_SOCIAL_ROOT, bin)
  const direct = '336f319763657d6b0e65a5b5876719e8c8dcdcf9396852be71ee26b73368b29b'
  let trusted = ''
  let friend = ''
  for (const key of graph.getUsersByFollowDistance(2)) {
    const rel = computeRelationship(graph, key, null, PUBLIC_SOCIAL_ROOT)
    if (!trusted && rel.friendsCount > 10 && !rel.muted && !rel.overmuted) trusted = key
    if (!friend && rel.friendsCount >= 1 && rel.friendsCount <= 5 && !rel.muted && !rel.overmuted) friend = key
    if (trusted && friend) break
  }
  return { direct, trusted, friend }
}

async function mockHapsListing(name: string, description: string, key: Uint8Array) {
  const game = {
    ...JSON.parse(readFileSync('examples/pond-hop/game.json', 'utf8')),
    title: name,
  }
  const { blocks, release, put } = await buildCatalog({ 'game.json': json(game) })
  const pkg = { ...release.package, name }
  const created_at = Math.floor(Date.now() / 1000)
  const releaseEvent = finalizeEvent(
    {
      kind: 30078,
      created_at,
      tags: [['d', `haps/release/${name}/1.0.0/iris-game-v1`]],
      content: JSON.stringify({ ...release, package: pkg }),
    },
    key,
  )
  const cid = await put(json(releaseEvent))
  const { payload } = await upload(blocks)
  const head = finalizeEvent(
    {
      kind: 32267,
      created_at,
      tags: [
        ['d', name],
        ['name', name],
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
  return { head, release }
}

test('store cards show publisher small avatars and update checkmarks from signed-in follows across reloads', async ({
  context,
  page,
  baseURL,
}) => {
  const unexpected = await offlineGames(context, baseURL!)
  const viewerSk = generateSecretKey()
  const viewerPubkey = getPublicKey(viewerSk)
  const followList = finalizeEvent(
    {
      kind: 3,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['p', shelfAuthor, '', 'Iris Games']],
      content: '',
    },
    viewerSk,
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
  }, viewerPubkey)

  let followQueries = 0
  await page.routeWebSocket('**/*', (ws) => {
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter.kinds?.includes(3) && filter.authors?.includes(viewerPubkey)) {
        followQueries++
        ws.send(JSON.stringify(['EVENT', id, followList]))
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })

  await page.goto(gamesOrigin)
  const publishers = page.locator(`[data-publisher="${shelfAuthor}"]`)
  await expect(publishers).toHaveCount(2)
  await expect(publishers.first().locator('.iris-avatar')).toBeVisible()
  await expect(publishers.first().locator('[data-testid="social-distance-badge"]')).toHaveCount(0)
  expect(followQueries).toBe(0)

  await page.getByRole('button', { name: 'Friends', exact: true }).click()
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByRole('button', { name: 'Sign in with extension', exact: true }).click()
  await page.getByRole('button', { name: 'Load friends', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Invite Iris Games' })).toBeVisible()
  await page.keyboard.press('Escape')

  const badges = publishers.locator('[data-testid="social-distance-badge"]')
  await expect(badges).toHaveCount(2)
  await expect(badges.first()).toHaveClass(/following/)
  await expect(badges.first()).toHaveAttribute('aria-label', 'Following')

  // Reloading hydrates the persisted graph from IndexedDB with zero follow-list queries.
  const followQueriesBeforeReload = followQueries
  await page.reload()
  await expect(publishers.locator('[data-testid="social-distance-badge"]')).toHaveCount(2)
  await expect(publishers.first().locator('[data-testid="social-distance-badge"]')).toHaveAttribute(
    'aria-label',
    'Following',
  )
  expect(followQueries).toBe(followQueriesBeforeReload)
  expect(unexpected).toEqual([])
})

test('Browse Haps and publisher links render proxied avatars and follow-distance badges without breaking consent', async ({
  page,
}) => {
  const { direct, trusted, friend } = await samplePublicGraphPublishers()
  const knownSk = generateSecretKey()
  const knownPubkey = getPublicKey(knownSk)
  const strangerSk = generateSecretKey()
  const strangerPubkey = getPublicKey(strangerSk)

  const knownListing = await mockHapsListing('star-hop', 'Hop past known stars.', knownSk)
  const strangerListing = await mockHapsListing('void-drift', 'Drift through unknown space.', strangerSk)
  const knownProfile = finalizeEvent(
    {
      kind: 0,
      created_at: Math.floor(Date.now() / 1000),
      content: JSON.stringify({
        display_name: 'Nova Studio',
        picture: 'https://avatars.example/nova.png',
      }),
      tags: [],
    },
    knownSk,
  )

  // Pretend the signed-in viewer follows `knownPubkey` directly and follows PUBLIC_SOCIAL_ROOT
  // (making `direct` a distance-2 friend, while `strangerPubkey` stays unknown).
  const viewerSk = generateSecretKey()
  const viewerPubkey = getPublicKey(viewerSk)
  const viewerFollows = finalizeEvent(
    {
      kind: 3,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ['p', knownPubkey],
        ['p', PUBLIC_SOCIAL_ROOT],
      ],
      content: '',
    },
    viewerSk,
  )

  const externalHttp: string[] = []
  const externalWs: string[] = []
  await page.route(/^https:/, async (route) => {
    const url = route.request().url()
    externalHttp.push(url)
    if (url.startsWith('https://imgproxy.iris.to/')) {
      return route.fulfill({ contentType: 'image/png', body: avatarPng })
    }
    return route.abort()
  })
  await page.routeWebSocket('**/*', (ws) => {
    externalWs.push(ws.url())
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter.kinds?.includes(32267)) {
        ws.send(JSON.stringify(['EVENT', id, knownListing.head]))
        ws.send(JSON.stringify(['EVENT', id, strangerListing.head]))
      } else if (filter.kinds?.includes(0)) {
        if (filter.authors?.includes(knownPubkey)) {
          ws.send(JSON.stringify(['EVENT', id, knownProfile]))
        }
      } else if (filter.kinds?.includes(3) && filter.authors?.includes(viewerPubkey)) {
        ws.send(JSON.stringify(['EVENT', id, viewerFollows]))
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })

  // 1. Publisher-addressed Haps link shows verified public-graph badge BEFORE clicking Play,
  //    with zero external HTTP or WebSocket requests.
  await page.goto('/' + gameQuery({ author: direct, name: 'orbit-run' }))
  const openDialog = page.getByRole('dialog', { name: 'Open game' })
  await expect(openDialog).toBeVisible()
  const directBadge = openDialog.locator(`[data-publisher="${direct}"] [data-testid="social-distance-badge"]`)
  await expect(directBadge).toBeVisible()
  await expect(directBadge).toHaveClass(/following/)
  await expect(directBadge).toHaveAttribute('aria-label', 'Direct connection in the public graph')
  expect(externalHttp).toEqual([])
  expect(externalWs).toEqual([])

  // Distance-2 trusted (>10 friends, gold) and friend (1..10 friends, silver) links also work locally.
  await page.goto('/' + gameQuery({ author: trusted, name: 'gold-game' }))
  await expect(
    openDialog.locator(`[data-publisher="${trusted}"] [data-testid="social-distance-badge"]`),
  ).toHaveClass(/trusted/)
  await page.goto('/' + gameQuery({ author: friend, name: 'silver-game' }))
  await expect(
    openDialog.locator(`[data-publisher="${friend}"] [data-testid="social-distance-badge"]`),
  ).toHaveClass(/friend/)
  expect(externalHttp).toEqual([])
  expect(externalWs).toEqual([])

  // Raw nhash pin link does not verify the publisher and must not render a publisher badge.
  const pin = gameQuery({
    author: direct,
    name: 'orbit-run',
    nhash: manifestHash(knownListing.release.manifest),
  })
  await page.goto('/' + pin)
  await expect(openDialog).toContainText('Content link')
  await expect(openDialog.locator('[data-testid="social-distance-badge"]')).toHaveCount(0)

  // 2. Browse Haps with a signed-in viewer fetches kind-0 avatar (via imgproxy) and viewer follows.
  await page.addInitScript(
    (pubkey) => {
      localStorage.setItem('iris:shared-login:selection', JSON.stringify({ kind: 'shared', pubkey }))
    },
    viewerPubkey,
  )
  await page.setViewportSize({ width: 360, height: 740 })
  await page.goto('/?games')
  await page.getByRole('button', { name: 'Add game' }).click()
  await page.getByRole('button', { name: 'Browse Haps' }).click()
  const hapsDialog = page.getByRole('dialog', { name: 'Haps games' })
  await expect(hapsDialog).toBeVisible()

  const knownRow = hapsDialog.locator(`[data-publisher="${knownPubkey}"]`)
  await expect(knownRow).toContainText('Nova Studio')
  await expect(knownRow.locator('img.iris-avatar-image')).toHaveAttribute(
    'src',
    /^https:\/\/imgproxy\.iris\.to\//,
  )
  await expect(knownRow.locator('[data-testid="social-distance-badge"]')).toHaveClass(/following/)
  await expect(knownRow.locator('[data-testid="social-distance-badge"]')).toHaveAttribute(
    'aria-label',
    'Following',
  )

  const strangerRow = hapsDialog.locator(`[data-publisher="${strangerPubkey}"]`)
  await expect(strangerRow).toContainText(npubEncode(strangerPubkey).slice(0, 12))
  await expect(strangerRow.locator('.iris-minidenticon')).toBeVisible()
  await expect(strangerRow.locator('[data-testid="social-distance-badge"]')).toHaveCount(0)

  // Never contact third-party avatar origins directly.
  expect(externalHttp.some((url) => url.includes('avatars.example'))).toBe(false)
  expect(externalHttp.some((url) => url.startsWith('https://imgproxy.iris.to/'))).toBe(true)

  // Narrow touch viewport has no horizontal overflow.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
  expect(overflow).toBe(false)
})
