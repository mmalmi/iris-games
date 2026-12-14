import { hashEquals, sha256, toHex, type Hash, type Store } from '@hashtree/core'

export const MAX_CACHE_BLOCK_BYTES = 2 * 1024 * 1024 + 64
export const DEFAULT_RAM_CACHE_BYTES = 16 * 1024 * 1024
export const DEFAULT_IDB_CACHE_BYTES = 48 * 1024 * 1024
export const P2P_BLOCK_DB_NAME = 'iris-games-p2p-blocks'
const BLOCKS_STORE = 'blocks'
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
  size: number
  lastAccess: number
}

function openCacheDb(dbName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(BLOCKS_STORE)) {
        const store = db.createObjectStore(BLOCKS_STORE, { keyPath: 'hash' })
        store.createIndex(ACCESS_INDEX, 'lastAccess', { unique: false })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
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
  private idbBytesEstimate = 0
  private idbCountEstimate = 0
  private idbScanned = false
  private idbWriteChain: Promise<void> = Promise.resolve()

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
    return (this.idbPromise ??= openCacheDb(this.dbName).catch(() => null))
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

  private async ensureIdbStats(db: IDBDatabase): Promise<void> {
    if (this.idbScanned) return
    this.idbScanned = true
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(BLOCKS_STORE, 'readonly')
        const store = tx.objectStore(BLOCKS_STORE)
        let bytes = 0
        let count = 0
        const req = store.openCursor()
        req.onsuccess = () => {
          const cursor = req.result
          if (!cursor) return
          const row = cursor.value as Partial<StoredRow>
          const sz = typeof row?.size === 'number' && row.size > 0 ? row.size : (row?.data?.byteLength ?? 0)
          bytes += sz
          count += 1
          cursor.continue()
        }
        tx.oncomplete = () => {
          this.idbBytesEstimate = bytes
          this.idbCountEstimate = count
          resolve()
        }
        tx.onerror = () => resolve()
      } catch {
        resolve()
      }
    })
  }

  private async evictIdbIfNeeded(db: IDBDatabase): Promise<void> {
    if (this.idbBytesEstimate <= this.maxIdbBytes) return
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(BLOCKS_STORE, 'readwrite')
        const index = tx.objectStore(BLOCKS_STORE).index(ACCESS_INDEX)
        const req = index.openCursor()
        req.onsuccess = () => {
          const cursor = req.result
          if (!cursor || this.idbBytesEstimate <= this.maxIdbBytes) return
          const row = cursor.value as Partial<StoredRow>
          const sz = typeof row?.size === 'number' && row.size > 0 ? row.size : (row?.data?.byteLength ?? 0)
          cursor.delete()
          this.idbBytesEstimate = Math.max(0, this.idbBytesEstimate - sz)
          this.idbCountEstimate = Math.max(0, this.idbCountEstimate - 1)
          cursor.continue()
        }
        tx.oncomplete = () => resolve()
        tx.onerror = () => resolve()
      } catch {
        resolve()
      }
    })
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

    let inserted = false
    const op = this.idbWriteChain.then(async () => {
      await this.ensureIdbStats(db)
      const now = Date.now()
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(BLOCKS_STORE, 'readwrite')
          const store = tx.objectStore(BLOCKS_STORE)
          const getReq = store.get(key)
          getReq.onsuccess = () => {
            const existing = getReq.result as StoredRow | undefined
            if (existing) {
              if (now - existing.lastAccess > 30_000) {
                store.put({ ...existing, lastAccess: now })
              }
            } else {
              inserted = true
              const row: StoredRow = { hash: key, data: copy, size: copy.byteLength, lastAccess: now }
              store.put(row)
              this.idbBytesEstimate += copy.byteLength
              this.idbCountEstimate += 1
            }
          }
          tx.oncomplete = () => resolve()
          tx.onerror = () => resolve()
        } catch {
          resolve()
        }
      })
      if (this.idbBytesEstimate > this.maxIdbBytes) {
        await this.evictIdbIfNeeded(db)
      }
    })
    this.idbWriteChain = op.catch(() => {})
    await op
    return inserted || !hadRam
  }

  async get(hash: Hash): Promise<Uint8Array | null> {
    const key = toHex(hash)
    const ramHit = this.getRam(key)
    if (ramHit) return ramHit

    const db = await this.getDb()
    if (!db) return null

    const row = await new Promise<StoredRow | null>((resolve) => {
      try {
        const tx = db.transaction(BLOCKS_STORE, 'readonly')
        const req = tx.objectStore(BLOCKS_STORE).get(key)
        req.onsuccess = () => {
          const value = req.result as StoredRow | undefined
          if (value && value.data instanceof Uint8Array) resolve(value)
          else resolve(null)
        }
        req.onerror = () => resolve(null)
      } catch {
        resolve(null)
      }
    })
    if (!row) return null

    if (
      row.data.byteLength <= 0 ||
      row.data.byteLength > this.maxBlockBytes ||
      !hashEquals(await sha256(row.data), hash)
    ) {
      void this.delete(hash)
      return null
    }

    const clean = copyCompact(row.data)
    this.putRam(key, clean)

    // Lazily bump lastAccess in IDB (throttled to avoid write amplification on hot blocks).
    const now = Date.now()
    if (now - row.lastAccess > 60_000) {
      const touch = this.idbWriteChain.then(
        () =>
          new Promise<void>((resolve) => {
            try {
              const tx = db.transaction(BLOCKS_STORE, 'readwrite')
              tx.objectStore(BLOCKS_STORE).put({ ...row, lastAccess: now })
              tx.oncomplete = () => resolve()
              tx.onerror = () => resolve()
            } catch {
              resolve()
            }
          }),
      )
      this.idbWriteChain = touch.catch(() => {})
    }
    return clean.slice()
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
    const op = this.idbWriteChain.then(async () => {
      await this.ensureIdbStats(db)
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(BLOCKS_STORE, 'readwrite')
          const store = tx.objectStore(BLOCKS_STORE)
          const getReq = store.get(key)
          getReq.onsuccess = () => {
            const existing = getReq.result as StoredRow | undefined
            if (existing) {
              existed = true
              store.delete(key)
              this.idbBytesEstimate = Math.max(0, this.idbBytesEstimate - existing.size)
              this.idbCountEstimate = Math.max(0, this.idbCountEstimate - 1)
            }
          }
          tx.oncomplete = () => resolve()
          tx.onerror = () => resolve()
        } catch {
          resolve()
        }
      })
    })
    this.idbWriteChain = op.catch(() => {})
    await op
    return hadRam || existed
  }

  async clear(): Promise<void> {
    this.ram.clear()
    this.ramBytes = 0
    const db = await this.getDb()
    if (!db) return
    const op = this.idbWriteChain.then(
      () =>
        new Promise<void>((resolve) => {
          try {
            const tx = db.transaction(BLOCKS_STORE, 'readwrite')
            tx.objectStore(BLOCKS_STORE).clear()
            tx.oncomplete = () => {
              this.idbBytesEstimate = 0
              this.idbCountEstimate = 0
              this.idbScanned = true
              resolve()
            }
            tx.onerror = () => resolve()
          } catch {
            resolve()
          }
        }),
    )
    this.idbWriteChain = op.catch(() => {})
    await op
  }

  async stats(): Promise<BlockCacheStats> {
    const db = await this.getDb()
    if (db) await this.ensureIdbStats(db)
    return {
      ramBytes: this.ramBytes,
      ramCount: this.ram.size,
      idbBytes: this.idbBytesEstimate,
      idbCount: this.idbCountEstimate,
      maxRamBytes: this.maxRamBytes,
      maxIdbBytes: this.maxIdbBytes,
    }
  }

  close(): void {
    this.ram.clear()
    this.ramBytes = 0
    const p = this.idbPromise
    this.idbPromise = undefined
    this.idbScanned = false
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
