import { fromHex, toHex, type MemoryStore, type Store } from '@hashtree/core'

// An encrypted file is built in a private staging store. Its keys form a
// complete manifest, so retention never needs to decrypt or walk a DAG.
export type LocalRoot = {
  nhash: string
  updatedAt: number
  size?: number
  title?: string
  pinOf?: string
  // Only collect blocks created by this bucket. Pre-existing unindexed
  // blocks may be needed by a legacy root or a cached remote checkpoint.
  managed?: string[]
}

export type RootIndex = Map<string, LocalRoot>
export type StagedFile = { root: LocalRoot; blocks: Map<string, Uint8Array> }

export async function collectBlocks(staged: MemoryStore): Promise<Map<string, Uint8Array>> {
  const keys = staged.keys()
  const data = await staged.getMany(keys)
  return new Map(keys.map((hash, i) => [toHex(hash), data[i]!]))
}

function plan(roots: RootIndex, key: string, file?: StagedFile) {
  const current = roots.get(key)
  const shared = new Set<string>()
  for (const [otherKey, other] of roots) {
    if (otherKey !== key) for (const hash of other.managed ?? []) shared.add(hash)
  }
  const drop = (current?.managed ?? []).filter(hash => !shared.has(hash) && !file?.blocks.has(hash))
  const owned = new Set([...shared, ...(current?.managed ?? [])])
  return { drop, owned }
}

export function readIndex(tx: IDBTransaction): Promise<RootIndex> {
  const store = tx.objectStore('roots')
  return new Promise((resolve, reject) => {
    const keys = store.getAllKeys()
    const rows = store.getAll()
    keys.onerror = () => reject(keys.error)
    rows.onerror = () => reject(rows.error)
    rows.onsuccess = () => resolve(new Map(rows.result.map((r, i) => [keys.result[i] as string, r])))
  })
}

// Both stores participate in the same writer transaction across all tabs.
// A failed write cannot leave a new pointer with missing blocks or remove
// the previous version. Deletion compares the version shown to the user.
export function commitIndexedRoot(db: IDBDatabase, key: string, file?: StagedFile, expected?: string) {
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(['roots', 'blocks'], 'readwrite')
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error ?? Error('Storage update cancelled.'))
    const roots = tx.objectStore('roots')
    const blocks = tx.objectStore('blocks')
    void readIndex(tx).then(index => {
      if (expected !== undefined && index.get(key)?.nhash !== expected) {
        throw Error('This save has changed. Refresh and try again.')
      }
      const { drop, owned } = plan(index, key, file)
      for (const hash of drop) blocks.delete(hash)
      if (!file) {
        roots.delete(key)
        return
      }
      const managed: string[] = []
      let remaining = file.blocks.size
      if (!remaining) throw Error('Cannot retain an empty tree.')
      for (const [hash, bytes] of file.blocks) {
        const check = blocks.getKey(hash)
        check.onsuccess = () => {
          if (check.result === undefined) blocks.add(bytes, hash)
          if (check.result === undefined || owned.has(hash)) managed.push(hash)
          if (--remaining === 0) roots.put({ ...file.root, managed }, key)
        }
      }
    }).catch(err => {
      reject(err)
      tx.abort()
    })
  })
}

export class MemoryRoots {
  readonly index: RootIndex = new Map()
  private pending = Promise.resolve()

  commit(store: Store, key: string, file?: StagedFile, expected?: string) {
    const update = this.pending.then(async () => {
      if (expected !== undefined && this.index.get(key)?.nhash !== expected) throw Error('This save has changed.')
      const { drop, owned } = plan(this.index, key, file)
      if (file) {
        const managed: string[] = []
        for (const [hash, bytes] of file.blocks) {
          if (await store.put(fromHex(hash), bytes) || owned.has(hash)) managed.push(hash)
        }
        this.index.set(key, { ...file.root, managed })
      } else {
        this.index.delete(key)
      }
      for (const hash of drop) await store.delete(fromHex(hash))
    })
    this.pending = update.catch(() => {})
    return update
  }
}
