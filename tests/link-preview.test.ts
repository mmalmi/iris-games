import assert from 'node:assert/strict'
import { test } from 'node:test'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { npubEncode } from 'nostr-tools/nip19'
import {
  DEFAULT_OG_IMAGE,
  NOSTR_API_ORIGIN,
  isInteractiveBrowserNavigation,
  parsePreviewRequest,
  previewCacheKey,
  resolveLinkPreview,
  signImgProxyUrl,
} from '../src/link-preview.ts'
import { INDEX_ROBOTS, NOINDEX_ROBOTS, STORE_TITLE } from '../src/seo.ts'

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
  assert.match(signed, /^https:\/\/imgproxy\.iris\.to\/[A-Za-z0-9_-]+\/rs:fit:1200:0\/[A-Za-z0-9_-]+\.jpg$/)
  assert.equal(await signImgProxyUrl('http://insecure.example/a.png', { width: 512 }), '')
  assert.equal(await signImgProxyUrl('javascript:alert(1)', { width: 512 }), '')
  assert.equal(await signImgProxyUrl('https://user:pass@example.com/a.png', { width: 512 }), '')
})

test('resolveLinkPreview queries api.iris.to/v1/* in a single request and verifies signatures', async () => {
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

  const requestedUrls: string[] = []
  const fakeFetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    requestedUrls.push(url)
    if (url.startsWith(`${NOSTR_API_ORIGIN}/v1/addr/32267/`)) {
      return new Response(JSON.stringify({ allowed: true, event: gameEv, profile: profileEv }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    if (url.startsWith(`${NOSTR_API_ORIGIN}/v1/author/`)) {
      return new Response(JSON.stringify({ allowed: true, profile: profileEv, events: [gameEv] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return new Response('not found', { status: 404 })
  }) as unknown as typeof globalThis.fetch

  const meta = await resolveLinkPreview({ kind: 'listing', author: pk, name: 'aurora-star' }, { fetch: fakeFetch })
  assert.deepEqual(requestedUrls, [`${NOSTR_API_ORIGIN}/v1/addr/32267/${pk}/aurora-star`])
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
  const playMeta = await resolveLinkPreview({ kind: 'play', author: pk, name: 'aurora-star' }, { fetch: fakeFetch })
  assert.equal(playMeta.title, 'Aurora Star · Iris Games')
  assert.equal(playMeta.canonical, `https://games.iris.to/${npub}/aurora-star`)
  assert.equal(playMeta.ogUrl, `https://games.iris.to/${npub}/aurora-star/play`)
  assert.equal(playMeta.robots, NOINDEX_ROBOTS)

  // Profile route uses single /v1/author/:pk/events call.
  const profMeta = await resolveLinkPreview({ kind: 'profile', author: pk }, { fetch: fakeFetch })
  assert.equal(requestedUrls.at(-1), `${NOSTR_API_ORIGIN}/v1/author/${pk}/events?kind=32267&limit=24`)
  assert.equal(profMeta.title, 'Aurora Studio · Iris Games')
  assert.equal(profMeta.description, 'Indie browser games.')
  assert.equal(profMeta.ogType, 'profile')
  assert.equal(profMeta.twitterCard, 'summary')
  assert.equal(profMeta.robots, INDEX_ROBOTS)
  assert.ok(profMeta.image.startsWith('https://imgproxy.iris.to/'))
})

test('resolveLinkPreview rejects non-social-graph responses, forged signatures, and API errors', async () => {
  const sk = generateSecretKey()
  const pk = getPublicKey(sk)
  const gameEv = makeGameEvent(sk, { name: 'spam-game', title: 'Spam Game' })

  const deniedFetch = (async () =>
    new Response(JSON.stringify({ allowed: false, event: null, profile: null }), {
      status: 200,
    })) as unknown as typeof globalThis.fetch
  const denied = await resolveLinkPreview({ kind: 'listing', author: pk, name: 'spam-game' }, { fetch: deniedFetch })
  assert.equal(denied.title, STORE_TITLE)
  assert.equal(denied.canonical, '')
  assert.equal(denied.robots, '')
  assert.equal(denied.image, DEFAULT_OG_IMAGE)

  // Tampered signature must be rejected even if API says allowed: true.
  const tamperedFetch = (async () =>
    new Response(JSON.stringify({ allowed: true, event: { ...gameEv, sig: '0'.repeat(128) }, profile: null }), {
      status: 200,
    })) as unknown as typeof globalThis.fetch
  const tampered = await resolveLinkPreview({ kind: 'listing', author: pk, name: 'spam-game' }, { fetch: tamperedFetch })
  assert.equal(tampered.title, STORE_TITLE)
  assert.equal(tampered.canonical, '')
  assert.equal(tampered.robots, '')

  // Network error degrades safely to default metadata without blocking search indexing.
  const failingFetch = (async () => {
    throw new Error('network down')
  }) as unknown as typeof globalThis.fetch
  const failed = await resolveLinkPreview({ kind: 'profile', author: pk }, { fetch: failingFetch })
  assert.equal(failed.title, STORE_TITLE)
  assert.equal(failed.canonical, '')
  assert.equal(failed.robots, '')
  assert.equal(failed.cacheMaxAge, 15)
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
