import test from 'node:test'
import assert from 'node:assert/strict'
import { SocialGraph } from 'nostr-social-graph'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import {
  COMMENT_KIND,
  DELETION_KIND,
  REACTION_KIND,
  buildCommentDraft,
  buildCommentLikeDraft,
  buildCommentThreads,
  buildDeletionTombstones,
  buildUnlikeDraft,
  commentProximityRank,
  commentTags,
  filterVisibleComments,
  formatRelativeTime,
  gameCommentAnchor,
  legacyHapsCoordinate,
  parseComment,
  parseCommentLike,
  parseDeletion,
  summarizeCommentLikes,
} from '../src/comments.ts'
import { PUBLIC_SOCIAL_ROOT, computeRelationship, isPubkeyAllowedInGraph } from '../src/publisher-trust.ts'

test('builds exact Zapstore/Haps NIP-22 tags for top-level comments and replies', () => {
  const pubSk = generateSecretKey()
  const pubPk = getPublicKey(pubSk)
  const alicePk = getPublicKey(generateSecretKey())
  const anchor = gameCommentAnchor(pubPk, 'iris-worlds')

  assert.equal(anchor.coordinate, `32267:${pubPk}:iris-worlds`)
  assert.deepEqual(commentTags(anchor, undefined, '1.2.3'), [
    ['A', `32267:${pubPk}:iris-worlds`],
    ['K', '32267'],
    ['P', pubPk],
    ['a', `32267:${pubPk}:iris-worlds`],
    ['k', '32267'],
    ['p', pubPk],
    ['i', 'iris-worlds'],
    ['v', '1.2.3'],
  ])

  const parentId = 'a'.repeat(64)
  assert.deepEqual(commentTags(anchor, { id: parentId, pubkey: alicePk }, '1.2.3'), [
    ['A', `32267:${pubPk}:iris-worlds`],
    ['K', '32267'],
    ['P', pubPk],
    ['e', parentId],
    ['k', '1111'],
    ['p', alicePk],
    ['i', 'iris-worlds'],
  ])
})

test('parses verified comments, likes, and deletions while rejecting tampered, negative, or out-of-scope events', () => {
  const pubSk = generateSecretKey()
  const pubPk = getPublicKey(pubSk)
  const aliceSk = generateSecretKey()
  const bobSk = generateSecretKey()
  const nowSec = 1_800_000_000

  const anchor = gameCommentAnchor(pubPk, 'star-catch')
  const coords = new Set([anchor.coordinate, legacyHapsCoordinate(pubPk, 'star-catch')])

  const topEv = finalizeEvent(buildCommentDraft(anchor, 'Really fun arcade loop!', undefined, '0.4.0', nowSec), aliceSk)
  const replyEv = finalizeEvent(
    buildCommentDraft(anchor, 'Thanks for playing!', { id: topEv.id, pubkey: topEv.pubkey }, '', nowSec + 10),
    pubSk,
  )
  const legacyEv = finalizeEvent(
    {
      kind: COMMENT_KIND,
      created_at: nowSec - 20,
      tags: [
        ['A', legacyHapsCoordinate(pubPk, 'star-catch')],
        ['K', '30078'],
        ['P', pubPk],
        ['a', legacyHapsCoordinate(pubPk, 'star-catch')],
        ['k', '30078'],
        ['p', pubPk],
      ],
      content: 'Comment from Haps CLI',
    },
    bobSk,
  )
  const otherGameEv = finalizeEvent(
    buildCommentDraft(gameCommentAnchor(pubPk, 'other-game'), 'Wrong game', undefined, '', nowSec),
    aliceSk,
  )

  const parsedTop = parseComment(topEv, coords, undefined, nowSec + 30)
  const parsedReply = parseComment(replyEv, coords, undefined, nowSec + 30)
  const parsedLegacy = parseComment(legacyEv, coords, undefined, nowSec + 30)

  assert.ok(parsedTop)
  assert.equal(parsedTop.version, '0.4.0')
  assert.ok(parsedReply)
  assert.equal(parsedReply.parentId, topEv.id)
  assert.ok(parsedLegacy)
  assert.equal(parsedLegacy.content, 'Comment from Haps CLI')
  assert.equal(parseComment(otherGameEv, coords, undefined, nowSec + 30), null)
  assert.equal(parseComment({ ...topEv, content: 'tampered' }, coords, undefined, nowSec + 30), null)

  // NIP-25 likes
  const plusLike = finalizeEvent(buildCommentLikeDraft({ id: topEv.id, pubkey: topEv.pubkey }, nowSec + 15), bobSk)
  const heartLike = finalizeEvent(
    {
      kind: REACTION_KIND,
      created_at: nowSec + 16,
      tags: [
        ['e', 'f'.repeat(64)], // NIP-25 uses last lowercase e tag
        ['e', topEv.id],
        ['p', topEv.pubkey],
      ],
      content: '❤️',
    },
    aliceSk,
  )
  const downvote = finalizeEvent(
    {
      kind: REACTION_KIND,
      created_at: nowSec + 17,
      tags: [['e', topEv.id]],
      content: '-',
    },
    bobSk,
  )
  const knownIds = new Set([topEv.id, replyEv.id])
  assert.equal(parseCommentLike(plusLike, knownIds, nowSec + 30)?.targetId, topEv.id)
  assert.equal(parseCommentLike(heartLike, knownIds, nowSec + 30)?.targetId, topEv.id)
  assert.equal(parseCommentLike(downvote, knownIds, nowSec + 30), null)
  assert.equal(parseCommentLike({ ...plusLike, content: '👎' }, knownIds, nowSec + 30), null)

  // NIP-09 unlike deletion
  const unlikeEv = finalizeEvent(buildUnlikeDraft([{ id: plusLike.id, createdAt: plusLike.created_at }], nowSec + 20), bobSk)
  assert.equal(unlikeEv.kind, DELETION_KIND)
  const parsedDel = parseDeletion(unlikeEv, nowSec + 30)
  assert.ok(parsedDel)
  assert.deepEqual(parsedDel.targetIds, [plusLike.id])
})

test('strictly filters comments and likes by social graph (non-overmuted within 5 hops) and sorts Top vs Newest', async () => {
  const rootSk = generateSecretKey()
  const root = getPublicKey(rootSk)
  const pubSk = generateSecretKey()
  const pubPk = getPublicKey(pubSk)
  const aliceSk = generateSecretKey()
  const alicePk = getPublicKey(aliceSk)
  const bobSk = generateSecretKey()
  const bobPk = getPublicKey(bobSk)
  const carolSk = generateSecretKey()
  const carolPk = getPublicKey(carolSk)
  const mutedSk = generateSecretKey()
  const mutedPk = getPublicKey(mutedSk)
  const overmutedSk = generateSecretKey()
  const overmutedPk = getPublicKey(overmutedSk)
  const outsiderSk = generateSecretKey()
  const outsiderPk = getPublicKey(outsiderSk)

  const muterSks = [generateSecretKey(), generateSecretKey(), generateSecretKey(), generateSecretKey()]
  const muterPks = muterSks.map((sk) => getPublicKey(sk))
  const nowSec = Math.floor(Date.now() / 1000)

  const graph = new SocialGraph(PUBLIC_SOCIAL_ROOT)
  await graph.setRoot(root)
  graph.handleEvent(
    [
      finalizeEvent(
        {
          kind: 3,
          created_at: nowSec - 500,
          tags: [pubPk, alicePk, ...muterPks].map((pk) => ['p', pk]),
          content: '',
        },
        rootSk,
      ),
      finalizeEvent(
        { kind: 10000, created_at: nowSec - 500, tags: [['p', mutedPk]], content: '' },
        rootSk,
      ),
      finalizeEvent(
        { kind: 3, created_at: nowSec - 500, tags: [['p', bobPk], ['p', mutedPk], ['p', overmutedPk]], content: '' },
        aliceSk,
      ),
      finalizeEvent(
        { kind: 3, created_at: nowSec - 500, tags: [['p', carolPk]], content: '' },
        bobSk,
      ),
      ...muterSks.map((sk) =>
        finalizeEvent({ kind: 10000, created_at: nowSec - 500, tags: [['p', overmutedPk]], content: '' }, sk),
      ),
    ],
    true,
  )

  // Outsider is completely outside the social graph (distance = null)
  assert.equal(isPubkeyAllowedInGraph(graph, alicePk, root, root), true)
  assert.equal(isPubkeyAllowedInGraph(graph, bobPk, root, root), true)
  assert.equal(isPubkeyAllowedInGraph(graph, carolPk, root, root), true)
  assert.equal(isPubkeyAllowedInGraph(graph, mutedPk, root, root), false)
  assert.equal(isPubkeyAllowedInGraph(graph, overmutedPk, root, root), false)
  assert.equal(isPubkeyAllowedInGraph(graph, outsiderPk, root, root), false)

  const anchor = gameCommentAnchor(pubPk, 'planet-hop')
  const coords = new Set([anchor.coordinate])

  const cAlice = parseComment(finalizeEvent(buildCommentDraft(anchor, 'Alice note', undefined, '1.0.0', nowSec - 300), aliceSk), coords, undefined, nowSec)!
  const cBob = parseComment(finalizeEvent(buildCommentDraft(anchor, 'Bob tip', undefined, '1.0.0', nowSec - 200), bobSk), coords, undefined, nowSec)!
  const cCarol = parseComment(finalizeEvent(buildCommentDraft(anchor, 'Carol newest', undefined, '1.0.0', nowSec - 10), carolSk), coords, undefined, nowSec)!
  const cMuted = parseComment(finalizeEvent(buildCommentDraft(anchor, 'Muted spam', undefined, '', nowSec - 5), mutedSk), coords, undefined, nowSec)!
  const cOvermuted = parseComment(finalizeEvent(buildCommentDraft(anchor, 'Overmuted spam', undefined, '', nowSec - 4), overmutedSk), coords, undefined, nowSec)!
  const cOutsider = parseComment(finalizeEvent(buildCommentDraft(anchor, 'Outsider bot', undefined, '', nowSec - 3), outsiderSk), coords, undefined, nowSec)!
  // Reply from Alice to Outsider's hidden comment should also stay hidden (no orphan spam branch).
  const cReplyToOutsider = parseComment(
    finalizeEvent(buildCommentDraft(anchor, 'Don’t click', { id: cOutsider.id, pubkey: cOutsider.pubkey }, '', nowSec - 2), aliceSk),
    coords,
    undefined,
    nowSec,
  )!
  // Valid reply from Publisher to Bob's comment.
  const cPubReply = parseComment(
    finalizeEvent(buildCommentDraft(anchor, 'Good catch!', { id: cBob.id, pubkey: cBob.pubkey }, '', nowSec - 50), pubSk),
    coords,
    undefined,
    nowSec,
  )!

  // Likes:
  // - Bob's comment gets 2 valid in-graph likes (Alice + Carol) + duplicate from Alice (must dedupe to 2)
  // - Carol's comment gets 3 INVALID likes (muted, overmuted, outsider) -> must count as 0!
  // - Alice's comment gets 1 like from Bob, then Bob unlikes it via kind 5 -> must count as 0!
  const lBobFromAlice1 = parseCommentLike(finalizeEvent(buildCommentLikeDraft(cBob, nowSec - 150), aliceSk), undefined, nowSec)!
  const lBobFromAlice2 = parseCommentLike(finalizeEvent(buildCommentLikeDraft(cBob, nowSec - 140), aliceSk), undefined, nowSec)!
  const lBobFromCarol = parseCommentLike(finalizeEvent(buildCommentLikeDraft(cBob, nowSec - 130), carolSk), undefined, nowSec)!
  const lCarolFromMuted = parseCommentLike(finalizeEvent(buildCommentLikeDraft(cCarol, nowSec - 8), mutedSk), undefined, nowSec)!
  const lCarolFromOvermuted = parseCommentLike(finalizeEvent(buildCommentLikeDraft(cCarol, nowSec - 7), overmutedSk), undefined, nowSec)!
  const lCarolFromOutsider = parseCommentLike(finalizeEvent(buildCommentLikeDraft(cCarol, nowSec - 6), outsiderSk), undefined, nowSec)!
  const lAliceFromBob = parseCommentLike(finalizeEvent(buildCommentLikeDraft(cAlice, nowSec - 120), bobSk), undefined, nowSec)!
  const delAliceLikeByBob = parseDeletion(
    finalizeEvent(buildUnlikeDraft([{ id: lAliceFromBob.id, createdAt: lAliceFromBob.createdAt }], nowSec - 110), bobSk),
    nowSec,
  )!
  // Forged deletion by someone else must NOT delete Alice's like on Bob's comment.
  const forgedDel = parseDeletion(
    finalizeEvent({ kind: DELETION_KIND, created_at: nowSec - 100, tags: [['e', lBobFromAlice1.id]], content: '' }, outsiderSk),
    nowSec,
  )!

  const tombstones = buildDeletionTombstones([delAliceLikeByBob, forgedDel])
  const visible = filterVisibleComments(
    [cAlice, cBob, cCarol, cMuted, cOvermuted, cOutsider, cReplyToOutsider, cPubReply],
    tombstones,
    (pk) => isPubkeyAllowedInGraph(graph, pk, root, root, pubPk),
  )

  assert.deepEqual(
    visible.map((c) => c.id).sort(),
    [cAlice.id, cBob.id, cCarol.id, cPubReply.id].sort(),
  )

  const likes = summarizeCommentLikes(
    [lBobFromAlice1, lBobFromAlice2, lBobFromCarol, lCarolFromMuted, lCarolFromOvermuted, lCarolFromOutsider, lAliceFromBob],
    tombstones,
    (pk) => isPubkeyAllowedInGraph(graph, pk, root, root),
    alicePk,
  )

  assert.equal(likes.get(cBob.id)?.count, 2)
  assert.equal(likes.get(cBob.id)?.likedByViewer, true)
  assert.equal(likes.get(cCarol.id)?.count ?? 0, 0)
  assert.equal(likes.get(cAlice.id)?.count ?? 0, 0)

  const proximityFor = (pk: string) =>
    commentProximityRank(computeRelationship(graph, pk, root, root), pk === pubPk)

  // Top sort: Bob (2 likes) -> Alice (0 likes, direct follow dist 1) -> Carol (0 likes, dist 3)
  const topThreads = buildCommentThreads(visible, { order: 'top', likes, proximityFor })
  assert.deepEqual(
    topThreads.map((t) => t.comment.id),
    [cBob.id, cAlice.id, cCarol.id],
  )
  assert.deepEqual(
    topThreads[0].replies.map((r) => r.id),
    [cPubReply.id],
  )

  // Newest sort: Carol (-10s) -> Bob (-200s) -> Alice (-300s)
  const newestThreads = buildCommentThreads(visible, { order: 'new', likes, proximityFor })
  assert.deepEqual(
    newestThreads.map((t) => t.comment.id),
    [cCarol.id, cBob.id, cAlice.id],
  )
})

test('formatRelativeTime formats seconds, minutes, hours, and days cleanly', () => {
  const now = 1_800_000_000
  assert.equal(formatRelativeTime(now - 10, now), 'just now')
  assert.equal(formatRelativeTime(now - 180, now), '3m ago')
  assert.equal(formatRelativeTime(now - 7200, now), '2h ago')
  assert.equal(formatRelativeTime(now - 86_400 * 4, now), '4d ago')
})
