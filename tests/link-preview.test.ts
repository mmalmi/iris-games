import assert from 'node:assert/strict'
import { test } from 'node:test'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { isListingImage, listingImageSource } from '../src/haps-listing.ts'
import { nhashDecode, nhashEncode } from '@hashtree/core'
import { npubEncode } from 'nostr-tools/nip19'
import {
  DEFAULT_OG_IMAGE,
  NOSTR_API_ORIGIN,
  RELEASE_CDN_ORIGIN,
  buildMinimalGameMarkdown,
  isInteractiveBrowserNavigation,
  parsePreviewRequest,
  previewCacheKey,
  resolveLinkPreview,
  signImgProxyUrl,
  wantsMarkdownResponse,
} from '../src/link-preview.ts'
import { INDEX_ROBOTS, NOINDEX_ROBOTS, STORE_TITLE } from '../src/seo.ts'
import { IRIS_GAMES_HTREE_REPO, IRIS_GAMES_REPO_URL } from '../src/site-links.ts'
import { onRequestGet, onRequestHead } from '../functions/[[path]].ts'
import { buildPublishedWasmGame } from './wasm-fixture.ts'

function makeGameEvent(
  sk: Uint8Array,
  options: {
    name: string
    title?: string
    description?: string
    hero?: string
    icon?: string
    repository?: string
    about?: string
    createdAt?: number
  },
) {
  const tags: string[][] = [
    ['d', options.name],
    ...(options.title ? [['name', options.title]] : []),
    ...(options.about ? [['description', options.about]] : []),
    ...(options.repository ? [['repository', options.repository]] : []),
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
  assert.deepEqual(
    parsePreviewRequest(new URL(`https://games.iris.to/${npub}/star-catch.md`)),
    { kind: 'listing-markdown', author: pk, name: 'star-catch' },
  )
  assert.deepEqual(
    parsePreviewRequest(new URL(`https://games.iris.to/${npub}/star-catch.md?foo=1`)),
    { kind: 'invalid' },
  )
  assert.deepEqual(
    parsePreviewRequest(new URL(`https://games.iris.to/${npub}/star-catch/play.md`)),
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
  assert.equal(
    previewCacheKey(
      new URL(`https://games.iris.to/${npub}/quake`),
      { kind: 'listing', author: pk, name: 'quake' },
      'markdown',
    ),
    `https://games.iris.to/${npub}/quake.md`,
  )
  assert.equal(
    previewCacheKey(new URL(`https://games.iris.to/${npub}/quake.md`), {
      kind: 'listing-markdown',
      author: pk,
      name: 'quake',
    }),
    `https://games.iris.to/${npub}/quake.md`,
  )
})

test('wantsMarkdownResponse honors explicit text/markdown Accept for non-browser clients only', () => {
  assert.equal(wantsMarkdownResponse(new Headers({ accept: 'text/markdown' })), true)
  assert.equal(wantsMarkdownResponse(new Headers({ accept: 'text/markdown, text/html;q=0.9' })), true)
  assert.equal(wantsMarkdownResponse(new Headers({ accept: 'text/html;q=1.0, text/markdown;q=0.5' })), false)
  assert.equal(wantsMarkdownResponse(new Headers({ accept: 'text/markdown;q=0' })), false)
  assert.equal(wantsMarkdownResponse(new Headers({ accept: '*/*' })), false)
  assert.equal(wantsMarkdownResponse(new Headers({ accept: 'text/html, */*;q=0.8' })), false)
  assert.equal(
    wantsMarkdownResponse(
      new Headers({
        'sec-fetch-mode': 'navigate',
        'user-agent': 'Mozilla/5.0 Chrome/134.0.0.0',
        accept: 'text/markdown',
      }),
    ),
    false,
  )
})

test('resolveLinkPreview produces agent-readable Markdown and noscript metadata for allowed games and safe fallback otherwise', async () => {
  const sk = generateSecretKey()
  const pk = getPublicKey(sk)
  const npub = npubEncode(pk)
  const repo = `htree://${npub}/aurora-star`
  const gameEv = makeGameEvent(sk, {
    name: 'aurora-star',
    title: 'Aurora <Star>',
    description: 'Catch northern lights.',
    about: '## How to play\n\nTap to catch stars.',
    repository: repo,
  })
  const profileEv = makeProfileEvent(sk, { display_name: 'Aurora Studio' })

  const allowedFetch = (async () =>
    new Response(JSON.stringify({ allowed: true, event: gameEv, profile: profileEv }), {
      status: 200,
    })) as unknown as typeof globalThis.fetch

  const htmlMeta = await resolveLinkPreview({ kind: 'listing', author: pk, name: 'aurora-star' }, { fetch: allowedFetch })
  assert.equal(htmlMeta.alternateMarkdown, `/${npub}/aurora-star.md`)
  assert.ok(htmlMeta.noscriptHtml?.includes('Aurora &lt;Star&gt;'))
  assert.ok(htmlMeta.noscriptHtml?.includes(`https://git.iris.to/#/${npub}/aurora-star`))
  assert.equal(htmlMeta.noscriptHtml?.includes('appstore.iris.to'), false)
  assert.ok(htmlMeta.noscriptHtml?.includes('https://games.iris.to/create.md'))
  assert.ok(htmlMeta.noscriptHtml?.includes('point your AI agent at this page and tell it what to change'))
  assert.match(htmlMeta.markdownBody ?? '', /Ask which changes the user wants[\s\S]*Publish only when asked[\s\S]*`repository` tag/)
  assert.ok(htmlMeta.markdownBody?.includes('# Aurora <Star>'))
  assert.match(htmlMeta.markdownBody ?? '', /Would you like me to suggest these changes to the game’s original developer\?.*public.*explicit yes/)
  assert.ok(htmlMeta.markdownBody?.includes(`htree pr create ${repo} `))
  for (const repository of [undefined, 'https://example.org/team/game']) {
    const event = makeGameEvent(sk, { name: 'aurora-star', repository })
    const brief = await resolveLinkPreview(
      { kind: 'listing-markdown', author: pk, name: 'aurora-star' },
      { fetch: async () => Response.json({ allowed: true, event }) },
    )
    assert.equal(brief.markdownBody?.includes('Would you like me to suggest'), Boolean(repository))
    assert.doesNotMatch(brief.markdownBody ?? '', /htree pr create/)
  }
  assert.ok(htmlMeta.markdownBody?.includes(`Source repository: https://git.iris.to/#/${npub}/aurora-star (\`${repo}\`)`))
  assert.equal(htmlMeta.markdownBody?.includes('appstore.iris.to'), false)
  assert.ok(htmlMeta.markdownBody?.includes('https://games.iris.to/create.md'))
  assert.ok(htmlMeta.markdownBody?.includes(`${IRIS_GAMES_REPO_URL} (\`${IRIS_GAMES_HTREE_REPO}\`)`))
  assert.ok(htmlMeta.markdownBody?.includes('## How to play'))

  const mdMeta = await resolveLinkPreview(
    { kind: 'listing-markdown', author: pk, name: 'aurora-star' },
    { fetch: allowedFetch },
  )
  assert.equal(mdMeta.canonical, `https://games.iris.to/${npub}/aurora-star`)
  assert.ok(mdMeta.markdownBody?.includes('## Package metadata'))
  assert.equal(mdMeta.markdownBody?.includes('appstore.iris.to'), false)

  // Signed release package.source is resolved for .md briefs even when kind 32267 omits a repository tag.
  const rev = 'd'.repeat(40)
  const published = await buildPublishedWasmGame({
    name: 'wolf-remix',
    title: 'Wolf Remix',
    description: 'Retro hallway shooter.',
    source: { git: `htree://${npub}/wolf-remix`, rev },
  })
  const releaseFetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith(`${NOSTR_API_ORIGIN}/v1/addr/32267/`)) {
      return new Response(JSON.stringify({ allowed: true, event: published.listingEvent, profile: null }), {
        status: 200,
      })
    }
    const hex = url.match(new RegExp(`^${RELEASE_CDN_ORIGIN.replaceAll('.', '\\.')}/([a-f0-9]{64})\\.bin$`))?.[1]
    if (hex) {
      const bytes = await published.getBlock(hex)
      if (bytes) return new Response(Buffer.from(bytes), { status: 200 })
    }
    return new Response('not found', { status: 404 })
  }) as unknown as typeof globalThis.fetch

  const resolvedMd = await resolveLinkPreview(
    { kind: 'listing-markdown', author: published.author, name: published.name },
    { fetch: releaseFetch },
  )
  assert.ok(resolvedMd.markdownBody?.includes(`https://git.iris.to/#/${npub}/wolf-remix`))
  assert.ok(resolvedMd.markdownBody?.includes(`Source commit: \`${rev}\` (https://git.iris.to/#/${npub}/wolf-remix?commit=${rev})`))
  assert.ok(resolvedMd.markdownBody?.includes(`htree pr create htree://${npub}/wolf-remix `))
  assert.equal(resolvedMd.markdownBody?.includes('appstore.iris.to'), false)

  // Disallowed author on .md route must never include unverified third-party text or appstore links.
  const deniedFetch = (async () =>
    new Response(JSON.stringify({ allowed: false, event: gameEv, profile: profileEv }), {
      status: 200,
    })) as unknown as typeof globalThis.fetch
  const deniedMd = await resolveLinkPreview(
    { kind: 'listing-markdown', author: pk, name: 'aurora-star' },
    { fetch: deniedFetch },
  )
  assert.equal(deniedMd.canonical, `https://games.iris.to/${npub}/aurora-star`)
  assert.equal(deniedMd.robots, NOINDEX_ROBOTS)
  assert.equal(deniedMd.markdownBody, buildMinimalGameMarkdown(pk, 'aurora-star'))
  assert.equal(deniedMd.markdownBody?.includes('Catch northern lights'), false)
  assert.equal(deniedMd.markdownBody?.includes('appstore.iris.to'), false)
  assert.ok(deniedMd.markdownBody?.includes('https://games.iris.to/create.md'))
  assert.ok(deniedMd.markdownBody?.includes(`${IRIS_GAMES_REPO_URL} (\`${IRIS_GAMES_HTREE_REPO}\`)`))
})

test('Pages Function serves Markdown briefs for .md and Accept: text/markdown and keeps HEAD/HTML headers clean', async () => {
  const sk = generateSecretKey()
  const pk = getPublicKey(sk)
  const npub = npubEncode(pk)
  const gameEv = makeGameEvent(sk, {
    name: 'aurora-star',
    title: 'Aurora Star',
    description: 'Catch northern lights.',
    repository: `htree://${npub}/aurora-star`,
  })
  const profileEv = makeProfileEvent(sk, { display_name: 'Aurora Studio' })

  const origFetch = globalThis.fetch
  const origRewriter = (globalThis as Record<string, unknown>).HTMLRewriter
  const apiCalls: string[] = []
  let assetFetches = 0
  const appendedHead: string[] = []
  const noscriptBodies: string[] = []

  class FakeRewriter {
    private handlers = new Map<string, (el: unknown) => void>()
    on(selector: string, handler: { element(el: unknown): void }) {
      this.handlers.set(selector, handler.element)
      return this
    }
    transform(response: Response) {
      this.handlers.get('head')?.({
        append(content: string) {
          appendedHead.push(content)
        },
      })
      this.handlers.get('noscript')?.({
        setInnerContent(content: string) {
          noscriptBodies.push(content)
        },
      })
      return response
    }
  }

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    apiCalls.push(url)
    if (url.startsWith(`${NOSTR_API_ORIGIN}/v1/addr/32267/`)) {
      return new Response(JSON.stringify({ allowed: true, event: gameEv, profile: profileEv }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return new Response('not found', { status: 404 })
  }) as unknown as typeof globalThis.fetch
  ;(globalThis as Record<string, unknown>).HTMLRewriter = FakeRewriter

  const env = {
    ASSETS: {
      async fetch() {
        assetFetches++
        return new Response('<!doctype html><html><head></head><body><noscript></noscript></body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        })
      },
    },
  }
  const makeCtx = (request: Request) => ({
    request,
    env,
    next: async () => new Response('next'),
    waitUntil: () => {},
  })

  try {
    // 1. Direct .md URL serves text/markdown with canonical Link header and noindex, without fetching HTML shell.
    const mdRes = await onRequestGet(makeCtx(new Request(`https://games.iris.to/${npub}/aurora-star.md`)))
    assert.equal(mdRes.status, 200)
    assert.equal(mdRes.headers.get('content-type'), 'text/markdown; charset=utf-8')
    assert.equal(mdRes.headers.get('x-robots-tag'), 'noindex')
    assert.equal(mdRes.headers.get('link'), `<https://games.iris.to/${npub}/aurora-star>; rel="canonical"`)
    assert.equal(assetFetches, 0)
    const mdText = await mdRes.text()
    assert.ok(mdText.includes('# Aurora Star'))
    assert.ok(mdText.includes(`https://git.iris.to/#/${npub}/aurora-star`))
    assert.ok(mdText.includes('https://games.iris.to/create.md'))

    // 2. Listing URL with Accept: text/markdown negotiates Markdown and sets Vary: Accept.
    const negRes = await onRequestGet(
      makeCtx(
        new Request(`https://games.iris.to/${npub}/aurora-star`, {
          headers: { Accept: 'text/markdown, text/html;q=0.9' },
        }),
      ),
    )
    assert.equal(negRes.status, 200)
    assert.equal(negRes.headers.get('content-type'), 'text/markdown; charset=utf-8')
    assert.equal(negRes.headers.get('vary'), 'Accept')
    assert.ok((await negRes.text()).includes('# Aurora Star'))

    // 3. HEAD .md returns headers with empty body.
    const headRes = await onRequestHead(
      makeCtx(new Request(`https://games.iris.to/${npub}/aurora-star.md`, { method: 'HEAD' })),
    )
    assert.equal(headRes.status, 200)
    assert.equal(headRes.headers.get('content-type'), 'text/markdown; charset=utf-8')
    assert.equal(await headRes.text(), '')

    // 4. Bot/agent HTML fetch gets Vary: Accept, <link rel="alternate" type="text/markdown">, and semantic <noscript>.
    const htmlRes = await onRequestGet(
      makeCtx(
        new Request(`https://games.iris.to/${npub}/aurora-star`, {
          headers: { 'User-Agent': 'curl/8.7.1', Accept: '*/*' },
        }),
      ),
    )
    assert.equal(htmlRes.status, 200)
    assert.equal(htmlRes.headers.get('content-type'), 'text/html; charset=utf-8')
    assert.equal(htmlRes.headers.get('vary'), 'Accept')
    assert.equal(assetFetches, 1)
    assert.ok(appendedHead.some((tag) => tag.includes(`href="/${npub}/aurora-star.md"`) && tag.includes('text/markdown')))
    assert.ok(noscriptBodies.some((body) => body.includes('Aurora Star') && body.includes('https://games.iris.to/create.md')))

    // 5. Real browser navigation skips api.iris.to completely.
    const apiCountBeforeNav = apiCalls.length
    const navRes = await onRequestGet(
      makeCtx(
        new Request(`https://games.iris.to/${npub}/aurora-star`, {
          headers: {
            'Sec-Fetch-Mode': 'navigate',
            'User-Agent': 'Mozilla/5.0 Chrome/134.0.0.0',
            Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
          },
        }),
      ),
    )
    assert.equal(navRes.status, 200)
    assert.equal(navRes.headers.get('vary'), 'Accept')
    assert.equal(apiCalls.length, apiCountBeforeNav)
  } finally {
    globalThis.fetch = origFetch
    if (origRewriter === undefined) delete (globalThis as Record<string, unknown>).HTMLRewriter
    else (globalThis as Record<string, unknown>).HTMLRewriter = origRewriter
  }
})

test('CHK listing media resolves to HTTPS for preview crawlers, including the icon fallback', async () => {
  const url = 'htree://nhash1qqsyf9e9lzwa60evkuewc8rxygfcquv7uq2ye4ezdg8mpaq7wxff24q9yyq4u0fc9k6dmq74n2jhgfun444hjq6qn6r9eqauh32gx5zf7ppmc9gufux7q'
  const id = url.slice('htree://'.length)
  const source = 'https://appstore.iris.to/artwork/' + id
  const { hash } = nhashDecode(id)
  assert.ok(isListingImage(url))
  assert.equal(listingImageSource(url), source)
  const rndV1Key = new Uint8Array(33)
  rndV1Key[0] = 2
  const rndDeflateKey = new Uint8Array(33)
  rndDeflateKey[0] = 4
  for (const invalid of [
    url + '/cover',
    url + '?server=evil',
    url + '#x',
    url.slice(0, -1),
    'htree://' + nhashEncode(hash),
    'htree://' + nhashEncode({ hash, key: rndV1Key }),
    'htree://' + nhashEncode({ hash, key: rndDeflateKey }),
  ]) {
    assert.equal(isListingImage(invalid), false)
  }
  const sk = generateSecretKey()
  const author = getPublicKey(sk)
  for (const field of ['hero', 'icon']) {
    const event = makeGameEvent(sk, { name: 'aurora-star', [field]: url })
    const seen: string[] = []
    const meta = await resolveLinkPreview({ kind: 'listing', author, name: 'aurora-star' }, {
      fetch: async () => Response.json({ allowed: true, event }),
      signImage: async (src) => { seen.push(src); return '' },
    })
    assert.deepEqual(seen, [source])
    assert.equal(meta.image, source)
    assert.equal(meta.twitterCard, field === 'hero' ? 'summary_large_image' : 'summary')
  }
})
