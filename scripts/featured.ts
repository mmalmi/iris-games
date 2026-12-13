import { HashTree, MemoryStore, toHex } from '@hashtree/core'
import { readFileSync } from 'node:fs'
import { dataProject } from './game-pack.ts'
import { gameQuery, manifestHash } from '../src/haps-address.ts'
import { decode } from 'nostr-tools/nip19'

// Reproduce the two native Haps objects and fail the release if a source edit
// would silently change an already published version. The site also serves
// these exact Hashtree blocks for offline development and mirror outages.
export async function featuredPacks(
  outputs: Map<string, Uint8Array>,
  project?: ReturnType<typeof dataProject>,
) {
  const lock = JSON.parse(readFileSync('games.lock.json', 'utf8'))
  const publisher = decode(lock.publisher as string)
  if (publisher.type !== 'npub') throw Error('Missing games publisher')
  const author = publisher.data
  const store = new MemoryStore()
  const tree = new HashTree({ store })
  async function put(bytes: Uint8Array) {
    const { cid } = await tree.putFile(bytes)
    const hex = toHex(cid.hash)
    outputs.set('blocks/' + hex, (await store.get(cid.hash))!)
    return hex + ':' + toHex(cid.key!)
  }
  async function entry(name: string, engine: string) {
    const local = project?.spec.engine === engine
    const game = local ? project : dataProject('examples/' + name)
    if (!game || game.spec.engine !== engine) throw Error('Invalid game: ' + name)
    const bytes = game.files['game.json']
    const file = { path: 'game.json', cid: await put(bytes), size: bytes.length, executable: false }
    const manifest = await put(Buffer.from(JSON.stringify({ schema: 'haps.files.v1', files: [file] })))
    const pinned = lock.releases[name]
    if (!local && manifest !== pinned.manifest)
      throw Error('Publish and pin the new ' + name + ' manifest before building.')
    const query = local
      ? name === 'pond-hop'
        ? '?pond'
        : '?worlds'
      : gameQuery({ author, name, nhash: manifestHash(manifest) })
    return {
      query,
      manifest,
      version: pinned.version,
      title: game.spec.title,
      objective: game.spec.objective,
    }
  }
  return {
    publisher: lock.publisher,
    author,
    pond: await entry('pond-hop', 'pond-v1'),
    worlds: await entry('iris-worlds', 'worlds-v1'),
  }
}
