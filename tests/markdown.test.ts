import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
import { noteEncode, npubEncode, nprofileEncode } from 'nostr-tools/nip19'
import { plainSummary, selectGames } from '../src/haps.ts'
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
    `./#/${npub}`,
    `./#/${npub}`,
    `./#/${npubEncode(pubB)}`,
    `https://iris.to/#/${note}`,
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
