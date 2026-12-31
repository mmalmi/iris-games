import { fromHex, hashEquals, sha256, toHex } from '@hashtree/core'
import { DEFAULT_GAME_STORAGE_QUOTA_BYTES } from './permissions.ts'

const DB_NAME = 'iris-games-extra-storage'
const BLOBS_STORE = 'blobs'
const BUCKETS = 'buckets'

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

type Bucket = {
  sizes: Map<string, number>
  roots: Map<string, string[]>
  usedBytes: number
}

function emptyBucket(): Bucket {
  return { sizes: new Map(), roots: new Map(), usedBytes: 0 }
}

function openExtraStorageDb(onClose?: () => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 2)
    req.onupgradeneeded = () => {
      const db = req.result
      const buckets = db.createObjectStore(BUCKETS)
      if (!db.objectStoreNames.contains(BLOBS_STORE)) {
        const store = db.createObjectStore(BLOBS_STORE, { keyPath: 'key' })
        store.createIndex('byGame', 'gameId', { unique: false })
        return
      }
      // Build the small size index once. V1 standalone writes stay intact.
      const all = new Map<string, Bucket>()
      const scan = req.transaction!.objectStore(BLOBS_STORE).openCursor()
      scan.onsuccess = () => {
        const cursor = scan.result
        if (!cursor) {
          for (const [game, bucket] of all) buckets.put(bucket, game)
          return
        }
        const { gameId, hashHex, size } = cursor.value as StoredBlobRecord
        const bucket = all.get(gameId) ?? emptyBucket()
        bucket.sizes.set(hashHex, size)
        bucket.usedBytes += size
        all.set(gameId, bucket)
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
      resolve(db)
    }
    req.onblocked = () => reject(Error('Close older Iris Games tabs and try again.'))
    req.onerror = () => reject(req.error)
  })
}

export const MAX_ROOT_BLOCKS = 4096
export const MAX_ROOT_NAMES = 128
export const MAX_ROOT_REFERENCES = 16384

export function validRootName(name: string) {
  return /^[A-Za-z0-9._-]{1,64}$/.test(name)
}

type Changes = { put: (row: StoredBlobRecord) => void; remove: (key: string) => void }
type Edit<T> = (bucket: Bucket, changes: Changes) => T

export abstract class GameExtraStorage {
  readonly quotaBytes: number
  constructor(quotaBytes = DEFAULT_GAME_STORAGE_QUOTA_BYTES) {
    this.quotaBytes = quotaBytes
  }

  protected abstract edit<T>(gameId: string, update: Edit<T>): Promise<T>
  protected abstract read(key: string): Promise<StoredBlobRecord | undefined>
  protected abstract index(gameId?: string): Promise<Map<string, Bucket>>

  async put(gameId: string, bytes: Uint8Array): Promise<GameStorageWriteResult> {
    if (!gameId || !bytes.byteLength) throw Error('Invalid storage write.')
    const copy = new Uint8Array(bytes)
    const hash = await sha256(copy)
    const hashHex = toHex(hash)
    return this.edit(gameId, (bucket, changes) => {
      const addedBytes = bucket.sizes.has(hashHex) ? 0 : copy.length
      if (bucket.usedBytes + addedBytes > this.quotaBytes) {
        throw new GameStorageQuotaError(bucket.usedBytes, this.quotaBytes)
      }
      if (addedBytes) {
        changes.put({
          key: recordKey(gameId, hashHex), gameId, hashHex, bytes: copy, size: copy.length, updatedAt: Date.now(),
        })
        bucket.sizes.set(hashHex, addedBytes)
        bucket.usedBytes += addedBytes
      }
      return { hash, hashHex, addedBytes, usedBytes: bucket.usedBytes, quotaBytes: this.quotaBytes }
    })
  }

  async get(gameId: string, hash: Uint8Array) {
    const rec = await this.read(recordKey(gameId, toHex(hash)))
    if (!rec || !hashEquals(await sha256(rec.bytes), hash)) return null
    return new Uint8Array(rec.bytes)
  }

  async resolve(gameId: string, name: string) {
    const root = (await this.index(gameId)).get(gameId)?.roots.get(name)
    return root ? fromHex(root[0]) : null
  }

  // The host treats the manifest as opaque hashes. A game supplies the full
  // dependency set for each root, including encrypted child blocks.
  async retain(gameId: string, name: string, hashes: Uint8Array[]) {
    if (!hashes.length || hashes.length > MAX_ROOT_BLOCKS || hashes.some(h => h.length !== 32)) {
      throw Error('Invalid manifest.')
    }
    return this.replace(gameId, name, [...new Set(hashes.map(h => toHex(h)))])
  }

  async release(gameId: string, name: string) {
    return this.replace(gameId, name)
  }

  private replace(gameId: string, name: string, next?: string[]) {
    if (!gameId || !validRootName(name)) throw Error('Invalid root name.')
    return this.edit(gameId, (bucket, changes) => {
      const previous = bucket.roots.get(name)
      if (next ? next.some(h => !bucket.sizes.has(h)) : !previous) return false
      const keep = new Set(next)
      let count = next?.length ?? 0
      for (const [other, hashes] of bucket.roots) {
        if (other === name) continue
        count += hashes.length
        for (const hash of hashes) keep.add(hash)
      }
      if (count > MAX_ROOT_REFERENCES || (next && !previous && bucket.roots.size >= MAX_ROOT_NAMES)) {
        throw new GameStorageQuotaError(bucket.usedBytes, this.quotaBytes)
      }
      if (next) bucket.roots.set(name, next)
      else bucket.roots.delete(name)
      // Only a previously claimed block can become garbage. Loose writes,
      // including uploads still being staged, must survive unrelated edits.
      for (const hash of previous ?? []) {
        if (keep.has(hash)) continue
        bucket.usedBytes -= bucket.sizes.get(hash)!
        bucket.sizes.delete(hash)
        changes.remove(recordKey(gameId, hash))
      }
      return true
    })
  }

  private stats(bucket: Bucket): GameStorageUsage {
    return { usedBytes: bucket.usedBytes, quotaBytes: this.quotaBytes, itemCount: bucket.sizes.size }
  }

  async usage(gameId: string) {
    return this.stats((await this.index(gameId)).get(gameId) ?? emptyBucket())
  }

  async listUsage() {
    const result = new Map<string, GameStorageUsage>()
    for (const [game, bucket] of await this.index()) result.set(game, this.stats(bucket))
    return result
  }

  async clear(gameId: string) {
    await this.edit(gameId, (bucket, changes) => {
      for (const hash of bucket.sizes.keys()) changes.remove(recordKey(gameId, hash))
      bucket.sizes.clear()
      bucket.roots.clear()
      bucket.usedBytes = 0
    })
  }
}

export class MemoryGameExtraStorage extends GameExtraStorage {
  private readonly records = new Map<string, StoredBlobRecord>()
  private readonly buckets = new Map<string, Bucket>()

  protected async edit<T>(gameId: string, update: Edit<T>) {
    const bucket = this.buckets.get(gameId) ?? emptyBucket()
    const result = update(bucket, {
      put: row => this.records.set(row.key, row),
      remove: key => this.records.delete(key),
    })
    if (bucket.sizes.size) this.buckets.set(gameId, bucket)
    else this.buckets.delete(gameId)
    return result
  }

  protected async read(key: string) { return this.records.get(key) }
  protected async index() { return this.buckets }
}

export class IdbGameExtraStorage extends GameExtraStorage {
  private dbPromise?: Promise<IDBDatabase>

  private db() {
    if (!this.dbPromise) {
      const promise = openExtraStorageDb(() => {
        if (this.dbPromise === promise) this.dbPromise = undefined
      }).catch(err => {
        if (this.dbPromise === promise) this.dbPromise = undefined
        throw err
      })
      this.dbPromise = promise
    }
    return this.dbPromise
  }

  protected async edit<T>(gameId: string, update: Edit<T>) {
    const db = await this.db()
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction([BLOBS_STORE, BUCKETS], 'readwrite')
      const blobs = tx.objectStore(BLOBS_STORE)
      const buckets = tx.objectStore(BUCKETS)
      const request = buckets.get(gameId)
      let result: T
      tx.oncomplete = () => resolve(result)
      tx.onabort = () => reject(tx.error ?? Error('Storage update cancelled.'))
      request.onsuccess = () => {
        const bucket = (request.result as Bucket | undefined) ?? emptyBucket()
        try {
          result = update(bucket, { put: row => blobs.put(row), remove: key => blobs.delete(key) })
          if (bucket.sizes.size) buckets.put(bucket, gameId)
          else buckets.delete(gameId)
        } catch (error) {
          tx.abort()
          reject(error)
        }
      }
    })
  }

  protected async read(key: string) {
    const db = await this.db()
    return new Promise<StoredBlobRecord | undefined>((resolve, reject) => {
      const req = db.transaction(BLOBS_STORE).objectStore(BLOBS_STORE).get(key)
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
  }

  protected async index(gameId?: string) {
    const db = await this.db()
    return new Promise<Map<string, Bucket>>((resolve, reject) => {
      const tx = db.transaction(BUCKETS)
      const req = tx.objectStore(BUCKETS).openCursor(gameId)
      const result = new Map<string, Bucket>()
      tx.onabort = () => reject(tx.error)
      req.onsuccess = () => {
        const cursor = req.result
        if (!cursor) return resolve(result)
        result.set(cursor.key as string, cursor.value)
        cursor.continue()
      }
    })
  }
}

let sharedExtraStorage: GameExtraStorage | undefined

export function getSharedGameExtraStorage(): GameExtraStorage {
  return sharedExtraStorage ??= typeof indexedDB === 'undefined' ? new MemoryGameExtraStorage() : new IdbGameExtraStorage()
}
