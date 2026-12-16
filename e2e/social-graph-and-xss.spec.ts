import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { npubEncode } from 'nostr-tools/nip19'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { listingPath, playPath, profilePath } from '../src/haps-address'
import { buildSessionEvent, SESSION_TAG } from '../src/sandbox/lobby'
import { shelf } from '../src/shelf'
import { buildPublishedWasmGame } from '../tests/wasm-fixture'

const avatarPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
)

// Signed real-format official listing from shelf.author (outside the bundled static socialGraph.bin).
const officialListing = {
  kind: 32267,
  id: '077b2572362178187940938c62643ee65d8bf7f5edbb0c07db16e5d006864e4b',
  pubkey: shelf.author,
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

async function assertNoXssExecution(page: import('@playwright/test').Page) {
  const result = await page.evaluate(() => {
    const win = window as unknown as Record<string, unknown>
    const polluted = Object.keys(win).filter((k) => k.startsWith('__x'))
    const jsLinks = [...document.querySelectorAll('a[href]')].filter((a) =>
      (a.getAttribute('href') ?? '').trim().toLowerCase().startsWith('javascript:'),
    ).length
    const badImgs = [...document.querySelectorAll('img')].filter(
      (img) => img.getAttribute('src') === 'x' || img.hasAttribute('onerror'),
    ).length
    const badSvgs = [...document.querySelectorAll('svg[onload]')].length
    const badIframes = [...document.querySelectorAll('iframe[srcdoc]')].length
    return { polluted, jsLinks, badImgs, badSvgs, badIframes }
  })
  expect(result).toEqual({
    polluted: [],
    jsLinks: 0,
    badImgs: 0,
    badSvgs: 0,
    badIframes: 0,
  })
}

test('non-social-graph XSS probes are pre-rejected from Store, safely rendered on direct links, and never leak into Store', async ({
  page,
  baseURL,
}) => {
  const csp = readFileSync('dist/_headers', 'utf8').match(/Content-Security-Policy: (.+)/)![1]
  const attackerSk = generateSecretKey()
  const attackerPk = getPublicKey(attackerSk)
  const nowSec = Math.floor(Date.now() / 1000)

  const attackerProfile = finalizeEvent(
    {
      kind: 0,
      created_at: nowSec,
      tags: [],
      content: JSON.stringify({
        name: 'i73317 <img src=x onerror="window.__xv_p_name=1">',
        display_name: 'i73317 <svg onload="window.__xv_p_dn=1"></svg>',
        about:
          'i73317 about\n<img src=x onerror="window.__xv_pm_about=1">\n<svg onload="window.__xv_pm_svg=2"></svg>\n[j](javascript:window.__xv_pm_link=3)\n<b onmouseover=window.__xv_pm_b=6>x</b>\n<iframe srcdoc="<script>parent.__xv_pm_if=4</script>"></iframe>',
        website: 'javascript:window.__xv_p_web=1',
        picture: 'javascript:window.__xv_p_pic=1',
        banner: 'javascript:window.__xv_p_banner=1',
        nip05: 'i73317@<img src=x onerror="window.__xv_p_nip=1">',
        lud16: 'i73317@<img src=x onerror="window.__xv_p_lud=1">',
      }),
    },
    attackerSk,
  )

  const attackerListing = finalizeEvent(
    {
      kind: 32267,
      created_at: nowSec,
      tags: [
        ['d', 'i72100game'],
        ['t', 'haps'],
        ['haps_head', '1'],
        ['t', 'iris-game'],
        ['name', 'i72100g <img src=x onerror="window.__x_name=1">'],
        ['summary', 'i72100g summary <img src=x onerror="window.__x_sum=1"> [s](javascript:window.__x_sum2=1)'],
        [
          'description',
          'i72100g about <img src=x onerror="window.__x_desc=1">\n\n[d](javascript:window.__x_desc2=1)\n\n<svg onload="window.__x_desc3=1"></svg>\n\n## h2 i72100',
        ],
        ['icon', 'javascript:window.__x_icon=1'],
        ['image', 'https://cdn.iris.to/' + 'f'.repeat(64) + '.webp'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        description: 'i72100 head <img src=x onerror=window.__x_head=1> <svg onload=window.__x_head2=1>',
        payload:
          'htree://nhash1qqsq3vajjyhjuayrep3cn0yg9qvwuhsj69n4w25da7lpm2fxteqvc0c9yyq5hedwelazn8lra94n9rjzrtnggwaq3lnu8asl82pe6vzxe9s3a2qessgah',
        releases: [
          {
            id: 'a'.repeat(64),
            cid: 'b'.repeat(64) + ':' + 'c'.repeat(64),
            version: '0.1.0',
            target: 'iris-game-v1',
          },
        ],
      }),
    },
    attackerSk,
  )

  const profileRequests: string[] = []
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (url.origin === baseURL) {
      const response = await page.request.get(url.href)
      return route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': csp } })
    }
    if (url.origin === 'https://imgproxy.iris.to') {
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
        if (!filter.authors || filter.authors.includes(attackerPk)) {
          ws.send(JSON.stringify(['EVENT', id, attackerListing]))
        }
        if (!filter.authors || filter.authors.includes(shelf.author)) {
          ws.send(JSON.stringify(['EVENT', id, officialListing]))
        }
      } else if (filter.kinds?.includes(0)) {
        for (const a of filter.authors ?? []) profileRequests.push(a)
        if (filter.authors?.includes(attackerPk)) {
          ws.send(JSON.stringify(['EVENT', id, attackerProfile]))
        }
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })

  // 1. Store hides non-social-graph game while showing official shelf.author game;
  //    and never requests kind-0 profile for the rejected out-of-graph author.
  await page.goto('/')
  await expect(page.getByRole('link', { name: 'Iris Worlds', exact: true })).toBeVisible()
  await expect(page.locator('.grid')).not.toContainText('i72100g')
  expect(profileRequests).not.toContain(attackerPk)
  await assertNoXssExecution(page)

  // 2. Direct link to non-social-graph game listing works, renders XSS payloads as literal text, sets noindex.
  await page.goto(listingPath({ author: attackerPk, name: 'i72100game' }))
  await expect(page.getByRole('heading', { level: 1 })).toContainText('i72100g <img src=x onerror=')
  await expect(page.locator('.md-content')).toContainText('i72100g about <img src=x onerror="window.__x_desc=1">')
  await expect(page.locator('.md-content h2')).toHaveText('h2 i72100')
  await expect(page.locator(`[data-publisher="${attackerPk}"]`)).toContainText('i73317 <svg onload=')
  await expect(page.locator(`[data-publisher="${attackerPk}"] .iris-minidenticon`)).toBeVisible()
  expect(await page.evaluate(() => document.querySelector('meta[name="robots"]')?.getAttribute('content'))).toBe(
    'noindex',
  )
  await assertNoXssExecution(page)

  // 3. Direct link to non-social-graph profile works, renders XSS payloads literally, and lists their games.
  await page.goto(profilePath({ author: attackerPk }))
  await expect(page.getByRole('heading', { level: 1 })).toContainText('i73317 <svg onload=')
  await expect(page.getByTestId('profile-page-about')).toContainText('<iframe srcdoc=')
  await expect(page.locator('.games-section')).toContainText('i72100g <img src=x onerror=')
  expect(await page.evaluate(() => document.querySelector('meta[name="robots"]')?.getAttribute('content'))).toBe(
    'noindex',
  )
  await assertNoXssExecution(page)

  // 4. Returning to Store after visiting direct links must NOT leak the non-social-graph game into Store or sessionStorage.
  await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Store' }).click()
  await expect(page.getByRole('link', { name: 'Iris Worlds', exact: true })).toBeVisible()
  await expect(page.locator('.grid')).not.toContainText('i72100g')
  const cachedAuthors = await page.evaluate(() => {
    const raw = JSON.parse(sessionStorage.getItem('iris-games.discovered.v2') || '[]') as Array<{ author: string }>
    return raw.map((x) => x.author)
  })
  expect(cachedAuthors).not.toContain(attackerPk)
  await assertNoXssExecution(page)
  await page.unrouteAll({ behavior: 'wait' })
})

test('direct play links work for non-social-graph games, following reveals them in Store, and Open Sessions keep randos', async ({
  page,
}) => {
  const indieSk = generateSecretKey()
  const indiePk = getPublicKey(indieSk)
  const indieGame = await buildPublishedWasmGame({
    key: indieSk,
    name: 'indie-quest',
    title: 'Indie Quest',
    description: 'Brand new indie game outside the public graph.',
  })

  const randoSk = generateSecretKey()
  const randoPk = getPublicKey(randoSk)
  const nowSec = Math.floor(Date.now() / 1000)
  const openSession = finalizeEvent(
    buildSessionEvent({
      gameKey: `${indiePk}/indie-quest`,
      gameQuery: `?game=${npubEncode(indiePk)}/indie-quest`,
      title: 'Indie Quest Open Lobby',
      access: 'open',
      players: 1,
      peer: '02' + '1'.repeat(64),
      secret: 'a'.repeat(48),
      startedAt: nowSec,
      nowSec,
      anonymous: true,
    }),
    randoSk,
  )

  const viewerSk = generateSecretKey()
  const viewerPk = getPublicKey(viewerSk)
  const viewerFollows = finalizeEvent(
    {
      kind: 3,
      created_at: nowSec,
      tags: [['p', indiePk, '', 'Indie Dev']],
      content: '',
    },
    viewerSk,
  )

  await page.route(/^https:\/\/cdn\.iris\.to\//, async (route) => {
    const hex = route.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    const bytes = hex ? await indieGame.getBlock(hex) : null
    if (!bytes) return route.abort()
    return route.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
  })

  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type !== 'REQ') return
      if (filter.kinds?.includes(32267)) {
        if (!filter.authors || filter.authors.includes(indiePk)) {
          ws.send(JSON.stringify(['EVENT', id, indieGame.listingEvent]))
        }
        if (!filter.authors || filter.authors.includes(shelf.author)) {
          ws.send(JSON.stringify(['EVENT', id, officialListing]))
        }
      } else if (filter.kinds?.includes(30078) && filter['#t']?.includes(SESSION_TAG)) {
        ws.send(JSON.stringify(['EVENT', id, openSession]))
      } else if (filter.kinds?.includes(3) && filter.authors?.includes(viewerPk)) {
        ws.send(JSON.stringify(['EVENT', id, viewerFollows]))
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })

  // 1. Direct play link works for a non-social-graph game.
  await page.goto(playPath({ author: indiePk, name: 'indie-quest' }))
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15000 })

  // 2. Returning to Store hides the non-social-graph game from Store library while Open Sessions still shows rando lobby.
  await page.keyboard.press('Shift+Tab')
  await page.getByRole('link', { name: 'Games', exact: true }).click()
  await expect(page.getByRole('link', { name: 'Iris Worlds', exact: true })).toBeVisible()
  await expect(page.locator('.grid')).not.toContainText('Indie Quest')
  await expect(page.getByRole('button', { name: /Open sessions/i })).toContainText('1')
  await page.getByRole('button', { name: /Open sessions/i }).click()
  await expect(page.getByText('Indie Quest Open Lobby')).toBeVisible()
  await page.keyboard.press('Escape')

  // 3. Signing in with a viewer who follows indiePk makes Indie Quest appear in the Store grid!
  await page.addInitScript(
    (pubkey) => {
      localStorage.setItem('iris:shared-login:selection', JSON.stringify({ kind: 'shared', pubkey }))
    },
    viewerPk,
  )
  await page.setViewportSize({ width: 360, height: 740 })
  await page.goto('/')
  await expect(page.getByRole('link', { name: 'Indie Quest', exact: true })).toBeVisible()
  await expect(
    page.locator(`.grid [data-publisher="${indiePk}"] [data-testid="social-distance-badge"]`),
  ).toHaveAttribute('aria-label', 'Following')
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
  expect(randoPk).toHaveLength(64)
})
