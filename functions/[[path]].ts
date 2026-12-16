import { NOINDEX_ROBOTS } from '../src/seo'
import {
  buildDefaultPreviewMeta,
  isInteractiveBrowserNavigation,
  parsePreviewRequest,
  previewCacheKey,
  resolveLinkPreview,
  type PreviewCache,
  type PreviewMeta,
} from '../src/link-preview.ts'

interface PagesEnv {
  ASSETS: { fetch(input: Request | URL | string): Promise<Response> }
}

interface PagesContext {
  request: Request
  env: PagesEnv
  next(): Promise<Response>
  waitUntil(promise: Promise<unknown>): void
}

interface HtmlRewriterElement {
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  setInnerContent(content: string, options?: { html?: boolean }): void
  remove(): void
}

interface HtmlRewriterLike {
  on(selector: string, handlers: { element(el: HtmlRewriterElement): void }): HtmlRewriterLike
  transform(response: Response): Response
}

declare const HTMLRewriter: new () => HtmlRewriterLike

function getDefaultCache(): PreviewCache | undefined {
  const storage = (globalThis as unknown as { caches?: { default?: PreviewCache } }).caches
  return storage?.default
}

function rewriteAssetHref(el: HtmlRewriterElement, attr: 'href' | 'src'): void {
  const value = el.getAttribute(attr)
  if (value && value.startsWith('./')) {
    el.setAttribute(attr, '/' + value.slice(2))
  }
}

const FALLBACK_SECURITY_HEADERS: readonly (readonly [string, string])[] = [
  [
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://imgproxy.iris.to; connect-src 'self' https: wss: http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:*; frame-src https://login.iris.to; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'",
  ],
  ['Referrer-Policy', 'no-referrer'],
  ['Permissions-Policy', 'camera=(self), microphone=(self), geolocation=()'],
  ['X-Content-Type-Options', 'nosniff'],
]

async function renderPreviewHtml(assetResponse: Response, meta: PreviewMeta, cacheControl: string): Promise<Response> {
  const headers = new Headers(assetResponse.headers)
  for (const [name, value] of FALLBACK_SECURITY_HEADERS) {
    if (!headers.has(name)) headers.set(name, value)
  }
  headers.set('Content-Type', 'text/html; charset=utf-8')
  headers.set('Cache-Control', cacheControl)
  headers.delete('Content-Length')
  headers.delete('ETag')

  const rewriter = new HTMLRewriter()
    .on('link[href]', {
      element(el) {
        rewriteAssetHref(el, 'href')
        if (el.getAttribute('rel') === 'canonical') {
          if (meta.canonical) el.setAttribute('href', meta.canonical)
          else el.remove()
        }
      },
    })
    .on('script[src]', {
      element(el) {
        rewriteAssetHref(el, 'src')
      },
    })
    .on('script[type="application/ld+json"]', {
      element(el) {
        el.remove()
      },
    })
    .on('title', {
      element(el) {
        el.setInnerContent(meta.title, { html: false })
      },
    })
    .on('meta[name]', {
      element(el) {
        const name = el.getAttribute('name')
        if (name === 'description') el.setAttribute('content', meta.description)
        else if (name === 'robots') {
          if (meta.robots) el.setAttribute('content', meta.robots)
        }
        else if (name === 'twitter:card') el.setAttribute('content', meta.twitterCard)
        else if (name === 'twitter:title') el.setAttribute('content', meta.title)
        else if (name === 'twitter:description') el.setAttribute('content', meta.description)
        else if (name === 'twitter:image') el.setAttribute('content', meta.image)
        else if (name === 'twitter:image:alt') el.setAttribute('content', meta.imageAlt)
      },
    })
    .on('meta[property]', {
      element(el) {
        const prop = el.getAttribute('property')
        if (prop === 'og:type') el.setAttribute('content', meta.ogType)
        else if (prop === 'og:title') el.setAttribute('content', meta.title)
        else if (prop === 'og:description') el.setAttribute('content', meta.description)
        else if (prop === 'og:url') el.setAttribute('content', meta.ogUrl)
        else if (prop === 'og:image') el.setAttribute('content', meta.image)
        else if (prop === 'og:image:alt') el.setAttribute('content', meta.imageAlt)
        else if (!meta.isDefaultImage && prop === 'og:image:type') {
          if (meta.image.endsWith('.jpg')) el.setAttribute('content', 'image/jpeg')
          else el.remove()
        }
        else if (
          !meta.isDefaultImage &&
          (prop === 'og:image:width' || prop === 'og:image:height')
        ) {
          el.remove()
        }
      },
    })

  const transformed = rewriter.transform(
    new Response(assetResponse.body, {
      status: meta.status,
      headers,
    }),
  )
  const html = await transformed.text()
  return new Response(html, {
    status: meta.status,
    headers,
  })
}

async function fetchIndexShell(env: PagesEnv, origin: string): Promise<Response> {
  return env.ASSETS.fetch(new Request(`${origin}/`, { method: 'GET' }))
}

function finalizeMethod(response: Response, method: string): Response {
  if (method === 'HEAD') {
    return new Response(null, { status: response.status, headers: response.headers })
  }
  return response
}

async function handlePreviewRequest(context: PagesContext): Promise<Response> {
  const { request, env } = context
  const url = new URL(request.url)
  const route = parsePreviewRequest(url)
  if (!route) {
    return context.next()
  }

  if (route.kind === 'invalid') {
    const shell = await fetchIndexShell(env, url.origin)
    const meta = buildDefaultPreviewMeta({
      status: 404,
      robots: NOINDEX_ROBOTS,
      title: 'Page not found · Iris Games',
      cacheMaxAge: 60,
    })
    return finalizeMethod(await renderPreviewHtml(shell, meta, 'public, max-age=60'), request.method)
  }

  // Real browser navigations skip api.iris.to completely: serve the rewritten SPA shell
  // immediately with zero lookup latency or server-visible API forwarding.
  if (isInteractiveBrowserNavigation(request.headers)) {
    const shell = await fetchIndexShell(env, url.origin)
    const fastMeta = buildDefaultPreviewMeta({ status: 200, cacheMaxAge: 0 })
    return finalizeMethod(await renderPreviewHtml(shell, fastMeta, 'public, max-age=0, must-revalidate'), request.method)
  }

  const cache = getDefaultCache()
  const cacheKey = new Request(previewCacheKey(url, route), { method: 'GET' })
  if (cache) {
    try {
      const cached = await cache.match(cacheKey)
      if (cached) {
        return finalizeMethod(cached, request.method)
      }
    } catch {
      /* Cache read is best-effort. */
    }
  }

  const [shell, meta] = await Promise.all([
    fetchIndexShell(env, url.origin),
    resolveLinkPreview(route),
  ])
  const cacheControl = `public, max-age=${meta.cacheMaxAge}, stale-while-revalidate=600`
  const rendered = await renderPreviewHtml(shell, meta, cacheControl)
  if (cache) {
    context.waitUntil(cache.put(cacheKey, rendered.clone()).catch(() => {}))
  }
  return finalizeMethod(rendered, request.method)
}

export async function onRequestGet(context: PagesContext): Promise<Response> {
  return handlePreviewRequest(context)
}

export async function onRequestHead(context: PagesContext): Promise<Response> {
  return handlePreviewRequest(context)
}
