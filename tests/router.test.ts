import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { decode, npubEncode } from 'nostr-tools/nip19'
import { manifestHash } from '../src/haps-address.ts'

const lock = JSON.parse(readFileSync(new URL('../games.lock.json', import.meta.url), 'utf8')) as {
  publisher: string
  releases: {
    'iris-worlds': { version: string; manifest: string }
    'pond-hop': { version: string; manifest: string }
  }
}
const shelfAuthor = decode(lock.publisher).data as string
const worldsNhash = manifestHash(lock.releases['iris-worlds'].manifest)
const pondNhash = manifestHash(lock.releases['pond-hop'].manifest)
const worldsQuery = `?game=${lock.publisher}/iris-worlds&nhash=${worldsNhash}`
const pondQuery = `?game=${lock.publisher}/pond-hop&nhash=${pondNhash}`

Object.assign(globalThis, {
  __SHELF__: {
    publisher: lock.publisher,
    author: shelfAuthor,
    worlds: {
      query: worldsQuery,
      version: lock.releases['iris-worlds'].version,
      manifest: lock.releases['iris-worlds'].manifest,
      title: 'Iris Worlds',
      objective: '',
    },
    pond: {
      query: pondQuery,
      version: lock.releases['pond-hop'].version,
      manifest: lock.releases['pond-hop'].manifest,
      title: 'Pond Hop',
      objective: '',
    },
  },
})

const {
  GAMES_ORIGIN,
  WORLDS_ORIGIN,
  classifyRoute,
  isDockableMenuRoute,
  isSameOriginUrl,
  playerMatchesGameAddress,
  playerMatchesRoute,
  shouldReplaceHistoryForLaunch,
} = await import('../src/router.ts')

const thirdPartyAuthor = 'a'.repeat(64)
const thirdPartyNpub = npubEncode(thirdPartyAuthor)
const thirdPartyPin = `?game=${thirdPartyNpub}/lanibombers&nhash=${pondNhash}`
const thirdPartyUnpinned = `?game=${thirdPartyNpub}/lanibombers`

test('classifies store, listing, settings, featured, and third-party game routes across origins', () => {
  assert.equal(
    classifyRoute({ origin: GAMES_ORIGIN, pathname: '/', search: '', hash: '' }).kind,
    'library',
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

  const pondRoute = classifyRoute({
    origin: GAMES_ORIGIN,
    pathname: '/',
    search: pondQuery,
    hash: '',
  })
  assert.equal(pondRoute.kind, 'pond')
  assert.equal(pondRoute.key, 'featured:pond')

  const shortPond = classifyRoute({
    origin: 'http://127.0.0.1:5173',
    pathname: '/',
    search: '?pond',
    hash: '',
  })
  assert.equal(shortPond.kind, 'pond')
  assert.equal(shortPond.key, 'featured:pond')

  const worldsRoute = classifyRoute({
    origin: GAMES_ORIGIN,
    pathname: '/',
    search: worldsQuery,
    hash: '',
  })
  assert.equal(worldsRoute.kind, 'worlds')
  assert.equal(worldsRoute.key, 'featured:worlds')

  // worlds.iris.to defaults to Worlds player
  assert.equal(
    classifyRoute({ origin: WORLDS_ORIGIN, pathname: '/', search: '', hash: '' }).kind,
    'worlds',
  )

  // Third-party Haps package is classified as library/package with parsed identity
  const pkgRoute = classifyRoute({
    origin: GAMES_ORIGIN,
    pathname: '/',
    search: thirdPartyPin,
    hash: '#join=abc',
  })
  assert.equal(pkgRoute.kind, 'library')
  if (pkgRoute.kind === 'library') {
    assert.equal(pkgRoute.view, 'package')
    assert.equal(pkgRoute.author, thirdPartyAuthor)
    assert.equal(pkgRoute.packageName, 'lanibombers')
    assert.equal(pkgRoute.nhash, pondNhash)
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
})

test('matches running players for Back/Forward expansion and Play-again resume', () => {
  const pondPlayer = {
    kind: 'pond' as const,
    key: 'featured:pond',
    url: '/' + pondQuery,
    author: shelfAuthor,
    packageName: 'pond-hop',
    nhash: pondNhash,
    hash: '',
  }
  const shortPondRoute = classifyRoute({
    origin: 'http://127.0.0.1:5173',
    pathname: '/',
    search: '?pond',
    hash: '',
  })
  const pinnedPondRoute = classifyRoute({
    origin: 'http://127.0.0.1:5173',
    pathname: '/',
    search: pondQuery,
    hash: '',
  })
  assert.equal(playerMatchesRoute(pondPlayer, shortPondRoute, null), true)
  assert.equal(playerMatchesRoute(pondPlayer, pinnedPondRoute, null), true)
  assert.equal(
    playerMatchesGameAddress(pondPlayer, { author: shelfAuthor, packageName: 'pond-hop' }),
    true,
  )
  assert.equal(
    playerMatchesGameAddress(pondPlayer, { author: shelfAuthor, packageName: 'iris-worlds' }),
    false,
  )

  const sandboxPlayer = {
    kind: 'sandbox' as const,
    key: `pkg:${thirdPartyAuthor}/lanibombers@${pondNhash}`,
    url: '/' + thirdPartyPin,
    author: thirdPartyAuthor,
    packageName: 'lanibombers',
    nhash: pondNhash,
    hash: '',
  }
  const forwardToPinned = classifyRoute({
    origin: GAMES_ORIGIN,
    pathname: '/',
    search: thirdPartyPin,
    hash: '',
  })
  const forwardToUnpinned = classifyRoute({
    origin: GAMES_ORIGIN,
    pathname: '/',
    search: thirdPartyUnpinned,
    hash: '',
  })
  const forwardToDifferentRoom = classifyRoute({
    origin: GAMES_ORIGIN,
    pathname: '/',
    search: thirdPartyPin,
    hash: '#join=room2',
  })
  assert.equal(playerMatchesRoute(sandboxPlayer, forwardToPinned, null), true)
  assert.equal(playerMatchesRoute(sandboxPlayer, forwardToUnpinned, null), true)
  assert.equal(playerMatchesRoute(sandboxPlayer, forwardToDifferentRoom, null), false)

  // Local folder players match strictly via history.state.irisLocalPlayer
  const localPlayer = {
    kind: 'sandbox' as const,
    key: 'local:7',
    url: '/?games',
    local: true,
    localId: 7,
  }
  const storeRoute = classifyRoute({
    origin: 'http://127.0.0.1:5173',
    pathname: '/',
    search: '?games',
    hash: '',
  })
  assert.equal(playerMatchesRoute(localPlayer, storeRoute, null), false)
  assert.equal(playerMatchesRoute(localPlayer, storeRoute, { irisLocalPlayer: 7 }), true)
  assert.equal(playerMatchesRoute(localPlayer, storeRoute, { irisLocalPlayer: 8 }), false)
})

test('pushes history when launching from listing/store and replaces only when pinning a direct ?game= link', () => {
  assert.equal(shouldReplaceHistoryForLaunch(`?listing=${thirdPartyNpub}/lanibombers`, ''), false)
  assert.equal(shouldReplaceHistoryForLaunch('?games', ''), false)
  assert.equal(shouldReplaceHistoryForLaunch('', ''), false)
  assert.equal(shouldReplaceHistoryForLaunch(thirdPartyUnpinned, ''), true)
  assert.equal(shouldReplaceHistoryForLaunch(thirdPartyPin, '#join=room1'), true)
})

test('same-origin check allows internal routes and rejects cross-origin targets', () => {
  assert.notEqual(isSameOriginUrl('./?games', GAMES_ORIGIN, GAMES_ORIGIN + '/?pond'), null)
  assert.equal(isSameOriginUrl(GAMES_ORIGIN + '/', WORLDS_ORIGIN, WORLDS_ORIGIN + '/'), null)
  assert.equal(isSameOriginUrl('https://git.iris.to/#/foo', GAMES_ORIGIN, GAMES_ORIGIN + '/'), null)
})
