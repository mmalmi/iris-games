import { test } from 'node:test'
import assert from 'node:assert/strict'
import { npubEncode } from 'nostr-tools/nip19'
import { manifestHash } from '../src/haps-address.ts'
import { searchAddress } from '../src/search-address.ts'

const npub = npubEncode('12'.repeat(32))
const game = npub + '/star-catch'
const hash = manifestHash('ab'.repeat(32))
const join = 'join=02' + '1'.repeat(64) + '.' + '2'.repeat(48)

test('both current and legacy Games addresses navigate locally with invites and standalone nhash links', () => {
  for (const path of [npub, game, hash, game + '/play?' + join]) {
    for (const prefix of ['', '#/', 'games.iris.to/', 'https://games.iris.to/#/']) {
      assert.equal(searchAddress('  ' + prefix + path + ' '), '#/' + path)
    }
  }
  assert.equal(searchAddress('https://games.iris.to/?listing=' + game), '#/' + game)
  assert.equal(searchAddress('https://games.iris.to/?game=' + game + '#' + join), '#/' + game + '/play?' + join)
})

test('normal searches, unverified play nhash pins, bad checksums, foreign sites and endpoint hints never navigate', () => {
  for (const query of ['pond', 'create', 'settings', 'games.iris.to.evil/#/' + game,
    'https://evil@games.iris.to/#/' + game, game + '/play?relay=wss://example.org',
    game + '/play?nhash=' + hash, 'https://games.iris.to/?game=' + game + '&nhash=' + hash,
    game + '/play?' + join + '?relay=evil', npub.slice(0, -1) + 'x', hash + '1', 'https://games.iris.to/../' + game, game + '/play?nhash=' + hash + '&version=1.0.0']) {
    assert.equal(searchAddress(query), undefined, query)
  }
})
