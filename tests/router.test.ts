import assert from 'node:assert/strict'
import test from 'node:test'
import { npubEncode } from 'nostr-tools/nip19'
import {
  encodeJoinToken,
  listingHash,
  listingPath,
  manifestHash,
  nhashHash,
  playHash,
  playPath,
  profileHash,
  profilePath,
} from '../src/haps-address.ts'
import {
  GAMES_ORIGIN,
  classifyRoute,
  isDockableMenuRoute,
  isSameOriginUrl,
  playerMatchesGameAddress,
  playerMatchesRoute,
  shouldReplaceHistoryForLaunch,
} from '../src/router.ts'

const sampleManifest = 'a9a80b4ed851eca01c4e50cd7784ea6dbbb276894d5da716d1482622ffeac5c5:013425055bc8b6505a5ac4558a603a061ab2a7f2d979c7f1fdb15a66fcf1225385'
const sampleNhash = manifestHash(sampleManifest)
const thirdPartyAuthor = 'a'.repeat(64)
const thirdPartyNpub = npubEncode(thirdPartyAuthor)
const thirdPartyPlay = `?game=${thirdPartyNpub}/lanibombers`

test('classifies store, listing, settings, create, sandbox-dev, watch, and package routes across origins', () => {
  assert.deepEqual(
    classifyRoute({ origin: GAMES_ORIGIN, pathname: '/', search: '', hash: '' }),
    { kind: 'library', view: 'store', url: '/', hash: '' },
  )
  assert.deepEqual(
    classifyRoute({ origin: 'http://127.0.0.1:5173', pathname: '/', search: '', hash: '' }),
    { kind: 'library', view: 'store', url: '/', hash: '' },
  )
  assert.deepEqual(
    classifyRoute({ origin: 'http://127.0.0.1:5173', pathname: '/', search: '?games', hash: '' }),
    { kind: 'library', view: 'store', url: '/?games', hash: '' },
  )
  assert.deepEqual(
    classifyRoute({
      origin: 'http://127.0.0.1:5173',
      pathname: '/',
      search: `?listing=${thirdPartyNpub}/lanibombers`,
      hash: '',
    }),
    { kind: 'library', view: 'listing', url: `/?listing=${thirdPartyNpub}/lanibombers`, hash: '' },
  )
  assert.deepEqual(
    classifyRoute({ origin: 'http://127.0.0.1:5173', pathname: '/', search: '?settings', hash: '' }),
    { kind: 'library', view: 'settings', url: '/?settings', hash: '' },
  )
  assert.deepEqual(
    classifyRoute({ origin: GAMES_ORIGIN, pathname: '/create', search: '', hash: '' }),
    { kind: 'library', view: 'create', url: '/create', hash: '' },
  )
  assert.deepEqual(
    classifyRoute({ origin: 'http://127.0.0.1:5173', pathname: '/create/', search: '', hash: '#wasm-v1-abi' }),
    { kind: 'library', view: 'create', url: '/create/#wasm-v1-abi', hash: '#wasm-v1-abi' },
  )

  const sandboxDev = classifyRoute({
    origin: 'http://127.0.0.1:5173',
    pathname: '/',
    search: '?sandbox',
    hash: '',
  })
  assert.equal(sandboxDev.kind, 'sandbox-dev')
  assert.equal(sandboxDev.key, 'sandbox-dev')

  const watchRoute = classifyRoute({
    origin: GAMES_ORIGIN,
    pathname: '/',
    search: '',
    hash: '#watch=abc',
  })
  assert.equal(watchRoute.kind, 'watch')
  assert.equal(watchRoute.key, 'watch:#watch=abc')

  // Haps package is classified as library/package with parsed identity
  const pkgRoute = classifyRoute({
    origin: GAMES_ORIGIN,
    pathname: '/',
    search: thirdPartyPlay,
    hash: '#join=abc',
  })
  assert.equal(pkgRoute.kind, 'library')
  if (pkgRoute.kind === 'library') {
    assert.equal(pkgRoute.view, 'package')
    assert.equal(pkgRoute.author, thirdPartyAuthor)
    assert.equal(pkgRoute.packageName, 'lanibombers')
    assert.equal(pkgRoute.nhash, undefined)
    assert.equal(pkgRoute.hash, '#join=abc')
    assert.equal(isDockableMenuRoute(pkgRoute), false)
  }

  assert.equal(
    isDockableMenuRoute(classifyRoute({ origin: GAMES_ORIGIN, pathname: '/', search: '', hash: '' })),
    true,
  )
  assert.equal(
    isDockableMenuRoute(
      classifyRoute({
        origin: GAMES_ORIGIN,
        pathname: '/',
        search: `?listing=${thirdPartyNpub}/lanibombers`,
        hash: '',
      }),
    ),
    true,
  )
  assert.equal(
    isDockableMenuRoute(classifyRoute({ origin: GAMES_ORIGIN, pathname: '/', search: '?settings', hash: '' })),
    true,
  )
  assert.equal(
    isDockableMenuRoute(classifyRoute({ origin: GAMES_ORIGIN, pathname: '/create', search: '', hash: '' })),
    true,
  )
})

test('matches running players for Back/Forward expansion and Play-again resume', () => {
  const sandboxPlayer = {
    kind: 'sandbox' as const,
    key: `pkg:${thirdPartyAuthor}/lanibombers`,
    url: '/' + thirdPartyPlay,
    author: thirdPartyAuthor,
    packageName: 'lanibombers',
    hash: '',
  }
  const forwardToPlay = classifyRoute({
    origin: GAMES_ORIGIN,
    pathname: '/',
    search: thirdPartyPlay,
    hash: '',
  })
  const forwardToDifferentRoom = classifyRoute({
    origin: GAMES_ORIGIN,
    pathname: '/',
    search: thirdPartyPlay,
    hash: '#join=room2',
  })
  assert.equal(playerMatchesRoute(sandboxPlayer, forwardToPlay, null), true)
  assert.equal(playerMatchesRoute(sandboxPlayer, forwardToDifferentRoom, null), false)
  assert.equal(
    playerMatchesGameAddress(sandboxPlayer, { author: thirdPartyAuthor, packageName: 'lanibombers' }),
    true,
  )
  assert.equal(
    playerMatchesGameAddress(sandboxPlayer, { author: thirdPartyAuthor, packageName: 'other-game' }),
    false,
  )

  // Local folder players match strictly via history.state.irisLocalPlayer
  const localPlayer = {
    kind: 'sandbox' as const,
    key: 'local:7',
    url: '/',
    local: true,
    localId: 7,
  }
  const storeRoute = classifyRoute({
    origin: 'http://127.0.0.1:5173',
    pathname: '/',
    search: '',
    hash: '',
  })
  assert.equal(playerMatchesRoute(localPlayer, storeRoute, null), false)
  assert.equal(playerMatchesRoute(localPlayer, storeRoute, { irisLocalPlayer: 7 }), true)
  assert.equal(playerMatchesRoute(localPlayer, storeRoute, { irisLocalPlayer: 8 }), false)
})

test('pushes history when launching from listing/store and replaces only when canonicalizing a direct ?game= link', () => {
  assert.equal(shouldReplaceHistoryForLaunch(`?listing=${thirdPartyNpub}/lanibombers`, ''), false)
  assert.equal(shouldReplaceHistoryForLaunch('?games', ''), false)
  assert.equal(shouldReplaceHistoryForLaunch('', ''), false)
  assert.equal(shouldReplaceHistoryForLaunch(thirdPartyPlay, ''), true)
  assert.equal(shouldReplaceHistoryForLaunch(thirdPartyPlay, '#join=room1'), true)
})

test('same-origin check allows internal routes and rejects cross-origin targets', () => {
  assert.notEqual(isSameOriginUrl('./?settings', GAMES_ORIGIN, GAMES_ORIGIN + '/'), null)
  assert.equal(isSameOriginUrl('https://other.iris.to/', GAMES_ORIGIN, GAMES_ORIGIN + '/'), null)
  assert.equal(isSameOriginUrl('https://git.iris.to/#/foo', GAMES_ORIGIN, GAMES_ORIGIN + '/'), null)
})

test('classifies #/ profile, listing, play, nhash, settings, and invalid routes cleanly', () => {
  const profHash = profileHash({ author: thirdPartyAuthor })
  const listHash = listingHash({ author: thirdPartyAuthor, name: 'lanibombers' })
  const playRouteHash = playHash({ author: thirdPartyAuthor, name: 'lanibombers' })
  const directNhash = nhashHash(sampleNhash)

  assert.deepEqual(
    classifyRoute({ origin: GAMES_ORIGIN, pathname: '/', search: '', hash: profHash }),
    { kind: 'library', view: 'profile', url: '/' + profHash, author: thirdPartyAuthor, hash: profHash },
  )
  assert.deepEqual(
    classifyRoute({ origin: GAMES_ORIGIN, pathname: '/', search: '', hash: listHash }),
    {
      kind: 'library',
      view: 'listing',
      url: '/' + listHash,
      author: thirdPartyAuthor,
      packageName: 'lanibombers',
      hash: listHash,
    },
  )
  assert.equal(
    classifyRoute({ origin: GAMES_ORIGIN, pathname: '/', search: '', hash: '#/settings' }).kind,
    'library',
  )

  const sampleJoin = encodeJoinToken('02' + '1'.repeat(64), 'a'.repeat(48))
  const pkgHashRoute = classifyRoute({
    origin: GAMES_ORIGIN,
    pathname: '/',
    search: '',
    hash: playRouteHash + '?join=' + sampleJoin,
  })
  assert.equal(pkgHashRoute.kind, 'library')
  if (pkgHashRoute.kind === 'library') {
    assert.equal(pkgHashRoute.view, 'package')
    assert.equal(pkgHashRoute.author, thirdPartyAuthor)
    assert.equal(pkgHashRoute.packageName, 'lanibombers')
    assert.equal(pkgHashRoute.nhash, undefined)
    assert.equal(pkgHashRoute.hash, '#join=' + sampleJoin)
  }

  // Unverified ?nhash= pins on #/npub/game/play are rejected as invalid routes.
  const spoofedPin = classifyRoute({
    origin: GAMES_ORIGIN,
    pathname: '/',
    search: '',
    hash: playRouteHash + '?nhash=' + sampleNhash,
  })
  assert.equal(spoofedPin.kind, 'library')
  if (spoofedPin.kind === 'library') {
    assert.equal(spoofedPin.view, 'invalid')
  }

  const nhashRoute = classifyRoute({
    origin: GAMES_ORIGIN,
    pathname: '/',
    search: '',
    hash: directNhash,
  })
  assert.equal(nhashRoute.kind, 'library')
  if (nhashRoute.kind === 'library') {
    assert.equal(nhashRoute.view, 'package')
    assert.equal(nhashRoute.nhash, sampleNhash)
    assert.equal(isDockableMenuRoute(nhashRoute), false)
  }

  const invalidRoute = classifyRoute({
    origin: GAMES_ORIGIN,
    pathname: '/',
    search: '',
    hash: '#/not-a-valid-route',
  })
  assert.equal(invalidRoute.kind, 'library')
  if (invalidRoute.kind === 'library') {
    assert.equal(invalidRoute.view, 'invalid')
    assert.equal(isDockableMenuRoute(invalidRoute), true)
  }

  assert.equal(shouldReplaceHistoryForLaunch('', listHash), false)
  assert.equal(shouldReplaceHistoryForLaunch('', profHash), false)
  assert.equal(shouldReplaceHistoryForLaunch('', playRouteHash), true)
  assert.equal(shouldReplaceHistoryForLaunch('', directNhash), true)
})

test('classifies clean path routes (/npub, /npub/game, /npub/game/play) and rejects query secrets or nhash pins', () => {
  const profPath = profilePath({ author: thirdPartyAuthor })
  const listPath = listingPath({ author: thirdPartyAuthor, name: 'lanibombers' })
  const playRoutePath = playPath({ author: thirdPartyAuthor, name: 'lanibombers' })
  const sampleJoin = encodeJoinToken('02' + '1'.repeat(64), 'a'.repeat(48))
  const joinHash = '#join=' + sampleJoin

  assert.deepEqual(
    classifyRoute({ origin: GAMES_ORIGIN, pathname: profPath, search: '', hash: '' }),
    { kind: 'library', view: 'profile', url: profPath, author: thirdPartyAuthor, hash: '' },
  )
  assert.deepEqual(
    classifyRoute({ origin: GAMES_ORIGIN, pathname: listPath, search: '', hash: '' }),
    {
      kind: 'library',
      view: 'listing',
      url: listPath,
      author: thirdPartyAuthor,
      packageName: 'lanibombers',
      hash: '',
    },
  )

  const playRoute = classifyRoute({
    origin: GAMES_ORIGIN,
    pathname: playRoutePath,
    search: '',
    hash: joinHash,
  })
  assert.equal(playRoute.kind, 'library')
  if (playRoute.kind === 'library') {
    assert.equal(playRoute.view, 'package')
    assert.equal(playRoute.author, thirdPartyAuthor)
    assert.equal(playRoute.packageName, 'lanibombers')
    assert.equal(playRoute.hash, joinHash)
    assert.equal(isDockableMenuRoute(playRoute), false)
  }

  // Server-visible query secrets (?join=) and unverified ?nhash= pins on path routes are rejected.
  for (const bad of [
    { pathname: playRoutePath, search: '?nhash=' + sampleNhash, hash: '' },
    { pathname: playRoutePath, search: '?join=' + sampleJoin, hash: '' },
    { pathname: '/npub1bad', search: '', hash: '' },
    { pathname: listPath + '/extra', search: '', hash: '' },
  ]) {
    const res = classifyRoute({ origin: GAMES_ORIGIN, ...bad })
    assert.equal(res.kind, 'library')
    if (res.kind === 'library') assert.equal(res.view, 'invalid')
  }

  assert.equal(shouldReplaceHistoryForLaunch('', '', listPath), false)
  assert.equal(shouldReplaceHistoryForLaunch('', '', profPath), false)
  assert.equal(shouldReplaceHistoryForLaunch('', '', playRoutePath), true)
  assert.equal(shouldReplaceHistoryForLaunch('', joinHash, playRoutePath), true)
})

test('playerMatchesGameAddress refuses to resume an older minimized build when a newer release is requested', () => {
  const active = {
    kind: 'sandbox' as const,
    key: `pkg:${thirdPartyAuthor}/lanibombers`,
    url: playPath({ author: thirdPartyAuthor, name: 'lanibombers' }),
    author: thirdPartyAuthor,
    packageName: 'lanibombers',
    releaseId: '11'.repeat(32),
    payload: 'htree://nhash1old',
  }
  assert.equal(
    playerMatchesGameAddress(active, {
      author: thirdPartyAuthor,
      packageName: 'lanibombers',
      releaseId: '11'.repeat(32),
      payload: 'htree://nhash1old',
    }),
    true,
  )
  assert.equal(
    playerMatchesGameAddress(active, {
      author: thirdPartyAuthor,
      packageName: 'lanibombers',
      releaseId: '22'.repeat(32),
      payload: 'htree://nhash1new',
    }),
    false,
  )
})
