import { HashTree, LinkType, MemoryStore, nhashEncode, type DirEntry } from '@hashtree/core'
import { gameLimits } from './game-spec.ts'

export type GameFile = keyof typeof gameLimits
export const gameFiles = (Object.keys(gameLimits) as GameFile[]).sort()

// Both a folder selected in the browser and the CLI export use these exact
// bytes and names. The root identifies the package, including both programs.
export async function gameDirectory(read: (name: GameFile) => Uint8Array | Promise<Uint8Array>) {
  const store = new MemoryStore()
  const tree = new HashTree({ store })
  const entries: DirEntry[] = []
  const options = { unencrypted: true }
  for (const name of gameFiles) {
    const bytes = await read(name)
    if (!bytes.length || bytes.length > gameLimits[name])
      throw Error(name + ' exceeds its size limit after encoding.')
    entries.push({ name, type: LinkType.File, ...(await tree.putFile(bytes, options)) })
  }
  const root = await tree.putDirectory(entries, options)
  return { nhash: nhashEncode(root.cid), store }
}
