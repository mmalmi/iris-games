import { originalGame } from '../src/legacy-game.ts'
import {
  HashTree,
  LinkType,
  MemoryStore,
  fromHex,
  nhashEncode,
  sha256,
  toHex,
  type DirEntry,
} from '@hashtree/core'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Plugin } from 'vite'
import { featuredPacks } from './featured.ts'
import { buildGame, dataProject, sandboxProject } from './game-pack.ts'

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
  const graphMeta = JSON.parse(readFileSync('node_modules/nostr-social-graph/data/socialGraph.json', 'utf8')) as {
    sha256: string
  }
  const graphBytes = readFileSync('node_modules/nostr-social-graph/data/socialGraph.bin')
  if (toHex(await sha256(graphBytes)) !== graphMeta.sha256)
    throw Error('Check pinned nostr-social-graph snapshot integrity.')
  const engine = readFileSync('public/physics.wasm')
  const { cid } = await new HashTree({ store: new MemoryStore() }).putFile(engine)
  const hostPhysics = { hash: toHex(await sha256(engine)), root: nhashEncode(cid), size: engine.byteLength }
  outputs.set('blocks/' + hostPhysics.hash, engine)
  const custom = dataProject(project)
  const sandbox = custom ? undefined : sandboxProject(project)
  const shelf = await featuredPacks(outputs, custom)
  const localWorld = !custom && !sandbox && project !== 'examples/star-run'
  const game = await buildGame(custom || sandbox ? 'examples/star-run' : project)
  for (const [path, data] of game.outputs) outputs.set(path, data)
  if (sandbox) {
    for (const [name, bytes] of Object.entries(sandbox.files)) outputs.set('sandbox/' + name, bytes)
  }
  if (!localWorld) {
    // Preserve the original share link without bundling its superseded engine.
    const store = new MemoryStore()
    const entries = await Promise.all(
      Object.entries(game.files).map(async ([name, bytes]) => {
        const legacy = name === 'physics.wasm'
        return {
          type: LinkType.File,
          name,
          cid: { hash: legacy ? fromHex(originalGame.physics.hash) : await sha256(bytes) },
          size: legacy ? originalGame.physics.size : bytes.length,
        }
      }),
    )
    const { cid } = await new HashTree({ store }).putDirectory(entries, { unencrypted: true })
    if (nhashEncode(cid) !== originalGame.nhash) throw Error('The original Star Run link would change.')
    outputs.set('blocks/' + toHex(cid.hash), (await store.get(cid.hash))!)
  }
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
        __HOST_PHYSICS__: JSON.stringify(hostPhysics),
        __SHELF__: JSON.stringify(shelf),
        __SOCIAL_GRAPH_SHA256__: JSON.stringify(graphMeta.sha256),
        __DEV_GAME__: JSON.stringify(
          sandbox
            ? '?sandbox'
            : custom?.spec.engine === 'worlds-v1'
              ? '?worlds'
              : custom
                ? '?pond'
                : '#game=' + game.nhash,
        ),
        __GAME_NHASH__: JSON.stringify(game.nhash),
        __GAME_TITLE__: JSON.stringify(localWorld ? game.title : shelf.pond.title),
        __GAME_OBJECTIVE__: JSON.stringify(localWorld ? game.objective : shelf.pond.objective),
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
