import { HashTree, LinkType, MemoryStore, nhashEncode, toHex, type DirEntry } from '@hashtree/core'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Plugin } from 'vite'
import { buildGame, pondProject } from './game-pack.ts'

// Every block is public and stored just once. A Hashtree reader can use the
// static /blocks/<sha256> files as a read-only store, including in dev.
export async function materialPack() {
  const dir = 'src/materials'
  const sources = readFileSync(join(dir, 'sources.json'))
  const files: { file: string; sha256: string }[] = JSON.parse(sources.toString()).files
  const entries: DirEntry[] = []
  const store = new MemoryStore(),
    tree = new HashTree({ store })
  const options = { unencrypted: true }
  for (const { file, sha256 } of files) {
    if (!/^[a-z0-9_]+\.webp$/.test(file)) throw Error('Invalid material name')
    const entry = await tree.putFile(readFileSync(join(dir, file)), options)
    if (toHex(entry.cid.hash) !== sha256 || entry.size > 512 * 1024)
      throw Error('Check material source: ' + file)
    entries.push({ ...entry, name: file, type: LinkType.File })
  }
  entries.push({ name: 'sources.json', type: LinkType.File, ...(await tree.putFile(sources, options)) })
  const root = await tree.putDirectory(entries, options)
  const nhash = nhashEncode(root.cid)
  const outputs = new Map<string, Uint8Array>()
  for (const hash of store.keys()) outputs.set('blocks/' + toHex(hash), (await store.get(hash))!)
  outputs.set(
    'materials.json',
    new TextEncoder().encode(JSON.stringify({ nhash, blocks: './blocks/' }) + '\n'),
  )
  return { nhash, outputs }
}

export async function packsPlugin(project = 'examples/star-run'): Promise<Plugin> {
  const { nhash, outputs } = await materialPack()
  const customPond = pondProject(project)
  const pond = customPond ?? pondProject('examples/pond-hop')!
  const localWorld = !customPond && project !== 'examples/star-run'
  const game = await buildGame(customPond ? 'examples/star-run' : project)
  for (const [path, data] of game.outputs) outputs.set(path, data)
  outputs.set(
    'game.json',
    new TextEncoder().encode(JSON.stringify({ nhash: game.nhash, blocks: './blocks/' }) + '\n'),
  )
  return {
    name: 'worlds-packs',
    config: () => ({
      define: {
        __MATERIALS_NHASH__: JSON.stringify(nhash),
        __LOCAL_GAME__: JSON.stringify(localWorld),
        __POND_GAME__: JSON.stringify(pond.files['game.json'].toString()),
        __GAME_NHASH__: JSON.stringify(game.nhash),
        __GAME_TITLE__: JSON.stringify(localWorld ? game.title : pond.spec.title),
        __GAME_OBJECTIVE__: JSON.stringify(localWorld ? game.objective : pond.spec.objective),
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
