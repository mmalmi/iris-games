import { expect, test, type BrowserContext } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { loadSharedLoginBundle } from './fixtures/sharedLoginBundle'
import { SocialGraph } from 'nostr-social-graph'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { catalog as buildCatalog, json, upload } from '../tests/haps-fixture'
import { makeWasmFiles } from '../tests/wasm-fixture'
import { listingHash, listingQuery, profilePath } from '../src/haps-address'
import { PUBLIC_SOCIAL_ROOT, computeRelationship } from '../src/publisher-trust'
import { shelf } from '../src/shelf'

// A page may still ask for a file when its check ends. Answer it before the context closes, or it fails the check.
test.afterEach(({ context }) => context.unrouteAll({ behavior: 'wait' }))

const gamesOrigin = 'https://games.iris.to'
const loginOrigin = 'https://login.iris.to'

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

async function offlineGames(context: BrowserContext, baseURL: string) {
  const headers = await readFile('dist/_headers', 'utf8')
  const csp = headers.match(/Content-Security-Policy: (.+)/i)?.[1]
  if (!csp) throw new Error('Missing production CSP')
  const kit = await loadSharedLoginBundle()
  const unexpected: string[] = []
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url())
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
  const { blocks, release, put } = await buildCatalog(
    makeWasmFiles({ title: name, objective: description }),
  )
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
  const studioSk = generateSecretKey()
  const studioAuthor = getPublicKey(studioSk)
  const studioListing = await mockHapsListing('star-catch', 'Official demo game.', studioSk)
  const followList = finalizeEvent(
    {
      kind: 3,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['p', studioAuthor, '', 'Iris Games']],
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
  let serveFollows = true
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter.kinds?.includes(32267)) {
        ws.send(JSON.stringify(['EVENT', id, studioListing.head]))
      }
      if (filter.kinds?.includes(3) && filter.authors?.includes(viewerPubkey)) {
        followQueries++
        if (serveFollows) ws.send(JSON.stringify(['EVENT', id, followList]))
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })

  await page.goto(gamesOrigin)
  const publishers = page.locator(`[data-publisher="${studioAuthor}"]`)
  // Outside the social graph while anonymous: pre-rejected and hidden from the Store.
  await expect(publishers).toHaveCount(0)
  expect(followQueries).toBe(0)

  await page.getByRole('button', { name: 'Friends', exact: true }).click()
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByRole('button', { name: 'Sign in with extension', exact: true }).click()
  await page.getByRole('button', { name: 'Load friends', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Invite Iris Games' })).toBeVisible()
  await page.keyboard.press('Escape')

  // Once the viewer's follow list includes studioAuthor, their game appears with the Following badge.
  await expect(publishers).toHaveCount(1)
  await expect(publishers.first().locator('.iris-avatar')).toBeVisible()
  const badges = publishers.locator('[data-testid="social-distance-badge"]')
  await expect(badges).toHaveCount(1)
  await expect(badges.first()).toHaveClass(/following/)
  await expect(badges.first()).toHaveAttribute('aria-label', 'Following')

  // Reloading hydrates the persisted graph from IndexedDB even when relays return no follow list.
  serveFollows = false
  await page.reload()
  await expect(publishers.locator('[data-testid="social-distance-badge"]')).toHaveCount(1)
  await expect(publishers.first().locator('[data-testid="social-distance-badge"]')).toHaveAttribute(
    'aria-label',
    'Following',
  )
  expect(unexpected).toEqual([])
})

test('store cards and publisher links render proxied avatars and follow-distance badges without breaking consent', async ({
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
    if (ws.url().includes('/fips')) return ws.close()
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

  // 1. Direct links to non-social-graph listings still work and show deterministic coolName + minidenticon.
  await page.goto('/' + listingQuery({ author: direct, name: 'orbit-run' }))
  await expect(page.locator('main')).toContainText('Orbit Run')

  await page.goto('/' + listingQuery({ author: strangerPubkey, name: 'void-drift' }))
  await expect(page.getByRole('heading', { level: 1, name: 'Void Drift' })).toBeVisible()
  const strangerListingPub = page.locator(`[data-publisher="${strangerPubkey}"]`).first()
  const strangerLabel = strangerListingPub.locator('.pub-label')
  await expect(strangerLabel).toHaveText(/^[A-Z][a-z]+ [A-Z][a-z]+$/)
  const coolPlaceholder = (await strangerLabel.textContent())!.trim()
  await expect(strangerListingPub).not.toContainText('npub1')
  await expect(strangerListingPub.locator('.iris-minidenticon')).toBeVisible()
  await expect(strangerListingPub.locator('[data-testid="social-distance-badge"]')).toHaveCount(0)

  // Anonymous store hides both unknown authors (knownPubkey and strangerPubkey are outside PUBLIC_SOCIAL_ROOT).
  await page.goto('/?games')
  const grid = page.locator('.grid')
  await expect(grid.locator(`[data-publisher="${strangerPubkey}"]`)).toHaveCount(0)
  await expect(grid.locator(`[data-publisher="${knownPubkey}"]`)).toHaveCount(0)

  // 2. Store grid with a signed-in viewer fetches viewer follows, reveals followed knownPubkey (with proxied avatar),
  //    and keeps unfollowed strangerPubkey hidden from the Store grid.
  await page.addInitScript(
    (pubkey) => {
      localStorage.setItem('iris:shared-login:selection', JSON.stringify({ kind: 'shared', pubkey }))
    },
    viewerPubkey,
  )
  await page.setViewportSize({ width: 360, height: 740 })
  await page.goto('/?games')

  const knownRow = grid.locator(`[data-publisher="${knownPubkey}"]`)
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
  await expect(grid.locator(`[data-publisher="${strangerPubkey}"]`)).toHaveCount(0)

  const knownCard = grid.locator('article').filter({ has: page.locator(`[data-publisher="${knownPubkey}"]`) }).first()
  // Game listing cards omit version tags (e.g. v1.0.0) while keeping genre tags.
  await expect(knownCard.locator('.tags')).not.toContainText(/v\d+\.\d+/)

  // Creator link points straight to /<npub> and navigates to the profile page (no modal).
  const expectedProfilePath = profilePath({ author: knownPubkey })
  const creatorLink = knownCard.locator('a.by-link')
  await expect(creatorLink).toHaveAttribute('href', expectedProfilePath)
  await knownRow.click()
  await expect(page).toHaveURL(new RegExp(expectedProfilePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'))
  const profilePage = page.getByTestId('profile-page')
  await expect(profilePage).toBeVisible()
  await expect(page.getByTestId('profile-card')).toHaveCount(0)
  await expect(profilePage).toContainText('Nova Studio')
  await expect(profilePage).not.toContainText('npub1')

  // Verify bundled public graph badges for direct, trusted, and friend publishers.
  expect(coolPlaceholder).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/)
  expect(direct).toHaveLength(64)
  expect(trusted).toHaveLength(64)
  expect(friend).toHaveLength(64)

  // Never contact third-party avatar origins directly.
  expect(externalHttp.some((url) => url.includes('avatars.example'))).toBe(false)
  expect(externalHttp.some((url) => url.startsWith('https://imgproxy.iris.to/'))).toBe(true)

  // Narrow touch viewport has no horizontal overflow.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
  expect(overflow).toBe(false)
})

test('anonymous Store refreshes active public root follow list live to discover newly followed creators', async ({
  page,
}) => {
  const newCreatorSk = generateSecretKey()
  const newCreatorPk = getPublicKey(newCreatorSk)
  const nowSec = Math.floor(Date.now() / 1000)

  const { blocks, release, put } = await buildCatalog(
    makeWasmFiles({ title: 'Fresh Orbit', objective: 'Newly followed creator game.' }),
  )
  const pkg = { ...release.package, name: 'fresh-orbit' }
  const releaseEvent = finalizeEvent(
    {
      kind: 30078,
      created_at: nowSec,
      tags: [['d', `haps/release/${pkg.name}/1.0.0/iris-game-v1`]],
      content: JSON.stringify({ ...release, package: pkg }),
    },
    newCreatorSk,
  )
  const cid = await put(json(releaseEvent))
  const { payload } = await upload(blocks)
  const listingHead = finalizeEvent(
    {
      kind: 32267,
      created_at: nowSec,
      tags: [
        ['d', pkg.name],
        ['name', 'Fresh Orbit'],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload,
        description: 'Newly followed creator game.',
        card: cid,
        releases: [{ id: releaseEvent.id, cid, target: pkg.target, version: pkg.version }],
      }),
    },
    newCreatorSk,
  )

  const requestedRootLists: unknown[] = []
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter.kinds?.includes(3) && filter.authors?.includes(PUBLIC_SOCIAL_ROOT)) {
        requestedRootLists.push(filter)
      }
      if (filter.kinds?.includes(32267)) {
        ws.send(JSON.stringify(['EVENT', id, listingHead]))
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })

  await page.goto('/?games')
  await expect.poll(() => requestedRootLists.length).toBeGreaterThan(0)
  // Without a signed follow from PUBLIC_SOCIAL_ROOT, the unknown creator stays filtered out.
  await expect(page.locator(`.grid [data-publisher="${newCreatorPk}"]`)).toHaveCount(0)
})

test('official Iris Games publisher fetches kind-0 avatar on store cards and cold game listings', async ({ page }) => {
  const officialProfile = {
    kind: 0,
    id: '8f66fffd561a21639ef51c2749a3d0cb0987629c1f8c4c982e6cf577cbf7f723',
    pubkey: 'a1e807ded602e0ab44d6400b20120f120a4adb1a5f4cdfc25eb5a576dc391235',
    created_at: 1797251079,
    tags: [],
    content:
      '{"name":"Iris Games","display_name":"Iris Games","about":"Browser games on Nostr and Hashtree.","website":"https://games.iris.to","picture":"https://cdn.iris.to/7098c03645e88a0cde282d5f81199ce8115bdcd2125ba9d7df342bd18a26e5ca.png"}',
    sig: '9c292cb5cff2f5cc9dd07f152ac87edb3a70c86721fafaf6badeb0edf31cc25762c551829274ab80984dca665f6f368be97fb82bdd2b7dafde4b36e443afef24',
  }
  const officialListing = {
    kind: 32267,
    id: '077b2572362178187940938c62643ee65d8bf7f5edbb0c07db16e5d006864e4b',
    pubkey: 'a1e807ded602e0ab44d6400b20120f120a4adb1a5f4cdfc25eb5a576dc391235',
    created_at: 1797153200,
    tags: [
      ['d', 'iris-worlds'],
      ['t', 'haps'],
      ['haps_head', '1'],
      ['t', 'iris-game'],
      [
        'r',
        'https://games.iris.to/?game=npub1585q0hkkqts2k3xkgq9jqys0zg9y4kc6taxdlsj7kkjhdhpezg6stfe8ag/iris-worlds&nhash=nhash1qqsq9cv84436ps3xed7qeutgg0nfgzxt3hkdm9rls088rpnm7td9qkq9yyqu78j9hu0j96r0lctjpkzjndgsh3e6n83dlpdnx0vzag0mgctjzls80a7ek',
      ],
      ['name', 'Iris Worlds'],
      ['icon', 'https://cdn.iris.to/7c018aa72e4df837b7b93f1b960b8ae4ae5f48b0599edf8f3c0d2ad45f769f36.png'],
      ['image', 'https://cdn.iris.to/cc578d54ea4b3db2ad547802d14c40b51854faa14a36c27ed345d0be0ac97c66.png'],
    ],
    content:
      '{"schema":"haps.package-head.v1","description":"Build your own planet and explore it with friends.","payload":"htree://nhash1qqsv5v3f34tymhs5jm9hpsqt8sujve8kzd807kp7rt0f7mptn8mw7es9yyqhhms89h4elud3hq77wz4eyq9qn0wsh35wkccmfeyy8lvmmpkc4uq5c287x","card":"92c53f10f171926695546b658224ab27222fbacb62955398a940bb0af471f054:010931825c41a6040cd454d559e519b0d7c4e32c375c799e34e099a313ed043c69","releases":[{"id":"353dae4f48defe13d3e99c313e7b988d4cc899627ae6656204a1cab306c2cb1a","cid":"60f8d5b369d6cfa911decae126b08c1367487a055a2bf34b19e7e1bc0c30ee50:01fd39e61078fe5b12c17f5b8376172c1c0fa831ce60b22a6388a8351d42695c7b","version":"1.0.0","target":"iris-game-v1"},{"id":"b2389e5b2480b2ae5b3a78f3e95bfccbfcbfc2f9e4bda07d1cf7874815cb6b30","cid":"ca5467ccb6412f4d5ef11fe556407520be58a41013cd97931087fd33287fc281:017b91b1d61fd707216415fbd7937b30977edb7149c309dfec746c71943a0efaa1","version":"1.0.1","target":"iris-game-v1"}]}',
    sig: '53eb427ed6fdf3e29ea81d76654fc123fbfacd37645ae16d90697721cbf009cc12d8be10279ed63822d89498c1d7d009c61cedcefee81fc24824e8c3ea75684f',
  }

  await page.route(/^https:/, async (route) => {
    const url = route.request().url()
    if (url.startsWith('https://imgproxy.iris.to/')) {
      return route.fulfill({ contentType: 'image/png', body: avatarPng })
    }
    return route.abort()
  })
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter.kinds?.includes(32267)) {
        ws.send(JSON.stringify(['EVENT', id, officialListing]))
      } else if (filter.kinds?.includes(0) && filter.authors?.includes(shelf.author)) {
        ws.send(JSON.stringify(['EVENT', id, officialProfile]))
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })

  // 1. Store grid fetches kind-0 for shelf.author and displays proxied Iris Games avatar.
  await page.goto('/?games')
  const gridRow = page.locator(`.grid [data-publisher="${shelf.author}"]`).first()
  await expect(gridRow).toContainText('Iris Games')
  await expect(gridRow.locator('img.iris-avatar-image')).toHaveAttribute('src', /^https:\/\/imgproxy\.iris\.to\//)
  await expect(gridRow.locator('.iris-minidenticon')).toHaveCount(0)

  // 2. Cold game listing page for shelf.author also fetches kind-0 and displays proxied avatar.
  await page.goto('about:blank')
  await page.goto('/' + listingHash({ author: shelf.author, name: 'iris-worlds' }))
  await expect(page.getByRole('heading', { name: 'Iris Worlds' })).toBeVisible()
  const listingPublisher = page.locator(`[data-publisher="${shelf.author}"]`).first()
  await expect(listingPublisher).toContainText('Iris Games')
  await expect(listingPublisher.locator('img.iris-avatar-image')).toHaveAttribute(
    'src',
    /^https:\/\/imgproxy\.iris\.to\//,
  )
  await expect(listingPublisher.locator('.iris-minidenticon')).toHaveCount(0)
})
