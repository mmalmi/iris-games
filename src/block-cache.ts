import { hashEquals, sha256, toHex, type Hash, type Store } from '@hashtree/core'

export const MAX_CACHE_BLOCK_BYTES = 2 * 1024 * 1024 + 64
export const DEFAULT_RAM_CACHE_BYTES = 16 * 1024 * 1024
export const DEFAULT_IDB_CACHE_BYTES = 1024 ** 3
export const P2P_BLOCK_DB_NAME = 'iris-games-p2p-blocks'
const BLOCKS_STORE = 'blocks'
const METADATA = 'metadata'
const TOTALS = 'totals'
const ACCESS_INDEX = 'lastAccess'

export interface BlockCacheStats {
  ramBytes: number
  ramCount: number
  idbBytes: number
  idbCount: number
  maxRamBytes: number
  maxIdbBytes: number
}

export interface BoundedBlockStoreOptions {
  dbName?: string
  maxBlockBytes?: number
  maxRamBytes?: number
  maxIdbBytes?: number
  useIndexedDb?: boolean
}

interface StoredRow {
  hash: string
  data: Uint8Array
}

interface CacheEntry {
  hash: string
  size: number
  lastAccess: number
}

// Totals share the metadata store, but have no lastAccess so the LRU skips them.
function emptyTotals() {
  return { hash: TOTALS, bytes: 0, count: 0 }
}

function openCacheDb(dbName: string, onClose?: () => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, 2)
    let blocked = false
    req.onblocked = () => {
      blocked = true
      reject(new Error('Cache upgrade blocked'))
    }
    req.onupgradeneeded = () => {
      const db = req.result
      const meta = db.createObjectStore(METADATA, { keyPath: 'hash' })
      meta.createIndex(ACCESS_INDEX, 'lastAccess')
      if (!db.objectStoreNames.contains(BLOCKS_STORE)) {
        db.createObjectStore(BLOCKS_STORE, { keyPath: 'hash' })
        return
      }
      // Index the old 48 MiB cache once, preserving already downloaded blocks.
      const blocks = req.transaction!.objectStore(BLOCKS_STORE)
      if (blocks.indexNames.contains(ACCESS_INDEX)) blocks.deleteIndex(ACCESS_INDEX)
      const totals = emptyTotals()
      const scan = blocks.openCursor()
      scan.onsuccess = () => {
        const cursor = scan.result
        if (!cursor) {
          meta.put(totals)
          return
        }
        const row = cursor.value as StoredRow & CacheEntry
        if (row.data instanceof Uint8Array && row.data.length > 0) {
          meta.put({ hash: row.hash, size: row.data.byteLength, lastAccess: row.lastAccess || 0 })
          totals.bytes += row.data.byteLength
          totals.count++
        } else {
          cursor.delete()
        }
        cursor.continue()
      }
    }
    req.onsuccess = () => {
      const db = req.result
      db.onversionchange = () => {
        onClose?.()
        db.close()
      }
      db.onclose = () => onClose?.()
      if (blocked) db.close()
      else resolve(db)
    }
    req.onerror = () => reject(req.error)
  })
}

// Serialize accounting and eviction across tabs. Aborted transactions (e.g.
// quota exhaustion) leave both the old blocks and their metadata intact.
function writeCache(db: IDBDatabase, write: (blocks: IDBObjectStore, meta: IDBObjectStore) => void) {
  return new Promise<boolean>((resolve) => {
    try {
      const tx = db.transaction([BLOCKS_STORE, METADATA], 'readwrite')
      tx.oncomplete = () => resolve(true)
      tx.onabort = () => resolve(false)
      write(tx.objectStore(BLOCKS_STORE), tx.objectStore(METADATA))
    } catch {
      resolve(false)
    }
  })
}

function copyCompact(bytes: Uint8Array): Uint8Array {
  return bytes.buffer.byteLength > bytes.byteLength * 2 ? new Uint8Array(bytes) : bytes.slice()
}

/**
 * Bounded, SHA-256-verified RAM + IndexedDB LRU Hashtree block cache.
 * Stored in its own database separate from user saves so LRU eviction never removes saves.
 */
export class BoundedBlockStore implements Store {
  readonly maxBlockBytes: number
  readonly maxRamBytes: number
  readonly maxIdbBytes: number
  private readonly dbName: string
  private readonly useIndexedDb: boolean
  private readonly ram = new Map<string, Uint8Array>()
  private ramBytes = 0
  private idbPromise?: Promise<IDBDatabase | null>
  constructor(options: BoundedBlockStoreOptions = {}) {
    this.dbName = options.dbName ?? P2P_BLOCK_DB_NAME
    this.maxBlockBytes = options.maxBlockBytes ?? MAX_CACHE_BLOCK_BYTES
    this.maxRamBytes = options.maxRamBytes ?? DEFAULT_RAM_CACHE_BYTES
    this.maxIdbBytes = options.maxIdbBytes ?? DEFAULT_IDB_CACHE_BYTES
    this.useIndexedDb =
      options.useIndexedDb !== false &&
      typeof indexedDB !== 'undefined' &&
      this.maxIdbBytes > 0
  }

  private getDb(): Promise<IDBDatabase | null> {
    if (!this.useIndexedDb) return Promise.resolve(null)
    if (!this.idbPromise) {
      const promise = openCacheDb(this.dbName, () => {
        if (this.idbPromise === promise) this.idbPromise = undefined
      }).catch(() => {
        if (this.idbPromise === promise) this.idbPromise = undefined
        return null
      })
      this.idbPromise = promise
    }
    return this.idbPromise
  }

  private getRam(key: string): Uint8Array | null {
    const hit = this.ram.get(key)
    if (!hit) return null
    this.ram.delete(key)
    this.ram.set(key, hit)
    return hit.slice()
  }

  private putRam(key: string, data: Uint8Array): void {
    if (data.byteLength <= 0 || data.byteLength > this.maxBlockBytes || data.byteLength > this.maxRamBytes) {
      return
    }
    const existing = this.ram.get(key)
    if (existing) {
      this.ram.delete(key)
      this.ram.set(key, existing)
      return
    }
    const copy = copyCompact(data)
    while (this.ramBytes + copy.byteLength > this.maxRamBytes && this.ram.size > 0) {
      const oldestKey = this.ram.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.ram.get(oldestKey)!
      this.ram.delete(oldestKey)
      this.ramBytes -= oldest.byteLength
    }
    this.ram.set(key, copy)
    this.ramBytes += copy.byteLength
  }

  private deleteRam(key: string): boolean {
    const existing = this.ram.get(key)
    if (!existing) return false
    this.ram.delete(key)
    this.ramBytes -= existing.byteLength
    return true
  }

  async put(hash: Hash, data: Uint8Array): Promise<boolean> {
    if (!data || data.byteLength <= 0 || data.byteLength > this.maxBlockBytes) return false
    if (!hashEquals(await sha256(data), hash)) return false
    return this.putVerified(hash, data)
  }

  /** Fast path when the caller has already verified sha256(data) === hash. */
  async putVerified(hash: Hash, data: Uint8Array): Promise<boolean> {
    if (!data || data.byteLength <= 0 || data.byteLength > this.maxBlockBytes) return false
    const key = toHex(hash)
    const hadRam = this.ram.has(key)
    const copy = copyCompact(data)
    this.putRam(key, copy)

    const db = await this.getDb()
    if (!db) return !hadRam

    if (copy.byteLength > this.maxIdbBytes) return !hadRam
    let inserted = false
    const saved = await writeCache(db, (blocks, meta) => {
      const lookup = meta.get(key)
      const usage = meta.get(TOTALS)
      usage.onsuccess = () => {
        const now = Date.now()
        const existing = lookup.result as CacheEntry | undefined
        if (existing) {
          if (now - existing.lastAccess > 60_000) meta.put({ ...existing, lastAccess: now })
          return
        }
        const totals = usage.result ?? emptyTotals()
        const insert = () => {
          blocks.put({ hash: key, data: copy })
          meta.put({ hash: key, size: copy.byteLength, lastAccess: now })
          totals.bytes += copy.byteLength
          totals.count++
          meta.put(totals)
          inserted = true
        }
        if (totals.bytes + copy.byteLength <= this.maxIdbBytes) return insert()
        const oldest = meta.index(ACCESS_INDEX).openCursor()
        oldest.onsuccess = () => {
          const cursor = oldest.result
          if (!cursor || totals.bytes + copy.byteLength <= this.maxIdbBytes) return insert()
          const entry = cursor.value as CacheEntry
          blocks.delete(entry.hash)
          cursor.delete()
          totals.bytes -= entry.size
          totals.count--
          cursor.continue()
        }
      }
    })
    return (saved && inserted) || !hadRam
  }

  async get(hash: Hash): Promise<Uint8Array | null> {
    const key = toHex(hash)
    const ramHit = this.getRam(key)
    if (ramHit) return ramHit

    const db = await this.getDb()
    if (!db) return null

    const { row, entry } = await new Promise<{ row?: StoredRow, entry?: CacheEntry }>((resolve) => {
      try {
        const tx = db.transaction([BLOCKS_STORE, METADATA], 'readonly')
        const data = tx.objectStore(BLOCKS_STORE).get(key)
        const info = tx.objectStore(METADATA).get(key)
        tx.oncomplete = () => resolve({ row: data.result, entry: info.result })
        tx.onabort = () => resolve({})
      } catch {
        resolve({})
      }
    })
    if (!row) return null

    if (
      !(row.data instanceof Uint8Array) ||
      row.data.byteLength <= 0 ||
      row.data.byteLength > this.maxBlockBytes ||
      !hashEquals(await sha256(row.data), hash)
    ) {
      void this.delete(hash)
      return null
    }

    this.putRam(key, row.data)

    // Touch metadata only. Never resurrect a block cleared by a concurrent tab.
    const now = Date.now()
    if (entry && now - entry.lastAccess > 60_000) {
      void writeCache(db, (_, meta) => {
        const current = meta.get(key)
        current.onsuccess = () => {
          if (current.result?.lastAccess === entry.lastAccess) meta.put({ ...entry, lastAccess: now })
        }
      })
    }
    return row.data
  }

  async has(hash: Hash): Promise<boolean> {
    const key = toHex(hash)
    if (this.ram.has(key)) return true
    const db = await this.getDb()
    if (!db) return false
    return new Promise<boolean>((resolve) => {
      try {
        const tx = db.transaction(BLOCKS_STORE, 'readonly')
        const req = tx.objectStore(BLOCKS_STORE).getKey(key)
        req.onsuccess = () => resolve(req.result !== undefined)
        req.onerror = () => resolve(false)
      } catch {
        resolve(false)
      }
    })
  }

  async delete(hash: Hash): Promise<boolean> {
    const key = toHex(hash)
    const hadRam = this.deleteRam(key)
    const db = await this.getDb()
    if (!db) return hadRam
    let existed = false
    const deleted = await writeCache(db, (blocks, meta) => {
      const lookup = meta.get(key)
      const usage = meta.get(TOTALS)
      usage.onsuccess = () => {
        if (!lookup.result) return
        const totals = usage.result ?? emptyTotals()
        totals.bytes -= lookup.result.size
        totals.count--
        meta.put(totals)
        meta.delete(key)
        blocks.delete(key)
        existed = true
      }
    })
    return hadRam || (deleted && existed)
  }

  async clear(): Promise<void> {
    this.ram.clear()
    this.ramBytes = 0
    const db = await this.getDb()
    if (db) await writeCache(db, (blocks, meta) => {
      blocks.clear()
      meta.clear()
    })
  }

  async stats(): Promise<BlockCacheStats> {
    const db = await this.getDb()
    const totals = await new Promise<ReturnType<typeof emptyTotals>>((resolve) => {
      if (!db) return resolve(emptyTotals())
      try {
        const req = db.transaction(METADATA).objectStore(METADATA).get(TOTALS)
        req.onsuccess = () => resolve(req.result ?? emptyTotals())
        req.onerror = () => resolve(emptyTotals())
      } catch {
        resolve(emptyTotals())
      }
    })
    return {
      ramBytes: this.ramBytes,
      ramCount: this.ram.size,
      idbBytes: totals.bytes,
      idbCount: totals.count,
      maxRamBytes: this.maxRamBytes,
      maxIdbBytes: this.maxIdbBytes,
    }
  }

  close(): void {
    this.ram.clear()
    this.ramBytes = 0
    const p = this.idbPromise
    this.idbPromise = undefined
    if (p) {
      void p.then((db) => db?.close()).catch(() => {})
    }
  }
}

let sharedStore: BoundedBlockStore | undefined

export function getSharedBlockCache(): BoundedBlockStore {
  return (sharedStore ??= new BoundedBlockStore())
}

export function resetSharedBlockCacheForTests(store?: BoundedBlockStore): void {
  sharedStore?.close()
  sharedStore = store
}
