import { hashEquals, sha256, toHex } from '@hashtree/core'
import { DEFAULT_GAME_STORAGE_QUOTA_BYTES } from './permissions.ts'

const DB_NAME = 'iris-games-extra-storage'
const BLOBS_STORE = 'blobs'

export interface GameStorageUsage {
  usedBytes: number
  quotaBytes: number
  itemCount: number
}

export interface GameStorageWriteResult {
  hash: Uint8Array
  hashHex: string
  usedBytes: number
  quotaBytes: number
  addedBytes: number
}

export class GameStorageQuotaError extends Error {
  readonly usedBytes: number
  readonly quotaBytes: number
  constructor(usedBytes: number, quotaBytes: number) {
    super('Game extra storage quota exceeded.')
    this.name = 'GameStorageQuotaError'
    this.usedBytes = usedBytes
    this.quotaBytes = quotaBytes
  }
}

type StoredBlobRecord = {
  key: string
  gameId: string
  hashHex: string
  size: number
  bytes: Uint8Array
  updatedAt: number
}

function recordKey(gameId: string, hashHex: string): string {
  return `${gameId}:${hashHex}`
}

function openExtraStorageDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(BLOBS_STORE)) {
        const store = db.createObjectStore(BLOBS_STORE, { keyPath: 'key' })
        store.createIndex('byGame', 'gameId', { unique: false })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

export interface GameExtraStorage {
  readonly quotaBytes: number
  put(gameId: string, bytes: Uint8Array): Promise<GameStorageWriteResult>
  get(gameId: string, hash: Uint8Array): Promise<Uint8Array | null>
  usage(gameId: string): Promise<GameStorageUsage>
  clear(gameId: string): Promise<void>
  listUsage(): Promise<Map<string, GameStorageUsage>>
}

/**
 * In-memory per-game quota storage (used in unit tests and when IndexedDB is unavailable).
 */
export class MemoryGameExtraStorage implements GameExtraStorage {
  readonly quotaBytes: number
  private readonly records = new Map<string, StoredBlobRecord>()

  constructor(quotaBytes = DEFAULT_GAME_STORAGE_QUOTA_BYTES) {
    this.quotaBytes = quotaBytes
  }

  async put(gameId: string, bytes: Uint8Array): Promise<GameStorageWriteResult> {
    if (!gameId || bytes.byteLength === 0) throw Error('Invalid storage write.')
    const copy = new Uint8Array(bytes)
    const hash = await sha256(copy)
    const hashHex = toHex(hash)
    const key = recordKey(gameId, hashHex)
    const existing = this.records.get(key)
    const current = await this.usage(gameId)
    if (existing) {
      existing.updatedAt = Date.now()
      return {
        hash,
        hashHex,
        usedBytes: current.usedBytes,
        quotaBytes: this.quotaBytes,
        addedBytes: 0,
      }
    }
    if (current.usedBytes + copy.byteLength > this.quotaBytes) {
      throw new GameStorageQuotaError(current.usedBytes, this.quotaBytes)
    }
    this.records.set(key, {
      key,
      gameId,
      hashHex,
      size: copy.byteLength,
      bytes: copy,
      updatedAt: Date.now(),
    })
    return {
      hash,
      hashHex,
      usedBytes: current.usedBytes + copy.byteLength,
      quotaBytes: this.quotaBytes,
      addedBytes: copy.byteLength,
    }
  }

  async get(gameId: string, hash: Uint8Array): Promise<Uint8Array | null> {
    const rec = this.records.get(recordKey(gameId, toHex(hash)))
    if (!rec) return null
    if (!hashEquals(await sha256(rec.bytes), hash)) return null
    return new Uint8Array(rec.bytes)
  }

  async usage(gameId: string): Promise<GameStorageUsage> {
    let usedBytes = 0
    let itemCount = 0
    for (const rec of this.records.values()) {
      if (rec.gameId === gameId) {
        usedBytes += rec.size
        itemCount++
      }
    }
    return { usedBytes, quotaBytes: this.quotaBytes, itemCount }
  }

  async clear(gameId: string): Promise<void> {
    for (const [key, rec] of this.records.entries()) {
      if (rec.gameId === gameId) this.records.delete(key)
    }
  }

  async listUsage(): Promise<Map<string, GameStorageUsage>> {
    const out = new Map<string, GameStorageUsage>()
    for (const rec of this.records.values()) {
      const cur = out.get(rec.gameId) ?? { usedBytes: 0, quotaBytes: this.quotaBytes, itemCount: 0 }
      cur.usedBytes += rec.size
      cur.itemCount++
      out.set(rec.gameId, cur)
    }
    return out
  }
}

/**
 * Local-only per-game content-addressed storage backed by IndexedDB with strict quota enforcement.
 */
export class IdbGameExtraStorage implements GameExtraStorage {
  readonly quotaBytes: number
  private dbPromise?: Promise<IDBDatabase>
  private fallback?: MemoryGameExtraStorage

  constructor(quotaBytes = DEFAULT_GAME_STORAGE_QUOTA_BYTES) {
    this.quotaBytes = quotaBytes
  }

  private async db(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === 'undefined') return null
    if (!this.dbPromise) {
      this.dbPromise = openExtraStorageDb().catch(() => {
        this.dbPromise = undefined
        throw Error('IndexedDB unavailable')
      })
    }
    try {
      return await this.dbPromise
    } catch {
      return null
    }
  }

  private mem(): MemoryGameExtraStorage {
    this.fallback ??= new MemoryGameExtraStorage(this.quotaBytes)
    return this.fallback
  }

  async put(gameId: string, bytes: Uint8Array): Promise<GameStorageWriteResult> {
    if (!gameId || bytes.byteLength === 0) throw Error('Invalid storage write.')
    const db = await this.db()
    if (!db) return this.mem().put(gameId, bytes)

    const copy = new Uint8Array(bytes)
    const hash = await sha256(copy)
    const hashHex = toHex(hash)
    const key = recordKey(gameId, hashHex)

    return new Promise((resolve, reject) => {
      const tx = db.transaction(BLOBS_STORE, 'readwrite')
      const store = tx.objectStore(BLOBS_STORE)
      const index = store.index('byGame')
      const allReq = index.getAll(IDBKeyRange.only(gameId))
      allReq.onerror = () => reject(allReq.error)
      allReq.onsuccess = () => {
        const rows = (allReq.result as StoredBlobRecord[]) ?? []
        let usedBytes = 0
        let existing: StoredBlobRecord | undefined
        for (const row of rows) {
          usedBytes += row.size
          if (row.key === key) existing = row
        }
        if (existing) {
          existing.updatedAt = Date.now()
          const putReq = store.put(existing)
          putReq.onerror = () => reject(putReq.error)
          tx.oncomplete = () =>
            resolve({
              hash,
              hashHex,
              usedBytes,
              quotaBytes: this.quotaBytes,
              addedBytes: 0,
            })
          return
        }
        if (usedBytes + copy.byteLength > this.quotaBytes) {
          tx.abort()
          reject(new GameStorageQuotaError(usedBytes, this.quotaBytes))
          return
        }
        const putReq = store.put({
          key,
          gameId,
          hashHex,
          size: copy.byteLength,
          bytes: copy,
          updatedAt: Date.now(),
        } satisfies StoredBlobRecord)
        putReq.onerror = () => reject(putReq.error)
        tx.oncomplete = () =>
          resolve({
            hash,
            hashHex,
            usedBytes: usedBytes + copy.byteLength,
            quotaBytes: this.quotaBytes,
            addedBytes: copy.byteLength,
          })
      }
      tx.onerror = () => reject(tx.error)
    })
  }

  async get(gameId: string, hash: Uint8Array): Promise<Uint8Array | null> {
    const db = await this.db()
    if (!db) return this.mem().get(gameId, hash)
    const key = recordKey(gameId, toHex(hash))
    const rec = await new Promise<StoredBlobRecord | undefined>((resolve, reject) => {
      const tx = db.transaction(BLOBS_STORE, 'readonly')
      const req = tx.objectStore(BLOBS_STORE).get(key)
      req.onsuccess = () => resolve(req.result as StoredBlobRecord | undefined)
      req.onerror = () => reject(req.error)
    })
    if (!rec?.bytes) return null
    const bytes = rec.bytes instanceof Uint8Array ? rec.bytes : new Uint8Array(rec.bytes)
    if (!hashEquals(await sha256(bytes), hash)) return null
    return new Uint8Array(bytes)
  }

  async usage(gameId: string): Promise<GameStorageUsage> {
    const db = await this.db()
    if (!db) return this.mem().usage(gameId)
    const rows = await new Promise<StoredBlobRecord[]>((resolve, reject) => {
      const tx = db.transaction(BLOBS_STORE, 'readonly')
      const req = tx.objectStore(BLOBS_STORE).index('byGame').getAll(IDBKeyRange.only(gameId))
      req.onsuccess = () => resolve((req.result as StoredBlobRecord[]) ?? [])
      req.onerror = () => reject(req.error)
    })
    let usedBytes = 0
    for (const row of rows) usedBytes += row.size
    return { usedBytes, quotaBytes: this.quotaBytes, itemCount: rows.length }
  }

  async clear(gameId: string): Promise<void> {
    const db = await this.db()
    if (!db) return this.mem().clear(gameId)
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(BLOBS_STORE, 'readwrite')
      const store = tx.objectStore(BLOBS_STORE)
      const cursorReq = store.index('byGame').openCursor(IDBKeyRange.only(gameId))
      cursorReq.onerror = () => reject(cursorReq.error)
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result
        if (cursor) {
          cursor.delete()
          cursor.continue()
        }
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  }

  async listUsage(): Promise<Map<string, GameStorageUsage>> {
    const db = await this.db()
    if (!db) return this.mem().listUsage()
    const rows = await new Promise<StoredBlobRecord[]>((resolve, reject) => {
      const tx = db.transaction(BLOBS_STORE, 'readonly')
      const req = tx.objectStore(BLOBS_STORE).getAll()
      req.onsuccess = () => resolve((req.result as StoredBlobRecord[]) ?? [])
      req.onerror = () => reject(req.error)
    })
    const out = new Map<string, GameStorageUsage>()
    for (const row of rows) {
      const cur = out.get(row.gameId) ?? { usedBytes: 0, quotaBytes: this.quotaBytes, itemCount: 0 }
      cur.usedBytes += row.size
      cur.itemCount++
      out.set(row.gameId, cur)
    }
    return out
  }
}

let sharedExtraStorage: IdbGameExtraStorage | undefined

export function getSharedGameExtraStorage(): IdbGameExtraStorage {
  sharedExtraStorage ??= new IdbGameExtraStorage()
  return sharedExtraStorage
}
