import assert from 'node:assert/strict'
import { test } from 'node:test'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { npubEncode } from 'nostr-tools/nip19'
import {
  DEFAULT_OG_IMAGE,
  isInSocialGraphAllowlist,
  isInteractiveBrowserNavigation,
  parsePreviewRequest,
  previewCacheKey,
  resetPreviewCachesForTests,
  resolveLinkPreview,
  signImgProxyUrl,
} from '../src/link-preview.ts'
import { INDEX_ROBOTS, NOINDEX_ROBOTS, STORE_TITLE, STORE_URL } from '../src/seo.ts'
import { shelf } from '../src/shelf.ts'

function makeGameEvent(
  sk: Uint8Array,
  options: {
    name: string
    title?: string
    description?: string
    hero?: string
    icon?: string
    createdAt?: number
  },
) {
  const tags: string[][] = [
    ['d', options.name],
    ...(options.title ? [['name', options.title]] : []),
    ...(options.hero ? [['image', options.hero]] : []),
    ...(options.icon ? [['icon', options.icon]] : []),
    ['t', 'haps'],
    ['t', 'iris-game'],
    ['haps_head', '1'],
  ]
  return finalizeEvent(
    {
      kind: 32267,
      created_at: options.createdAt ?? 1_750_000_000,
      tags,
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload: 'htree://nhash1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq',
        description: options.description ?? 'A fast browser game.',
        releases: [
          {
            version: '1.0.0',
            id: 'a'.repeat(64),
            cid: 'b'.repeat(64),
            target: 'iris-game-v1',
          },
        ],
      }),
    },
    sk,
  )
}

function makeProfileEvent(
  sk: Uint8Array,
  profile: { name?: string; display_name?: string; about?: string; picture?: string },
  createdAt = 1_750_000_000,
) {
  return finalizeEvent(
    {
      kind: 0,
      created_at: createdAt,
      tags: [],
      content: JSON.stringify(profile),
    },
    sk,
  )
}

test('parsePreviewRequest parses clean npub paths and ignores non-npub or malformed routes', () => {
  const pk = getPublicKey(generateSecretKey())
  const npub = npubEncode(pk)

  assert.equal(parsePreviewRequest(new URL('https://games.iris.to/')), null)
  assert.equal(parsePreviewRequest(new URL('https://games.iris.to/create')), null)
  assert.equal(parsePreviewRequest(new URL('https://games.iris.to/assets/index.js')), null)

  assert.deepEqual(parsePreviewRequest(new URL(`https://games.iris.to/${npub}`)), {
    kind: 'profile',
    author: pk,
  })
  assert.deepEqual(parsePreviewRequest(new URL(`https://games.iris.to/${npub}/star-catch`)), {
    kind: 'listing',
    author: pk,
    name: 'star-catch',
  })
  assert.deepEqual(parsePreviewRequest(new URL(`https://games.iris.to/${npub}/star-catch/play`)), {
    kind: 'play',
    author: pk,
    name: 'star-catch',
  })
  assert.deepEqual(parsePreviewRequest(new URL(`https://games.iris.to/${npub}/star-catch/play?version=1.2.3`)), {
    kind: 'play',
    author: pk,
    name: 'star-catch',
    version: '1.2.3',
  })

  // Malformed npub or disallowed server-visible query parameters become invalid (404).
  assert.deepEqual(parsePreviewRequest(new URL('https://games.iris.to/npub1bad')), { kind: 'invalid' })
  assert.deepEqual(
    parsePreviewRequest(new URL(`https://games.iris.to/${npub}/star-catch/play?join=secret`)),
    { kind: 'invalid' },
  )
  assert.deepEqual(
    parsePreviewRequest(new URL(`https://games.iris.to/${npub}/star-catch?foo=1`)),
    { kind: 'invalid' },
  )
})

test('isInteractiveBrowserNavigation distinguishes browsers from unfurlers and crawlers', () => {
  assert.equal(
    isInteractiveBrowserNavigation(
      new Headers({
        'sec-fetch-mode': 'navigate',
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/134.0.0.0',
      }),
    ),
    true,
  )
  for (const headers of [
    new Headers({ 'user-agent': 'Discordbot/2.0 (+https://discordapp.com)' }),
    new Headers({ 'user-agent': 'Twitterbot/1.0' }),
    new Headers({ 'user-agent': 'Slackbot-LinkExpanding 1.0' }),
    new Headers({ 'user-agent': 'curl/8.7.1' }),
    new Headers({
      'sec-fetch-mode': 'navigate',
      'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    }),
  ]) {
    assert.equal(isInteractiveBrowserNavigation(headers), false)
  }
})

test('signImgProxyUrl signs HTTPS URLs via imgproxy.iris.to and rejects unsafe URLs', async () => {
  const signed = await signImgProxyUrl(`https://cdn.iris.to/${'c'.repeat(64)}.png`, { width: 1200 })
  assert.match(signed, /^https:\/\/imgproxy\.iris\.to\/[A-Za-z0-9_-]+\/rs:fit:1200:0\/[A-Za-z0-9_-]+$/)
  assert.equal(await signImgProxyUrl('http://insecure.example/a.png', { width: 512 }), '')
  assert.equal(await signImgProxyUrl('javascript:alert(1)', { width: 512 }), '')
  assert.equal(await signImgProxyUrl('https://user:pass@example.com/a.png', { width: 512 }), '')
})

test('resolveLinkPreview trusts events found in the social-graph-filtered hashtree-nostr index without querying relays', async () => {
  const sk = generateSecretKey()
  const pk = getPublicKey(sk)
  const npub = npubEncode(pk)
  const hero = `https://cdn.iris.to/${'e'.repeat(64)}.png`
  const gameEv = makeGameEvent(sk, {
    name: 'aurora-star',
    title: 'Aurora Star',
    description: 'Catch northern lights with friends.',
    hero,
  })
  const profileEv = makeProfileEvent(sk, {
    display_name: 'Aurora Studio',
    about: 'Indie browser games.',
    picture: 'https://example.com/avatar.png',
  })

  let allowlistCalls = 0
  let relayCalls = 0
  const meta = await resolveLinkPreview(
    { kind: 'listing', author: pk, name: 'aurora-star' },
    {
      queryIndex: async () => [gameEv, profileEv],
      isAllowedAuthor: async () => {
        allowlistCalls++
        return false
      },
      queryRelays: async () => {
        relayCalls++
        return []
      },
    },
  )

  assert.equal(allowlistCalls, 0)
  assert.equal(relayCalls, 0)
  assert.equal(meta.status, 200)
  assert.equal(meta.title, 'Aurora Star · Iris Games')
  assert.equal(meta.description, 'Catch northern lights with friends.')
  assert.equal(meta.canonical, `https://games.iris.to/${npub}/aurora-star`)
  assert.equal(meta.ogUrl, `https://games.iris.to/${npub}/aurora-star`)
  assert.equal(meta.robots, INDEX_ROBOTS)
  assert.equal(meta.twitterCard, 'summary_large_image')
  assert.equal(meta.isDefaultImage, false)
  assert.ok(meta.image.startsWith('https://imgproxy.iris.to/'))

  // Play route keeps rich preview card, points canonical to listing, and sets robots=noindex.
  const playMeta = await resolveLinkPreview(
    { kind: 'play', author: pk, name: 'aurora-star' },
    {
      queryIndex: async () => [gameEv, profileEv],
    },
  )
  assert.equal(playMeta.title, 'Aurora Star · Iris Games')
  assert.equal(playMeta.canonical, `https://games.iris.to/${npub}/aurora-star`)
  assert.equal(playMeta.ogUrl, `https://games.iris.to/${npub}/aurora-star/play`)
  assert.equal(playMeta.robots, NOINDEX_ROBOTS)

  // Profile route renders profile metadata with proxied avatar and summary card.
  const profMeta = await resolveLinkPreview(
    { kind: 'profile', author: pk },
    {
      queryIndex: async () => [profileEv, gameEv],
    },
  )
  assert.equal(profMeta.title, 'Aurora Studio · Iris Games')
  assert.equal(profMeta.description, 'Indie browser games.')
  assert.equal(profMeta.ogType, 'profile')
  assert.equal(profMeta.twitterCard, 'summary')
  assert.equal(profMeta.robots, INDEX_ROBOTS)
  assert.ok(profMeta.image.startsWith('https://imgproxy.iris.to/'))
})

test('resolveLinkPreview blocks non-social-graph / overmuted authors without opening relays', async () => {
  const sk = generateSecretKey()
  const pk = getPublicKey(sk)
  let relayCalls = 0
  let allowlistCalls = 0

  const meta = await resolveLinkPreview(
    { kind: 'listing', author: pk, name: 'spam-game' },
    {
      queryIndex: async () => [],
      isAllowedAuthor: async () => {
        allowlistCalls++
        return false
      },
      queryRelays: async () => {
        relayCalls++
        return [makeGameEvent(sk, { name: 'spam-game', title: 'Spam Game' })]
      },
    },
  )

  assert.equal(allowlistCalls, 1)
  assert.equal(relayCalls, 0)
  assert.equal(meta.status, 200)
  assert.equal(meta.title, STORE_TITLE)
  assert.equal(meta.canonical, STORE_URL)
  assert.equal(meta.robots, NOINDEX_ROBOTS)
  assert.equal(meta.image, DEFAULT_OG_IMAGE)
})

test('resolveLinkPreview falls back to relays when an allowlisted publisher is not yet in nostr-event-index', async () => {
  const sk = generateSecretKey()
  const pk = getPublicKey(sk)
  const npub = npubEncode(pk)
  const icon = `https://cdn.iris.to/${'f'.repeat(64)}.png`
  const relayGame = makeGameEvent(sk, {
    name: 'sky-hop',
    title: 'Sky Hop',
    description: 'Bounce across floating islands.',
    icon,
  })
  let relayCalls = 0

  const meta = await resolveLinkPreview(
    { kind: 'listing', author: pk, name: 'sky-hop' },
    {
      queryIndex: async () => [],
      isAllowedAuthor: async (author) => author === pk,
      queryRelays: async () => {
        relayCalls++
        return [relayGame]
      },
    },
  )

  assert.equal(relayCalls, 1)
  assert.equal(meta.title, 'Sky Hop · Iris Games')
  assert.equal(meta.description, 'Bounce across floating islands.')
  assert.equal(meta.canonical, `https://games.iris.to/${npub}/sky-hop`)
  assert.equal(meta.twitterCard, 'summary')
  assert.equal(meta.robots, INDEX_ROBOTS)
})

test('isInSocialGraphAllowlist always admits official publisher and matches exact newline boundaries', async () => {
  resetPreviewCachesForTests()
  const allowedPk = '1'.repeat(64)
  const deniedPk = '2'.repeat(64)
  let fetches = 0

  const fakeFetch = (async () => {
    fetches++
    return new Response(`${allowedPk}\n${'3'.repeat(64)}\n`, { status: 200 })
  }) as unknown as typeof globalThis.fetch

  // Official publisher short-circuits without hitting the network.
  assert.equal(await isInSocialGraphAllowlist(shelf.author, { fetch: fakeFetch }, AbortSignal.timeout(1000)), true)
  assert.equal(fetches, 0)

  assert.equal(await isInSocialGraphAllowlist(allowedPk, { fetch: fakeFetch }, AbortSignal.timeout(1000)), true)
  assert.equal(await isInSocialGraphAllowlist(deniedPk, { fetch: fakeFetch }, AbortSignal.timeout(1000)), false)
  // Cached in isolate memory across lookups.
  assert.equal(fetches, 1)
  resetPreviewCachesForTests()
})

test('previewCacheKey canonicalizes trailing slashes and ignores irrelevant query noise', () => {
  const pk = getPublicKey(generateSecretKey())
  const npub = npubEncode(pk)
  assert.equal(
    previewCacheKey(new URL(`https://games.iris.to/${npub}/quake/`), {
      kind: 'listing',
      author: pk,
      name: 'quake',
    }),
    `https://games.iris.to/${npub}/quake`,
  )
  assert.equal(
    previewCacheKey(new URL(`https://games.iris.to/${npub}/quake/play?version=1.0.0`), {
      kind: 'play',
      author: pk,
      name: 'quake',
      version: '1.0.0',
    }),
    `https://games.iris.to/${npub}/quake/play?version=1.0.0`,
  )
})
