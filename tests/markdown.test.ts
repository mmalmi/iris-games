import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
import { noteEncode, npubEncode, nprofileEncode } from 'nostr-tools/nip19'
import { plainSummary, selectGames } from '../src/haps.ts'
import { parseProfileEvent } from '../src/publisher-trust.ts'
import {
  collectMentionPubkeys,
  markdownImage,
  markdownLink,
  parseMarkdown,
  type MarkdownNode,
} from '../src/markdown.ts'

function flatten(nodes: MarkdownNode[]): MarkdownNode[] {
  return nodes.flatMap((node) => [node, ...('children' in node ? flatten(node.children) : [])])
}

test('iris-games Markdown parser preserves structure, nesting, tables, and literal code', () => {
  const nodes = flatten(
    parseMarkdown(`# Arena

## Controls

Move with **WASD**, *jump* with ~~Shift~~ Space.

- **Single player**
  - Practice against bots using \`wasm-v1\`

3. Ordered
4. Next

> Play locally or over FIPS.

| Key | Action |
| --- | --- |
| Space | Jump |

\`literal <b>&</b>\`

\`\`\`html
<script>alert(1)</script>
\`\`\`

---
`),
  )
  const tags = nodes.filter((node) => node.type === 'element').map((node) => node.tag)
  for (const tag of ['h1', 'h2', 'strong', 'em', 's', 'ul', 'ol', 'li', 'blockquote', 'table', 'th', 'td'] as const) {
    assert.ok(tags.includes(tag), `expected tag ${tag}`)
  }
  const ol = nodes.find((node) => node.type === 'element' && node.tag === 'ol')
  assert.equal(ol?.type === 'element' ? ol.start : undefined, 3)
  const ul = nodes.find((node) => node.type === 'element' && node.tag === 'ul')
  assert.equal(
    ul && ul.type === 'element' ? flatten(ul.children).filter((n) => n.type === 'element' && n.tag === 'ul').length : 0,
    1,
  )
  assert.deepEqual(
    nodes.filter((node) => node.type === 'code'),
    [
      { type: 'code', block: false, text: 'wasm-v1' },
      { type: 'code', block: false, text: 'literal <b>&</b>' },
      { type: 'code', block: true, text: '<script>alert(1)</script>\n' },
    ],
  )
  assert.ok(nodes.some((node) => node.type === 'rule'))
})

test('iris-games Markdown blocks untrusted HTML, executable schemes, and third-party image hosts', () => {
  const unsafe = [
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'java\tscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:alert(1)',
    'file:///private/file',
    'blob:https://example.test/untrusted',
    'iris-games://open/#/bad',
    '//example.test/relative',
    '/relative',
    'https://user:pass@example.test/',
  ]
  for (const url of unsafe) {
    assert.equal(markdownLink(url), null, `link should reject ${url}`)
    assert.equal(markdownImage(url), null, `image should reject ${url}`)
  }

  // Only content-addressed artwork on known Iris/Zapstore CDNs is admitted for Markdown images.
  assert.equal(markdownImage('https://evil.example/track.png'), null)
  assert.equal(markdownImage('https://cdn.iris.to/not-a-hash.png'), null)
  const validImg = `https://cdn.iris.to/${'a'.repeat(64)}.png`
  assert.equal(markdownImage(validImg), validImg)

  const nodes = flatten(
    parseMarkdown(`<script>window.gamesXss = 1</script>

<img src=x onerror="window.gamesXss = 2">

[run](jav&#x61;script:alert%281%29)
![tracker](https://evil.example/track.png)
![run](data:image/png;base64,abcd)
`),
  )
  assert.deepEqual(
    nodes.filter((node) => node.type === 'link' || node.type === 'image'),
    [],
  )
  assert.ok(nodes.some((node) => node.type === 'text' && node.text.includes('<script>')))
  assert.ok(nodes.some((node) => node.type === 'text' && node.text === 'tracker'))
})

test('iris-games Markdown retains Nostr profile routes, safe links, and verified CDN images', () => {
  const pubA = 'a'.repeat(64)
  const pubB = 'c'.repeat(64)
  const npub = npubEncode(pubA)
  const nprofile = nprofileEncode({ pubkey: pubB })
  const note = noteEncode('b'.repeat(64))
  const validImg = `https://cdn.iris.to/${'f'.repeat(64)}.png`

  const tree = parseMarkdown(`By nostr:${npub}, @${npub} and [creator](nostr:${nprofile}) · [thread](nostr:${note})

Avoid linking game.rs or relay.primal.net; link https://games.iris.to/create

![shot](${validImg} "Arena")`)
  const nodes = flatten(tree)
  const hrefs = nodes.filter((node) => node.type === 'link').map((node) => node.link.href)
  assert.deepEqual(hrefs, [
    `/${npub}`,
    `/${npub}`,
    `/${npubEncode(pubB)}`,
    `https://social.iris.to/${note}`,
    'https://games.iris.to/create',
  ])
  assert.deepEqual(collectMentionPubkeys(tree), [pubA])
  assert.deepEqual(
    nodes.filter((node) => node.type === 'image'),
    [{ type: 'image', src: validImg, alt: 'shot', title: 'Arena' }],
  )
})

test('selectGames strips Markdown for card summaries while preserving Markdown in about', () => {
  const sk = generateSecretKey()
  const markdownBody = '## How to play\n\n- **Jump** over hazards\n- Press `Space` to dash'
  const event = finalizeEvent(
    {
      kind: 32267,
      created_at: 1000,
      tags: [
        ['d', 'sky-hop'],
        ['name', 'Sky Hop'],
        ['summary', 'Fast **arcade** hopper'],
        ['description', markdownBody],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload: 'htree://nhash1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq',
        description: 'Fallback summary',
        releases: [{ version: '1.0.0', id: 'a'.repeat(64), cid: 'b'.repeat(64), target: 'iris-game-v1' }],
      }),
    },
    sk,
  )

  const [game] = selectGames([event])
  assert.ok(game)
  assert.equal(game.description, 'Fast arcade hopper')
  assert.equal(game.about, markdownBody)

  const headMarkdownEvent = finalizeEvent(
    {
      kind: 32267,
      created_at: 1001,
      tags: [
        ['d', 'cave-run'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload: 'htree://nhash1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq',
        description: markdownBody,
        releases: [{ version: '1.0.0', id: 'a'.repeat(64), cid: 'b'.repeat(64), target: 'iris-game-v1' }],
      }),
    },
    sk,
  )

  const [fromHead] = selectGames([headMarkdownEvent])
  assert.ok(fromHead)
  assert.equal(fromHead.description, plainSummary(markdownBody, 200))
  assert.equal(fromHead.description, 'How to play Jump over hazards Press Space to dash')
  assert.equal(fromHead.about, markdownBody)
})

test('XSS probes in kind-0 profiles and kind-32267 game listings are neutralized to plain text or stripped', () => {
  const sk = generateSecretKey()
  const profile = parseProfileEvent({
    kind: 0,
    created_at: 1797411329,
    content: JSON.stringify({
      name: 'i73317 <img src=x onerror="window.__xv_p_name=1">',
      display_name: 'i73317 <svg onload="window.__xv_p_dn=1"></svg>',
      about: '<img src=x onerror="1">\n[j](javascript:window.__xv_pm_link=3)\n<iframe srcdoc="<script>1</script>"></iframe>',
      website: 'javascript:window.__xv_p_web=1',
      picture: 'javascript:window.__xv_p_pic=1',
      banner: 'javascript:window.__xv_p_banner=1',
      nip05: 'i73317@<img src=x onerror="1">',
    }),
  })
  assert.ok(profile)
  assert.equal(profile.picture, undefined)
  assert.equal('website' in profile, false)
  assert.equal('banner' in profile, false)
  assert.equal('nip05' in profile, false)

  const listingEv = finalizeEvent(
    {
      kind: 32267,
      created_at: 1797396861,
      tags: [
        ['d', 'i72100game'],
        ['t', 'haps'],
        ['haps_head', '1'],
        ['t', 'iris-game'],
        ['name', 'i72100g <img src=x onerror="window.__x_name=1">'],
        ['summary', 'i72100g summary <img src=x onerror="window.__x_sum=1"> [s](javascript:window.__x_sum2=1)'],
        [
          'description',
          'i72100g about <img src=x onerror="window.__x_desc=1">\n\n[d](javascript:window.__x_desc2=1)\n\n<svg onload="window.__x_desc3=1"></svg>\n\n## h2 i72100',
        ],
        ['icon', 'javascript:window.__x_icon=1'],
        ['image', 'https://evil.example/a.png'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        description: 'i72100 head <img src=x onerror=window.__x_head=1>',
        payload: 'htree://nhash1qqsq3vajjyhjuayrep3cn0yg9qvwuhsj69n4w25da7lpm2fxteqvc0c9yyq5hedwelazn8lra94n9rjzrtnggwaq3lnu8asl82pe6vzxe9s3a2qessgah',
        releases: [{ version: '0.1.0', id: 'a'.repeat(64), cid: 'b'.repeat(64), target: 'iris-game-v1' }],
      }),
    },
    sk,
  )

  const [game] = selectGames([listingEv])
  assert.ok(game)
  assert.equal(game.icon, undefined)
  assert.deepEqual(game.images, [])
  assert.ok(!game.description.includes('javascript:'))

  const tree = parseMarkdown(game.about ?? '')
  const nodes = flatten(tree)
  assert.deepEqual(nodes.filter((n) => n.type === 'link'), [])
  assert.deepEqual(nodes.filter((n) => n.type === 'image'), [])
  assert.ok(nodes.some((n) => n.type === 'text' && n.text.includes('<img src=x')))
  assert.ok(nodes.some((n) => n.type === 'text' && n.text.includes('<svg onload=')))
})
