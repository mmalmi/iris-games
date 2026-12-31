/**
 * Scalable host-managed Hashtree world directory (`INPUT_WORLD_TREE`, ops 13..16).
 *
 * Lets `wasm-v1` games grow worlds far beyond the 4 MiB `write_save` buffer
 * (up to 1 GiB / 65,536 files / 64 MiB per file) while keeping:
 * - Lazy on-demand range reads (`HashTree.readFileRange`) from local IDB,
 *   FIPS peers, P2P, and Blossom without downloading untouched tiles/models.
 * - O(depth) incremental writes that only re-hash modified files and their
 *   ancestor directory manifests (never re-copying untouched subtrees).
 * - Standard Iris-Drive-compatible CHK-encrypted Hashtree directory layout
 *   with `whole_file_hash` metadata and `.hashtree/world.json` core pointer.
 */
import {
  HashTree,
  LinkType,
  MemoryStore,
  decryptObject,
  fromHex,
  nhashEncode,
  sha256,
  toHex,
  tryDecodeTreeNode,
  type CID,
  type DirEntry,
  type Hash,
  type Store,
} from '@hashtree/core'
import {
  MAX_IO_PAYLOAD,
  MAX_SAVE_BYTES,
  MAX_WORLD_FILES,
  MAX_WORLD_FILE_BYTES,
  MAX_WORLD_READ_CHUNK,
  MAX_WORLD_TREE_BYTES,
} from './abi.ts'
import { collectBlocks } from './local-roots.ts'
import {
  META_DIR,
  SAVE_CHUNK_SIZE,
  isValidTreePath,
  readSaveTree,
} from './world-tree.ts'

export const WORLD_META_PATH = `${META_DIR}/world.json`
export const WORLD_CORE_PATH = 'world.save'
export const MAX_WORLD_DEPTH = 16
export const MAX_CONCURRENT_WORLD_UPLOADS = 16

const HEX_64 = /^[0-9a-fA-F]{64}$/
const ZERO_HASH = new Uint8Array(32)
const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export class WorldTreeError extends Error {
  readonly code: 'invalid' | 'not_found' | 'denied' | 'quota' | 'error'
  constructor(code: 'invalid' | 'not_found' | 'denied' | 'quota' | 'error', message: string) {
    super(message)
    this.name = 'WorldTreeError'
    this.code = code
  }
}

export function isValidWorldFilePath(path: string): boolean {
  if (!isValidTreePath(path)) return false
  if (path === WORLD_CORE_PATH) return false
  if (path === META_DIR || path.startsWith(`${META_DIR}/`)) return false
  const segments = path.split('/')
  return segments.length <= MAX_WORLD_DEPTH
}

export function isValidWorldListPrefix(prefix: string): boolean {
  return prefix === '' || isValidWorldFilePath(prefix)
}

export interface WorldTreeMeta {
  v: 1
  core: string | null
  coreSize: number
  fileCount: number
  totalBytes: number
}

export interface WorldTreeFileEntry {
  path: string
  cid: CID
  size: number
  contentHash: Uint8Array
}

export interface WorldTreeListEntry {
  path: string
  size: number
  contentHash: Uint8Array
}

export interface WorldTreeListResult {
  totalEntries: number
  nextIndex: number
  entries: WorldTreeListEntry[]
}

export interface WorldTreeWriteResult {
  committed: boolean
  contentHash?: Uint8Array
  usedBytes: number
  quotaBytes: number
}

export interface WorldTreeDeleteResult {
  deleted: boolean
  usedBytes: number
  quotaBytes: number
}

export interface WorldTreeCommitResult {
  cid: CID
  nhash: string
  newBlocks: Map<string, Uint8Array>
  deltaHashes: string[]
  retainedHashes: Set<string>
  coreSize: number
  totalBytes: number
  fileCount: number
  generation: number
}

export interface ReadWorldSaveResult {
  bytes: Uint8Array
  worldTree: boolean
  totalBytes: number
  fileCount: number
}

function fileLinkType(byteLength: number): LinkType {
  return byteLength <= SAVE_CHUNK_SIZE ? LinkType.Blob : LinkType.File
}

function contentHashFromMeta(meta: Record<string, unknown> | undefined, fallbackHash: Uint8Array): Uint8Array {
  const raw = meta?.whole_file_hash
  if (typeof raw === 'string' && HEX_64.test(raw)) {
    return fromHex(raw.toLowerCase())
  }
  return new Uint8Array(fallbackHash)
}

/**
 * Incrementally insert or update a single path inside an encrypted Hashtree
 * directory, rewriting only O(depth) ancestor directory manifests.
 */
export async function setPathEntry(
  tree: HashTree,
  rootCid: CID | undefined,
  segments: readonly string[],
  entryCid: CID,
  size: number,
  type: LinkType,
  meta?: Record<string, unknown>,
): Promise<CID> {
  if (segments.length === 0 || segments.length > MAX_WORLD_DEPTH) {
    throw new WorldTreeError('invalid', 'Invalid world tree path depth.')
  }
  const baseRoot = rootCid ?? (await tree.putDirectory([])).cid

  const updateDir = async (dirCid: CID, depth: number): Promise<{ cid: CID; size: number }> => {
    const seg = segments[depth]!
    const existing = await tree.listDirectory(dirCid)
    const nextEntries: DirEntry[] = []
    let matched: (typeof existing)[number] | undefined

    for (const item of existing) {
      if (item.name === seg) {
        matched = item
      } else {
        nextEntries.push({
          name: item.name,
          cid: item.cid,
          size: item.size,
          type: item.type,
          ...(item.meta ? { meta: item.meta } : {}),
        })
      }
    }

    if (depth === segments.length - 1) {
      if (matched && matched.type === LinkType.Dir) {
        throw new WorldTreeError('invalid', `File conflicts with directory segment: ${segments.join('/')}`)
      }
      nextEntries.push({
        name: seg,
        cid: entryCid,
        size,
        type,
        ...(meta ? { meta } : {}),
      })
    } else {
      let childCid: CID
      if (matched) {
        if (matched.type !== LinkType.Dir) {
          throw new WorldTreeError('invalid', `Path conflicts with file segment: ${segments.join('/')}`)
        }
        childCid = matched.cid
      } else {
        childCid = (await tree.putDirectory([])).cid
      }
      const updatedChild = await updateDir(childCid, depth + 1)
      nextEntries.push({
        name: seg,
        cid: updatedChild.cid,
        size: updatedChild.size,
        type: LinkType.Dir,
      })
    }

    nextEntries.sort((a, b) => cmpStr(a.name, b.name))
    return tree.putDirectory(nextEntries)
  }

  return (await updateDir(baseRoot, 0)).cid
}

/**
 * Incrementally remove a single path from an encrypted Hashtree directory,
 * pruning now-empty intermediate directories along the updated spine.
 */
export async function removePathEntry(
  tree: HashTree,
  rootCid: CID | undefined,
  segments: readonly string[],
): Promise<{ changed: boolean; cid: CID | undefined }> {
  if (!rootCid || segments.length === 0) return { changed: false, cid: rootCid }

  const removeFromDir = async (
    dirCid: CID,
    depth: number,
  ): Promise<{ changed: boolean; empty: boolean; cid: CID; size: number }> => {
    const seg = segments[depth]!
    const existing = await tree.listDirectory(dirCid)
    const matched = existing.find((e) => e.name === seg)
    if (!matched) return { changed: false, empty: false, cid: dirCid, size: 0 }

    const others: DirEntry[] = existing
      .filter((e) => e.name !== seg)
      .map((item) => ({
        name: item.name,
        cid: item.cid,
        size: item.size,
        type: item.type,
        ...(item.meta ? { meta: item.meta } : {}),
      }))

    if (depth === segments.length - 1) {
      if (matched.type === LinkType.Dir) {
        return { changed: false, empty: false, cid: dirCid, size: 0 }
      }
      if (others.length === 0 && depth > 0) {
        return { changed: true, empty: true, cid: dirCid, size: 0 }
      }
      others.sort((a, b) => cmpStr(a.name, b.name))
      const updated = await tree.putDirectory(others)
      return { changed: true, empty: false, cid: updated.cid, size: updated.size }
    }

    if (matched.type !== LinkType.Dir) {
      return { changed: false, empty: false, cid: dirCid, size: 0 }
    }
    const child = await removeFromDir(matched.cid, depth + 1)
    if (!child.changed) return { changed: false, empty: false, cid: dirCid, size: 0 }

    if (!child.empty) {
      others.push({
        name: seg,
        cid: child.cid,
        size: child.size,
        type: LinkType.Dir,
      })
    }
    if (others.length === 0 && depth > 0) {
      return { changed: true, empty: true, cid: dirCid, size: 0 }
    }
    others.sort((a, b) => cmpStr(a.name, b.name))
    const updated = await tree.putDirectory(others)
    return { changed: true, empty: false, cid: updated.cid, size: updated.size }
  }

  const res = await removeFromDir(rootCid, 0)
  return { changed: res.changed, cid: res.changed ? res.cid : rootCid }
}

/**
 * Collect all reachable block hashes under `rootCid` by reading ONLY tree
 * manifests (`Dir`, `Fanout`, `File`) and never reading leaf `LinkType.Blob`
 * data chunks. Missing non-local subtrees are skipped safely.
 */
export async function collectReachableHashes(store: Store, rootCid: CID): Promise<Set<string>> {
  const hashes = new Set<string>()
  const visited = new Set<string>()

  const visitNode = async (hash: Hash, key?: Uint8Array, type?: LinkType): Promise<void> => {
    const hex = toHex(hash)
    hashes.add(hex)
    if (type === LinkType.Blob || visited.has(hex)) return
    visited.add(hex)

    const raw = await store.get(hash)
    if (!raw) return

    let plaintext = raw
    if (key) {
      try {
        plaintext = await decryptObject(raw, key)
      } catch {
        return
      }
    }
    const node = tryDecodeTreeNode(plaintext)
    if (!node) return
    for (const link of node.links) {
      if (link.type === LinkType.Blob) {
        hashes.add(toHex(link.hash))
      } else {
        await visitNode(link.hash, link.key, link.type)
      }
    }
  }

  await visitNode(rootCid.hash, rootCid.key, LinkType.Dir)
  return hashes
}

function parseWorldTreeMeta(bytes: Uint8Array): WorldTreeMeta | undefined {
  try {
    const raw = JSON.parse(utf8Decoder.decode(bytes)) as Record<string, unknown>
    if (!raw || raw.v !== 1) return undefined
    const core = raw.core === null ? null : typeof raw.core === 'string' && isValidTreePath(raw.core) ? raw.core : undefined
    if (core === undefined) return undefined
    const coreSize = typeof raw.coreSize === 'number' && Number.isFinite(raw.coreSize) && raw.coreSize >= 0 ? Math.floor(raw.coreSize) : 0
    const fileCount = typeof raw.fileCount === 'number' && Number.isFinite(raw.fileCount) && raw.fileCount >= 0 ? Math.floor(raw.fileCount) : 0
    const totalBytes = typeof raw.totalBytes === 'number' && Number.isFinite(raw.totalBytes) && raw.totalBytes >= 0 ? Math.floor(raw.totalBytes) : 0
    return { v: 1, core, coreSize, fileCount, totalBytes }
  } catch {
    return undefined
  }
}

/**
 * Read a saved root CID:
 * - Scalable world directory (`.hashtree/world.json`): reads ONLY the small
 *   core save file (e.g. `world.save`), leaving all other files lazy on demand.
 * - Legacy single blob or pure `IHT1` directory: reads via `readSaveTree`.
 */
export async function readWorldSaveRoot(
  store: Store,
  cid: CID,
  maxCoreBytes = MAX_SAVE_BYTES,
): Promise<ReadWorldSaveResult | undefined> {
  const tree = new HashTree({ store })
  const isDir = await tree.isDirectory(cid)
  if (isDir) {
    const metaEntry = await tree.resolvePath(cid, WORLD_META_PATH)
    if (metaEntry && metaEntry.type !== LinkType.Dir) {
      const metaRaw = await tree.readFile(metaEntry.cid, { maxBytes: 16 * 1024 })
      const meta = metaRaw ? parseWorldTreeMeta(metaRaw) : undefined
      if (!meta) throw Error('Invalid world tree metadata.')
      let coreBytes: Uint8Array = new Uint8Array(0)
      if (meta.core) {
        const coreEntry = await tree.resolvePath(cid, meta.core)
        if (!coreEntry || coreEntry.type === LinkType.Dir) {
          throw Error(`Missing world core save: ${meta.core}`)
        }
        const raw = await tree.readFile(coreEntry.cid, { maxBytes: maxCoreBytes })
        if (!raw) throw Error(`Could not read world core save: ${meta.core}`)
        coreBytes = raw
      }
      return {
        bytes: coreBytes,
        worldTree: true,
        totalBytes: meta.totalBytes + coreBytes.byteLength,
        fileCount: meta.fileCount,
      }
    }
  }
  const bytes = await readSaveTree(store, cid, maxCoreBytes)
  if (!bytes) return undefined
  return {
    bytes,
    worldTree: false,
    totalBytes: bytes.byteLength,
    fileCount: 0,
  }
}

// ---- Binary wire codecs for host I/O ops 13..16 ----

export function encodeWorldListRequest(prefix: string, startIndex: number, maxEntries = 0): Uint8Array {
  const pb = utf8Encoder.encode(prefix)
  const out = new Uint8Array(2 + pb.byteLength + 6)
  const view = new DataView(out.buffer)
  view.setUint16(0, pb.byteLength, true)
  out.set(pb, 2)
  view.setUint32(2 + pb.byteLength, startIndex >>> 0, true)
  view.setUint16(6 + pb.byteLength, maxEntries & 0xffff, true)
  return out
}

export function parseWorldListRequest(
  payload: Uint8Array,
): { prefix: string; startIndex: number; maxEntries: number } | undefined {
  if (payload.byteLength < 8) return undefined
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const prefixLen = view.getUint16(0, true)
  if (prefixLen > 256 || payload.byteLength !== 2 + prefixLen + 6) return undefined
  let prefix: string
  try {
    prefix = utf8Decoder.decode(payload.subarray(2, 2 + prefixLen))
  } catch {
    return undefined
  }
  if (!isValidWorldListPrefix(prefix)) return undefined
  const startIndex = view.getUint32(2 + prefixLen, true)
  const maxEntries = view.getUint16(6 + prefixLen, true)
  if (maxEntries > 2048) return undefined
  return { prefix, startIndex, maxEntries }
}

export function encodeWorldListResponse(result: WorldTreeListResult): Uint8Array {
  const encodedPaths = result.entries.map((e) => utf8Encoder.encode(e.path))
  let total = 10
  for (const pb of encodedPaths) total += 2 + pb.byteLength + 8 + 32
  const out = new Uint8Array(total)
  const view = new DataView(out.buffer)
  view.setUint32(0, result.totalEntries >>> 0, true)
  view.setUint32(4, result.nextIndex >>> 0, true)
  view.setUint16(8, result.entries.length, true)
  let off = 10
  for (let i = 0; i < result.entries.length; i++) {
    const entry = result.entries[i]!
    const pb = encodedPaths[i]!
    view.setUint16(off, pb.byteLength, true)
    off += 2
    out.set(pb, off)
    off += pb.byteLength
    view.setBigUint64(off, BigInt(Math.max(0, Math.floor(entry.size))), true)
    off += 8
    out.set(entry.contentHash.byteLength === 32 ? entry.contentHash : ZERO_HASH, off)
    off += 32
  }
  return out
}

export function encodeWorldReadRequest(path: string, offset: number, len: number): Uint8Array {
  const pb = utf8Encoder.encode(path)
  const out = new Uint8Array(2 + pb.byteLength + 8)
  const view = new DataView(out.buffer)
  view.setUint16(0, pb.byteLength, true)
  out.set(pb, 2)
  view.setUint32(2 + pb.byteLength, offset >>> 0, true)
  view.setUint32(6 + pb.byteLength, len >>> 0, true)
  return out
}

export function parseWorldReadRequest(
  payload: Uint8Array,
): { path: string; offset: number; len: number } | undefined {
  if (payload.byteLength < 11) return undefined
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const pathLen = view.getUint16(0, true)
  if (pathLen === 0 || pathLen > 256 || payload.byteLength !== 2 + pathLen + 8) return undefined
  let path: string
  try {
    path = utf8Decoder.decode(payload.subarray(2, 2 + pathLen))
  } catch {
    return undefined
  }
  if (!isValidWorldFilePath(path)) return undefined
  const offset = view.getUint32(2 + pathLen, true)
  const len = view.getUint32(6 + pathLen, true)
  if (len === 0 || len > MAX_WORLD_READ_CHUNK) return undefined
  return { path, offset, len }
}

export function encodeWorldReadResponse(totalSize: number, slice: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + slice.byteLength)
  const view = new DataView(out.buffer)
  view.setBigUint64(0, BigInt(Math.max(0, Math.floor(totalSize))), true)
  out.set(slice, 8)
  return out
}

export function encodeWorldWriteRequest(
  path: string,
  offset: number,
  totalLen: number,
  chunk: Uint8Array,
): Uint8Array {
  const pb = utf8Encoder.encode(path)
  const out = new Uint8Array(2 + pb.byteLength + 8 + chunk.byteLength)
  const view = new DataView(out.buffer)
  view.setUint16(0, pb.byteLength, true)
  out.set(pb, 2)
  view.setUint32(2 + pb.byteLength, offset >>> 0, true)
  view.setUint32(6 + pb.byteLength, totalLen >>> 0, true)
  out.set(chunk, 10 + pb.byteLength)
  return out
}

export function parseWorldWriteRequest(
  payload: Uint8Array,
): { path: string; offset: number; totalLen: number; chunk: Uint8Array } | undefined {
  if (payload.byteLength < 11 || payload.byteLength > MAX_IO_PAYLOAD) return undefined
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const pathLen = view.getUint16(0, true)
  if (pathLen === 0 || pathLen > 256 || 2 + pathLen + 8 > payload.byteLength) return undefined
  let path: string
  try {
    path = utf8Decoder.decode(payload.subarray(2, 2 + pathLen))
  } catch {
    return undefined
  }
  if (!isValidWorldFilePath(path)) return undefined
  const offset = view.getUint32(2 + pathLen, true)
  const totalLen = view.getUint32(6 + pathLen, true)
  const chunk = payload.subarray(10 + pathLen)
  if (totalLen > MAX_WORLD_FILE_BYTES) return undefined
  if (offset > totalLen || offset + chunk.byteLength > totalLen) return undefined
  if (totalLen > 0 && chunk.byteLength === 0) return undefined
  return { path, offset, totalLen, chunk }
}

export function encodeWorldWriteResponse(
  committed: boolean,
  contentHash: Uint8Array | undefined,
  usedBytes: number,
  quotaBytes: number,
): Uint8Array {
  const out = new Uint8Array(41)
  const view = new DataView(out.buffer)
  out[0] = committed ? 1 : 0
  out.set(committed && contentHash?.byteLength === 32 ? contentHash : ZERO_HASH, 1)
  view.setUint32(33, Math.ceil(usedBytes / 1024) >>> 0, true)
  view.setUint32(37, Math.floor(quotaBytes / 1024) >>> 0, true)
  return out
}

export function encodeWorldDeleteRequest(path: string): Uint8Array {
  const pb = utf8Encoder.encode(path)
  const out = new Uint8Array(2 + pb.byteLength)
  new DataView(out.buffer).setUint16(0, pb.byteLength, true)
  out.set(pb, 2)
  return out
}

export function parseWorldDeleteRequest(payload: Uint8Array): { path: string } | undefined {
  if (payload.byteLength < 3) return undefined
  const pathLen = new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint16(0, true)
  if (pathLen === 0 || pathLen > 256 || payload.byteLength !== 2 + pathLen) return undefined
  let path: string
  try {
    path = utf8Decoder.decode(payload.subarray(2, 2 + pathLen))
  } catch {
    return undefined
  }
  if (!isValidWorldFilePath(path)) return undefined
  return { path }
}

export function encodeWorldDeleteResponse(usedBytes: number, quotaBytes: number): Uint8Array {
  const out = new Uint8Array(8)
  const view = new DataView(out.buffer)
  view.setUint32(0, Math.ceil(usedBytes / 1024) >>> 0, true)
  view.setUint32(4, Math.floor(quotaBytes / 1024) >>> 0, true)
  return out
}

// ---- Live WorldTreeSession ----

interface PendingUpload {
  totalLen: number
  received: number
  buf: Uint8Array
}

export interface WorldTreeSessionOptions {
  quotaBytes?: number
  maxFileBytes?: number
  maxFiles?: number
  writable?: boolean
  onDirty?: () => void
}

export class WorldTreeSession {
  readonly localStore: Store
  readonly quotaBytes: number
  readonly maxFileBytes: number
  readonly maxFiles: number

  private readonly deltaStore = new MemoryStore({ copyOnRead: false })
  private readonly uploads = new Map<string, PendingUpload>()
  private remoteStore?: Store
  private rootCid?: CID
  private active = false
  private dirty = false
  private writable: boolean
  private onDirty?: () => void
  private indexCache?: Map<string, WorldTreeFileEntry>
  private totalBytes = 0
  private coreHashHex?: string
  private generation = 0
  private queue: Promise<unknown> = Promise.resolve()

  constructor(localStore: Store, opts: WorldTreeSessionOptions = {}) {
    this.localStore = localStore
    this.quotaBytes = opts.quotaBytes ?? MAX_WORLD_TREE_BYTES
    this.maxFileBytes = opts.maxFileBytes ?? MAX_WORLD_FILE_BYTES
    this.maxFiles = opts.maxFiles ?? MAX_WORLD_FILES
    this.writable = opts.writable ?? true
    this.onDirty = opts.onDirty
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private createOverlayStore(): Store {
    const delta = this.deltaStore
    const local = this.localStore
    const getRemote = () => this.remoteStore
    return {
      async get(hash: Hash): Promise<Uint8Array | null> {
        const d = await delta.get(hash)
        if (d) return d
        const l = await local.get(hash)
        if (l) return l
        const remote = getRemote()
        if (!remote) return null
        const r = await remote.get(hash)
        if (r) {
          void local.put(hash, r).catch(() => {})
        }
        return r
      },
      async has(hash: Hash): Promise<boolean> {
        if (await delta.has(hash)) return true
        if (await local.has(hash)) return true
        const remote = getRemote()
        return remote ? remote.has(hash) : false
      },
      async put(hash: Hash, data: Uint8Array): Promise<boolean> {
        return delta.put(hash, data)
      },
      async delete(hash: Hash): Promise<boolean> {
        return delta.delete(hash)
      },
    }
  }

  private tree(): HashTree {
    return new HashTree({ store: this.createOverlayStore(), chunkSize: SAVE_CHUNK_SIZE, compress: true })
  }

  isActive(): boolean {
    return this.active
  }

  isDirty(): boolean {
    return this.dirty
  }

  isWritable(): boolean {
    return this.writable
  }

  getRootCid(): CID | undefined {
    return this.rootCid
  }

  getUsage(): { usedBytes: number; quotaBytes: number; fileCount: number } {
    return {
      usedBytes: this.totalBytes,
      quotaBytes: this.quotaBytes,
      fileCount: this.indexCache?.size ?? 0,
    }
  }

  setWritable(writable: boolean): void {
    this.writable = writable
    if (!writable) this.uploads.clear()
  }

  setRemoteStore(remoteStore?: Store): void {
    this.remoteStore = remoteStore
  }

  getRemoteStore(): Store | undefined {
    return this.remoteStore
  }

  reset(): Promise<void> {
    return this.enqueue(async () => {
      this.deltaStore.clear()
      this.uploads.clear()
      this.rootCid = undefined
      this.active = false
      this.dirty = false
      this.indexCache = undefined
      this.totalBytes = 0
      this.coreHashHex = undefined
      this.generation++
    })
  }

  attachRoot(cid: CID, remoteStore?: Store): Promise<void> {
    return this.enqueue(async () => {
      this.deltaStore.clear()
      this.uploads.clear()
      this.rootCid = cid
      if (remoteStore !== undefined) this.remoteStore = remoteStore
      this.active = true
      this.dirty = false
      this.indexCache = undefined
      this.totalBytes = 0
      this.coreHashHex = undefined
      this.generation++
    })
  }

  private async ensureIndex(): Promise<Map<string, WorldTreeFileEntry>> {
    if (this.indexCache) return this.indexCache
    const map = new Map<string, WorldTreeFileEntry>()
    let sum = 0
    if (this.rootCid) {
      const tree = this.tree()
      const walk = async (dirCid: CID, prefix: string, depth: number): Promise<void> => {
        if (depth > MAX_WORLD_DEPTH) return
        const items = await tree.listDirectory(dirCid)
        for (const item of items) {
          const full = prefix ? `${prefix}/${item.name}` : item.name
          if (full === META_DIR || full.startsWith(`${META_DIR}/`) || full === WORLD_CORE_PATH) {
            continue
          }
          if (item.type === LinkType.Dir) {
            await walk(item.cid, full, depth + 1)
          } else if (isValidWorldFilePath(full)) {
            const contentHash = contentHashFromMeta(item.meta, item.cid.hash)
            map.set(full, { path: full, cid: item.cid, size: item.size, contentHash })
            sum += item.size
          }
        }
      }
      await walk(this.rootCid, '', 0)
    }
    this.indexCache = map
    this.totalBytes = sum
    return map
  }

  list(
    prefix: string,
    startIndex: number,
    maxEntries = 0,
    maxPayloadBytes = MAX_IO_PAYLOAD,
  ): Promise<WorldTreeListResult> {
    return this.enqueue(async () => {
      if (!isValidWorldListPrefix(prefix)) {
        throw new WorldTreeError('invalid', 'Invalid list prefix.')
      }
      const index = await this.ensureIndex()
      const matched: WorldTreeListEntry[] = []
      const dirPrefix = prefix ? `${prefix}/` : ''
      for (const entry of index.values()) {
        if (!prefix || entry.path === prefix || entry.path.startsWith(dirPrefix)) {
          matched.push({ path: entry.path, size: entry.size, contentHash: entry.contentHash })
        }
      }
      matched.sort((a, b) => cmpStr(a.path, b.path))
      const totalEntries = matched.length
      if (startIndex >= totalEntries) {
        return { totalEntries, nextIndex: totalEntries, entries: [] }
      }
      const cap = maxEntries > 0 ? Math.min(maxEntries, 2048) : 2048
      const entries: WorldTreeListEntry[] = []
      let bytes = 10
      let idx = startIndex
      while (idx < totalEntries && entries.length < cap) {
        const item = matched[idx]!
        const entryBytes = 2 + utf8Encoder.encode(item.path).byteLength + 8 + 32
        if (bytes + entryBytes > maxPayloadBytes) break
        entries.push(item)
        bytes += entryBytes
        idx++
      }
      return { totalEntries, nextIndex: idx, entries }
    })
  }

  read(path: string, offset: number, len: number): Promise<{ totalSize: number; data: Uint8Array } | null> {
    return this.enqueue(async () => {
      if (!isValidWorldFilePath(path) || len <= 0 || len > MAX_WORLD_READ_CHUNK) {
        throw new WorldTreeError('invalid', 'Invalid world read request.')
      }
      if (!this.rootCid) return null

      const tree = this.tree()
      let entryCid: CID
      let totalSize: number

      const cached = this.indexCache?.get(path)
      if (cached) {
        entryCid = cached.cid
        totalSize = cached.size
      } else {
        // Direct O(depth) resolution without walking unrelated directories.
        const parts = path.split('/')
        const parentPath = parts.slice(0, -1)
        const name = parts[parts.length - 1]!
        let dirCid = this.rootCid
        for (const seg of parentPath) {
          const items = await tree.listDirectory(dirCid)
          const sub = items.find((e) => e.name === seg && e.type === LinkType.Dir)
          if (!sub) return null
          dirCid = sub.cid
        }
        const entries = await tree.listDirectory(dirCid)
        const found = entries.find((e) => e.name === name && e.type !== LinkType.Dir)
        if (!found) return null
        entryCid = found.cid
        totalSize = found.size
      }

      if (offset >= totalSize) {
        return { totalSize, data: new Uint8Array(0) }
      }
      const end = Math.min(totalSize, offset + len)
      const slice = await tree.readFileRange(entryCid, offset, end)
      if (!slice) return null
      return { totalSize, data: slice }
    })
  }

  writeChunk(
    path: string,
    offset: number,
    totalLen: number,
    chunk: Uint8Array,
  ): Promise<WorldTreeWriteResult> {
    return this.enqueue(async () => {
      if (!this.writable) {
        throw new WorldTreeError('denied', 'World tree is read-only in client role.')
      }
      if (!isValidWorldFilePath(path) || totalLen > this.maxFileBytes) {
        throw new WorldTreeError('invalid', 'Invalid world write path or size.')
      }
      if (offset > totalLen || offset + chunk.byteLength > totalLen || (totalLen > 0 && chunk.byteLength === 0)) {
        throw new WorldTreeError('invalid', 'Invalid world write chunk bounds.')
      }

      const index = await this.ensureIndex()
      const existing = index.get(path)
      const replacingBytes = existing?.size ?? 0
      let pendingBytes = 0
      for (const [k, u] of this.uploads) {
        if (k !== path) pendingBytes += u.totalLen
      }
      if (!existing && index.size + this.uploads.size - (this.uploads.has(path) ? 1 : 0) >= this.maxFiles) {
        throw new WorldTreeError('quota', 'World file count limit reached.')
      }
      if (this.totalBytes - replacingBytes + pendingBytes + totalLen > this.quotaBytes) {
        throw new WorldTreeError('quota', 'World storage quota exceeded.')
      }

      let fullData: Uint8Array
      if (offset === 0 && chunk.byteLength === totalLen) {
        this.uploads.delete(path)
        fullData = chunk
      } else {
        if (offset === 0) {
          if (!this.uploads.has(path) && this.uploads.size >= MAX_CONCURRENT_WORLD_UPLOADS) {
            throw new WorldTreeError('quota', 'Too many concurrent chunked world uploads.')
          }
          const buf = new Uint8Array(totalLen)
          buf.set(chunk, 0)
          this.uploads.set(path, { totalLen, received: chunk.byteLength, buf })
          return {
            committed: false,
            usedBytes: this.totalBytes,
            quotaBytes: this.quotaBytes,
          }
        }
        const pending = this.uploads.get(path)
        if (!pending || pending.totalLen !== totalLen || pending.received !== offset) {
          this.uploads.delete(path)
          throw new WorldTreeError('invalid', 'Out-of-order chunked world write.')
        }
        pending.buf.set(chunk, offset)
        pending.received += chunk.byteLength
        if (pending.received < pending.totalLen) {
          return {
            committed: false,
            usedBytes: this.totalBytes,
            quotaBytes: this.quotaBytes,
          }
        }
        this.uploads.delete(path)
        fullData = pending.buf
      }

      const tree = this.tree()
      const contentHash = await sha256(fullData)
      const { cid: fileCid, size } = await tree.putFile(fullData)
      const segments = path.split('/')
      const nextRoot = await setPathEntry(
        tree,
        this.rootCid,
        segments,
        fileCid,
        size,
        fileLinkType(fullData.byteLength),
        { whole_file_hash: toHex(contentHash) },
      )
      this.rootCid = nextRoot
      this.active = true
      this.dirty = true
      this.generation++
      this.totalBytes = this.totalBytes - replacingBytes + size
      index.set(path, { path, cid: fileCid, size, contentHash })
      this.onDirty?.()

      return {
        committed: true,
        contentHash,
        usedBytes: this.totalBytes,
        quotaBytes: this.quotaBytes,
      }
    })
  }

  deleteFile(path: string): Promise<WorldTreeDeleteResult> {
    return this.enqueue(async () => {
      if (!this.writable) {
        throw new WorldTreeError('denied', 'World tree is read-only in client role.')
      }
      if (!isValidWorldFilePath(path)) {
        throw new WorldTreeError('invalid', 'Invalid world delete path.')
      }
      this.uploads.delete(path)
      const index = await this.ensureIndex()
      const existing = index.get(path)
      if (!existing || !this.rootCid) {
        return { deleted: false, usedBytes: this.totalBytes, quotaBytes: this.quotaBytes }
      }
      const tree = this.tree()
      const res = await removePathEntry(tree, this.rootCid, path.split('/'))
      if (!res.changed) {
        return { deleted: false, usedBytes: this.totalBytes, quotaBytes: this.quotaBytes }
      }
      this.rootCid = res.cid
      this.dirty = true
      this.generation++
      this.totalBytes = Math.max(0, this.totalBytes - existing.size)
      index.delete(path)
      this.onDirty?.()
      return { deleted: true, usedBytes: this.totalBytes, quotaBytes: this.quotaBytes }
    })
  }

  commitCore(coreBytes?: Uint8Array): Promise<WorldTreeCommitResult> {
    return this.enqueue(async () => {
      if (coreBytes && coreBytes.byteLength > MAX_SAVE_BYTES) {
        throw new WorldTreeError('invalid', 'Core save exceeds 4 MiB limit.')
      }
      const index = await this.ensureIndex()
      const tree = this.tree()
      let root = this.rootCid ?? (await tree.putDirectory([])).cid

      const hasCore = Boolean(coreBytes && coreBytes.byteLength > 0)
      if (hasCore && coreBytes) {
        const nextCoreHash = toHex(await sha256(coreBytes))
        if (nextCoreHash !== this.coreHashHex || !this.rootCid) {
          const { cid: coreCid, size } = await tree.putFile(coreBytes)
          root = await setPathEntry(
            tree,
            root,
            [WORLD_CORE_PATH],
            coreCid,
            size,
            fileLinkType(coreBytes.byteLength),
            { whole_file_hash: nextCoreHash },
          )
          this.coreHashHex = nextCoreHash
        }
      } else if (this.coreHashHex !== undefined || this.rootCid) {
        const removed = await removePathEntry(tree, root, [WORLD_CORE_PATH])
        if (removed.cid) root = removed.cid
        this.coreHashHex = undefined
      }

      const metaObj: WorldTreeMeta = {
        v: 1,
        core: hasCore ? WORLD_CORE_PATH : null,
        coreSize: coreBytes?.byteLength ?? 0,
        fileCount: index.size,
        totalBytes: this.totalBytes,
      }
      const metaBytes = utf8Encoder.encode(JSON.stringify(metaObj))
      const { cid: metaCid, size: metaSize } = await tree.putFile(metaBytes)
      root = await setPathEntry(
        tree,
        root,
        WORLD_META_PATH.split('/'),
        metaCid,
        metaSize,
        fileLinkType(metaBytes.byteLength),
      )

      this.rootCid = root
      this.active = true
      const retainedHashes = await collectReachableHashes(this.createOverlayStore(), root)
      const allDelta = await collectBlocks(this.deltaStore)
      const newBlocks = new Map<string, Uint8Array>()
      for (const [hex, data] of allDelta) {
        if (retainedHashes.has(hex)) newBlocks.set(hex, data)
      }
      return {
        cid: root,
        nhash: nhashEncode(root),
        newBlocks,
        deltaHashes: Array.from(allDelta.keys()),
        retainedHashes,
        coreSize: metaObj.coreSize,
        totalBytes: this.totalBytes + metaObj.coreSize,
        fileCount: index.size,
        generation: this.generation,
      }
    })
  }

  /**
   * Snapshot every file under `prefix` into a standalone public Hashtree
   * directory inside `targetStore` (stripping `prefix/`), copying only blocks
   * belonging to that subtree without mutating private world files or `world.save`.
   */
  exportSubtree(
    prefix: string,
    targetStore: Store,
  ): Promise<{ cid: CID; nhash: string; fileCount: number; totalBytes: number }> {
    return this.enqueue(async () => {
      if (!isValidWorldListPrefix(prefix)) {
        throw new WorldTreeError('invalid', 'Invalid public export prefix.')
      }
      const index = await this.ensureIndex()
      const srcTree = this.tree()
      const dstTree = new HashTree({ store: targetStore, chunkSize: SAVE_CHUNK_SIZE, compress: true })
      const dirPrefix = prefix ? `${prefix}/` : ''
      const matched: Array<{ relPath: string; entry: WorldTreeFileEntry }> = []

      for (const entry of index.values()) {
        if (!prefix) {
          matched.push({ relPath: entry.path, entry })
        } else if (entry.path === prefix) {
          const leaf = prefix.split('/').pop()!
          matched.push({ relPath: leaf, entry })
        } else if (entry.path.startsWith(dirPrefix)) {
          matched.push({ relPath: entry.path.slice(dirPrefix.length), entry })
        }
      }
      matched.sort((a, b) => cmpStr(a.relPath, b.relPath))

      let root: CID = (await dstTree.putDirectory([])).cid
      let totalBytes = 0
      let exportedFiles = 0
      for (const item of matched) {
        if (!isValidWorldFilePath(item.relPath)) continue
        const data = await srcTree.readFile(item.entry.cid, { maxBytes: this.maxFileBytes })
        if (!data) continue
        const hash = await sha256(data)
        const { cid: fileCid, size } = await dstTree.putFile(data)
        root = await setPathEntry(
          dstTree,
          root,
          item.relPath.split('/'),
          fileCid,
          size,
          fileLinkType(data.byteLength),
          { whole_file_hash: toHex(hash) },
        )
        totalBytes += size
        exportedFiles++
      }
      return {
        cid: root,
        nhash: nhashEncode(root),
        fileCount: exportedFiles,
        totalBytes,
      }
    })
  }

  /**
   * Drop immutable blocks already persisted to `localStore` from the in-memory
   * delta buffer, clearing `dirty` only if no newer writes occurred in flight.
   */
  acknowledgeCommitted(
    committedHashes: Iterable<string>,
    generation: number,
    persistedHashes?: Iterable<string>,
  ): Promise<void> {
    return this.enqueue(async () => {
      // If newer writes raced while IDB was committing, only delete blocks that were
      // actually written to localStore; deleting unreachable deltaHashes could erase a
      // block recreated by the concurrent write!
      const toDelete =
        this.generation === generation || !persistedHashes ? committedHashes : persistedHashes
      for (const hex of toDelete) {
        await this.deltaStore.delete(fromHex(hex))
      }
      if (this.generation === generation) {
        this.dirty = false
      }
    })
  }
}
