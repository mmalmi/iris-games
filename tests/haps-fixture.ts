import { HashTree, LinkType, MemoryStore, nhashEncode, toHex, type DirEntry } from '@hashtree/core'
import { hapsBlockPath } from '../src/haps-files.ts'

export const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
export const event = (value: unknown) => ({ kind: 30078, content: JSON.stringify(value) })
const defaultSpec: {
  name: string
  version: string
  target: string
  commands: Record<string, string>
  source?: { git: string; rev: string }
} = { name: 'game', version: '1.0.0', target: 'iris-game-v1', commands: {} }

export async function catalog(
  files: Record<string, Uint8Array> = {
    'game.json': json({ engine: 'wasm-v1', title: 'Test', objective: 'Test.' }),
    'game.wasm': new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
  },
  specOverride?: Partial<typeof defaultSpec>,
) {
  const spec = { ...defaultSpec, ...specOverride }
  const store = new MemoryStore()
  const tree = new HashTree({ store })
  const blocks = new Map<string, Uint8Array>()
  async function put(bytes: Uint8Array) {
    const { cid } = await tree.putFile(bytes)
    const hex = toHex(cid.hash)
    const path = 'blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4)
    blocks.set(path, (await store.get(cid.hash))!)
    return hex + ':' + toHex(cid.key!)
  }
  const entries = await Promise.all(
    Object.entries(files).map(async ([path, data]) => ({
      path,
      cid: await put(data),
      size: data.length,
      executable: false,
    })),
  )
  const manifest = await put(json({ schema: 'haps.files.v1', files: entries }))
  const release = { schema: 'haps.release.v1', package: spec, manifest }
  const cid = await put(json(event(release)))
  async function folder(releases = [cid]) {
    const root = await put(json({ releases }))
    const index = json(event({ schema: 'haps.catalog.v1', sequence: 1, root }))
    blocks.set('catalog.json', index)
    return [...blocks].map(([path, data]) =>
      Object.assign(new File([new Uint8Array(data)], path.split('/').pop()!), {
        webkitRelativePath: 'catalog/' + path,
      }),
    )
  }
  const read = async (hash: Uint8Array) => blocks.get(hapsBlockPath(hash))!
  return { blocks, entries, release, cid, put, folder, read }
}

// htree add wraps the Haps blobs in a second, encrypted file tree.
export async function upload(blocks: Map<string, Uint8Array>) {
  const store = new MemoryStore()
  const tree = new HashTree({ store })
  const dirs = new Map<string, DirEntry[]>()
  function add(path: string, entry: Omit<DirEntry, 'name'>) {
    const parts = path.split('/')
    const name = parts.pop()!
    const parent = parts.join('/')
    if (!dirs.has(parent)) dirs.set(parent, [])
    dirs.get(parent)!.push({ ...entry, name })
  }
  for (const [path, data] of blocks) add(path, { ...(await tree.putFile(data)), type: LinkType.Blob })
  for (const [path, links] of dirs) {
    const result = await tree.putDirectory(links)
    if (!path) return { payload: 'htree://' + nhashEncode(result.cid), store }
    add(path, { ...result, type: LinkType.Dir })
  }
  throw Error('Missing fixture root')
}
