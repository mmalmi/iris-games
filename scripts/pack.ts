import { sha256, toHex } from '@hashtree/core'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Plugin } from 'vite'
import { buildCreateOutputs, createGuideData, extractBundleHeadTags, extractCreatePreloadTags } from './create-page.ts'
import { featuredPacks } from './featured.ts'
import { dataProject, sandboxProject } from './game-pack.ts'

const CREATE_VIRTUAL_ID = 'virtual:create-guide'
const RESOLVED_CREATE_VIRTUAL_ID = '\0' + CREATE_VIRTUAL_ID

function contentType(file: string): string {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8'
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8'
  if (file.endsWith('.md')) return 'text/markdown; charset=utf-8'
  if (file.endsWith('.txt')) return 'text/plain; charset=utf-8'
  if (file.endsWith('.xml')) return 'application/xml; charset=utf-8'
  if (file.endsWith('.webp')) return 'image/webp'
  if (file.endsWith('.json')) return 'application/json'
  return 'application/octet-stream'
}

export async function packsPlugin(project?: string): Promise<Plugin> {
  const outputs = new Map<string, Uint8Array>()
  const graphMeta = JSON.parse(readFileSync('node_modules/nostr-social-graph/data/socialGraph.json', 'utf8')) as {
    sha256: string
  }
  const graphBytes = readFileSync('node_modules/nostr-social-graph/data/socialGraph.bin')
  if (toHex(await sha256(graphBytes)) !== graphMeta.sha256)
    throw Error('Check pinned nostr-social-graph snapshot integrity.')
  const custom = project ? dataProject(project) : undefined
  const sandbox = project && !custom ? sandboxProject(project) : undefined
  if (project && !custom && !sandbox) {
    throw Error('Expected a valid wasm-v1 or pond-v1 game project at ' + project)
  }
  const shelf = await featuredPacks(outputs, custom)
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
        `export const repoUrl = ${JSON.stringify(guideData.repoUrl)}`,
      ].join('\n')
    },
    config: () => ({
      define: {
        __SHELF__: JSON.stringify(shelf),
        __SOCIAL_GRAPH_SHA256__: JSON.stringify(graphMeta.sha256),
        __DEV_GAME__: JSON.stringify(sandbox ? '?sandbox' : custom ? '?pond' : ''),
      },
    }),
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? '/').split('?')[0]
        const raw = pathname.slice(1)
        if (raw === 'create' || raw === 'create/' || raw === 'create.html') {
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.end(devCreateOutputs.get('create.html'))
          return
        }
        const bytes = outputs.get(raw)
        if (!bytes) return next()
        res.setHeader('Content-Type', contentType(raw))
        res.end(bytes)
      })
    },
    generateBundle() {
      for (const [fileName, source] of outputs) this.emitFile({ type: 'asset', fileName, source })
    },
    writeBundle(options, bundle) {
      const dir = options.dir ?? 'dist'
      const indexSource = readFileSync(join(dir, 'index.html'), 'utf8')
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
