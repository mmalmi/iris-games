import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { SocialGraph } from 'nostr-social-graph'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import {
  PUBLIC_SOCIAL_ROOT,
  badgeDistance,
  computeRelationship,
  discoveryRoot,
  emptyRelationship,
  hasSocialBadge,
  parseProfileEvent,
  publisherLabel,
  sanitizePictureUrl,
  socialBadgeTitle,
} from '../src/publisher-trust.ts'

const now = () => Math.floor(Date.now() / 1000)

test('bundled social graph snapshot matches its pinned SHA-256 and projects public distances', async () => {
  const meta = JSON.parse(readFileSync('node_modules/nostr-social-graph/data/socialGraph.json', 'utf8')) as {
    sha256: string
  }
  const bytes = readFileSync('node_modules/nostr-social-graph/data/socialGraph.bin')
  assert.equal(createHash('sha256').update(bytes).digest('hex'), meta.sha256)

  const graph = await SocialGraph.fromBinary(PUBLIC_SOCIAL_ROOT, new Uint8Array(bytes))

  // Anonymous visitors must never see a "You" badge on the public root.
  const rootRel = computeRelationship(graph, PUBLIC_SOCIAL_ROOT, null, PUBLIC_SOCIAL_ROOT)
  assert.equal(rootRel.isRoot, true)
  assert.equal(rootRel.self, false)
  assert.equal(badgeDistance(rootRel), null)
  assert.equal(hasSocialBadge(rootRel), false)

  // Direct follow of the public root gets distance 1.
  const direct = [...graph.getFollowedByUser(PUBLIC_SOCIAL_ROOT)][0]!
  const directRel = computeRelationship(graph, direct, null, PUBLIC_SOCIAL_ROOT)
  assert.equal(badgeDistance(directRel), 1)
  assert.equal(hasSocialBadge(directRel), true)
  assert.equal(socialBadgeTitle(directRel), 'Direct connection in the public graph')

  // Distance-2 accounts distinguish >10 friends (gold) and 1..10 friends (silver).
  let trustedFound = false
  let friendFound = false
  for (const key of graph.getUsersByFollowDistance(2)) {
    const rel = computeRelationship(graph, key, null, PUBLIC_SOCIAL_ROOT)
    if (!trustedFound && rel.friendsCount > 10 && !rel.muted && !rel.overmuted) {
      assert.equal(badgeDistance(rel), 2)
      assert.equal(hasSocialBadge(rel), true)
      assert.match(socialBadgeTitle(rel), /^Followed by \d+ accounts in the public graph$/)
      trustedFound = true
    }
    if (!friendFound && rel.friendsCount >= 1 && rel.friendsCount <= 10 && !rel.muted && !rel.overmuted) {
      assert.equal(badgeDistance(rel), 2)
      assert.equal(hasSocialBadge(rel), true)
      friendFound = true
    }
    if (trustedFound && friendFound) break
  }
  assert.equal(trustedFound, true)
  assert.equal(friendFound, true)
})

test('personal follow, mute and overmute relationships follow Iris distance semantics', async () => {
  const viewerSk = generateSecretKey()
  const viewer = getPublicKey(viewerSk)
  const friend1Sk = generateSecretKey()
  const friend1 = getPublicKey(friend1Sk)
  const friend2Sk = generateSecretKey()
  const friend2 = getPublicKey(friend2Sk)
  const friend3Sk = generateSecretKey()
  const friend3 = getPublicKey(friend3Sk)
  const secondDegree = getPublicKey(generateSecretKey())
  const mutedPub = getPublicKey(generateSecretKey())
  const overmutedPub = getPublicKey(generateSecretKey())
  const stranger = getPublicKey(generateSecretKey())

  const graph = new SocialGraph(PUBLIC_SOCIAL_ROOT)

  // Before the viewer has any follows, discoveryRoot falls back to public root,
  // while self still resolves to distance 0 ("You").
  assert.equal(discoveryRoot(graph, viewer), PUBLIC_SOCIAL_ROOT)
  const beforeSelf = emptyRelationship(viewer, viewer, true)
  assert.equal(badgeDistance(beforeSelf), 0)
  assert.equal(socialBadgeTitle(beforeSelf), 'You')

  const created_at = now()
  graph.handleEvent(
    [
      finalizeEvent(
        {
          kind: 3,
          created_at,
          tags: [
            ['p', friend1],
            ['p', friend2],
            ['p', friend3],
          ],
          content: '',
        },
        viewerSk,
      ),
      finalizeEvent({ kind: 10000, created_at, tags: [['p', mutedPub]], content: '' }, viewerSk),
      finalizeEvent({ kind: 3, created_at, tags: [['p', secondDegree]], content: '' }, friend1Sk),
      finalizeEvent({ kind: 10000, created_at, tags: [['p', overmutedPub]], content: '' }, friend1Sk),
      finalizeEvent({ kind: 10000, created_at, tags: [['p', overmutedPub]], content: '' }, friend2Sk),
      finalizeEvent({ kind: 10000, created_at, tags: [['p', overmutedPub]], content: '' }, friend3Sk),
    ],
    true,
  )

  const root = discoveryRoot(graph, viewer)
  assert.equal(root, viewer)
  await graph.setRoot(root)

  const selfRel = computeRelationship(graph, viewer, viewer, root)
  assert.equal(badgeDistance(selfRel), 0)
  assert.equal(socialBadgeTitle(selfRel), 'You')

  const friendRel = computeRelationship(graph, friend1, viewer, root)
  assert.equal(badgeDistance(friendRel), 1)
  assert.equal(socialBadgeTitle(friendRel), 'Following')

  const hop2Rel = computeRelationship(graph, secondDegree, viewer, root)
  assert.equal(badgeDistance(hop2Rel), 2)
  assert.equal(hop2Rel.friendsCount, 1)
  assert.equal(socialBadgeTitle(hop2Rel), 'Followed by 1 person you follow')

  const mutedRel = computeRelationship(graph, mutedPub, viewer, root)
  assert.equal(mutedRel.muted, true)
  assert.equal(hasSocialBadge(mutedRel), true)
  assert.equal(socialBadgeTitle(mutedRel), 'Muted')

  const overmutedRel = computeRelationship(graph, overmutedPub, viewer, root)
  assert.equal(overmutedRel.overmuted, true)
  assert.equal(hasSocialBadge(overmutedRel), true)
  assert.equal(socialBadgeTitle(overmutedRel), 'More mutes than follows in your network')

  const strangerRel = computeRelationship(graph, stranger, viewer, root)
  assert.equal(hasSocialBadge(strangerRel), false)
  assert.equal(socialBadgeTitle(strangerRel), '')
})

test('profile parsing sanitizes names and restricts picture URLs to http(s)', () => {
  const pubkey = getPublicKey(generateSecretKey())
  const parsed = parseProfileEvent({
    kind: 0,
    created_at: now(),
    content: JSON.stringify({
      display_name: '  Pixel\u202EFox\u0007  ',
      name: 'fox',
      picture: 'https://cdn.example.com/fox.png',
    }),
  })
  assert.deepEqual(parsed, {
    display_name: 'PixelFox',
    name: 'fox',
    picture: 'https://cdn.example.com/fox.png',
    created_at: parsed?.created_at,
  })
  assert.equal(publisherLabel(pubkey, parsed, 'Iris Games'), 'PixelFox')
  assert.equal(publisherLabel(pubkey, null, 'Iris Games'), 'Iris Games')
  assert.match(publisherLabel(pubkey, null, ''), /^npub1[a-z0-9]{7}…[a-z0-9]{6}$/)

  assert.equal(sanitizePictureUrl('javascript:alert(1)'), '')
  assert.equal(sanitizePictureUrl('data:image/svg+xml,<svg/>'), '')
  assert.equal(sanitizePictureUrl('https://user:pass@example.com/a.png'), '')
  assert.equal(sanitizePictureUrl('https://example.com/a.png'), 'https://example.com/a.png')
})
