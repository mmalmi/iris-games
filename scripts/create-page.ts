import { readFileSync } from 'node:fs'
import { examplePrompt, gameFeatures } from '../src/create-intro.ts'
import { CREATE_DESCRIPTION } from '../src/seo.ts'
import { PUBLISH_SOURCE_GUIDANCE, PUBLISHED_GAME_CHECK, REMIX_OFFER } from '../src/game-source.ts'
import { HAPS_GUIDE, IRIS_GAMES_HTREE_REPO, IRIS_GAMES_REPO_URL } from '../src/site-links.ts'

export const GAMES_ORIGIN = 'https://games.iris.to'
export const IRIS_GAMES_REPO = IRIS_GAMES_REPO_URL
export const CREATE_URL = `${GAMES_ORIGIN}/create`
export const OG_IMAGE_URL = `${GAMES_ORIGIN}/og-image.png`
export const OG_IMAGE_ALT = 'Iris Games — Play, hang out, and stream games with friends in your browser'
export const ICON_512_URL = `${GAMES_ORIGIN}/icon-512.png`

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replaceAll(/`([^`]+)`/g, '$1')
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
}

export function rewriteDocHref(href: string, mode: 'html' | 'markdown'): string {
  const trimmed = href.trim()
  if (mode === 'html' && (trimmed.startsWith(GAMES_ORIGIN + '/examples/') || trimmed.startsWith(GAMES_ORIGIN + '/docs/'))) return trimmed.slice(GAMES_ORIGIN.length)
  if (trimmed === 'wasm-v1.md') {
    return mode === 'html' ? '#wasm-v1-abi' : `${GAMES_ORIGIN}/docs/wasm-v1.md`
  }
  if (trimmed.startsWith('wasm-v1.md#')) {
    return mode === 'html' ? trimmed.slice('wasm-v1.md'.length) : `${GAMES_ORIGIN}/docs/${trimmed}`
  }
  if (trimmed === 'items.md' || trimmed.startsWith('items.md#')) {
    return mode === 'html' ? `/docs/${trimmed}` : `${GAMES_ORIGIN}/docs/${trimmed}`
  }
  if (trimmed.startsWith('../')) {
    return `${IRIS_GAMES_REPO}/${trimmed.slice(3)}`
  }
  if (/^(https?:\/\/|#|\/|\.\/)/.test(trimmed)) {
    return trimmed
  }
  return `${IRIS_GAMES_REPO}/docs/${trimmed}`
}

function renderInline(raw: string): string {
  const codeSpans: string[] = []
  let text = raw.replaceAll(/`([^`]+)`/g, (_, code: string) => {
    const idx = codeSpans.push(`<code>${escapeHtml(code)}</code>`) - 1
    return `\u0000CODE${idx}\u0000`
  })
  text = escapeHtml(text)
  text = text.replaceAll(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label: string, href: string) => {
    const resolved = rewriteDocHref(href, 'html')
    const external = /^https?:\/\//.test(resolved) && !resolved.startsWith(GAMES_ORIGIN)
    const rel = external ? ' rel="noopener noreferrer"' : ''
    return `<a href="${escapeHtml(resolved)}"${rel}>${label}</a>`
  })
  text = text.replaceAll(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  text = text.replaceAll(/\*([^*]+)\*/g, '<em>$1</em>')
  return text.replaceAll(/\u0000CODE(\d+)\u0000/g, (_, i: string) => codeSpans[Number(i)] ?? '')
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim())
}

function isTableSeparator(line: string): boolean {
  const cells = splitTableRow(line)
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell))
}

export function renderMarkdown(
  markdown: string,
  options?: { headingOffset?: number; firstHeadingId?: string },
): string {
  const lines = markdown.replaceAll('\r\n', '\n').split('\n')
  const out: string[] = []
  const offset = options?.headingOffset ?? 0
  let usedFirstId = false
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed) {
      i++
      continue
    }

    const fence = /^```([a-z0-9_-]*)\s*$/i.exec(trimmed)
    if (fence) {
      const lang = fence[1]
      const codeLines: string[] = []
      i++
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      const cls = lang ? ` class="lang-${escapeHtml(lang.toLowerCase())}"` : ''
      out.push(`<pre tabindex="0"><code${cls}>${escapeHtml(codeLines.join('\n'))}</code></pre>`)
      continue
    }

    const heading = /^(#{1,6})\s+(.+)$/.exec(trimmed)
    if (heading) {
      const level = Math.min(6, heading[1].length + offset)
      const content = heading[2].trim()
      const id =
        !usedFirstId && options?.firstHeadingId ? ((usedFirstId = true), options.firstHeadingId) : slugify(content)
      out.push(`<h${level} id="${escapeHtml(id)}">${renderInline(content)}</h${level}>`)
      i++
      continue
    }

    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(lines[i])
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].trim().includes('|')) {
        rows.push(splitTableRow(lines[i]))
        i++
      }
      const thead = `<thead><tr>${headers.map((h) => `<th scope="col">${renderInline(h)}</th>`).join('')}</tr></thead>`
      const tbody = `<tbody>${rows
        .map((r) => `<tr>${r.map((c) => `<td>${renderInline(c)}</td>`).join('')}</tr>`)
        .join('')}</tbody>`
      out.push(`<div class="table-wrap" tabindex="0"><table>${thead}${tbody}</table></div>`)
      continue
    }

    if (/^[-*]\s+/.test(trimmed)) {
      const items: string[] = []
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        items.push(`<li>${renderInline(lines[i].trim().replace(/^[-*]\s+/, ''))}</li>`)
        i++
      }
      out.push(`<ul>${items.join('')}</ul>`)
      continue
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = []
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(`<li>${renderInline(lines[i].trim().replace(/^\d+\.\s+/, ''))}</li>`)
        i++
      }
      out.push(`<ol>${items.join('')}</ol>`)
      continue
    }

    if (/^---+$/.test(trimmed)) {
      out.push('<hr />')
      i++
      continue
    }

    const para: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,6}\s|```|[-*]\s|\d+\.\s|---+$)/.test(lines[i].trim()) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      para.push(lines[i].trim())
      i++
    }
    out.push(`<p>${renderInline(para.join(' '))}</p>`)
  }

  return out.join('\n')
}

export function normalizeMarkdownLinks(markdown: string): string {
  return markdown.replaceAll(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label: string, href: string) => {
    return `[${label}](${rewriteDocHref(href, 'markdown')})`
  })
}

export function extractMarkdownSection(markdown: string, heading: string): string {
  const lines = markdown.replaceAll('\r\n', '\n').split('\n')
  const match = /^(#{1,6})\s+(.+)$/.exec(heading.trim())
  if (!match) throw Error(`Expected a Markdown heading, got: ${heading}`)
  const targetLevel = match[1].length
  const targetText = match[2].trim()
  let inFence = false
  let start = -1
  let end = lines.length
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (/^```/.test(trimmed)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const h = /^(#{1,6})\s+(.+)$/.exec(trimmed)
    if (!h) continue
    const level = h[1].length
    const text = h[2].trim()
    if (start === -1) {
      if (level === targetLevel && text === targetText) start = i
    } else if (level <= targetLevel) {
      end = i
      break
    }
  }
  if (start === -1) throw Error(`Missing Markdown section: ${heading}`)
  return lines.slice(start, end).join('\n').trim()
}

export function createPackageFormatMarkdown(
  gamesMd = readFileSync('docs/games.md', 'utf8'),
  wasmAbiMd = readFileSync('docs/wasm-v1.md', 'utf8'),
): string {
  const filesAndLimits = normalizeMarkdownLinks(extractMarkdownSection(wasmAbiMd, '## Files and limits'))
  const listingAndImages = normalizeMarkdownLinks(
    extractMarkdownSection(gamesMd, '### Store listing and images').replace(/^### /, '## '),
  )
  return (
    `# Iris Games package format\n\n` +
    `${filesAndLimits}\n\n` +
    `${listingAndImages}\n\n` +
    `Run \`pnpm games reference\` or read ${CREATE_URL}.md for the full guide and wasm-v1 ABI.\n`
  )
}

export function createGuideData(
  gamesMd = readFileSync('docs/games.md', 'utf8'),
  wasmAbiMd = readFileSync('docs/wasm-v1.md', 'utf8'),
) {
  const guideHtml = renderMarkdown(gamesMd)
  const abiHtml = renderMarkdown(wasmAbiMd, { headingOffset: 1, firstHeadingId: 'wasm-v1-abi' })
  const combinedMarkdown =
    normalizeMarkdownLinks(gamesMd.trimEnd()) +
    '\n\n---\n\n' +
    normalizeMarkdownLinks(wasmAbiMd.trimEnd()) +
    '\n'
  const agentPrompt =
    `Use ${CREATE_URL}.md to build a polished game for Iris Games. ` +
    'Test desktop and touch controls, include audio feedback, and explain how to play. ' +
    'Optimize frame time, CPU, memory, bandwidth, storage, idle use, and package size. ' +
    'Gate each release on a repeatable performance test with pass limits. ' +
    'Publish only if I ask, and create a ZIP only on request; otherwise give a local preview URL or `stage/` instructions. ' +
    `${PUBLISH_SOURCE_GUIDANCE} ${PUBLISHED_GAME_CHECK} My game idea is `
  return {
    guideHtml,
    abiHtml,
    combinedMarkdown,
    createUrl: CREATE_URL,
    agentPrompt,
    gamesMd,
    wasmAbiMd,
  }
}

export function extractBundleHeadTags(indexHtml: string): string {
  const matches = indexHtml.match(/<script\b[^>]*><\/script>|<link\b[^>]*>/gi) ?? []
  const kept = matches
    .filter((tag) => /src="\.\/assets\/|href="\.\/assets\//i.test(tag))
    .map((tag) => tag.replaceAll('./assets/', '/assets/'))
  return kept.join('\n    ')
}

export function extractCreatePreloadTags(assetFiles: Iterable<string>): string {
  const tags: string[] = ['<link rel="preload" as="image" href="/games.svg" />']
  for (const fileName of [...assetFiles].sort()) {
    if (/^assets\/(Games|CreateGame)-[\w-]+\.js$/.test(fileName)) {
      tags.push(`<link rel="modulepreload" crossorigin href="/${fileName}" />`)
    } else if (/^assets\/(Games|CreateGame)-[\w-]+\.css$/.test(fileName)) {
      tags.push(`<link rel="stylesheet" crossorigin href="/${fileName}" />`)
    }
  }
  return tags.join('\n    ')
}

export function renderCreatePageHtml(
  data: ReturnType<typeof createGuideData>,
  bundleHeadTags = '',
): string {
  const description = CREATE_DESCRIPTION
  const schema = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'TechArticle',
        headline: 'Create and publish a game on Iris Games',
        description,
        url: CREATE_URL,
        mainEntityOfPage: { '@type': 'WebPage', '@id': CREATE_URL },
        image: OG_IMAGE_URL,
        inLanguage: 'en',
        author: { '@type': 'Organization', name: 'Iris Games', url: `${GAMES_ORIGIN}/` },
        publisher: {
          '@type': 'Organization',
          name: 'Iris Games',
          url: `${GAMES_ORIGIN}/`,
          logo: { '@type': 'ImageObject', url: ICON_512_URL, width: 512, height: 512 },
        },
        about: { '@type': 'SoftwareSourceCode', name: 'Iris Games', codeRepository: IRIS_GAMES_REPO },
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'Iris Games', item: `${GAMES_ORIGIN}/` },
          { '@type': 'ListItem', position: 2, name: 'Create a game', item: CREATE_URL },
        ],
      },
    ],
  }
  const headAssets = bundleHeadTags ? `\n    ${bundleHeadTags}` : ''
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
    <meta name="theme-color" content="#070921" />
    <meta name="application-name" content="Iris Games" />
    <meta name="robots" content="index, follow, max-image-preview:large" />
    <title>Create and publish a browser game · Iris Games</title>
    <meta name="description" content="${escapeHtml(description)}" />
    <link rel="canonical" href="${CREATE_URL}" />
    <link rel="icon" href="/games.svg" type="image/svg+xml" />
    <link rel="icon" href="/favicon.ico" sizes="48x48" />
    <link rel="icon" href="/icon-192.png" type="image/png" sizes="192x192" />
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180" />
    <link rel="manifest" href="/site.webmanifest" />
    <link rel="alternate" type="text/markdown" href="/create.md" title="Create a game for Iris Games (Markdown)" />
    <link rel="alternate" type="text/plain" href="/llms.txt" title="Iris Games agent documentation index" />
    <meta property="og:type" content="article" />
    <meta property="og:site_name" content="Iris Games" />
    <meta property="og:locale" content="en_US" />
    <meta property="og:title" content="Create and publish a game on Iris Games" />
    <meta property="og:description" content="${escapeHtml(description)}" />
    <meta property="og:url" content="${CREATE_URL}" />
    <meta property="og:image" content="${OG_IMAGE_URL}" />
    <meta property="og:image:type" content="image/png" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta property="og:image:alt" content="${escapeHtml(OG_IMAGE_ALT)}" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="Create and publish a game on Iris Games" />
    <meta name="twitter:description" content="${escapeHtml(description)}" />
    <meta name="twitter:image" content="${OG_IMAGE_URL}" />
    <meta name="twitter:image:alt" content="${escapeHtml(OG_IMAGE_ALT)}" />
    <script type="application/ld+json">${JSON.stringify(schema).replaceAll('<', '\\u003c')}</script>${headAssets}
    <style>
      .static-create {
        max-width: 920px;
        margin: 0 auto;
        padding: 28px 20px 72px;
        color: #f3f5ff;
        font: 400 16px/1.65 system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      }
      .static-create a { color: #d5ff78; overflow-wrap: anywhere; }
      .static-create pre {
        padding: 14px 16px;
        border-radius: 14px;
        background: #12152e;
        border: 1px solid rgba(255, 255, 255, 0.13);
        overflow-x: auto;
      }
      .static-create code { overflow-wrap: anywhere; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
      .static-create .table-wrap { overflow-x: auto; }
      .static-create table { width: 100%; border-collapse: collapse; }
      .static-create th, .static-create td { padding: 8px 12px; border-bottom: 1px solid rgba(255, 255, 255, 0.13); text-align: left; }
      @media (scripting: enabled) {
        .static-create {
          opacity: 0;
          height: 0;
          padding: 0;
          overflow: hidden;
          pointer-events: none;
          animation: static-create-reveal 0s linear 2.5s forwards;
        }
      }
      @keyframes static-create-reveal {
        to {
          opacity: 1;
          height: auto;
          padding: 28px 20px 72px;
          overflow: visible;
          pointer-events: auto;
        }
      }
    </style>
  </head>
  <body style="margin: 0; background: #070921; color: #fff">
    <div id="app">
      <main class="static-create">
        <nav aria-label="Breadcrumb"><a href="/">← Back to Iris Games Store</a> · <a href="/create.md">Raw Markdown</a> · <a href="${IRIS_GAMES_REPO}" rel="noopener noreferrer">Source on Iris Git</a></nav>
        <p>${escapeHtml(description)}</p>
        <blockquote>${escapeHtml(examplePrompt)}</blockquote>
        <ul>${gameFeatures.map(({ text }) => `<li>${escapeHtml(text)}</li>`).join('')}</ul>
        <article>
          ${data.guideHtml}
          <hr />
          ${data.abiHtml}
        </article>
      </main>
    </div>
  </body>
</html>
`
}

export function buildCreateOutputs(
  gamesMd = readFileSync('docs/games.md', 'utf8'),
  wasmAbiMd = readFileSync('docs/wasm-v1.md', 'utf8'),
  bundleHeadTags = '',
  ogImage: Uint8Array = readFileSync('src/og-image.webp'),
  ogImagePng: Uint8Array = readFileSync('src/og-image.png'),
): Map<string, Uint8Array> {
  const enc = new TextEncoder()
  const data = createGuideData(gamesMd, wasmAbiMd)
  const html = renderCreatePageHtml(data, bundleHeadTags)

  const robotsTxt = `User-agent: *\nAllow: /\n\nSitemap: ${GAMES_ORIGIN}/sitemap.xml\n`
  const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${GAMES_ORIGIN}/</loc></url>\n  <url><loc>${CREATE_URL}</loc></url>\n</urlset>\n`

  const itemsMd = readFileSync('docs/items.md', 'utf8')
  const llmsTxt = `# Iris Games

> Browser game store and zero-import WebAssembly sandbox for Haps game packages, with FIPS P2P multiplayer and live streaming. No store or GitHub account required.

## Source of truth (Git)

- [Iris Games source](${IRIS_GAMES_REPO}) (\`${IRIS_GAMES_HTREE_REPO}\`): Clone or browse for the latest store, web/native players, CLI, and specs.

## Play

- [Iris Games store](${GAMES_ORIGIN}/): Play community games, join open lobbies, or watch live streams.
- Inspect or remix a game: append \`.md\` to its listing URL (or send \`Accept: text/markdown\`) for its Haps address, declared source repo, and remix guidance.
- ${REMIX_OFFER} For Iris Git, use \`htree pr create\` against the original game repository as described in the listing brief.

## Create and publish a game

${PUBLISH_SOURCE_GUIDANCE}

${PUBLISHED_GAME_CHECK}

- [Create a game](${CREATE_URL}): Quick-start workflow, local testing, Haps publishing, and Iris Git source publishing.
- [Markdown guide](${GAMES_ORIGIN}/create.md): Complete game guide, Star Catch starter, and wasm-v1 ABI.
- [wasm-v1 ABI](${GAMES_ORIGIN}/docs/wasm-v1.md): Binary ABI, input/gamepads, 2D/3D/WebGPU, audio, multiplayer, saves, and host I/O.

## Create and import 3D items

- [3D items guide](${GAMES_ORIGIN}/docs/items.md): Static glTF 2.0 \`.glb\` rules, in-game import (\`Open GLB\`), and kind \`30402\` publishing.
- [Python GLB writer example](${GAMES_ORIGIN}/examples/items/mesh.py): Zero-dependency Python 3 script for vertex-colored \`.glb\` models with \`Snap_\` sockets.

## Canonical code specs (plain HTTPS mirrors of Git source)

- [Manifest & package limits](${GAMES_ORIGIN}/docs/spec.txt) (\`src/sandbox/spec.ts\`)
- [wasm-v1 binary ABI & constants](${GAMES_ORIGIN}/docs/wasm-abi.txt) (\`src/sandbox/abi.ts\`)
- [WASM sandbox policy](${GAMES_ORIGIN}/docs/wasm-policy.txt) (\`src/wasm-policy.ts\`)
- [Optional WebGPU/wgpu shader config](${GAMES_ORIGIN}/docs/lighting.txt) (\`src/sandbox/lighting.ts\`)
- [GLB-to-IMDL converter & limits](${GAMES_ORIGIN}/docs/glb.txt) (\`src/items/glb.ts\`)
- [Rigged GLB converter](${GAMES_ORIGIN}/docs/rig.txt) (\`src/items/rig.ts\`)

## Related Iris tools

- [Iris Git for agents](https://git.iris.to/agents.html): Push and verify Git repos over htree:// remotes.
- [Haps publishing guide](${HAPS_GUIDE}): Pack, sign, and verify browser games ([Markdown](https://appstore.iris.to/publish.md)).
`

  return new Map<string, Uint8Array>([
    ['create.html', enc.encode(html)],
    ['create.md', enc.encode(data.combinedMarkdown)],
    ['llms.txt', enc.encode(llmsTxt)],
    ['robots.txt', enc.encode(robotsTxt)],
    ['sitemap.xml', enc.encode(sitemapXml)],
    ['og-image.png', ogImagePng],
    ['og-image.webp', ogImage],
    ['examples/star-catch/game.rs', readFileSync('examples/star-catch/game.rs')],
    ['examples/star-catch/game.json', readFileSync('examples/star-catch/game.json')],
    ['examples/items/mesh.py', readFileSync('scripts/models/mesh.py')],
    ['docs/wasm-abi.txt', readFileSync('src/sandbox/abi.ts')],
    ['docs/spec.txt', readFileSync('src/sandbox/spec.ts')],
    ['docs/wasm-policy.txt', readFileSync('src/wasm-policy.ts')],
    ['docs/lighting.txt', readFileSync('src/sandbox/lighting.ts')],
    ['docs/glb.txt', readFileSync('src/items/glb.ts')],
    ['docs/rig.txt', readFileSync('src/items/rig.ts')],
    ['docs/games.md', enc.encode(normalizeMarkdownLinks(gamesMd))],
    ['docs/wasm-v1.md', enc.encode(normalizeMarkdownLinks(wasmAbiMd))],
    ['docs/items.md', enc.encode(normalizeMarkdownLinks(itemsMd))],
  ])
}
