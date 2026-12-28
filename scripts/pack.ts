import { sha256, toHex } from '@hashtree/core'
import { existsSync, readFileSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { join } from 'node:path'
import type { Plugin } from 'vite'
import { buildCreateOutputs, createGuideData, extractBundleHeadTags, extractCreatePreloadTags } from './create-page.ts'
import { sandboxProject } from './game-pack.ts'

const CREATE_VIRTUAL_ID = 'virtual:create-guide'
const RESOLVED_CREATE_VIRTUAL_ID = '\0' + CREATE_VIRTUAL_ID

function contentType(file: string): string {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8'
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8'
  if (file.endsWith('.md')) return 'text/markdown; charset=utf-8'
  if (file.endsWith('.txt') || file.endsWith('.py')) return 'text/plain; charset=utf-8'
  if (file.endsWith('.xml')) return 'application/xml; charset=utf-8'
  if (file.endsWith('.png')) return 'image/png'
  if (file.endsWith('.webp')) return 'image/webp'
  if (file.endsWith('.ico')) return 'image/x-icon'
  if (file.endsWith('.webmanifest')) return 'application/manifest+json; charset=utf-8'
  if (file.endsWith('.json')) return 'application/json'
  return 'application/octet-stream'
}

export async function packsPlugin(project?: string): Promise<Plugin> {
  const outputs = new Map<string, Uint8Array>()
  const graphMeta = JSON.parse(readFileSync('node_modules/nostr-social-graph/data/socialGraph.json', 'utf8')) as {
    sha256: string
    source?: { graphCompletedAt?: number }
  }
  const graphBytes = readFileSync('node_modules/nostr-social-graph/data/socialGraph.bin')
  if (toHex(await sha256(graphBytes)) !== graphMeta.sha256)
    throw Error('Check pinned nostr-social-graph snapshot integrity.')
  const sandbox = project ? sandboxProject(project) : undefined
  if (project && !sandbox) {
    throw Error('Expected a valid wasm-v1 game project at ' + project)
  }
  const guideData = createGuideData()
  const devCreateOutputs = buildCreateOutputs(
    guideData.gamesMd,
    guideData.wasmAbiMd,
    '<script type="module" src="/src/main.ts"></script>',
  )
  for (const [name, bytes] of devCreateOutputs) {
    if (name !== 'create.html') outputs.set(name, bytes)
  }
  if (sandbox) {
    for (const [name, bytes] of Object.entries(sandbox.files)) outputs.set('sandbox/' + name, bytes)
  }
  return {
    name: 'games-packs',
    resolveId(id) {
      if (id === CREATE_VIRTUAL_ID) return RESOLVED_CREATE_VIRTUAL_ID
    },
    load(id) {
      if (id !== RESOLVED_CREATE_VIRTUAL_ID) return
      return [
        `export const guideHtml = ${JSON.stringify(guideData.guideHtml)}`,
        `export const abiHtml = ${JSON.stringify(guideData.abiHtml)}`,
        `export const createUrl = ${JSON.stringify(guideData.createUrl)}`,
        `export const agentPrompt = ${JSON.stringify(guideData.agentPrompt)}`,
      ].join('\n')
    },
    config: () => ({
      define: {
        __SOCIAL_GRAPH_SHA256__: JSON.stringify(graphMeta.sha256),
        __SOCIAL_GRAPH_COMPLETED_AT__: JSON.stringify(graphMeta.source?.graphCompletedAt ?? 0),
        __DEV_GAME__: JSON.stringify(sandbox ? '?sandbox' : ''),
      },
    }),
    configureServer(server) {
      if (project) {
        let timer: ReturnType<typeof setTimeout> | undefined
        const reload = () => {
          timer = undefined
          try {
            const next = sandboxProject(project)
            if (!next) return
            for (const key of Array.from(outputs.keys())) {
              if (key.startsWith('sandbox/')) outputs.delete(key)
            }
            for (const [name, bytes] of Object.entries(next.files)) {
              outputs.set('sandbox/' + name, bytes)
            }
            server.ws.send({ type: 'custom', event: 'iris:game-reload', data: { title: next.spec.title } })
          } catch {
            // Ignore partial writes while a build is still writing game.wasm.
          }
        }
        const schedule = () => {
          if (timer) clearTimeout(timer)
          timer = setTimeout(reload, 160)
        }
        const watchers: FSWatcher[] = []
        try {
          watchers.push(watch(project, { recursive: true }, schedule))
        } catch {
          watchers.push(watch(project, schedule))
          const assetsDir = join(project, 'assets')
          if (existsSync(assetsDir)) watchers.push(watch(assetsDir, schedule))
        }
        server.httpServer?.once('close', () => {
          if (timer) clearTimeout(timer)
          for (const w of watchers) w.close()
        })
      }
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? '/').split('?')[0]
        const raw = pathname.slice(1)
        if (raw === 'create' || raw === 'create/' || raw === 'create.html') {
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.end(devCreateOutputs.get('create.html'))
          return
        }
        const bytes = outputs.get(raw)
        if (!bytes) {
          if (raw.startsWith('sandbox/')) {
            res.statusCode = 404
            res.end()
            return
          }
          return next()
        }
        if (raw.startsWith('sandbox/')) res.setHeader('Cache-Control', 'no-store')
        res.setHeader('Content-Type', contentType(raw))
        res.setHeader('Content-Length', String(bytes.byteLength))
        if (req.method === 'HEAD') {
          res.end()
          return
        }
        res.end(bytes)
      })
    },
    generateBundle() {
      for (const [fileName, source] of outputs) this.emitFile({ type: 'asset', fileName, source })
    },
    writeBundle(options, bundle) {
      const dir = options.dir ?? 'dist'
      const indexPath = join(dir, 'index.html')
      let indexSource = readFileSync(indexPath, 'utf8')
      const latinFont = Object.keys(bundle)
        .sort()
        .find((file) => /^assets\/outfit-latin-wght-normal-[\w-]+\.woff2$/.test(file))
      if (latinFont) {
        const preloadTag = `<link rel="preload" as="font" type="font/woff2" crossorigin href="./${latinFont}">`
        if (!indexSource.includes(preloadTag)) {
          indexSource = indexSource.replace('  </head>', `    ${preloadTag}\n  </head>`)
          writeFileSync(indexPath, indexSource)
        }
      }
      const headTags = [extractBundleHeadTags(indexSource), extractCreatePreloadTags(Object.keys(bundle))]
        .filter(Boolean)
        .join('\n    ')
      if (!headTags.includes('<script type="module"')) {
        throw Error('Failed to extract app entry script from built index.html.')
      }
      const builtCreate = buildCreateOutputs(guideData.gamesMd, guideData.wasmAbiMd, headTags)
      writeFileSync(join(dir, 'create.html'), builtCreate.get('create.html')!)
    },
  }
}
