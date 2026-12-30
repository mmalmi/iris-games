import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { npubEncode } from 'nostr-tools/nip19'
import { listingPath, playPath } from '../src/haps-address.ts'
import {
  buildCreateOutputs,
  createGuideData,
  createPackageFormatMarkdown,
  extractBundleHeadTags,
  extractCreatePreloadTags,
  renderMarkdown,
  rewriteDocHref,
} from '../scripts/create-page.ts'
import {
  entryRoute,
  guideLinks,
  HAPS_GUIDE,
  IRIS_GAMES_HTREE_REPO,
  IRIS_GAMES_REPO_URL,
  IRIS_GIT_OWNER,
} from '../src/site-links.ts'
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
      'create.html', 'create.md',
      'docs/games.md', 'docs/glb.txt', 'docs/items.md', 'docs/lighting.txt',
      'docs/rig.txt', 'docs/spec.txt', 'docs/wasm-abi.txt', 'docs/wasm-policy.txt', 'docs/wasm-v1.md',
      'examples/items/mesh.py', 'examples/star-catch/game.json', 'examples/star-catch/game.rs',
      'llms.txt', 'og-image.png', 'og-image.webp', 'robots.txt', 'sitemap.xml',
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
    if (name.endsWith('.webp') || name.endsWith('.png')) continue
    assert.equal(dec.decode(bytes).includes('github.com'), false, `${name} must not link to github.com`)
  }

  // Same essential workflow instructions appear in pre-rendered HTML and raw Markdown.
  for (const token of [
    'https://games.iris.to/create',
    HAPS_GUIDE,
    IRIS_GAMES_REPO_URL,
    IRIS_GAMES_HTREE_REPO,
    'htree://self/my-game',
    'https://git.iris.to/',
    'game page',
    'wasm-v1',
    'AbiHeader',
    'keys_pressed_lo',
    'mouse_buttons',
    'touch_move_x',
    'Gamepads',
    'HUD_RECT',
    'STEP_OPEN_MULTIPLAYER',
    'Store listing and images',
    'haps.listing.v1',
    'cdn.iris.to',
    'maxPlayers',
    'pnpm games format',
    'pnpm games reference',
  ]) {
    assert.ok(html.includes(token), `create.html missing ${token}`)
    assert.ok(md.includes(token), `create.md missing ${token}`)
  }

  // SEO metadata: canonical, Open Graph, Twitter Card, JSON-LD TechArticle + BreadcrumbList, and alternate markdown/llms links.
  assert.ok(html.includes('<link rel="canonical" href="https://games.iris.to/create" />'))
  assert.ok(html.includes('<link rel="alternate" type="text/markdown" href="/create.md"'))
  assert.ok(html.includes('<link rel="alternate" type="text/plain" href="/llms.txt"'))
  assert.ok(html.includes('property="og:image" content="https://games.iris.to/og-image.png"'))
  assert.ok(html.includes('property="og:image:type" content="image/png"'))
  assert.ok(html.includes('property="og:image:width" content="1200"'))
  assert.ok(html.includes('property="og:image:height" content="630"'))
  assert.ok(html.includes('property="og:image:alt"'))
  assert.ok(html.includes('name="twitter:image" content="https://games.iris.to/og-image.png"'))
  assert.ok(html.includes('name="twitter:image:alt"'))
  assert.ok(html.includes('name="robots" content="index, follow, max-image-preview:large"'))
  assert.ok(html.includes('"@type":"TechArticle"'))
  assert.ok(html.includes('"@type":"BreadcrumbList"'))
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
  for (const guide of [md, llms]) {
    assert.match(guide, /Would you like me to suggest these changes to the game’s original developer\?/)
    assert.match(guide, /htree pr create/)
  }
  assert.ok(llms.includes('https://games.iris.to/create'))
  assert.ok(llms.includes('https://games.iris.to/create.md'))
  assert.ok(llms.includes('https://games.iris.to/docs/wasm-v1.md'))
  assert.ok(llms.includes('https://games.iris.to/docs/items.md'))
  assert.ok(llms.includes('https://games.iris.to/examples/items/mesh.py'))
  assert.ok(llms.includes('https://games.iris.to/docs/spec.txt'))
  assert.ok(llms.includes('https://games.iris.to/docs/glb.txt'))
  assert.ok(llms.includes('https://git.iris.to/agents.html'))
  assert.ok(llms.includes(IRIS_GAMES_REPO_URL))
  assert.ok(llms.includes(IRIS_GAMES_HTREE_REPO))
  assert.ok(dec.decode(outputs.get('docs/games.md')!).includes(IRIS_GAMES_REPO_URL))
  assert.ok(dec.decode(outputs.get('docs/games.md')!).includes(IRIS_GAMES_HTREE_REPO))
  assert.ok(dec.decode(outputs.get('docs/wasm-v1.md')!).includes(IRIS_GAMES_REPO_URL))
  assert.ok(dec.decode(outputs.get('docs/wasm-v1.md')!).includes(IRIS_GAMES_HTREE_REPO))
  assert.ok(dec.decode(outputs.get('docs/items.md')!).includes('https://games.iris.to/examples/items/mesh.py'))
  assert.equal(dec.decode(outputs.get('docs/spec.txt')!), readFileSync('src/sandbox/spec.ts', 'utf8'))
  assert.equal(dec.decode(outputs.get('docs/wasm-policy.txt')!), readFileSync('src/wasm-policy.ts', 'utf8'))
  assert.equal(dec.decode(outputs.get('docs/lighting.txt')!), readFileSync('src/sandbox/lighting.ts', 'utf8'))
  assert.equal(dec.decode(outputs.get('docs/glb.txt')!), readFileSync('src/items/glb.ts', 'utf8'))
  assert.equal(dec.decode(outputs.get('examples/items/mesh.py')!), readFileSync('scripts/models/mesh.py', 'utf8'))
  const ogPng = outputs.get('og-image.png')!
  assert.ok(ogPng.byteLength > 1000 && ogPng.byteLength < 300_000, `og-image.png size ${ogPng.byteLength}`)
  assert.deepEqual([...ogPng.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ogPngView = new DataView(ogPng.buffer, ogPng.byteOffset, ogPng.byteLength)
  assert.equal(ogPngView.getUint32(16), 1200)
  assert.equal(ogPngView.getUint32(20), 630)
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

test('createPackageFormatMarkdown extracts payload and store listing artwork format without broken links', () => {
  const format = createPackageFormatMarkdown()
  for (const token of [
    '# Iris Games package format',
    '## Files and limits',
    '## Store listing and images',
    'game.json',
    'game.wasm',
    'maxPlayers',
    'haps.listing.v1',
    'icon',
    'first `image`',
    'haps upload-artwork',
    'htree://nhash1',
    'https://cdn.iris.to/<sha256>.png',
    '2048×2048',
    IRIS_GAMES_REPO_URL,
    IRIS_GAMES_HTREE_REPO,
    'pnpm games reference',
  ]) {
    assert.ok(format.includes(token), `format markdown missing ${token}`)
  }
  assert.equal(format.includes('](../'), false)
  assert.equal(format.includes('github.com'), false)
  assert.equal(format.includes('## Required exports'), false)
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
  assert.match(agentPrompt, /push its source to a public Iris Git repo and add the `repository` tag.*unless the creator wants the source private/)
  assert.match(guide, /\["repository", "htree:\/\/<npub>\/my-game"\]/)
  assert.match(agentPrompt, /Gate each release.*performance test/)
  assert.match(guide, /performance test part of the release gate/)
})

test('the create page shows a usable multiplayer prompt before the build instructions', () => {
  const html = new TextDecoder().decode(buildCreateOutputs().get('create.html')!)
  assert.match(html, /coding agent[\s\S]*No signup\. No server setup\./)
  assert.match(html, /Make a multiplayer game for games\.iris\.to[\s\S]*send me the link\.[\s\S]*Build the Star Catch starter/)
  assert.match(html, /invite link/)
  assert.match(html, /WebAssembly sandbox/)
})

test('the guide requires a live playtest before sharing the publisher game page', () => {
  const { agentPrompt, combinedMarkdown, guideHtml } = createGuideData()
  const game = { author: 'ab'.repeat(32), name: 'my-game' }
  const routes = [listingPath(game), playPath(game)]
  for (const guide of [combinedMarkdown, guideHtml]) {
    const examples = guide
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('<npub>', npubEncode(game.author))
      .replaceAll('<name>', game.name)
    assert.deepEqual(
      examples.match(/https:\/\/games\.iris\.to\/npub1[^<`\s]+/g),
      routes.map((route) => 'https://games.iris.to' + route),
    )
    assert.doesNotMatch(guide, /\?game=|\?listing=|\?nhash=|games\.iris\.to\/#/)
    assert.match(guide, /canvas\[data-sandbox\]/)
    assert.match(guide, /data-frames/)
    assert.match(guide, /415 Data not encrypted[\s\S]*cdn\.iris\.to/)
  }
  const index = new TextDecoder().decode(buildCreateOutputs().get('llms.txt'))
  for (const text of [combinedMarkdown, guideHtml, agentPrompt, index]) {
    const plain = text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replace(/<\/?strong>|\*\*/g, '')
    assert.ok(plain.includes('https://games.iris.to/<npub>/<name>'))
    assert.match(plain, /fresh browser profile[\s\S]*version[\s\S]*press Play[\s\S]*input/i)
    assert.match(plain, /report the blocker/i)
    assert.match(plain, /#\/nhash.*when requested.*debugging/i)
    assert.match(plain, /never use it as a fallback or as proof of publication/i)
    assert.doesNotMatch(plain, /never share a .?#\/nhash/i)
  }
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

test('index.html, create.html, 404.html, manifest, and _headers satisfy technical SEO invariants', () => {
  const indexHtml = readFileSync('index.html', 'utf8')
  const createHtml = new TextDecoder().decode(buildCreateOutputs().get('create.html')!)
  const notFoundHtml = readFileSync('public/404.html', 'utf8')
  const headers = readFileSync('public/_headers', 'utf8')
  const manifest = JSON.parse(readFileSync('public/site.webmanifest', 'utf8')) as {
    name: string
    icons: { src: string; sizes: string; type: string }[]
  }

  // Index JSON-LD includes WebSite, Organization with logo, and free WebApplication.
  const indexLdMatch = indexHtml.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)
  assert.ok(indexLdMatch)
  const indexLd = JSON.parse(indexLdMatch[1]) as { '@graph': Record<string, unknown>[] }
  const indexTypes = indexLd['@graph'].map((node) => node['@type'])
  assert.deepEqual(indexTypes, ['WebSite', 'Organization', 'WebApplication'])
  assert.equal((indexLd['@graph'][2].offers as { price: string }).price, '0')

  // Create JSON-LD includes TechArticle + BreadcrumbList.
  const createLdMatch = createHtml.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)
  assert.ok(createLdMatch)
  const createLd = JSON.parse(createLdMatch[1]) as { '@graph': Record<string, unknown>[] }
  assert.deepEqual(
    createLd['@graph'].map((node) => node['@type']),
    ['TechArticle', 'BreadcrumbList'],
  )

  // Every icon and manifest asset referenced by index.html, create.html, and 404.html exists in public/.
  for (const [name, doc] of [
    ['index.html', indexHtml],
    ['create.html', createHtml],
    ['404.html', notFoundHtml],
  ]) {
    for (const match of doc.matchAll(/<link\s+rel="(?:icon|apple-touch-icon|manifest)"[^>]*href="\/([^"]+)"/g)) {
      assert.ok(existsSync('public/' + match[1]), `${name} references missing public/${match[1]}`)
    }
  }

  // Manifest icons exist in public/.
  assert.equal(manifest.name, 'Iris Games')
  assert.ok(manifest.icons.length >= 2)
  for (const icon of manifest.icons) {
    const file = icon.src.replace(/^\.\//, '').replace(/^\//, '')
    assert.ok(existsSync('public/' + file), `site.webmanifest references missing public/${file}`)
  }

  // 404.html has no broken /orbit.svg asset and carries noindex.
  assert.equal(notFoundHtml.includes('orbit.svg'), false)
  assert.ok(notFoundHtml.includes('src="/games.svg"'))
  assert.ok(notFoundHtml.includes('name="robots" content="noindex"'))

  // _headers marks utility files noindex and canonicalizes /create.md to /create.
  assert.match(headers, /\/THIRD_PARTY\.txt\n\s+X-Robots-Tag: noindex/)
  assert.match(headers, /\/404\.html\n\s+X-Robots-Tag: noindex/)
  assert.match(headers, /\/create\.md\n\s+Link: <https:\/\/games\.iris\.to\/create>; rel="canonical"/)
})
