import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CREATE_META,
  NOINDEX_ROBOTS,
  STORE_DESCRIPTION,
  STORE_META,
  STORE_URL,
  applyPageMeta,
} from '../src/seo.ts'

type FakeEl = {
  tagName: string
  attrs: Map<string, string>
  parentNode: FakeHead | null
  setAttribute(name: string, value: string): void
  getAttribute(name: string): string | null
  remove(): void
}

type FakeHead = {
  children: FakeEl[]
  appendChild(el: FakeEl): FakeEl
  querySelectorAll(selector: string): FakeEl[]
}

function createFakeDocument(): { doc: Document; head: FakeHead } {
  const head: FakeHead = {
    children: [],
    appendChild(el) {
      el.parentNode = head
      head.children.push(el)
      return el
    },
    querySelectorAll(selector) {
      const m = /^(meta|link)\[([a-z]+)="([^"]+)"\]$/.exec(selector)
      if (!m) return []
      const [, tag, attr, val] = m
      return head.children.filter((el) => el.tagName === tag && el.attrs.get(attr) === val)
    },
  }
  const createElement = (tagName: string): FakeEl => {
    const el: FakeEl = {
      tagName,
      attrs: new Map(),
      parentNode: null,
      setAttribute(name, value) {
        this.attrs.set(name, value)
      },
      getAttribute(name) {
        return this.attrs.get(name) ?? null
      },
      remove() {
        const i = head.children.indexOf(this)
        if (i >= 0) head.children.splice(i, 1)
        this.parentNode = null
      },
    }
    return el
  }
  return {
    doc: { head, createElement } as unknown as Document,
    head,
  }
}

test('applyPageMeta updates canonical, description, robots, and social tags in place without duplicates', () => {
  const { doc, head } = createFakeDocument()

  // Seed duplicate canonical and description tags to verify deduplication.
  for (let i = 0; i < 2; i++) {
    const c = (doc as unknown as { createElement: (t: string) => FakeEl }).createElement('link')
    c.setAttribute('rel', 'canonical')
    c.setAttribute('href', 'https://games.iris.to/stale')
    head.appendChild(c)
    const d = (doc as unknown as { createElement: (t: string) => FakeEl }).createElement('meta')
    d.setAttribute('name', 'description')
    d.setAttribute('content', 'stale')
    head.appendChild(d)
  }

  applyPageMeta(CREATE_META, doc)
  assert.equal(head.querySelectorAll('link[rel="canonical"]').length, 1)
  assert.equal(head.querySelectorAll('link[rel="canonical"]')[0].getAttribute('href'), 'https://games.iris.to/create')
  assert.equal(head.querySelectorAll('meta[name="description"]').length, 1)
  assert.equal(head.querySelectorAll('meta[name="description"]')[0].getAttribute('content'), CREATE_META.description)
  assert.equal(head.querySelectorAll('meta[name="robots"]')[0].getAttribute('content'), CREATE_META.robots)
  assert.equal(head.querySelectorAll('meta[property="og:url"]')[0].getAttribute('content'), 'https://games.iris.to/create')

  // Transition to noindex utility view, then back to indexable store view.
  applyPageMeta(
    {
      canonical: STORE_URL,
      description: STORE_DESCRIPTION,
      robots: NOINDEX_ROBOTS,
      ogTitle: 'Settings · Iris Games',
      ogUrl: STORE_URL,
    },
    doc,
  )
  assert.equal(head.querySelectorAll('meta[name="robots"]')[0].getAttribute('content'), 'noindex')
  assert.equal(head.querySelectorAll('link[rel="canonical"]')[0].getAttribute('href'), 'https://games.iris.to/')

  applyPageMeta(STORE_META, doc)
  assert.equal(head.querySelectorAll('meta[name="robots"]').length, 1)
  assert.equal(head.querySelectorAll('meta[name="robots"]')[0].getAttribute('content'), STORE_META.robots)
  assert.equal(head.querySelectorAll('meta[property="og:title"]')[0].getAttribute('content'), STORE_META.ogTitle)
  assert.equal(head.querySelectorAll('meta[name="twitter:title"]')[0].getAttribute('content'), STORE_META.ogTitle)
})

test('Pages fallback CSP frame-src matches public/_headers and allows wallet.iris.to', async () => {
  const { readFileSync } = await import('node:fs')
  const headersText = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8')
  const fnText = readFileSync(new URL('../functions/[[path]].ts', import.meta.url), 'utf8')
  assert.match(headersText, /frame-src[^;\n]*https:\/\/wallet\.iris\.to/)
  assert.match(fnText, /frame-src[^;\n']*https:\/\/wallet\.iris\.to/)
})
