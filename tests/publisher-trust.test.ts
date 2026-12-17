import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { SocialGraph } from 'nostr-social-graph'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import {
  MAX_VISIBLE_FOLLOW_DISTANCE,
  PUBLIC_SOCIAL_ROOT,
  badgeDistance,
  computeRelationship,
  discoveryRoot,
  emptyRelationship,
  explicitPublisherName,
  hasSocialBadge,
  isAuthorVisible,
  isPubkeyAllowedInGraph,
  parseProfileEvent,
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
  assert.equal(explicitPublisherName(parsed, 'Iris Games'), 'PixelFox')
  assert.equal(explicitPublisherName(null, 'Iris Games'), 'Iris Games')
  assert.equal(explicitPublisherName(null, ''), '')
  for (const address of ['Npub1example', 'nhash1example', 'a'.repeat(64)]) {
    assert.equal(explicitPublisherName(null, address), '')
  }

  assert.equal(sanitizePictureUrl('javascript:alert(1)'), '')
  assert.equal(sanitizePictureUrl('data:image/svg+xml,<svg/>'), '')
  assert.equal(sanitizePictureUrl('https://user:pass@example.com/a.png'), '')
  assert.equal(sanitizePictureUrl('https://example.com/a.png'), 'https://example.com/a.png')
})

test('isAuthorVisible and isPubkeyAllowedInGraph enforce social-graph visibility without growing graph IDs', async () => {
  const viewerSk = generateSecretKey()
  const viewer = getPublicKey(viewerSk)
  const official = getPublicKey(generateSecretKey())
  const hop1Sk = generateSecretKey()
  const hop1 = getPublicKey(hop1Sk)
  const hop2Sk = generateSecretKey()
  const hop2 = getPublicKey(hop2Sk)
  const hop3Sk = generateSecretKey()
  const hop3 = getPublicKey(hop3Sk)
  const hop4Sk = generateSecretKey()
  const hop4 = getPublicKey(hop4Sk)
  const hop5Sk = generateSecretKey()
  const hop5 = getPublicKey(hop5Sk)
  const hop6 = getPublicKey(generateSecretKey())
  const friend2Sk = generateSecretKey()
  const friend2 = getPublicKey(friend2Sk)
  const friend3Sk = generateSecretKey()
  const friend3 = getPublicKey(friend3Sk)
  const mutedPub = getPublicKey(generateSecretKey())
  const overmutedPub = getPublicKey(generateSecretKey())
  const stranger = getPublicKey(generateSecretKey())

  const graph = new SocialGraph(PUBLIC_SOCIAL_ROOT)
  graph.setPprMinRankRatio(0)
  const created_at = now()
  graph.handleEvent(
    [
      finalizeEvent(
        {
          kind: 3,
          created_at,
          tags: [
            ['p', hop1],
            ['p', friend2],
            ['p', friend3],
          ],
          content: '',
        },
        viewerSk,
      ),
      finalizeEvent({ kind: 10000, created_at, tags: [['p', mutedPub]], content: '' }, viewerSk),
      finalizeEvent({ kind: 3, created_at, tags: [['p', hop2]], content: '' }, hop1Sk),
      finalizeEvent({ kind: 3, created_at, tags: [['p', hop3]], content: '' }, hop2Sk),
      finalizeEvent({ kind: 3, created_at, tags: [['p', hop4]], content: '' }, hop3Sk),
      finalizeEvent({ kind: 3, created_at, tags: [['p', hop5]], content: '' }, hop4Sk),
      finalizeEvent({ kind: 3, created_at, tags: [['p', hop6]], content: '' }, hop5Sk),
      finalizeEvent({ kind: 10000, created_at, tags: [['p', overmutedPub]], content: '' }, hop1Sk),
      finalizeEvent({ kind: 10000, created_at, tags: [['p', overmutedPub]], content: '' }, friend2Sk),
      finalizeEvent({ kind: 10000, created_at, tags: [['p', overmutedPub]], content: '' }, friend3Sk),
    ],
    true,
  )

  const root = discoveryRoot(graph, viewer)
  assert.equal(root, viewer)
  await graph.setRoot(root)

  const idsBefore = graph.getInternalData().ids.size
  assert.equal(MAX_VISIBLE_FOLLOW_DISTANCE, 5)

  const cases: Array<[string, boolean]> = [
    [viewer, true],
    [official, true],
    [hop1, true],
    [hop2, true],
    [hop3, true],
    [hop4, true],
    [hop5, true],
    [hop6, false],
    [mutedPub, false],
    [overmutedPub, false],
    [stranger, false],
  ]

  for (const [pubkey, expected] of cases) {
    const isOfficial = pubkey === official
    const rel = computeRelationship(graph, pubkey, viewer, root)
    assert.equal(isAuthorVisible(rel, isOfficial), expected, `isAuthorVisible mismatch for ${pubkey}`)
    assert.equal(
      isPubkeyAllowedInGraph(graph, pubkey, viewer, root, official),
      expected,
      `isPubkeyAllowedInGraph mismatch for ${pubkey}`,
    )
  }

  // Checking strangers or unknown official keys must never allocate IDs in the bounded graph.
  assert.equal(graph.getInternalData().ids.size, idsBefore)

  // Before the graph loads, only viewer, official publisher, and active root are allowed.
  assert.equal(isPubkeyAllowedInGraph(undefined, viewer, viewer, PUBLIC_SOCIAL_ROOT, official), true)
  assert.equal(isPubkeyAllowedInGraph(undefined, official, null, PUBLIC_SOCIAL_ROOT, official), true)
  assert.equal(isPubkeyAllowedInGraph(undefined, PUBLIC_SOCIAL_ROOT, null, PUBLIC_SOCIAL_ROOT, official), true)
  assert.equal(isPubkeyAllowedInGraph(undefined, stranger, null, PUBLIC_SOCIAL_ROOT, official), false)

  // Directly muting the official publisher still hides it for that viewer.
  graph.handleEvent(
    [finalizeEvent({ kind: 10000, created_at: created_at + 1, tags: [['p', official]], content: '' }, viewerSk)],
    true,
  )
  assert.equal(isPubkeyAllowedInGraph(graph, official, viewer, root, official), false)
  assert.equal(isAuthorVisible(computeRelationship(graph, official, viewer, root), true), false)
})

test('parseProfileEvent accepts displayName, username, and large kind-0 payloads up to 64 KiB', () => {
  const longBio = 'a'.repeat(18_000)
  const longPic = 'https://cdn.iris.to/' + 'x'.repeat(600) + '.png'
  const parsed = parseProfileEvent({
    kind: 0,
    created_at: 1700000001,
    content: JSON.stringify({
      displayName: 'Camel Name',
      username: 'handle_name',
      picture: longPic,
      about: longBio,
    }),
  })
  assert.ok(parsed)
  assert.equal(parsed.display_name, 'Camel Name')
  assert.equal(parsed.name, 'handle_name')
  assert.equal(parsed.picture, longPic)
})

test('ingestProfileEvent updates to newer kind-0 and ignores older or empty events', async () => {
  const { get } = await import('svelte/store')
  const { ingestProfileEvent, publisherDirectory } = await import('../src/publisher-directory.ts')

  const sk = generateSecretKey()
  const pk = getPublicKey(sk)
  const nowSec = Math.floor(Date.now() / 1000)

  const v1 = finalizeEvent(
    { kind: 0, created_at: nowSec - 10, tags: [], content: JSON.stringify({ name: 'InitialName' }) },
    sk,
  )
  assert.equal(await ingestProfileEvent(v1), true)
  assert.equal(get(publisherDirectory).profiles.get(pk)?.name, 'InitialName')

  // Newer profile update must replace cached value.
  const v2 = finalizeEvent(
    {
      kind: 0,
      created_at: nowSec - 2,
      tags: [],
      content: JSON.stringify({ display_name: 'UpdatedName', picture: 'https://cdn.iris.to/new.png' }),
    },
    sk,
  )
  assert.equal(await ingestProfileEvent(v2), true)
  assert.equal(get(publisherDirectory).profiles.get(pk)?.display_name, 'UpdatedName')
  assert.equal(get(publisherDirectory).profiles.get(pk)?.picture, 'https://cdn.iris.to/new.png')

  // Older event must not downgrade.
  assert.equal(await ingestProfileEvent(v1), false)
  assert.equal(get(publisherDirectory).profiles.get(pk)?.display_name, 'UpdatedName')

  // Unparseable/empty newer event must not wipe out an already valid cached profile.
  const emptyNewer = finalizeEvent({ kind: 0, created_at: nowSec, tags: [], content: '{}' }, sk)
  assert.equal(await ingestProfileEvent(emptyNewer), false)
  assert.equal(get(publisherDirectory).profiles.get(pk)?.display_name, 'UpdatedName')
})
