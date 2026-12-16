import { test } from 'node:test'
import assert from 'node:assert/strict'
import { npubEncode } from 'nostr-tools/nip19'
import { encodeJoinToken, manifestHash } from '../src/haps-address.ts'
import { searchAddress } from '../src/search-address.ts'

const npub = npubEncode('12'.repeat(32))
const game = npub + '/star-catch'
const hash = manifestHash('ab'.repeat(32))
const join = 'join=' + encodeJoinToken('02' + '1'.repeat(64), '2'.repeat(48))

test('both current path and legacy Games addresses navigate locally with invites and standalone nhash links', () => {
  for (const prefix of ['', '#/', 'games.iris.to/', 'https://games.iris.to/', 'https://games.iris.to/#/']) {
    assert.equal(searchAddress('  ' + prefix + npub + ' '), '/' + npub)
    assert.equal(searchAddress('  ' + prefix + game + ' '), '/' + game)
    assert.equal(searchAddress('  ' + prefix + hash + ' '), '#/' + hash)
    assert.equal(searchAddress('  ' + prefix + game + '/play?' + join + ' '), '/' + game + '/play#' + join)
    assert.equal(searchAddress('  ' + prefix + npub + ' ', false), '#/' + npub)
    assert.equal(searchAddress('  ' + prefix + game + ' ', false), '#/' + game)
  }
  assert.equal(searchAddress('https://games.iris.to/' + game + '/play#' + join), '/' + game + '/play#' + join)
  assert.equal(searchAddress('https://games.iris.to/' + game + '/play#' + join, false), '#/' + game + '/play?' + join)
  assert.equal(searchAddress('https://games.iris.to/?listing=' + game), '/' + game)
  assert.equal(searchAddress('https://games.iris.to/?game=' + game + '#' + join), '/' + game + '/play#' + join)
})

test('normal searches, unverified play nhash pins, bad checksums, foreign sites and endpoint hints never navigate', () => {
  for (const query of ['pond', 'create', 'settings', 'games.iris.to.evil/#/' + game,
    'https://evil@games.iris.to/#/' + game, game + '/play?relay=wss://example.org',
    game + '/play?nhash=' + hash, 'https://games.iris.to/?game=' + game + '&nhash=' + hash,
    game + '/play?' + join + '?relay=evil', npub.slice(0, -1) + 'x', hash + '1', 'https://games.iris.to/../' + game, game + '/play?nhash=' + hash + '&version=1.0.0']) {
    assert.equal(searchAddress(query), undefined, query)
  }
})
