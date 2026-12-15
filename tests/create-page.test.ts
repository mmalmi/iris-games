import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { npubEncode } from 'nostr-tools/nip19'
import { listingHash, playHash } from '../src/haps-address.ts'
import {
  buildCreateOutputs,
  createGuideData,
  extractBundleHeadTags,
  extractCreatePreloadTags,
  renderMarkdown,
  rewriteDocHref,
} from '../scripts/create-page.ts'
import { entryRoute, guideLinks, HAPS_GUIDE, IRIS_GIT_OWNER } from '../src/site-links.ts'
import { parseSandbox } from '../src/sandbox/spec.ts'

test('buildCreateOutputs renders /create, /create.md, /llms.txt, robots.txt, sitemap.xml and /docs/* from docs/', () => {
  const sampleIndex = `<!doctype html><html><head><script type="module" crossorigin src="./assets/index-12345678.js"></script><link rel="stylesheet" crossorigin href="./assets/index-abcdefgh.css"></head></html>`
  const headTags = extractBundleHeadTags(sampleIndex)
  assert.ok(headTags.includes('<script type="module" crossorigin src="/assets/index-12345678.js"></script>'))
  assert.ok(headTags.includes('href="/assets/index-abcdefgh.css"'))

  const outputs = buildCreateOutputs(undefined, undefined, headTags)
  assert.deepEqual(
    [...outputs.keys()].sort(),
    [
      'create.html', 'create.md', 'docs/games.md', 'docs/wasm-abi.txt', 'docs/wasm-v1.md',
      'examples/star-catch/game.json', 'examples/star-catch/game.rs',
      'llms.txt', 'og-image.webp', 'robots.txt', 'sitemap.xml',
    ],
  )

  const dec = new TextDecoder('utf-8', { fatal: true })
  const html = dec.decode(outputs.get('create.html')!)
  const md = dec.decode(outputs.get('create.md')!)
  const llms = dec.decode(outputs.get('llms.txt')!)
  const robots = dec.decode(outputs.get('robots.txt')!)
  const sitemap = dec.decode(outputs.get('sitemap.xml')!)

  // Zero github.com links anywhere in generated text outputs.
  for (const [name, bytes] of outputs) {
    if (name.endsWith('.webp')) continue
    assert.equal(dec.decode(bytes).includes('github.com'), false, `${name} must not link to github.com`)
  }

  // Same essential workflow instructions appear in pre-rendered HTML and raw Markdown.
  for (const token of [
    'https://games.iris.to/create',
    HAPS_GUIDE,
    'htree://self/my-game',
    'https://git.iris.to/',
    'play URL',
    'wasm-v1',
    'AbiHeader',
    'keys_pressed_lo',
    'mouse_buttons',
    'HUD_RECT',
    'STEP_OPEN_MULTIPLAYER',
  ]) {
    assert.ok(html.includes(token), `create.html missing ${token}`)
    assert.ok(md.includes(token), `create.md missing ${token}`)
  }

  // SEO metadata: canonical, Open Graph, Twitter Card, JSON-LD TechArticle, and alternate markdown/llms links.
  assert.ok(html.includes('<link rel="canonical" href="https://games.iris.to/create" />'))
  assert.ok(html.includes('<link rel="alternate" type="text/markdown" href="/create.md"'))
  assert.ok(html.includes('<link rel="alternate" type="text/plain" href="/llms.txt"'))
  assert.ok(html.includes('property="og:image" content="https://games.iris.to/og-image.webp"'))
  assert.ok(html.includes('"@type":"TechArticle"'))
  assert.ok(html.includes('src="/assets/index-12345678.js"'))
  assert.ok(html.includes('@media (scripting: enabled)'))

  const preloadTags = extractCreatePreloadTags([
    'assets/Games-12345678.js',
    'assets/Games-abcdefgh.css',
    'assets/CreateGame-87654321.js',
    'assets/CreateGame-hgfedcba.css',
    'assets/Sandbox-00000000.js',
  ])
  assert.ok(preloadTags.includes('<link rel="preload" as="image" href="/games.svg" />'))
  assert.ok(preloadTags.includes('<link rel="modulepreload" crossorigin href="/assets/Games-12345678.js" />'))
  assert.ok(preloadTags.includes('<link rel="stylesheet" crossorigin href="/assets/Games-abcdefgh.css" />'))
  assert.ok(preloadTags.includes('<link rel="modulepreload" crossorigin href="/assets/CreateGame-87654321.js" />'))
  assert.ok(preloadTags.includes('<link rel="stylesheet" crossorigin href="/assets/CreateGame-hgfedcba.css" />'))
  assert.equal(preloadTags.includes('Sandbox'), false)

  // No broken relative ../ paths survive in rendered HTML or create.md.
  assert.equal(html.includes('href="../'), false)
  assert.equal(md.includes('](../'), false)

  // Discovery files point cleanly to canonical https://games.iris.to URLs.
  assert.ok(robots.includes('Sitemap: https://games.iris.to/sitemap.xml'))
  assert.ok(sitemap.includes('<loc>https://games.iris.to/</loc>'))
  assert.ok(sitemap.includes('<loc>https://games.iris.to/create</loc>'))
  assert.ok(llms.includes('https://games.iris.to/create'))
  assert.ok(llms.includes('https://games.iris.to/create.md'))
  assert.ok(llms.includes('https://games.iris.to/docs/wasm-v1.md'))
  assert.ok(llms.includes('https://git.iris.to/agents.html'))
  assert.ok((outputs.get('og-image.webp')?.byteLength ?? 0) > 1000)
})

test('renderMarkdown escapes raw HTML and rewrites relative repo links to git.iris.to', () => {
  const html = renderMarkdown('# Title\n\nCheck `<script>alert(1)</script>` and [policy](../src/wasm-policy.ts).')
  assert.equal(html.includes('<script>alert'), false)
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
  assert.ok(
    html.includes(
      'https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games/src/wasm-policy.ts',
    ),
  )
  assert.equal(rewriteDocHref('wasm-v1.md', 'html'), '#wasm-v1-abi')
  assert.equal(rewriteDocHref('wasm-v1.md', 'markdown'), 'https://games.iris.to/docs/wasm-v1.md')
})

test('the guide ships the Star Catch starter and keeps publishing opt-in', () => {
  const outputs = buildCreateOutputs()
  const read = (file: string) => new TextDecoder().decode(outputs.get(file))
  const guide = read('create.md')
  const html = read('create.html')
  for (const path of ['star-catch/game.json', 'star-catch/game.rs']) {
    const url = '/examples/' + path
    assert.ok(guide.includes('https://games.iris.to' + url) && html.includes(url), url)
  }
  for (const removed of ['pond-hop/game.json', 'pond-spec.txt', 'Pond Hop']) {
    assert.equal(guide.includes(removed), false, `create.md should not mention ${removed}`)
    assert.equal(html.includes(removed), false, `create.html should not mention ${removed}`)
  }
  parseSandbox(read('examples/star-catch/game.json'))
  assert.match(read('examples/star-catch/game.rs'), /fn step\(/)
  assert.match(guide, /Open game folder[\s\S]+Publish a browser game with Haps/)
  assert.doesNotMatch(guide, /install\.sh|haps pack|haps publish/)
  assert.ok(read('llms.txt').includes('https://appstore.iris.to/publish.md'))
  assert.doesNotMatch(guide, /git add \.|haps identity init/)
  const { agentPrompt } = createGuideData()
  assert.match(agentPrompt, /https:\/\/games.iris.to\/create.md/)
  assert.match(agentPrompt, /only if I ask/i)
  assert.match(agentPrompt, /Gate each release.*performance test/)
  assert.match(guide, /performance test part of the release gate/)
})

test('the guide gives players the play URL first and matches the current game routes', () => {
  const { agentPrompt, combinedMarkdown, guideHtml } = createGuideData()
  const game = { author: 'ab'.repeat(32), name: 'my-game' }
  const routes = [playHash(game), listingHash(game)]
  for (const guide of [combinedMarkdown, guideHtml]) {
    const examples = guide
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('<npub>', npubEncode(game.author))
      .replaceAll('<name>', game.name)
    assert.deepEqual(
      examples.match(/https:\/\/games\.iris\.to\/#\/[^<`\s]+/g),
      routes.map((route) => 'https://games.iris.to/' + route),
    )
    assert.doesNotMatch(guide, /\?game=|\?listing=|\?nhash=/)
  }
  assert.match(agentPrompt, /test the play URL/)
  assert.match(agentPrompt, /ZIP only on request/)
})

test('Drive and Hashtree use published files and fixed publisher links', () => {
  const url = new URL('http://games.test.iris.localhost:2543/create.html#wasm-v1-abi')
  const links = guideLinks(url)
  assert.equal(links.publish, `http://appstore.${IRIS_GIT_OWNER}.iris.localhost:2543/publish/index.html#browser-games`)
  assert.equal(links.markdown, url.origin + '/create.md')
  assert.equal(entryRoute(url), '/create.html#wasm-v1-abi')
  const frame = new URL('https://test.hashtree.cc/htree/owner/games/create.html?htree_c=private&htree_r=1')
  assert.equal(guideLinks(frame).publish, `https://apps.iris.to/#/${IRIS_GIT_OWNER}/appstore/publish/index.html?htree=1`)
  assert.equal(guideLinks(frame).share, `https://apps.iris.to/#/${IRIS_GIT_OWNER}/games/create.html?htree=1`)
  assert.equal(entryRoute(frame), '/create.html')
  assert.equal(entryRoute(new URL('https://test.hashtree.cc/htree/id/index.html?htree_c=x')), '/')
  const web = new URL('https://games.iris.localhost.example/create.html#play')
  assert.equal(guideLinks(web).publish, HAPS_GUIDE)
  assert.equal(entryRoute(web), '/create#play')
})

test('link preview descriptions stay player-facing without technical jargon', () => {
  const indexHtml = readFileSync('index.html', 'utf8')
  const createHtml = new TextDecoder().decode(buildCreateOutputs().get('create.html')!)
  const jargon = /\b(haps|fips|p2p|wasm-v1|webassembly|zero-import|sandbox|rust)\b/i

  const extractPreviewDescriptions = (html: string) => {
    const matches = [
      ...html.matchAll(/<meta\s+(?:name|property)="(?:description|og:description|twitter:description)"\s+content="([^"]+)"/g),
    ].map((m) => m[1])
    assert.equal(matches.length, 3)
    return matches
  }

  for (const desc of extractPreviewDescriptions(indexHtml)) {
    assert.doesNotMatch(desc, jargon)
    assert.ok(desc.length >= 60 && desc.length <= 165, `index.html preview description length ${desc.length}`)
  }
  assert.doesNotMatch(indexHtml, jargon)

  for (const desc of extractPreviewDescriptions(createHtml)) {
    assert.doesNotMatch(desc, jargon)
    assert.ok(desc.length >= 60 && desc.length <= 165, `create.html preview description length ${desc.length}`)
  }
})
