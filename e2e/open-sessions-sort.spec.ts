import { expect, test, type Page } from '@playwright/test'
import { SocialGraph } from 'nostr-social-graph'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { gameQuery, playPath } from '../src/haps-address'
import { coolName } from '../src/profile-name'
import { PUBLIC_SOCIAL_ROOT } from '../src/publisher-trust'
import { SESSION_TAG, buildSessionEvent, sessionGameKeyFromSearch } from '../src/sandbox/lobby'
import { buildPublishedWasmGame } from '../tests/wasm-fixture'

async function seedSocialGraph(page: Page, graph: SocialGraph): Promise<void> {
  const bytes = Array.from(await graph.toBinary())
  await page.addInitScript((raw: number[]) => {
    const req = indexedDB.open('iris-games-social-graph', 1)
    req.onupgradeneeded = () => {
      const db = req.result
      const store = db.objectStoreNames.contains('snapshots')
        ? req.transaction!.objectStore('snapshots')
        : db.createObjectStore('snapshots')
      store.put(new Uint8Array(raw), 'current')
    }
    req.onsuccess = () => {
      req.result.close()
    }
  }, bytes)
}

test('Store and in-game Open sessions sort strictly by social graph, filter muted hosts in badge count, and re-sort for signed-in viewer', async ({
  page,
}) => {
  const game = await buildPublishedWasmGame({
    name: 'star-catch',
    title: 'Star Catch',
    description: 'Multiplayer star catch.',
    multiplayer: true,
  })
  const nowSec = Math.floor(Date.now() / 1000)

  const followASk = generateSecretKey()
  const followAPk = getPublicKey(followASk)
  const followBSk = generateSecretKey()
  const followBPk = getPublicKey(followBSk)
  const fofStrongSk = generateSecretKey()
  const fofStrongPk = getPublicKey(fofStrongSk)
  const fofWeakSk = generateSecretKey()
  const fofWeakPk = getPublicKey(fofWeakSk)
  const hop3Sk = generateSecretKey()
  const hop3Pk = getPublicKey(hop3Sk)
  const strangerSk = generateSecretKey()
  const strangerPk = getPublicKey(strangerSk)
  const otherAuthor = getPublicKey(generateSecretKey())
  const otherGame = gameQuery({ author: otherAuthor, name: 'other-game' })
  const anonSk = generateSecretKey()
  const mutedSk = generateSecretKey()
  const mutedPk = getPublicKey(mutedSk)

  // Seed public social graph: PUBLIC_SOCIAL_ROOT -> followA, followB -> fofStrong (2 friends), fofWeak (1 friend) -> hop3
  // Also mute mutedPk under PUBLIC_SOCIAL_ROOT via kind 10000 in the graph.
  const graph = new SocialGraph(PUBLIC_SOCIAL_ROOT)
  graph.setPprMinRankRatio(0)
  graph.addFollower(PUBLIC_SOCIAL_ROOT, game.author)
  graph.addFollower(PUBLIC_SOCIAL_ROOT, followAPk)
  graph.addFollower(PUBLIC_SOCIAL_ROOT, followBPk)
  graph.addFollower(followAPk, fofStrongPk)
  graph.addFollower(followBPk, fofStrongPk)
  graph.addFollower(followAPk, fofWeakPk)
  graph.addFollower(fofWeakPk, hop3Pk)
  // Outgoing edge from unreachable strangerPk keeps strangerPk out-of-graph for guests,
  // while making fofStrongPk a hop-2 friend-of-friend once viewerPk follows strangerPk.
  graph.addFollower(strangerPk, fofStrongPk)
  // Mark mutedPk as muted by PUBLIC_SOCIAL_ROOT via internal mute map (or signed mute event on a viewer;
  // here we test mute via the viewer test below and also test overmuted via 3 direct follows muting mutedPk!).
  const followCSk = generateSecretKey()
  const followCPk = getPublicKey(followCSk)
  graph.addFollower(PUBLIC_SOCIAL_ROOT, followCPk)
  graph.handleEvent(
    [
      finalizeEvent({ kind: 10000, created_at: nowSec, tags: [['p', mutedPk]], content: '' }, followASk),
      finalizeEvent({ kind: 10000, created_at: nowSec, tags: [['p', mutedPk]], content: '' }, followBSk),
      finalizeEvent({ kind: 10000, created_at: nowSec, tags: [['p', mutedPk]], content: '' }, followCSk),
    ],
    true,
  )
  await graph.recalculateFollowDistances(5000, 100000, () => {})

  const query = gameQuery({ author: game.author, name: 'star-catch' })
  const gameKey = sessionGameKeyFromSearch(query)!
  const secret = 'b'.repeat(48)
  let peerIdx = 1
  const makeSession = (sk: Uint8Array, title: string, at: number, anonymous = false, game = query) =>
    finalizeEvent(
      buildSessionEvent({
        gameKey: sessionGameKeyFromSearch(game)!,
        gameQuery: game,
        title,
        access: 'open',
        players: 1,
        maxPlayers: 4,
        peer: '02' + (peerIdx++).toString(16).padStart(64, '0'),
        secret,
        startedAt: at,
        nowSec: at,
        anonymous,
      }),
      sk,
    )

  // Weaker social-graph hosts have newer timestamps so ordering MUST come from the social graph.
  const sessionEvents = [
    // A followed host of a newer, out-of-graph game still ranks after the guest's in-graph game.
    makeSession(followBSk, 'Other Game', nowSec, false, otherGame),
    makeSession(anonSk, 'Anon Room', nowSec - 1, true),
    makeSession(strangerSk, 'Stranger Room', nowSec - 2),
    makeSession(mutedSk, 'Overmuted Room', nowSec - 3),
    makeSession(hop3Sk, 'Hop 3 Room', nowSec - 4),
    makeSession(fofWeakSk, 'FoF Weak Room', nowSec - 5),
    makeSession(fofStrongSk, 'FoF Strong Room', nowSec - 6),
    makeSession(followASk, 'Follow Room', nowSec - 7),
  ]

  // The viewer follows the other publisher and Stranger Eve, and mutes Follow Alice.
  const viewerSk = generateSecretKey()
  const viewerPk = getPublicKey(viewerSk)
  const viewerFollows = finalizeEvent(
    { kind: 3, created_at: nowSec, tags: [['p', strangerPk], ['p', otherAuthor]], content: '' },
    viewerSk,
  )
  const viewerMutes = finalizeEvent(
    { kind: 10000, created_at: nowSec, tags: [['p', followAPk]], content: '' },
    viewerSk,
  )
  const profiles = new Map<string, ReturnType<typeof finalizeEvent>>([
    [followAPk, finalizeEvent({ kind: 0, created_at: nowSec, tags: [], content: JSON.stringify({ name: 'Follow Alice' }) }, followASk)],
    [fofStrongPk, finalizeEvent({ kind: 0, created_at: nowSec, tags: [], content: JSON.stringify({ name: 'FoF Strong' }) }, fofStrongSk)],
    [fofWeakPk, finalizeEvent({ kind: 0, created_at: nowSec, tags: [], content: JSON.stringify({ name: 'FoF Weak' }) }, fofWeakSk)],
    [hop3Pk, finalizeEvent({ kind: 0, created_at: nowSec, tags: [], content: JSON.stringify({ name: 'Hop3 Dave' }) }, hop3Sk)],
    [strangerPk, finalizeEvent({ kind: 0, created_at: nowSec, tags: [], content: JSON.stringify({ name: 'Stranger Eve' }) }, strangerSk)],
  ])

  await seedSocialGraph(page, graph)
  await page.route(/^https:\/\/cdn\.iris\.to\//, async (route) => {
    const hex = route.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    const bytes = hex ? await game.getBlock(hex) : null
    if (!bytes) return route.abort()
    return route.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
  })
  const gameFeeds = new Set<(event: ReturnType<typeof makeSession>) => void>()
  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    const feeds = new Map<string, (event: ReturnType<typeof makeSession>) => void>()
    ws.onClose(() => {
      for (const feed of feeds.values()) gameFeeds.delete(feed)
    })
    ws.onMessage((raw) => {
      const [type, id, filter] = JSON.parse(String(raw))
      if (type === 'CLOSE' && feeds.has(id)) {
        gameFeeds.delete(feeds.get(id)!)
        feeds.delete(id)
      }
      if (type !== 'REQ') return
      if (filter.kinds?.includes(32267)) {
        ws.send(JSON.stringify(['EVENT', id, game.listingEvent]))
      } else if (
        filter.kinds?.includes(30078) &&
        (filter['#t']?.includes(SESSION_TAG) || filter['#t']?.includes(`iris-game:${gameKey}`))
      ) {
        if (filter['#t'].includes(`iris-game:${gameKey}`)) {
          const send = (event: ReturnType<typeof makeSession>) => ws.send(JSON.stringify(['EVENT', id, event]))
          feeds.set(id, send)
          gameFeeds.add(send)
        }
        for (const ev of sessionEvents) ws.send(JSON.stringify(['EVENT', id, ev]))
      } else if (filter.kinds?.includes(0)) {
        for (const author of filter.authors ?? []) {
          const ev = profiles.get(author)
          if (ev) ws.send(JSON.stringify(['EVENT', id, ev]))
        }
      } else if (filter.kinds?.includes(3) || filter.kinds?.includes(10000)) {
        if (filter.authors?.includes(viewerPk)) {
          if (filter.kinds?.includes(3)) ws.send(JSON.stringify(['EVENT', id, viewerFollows]))
          if (filter.kinds?.includes(10000)) ws.send(JSON.stringify(['EVENT', id, viewerMutes]))
        }
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })

  // 1. The public graph prioritizes Star Catch and excludes the overmuted host.
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  const sessionsBtn = page.getByRole('navigation').getByRole('button', { name: 'Open sessions' })
  await expect(sessionsBtn).toContainText('7')

  await sessionsBtn.click()
  const dialog = page.getByRole('dialog', { name: 'Open sessions' })
  await expect(dialog.getByRole('heading')).toHaveText('Open sessions 7')
  await expect(dialog.locator('.row strong')).toHaveText([
    'Follow Room',
    'FoF Strong Room',
    'FoF Weak Room',
    'Hop 3 Room',
    'Stranger Room',
    'Anon Room',
    'Other Game',
  ])
  await expect(dialog).not.toContainText('Overmuted Room')
  const guestName = coolName(getPublicKey(anonSk))
  const guest = dialog.locator('.row').filter({ hasText: 'Anon Room' })
  await expect(guest.locator('.pub-name')).toHaveText(guestName)
  await expect(guest.locator('.pub-avatar')).toBeVisible()
  await expect(guest.locator('.pub-badge, [data-publisher]')).toHaveCount(0)
  await expect(dialog.locator('.row').first().locator('.pub-badge')).toBeVisible()
  await expect(dialog.locator('.row').first().locator('.pub-name')).toHaveText('Follow Alice')
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
  await dialog.getByRole('button', { name: 'Close' }).click()

  // 2. Direct in-game Multiplayer -> Open sessions tab also sorts strictly by social graph.
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(playPath({ author: game.author, name: 'star-catch' }))
  await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready', { timeout: 15000 })
  await page.keyboard.press('Shift+Tab')
  await page.getByRole('button', { name: 'Multiplayer' }).click()
  const mpDialog = page.getByRole('dialog', { name: 'Multiplayer' })
  const sessionsTab = mpDialog.getByRole('tab', { name: 'Open sessions' })
  // The badge is visible from Host and excludes both the muted host and the other game.
  await expect(sessionsTab).toHaveText('Open sessions 6')
  await sessionsTab.click()
  await expect(mpDialog.locator('.session-row .pub-name')).toHaveText([
    'Follow Alice',
    'FoF Strong',
    'FoF Weak',
    'Hop3 Dave',
    'Stranger Eve',
    guestName,
  ])

  // A full room drops off the badge and list without a refresh, even on a narrow screen.
  await page.setViewportSize({ width: 320, height: 680 })
  const guestRoom = sessionEvents.find((e) => e.pubkey === getPublicKey(anonSk))!
  const full = finalizeEvent({
    kind: guestRoom.kind, created_at: nowSec + 1, content: guestRoom.content,
    tags: guestRoom.tags.map((t) => t[0] === 'players' ? ['players', '4', '4'] : t),
  }, anonSk)
  for (const send of gameFeeds) send(full)
  await expect(sessionsTab).toHaveText('Open sessions 5')
  await expect(mpDialog.locator('.session-row')).toHaveCount(5)
  expect(await sessionsTab.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)).toBe(true)
  await mpDialog.getByRole('button', { name: 'Close' }).click()
  await expect.poll(() => gameFeeds.size).toBe(0)
  await page.setViewportSize({ width: 1280, height: 800 })

  // 3. Changing viewers reverses the publisher groups without transferring a badge to a host.
  await page.addInitScript(
    (pubkey) => {
      localStorage.setItem('iris:shared-login:selection', JSON.stringify({ kind: 'shared', pubkey }))
    },
    viewerPk,
  )
  await page.goto('/')
  await page.getByRole('navigation').getByRole('button', { name: 'Open sessions' }).click()
  const signedDialog = page.getByRole('dialog', { name: 'Open sessions' })
  await expect(signedDialog.getByRole('heading')).toHaveText('Open sessions 7')
  await expect(signedDialog.locator('.row strong')).toHaveText([
    'Other Game',
    'Stranger Room',
    'FoF Strong Room',
    'Overmuted Room',
    'Hop 3 Room',
    'FoF Weak Room',
    'Anon Room',
  ])
  await expect(signedDialog.locator('.row').first().locator('.pub-badge')).toHaveCount(0)
  await expect(signedDialog).not.toContainText('Follow Room')
  await expect(signedDialog.locator('.pub-name').nth(1)).toHaveText('Stranger Eve')
  await expect(page.getByRole('navigation').getByRole('button', { name: 'Open sessions' })).toContainText('7')
})
