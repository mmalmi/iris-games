import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { Event } from 'nostr-tools/pure'
import {
  gameQuery,
  listingHash,
  nhashHash,
  parseAddress,
  parseHashRoute,
  parseListingAddress,
  parseNhashAddress,
  parseProfileAddress,
  playHash,
  profileHash,
  withHashParam,
  withoutHashSessionParams,
  compareVersions,
  isVersion,
  manifestCid,
  manifestHash,
} from '../src/haps-address.ts'
import {
  formatListingDate,
  formatListingDateTime,
  formatListingUpdated,
  isDeletedListingEvent,
  isNewerListing,
  isNewerPlayableRelease,
  listingReleaseKey,
  mergeListings,
  selectGames,
} from '../src/haps.ts'

const address = { author: 'ac'.repeat(32), name: 'pond-hop_2' }
test('publisher paths, standalone nhash links and compact links round trip without selectable hosts or unverified play pins', () => {
  const latest = gameQuery(address)
  assert.deepEqual(parseAddress(latest), address)
  assert.deepEqual(parseAddress(latest.replace('?game=', '?=')), address)
  const cid = '12'.repeat(32) + ':01' + '34'.repeat(32)
  const nhash = manifestHash(cid)
  assert.equal(manifestCid(nhash), cid)
  assert.deepEqual(parseAddress(latest + '&version=1.2.3-beta.42%2Barm.5'), {
    ...address,
    version: '1.2.3-beta.42+arm.5',
  })
  for (const path of [
    latest + '&nhash=',
    latest + '&nhash=bad',
    latest + '&nhash=' + nhash,
    latest + '&nhash=' + nhash.toUpperCase(),
    latest + '&nhash=' + nhash + '&version=1.0.0',
    latest + '/file',
    latest + '/../x',
    latest + '%2Fmore',
    latest + '&game=x',
    latest + '&version=1.0.0&version=2.0.0',
    latest.replace('npub1', 'npub1a'),
    '?game=https://example.invalid',
    '?game=',
    '?=',
  ])
    assert.throws(() => parseAddress(path))
  assert.deepEqual(parseAddress(latest + '&relay=wss://example.invalid'), address)

  // Canonical #/ routes round-trip strictly for profiles, listings, play links, and immutable standalone nhash links.
  const prof = profileHash({ author: address.author })
  assert.deepEqual(parseHashRoute(prof), { kind: 'profile', author: address.author })
  assert.deepEqual(parseProfileAddress(prof), { author: address.author })

  const list = listingHash(address)
  assert.deepEqual(parseHashRoute(list), { kind: 'listing', ...address })
  assert.deepEqual(parseListingAddress('', list), address)

  const playLatest = playHash(address)
  assert.deepEqual(parseHashRoute(playLatest), { kind: 'play', ...address })
  assert.deepEqual(parseAddress('', playLatest), address)

  const directNhash = nhashHash(nhash)
  assert.deepEqual(parseHashRoute(directNhash), { kind: 'nhash', nhash })
  assert.deepEqual(parseNhashAddress(directNhash), { nhash })

  const joined = withHashParam('https://games.iris.to/' + playLatest, 'join', '02' + 'a'.repeat(64) + '.' + 'b'.repeat(48))
  assert.ok(joined.includes('/play?join='))
  assert.equal(withoutHashSessionParams(joined), 'https://games.iris.to/' + playLatest)

  const nhashJoined = withHashParam('https://games.iris.to/' + directNhash, 'world', 'c'.repeat(48))
  assert.equal(nhashJoined, 'https://games.iris.to/' + directNhash + '?world=' + 'c'.repeat(48))
  assert.deepEqual(parseHashRoute(new URL(nhashJoined).hash), { kind: 'nhash', nhash })
  assert.equal(withoutHashSessionParams(nhashJoined), 'https://games.iris.to/' + directNhash)

  for (const badHash of [
    '#/npub1bad',
    '#/nhash1bad',
    prof + '?extra=1',
    list + '?extra=1',
    playLatest + '/extra',
    playLatest + '?nhash=' + nhash,
    playLatest + '?nhash=' + nhash + '&version=1.0.0',
    '#/unknown',
  ]) {
    assert.deepEqual(parseHashRoute(badHash), { kind: 'invalid' })
  }
})
test('newest game is selected by SemVer, exact release links never upgrade', () => {
  const sorted = [
    '1.0.0-alpha',
    '1.0.0-alpha.1',
    '1.0.0-alpha.9',
    '1.0.0-alpha.10',
    '1.0.0-beta',
    '1.0.0',
    '1.0.10',
    '1.10.0',
    '2.0.0',
  ]
  assert.deepEqual([...sorted].reverse().sort(compareVersions), sorted)
  assert.equal(compareVersions('1.0.0+build.9', '1.0.0+build.10'), 0)
  for (const bad of ['1', '01.1.1', 'x.y.z', '1.0.0-01', '1.0.0_foo', '1.0.0+', '1.0.0+2..a'])
    assert.equal(isVersion(bad), false)
  const head = {
    schema: 'haps.package-head.v1',
    payload: 'htree://nhash1abc',
    releases: ['2.0.0', '1.0.0'].map((version) => ({
      version,
      id: 'aa'.repeat(32),
      cid: 'cc'.repeat(32),
      target: 'iris-game-v1',
    })),
  }
  const ev: Event = {
    pubkey: address.author,
    id: 'de'.repeat(32),
    kind: 32267,
    created_at: 10,
    tags: [
      ['d', address.name],
      ['haps_head', '1'],
    ],
    content: JSON.stringify(head),
    sig: '',
  }
  assert.equal(selectGames([ev])[0].version, '2.0.0')
  assert.equal(selectGames([ev], { ...address, version: '1.0.0' })[0].version, '1.0.0')
  assert.deepEqual(selectGames([ev], { ...address, version: '0.3.0' }), [])
  assert.deepEqual(selectGames([ev], { ...address, author: 'ff'.repeat(32) }), [])
  assert.deepEqual(selectGames([ev, { ...ev, created_at: 11, content: '{}' }]), [])
  assert.deepEqual(
    selectGames([{ ...ev, content: JSON.stringify({ ...head, payload: 'https://example.invalid' }) }]),
    [],
  )
})

test('isNewerListing and isNewerPlayableRelease distinguish metadata edits from new playable builds', () => {
  const makeHead = (opts: {
    id: string
    created_at: number
    version: string
    releaseId: string
    payload: string
    summary?: string
  }): Event => ({
    pubkey: address.author,
    id: opts.id,
    kind: 32267,
    created_at: opts.created_at,
    tags: [
      ['d', address.name],
      ['haps_head', '1'],
      ...(opts.summary ? [['summary', opts.summary]] : []),
    ],
    content: JSON.stringify({
      schema: 'haps.package-head.v1',
      payload: opts.payload,
      releases: [
        {
          version: opts.version,
          id: opts.releaseId,
          cid: 'cc'.repeat(32),
          target: 'iris-game-v1',
        },
      ],
    }),
    sig: '',
  })

  const v1 = selectGames([
    makeHead({
      id: 'b1'.repeat(32),
      created_at: 100,
      version: '1.0.0',
      releaseId: '11'.repeat(32),
      payload: 'htree://nhash1aaa',
      summary: 'Old summary',
    }),
  ])[0]
  const metadataEdit = selectGames([
    makeHead({
      id: 'b2'.repeat(32),
      created_at: 110,
      version: '1.0.0',
      releaseId: '11'.repeat(32),
      payload: 'htree://nhash1aaa',
      summary: 'Updated summary',
    }),
  ])[0]
  const sameVersionRebuild = selectGames([
    makeHead({
      id: 'b3'.repeat(32),
      created_at: 120,
      version: '1.0.0',
      releaseId: '22'.repeat(32),
      payload: 'htree://nhash1bbb',
    }),
  ])[0]
  const v2 = selectGames([
    makeHead({
      id: 'b4'.repeat(32),
      created_at: 130,
      version: '1.1.0',
      releaseId: '33'.repeat(32),
      payload: 'htree://nhash1ccc',
    }),
  ])[0]
  const sameTimeTieWinner = selectGames([
    makeHead({
      id: 'a0'.repeat(32),
      created_at: 130,
      version: '1.1.0',
      releaseId: '44'.repeat(32),
      payload: 'htree://nhash1ddd',
    }),
  ])[0]

  assert.equal(isNewerListing(metadataEdit, v1), true)
  assert.equal(isNewerPlayableRelease(metadataEdit, v1), false)
  assert.equal(isNewerListing(v1, metadataEdit), false)

  assert.equal(isNewerListing(sameVersionRebuild, metadataEdit), true)
  assert.equal(isNewerPlayableRelease(sameVersionRebuild, metadataEdit), true)
  assert.notEqual(listingReleaseKey(sameVersionRebuild), listingReleaseKey(v1))

  assert.equal(isNewerListing(v2, sameVersionRebuild), true)
  assert.equal(isNewerPlayableRelease(v2, sameVersionRebuild), true)

  assert.equal(isNewerListing(sameTimeTieWinner, v2), true)
  assert.equal(isNewerListing(v2, sameTimeTieWinner), false)

  const merged = mergeListings([v1], [v2, metadataEdit])
  assert.equal(merged.changed, true)
  assert.equal(merged.listings.length, 1)
  assert.equal(merged.listings[0].version, '1.1.0')
  assert.equal(mergeListings(merged.listings, [v1]).changed, false)
})

test('formatListingUpdated renders clean relative times under 14 days and calendar dates beyond', () => {
  const now = Math.floor(Date.UTC(2026, 11, 17, 12, 0, 0) / 1000)
  assert.equal(formatListingDate(0, now), '')
  assert.equal(formatListingUpdated(-10, now), '')
  assert.equal(formatListingUpdated(Number.NaN, now), '')

  assert.equal(formatListingUpdated(now, now), 'Updated just now')
  assert.equal(formatListingUpdated(now - 59, now), 'Updated just now')
  assert.equal(formatListingUpdated(now + 120, now), 'Updated just now')
  assert.equal(formatListingUpdated(now - 60, now), 'Updated 1m ago')
  assert.equal(formatListingUpdated(now - 3599, now), 'Updated 59m ago')
  assert.equal(formatListingUpdated(now - 3600, now), 'Updated 1h ago')
  assert.equal(formatListingUpdated(now - 86_399, now), 'Updated 23h ago')
  assert.equal(formatListingUpdated(now - 86_400, now), 'Updated 1d ago')
  assert.equal(formatListingUpdated(now - 86_400 * 13, now), 'Updated 13d ago')

  const sameYearTs = Math.floor(Date.UTC(2026, 9, 15, 12, 0, 0) / 1000)
  const sameYearLabel = formatListingUpdated(sameYearTs, now)
  assert.ok(sameYearLabel.startsWith('Updated '))
  assert.ok(!sameYearLabel.includes('ago'))
  assert.ok(!sameYearLabel.includes('2026'))

  const prevYearTs = Math.floor(Date.UTC(2025, 9, 15, 12, 0, 0) / 1000)
  const prevYearLabel = formatListingUpdated(prevYearTs, now)
  assert.ok(prevYearLabel.startsWith('Updated '))
  assert.ok(prevYearLabel.includes('2025'))

  const farFutureTs = Math.floor(Date.UTC(2027, 2, 10, 12, 0, 0) / 1000)
  const farFutureLabel = formatListingUpdated(farFutureTs, now)
  assert.ok(farFutureLabel.startsWith('Updated '))
  assert.ok(farFutureLabel.includes('2027'))

  assert.equal(formatListingDateTime(0), '')
  assert.ok(formatListingDateTime(prevYearTs).includes('2025'))
})

test('null, empty, or deleted kind-32267 replacements hide older listings regardless of arrival order', () => {
  const head = {
    schema: 'haps.package-head.v1',
    description: 'Stealth fortress.',
    payload: 'htree://nhash1abc',
    releases: [{ version: '0.2.0', id: '11'.repeat(32), cid: '22'.repeat(32), target: 'iris-game-v1' }],
  }
  const live: Event = {
    id: 'aa'.repeat(32),
    pubkey: address.author,
    created_at: 100,
    kind: 32267,
    tags: [
      ['d', 'wolfenberg'],
      ['name', 'Wolfenberg'],
      ['t', 'iris-game'],
      ['haps_head', '1'],
    ],
    content: JSON.stringify(head),
    sig: '00'.repeat(64),
  }
  const tombstones: Event[] = [
    { ...live, id: 'b1'.repeat(32), created_at: 200, tags: [['d', 'wolfenberg']], content: '' },
    { ...live, id: 'b2'.repeat(32), created_at: 200, tags: [['d', 'wolfenberg']], content: 'null' },
    { ...live, id: 'b3'.repeat(32), created_at: 200, tags: [['d', 'wolfenberg']], content: '{}' },
    { ...live, id: 'b4'.repeat(32), created_at: 200, tags: [['d', 'wolfenberg']], content: '{"deleted":true}' },
    {
      ...live,
      id: 'b5'.repeat(32),
      created_at: 200,
      tags: [['d', 'wolfenberg'], ['haps_head', '1']],
      content: JSON.stringify({ schema: 'haps.package-head.v1', releases: [] }),
    },
    {
      ...live,
      id: 'b6'.repeat(32),
      created_at: 200,
      tags: [['d', 'wolfenberg'], ['deleted', '1']],
      content: JSON.stringify(head),
    },
  ]

  assert.equal(isDeletedListingEvent(live), false)
  for (const tomb of tombstones) {
    assert.equal(isDeletedListingEvent(tomb), true)
    assert.deepEqual(selectGames([live, tomb]), [])
    assert.deepEqual(selectGames([tomb, live]), [])
    assert.deepEqual(selectGames([live, tomb], { author: address.author, name: 'wolfenberg' }), [])
  }

  // An older tombstone does not hide a newer republished listing.
  const olderTomb: Event = {
    ...live,
    id: 'c1'.repeat(32),
    created_at: 50,
    tags: [['d', 'wolfenberg']],
    content: '',
  }
  const republished = selectGames([olderTomb, live])
  assert.equal(republished.length, 1)
  assert.equal(republished[0].name, 'wolfenberg')
})
