import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { loadSharedLoginBundle } from './fixtures/sharedLoginBundle'
import { SocialGraph } from 'nostr-social-graph'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import {
  COMMENT_KIND,
  DELETION_KIND,
  REACTION_KIND,
  buildCommentDraft,
  buildCommentLikeDraft,
  gameCommentAnchor,
} from '../src/comments'
import { playerDirectory, playerDraft } from '../src/game-players'
import { buildGameLikeDraft, gameLikeCoordinate } from '../src/game-likes'
import { listingPath } from '../src/haps-address'
import { PUBLIC_SOCIAL_ROOT } from '../src/publisher-trust'
import { buildPublishedWasmGame, type PublishedWasmGame } from '../tests/wasm-fixture'

// A page may still ask for a file when its check ends. Answer it before the context closes, or it fails the check.
test.afterEach(({ context }) => context.unrouteAll({ behavior: 'wait' }))

const gamesOrigin = 'https://games.iris.to'
const loginOrigin = 'https://login.iris.to'

const bridge = `<!doctype html><script type="module">
  import { createSharedLoginBridgeHost, createSharedLoginVault } from '/identity.js'
  const vault = createSharedLoginVault({
    readState: async () => JSON.parse(sessionStorage.getItem('test-vault')) || { identities: [] },
    writeState: async value => sessionStorage.setItem('test-vault', JSON.stringify(value)),
  })
  createSharedLoginBridgeHost({ vault, allowedOrigins: ['${gamesOrigin}'] }).start()
</script>`

async function seedGraph(page: Page, graph: SocialGraph) {
  const bytes = Array.from(await graph.toBinary())
  await page.addInitScript((raw: number[]) => {
    try {
      const req = indexedDB.open('iris-games-social-graph', 1)
      req.onupgradeneeded = () => {
        const db = req.result
        const store = db.objectStoreNames.contains('snapshots')
          ? req.transaction!.objectStore('snapshots')
          : db.createObjectStore('snapshots')
        store.put(new Uint8Array(raw), 'current')
      }
      req.onsuccess = () => req.result.close()
    } catch {
      /* Ignore opaque origins. */
    }
  }, bytes)
}

async function offlineGamesOrigin(context: BrowserContext, baseURL: string, games: PublishedWasmGame[] = []) {
  const headers = await readFile('dist/_headers', 'utf8')
  const csp = headers.match(/Content-Security-Policy: (.+)/i)?.[1]
  if (!csp) throw new Error('Missing production CSP')
  const kit = await loadSharedLoginBundle()
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    const hex = url.href.match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    if (hex) {
      for (const g of games) {
        const bytes = await g.getBlock(hex)
        if (bytes) {
          return route.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
        }
      }
      return route.abort()
    }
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

function matchesFilter(event: Event, filter: Record<string, unknown>): boolean {
  const kinds = filter.kinds as number[] | undefined
  if (kinds && !kinds.includes(event.kind)) return false
  const authors = filter.authors as string[] | undefined
  if (authors && !authors.includes(event.pubkey)) return false
  for (const [key, rawValues] of Object.entries(filter)) {
    if (!key.startsWith('#') || !Array.isArray(rawValues)) continue
    const tagName = key.slice(1)
    const wanted = new Set(rawValues as string[])
    if (!event.tags.some((t) => t[0] === tagName && wanted.has(t[1]))) return false
  }
  return true
}

test('game listing comments filter out overmuted/out-of-graph users and likes, sort Top/Newest, and support posting, replying, liking, and unliking', async ({
  context,
  page,
  baseURL,
}) => {
  const errors: string[] = []
  page.on('pageerror', (err) => errors.push(err.message))

  const now = Math.floor(Date.now() / 1000)
  const game = await buildPublishedWasmGame({
    name: 'sky-glider',
    title: 'Sky Glider',
    description: 'Glide across floating islands.',
    createdAt: now - 3600,
  })
  const pubSk = game.key
  const pubPk = game.author

  const aliceSk = generateSecretKey()
  const alicePk = getPublicKey(aliceSk)
  const bobSk = generateSecretKey()
  const bobPk = getPublicKey(bobSk)
  const carolSk = generateSecretKey()
  const carolPk = getPublicKey(carolSk)
  const overmutedSk = generateSecretKey()
  const overmutedPk = getPublicKey(overmutedSk)
  const outsiderSk = generateSecretKey()
  const muterSks = [generateSecretKey(), generateSecretKey(), generateSecretKey(), generateSecretKey()]
  const muterPks = muterSks.map((sk) => getPublicKey(sk))

  const graph = new SocialGraph(PUBLIC_SOCIAL_ROOT)
  graph.addFollower(PUBLIC_SOCIAL_ROOT, pubPk)
  graph.addFollower(PUBLIC_SOCIAL_ROOT, alicePk)
  for (const muterPk of muterPks) graph.addFollower(PUBLIC_SOCIAL_ROOT, muterPk)
  graph.handleEvent(
    [
      finalizeEvent(
        { kind: 3, created_at: now - 600, tags: [['p', bobPk], ['p', overmutedPk]], content: '' },
        aliceSk,
      ),
      finalizeEvent({ kind: 3, created_at: now - 600, tags: [['p', carolPk]], content: '' }, bobSk),
      ...muterSks.map((sk) =>
        finalizeEvent({ kind: 10000, created_at: now - 600, tags: [['p', overmutedPk]], content: '' }, sk),
      ),
    ],
    true,
  )

  const anchor = gameCommentAnchor(pubPk, game.name)
  const cAlice = finalizeEvent(buildCommentDraft(anchor, 'Smooth glider physics on desktop.', undefined, game.version, now - 300), aliceSk)
  const cBob = finalizeEvent(buildCommentDraft(anchor, 'Best trick: dive before updrafts!', undefined, game.version, now - 200), bobSk)
  const cCarol = finalizeEvent(buildCommentDraft(anchor, 'Just tried this, super relaxing.', undefined, game.version, now - 30), carolSk)
  const cPubReply = finalizeEvent(
    buildCommentDraft(anchor, 'Glad you found the updraft boost!', { id: cBob.id, pubkey: bobPk }, '', now - 120),
    pubSk,
  )
  const cOvermuted = finalizeEvent(buildCommentDraft(anchor, 'OVERMUTED SPAM MESSAGE', undefined, game.version, now - 20), overmutedSk)
  const cOutsider = finalizeEvent(buildCommentDraft(anchor, 'OUTSIDER BOT MESSAGE', undefined, game.version, now - 10), outsiderSk)

  // Likes: 2 valid in-graph likes on Bob's comment; 2 invalid (overmuted + outsider) likes on Carol's comment.
  const lBob1 = finalizeEvent(buildCommentLikeDraft({ id: cBob.id, pubkey: bobPk }, now - 150), aliceSk)
  const lBob2 = finalizeEvent(buildCommentLikeDraft({ id: cBob.id, pubkey: bobPk }, now - 140), carolSk)
  const lCarolOvermuted = finalizeEvent(buildCommentLikeDraft({ id: cCarol.id, pubkey: carolPk }, now - 15), overmutedSk)
  const lCarolOutsider = finalizeEvent(buildCommentLikeDraft({ id: cCarol.id, pubkey: carolPk }, now - 12), outsiderSk)

  const profileEvents: Event[] = [
    finalizeEvent({ kind: 0, created_at: now - 500, tags: [], content: JSON.stringify({ name: 'Sky Studio' }) }, pubSk),
    finalizeEvent({ kind: 0, created_at: now - 500, tags: [], content: JSON.stringify({ name: 'Alice' }) }, aliceSk),
    finalizeEvent({ kind: 0, created_at: now - 500, tags: [], content: JSON.stringify({ name: 'Bob' }) }, bobSk),
    finalizeEvent({ kind: 0, created_at: now - 500, tags: [], content: JSON.stringify({ name: 'Carol' }) }, carolSk),
  ]

  const directory = playerDirectory(pubPk, game.name)
  const relayEvents: Event[] = [
    game.listingEvent,
    finalizeEvent(playerDraft(directory, 'Cloud Harbor', now - 20), bobSk),
    finalizeEvent(playerDraft(directory, '', now - 19), carolSk),
    finalizeEvent(playerDraft(directory, 'Hidden Harbor', now - 18), overmutedSk),
    finalizeEvent(playerDraft(directory, 'Hidden Harbor', now - 17), outsiderSk),
    ...profileEvents,
    cAlice,
    cBob,
    cCarol,
    cPubReply,
    cOvermuted,
    cOutsider,
    lBob1,
    lBob2,
    lCarolOvermuted,
    lCarolOutsider,
  ]
  const publishedEvents: Event[] = []

  await seedGraph(page, graph)
  await offlineGamesOrigin(context, baseURL!, [game])

  await context.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw))
      const [type] = msg
      if (type === 'REQ') {
        const [, subId, ...filters] = msg
        const sent = new Set<string>()
        for (const ev of relayEvents) {
          if (sent.has(ev.id)) continue
          if (filters.some((f: Record<string, unknown>) => matchesFilter(ev, f))) {
            sent.add(ev.id)
            ws.send(JSON.stringify(['EVENT', subId, ev]))
          }
        }
        ws.send(JSON.stringify(['EOSE', subId]))
      } else if (type === 'EVENT') {
        const [, ev] = msg as [string, Event]
        if (!relayEvents.some((e) => e.id === ev.id)) {
          relayEvents.push(ev)
          publishedEvents.push(ev)
        }
        ws.send(JSON.stringify(['OK', ev.id, true, '']))
      }
    })
  })

  await page.goto(gamesOrigin + listingPath({ author: pubPk, name: game.name }))

  const commentsSection = page.getByTestId('game-comments')
  await expect(commentsSection).toBeVisible()
  await expect(commentsSection.getByTestId('comments-count')).toHaveText('4')

  // Overmuted and out-of-graph spam comments must never render.
  await expect(commentsSection).not.toContainText('OVERMUTED SPAM MESSAGE')
  await expect(commentsSection).not.toContainText('OUTSIDER BOT MESSAGE')

  // Bob's comment shows 2 valid likes + Publisher reply; Carol's comment shows 0 likes (bot/overmuted likes ignored).
  const bobLikeBtn = commentsSection.getByTestId(`comment-like-${cBob.id}`)
  const carolLikeBtn = commentsSection.getByTestId(`comment-like-${cCarol.id}`)
  await expect(bobLikeBtn).toContainText('2')
  await expect(carolLikeBtn).not.toContainText('1')
  await expect(carolLikeBtn).not.toContainText('2')
  await expect(commentsSection).toContainText('Glad you found the updraft boost!')

  // Top sort order: Bob (2 likes) -> Alice (0 likes, direct follow) -> Carol (0 likes, hop 3).
  const topIds = async () =>
    commentsSection
      .locator('.thread-list > .comment-card')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-comment-id')))

  await expect.poll(topIds).toEqual([cBob.id, cAlice.id, cCarol.id])

  // Switch to Newest sort: Carol -> Bob -> Alice.
  await commentsSection.getByRole('button', { name: 'Newest', exact: true }).click()
  await expect.poll(topIds).toEqual([cCarol.id, cBob.id, cAlice.id])

  // Switch back to Top.
  await commentsSection.getByRole('button', { name: 'Top', exact: true }).click()
  await expect.poll(topIds).toEqual([cBob.id, cAlice.id, cCarol.id])

  // A directory entry requires an explicit publish action. Comments and
  // playtime must never register anyone as a player.
  const players = page.getByTestId('game-players')
  const publishedPlayers = () => publishedEvents.filter(e => e.tags.some(t => t[1] === 'iris-game-player'))
  await players.getByRole('button', { name: 'Players' }).click()
  await expect(players).toContainText('Cloud Harbor')
  await expect(players).toContainText('Carol')
  await expect(players).not.toContainText('Hidden Harbor')
  await players.getByRole('button', { name: 'Creations' }).click()
  await expect(players).not.toContainText('Carol')
  await expect(players).toContainText('Cloud Harbor')
  await players.getByRole('button', { name: 'Creations' }).click()
  await players.getByRole('button', { name: 'Players' }).click()
  expect(publishedPlayers()).toHaveLength(0)

  // Sign in via shared Iris login prompt inside the comments card.
  await commentsSection.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByRole('button', { name: 'Create profile', exact: true }).click()
  await page.getByLabel('What’s your name?').fill('Nova')
  await page.getByRole('button', { name: 'Create profile', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Your profile', exact: true })).toBeVisible()

  // Composer shows the signed-in author's avatar and name (without Nostr jargon).
  await expect(commentsSection.getByTestId('comment-composer-author')).toContainText('Nova')
  await expect(commentsSection).not.toContainText(/nostr/i)

  // Post a top-level comment.
  await commentsSection.getByPlaceholder('Write a comment…').fill('Love the mountain wind audio!')
  await commentsSection.getByRole('button', { name: 'Comment', exact: true }).click()
  await expect(commentsSection).toContainText('Love the mountain wind audio!')
  await expect(commentsSection.getByTestId('comments-count')).toHaveText('5')

  const postedTop = publishedEvents.find((e) => e.kind === COMMENT_KIND && e.content === 'Love the mountain wind audio!')
  expect(postedTop).toBeTruthy()
  expect(postedTop!.tags).toContainEqual(['A', anchor.coordinate])
  expect(postedTop!.tags).toContainEqual(['K', '32267'])
  expect(postedTop!.tags).toContainEqual(['P', pubPk])
  expect(postedTop!.tags).toContainEqual(['a', anchor.coordinate])
  expect(postedTop!.tags).toContainEqual(['k', '32267'])
  expect(postedTop!.tags).toContainEqual(['p', pubPk])
  expect(postedTop!.tags).toContainEqual(['i', game.name])
  expect(postedTop!.tags).toContainEqual(['v', game.version])

  // Reply to Alice's comment.
  const aliceCard = commentsSection.locator(`.comment-card[data-comment-id="${cAlice.id}"]`)
  await aliceCard.getByRole('button', { name: 'Reply', exact: true }).click()
  await aliceCard.getByPlaceholder('Write a reply…').fill('Works great with gamepad too!')
  await aliceCard.getByRole('button', { name: 'Reply', exact: true }).last().click()
  await expect(aliceCard).toContainText('Works great with gamepad too!')

  const postedReply = publishedEvents.find(
    (e) => e.kind === COMMENT_KIND && e.content === 'Works great with gamepad too!',
  )
  expect(postedReply).toBeTruthy()
  expect(postedReply!.tags).toContainEqual(['e', cAlice.id])
  expect(postedReply!.tags).toContainEqual(['k', '1111'])
  expect(postedReply!.tags).toContainEqual(['p', alicePk])

  // Like the game itself -> likes immediately with no confirmation popup.
  const gameLikeBtn = page.getByTestId('game-like-button')
  await expect(gameLikeBtn).toBeVisible()
  await expect(gameLikeBtn).toHaveAttribute('title', 'Public like')
  await gameLikeBtn.click()
  await expect(page.getByTestId('public-like-confirm')).toHaveCount(0)
  await expect(gameLikeBtn).toHaveAttribute('aria-pressed', 'true')
  await expect(gameLikeBtn).toContainText('1')

  const expectedGameCoord = gameLikeCoordinate(pubPk, game.name)
  const postedGameLike = publishedEvents.find(
    (e) =>
      e.kind === REACTION_KIND &&
      e.tags.some((t) => t[0] === 'a' && t[1] === expectedGameCoord) &&
      e.tags.some((t) => t[0] === 'k' && t[1] === '32267'),
  )
  expect(postedGameLike).toBeTruthy()
  expect(postedGameLike!.content).toBe('+')

  // Unlike the game -> NIP-09 kind 5 referencing the game like event.
  await gameLikeBtn.click()
  await expect(gameLikeBtn).toHaveAttribute('aria-pressed', 'false')
  await expect(gameLikeBtn).toContainText('Like')
  const postedGameUnlike = publishedEvents.find(
    (e) => e.kind === DELETION_KIND && e.tags.some((t) => t[0] === 'e' && t[1] === postedGameLike!.id),
  )
  expect(postedGameUnlike).toBeTruthy()

  // Like Carol's comment directly without a confirmation dialog.
  await carolLikeBtn.click()
  await expect(page.getByTestId('public-like-confirm')).toHaveCount(0)
  await expect(carolLikeBtn).toHaveAttribute('aria-pressed', 'true')
  await expect(carolLikeBtn).toContainText('1')
  const postedLike = publishedEvents.find(
    (e) => e.kind === REACTION_KIND && e.tags.some((t) => t[0] === 'e' && t[1] === cCarol.id),
  )
  expect(postedLike).toBeTruthy()
  expect(postedLike!.content).toBe('+')
  expect(postedLike!.tags).toContainEqual(['k', '1111'])

  // Unlike Carol's comment -> count drops back to 0, NIP-09 kind 5 published referencing the kind 7 event.
  await carolLikeBtn.click()
  await expect(carolLikeBtn).toHaveAttribute('aria-pressed', 'false')
  await expect(carolLikeBtn).not.toContainText('1')
  const postedUnlike = publishedEvents.find(
    (e) => e.kind === DELETION_KIND && e.tags.some((t) => t[0] === 'e' && t[1] === postedLike!.id),
  )
  expect(postedUnlike).toBeTruthy()
  expect(postedUnlike!.tags).toContainEqual(['k', '7'])

  const listings = page.getByTestId('game-players')
  await listings.getByRole('button', { name: 'Players' }).click()
  await listings.getByRole('button', { name: 'List me' }).click()
  await listings.getByLabel('Creation name').fill('Silver Lake')
  expect(publishedPlayers()).toHaveLength(0)
  await listings.getByRole('button', { name: 'Publish' }).click()
  await expect(listings).toContainText('Silver Lake')
  await expect(listings).toContainText('Nova')
  expect(publishedPlayers()).toHaveLength(1)
  expect(publishedPlayers()[0].tags).toContainEqual(['a', anchor.coordinate])
  await listings.getByRole('button', { name: 'Edit listing' }).click()
  await listings.getByRole('button', { name: 'Unlist' }).click()
  await expect(listings).not.toContainText('Silver Lake')
  await expect(listings.getByRole('button', { name: 'List me' })).toBeVisible()
  expect(publishedPlayers()).toHaveLength(2)
  expect(publishedPlayers()[1].tags).toContainEqual(['status', 'unlisted'])
  expect(publishedPlayers()[1].content).toBe('')

  expect(errors).toEqual([])
})

test('Featured, Hot and For you rank in-graph liked games higher while ignoring out-of-graph likes', async ({
  context,
  page,
  baseURL,
}) => {
  const now = Math.floor(Date.now() / 1000)
  const devSk = generateSecretKey()
  const devPk = getPublicKey(devSk)
  const fan1Sk = generateSecretKey()
  const fan1Pk = getPublicKey(fan1Sk)
  const fan2Sk = generateSecretKey()
  const fan2Pk = getPublicKey(fan2Sk)
  const fan3Sk = generateSecretKey()
  const fan3Pk = getPublicKey(fan3Sk)
  const outsiderSk = generateSecretKey()

  const newerUnliked = await buildPublishedWasmGame({
    key: devSk,
    name: 'newer-unliked',
    title: 'Newer Unliked',
    description: 'Newer game with only bot likes.',
    images: [`https://cdn.iris.to/${'aa'.repeat(32)}.png`],
    createdAt: now - 30,
  })
  const third = await buildPublishedWasmGame({
    key: devSk,
    name: 'another-game',
    title: 'Another Game',
    images: [`https://cdn.iris.to/${'bb'.repeat(32)}.png`],
    createdAt: now - 3600,
  })
  const olderLoved = await buildPublishedWasmGame({
    key: devSk,
    name: 'older-loved',
    title: 'Older Loved',
    description: 'Older game loved by friends in the social graph.',
    images: [`https://cdn.iris.to/${'cc'.repeat(32)}.png`],
    createdAt: now - 86_400 * 7,
  })

  const graph = new SocialGraph(PUBLIC_SOCIAL_ROOT)
  graph.addFollower(PUBLIC_SOCIAL_ROOT, devPk)
  graph.addFollower(PUBLIC_SOCIAL_ROOT, fan1Pk)
  graph.addFollower(PUBLIC_SOCIAL_ROOT, fan2Pk)
  graph.addFollower(PUBLIC_SOCIAL_ROOT, fan3Pk)

  const relayEvents: Event[] = [
    newerUnliked.listingEvent,
    olderLoved.listingEvent,
    third.listingEvent,
    // 3 valid in-graph likes on Older Loved
    finalizeEvent(buildGameLikeDraft({ author: devPk, packageName: olderLoved.name }, now - 100), fan1Sk),
    finalizeEvent(buildGameLikeDraft({ author: devPk, packageName: olderLoved.name }, now - 90), fan2Sk),
    finalizeEvent(buildGameLikeDraft({ author: devPk, packageName: olderLoved.name }, now - 80), fan3Sk),
    // 1 outsider bot like on Newer Unliked -> must NOT count or boost!
    finalizeEvent(buildGameLikeDraft({ author: devPk, packageName: newerUnliked.name }, now - 20), outsiderSk),
  ]

  await seedGraph(page, graph)
  await offlineGamesOrigin(context, baseURL!, [newerUnliked, olderLoved, third])
  await context.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw))
      if (msg[0] === 'REQ') {
        const [, subId, ...filters] = msg
        const sent = new Set<string>()
        for (const ev of relayEvents) {
          if (sent.has(ev.id)) continue
          if (filters.some((f: Record<string, unknown>) => matchesFilter(ev, f))) {
            sent.add(ev.id)
            ws.send(JSON.stringify(['EVENT', subId, ev]))
          }
        }
        ws.send(JSON.stringify(['EOSE', subId]))
      }
    })
  })

  await page.goto(gamesOrigin + '/')
  const titles = () => page.locator('.grid article h3').allTextContents()
  await expect(page.getByRole('link', { name: 'Older Loved', exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Newer Unliked', exact: true })).toBeVisible()

  // Older Loved displays its 3 in-graph likes pill neutrally (not liked by viewer); Newer Unliked shows no like pill (bot ignored).
  const lovedCard = page.locator('.grid article', { has: page.getByRole('link', { name: 'Older Loved', exact: true }) })
  const unlikedCard = page.locator('.grid article', { has: page.getByRole('link', { name: 'Newer Unliked', exact: true }) })
  const lovedLikes = lovedCard.locator('.tags .likes')
  await expect(lovedLikes).toHaveText('3')
  await expect(lovedLikes).not.toHaveClass(/\bliked\b/)
  await expect(lovedLikes).toHaveAttribute('title', 'Public likes in your network')
  await expect(lovedLikes.locator('svg')).toHaveAttribute('fill', 'none')
  await expect(unlikedCard.locator('.tags .likes')).toHaveCount(0)
  await expect(page.locator('.grid article')).toHaveCount(3)
  const featured = page.getByTestId('featured-carousel')
  await expect(featured.getByRole('button', { name: /^Feature / })).toHaveCount(2)
  await expect(page.getByTestId('featured-carousel-active').locator('h2')).toHaveText('Older Loved')

  // In both For you and Hot, Older Loved (3 in-graph likes) ranks ahead of Newer Unliked (0 valid likes).
  await expect.poll(async () => {
    const list = await titles()
    return list.indexOf('Older Loved') < list.indexOf('Newer Unliked')
  }).toBe(true)

  await page.getByRole('button', { name: 'Hot', exact: true }).click()
  await expect.poll(async () => {
    const list = await titles()
    return list.indexOf('Older Loved') < list.indexOf('Newer Unliked')
  }).toBe(true)

  await page.getByRole('button', { name: 'Latest', exact: true }).click()
  await page.getByRole('searchbox').fill('Newer Unliked')
  await expect(page.locator('.grid article h3')).toHaveText('Newer Unliked')
  await expect(page.getByTestId('featured-carousel-active').locator('h2')).toHaveText('Older Loved')
})

test('one active like within two hops discovers only that public game until unliked', async ({
  context, page, baseURL,
}, testInfo) => {
  const now = Math.floor(Date.now() / 1000)
  const friend = generateSecretKey()
  const second = generateSecretKey()
  const third = generateSecretKey()
  const overmuted = generateSecretKey()
  const muter = generateSecretKey()
  const graph = new SocialGraph(PUBLIC_SOCIAL_ROOT)
  for (const sk of [friend, muter]) graph.addFollower(PUBLIC_SOCIAL_ROOT, getPublicKey(sk))
  graph.handleEvent([
    finalizeEvent({ kind: 3, created_at: now, tags: [['p', getPublicKey(second)], ['p', getPublicKey(overmuted)]], content: '' }, friend),
    finalizeEvent({ kind: 3, created_at: now, tags: [['p', getPublicKey(third)]], content: '' }, second),
    finalizeEvent({ kind: 10000, created_at: now, tags: [['p', getPublicKey(overmuted)], ['p', getPublicKey(friend)]], content: '' }, muter),
  ], true)
  const key = generateSecretKey()
  const author = getPublicKey(key)
  const blocked = await buildPublishedWasmGame({ key: overmuted, name: 'blocked', createdAt: now - 60 })
  const games = await Promise.all(['two-hop', 'direct', 'sibling', 'too-far', 'overmuted', 'withdrawn'].map(name =>
    buildPublishedWasmGame({ key, name, title: name, createdAt: now - 60 })))
  const like = (packageName: string, sk: Uint8Array) =>
    finalizeEvent(buildGameLikeDraft({ author, packageName }, now - 10), sk)
  const active = like('two-hop', second)
  const withdrawn = like('withdrawn', second)
  const unlike = (event: Event) => finalizeEvent({
    kind: 5, created_at: now, tags: [['e', event.id], ['k', '7']], content: '',
  }, second)
  const events = [
    blocked.listingEvent, finalizeEvent(buildGameLikeDraft({ author: blocked.author, packageName: blocked.name }, now - 10), friend),
    ...games.map(g => g.listingEvent), active, like('direct', friend), like('too-far', third),
    like('overmuted', overmuted), withdrawn, unlike(withdrawn),
  ]
  await seedGraph(page, graph)
  await offlineGamesOrigin(context, baseURL!, games)
  const pushUnlike = new Set<() => void>()
  await context.routeWebSocket('**/*', ws => {
    if (ws.url().includes('/fips')) return ws.close()
    const subs = new Map<string, () => void>()
    ws.onMessage(raw => {
      const [type, id, ...filters] = JSON.parse(String(raw))
      if (type === 'CLOSE' && subs.has(id)) pushUnlike.delete(subs.get(id)!)
      if (type !== 'REQ') return
      const matches = (ev: Event) => filters.some((f: Record<string, unknown>) => matchesFilter(ev, f))
      const send = (ev: Event) => ws.send(JSON.stringify(['EVENT', id, ev]))
      for (const ev of events) if (matches(ev)) send(ev)
      for (const filter of filters) {
        if (filter.kinds?.includes(32267) && filter.authors) {
          expect(filter.authors).toEqual([author])
          expect([...filter['#d']].sort()).toEqual(['direct', 'two-hop'])
        }
      }
      const deletion = unlike(active)
      if (matches(deletion)) {
        const push = () => send(deletion)
        subs.set(id, push)
        pushUnlike.add(push)
      }
      ws.send(JSON.stringify(['EOSE', id]))
    })
  })

  await page.goto(gamesOrigin + '/')
  const cards = page.locator('.grid article')
  await expect(cards).toHaveCount(2)
  await expect(cards.filter({ hasText: 'Two Hop' }).locator('.likes')).toHaveText('1')
  await expect(cards.filter({ hasText: 'Direct' }).locator('.likes')).toHaveText('1')
  expect(await page.evaluate(() => sessionStorage.getItem('iris-games.discovered.v2') ?? '')).not.toContain(author)
  await page.screenshot({ path: testInfo.outputPath('liked-games.png'), fullPage: true })
  await expect.poll(() => pushUnlike.size).toBeGreaterThan(0)
  events.push(unlike(active))
  for (const send of pushUnlike) send()
  await expect(cards).toHaveCount(1)
  await expect(cards.locator('h3')).toHaveText('Direct')
})

test('catalog and profile like icons turn red only for games liked by the signed-in viewer', async ({
  context,
  page,
  baseURL,
}, testInfo) => {
  const now = Math.floor(Date.now() / 1000)
  const devSk = generateSecretKey()
  const devPk = getPublicKey(devSk)
  const fanSk = generateSecretKey()
  const fanPk = getPublicKey(fanSk)

  const youWillLike = await buildPublishedWasmGame({
    key: devSk,
    name: 'sky-glider',
    title: 'Sky Glider',
    description: 'Glide across floating islands.',
    createdAt: now - 3600,
  })
  const friendOnly = await buildPublishedWasmGame({
    key: devSk,
    name: 'star-hopper',
    title: 'Star Hopper',
    description: 'Hop between tiny moons.',
    createdAt: now - 7200,
  })

  const graph = new SocialGraph(PUBLIC_SOCIAL_ROOT)
  graph.addFollower(PUBLIC_SOCIAL_ROOT, devPk)
  graph.addFollower(PUBLIC_SOCIAL_ROOT, fanPk)

  const relayEvents: Event[] = [
    finalizeEvent({ kind: 0, created_at: now - 500, tags: [], content: JSON.stringify({ name: 'Sky Studio' }) }, devSk),
    youWillLike.listingEvent,
    friendOnly.listingEvent,
    finalizeEvent(buildGameLikeDraft({ author: devPk, packageName: youWillLike.name }, now - 100), fanSk),
    finalizeEvent(buildGameLikeDraft({ author: devPk, packageName: friendOnly.name }, now - 90), fanSk),
  ]

  await seedGraph(page, graph)
  await offlineGamesOrigin(context, baseURL!, [youWillLike, friendOnly])
  await context.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('/fips')) return ws.close()
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw))
      const [type] = msg
      if (type === 'REQ') {
        const [, subId, ...filters] = msg
        const sent = new Set<string>()
        for (const ev of relayEvents) {
          if (sent.has(ev.id)) continue
          if (filters.some((f: Record<string, unknown>) => matchesFilter(ev, f))) {
            sent.add(ev.id)
            ws.send(JSON.stringify(['EVENT', subId, ev]))
          }
        }
        ws.send(JSON.stringify(['EOSE', subId]))
      } else if (type === 'EVENT') {
        const [, ev] = msg as [string, Event]
        if (!relayEvents.some((e) => e.id === ev.id)) relayEvents.push(ev)
        ws.send(JSON.stringify(['OK', ev.id, true, '']))
      }
    })
  })

  await page.goto(gamesOrigin + '/')

  const skyCard = page.locator('.grid article', { has: page.getByRole('link', { name: 'Sky Glider', exact: true }) })
  const starCard = page.locator('.grid article', { has: page.getByRole('link', { name: 'Star Hopper', exact: true }) })
  const skyLikes = skyCard.locator('.tags .likes')
  const starLikes = starCard.locator('.tags .likes')

  // Before signing in or liking, network likes render neutrally with an outline heart.
  await expect(skyLikes).toHaveText('1')
  await expect(starLikes).toHaveText('1')
  for (const badge of [skyLikes, starLikes]) {
    await expect(badge).not.toHaveClass(/\bliked\b/)
    await expect(badge).toHaveAttribute('title', 'Public likes in your network')
    await expect(badge.locator('svg')).toHaveAttribute('fill', 'none')
    await expect(badge).toHaveCSS('color', 'rgb(218, 218, 238)')
  }

  // Sign in via the store header.
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByRole('button', { name: 'Create profile', exact: true }).click()
  await page.getByLabel('What’s your name?').fill('Nova')
  await page.getByRole('button', { name: 'Create profile', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Your profile', exact: true })).toBeVisible()

  // Open Sky Glider, like it, and return to the catalog.
  await page.getByRole('link', { name: 'Sky Glider', exact: true }).click()
  const gameLikeBtn = page.getByTestId('game-like-button')
  await expect(gameLikeBtn).toContainText('1')
  await gameLikeBtn.click()
  await expect(gameLikeBtn).toHaveAttribute('aria-pressed', 'true')
  await expect(gameLikeBtn).toContainText('2')

  await page.locator('header').getByRole('link', { name: 'Store', exact: true }).click()
  await expect(skyLikes).toHaveText('2')
  await expect(skyLikes).toHaveClass(/\bliked\b/)
  await expect(skyLikes).toHaveAttribute('title', 'You liked this')
  await expect(skyLikes.locator('svg')).toHaveAttribute('fill', 'currentColor')
  await expect(skyLikes).toHaveCSS('color', 'rgb(255, 156, 182)')

  // Star Hopper was only liked by someone else, so it stays neutral.
  await expect(starLikes).toHaveText('1')
  await expect(starLikes).not.toHaveClass(/\bliked\b/)
  await expect(starLikes).toHaveAttribute('title', 'Public likes in your network')
  await expect(starLikes.locator('svg')).toHaveAttribute('fill', 'none')
  await expect(starLikes).toHaveCSS('color', 'rgb(218, 218, 238)')

  await page.screenshot({ path: testInfo.outputPath('catalog-likes-desktop.png'), fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.screenshot({ path: testInfo.outputPath('catalog-likes-mobile.png'), fullPage: true })
  await page.setViewportSize({ width: 1280, height: 720 })

  // Publisher profile catalog uses the same rule.
  await skyCard.locator('.by-link').click()
  const profileGrid = page.locator('.profile-page .grid article')
  const profileSkyLikes = profileGrid.filter({ hasText: 'Sky Glider' }).locator('.tags .likes')
  const profileStarLikes = profileGrid.filter({ hasText: 'Star Hopper' }).locator('.tags .likes')
  await expect(profileSkyLikes).toHaveText('2')
  await expect(profileSkyLikes).toHaveClass(/\bliked\b/)
  await expect(profileSkyLikes.locator('svg')).toHaveAttribute('fill', 'currentColor')
  await expect(profileSkyLikes).toHaveCSS('color', 'rgb(255, 156, 182)')

  await expect(profileStarLikes).toHaveText('1')
  await expect(profileStarLikes).not.toHaveClass(/\bliked\b/)
  await expect(profileStarLikes.locator('svg')).toHaveAttribute('fill', 'none')
  await expect(profileStarLikes).toHaveCSS('color', 'rgb(218, 218, 238)')

  await page.screenshot({ path: testInfo.outputPath('profile-likes-desktop.png'), fullPage: true })

  // Unliking Sky Glider reverts its catalog badge back to neutral (keeping the friend's like).
  await profileGrid.filter({ hasText: 'Sky Glider' }).locator('a.tile').click()
  await expect(gameLikeBtn).toHaveAttribute('aria-pressed', 'true')
  await gameLikeBtn.click()
  await expect(gameLikeBtn).toHaveAttribute('aria-pressed', 'false')
  await expect(gameLikeBtn).toContainText('1')

  await page.locator('header').getByRole('link', { name: 'Store', exact: true }).click()
  await expect(skyLikes).toHaveText('1')
  await expect(skyLikes).not.toHaveClass(/\bliked\b/)
  await expect(skyLikes).toHaveAttribute('title', 'Public likes in your network')
  await expect(skyLikes.locator('svg')).toHaveAttribute('fill', 'none')
  await expect(skyLikes).toHaveCSS('color', 'rgb(218, 218, 238)')
})
