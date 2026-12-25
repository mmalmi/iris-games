import {
  BlossomStore,
  FallbackStore,
  HashTree,
  LinkType,
  MemoryStore,
  nhashDecode,
  nhashEncode,
  sha256,
  toHex,
  type CID,
  type DirEntry,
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
import type { PermissionStorage } from './permissions.ts'
import {
  META_DIR,
  SAVE_CHUNK_SIZE,
  isTreeContainer,
  mergeWorldTreeSnapshots,
  pushTreeDiff,
  putSaveTree,
  type WorldCausalObservation,
} from './world-tree.ts'
import {
  MAX_WORLD_DEPTH,
  WORLD_CORE_PATH,
  WORLD_META_PATH,
  collectReachableHashes,
  isValidWorldFilePath,
  readWorldSaveRoot,
  setPathEntry,
  type WorldTreeMeta,
  type WorldTreeSession,
} from './world-tree-session.ts'
import {
  advanceDeviceSlotClock,
  collectDeviceSyncKeys,
  createDeviceAppSigner,
  decryptWithSyncKey,
  discoverAllOwnerRosters,
  encryptWithSyncKey,
  recordDeviceSlotObservations,
  refreshDeviceKeyRoster,
  type DeviceKeyRelayTransport,
  type DeviceKeySession,
} from './device-key.ts'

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
export const SAVE_V2_TAG_PREFIX = 'iris-games/save/v2/'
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

  async save(
    slot: string,
    bytes: Uint8Array,
    pubkey?: string,
    options: { pin?: boolean; title?: string; saveFormat?: string } = {},
  ): Promise<SaveRecord> {
    checkSaveSize(bytes.byteLength)
    const staged = new MemoryStore({ copyOnRead: false })
    const { cid } = await putSaveTree(staged, bytes)
    const nhash = nhashEncode(cid)
    const updatedAt = Math.floor(Date.now() / 1000)
    const key = saveRootKey(slot, pubkey)
    const root: LocalRoot = {
      nhash,
      updatedAt,
      size: bytes.byteLength,
      title: options.title,
      ...(options.saveFormat ? { saveFormat: options.saveFormat } : {}),
    }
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
    options: { pin?: boolean; title?: string; saveFormat?: string } = {},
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
      ...(options.saveFormat ? { saveFormat: options.saveFormat } : {}),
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

  /**
   * Zero-copy Hashtree branch: copy an existing local save root pointer into
   * `destSlot` without duplicating any content-addressed blocks. Both slots
   * share immutable blocks via reference-counted retention until modified.
   */
  async cloneLocalSlot(
    sourceSlot: string,
    destSlot: string,
    pubkey?: string,
    options: { title?: string; saveFormat?: string } = {},
  ): Promise<{ nhash: string; cid: CID; size: number; updatedAt: number }> {
    const sourceKey = saveRootKey(sourceSlot, pubkey)
    const index = this.idb ? await this.idb.roots() : this.memory.index
    const sourceRoot = index.get(sourceKey)
    if (!sourceRoot?.nhash) throw Error('Source save not found on this device.')
    const cid = nhashDecode(sourceRoot.nhash)
    if (!cid.key || nhashEncode(cid) !== sourceRoot.nhash) throw Error('Invalid encrypted save hash.')
    const retained = await collectReachableHashes(this.local, cid)
    for (const hash of sourceRoot.managed ?? []) retained.add(hash)
    const updatedAt = Math.floor(Date.now() / 1000)
    const destRoot: LocalRoot = {
      nhash: sourceRoot.nhash,
      updatedAt,
      size: sourceRoot.size,
      title: options.title ?? sourceRoot.title,
      ...(options.saveFormat ?? sourceRoot.saveFormat
        ? { saveFormat: options.saveFormat ?? sourceRoot.saveFormat }
        : {}),
    }
    await this.commit(saveRootKey(destSlot, pubkey), {
      root: destRoot,
      blocks: new Map(),
      retained,
    })
    return { nhash: sourceRoot.nhash, cid, size: sourceRoot.size ?? 0, updatedAt }
  }

  /**
   * Zero-copy local pin of an existing save slot (used for automatic rollback
   * backups before granting a fork live read/write access to a shared datadir).
   */
  async pinLocalSlot(
    slot: string,
    pubkey?: string,
    options: { title?: string } = {},
  ): Promise<{ pinKey: string; nhash: string } | undefined> {
    const sourceKey = saveRootKey(slot, pubkey)
    const index = this.idb ? await this.idb.roots() : this.memory.index
    const sourceRoot = index.get(sourceKey)
    if (!sourceRoot?.nhash) return undefined
    const cid = nhashDecode(sourceRoot.nhash)
    if (!cid.key || nhashEncode(cid) !== sourceRoot.nhash) return undefined
    const retained = await collectReachableHashes(this.local, cid)
    for (const hash of sourceRoot.managed ?? []) retained.add(hash)
    const pinKey = `${sourceKey}:pin:${toHex(cid.hash)}`
    const pinRoot: LocalRoot = {
      nhash: sourceRoot.nhash,
      updatedAt: Math.floor(Date.now() / 1000),
      size: sourceRoot.size,
      title: options.title ?? sourceRoot.title,
      ...(sourceRoot.saveFormat ? { saveFormat: sourceRoot.saveFormat } : {}),
      pinOf: slot,
    }
    await this.commit(pinKey, {
      root: pinRoot,
      blocks: new Map(),
      retained,
    })
    return { pinKey, nhash: sourceRoot.nhash }
  }

  async commitRemoteWorldTree(
    slot: string,
    cid: CID,
    nhash: string,
    totalBytes: number,
    stagedBlocks: MemoryStore,
    pubkey?: string,
    options: { title?: string; saveFormat?: string } = {},
  ): Promise<void> {
    const newBlocks = await collectBlocks(stagedBlocks)
    const overlay = new FallbackStore({ primary: stagedBlocks, fallbacks: [this.local] })
    const retained = await collectReachableHashes(overlay, cid)
    for (const hex of newBlocks.keys()) retained.add(hex)
    const updatedAt = Math.floor(Date.now() / 1000)
    const key = saveRootKey(slot, pubkey)
    const root: LocalRoot = {
      nhash,
      updatedAt,
      size: totalBytes,
      title: options.title,
      ...(options.saveFormat ? { saveFormat: options.saveFormat } : {}),
    }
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

  /**
   * Push an encrypted save using this browser's delegated `DeviceKeySession`:
   * zero main-identity signing prompts, Merkle-diff Blossom upload, and a
   * per-device causal `kind 30078` pointer readable across all enrolled browsers.
   */
  async pushWithDeviceKey(
    slot: string,
    bytes: Uint8Array,
    deviceSession: DeviceKeySession,
    options: {
      remote?: Store
      knownHashes?: Set<string>
      transport?: DeviceKeyRelayTransport
      storage?: PermissionStorage | null
      title?: string
      saveFormat?: string
    } = {},
  ): Promise<SaveRecord> {
    const record = await this.save(slot, bytes, deviceSession.ownerPubkey, {
      title: options.title,
      saveFormat: options.saveFormat,
    })
    return this.publishRecordWithDeviceKey(slot, record, record.staged, deviceSession, options)
  }

  async pushWorldTreeWithDeviceKey(
    slot: string,
    session: WorldTreeSession,
    coreBytes: Uint8Array | undefined,
    deviceSession: DeviceKeySession,
    options: {
      remote?: Store
      knownHashes?: Set<string>
      transport?: DeviceKeyRelayTransport
      storage?: PermissionStorage | null
      title?: string
      saveFormat?: string
    } = {},
  ): Promise<SaveRecord> {
    const record = await this.saveWorldTree(slot, session, coreBytes, deviceSession.ownerPubkey, {
      title: options.title,
      saveFormat: options.saveFormat,
    })
    return this.publishRecordWithDeviceKey(slot, record, this.local, deviceSession, options)
  }

  private async publishRecordWithDeviceKey(
    slot: string,
    record: SaveRecord,
    sourceStore: Store,
    deviceSession: DeviceKeySession,
    options: {
      remote?: Store
      knownHashes?: Set<string>
      transport?: DeviceKeyRelayTransport
      storage?: PermissionStorage | null
    },
  ): Promise<SaveRecord> {
    const appSigner = createDeviceAppSigner(deviceSession)
    const confirmedServers = new Set<string>()
    const targetRemote =
      options.remote ??
      (await createBlossomAdapterForUser(appSigner, {
        pubkey: deviceSession.ownerPubkey,
        onUploadProgress: (serverUrl, status) => {
          if (status === 'uploaded' || status === 'skipped') {
            confirmedServers.add(serverUrl)
          }
        },
      }))
    await pushTreeDiff(sourceStore, record.cid, targetRemote, options.knownHashes)
    if (confirmedServers.size > 0) {
      record.blossomServers = [...confirmedServers]
    }

    const clock = advanceDeviceSlotClock(deviceSession, slot, options.storage)
    const payload: DeviceSavePointerPayload = {
      v: 2,
      slot,
      nhash: record.nhash,
      size: record.size,
      updatedAt: record.updatedAt,
      profileId: deviceSession.profileId,
      app_key_pubkey: deviceSession.appKeyPubkey,
      app_key_seq: clock.seq,
      observed: clock.observed,
      ...(record.worldTree ? { worldTree: true } : {}),
    }
    const cipher = encryptWithSyncKey(deviceSession.syncKeyHex, JSON.stringify(payload))
    const event = await appSigner.signEvent({
      kind: SAVE_EVENT_KIND,
      created_at: record.updatedAt,
      tags: [
        ['d', SAVE_V2_TAG_PREFIX + slot],
        ['i', deviceSession.profileId],
      ],
      content: cipher,
    })

    if (options.transport) {
      await options.transport.publish([event])
    } else {
      // Never block local save/sync waiting on slow or offline Nostr relays.
      const pool = new SimplePool()
      void Promise.any(pool.publish(directoryRelays, event))
        .catch(() => {})
        .finally(() => {
          pool.destroy()
        })
    }
    return record
  }

  /**
   * Pull and causally merge cloud saves across all authorized browsers/devices
   * in the user's `NostrIdentity` roster with zero main-identity prompts.
   * Falls back seamlessly to legacy v1 saves if no v2 device heads exist yet.
   */
  async pullWithDeviceKey(
    slot: string,
    deviceSession: DeviceKeySession,
    signal: AbortSignal,
    options: {
      remote?: Store
      transport?: DeviceKeyRelayTransport
      storage?: PermissionStorage | null
      legacySigner?: SaveSigner
      title?: string
      saveFormat?: string
    } = {},
  ): Promise<
    | {
        bytes: Uint8Array
        worldTree: boolean
        cid: CID
        nhash: string
        remoteStore?: Store
        mergedDevices: number
        commit: () => Promise<unknown>
      }
    | undefined
  > {
    const refreshed = await refreshDeviceKeyRoster(deviceSession, {
      storage: options.storage,
      transport: options.transport,
      signal,
    })
    if (refreshed.revoked || !refreshed.session) {
      throw Error('This browser sync key was revoked. Sign in again to reconnect.')
    }
    const activeSession = refreshed.session
    const allowedProfileIds = new Set<string>([activeSession.profileId])
    const authorizedWriters = new Set(refreshed.activeAppKeys)
    authorizedWriters.add(activeSession.appKeyPubkey)
    const syncKeys = [...collectDeviceSyncKeys(activeSession)]
    const seenSyncKeys = new Set(syncKeys)

    // Also reconcile any sibling rosters managed by the same ownerPubkey (e.g., if a
    // second browser enrolled offline before receiving the first browser's kind-7368 roster).
    try {
      const allRosters = await discoverAllOwnerRosters(activeSession.ownerPubkey, {
        transport: options.transport,
        signal,
      })
      for (const roster of allRosters) {
        if (roster.profileId === activeSession.profileId) continue
        allowedProfileIds.add(roster.profileId)
        for (const facet of Object.values(roster.projection.active_facets)) {
          if (facet.purposes?.includes('app_key')) authorizedWriters.add(facet.pubkey)
        }
        if (options.legacySigner?.nip44Decrypt) {
          const epochs = Object.values(roster.projection.secret_epochs).sort((a, b) => b.epoch - a.epoch)
          for (const ep of epochs) {
            const wrapped = ep.wrapped_secrets[activeSession.ownerPubkey]
            if (!wrapped) continue
            try {
              const plain = await options.legacySigner.nip44Decrypt(ep.signed_by_pubkey, wrapped)
              const norm = plain.trim().toLowerCase()
              if (/^[0-9a-f]{64}$/.test(norm) && !seenSyncKeys.has(norm)) {
                seenSyncKeys.add(norm)
                syncKeys.push(norm)
              }
            } catch {
              /* Ignore unreadable epoch. */
            }
          }
        }
      }
    } catch {
      /* Stay functional with the primary roster if sibling lookup fails. */
    }
    const authors = Array.from(authorizedWriters).sort()

    const targetRemote =
      options.remote ??
      (await createBlossomAdapterForUser(undefined, { pubkey: activeSession.ownerPubkey, signal }))

    let events: Event[] = []
    if (options.transport) {
      events = await options.transport.query(
        { kinds: [SAVE_EVENT_KIND], authors, '#d': [SAVE_V2_TAG_PREFIX + slot], limit: 32 },
        signal,
      )
    } else {
      const pool = new SimplePool()
      try {
        await new Promise<void>((resolve) => {
          const sub = pool.subscribe(
            directoryRelays,
            { kinds: [SAVE_EVENT_KIND], authors, '#d': [SAVE_V2_TAG_PREFIX + slot], limit: 32 },
            {
              abort: signal,
              maxWait: 5000,
              onevent(ev) {
                if (authorizedWriters.has(ev.pubkey) && verifyEvent(ev)) events.push(ev)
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
    }

    const latestByWriter = new Map<string, DeviceSaveHead>()
    for (const ev of events) {
      if (!authorizedWriters.has(ev.pubkey)) continue
      const parsed = decryptDeviceSavePointer(ev, syncKeys, allowedProfileIds, slot)
      if (!parsed) continue
      const prev = latestByWriter.get(ev.pubkey)
      if (
        !prev ||
        parsed.seq > prev.seq ||
        (parsed.seq === prev.seq && parsed.updatedAt > prev.updatedAt)
      ) {
        latestByWriter.set(ev.pubkey, parsed)
      }
    }

    const allHeads = Array.from(latestByWriter.values())
    if (allHeads.length === 0) {
      if (!options.legacySigner) return undefined
      const legacy = await this.pullFromBlossom(slot, options.legacySigner, signal, targetRemote)
      return legacy ? { ...legacy, mergedDevices: 1 } : undefined
    }

    const frontier = maximalDeviceHeadFrontier(allHeads)
    frontier.sort(cmpDeviceHeadDesc)

    const stagedMem = new MemoryStore()
    const staged = new HashtreeSaveStorage(stagedMem)
    const source = new FallbackStore({ primary: staged.local, fallbacks: [this.local, targetRemote] })

    if (frontier.length === 1) {
      const head = frontier[0]!
      const loaded = await staged.readRootByHash(head.nhash, source)
      if (!loaded) throw Error('Could not fetch encrypted save blocks from Blossom.')
      const obs = allHeads.map((h) => ({ writerId: h.writerId, seq: h.seq, rootCid: h.nhash }))
      return {
        bytes: loaded.bytes,
        worldTree: loaded.worldTree,
        cid: loaded.cid,
        nhash: loaded.nhash,
        remoteStore: targetRemote,
        mergedDevices: 1,
        commit: async () => {
          recordDeviceSlotObservations(activeSession, slot, obs, options.storage)
          return loaded.worldTree
            ? this.commitRemoteWorldTree(slot, loaded.cid, loaded.nhash, loaded.totalBytes, stagedMem, activeSession.ownerPubkey, {
                title: options.title,
                saveFormat: options.saveFormat,
              })
            : this.save(slot, loaded.bytes, activeSession.ownerPubkey, {
                title: options.title,
                saveFormat: options.saveFormat,
              })
        },
      }
    }

    // Multiple devices edited offline concurrently: load frontier heads and merge causally.
    const loadedHeads: Array<{ head: DeviceSaveHead; loaded: LoadedSaveRoot }> = []
    for (const head of frontier) {
      const loaded = await staged.readRootByHash(head.nhash, source)
      if (loaded) loadedHeads.push({ head, loaded })
    }
    if (!loadedHeads.length) {
      throw Error('Could not fetch encrypted save blocks from Blossom.')
    }

    const obs = allHeads.map((h) => ({ writerId: h.writerId, seq: h.seq, rootCid: h.nhash }))

    // Case 1: All concurrent heads are scalable World Trees -> merge directory entries by path (zero leaf downloads!).
    if (loadedHeads.length >= 2 && loadedHeads.every((h) => h.loaded.worldTree)) {
      const merged = await mergeConcurrentWorldTrees(source, stagedMem, loadedHeads)
      return {
        bytes: merged.coreBytes,
        worldTree: true,
        cid: merged.cid,
        nhash: merged.nhash,
        remoteStore: targetRemote,
        mergedDevices: loadedHeads.length,
        commit: async () => {
          recordDeviceSlotObservations(activeSession, slot, obs, options.storage)
          return this.commitRemoteWorldTree(slot, merged.cid, merged.nhash, merged.totalBytes, stagedMem, activeSession.ownerPubkey, {
            title: options.title,
            saveFormat: options.saveFormat,
          })
        },
      }
    }

    // Case 2: Sharded IHT1 containers -> causal multi-writer merge via mergeWorldTreeSnapshots.
    if (loadedHeads.length >= 2 && loadedHeads.every((h) => isTreeContainer(h.loaded.bytes))) {
      const merged = await mergeWorldTreeSnapshots(
        authorizedWriters,
        loadedHeads.map((h) => ({
          writerId: h.head.writerId,
          rootCid: h.head.nhash,
          publishedAt: h.head.updatedAt,
          bytes: h.loaded.bytes,
        })),
      )
      const put = await putSaveTree(stagedMem, merged.bytes)
      const mergedNhash = nhashEncode(put.cid)
      return {
        bytes: merged.bytes,
        worldTree: false,
        cid: put.cid,
        nhash: mergedNhash,
        remoteStore: targetRemote,
        mergedDevices: loadedHeads.length,
        commit: async () => {
          recordDeviceSlotObservations(activeSession, slot, obs, options.storage)
          return this.save(slot, merged.bytes, activeSession.ownerPubkey, {
            title: options.title,
            saveFormat: options.saveFormat,
          })
        },
      }
    }

    // Case 3: Opaque single-file saves -> pick deterministic winning head and record all observations.
    const winner = loadedHeads[0]!
    return {
      bytes: winner.loaded.bytes,
      worldTree: winner.loaded.worldTree,
      cid: winner.loaded.cid,
      nhash: winner.loaded.nhash,
      remoteStore: targetRemote,
      mergedDevices: loadedHeads.length,
      commit: async () => {
        recordDeviceSlotObservations(activeSession, slot, obs, options.storage)
        return winner.loaded.worldTree
          ? this.commitRemoteWorldTree(slot, winner.loaded.cid, winner.loaded.nhash, winner.loaded.totalBytes, stagedMem, activeSession.ownerPubkey, {
              title: options.title,
              saveFormat: options.saveFormat,
            })
          : this.save(slot, winner.loaded.bytes, activeSession.ownerPubkey, {
              title: options.title,
              saveFormat: options.saveFormat,
            })
      },
    }
  }
}

interface DeviceSavePointerPayload {
  v: 2
  slot: string
  nhash: string
  size: number
  updatedAt: number
  profileId: string
  app_key_pubkey: string
  app_key_seq: number
  observed: Record<string, WorldCausalObservation>
  worldTree?: boolean
}

interface DeviceSaveHead {
  writerId: string
  seq: number
  updatedAt: number
  nhash: string
  observed: Record<string, WorldCausalObservation>
}

function decryptDeviceSavePointer(
  ev: Event,
  syncKeys: readonly string[],
  allowedProfileIds: ReadonlySet<string>,
  expectedSlot: string,
): DeviceSaveHead | undefined {
  for (const key of syncKeys) {
    try {
      const plain = decryptWithSyncKey(key, ev.content)
      const parsed = JSON.parse(plain) as Partial<DeviceSavePointerPayload>
      if (
        !parsed ||
        parsed.v !== 2 ||
        typeof parsed.profileId !== 'string' ||
        !allowedProfileIds.has(parsed.profileId) ||
        parsed.slot !== expectedSlot ||
        typeof parsed.nhash !== 'string' ||
        parsed.app_key_pubkey !== ev.pubkey
      ) {
        continue
      }
      const cid = nhashDecode(parsed.nhash)
      if (!cid.key || nhashEncode(cid) !== parsed.nhash) continue
      const seq =
        typeof parsed.app_key_seq === 'number' && Number.isFinite(parsed.app_key_seq) && parsed.app_key_seq >= 0
          ? Math.floor(parsed.app_key_seq)
          : 0
      const updatedAt =
        typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
          ? Math.floor(parsed.updatedAt)
          : ev.created_at
      const observed: Record<string, WorldCausalObservation> = {}
      if (parsed.observed && typeof parsed.observed === 'object' && !Array.isArray(parsed.observed)) {
        for (const [k, v] of Object.entries(parsed.observed)) {
          if (v && typeof v === 'object' && typeof v.seq === 'number' && typeof v.rootCid === 'string') {
            observed[k] = { seq: Math.max(0, Math.floor(v.seq)), rootCid: v.rootCid }
          }
        }
      }
      return { writerId: ev.pubkey, seq, updatedAt, nhash: parsed.nhash, observed }
    } catch {
      /* Try older epoch sync key. */
    }
  }
  return undefined
}

function headDominates(newer: DeviceSaveHead, older: DeviceSaveHead): boolean {
  if (newer.writerId === older.writerId) return newer.seq > older.seq
  const obs = newer.observed[older.writerId]
  if (!obs) return false
  if (obs.rootCid === older.nhash) return true
  return older.seq > 0 && obs.seq >= older.seq
}

function maximalDeviceHeadFrontier(heads: readonly DeviceSaveHead[]): DeviceSaveHead[] {
  const out: DeviceSaveHead[] = []
  for (let i = 0; i < heads.length; i++) {
    const cand = heads[i]!
    let dominated = false
    for (let j = 0; j < heads.length; j++) {
      if (i === j) continue
      const other = heads[j]!
      if (headDominates(other, cand) && !headDominates(cand, other)) {
        dominated = true
        break
      }
    }
    if (!dominated) out.push(cand)
  }
  return out
}

function cmpDeviceHeadDesc(a: DeviceSaveHead, b: DeviceSaveHead): number {
  return (
    b.updatedAt - a.updatedAt ||
    (a.writerId < b.writerId ? 1 : a.writerId > b.writerId ? -1 : 0) ||
    b.seq - a.seq ||
    (a.nhash < b.nhash ? 1 : a.nhash > b.nhash ? -1 : 0)
  )
}

async function mergeConcurrentWorldTrees(
  readStore: Store,
  writeStore: MemoryStore,
  heads: ReadonlyArray<{ head: DeviceSaveHead; loaded: LoadedSaveRoot }>,
): Promise<{ cid: CID; nhash: string; coreBytes: Uint8Array; totalBytes: number }> {
  // Overlay writes into writeStore while reading directory manifests from readStore.
  const overlay: Store = {
    get: async (hash) => (await writeStore.get(hash)) ?? (await readStore.get(hash)),
    has: async (hash) => (await writeStore.has(hash)) || (await readStore.has(hash)),
    put: (hash, data) => writeStore.put(hash, data),
    delete: (hash) => writeStore.delete(hash),
  }
  const tree = new HashTree({ store: overlay, chunkSize: SAVE_CHUNK_SIZE, compress: true })
  const mergedEntries = new Map<string, DirEntry>()

  // Walk in ascending priority so newer/higher-priority heads win only on exact path collisions,
  // while non-conflicting files added on ANY concurrent device are preserved!
  const orderedAsc = [...heads].reverse()
  for (const item of orderedAsc) {
    const walk = async (dirCid: CID, prefix: string, depth: number): Promise<void> => {
      if (depth > MAX_WORLD_DEPTH) return
      const list = await tree.listDirectory(dirCid)
      for (const entry of list) {
        const full = prefix ? `${prefix}/${entry.name}` : entry.name
        if (full === META_DIR || full.startsWith(`${META_DIR}/`) || full === WORLD_CORE_PATH) continue
        if (entry.type === LinkType.Dir) {
          await walk(entry.cid, full, depth + 1)
        } else if (isValidWorldFilePath(full)) {
          mergedEntries.set(full, {
            name: entry.name,
            cid: entry.cid,
            size: entry.size,
            type: entry.type,
            ...(entry.meta ? { meta: entry.meta } : {}),
          })
        }
      }
    }
    await walk(item.loaded.cid, '', 0)
  }

  let rootCid: CID = (await tree.putDirectory([])).cid
  let filesTotalBytes = 0
  for (const fullPath of Array.from(mergedEntries.keys()).sort()) {
    const entry = mergedEntries.get(fullPath)!
    filesTotalBytes += entry.size
    rootCid = await setPathEntry(tree, rootCid, fullPath.split('/'), entry.cid, entry.size, entry.type, entry.meta)
  }

  // Merge core `world.save` (if IHT1 across heads, merge causally; otherwise take newest head's core).
  const nonEmptyCores = heads.filter((h) => h.loaded.bytes.byteLength > 0)
  let coreBytes: Uint8Array = nonEmptyCores[0]?.loaded.bytes ?? new Uint8Array(0)
  if (nonEmptyCores.length >= 2 && nonEmptyCores.every((h) => isTreeContainer(h.loaded.bytes))) {
    const mergedCore = await mergeWorldTreeSnapshots(
      nonEmptyCores.map((h) => h.head.writerId),
      nonEmptyCores.map((h) => ({
        writerId: h.head.writerId,
        rootCid: h.head.nhash,
        publishedAt: h.head.updatedAt,
        bytes: h.loaded.bytes,
      })),
    )
    coreBytes = mergedCore.bytes
  }

  if (coreBytes.byteLength > 0) {
    const coreHash = toHex(await sha256(coreBytes))
    const { cid: coreCid, size: coreSize } = await tree.putFile(coreBytes)
    rootCid = await setPathEntry(
      tree,
      rootCid,
      [WORLD_CORE_PATH],
      coreCid,
      coreSize,
      coreBytes.byteLength <= SAVE_CHUNK_SIZE ? LinkType.Blob : LinkType.File,
      { whole_file_hash: coreHash },
    )
  }

  const metaObj: WorldTreeMeta = {
    v: 1,
    core: coreBytes.byteLength > 0 ? WORLD_CORE_PATH : null,
    coreSize: coreBytes.byteLength,
    fileCount: mergedEntries.size,
    totalBytes: filesTotalBytes,
  }
  const metaBytes = new TextEncoder().encode(JSON.stringify(metaObj))
  const { cid: metaCid, size: metaSize } = await tree.putFile(metaBytes)
  rootCid = await setPathEntry(tree, rootCid, WORLD_META_PATH.split('/'), metaCid, metaSize, LinkType.Blob)

  return {
    cid: rootCid,
    nhash: nhashEncode(rootCid),
    coreBytes,
    totalBytes: filesTotalBytes + coreBytes.byteLength,
  }
}

export const hashtreeSaves = new HashtreeSaveStorage()
