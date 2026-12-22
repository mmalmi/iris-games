import {
  BlossomStore,
  FallbackStore,
  MemoryStore,
  nhashDecode,
  nhashEncode,
  toHex,
  type CID,
  type Hash,
  type Store,
} from '@hashtree/core'
import { SimplePool } from 'nostr-tools/pool'
import { verifyEvent, type Event, type EventTemplate } from 'nostr-tools/pure'
import { directoryRelays } from '../relays.ts'
import { extractHashParam } from '../haps-address.ts'
import { createP2POnlyReadStore } from '../pack.ts'
import { resolveOwnBlossomServers, type BlossomServerEntry } from '../blossom-servers.ts'
import { collectBlocks, commitIndexedRoot, MemoryRoots, readIndex, type LocalRoot, type StagedFile } from './local-roots.ts'
import { MAX_SAVE_BYTES } from './abi.ts'
import { pushTreeDiff, putSaveTree } from './world-tree.ts'
import {
  collectReachableHashes,
  readWorldSaveRoot,
  type WorldTreeSession,
} from './world-tree-session.ts'

export function checkSaveSize(size: number) {
  if (!size || size > MAX_SAVE_BYTES) throw Error('Save size must be between 1 byte and 4 MiB.')
}

export type SaveSigner = {
  pubkey: string
  signEvent(draft: EventTemplate): Promise<Event>
  nip44Encrypt(recipient: string, plaintext: string): Promise<string>
  nip44Decrypt(sender: string, ciphertext: string): Promise<string>
}

export type SaveRecord = {
  nhash: string
  cid: CID
  staged: MemoryStore
  size: number
  updatedAt: number
  worldTree?: boolean
  /** Blossom servers that accepted/confirmed this save push. */
  blossomServers?: string[]
}

export type LoadedSaveRoot = {
  bytes: Uint8Array
  nhash: string
  cid: CID
  worldTree: boolean
  totalBytes: number
  remoteStore?: Store
}

const SAVE_EVENT_KIND = 30078
const SAVE_TAG_PREFIX = 'iris-games/save/v1/'
const DB_NAME = 'iris-games-hashtree'
const BLOCKS_STORE = 'blocks'
const ROOTS_STORE = 'roots'

const BLOSSOM_SERVERS: readonly BlossomServerEntry[] = [
  { url: 'https://cdn.iris.to', read: true, write: false },
  { url: 'https://blossom.primal.net', read: true, write: false },
  { url: 'https://upload.iris.to', read: false, write: true },
]

export function saveRootKey(slot: string, pubkey?: string): string {
  return `${pubkey ?? 'guest'}:${slot}`
}

export function parseSaveHash(hash: string): string | undefined {
  const raw = extractHashParam(hash, 'save')
  const m = raw ? /^(nhash1[a-z0-9]{1,180})$/.exec(raw) : null
  if (!m) return undefined
  try {
    const cid = nhashDecode(m[1])
    if (!cid.key || nhashEncode(cid) !== m[1]) return undefined
    return m[1]
  } catch {
    return undefined
  }
}

export function formatSaveHash(nhash: string): string {
  const cid = nhashDecode(nhash)
  if (!cid.key || nhashEncode(cid) !== nhash) throw Error('Invalid encrypted save hash.')
  return '#save=' + nhash
}

function openHashtreeDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(BLOCKS_STORE)) db.createObjectStore(BLOCKS_STORE)
      if (!db.objectStoreNames.contains(ROOTS_STORE)) db.createObjectStore(ROOTS_STORE)
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

// Content-addressed Hashtree Store backed by browser IndexedDB, plus local root pointers.
export class IdbStore implements Store {
  private dbPromise?: Promise<IDBDatabase>

  private db() {
    return (this.dbPromise ??= openHashtreeDb())
  }

  async put(hash: Hash, data: Uint8Array): Promise<boolean> {
    const db = await this.db()
    const key = toHex(hash)
    return new Promise((resolve, reject) => {
      const tx = db.transaction(BLOCKS_STORE, 'readwrite')
      const store = tx.objectStore(BLOCKS_STORE)
      const check = store.getKey(key)
      let existed = false
      check.onsuccess = () => {
        existed = check.result !== undefined
        if (!existed) store.put(new Uint8Array(data), key)
      }
      tx.oncomplete = () => resolve(!existed)
      tx.onerror = () => reject(tx.error)
    })
  }

  async get(hash: Hash): Promise<Uint8Array | null> {
    const db = await this.db()
    const key = toHex(hash)
    return new Promise((resolve, reject) => {
      const tx = db.transaction(BLOCKS_STORE, 'readonly')
      const req = tx.objectStore(BLOCKS_STORE).get(key)
      req.onsuccess = () => resolve(req.result instanceof Uint8Array ? req.result : null)
      req.onerror = () => reject(req.error)
    })
  }

  async has(hash: Hash): Promise<boolean> {
    const db = await this.db()
    const key = toHex(hash)
    return new Promise((resolve, reject) => {
      const tx = db.transaction(BLOCKS_STORE, 'readonly')
      const req = tx.objectStore(BLOCKS_STORE).getKey(key)
      req.onsuccess = () => resolve(req.result !== undefined)
      req.onerror = () => reject(req.error)
    })
  }

  async delete(hash: Hash): Promise<boolean> {
    const db = await this.db()
    const key = toHex(hash)
    return new Promise((resolve, reject) => {
      const tx = db.transaction(BLOCKS_STORE, 'readwrite')
      tx.objectStore(BLOCKS_STORE).delete(key)
      tx.oncomplete = () => resolve(true)
      tx.onerror = () => reject(tx.error)
    })
  }

  async getRoot(key: string): Promise<{ nhash: string; updatedAt: number } | undefined> {
    try {
      const db = await this.db()
      return await new Promise((resolve) => {
        const tx = db.transaction(ROOTS_STORE, 'readonly')
        const req = tx.objectStore(ROOTS_STORE).get(key)
        req.onsuccess = () => {
          const v = req.result as { nhash?: unknown; updatedAt?: unknown } | undefined
          if (v && typeof v.nhash === 'string' && typeof v.updatedAt === 'number') {
            resolve({ nhash: v.nhash, updatedAt: v.updatedAt })
          } else {
            resolve(undefined)
          }
        }
        req.onerror = () => resolve(undefined)
      })
    } catch {
      return undefined
    }
  }

  async roots() {
    return readIndex((await this.db()).transaction(ROOTS_STORE, 'readonly'))
  }

  async commit(key: string, file?: StagedFile, expected?: string) {
    return commitIndexedRoot(await this.db(), key, file, expected)
  }
}

export type BlossomEventSigner = Pick<SaveSigner, 'pubkey' | 'signEvent'>

export function createBlossomAdapter(
  signer?: BlossomEventSigner,
  servers: readonly BlossomServerEntry[] = BLOSSOM_SERVERS,
  onUploadProgress?: (serverUrl: string, status: 'uploaded' | 'skipped' | 'failed') => void,
): BlossomStore {
  return new BlossomStore({
    servers: servers.map((s) => ({ ...s })),
    ...(onUploadProgress ? { onUploadProgress } : {}),
    ...(signer
      ? {
          signer: async (draft) => {
            const signed = await signer.signEvent(draft)
            return {
              kind: signed.kind,
              created_at: signed.created_at,
              content: signed.content,
              tags: signed.tags,
              pubkey: signed.pubkey,
              id: signed.id,
              sig: signed.sig,
            }
          },
        }
      : {}),
    getTimeoutMs: 12_000,
    putTimeoutMs: 20_000,
  })
}

/**
 * Create a Store that fans out writes to every write server in parallel and resolves as soon as
 * the first server confirms (never blocking on a slow or hung secondary Blossom server), while
 * secondary servers finish in the background and reads delegate to the combined BlossomStore.
 */
function createNonBlockingMultiWriteStore(
  signer: BlossomEventSigner | undefined,
  servers: readonly BlossomServerEntry[],
  onUploadProgress?: (serverUrl: string, status: 'uploaded' | 'skipped' | 'failed') => void,
): Store {
  const combined = createBlossomAdapter(signer, servers, onUploadProgress)
  const writeServers = servers.filter((s) => s.write)
  if (!signer || writeServers.length <= 1) return combined

  const perServerWriters = writeServers.map((server) =>
    createBlossomAdapter(signer, [server], onUploadProgress),
  )

  return {
    get: (hash: Hash) => combined.get(hash),
    has: (hash: Hash) => combined.has(hash),
    delete: (hash: Hash) => combined.delete(hash),
    put: (hash: Hash, data: Uint8Array): Promise<boolean> =>
      new Promise<boolean>((resolve, reject) => {
        let settled = false
        let remaining = perServerWriters.length
        let firstError: unknown
        let hasError = false
        for (const writer of perServerWriters) {
          writer.put(hash, data).then(
            (stored) => {
              if (!settled) {
                settled = true
                resolve(stored)
              }
            },
            (err) => {
              if (!hasError) {
                hasError = true
                firstError = err
              }
              remaining -= 1
              if (!settled && remaining === 0) {
                settled = true
                reject(firstError)
              }
            },
          )
        }
      }),
  }
}

export async function createBlossomAdapterForUser(
  signer?: BlossomEventSigner,
  options?: {
    pubkey?: string
    signal?: AbortSignal
    onUploadProgress?: (serverUrl: string, status: 'uploaded' | 'skipped' | 'failed') => void
  },
): Promise<Store> {
  const pubkey = options?.pubkey ?? signer?.pubkey
  const servers = pubkey
    ? await resolveOwnBlossomServers(pubkey, BLOSSOM_SERVERS, { signal: options?.signal })
    : BLOSSOM_SERVERS
  return createNonBlockingMultiWriteStore(signer, servers, options?.onUploadProgress)
}

export type LocalSave = { key: string; slot: string; root: LocalRoot }

export class HashtreeSaveStorage {
  readonly local: Store
  private readonly memory = new MemoryRoots()
  private readonly idb?: IdbStore

  constructor(store?: Store) {
    if (!store && typeof indexedDB !== 'undefined') this.idb = new IdbStore()
    this.local = store ?? this.idb ?? new MemoryStore()
  }

  private readRoot(slot: string, pubkey?: string) {
    const key = saveRootKey(slot, pubkey)
    return this.idb ? this.idb.getRoot(key) : this.memory.index.get(key)
  }

  private commit(key: string, file?: StagedFile, expected?: string) {
    return this.idb ? this.idb.commit(key, file, expected) : this.memory.commit(this.local, key, file, expected)
  }

  async listLocal(pubkey?: string): Promise<LocalSave[]> {
    const prefix = saveRootKey('', pubkey)
    const index = this.idb ? await this.idb.roots() : this.memory.index
    return Array.from(index, ([key, root]) => ({ key, root, slot: key.slice(prefix.length) }))
      .filter(s => s.key.startsWith(prefix) && /^(pkg|id):/.test(s.slot) && !!s.root?.nhash)
      .sort((a, b) => b.root.updatedAt - a.root.updatedAt)
  }

  async releaseLocal(save: LocalSave, pubkey?: string) {
    if (save.key !== saveRootKey(save.slot, pubkey) || !/^(pkg|id):/.test(save.slot)) throw Error('Profile changed.')
    await this.commit(save.key, undefined, save.root.nhash)
  }

  async save(slot: string, bytes: Uint8Array, pubkey?: string, options: { pin?: boolean; title?: string } = {}): Promise<SaveRecord> {
    checkSaveSize(bytes.byteLength)
    const staged = new MemoryStore({ copyOnRead: false })
    const { cid } = await putSaveTree(staged, bytes)
    const nhash = nhashEncode(cid)
    const updatedAt = Math.floor(Date.now() / 1000)
    const key = saveRootKey(slot, pubkey)
    const root: LocalRoot = { nhash, updatedAt, size: bytes.byteLength, title: options.title }
    if (options.pin) root.pinOf = slot
    await this.commit(options.pin ? key + ':pin:' + toHex(cid.hash) : key, { root, blocks: await collectBlocks(staged) })
    // An overlapping autosave can replace this root while a cloud push is in flight.
    return { nhash, cid, staged, size: bytes.byteLength, updatedAt }
  }

  /**
   * Commit a scalable host-managed World Tree (core `world.save` + up to 256 MiB
   * of lazily-read world files) incrementally: writes ONLY dirty blocks and
   * updates retention via manifest-only hash traversal.
   */
  async saveWorldTree(
    slot: string,
    session: WorldTreeSession,
    coreBytes: Uint8Array | undefined,
    pubkey?: string,
    options: { pin?: boolean; title?: string } = {},
  ): Promise<SaveRecord> {
    if (coreBytes && coreBytes.byteLength > MAX_SAVE_BYTES) {
      checkSaveSize(coreBytes.byteLength)
    }
    const committed = await session.commitCore(coreBytes)
    const updatedAt = Math.floor(Date.now() / 1000)
    const key = saveRootKey(slot, pubkey)
    const root: LocalRoot = {
      nhash: committed.nhash,
      updatedAt,
      size: committed.totalBytes,
      title: options.title,
    }
    if (options.pin) root.pinOf = slot
    await this.commit(options.pin ? key + ':pin:' + toHex(committed.cid.hash) : key, {
      root,
      blocks: committed.newBlocks,
      retained: committed.retainedHashes,
    })
    await session.acknowledgeCommitted(committed.deltaHashes, committed.generation)
    return {
      nhash: committed.nhash,
      cid: committed.cid,
      staged: new MemoryStore({ copyOnRead: false }),
      size: committed.totalBytes,
      updatedAt,
      worldTree: true,
    }
  }

  async commitRemoteWorldTree(
    slot: string,
    cid: CID,
    nhash: string,
    totalBytes: number,
    stagedBlocks: MemoryStore,
    pubkey?: string,
    options: { title?: string } = {},
  ): Promise<void> {
    const newBlocks = await collectBlocks(stagedBlocks)
    const overlay = new FallbackStore({ primary: stagedBlocks, fallbacks: [this.local] })
    const retained = await collectReachableHashes(overlay, cid)
    for (const hex of newBlocks.keys()) retained.add(hex)
    const updatedAt = Math.floor(Date.now() / 1000)
    const key = saveRootKey(slot, pubkey)
    const root: LocalRoot = { nhash, updatedAt, size: totalBytes, title: options.title }
    await this.commit(key, { root, blocks: newBlocks, retained })
  }

  // Load local CHK-encrypted Hashtree save (legacy blob, IHT1, or scalable World Tree).
  async loadLocalRoot(slot: string, pubkey?: string): Promise<LoadedSaveRoot | undefined> {
    const root = await this.readRoot(slot, pubkey)
    if (!root) return undefined
    const loaded = await this.readRootByHash(root.nhash)
    if (loaded) return loaded
    // A concurrent tab may have replaced and collected the previous file.
    const current = await this.readRoot(slot, pubkey)
    if (!current || current.nhash === root.nhash) return undefined
    return this.readRootByHash(current.nhash)
  }

  // Load local CHK-encrypted Hashtree save from local IDB store.
  async loadLocal(slot: string, pubkey?: string): Promise<{ bytes: Uint8Array; nhash: string } | undefined> {
    const loaded = await this.loadLocalRoot(slot, pubkey)
    return loaded ? { bytes: loaded.bytes, nhash: loaded.nhash } : undefined
  }

  // Read an encrypted save (single file, IHT1 directory, or scalable World Tree)
  // by nhash. For scalable World Trees, only `.hashtree/world.json` and `world.save`
  // are downloaded up front; remaining tiles/models read lazily via `remoteStore`.
  async readRootByHash(nhash: string, remote?: Store, peerStore?: Store): Promise<LoadedSaveRoot | undefined> {
    const cid = nhashDecode(nhash)
    if (!cid.key || nhashEncode(cid) !== nhash) throw Error('Invalid encrypted save hash.')
    const fallbacks: Store[] = []
    if (peerStore) fallbacks.push(peerStore)
    if (remote) {
      fallbacks.push(createP2POnlyReadStore(), remote)
    }
    const store = fallbacks.length
      ? new FallbackStore({ primary: this.local, fallbacks })
      : this.local
    const res = await readWorldSaveRoot(store, cid, MAX_SAVE_BYTES)
    if (!res) return undefined
    const remoteStore =
      fallbacks.length > 1
        ? new FallbackStore({ primary: fallbacks[0]!, fallbacks: fallbacks.slice(1) })
        : fallbacks[0]
    return {
      bytes: res.bytes,
      nhash,
      cid,
      worldTree: res.worldTree,
      totalBytes: res.totalBytes,
      remoteStore,
    }
  }

  // Read an encrypted save (single file or sharded IHT1 directory) by nhash
  // from local store, optionally falling back to direct FIPS peer blocks,
  // P2P Hashtree sharing, and Blossom (automatically caching verified blocks).
  async readByHash(nhash: string, remote?: Store, peerStore?: Store): Promise<Uint8Array | undefined> {
    const loaded = await this.readRootByHash(nhash, remote, peerStore)
    return loaded?.bytes
  }

  // Save locally into IDB Hashtree, push only newly added encrypted blocks via
  // Merkle tree diff to Blossom (defaults + user's BUD-03 kind 10063 servers),
  // and publish NIP-44 self-encrypted root pointer (kind 30078).
  async pushToBlossom(
    slot: string,
    bytes: Uint8Array,
    signer: SaveSigner,
    remote?: Store,
    knownHashes?: Set<string>,
  ): Promise<SaveRecord> {
    const record = await this.save(slot, bytes, signer.pubkey)
    return this.publishRecordToBlossom(slot, record, record.staged, signer, remote, knownHashes)
  }

  async pushWorldTreeToBlossom(
    slot: string,
    session: WorldTreeSession,
    coreBytes: Uint8Array | undefined,
    signer: SaveSigner,
    remote?: Store,
    knownHashes?: Set<string>,
  ): Promise<SaveRecord> {
    const record = await this.saveWorldTree(slot, session, coreBytes, signer.pubkey)
    return this.publishRecordToBlossom(slot, record, this.local, signer, remote, knownHashes)
  }

  private async publishRecordToBlossom(
    slot: string,
    record: SaveRecord,
    sourceStore: Store,
    signer: SaveSigner,
    remote?: Store,
    knownHashes?: Set<string>,
  ): Promise<SaveRecord> {
    const confirmedServers = new Set<string>()
    const targetRemote =
      remote ??
      (await createBlossomAdapterForUser(signer, {
        onUploadProgress: (serverUrl, status) => {
          if (status === 'uploaded' || status === 'skipped') {
            confirmedServers.add(serverUrl)
          }
        },
      }))
    await pushTreeDiff(sourceStore, record.cid, targetRemote, knownHashes)
    if (confirmedServers.size > 0) {
      record.blossomServers = [...confirmedServers]
    }

    const payload = JSON.stringify({
      v: 1,
      nhash: record.nhash,
      size: record.size,
      updatedAt: record.updatedAt,
    })
    const cipher = await signer.nip44Encrypt(signer.pubkey, payload)
    const event = await signer.signEvent({
      kind: SAVE_EVENT_KIND,
      created_at: record.updatedAt,
      tags: [['d', SAVE_TAG_PREFIX + slot]],
      content: cipher,
    })
    const pool = new SimplePool()
    try {
      await Promise.any(pool.publish(directoryRelays, event))
    } finally {
      pool.destroy()
    }
    return record
  }

  // Fetch NIP-44 self-encrypted root pointer and read via IDB + Blossom fallback store
  // (including the user's own BUD-03 kind 10063 servers).
  async pullFromBlossom(
    slot: string,
    signer: SaveSigner,
    signal: AbortSignal,
    remote?: Store,
  ) {
    const targetRemote =
      remote ??
      (await createBlossomAdapterForUser(undefined, { pubkey: signer.pubkey, signal }))
    const pool = new SimplePool()
    const events: Event[] = []
    try {
      await new Promise<void>((resolve) => {
        const sub = pool.subscribe(
          directoryRelays,
          { kinds: [SAVE_EVENT_KIND], authors: [signer.pubkey], '#d': [SAVE_TAG_PREFIX + slot], limit: 5 },
          {
            abort: signal,
            maxWait: 5000,
            onevent(ev) {
              if (ev.pubkey === signer.pubkey && verifyEvent(ev)) events.push(ev)
            },
            oneose() {
              void sub.close()
              resolve()
            },
            onclose() {
              resolve()
            },
          },
        )
      })
    } finally {
      pool.destroy()
    }
    const latest = events.sort((a, b) => b.created_at - a.created_at)[0]
    if (!latest) return undefined
    const plain = await signer.nip44Decrypt(signer.pubkey, latest.content)
    const parsed = JSON.parse(plain) as { v?: number; nhash?: string; updatedAt?: number }
    if (parsed?.v !== 1 || typeof parsed.nhash !== 'string') throw Error('Invalid cloud save pointer.')
    // Stage remote blocks separately. A rejected restore must not add
    // untracked data to the local save bucket.
    const stagedMem = new MemoryStore()
    const staged = new HashtreeSaveStorage(stagedMem)
    const source = new FallbackStore({ primary: staged.local, fallbacks: [this.local, targetRemote] })
    const loaded = await staged.readRootByHash(parsed.nhash, source)
    if (!loaded) throw Error('Could not fetch encrypted save blocks from Blossom.')
    // Keep the existing root until the game accepts the complete snapshot.
    return {
      bytes: loaded.bytes,
      worldTree: loaded.worldTree,
      cid: loaded.cid,
      nhash: loaded.nhash,
      remoteStore: targetRemote,
      commit: () =>
        loaded.worldTree
          ? this.commitRemoteWorldTree(slot, loaded.cid, loaded.nhash, loaded.totalBytes, stagedMem, signer.pubkey)
          : this.save(slot, loaded.bytes, signer.pubkey),
    }
  }
}

export const hashtreeSaves = new HashtreeSaveStorage()
