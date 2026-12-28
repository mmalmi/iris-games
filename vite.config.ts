import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { defineConfig } from 'vite'
import { packsPlugin } from './scripts/pack'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import { parsePathRoute } from './src/haps-address.ts'

function rewriteRelativeHeadAssets(html: string): string {
  return html.replace(/\b(href|src)="\.\/([^"]+)"/g, '$1="/$2"')
}

type MiddlewareReq = { url?: string; method?: string }
type MiddlewareRes = {
  statusCode: number
  setHeader(name: string, value: string): void
  end(body?: string): void
}

const cleanRoutesPlugin = {
  name: 'clean-routes',
  configureServer(server: {
    middlewares: { use: (fn: (req: MiddlewareReq, res: MiddlewareRes, next: () => void) => void) => void }
  }) {
    server.middlewares.use((req, _res, next) => {
      const rawUrl = req.url ?? '/'
      const qIdx = rawUrl.indexOf('?')
      const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl
      if (parsePathRoute(pathname) !== null) {
        req.url = '/' + (qIdx >= 0 ? rawUrl.slice(qIdx) : '')
      }
      next()
    })
  },
  configurePreviewServer(server: {
    middlewares: { use: (fn: (req: MiddlewareReq, res: MiddlewareRes, next: () => void) => void) => void }
  }) {
    let cachedIndexHtml: string | null = null
    server.middlewares.use((req, res, next) => {
      const rawUrl = req.url ?? '/'
      const qIdx = rawUrl.indexOf('?')
      const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl
      if (pathname === '/create' || pathname === '/create/') {
        req.url = '/create.html'
        return next()
      }
      const parsed = parsePathRoute(pathname, qIdx >= 0 ? rawUrl.slice(qIdx) : '')
      if (parsed !== null && (req.method === 'GET' || req.method === 'HEAD' || !req.method)) {
        if (!cachedIndexHtml) {
          cachedIndexHtml = rewriteRelativeHeadAssets(readFileSync(join(process.cwd(), 'dist', 'index.html'), 'utf8'))
        }
        res.statusCode = parsed.kind === 'invalid' ? 404 : 200
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.end(req.method === 'HEAD' ? '' : cachedIndexHtml)
        return
      }
      next()
    })
  },
}

export default defineConfig(({ command, isPreview }) => ({
  plugins: [
    svelte(),
    cleanRoutesPlugin,
    !isPreview && packsPlugin(command === 'serve' ? process.env.IRIS_GAME_DIR : undefined),
  ],
  base: './',
  build: {
    target: 'es2022',
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor-svelte', test: /node_modules[\\/]svelte[\\/]/, priority: 20 },
            { name: 'vendor-fips', test: /node_modules[\\/]@fips[\\/]/, priority: 15 },
            {
              name: 'vendor-markdown',
              test: /node_modules[\\/](?:markdown-it|entities|linkify-it|mdurl|punycode\.js|uc\.micro)[\\/]/,
              priority: 15,
            },
            {
              name: 'app-core',
              test: /src[\\/](?:site-links|relays|shelf|social-lists|entries|notifications|blossom-servers|router|host-session|publisher-trust|spec|presence|haps-address|haps-files|nostr-bus|p2p-policy)\.ts$/,
              priority: 10,
            },
          ],
        },
      },
    },
  },
}))
