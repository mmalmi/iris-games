import { sha256, toHex } from '@hashtree/core'
import { readFileSync } from 'node:fs'
import type { Plugin } from 'vite'
import { featuredPacks } from './featured.ts'
import { dataProject, sandboxProject } from './game-pack.ts'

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
  if (sandbox) {
    for (const [name, bytes] of Object.entries(sandbox.files)) outputs.set('sandbox/' + name, bytes)
  }
  return {
    name: 'games-packs',
    config: () => ({
      define: {
        __SHELF__: JSON.stringify(shelf),
        __SOCIAL_GRAPH_SHA256__: JSON.stringify(graphMeta.sha256),
        __DEV_GAME__: JSON.stringify(sandbox ? '?sandbox' : custom ? '?pond' : ''),
      },
    }),
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const file = req.url?.slice(1) ?? ''
        const bytes = outputs.get(file)
        if (!bytes) return next()
        res.setHeader(
          'Content-Type',
          file.endsWith('.json') ? 'application/json' : 'application/octet-stream',
        )
        res.end(bytes)
      })
    },
    generateBundle() {
      for (const [fileName, source] of outputs) this.emitFile({ type: 'asset', fileName, source })
    },
  }
}
