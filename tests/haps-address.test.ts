import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { Event } from 'nostr-tools/pure'
import {
  gameQuery,
  parseAddress,
  compareVersions,
  isVersion,
  manifestCid,
  manifestHash,
} from '../src/haps-address.ts'
import { selectGames } from '../src/haps.ts'

const address = { author: 'ac'.repeat(32), name: 'pond-hop_2' }
test('publisher paths, hash pins and compact links round trip without selectable hosts', () => {
  const latest = gameQuery(address)
  assert.deepEqual(parseAddress(latest), address)
  assert.deepEqual(parseAddress(latest.replace('?game=', '?=')), address)
  const cid = '12'.repeat(32) + ':01' + '34'.repeat(32)
  const exact = { ...address, nhash: manifestHash(cid) }
  assert.equal(manifestCid(exact.nhash), cid)
  assert.equal(gameQuery(exact), latest + '&nhash=' + exact.nhash)
  assert.deepEqual(parseAddress(latest + '&version=1.2.3-beta.42%2Barm.5'), {
    ...address,
    version: '1.2.3-beta.42+arm.5',
  })
  assert.deepEqual(parseAddress(gameQuery(exact)), exact)
  for (const path of [
    latest + '&nhash=',
    latest + '&nhash=bad',
    latest + '&nhash=' + exact.nhash.toUpperCase(),
    gameQuery(exact) + '&nhash=' + exact.nhash,
    gameQuery(exact) + '&version=1.0.0',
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
