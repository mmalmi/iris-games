import test from 'node:test'
import assert from 'node:assert/strict'
import { SocialGraph } from 'nostr-social-graph'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import {
  COMMENT_KIND,
  DELETION_KIND,
  REACTION_KIND,
  buildDeletionTombstones,
  parseDeletion,
} from '../src/comments.ts'
import {
  buildGameLikeDraft,
  buildGameUnlikeDraft,
  gameLikeCoordinate,
  parseGameLike,
  parseGameLikeCoordinate,
  summarizeGameLikes,
} from '../src/game-likes.ts'
import {
  LIKE_WEIGHT_DIRECT,
  LIKE_WEIGHT_DISTANT,
  LIKE_WEIGHT_FOF,
  LIKE_WEIGHT_HOP3,
  PUBLIC_SOCIAL_ROOT,
  computeRelationship,
  isPubkeyAllowedInGraph,
  likeWeightInGraph,
} from '../src/publisher-trust.ts'
import { hotScore, popularityLift, sortStoreGames, type StoreGame } from '../src/store-catalog.ts'

function makeGame(author: string, packageName: string, name: string, updatedAt: number): StoreGame {
  return {
    key: `${author}/${packageName}`,
    author,
    packageName,
    name,
    publisher: name + ' Studio',
    genre: 'Arcade',
    mode: 'Single player',
    description: 'Test game.',
    url: `/${author}/${packageName}/play`,
    version: '1.0.0',
    images: [],
    updatedAt,
  }
}

test('builds and parses NIP-25 kind-7 game likes on 32267 coordinates and ignores comment reactions or downvotes', () => {
  const pubPk = getPublicKey(generateSecretKey())
  const aliceSk = generateSecretKey()
  const bobSk = generateSecretKey()
  const headId = 'a'.repeat(64)
  const nowSec = Math.floor(Date.now() / 1000)

  const coord = gameLikeCoordinate(pubPk, 'sky-glider')
  assert.equal(coord, `32267:${pubPk}:sky-glider`)
  assert.deepEqual(parseGameLikeCoordinate(coord), {
    author: pubPk,
    packageName: 'sky-glider',
    gameKey: `${pubPk}/sky-glider`,
  })

  for (const name of ['bad/name', '../', 'trailing ', 'a'.repeat(101)]) {
    assert.equal(parseGameLikeCoordinate(`32267:${pubPk}:${name}`), null)
  }

  const draft = buildGameLikeDraft({ author: pubPk, packageName: 'sky-glider', eventId: headId }, nowSec)
  assert.equal(draft.kind, REACTION_KIND)
  assert.equal(draft.content, '+')
  assert.deepEqual(draft.tags, [
    ['a', coord],
    ['e', headId, '', pubPk],
    ['p', pubPk],
    ['k', '32267'],
  ])

  const signed = finalizeEvent(draft, aliceSk)
  const parsed = parseGameLike(signed, new Set([coord]), nowSec + 10)
  assert.ok(parsed)
  assert.equal(parsed.coordinate, coord)
  assert.equal(parsed.gameKey, `${pubPk}/sky-glider`)

  // Heart emoji also counts as a positive like.
  const heartLike = finalizeEvent(
    { kind: REACTION_KIND, created_at: nowSec, tags: [['a', coord], ['p', pubPk]], content: '❤️' },
    bobSk,
  )
  assert.equal(parseGameLike(heartLike, new Set([coord]), nowSec + 10)?.gameKey, `${pubPk}/sky-glider`)

  // Comment reaction (k=1111) must NOT count as a game like even if it includes an `a` tag.
  const commentReaction = finalizeEvent(
    {
      kind: REACTION_KIND,
      created_at: nowSec,
      tags: [['a', coord], ['e', 'b'.repeat(64)], ['k', String(COMMENT_KIND)]],
      content: '+',
    },
    aliceSk,
  )
  assert.equal(parseGameLike(commentReaction, new Set([coord]), nowSec + 10), null)

  // Downvote rejected.
  const downvote = finalizeEvent(
    { kind: REACTION_KIND, created_at: nowSec, tags: [['a', coord]], content: '-' },
    bobSk,
  )
  assert.equal(parseGameLike(downvote, new Set([coord]), nowSec + 10), null)

  // Tampered signature rejected.
  assert.equal(parseGameLike({ ...signed, content: '❤️' }, new Set([coord]), nowSec + 10), null)

  // NIP-09 unlike draft targets reaction id.
  const unlike = finalizeEvent(buildGameUnlikeDraft([{ id: signed.id, createdAt: signed.created_at }], nowSec + 5), aliceSk)
  assert.equal(unlike.kind, DELETION_KIND)
  assert.deepEqual(parseDeletion(unlike, nowSec + 10)?.targetIds, [signed.id])
})

test('in-graph non-overmuted game likes boost Hot and For you ranking while overmuted/outsider likes do not', async () => {
  const nowSec = Math.floor(Date.now() / 1000)
  const rootSk = generateSecretKey()
  const rootPk = getPublicKey(rootSk)
  const indieASk = generateSecretKey()
  const indieAPk = getPublicKey(indieASk)
  const indieBSk = generateSecretKey()
  const indieBPk = getPublicKey(indieBSk)
  const fan1Sk = generateSecretKey()
  const fan1Pk = getPublicKey(fan1Sk)
  const fan2Sk = generateSecretKey()
  const fan2Pk = getPublicKey(fan2Sk)
  const fan3Sk = generateSecretKey()
  const fan3Pk = getPublicKey(fan3Sk)
  const overmutedSk = generateSecretKey()
  const overmutedPk = getPublicKey(overmutedSk)
  const outsiderSk = generateSecretKey()
  const muterSks = [generateSecretKey(), generateSecretKey(), generateSecretKey(), generateSecretKey()]
  const muterPks = muterSks.map((sk) => getPublicKey(sk))

  const graph = new SocialGraph(PUBLIC_SOCIAL_ROOT)
  await graph.setRoot(rootPk)
  graph.handleEvent(
    [
      finalizeEvent(
        { kind: 3, created_at: nowSec - 500, tags: [indieAPk, fan1Pk, fan2Pk, fan3Pk, ...muterPks].map((p) => ['p', p]), content: '' },
        rootSk,
      ),
      finalizeEvent(
        { kind: 3, created_at: nowSec - 500, tags: [['p', indieBPk], ['p', overmutedPk]], content: '' },
        fan1Sk,
      ),
      ...muterSks.map((sk) =>
        finalizeEvent({ kind: 10000, created_at: nowSec - 500, tags: [['p', overmutedPk]], content: '' }, sk),
      ),
    ],
    true,
  )

  // Game A is by direct follow (indieA), newer, 0 valid likes (only overmuted + outsider spam likes).
  // Game B is by FoF (indieB), slightly older, with 3 verified in-graph likes -> rises ahead in Hot & For you!
  const gameA = makeGame(indieAPk, 'fresh-unliked', 'Fresh Unliked', nowSec - 60)
  const gameB = makeGame(indieBPk, 'loved-indie', 'Loved Indie', nowSec - 3600)

  const rawLikes = [
    parseGameLike(finalizeEvent(buildGameLikeDraft(gameB, nowSec - 30), fan1Sk), undefined, nowSec)!,
    parseGameLike(finalizeEvent(buildGameLikeDraft(gameB, nowSec - 25), fan2Sk), undefined, nowSec)!,
    parseGameLike(finalizeEvent(buildGameLikeDraft(gameB, nowSec - 20), fan3Sk), undefined, nowSec)!,
    // Duplicate from fan1 must dedupe to 3
    parseGameLike(finalizeEvent(buildGameLikeDraft(gameB, nowSec - 15), fan1Sk), undefined, nowSec)!,
    // Invalid likes on Game A (overmuted + outsider) must count as 0
    parseGameLike(finalizeEvent(buildGameLikeDraft(gameA, nowSec - 10), overmutedSk), undefined, nowSec)!,
    parseGameLike(finalizeEvent(buildGameLikeDraft(gameA, nowSec - 5), outsiderSk), undefined, nowSec)!,
  ]

  const tombstones = buildDeletionTombstones([])
  const { byKey } = summarizeGameLikes(
    rawLikes,
    tombstones,
    (pk) => isPubkeyAllowedInGraph(graph, pk, rootPk, rootPk),
    fan1Pk,
    (pk) => likeWeightInGraph(graph, pk, rootPk, rootPk),
  )

  assert.equal(byKey.get(gameB.key)?.count, 3)
  assert.equal(byKey.get(gameB.key)?.weightedCount, 3)
  assert.equal(byKey.get(gameB.key)?.likedByViewer, true)
  assert.equal(byKey.get(gameA.key)?.count ?? 0, 0)

  assert.equal(popularityLift(0), 0)
  assert.ok(Math.abs(popularityLift(1) - 4.5) < 1e-9)
  assert.ok(Math.abs(popularityLift(3) - 9.0) < 1e-9)

  const relFor = (pk: string) => computeRelationship(graph, pk, rootPk, rootPk)
  // Verify hotScore directly reflects likes on non-deprioritized games.
  assert.ok(
    hotScore(relFor(indieBPk), false, gameB.updatedAt!, false, nowSec, 3) >
      hotScore(relFor(indieBPk), false, gameB.updatedAt!, false, nowSec, 0),
  )

  // With 3 in-graph likes (vs 0 for Game A), Game B rises cleanly when sorted by Hot & For you
  // (using two FoF games with identical trust to verify pure popularity lift ordering).
  const gameC = makeGame(indieBPk, 'unliked-sibling', 'Unliked Sibling', nowSec - 30)
  const hotOrdered = sortStoreGames([gameC, gameB], {
    sort: 'hot',
    shelfAuthor: PUBLIC_SOCIAL_ROOT,
    relationship: relFor,
    likesFor: (key) => byKey.get(key)?.weightedCount ?? 0,
    now: nowSec,
  })
  assert.deepEqual(
    hotOrdered.map((g) => g.packageName),
    ['loved-indie', 'unliked-sibling'],
  )

  const forYouOrdered = sortStoreGames([gameC, gameB], {
    sort: 'for-you',
    shelfAuthor: PUBLIC_SOCIAL_ROOT,
    relationship: relFor,
    likesFor: (key) => byKey.get(key)?.weightedCount ?? 0,
    now: nowSec,
  })
  assert.deepEqual(
    forYouOrdered.map((g) => g.packageName),
    ['loved-indie', 'unliked-sibling'],
  )
})

test('likes weight by social distance and keep endorsed games ahead of unliked uploads', async () => {
  const nowSec = Math.floor(Date.now() / 1000)
  const rootSk = generateSecretKey()
  const rootPk = getPublicKey(rootSk)
  const hop1Sk = generateSecretKey()
  const hop1Pk = getPublicKey(hop1Sk)
  const hop2Sk = generateSecretKey()
  const hop2Pk = getPublicKey(hop2Sk)
  const hop3Sk = generateSecretKey()
  const hop3Pk = getPublicKey(hop3Sk)
  const hop4Sk = generateSecretKey()
  const hop4Pk = getPublicKey(hop4Sk)
  const hop6Sk = generateSecretKey()
  const hop6Pk = getPublicKey(hop6Sk)
  const mutedSk = generateSecretKey()
  const mutedPk = getPublicKey(mutedSk)
  const officialPk = getPublicKey(generateSecretKey())
  const freshAuthorPk = hop1Pk
  const externalIndiePk = getPublicKey(generateSecretKey())

  const graph = new SocialGraph(PUBLIC_SOCIAL_ROOT)
  await graph.setRoot(rootPk)
  const hop5Sk = generateSecretKey()
  const hop5Pk = getPublicKey(hop5Sk)
  graph.handleEvent(
    [
      finalizeEvent({ kind: 3, created_at: nowSec - 500, tags: [['p', hop1Pk]], content: '' }, rootSk),
      finalizeEvent({ kind: 10000, created_at: nowSec - 500, tags: [['p', mutedPk]], content: '' }, rootSk),
      finalizeEvent({ kind: 3, created_at: nowSec - 500, tags: [['p', hop2Pk]], content: '' }, hop1Sk),
      finalizeEvent({ kind: 3, created_at: nowSec - 500, tags: [['p', hop3Pk]], content: '' }, hop2Sk),
      finalizeEvent({ kind: 3, created_at: nowSec - 500, tags: [['p', hop4Pk]], content: '' }, hop3Sk),
      finalizeEvent({ kind: 3, created_at: nowSec - 500, tags: [['p', hop5Pk]], content: '' }, hop4Sk),
      finalizeEvent({ kind: 3, created_at: nowSec - 500, tags: [['p', hop6Pk]], content: '' }, hop5Sk),
    ],
    true,
  )

  assert.equal(likeWeightInGraph(graph, rootPk, rootPk, rootPk), LIKE_WEIGHT_DIRECT)
  assert.equal(likeWeightInGraph(graph, hop1Pk, rootPk, rootPk), LIKE_WEIGHT_DIRECT)
  assert.equal(likeWeightInGraph(graph, hop2Pk, rootPk, rootPk), LIKE_WEIGHT_FOF)
  assert.equal(likeWeightInGraph(graph, hop3Pk, rootPk, rootPk), LIKE_WEIGHT_HOP3)
  assert.equal(likeWeightInGraph(graph, hop4Pk, rootPk, rootPk), LIKE_WEIGHT_DISTANT)
  assert.equal(likeWeightInGraph(graph, hop5Pk, rootPk, rootPk), LIKE_WEIGHT_DISTANT)
  assert.equal(likeWeightInGraph(graph, hop6Pk, rootPk, rootPk), 0)
  assert.equal(likeWeightInGraph(graph, mutedPk, rootPk, rootPk), 0)

  // Endorsed indie (outside follow graph) + 4 endorsed official games should outrank fresh 0-like followed uploads,
  // while unliked games from the official publisher still diversify normally.
  const games: StoreGame[] = [
    makeGame(freshAuthorPk, 'fresh-0', 'Fresh 0', nowSec - 10),
    makeGame(freshAuthorPk, 'fresh-1', 'Fresh 1', nowSec - 20),
    makeGame(externalIndiePk, 'neon-breaker', 'Neon Breaker', nowSec - 86_400 * 5),
    makeGame(officialPk, 'planet-b', 'Planet B', nowSec - 60),
    makeGame(officialPk, 'quake', 'Quake', nowSec - 86_400),
    makeGame(officialPk, 'wolfenberg', 'Wolfenberg', nowSec - 86_400),
    makeGame(officialPk, 'liero', 'Liero', nowSec - 86_400),
    makeGame(officialPk, 'unliked-official', 'Unliked Official', nowSec - 30),
  ]
  const rawLikes = [
    ...['neon-breaker', 'planet-b', 'quake', 'wolfenberg', 'liero'].map((pkg) =>
      parseGameLike(
        finalizeEvent(
          buildGameLikeDraft({ author: pkg === 'neon-breaker' ? externalIndiePk : officialPk, packageName: pkg }, nowSec - 5),
          hop1Sk,
        ),
        undefined,
        nowSec,
      )!,
    ),
    // Distant hop-4 like on Fresh 0 must NOT outrank direct-follow endorsed games
    parseGameLike(
      finalizeEvent(buildGameLikeDraft({ author: freshAuthorPk, packageName: 'fresh-0' }, nowSec - 5), hop4Sk),
      undefined,
      nowSec,
    )!,
  ]
  const { byKey } = summarizeGameLikes(
    rawLikes,
    buildDeletionTombstones([]),
    (pk) => isPubkeyAllowedInGraph(graph, pk, rootPk, rootPk),
    rootPk,
    (pk) => likeWeightInGraph(graph, pk, rootPk, rootPk),
  )
  const relFor = (pk: string) => computeRelationship(graph, pk, rootPk, rootPk)
  const ordered = sortStoreGames(games, {
    sort: 'hot',
    shelfAuthor: officialPk,
    relationship: relFor,
    likesFor: (key) => byKey.get(key)?.weightedCount ?? 0,
    now: nowSec,
  })
  const top5 = new Set(ordered.slice(0, 5).map((g) => g.packageName))
  for (const expected of ['neon-breaker', 'planet-b', 'quake', 'wolfenberg', 'liero']) {
    assert.ok(top5.has(expected), `expected ${expected} in top 5, got ${ordered.map((g) => g.packageName).join(', ')}`)
  }
  assert.ok(
    ordered.findIndex((g) => g.packageName === 'fresh-0') <
      ordered.findIndex((g) => g.packageName === 'unliked-official'),
  )
})
