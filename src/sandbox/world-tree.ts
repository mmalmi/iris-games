/**
 * Structured Hashtree world save container (`IHT1`), Merkle tree diffing,
 * and causal multi-writer snapshot merge for `wasm-v1` games.
 *
 * Games may emit either an opaque save blob (stored as 48 KiB CHK chunks) or
 * a canonical `IHT1` table of `(path, bytes)` entries (stored as a nested
 * Hashtree directory so unchanged models, planets, spatial cells, and plans
 * reuse identical block hashes across local IDB, Blossom, and FIPS peer sync).
 */
import {
  HashTree,
  LinkType,
  decodeTreeNode,
  decryptObject,
  sha256,
  toHex,
  tryDecodeTreeNode,
  type CID,
  type DirEntry,
  type Hash,
  type Store,
} from '@hashtree/core'
import { MAX_SAVE_BYTES } from './abi.ts'

export const TREE_SAVE_MAGIC = new Uint8Array([0x49, 0x48, 0x54, 0x31]) // "IHT1"
export const SAVE_CHUNK_SIZE = 48 * 1024
export const MAX_TREE_ENTRIES = 4096
export const MAX_TREE_PATH_BYTES = 256

export const META_DIR = '.hashtree'
export const ROOT_META_PATH = '.hashtree/root.json'
export const TOMBSTONE_PREFIX = '.hashtree/tombstones'

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export interface TreeContainerEntry {
  path: string
  data: Uint8Array
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function isValidTreePath(path: string): boolean {
  if (!path || path.startsWith('/') || path.endsWith('/') || path.includes('//')) return false
  const encoded = utf8Encoder.encode(path)
  if (encoded.byteLength === 0 || encoded.byteLength > MAX_TREE_PATH_BYTES) return false
  for (let i = 0; i < encoded.byteLength; i++) {
    const b = encoded[i]!
    if (b < 0x20 || b === 0x7f || b === 0x5c) return false
  }
  const parts = path.split('/')
  return parts.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
}

export function isTreeContainer(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 8 &&
    bytes[0] === TREE_SAVE_MAGIC[0] &&
    bytes[1] === TREE_SAVE_MAGIC[1] &&
    bytes[2] === TREE_SAVE_MAGIC[2] &&
    bytes[3] === TREE_SAVE_MAGIC[3]
  )
}

export function encodeTreeContainer(entries: readonly TreeContainerEntry[]): Uint8Array {
  if (entries.length === 0 || entries.length > MAX_TREE_ENTRIES) {
    throw Error(`Tree container must have 1..${MAX_TREE_ENTRIES} entries.`)
  }
  const sorted = entries
    .map((entry) => {
      if (!isValidTreePath(entry.path)) throw Error(`Invalid tree container path: ${entry.path}`)
      return {
        path: entry.path,
        pathBytes: utf8Encoder.encode(entry.path),
        data: entry.data,
      }
    })
    .sort((a, b) => cmpStr(a.path, b.path))

  let total = 8
  for (let i = 0; i < sorted.length; i++) {
    const item = sorted[i]!
    if (i > 0 && sorted[i - 1]!.path === item.path) {
      throw Error(`Duplicate tree container path: ${item.path}`)
    }
    total += 2 + item.pathBytes.byteLength + 4 + item.data.byteLength
    if (total > MAX_SAVE_BYTES) {
      throw Error('Tree container exceeds 4 MiB save limit.')
    }
  }

  const out = new Uint8Array(total)
  const view = new DataView(out.buffer)
  out.set(TREE_SAVE_MAGIC, 0)
  view.setUint32(4, sorted.length, true)
  let off = 8
  for (const item of sorted) {
    view.setUint16(off, item.pathBytes.byteLength, true)
    off += 2
    out.set(item.pathBytes, off)
    off += item.pathBytes.byteLength
    view.setUint32(off, item.data.byteLength, true)
    off += 4
    out.set(item.data, off)
    off += item.data.byteLength
  }
  return out
}

export function decodeTreeContainer(bytes: Uint8Array): TreeContainerEntry[] {
  if (!isTreeContainer(bytes) || bytes.byteLength > MAX_SAVE_BYTES) {
    throw Error('Invalid tree save container header.')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const count = view.getUint32(4, true)
  if (count === 0 || count > MAX_TREE_ENTRIES) {
    throw Error('Invalid tree save container entry count.')
  }
  const entries: TreeContainerEntry[] = []
  let off = 8
  let prevPath = ''
  for (let i = 0; i < count; i++) {
    if (off + 2 > bytes.byteLength) throw Error('Truncated tree save path length.')
    const pathLen = view.getUint16(off, true)
    off += 2
    if (pathLen === 0 || pathLen > MAX_TREE_PATH_BYTES || off + pathLen + 4 > bytes.byteLength) {
      throw Error('Invalid tree save path.')
    }
    const path = utf8Decoder.decode(bytes.subarray(off, off + pathLen))
    off += pathLen
    if (!isValidTreePath(path)) throw Error(`Invalid tree save path: ${path}`)
    if (i > 0 && cmpStr(prevPath, path) >= 0) {
      throw Error('Tree save container entries must be strictly sorted and unique.')
    }
    prevPath = path
    const dataLen = view.getUint32(off, true)
    off += 4
    if (off + dataLen > bytes.byteLength) throw Error('Truncated tree save entry payload.')
    entries.push({ path, data: bytes.slice(off, off + dataLen) })
    off += dataLen
  }
  if (off !== bytes.byteLength) throw Error('Unexpected trailing bytes in tree save container.')
  return entries
}

interface DirNode {
  files: Map<string, Uint8Array>
  dirs: Map<string, DirNode>
}

function makeDirNode(): DirNode {
  return { files: new Map(), dirs: new Map() }
}

async function writeDirNode(
  tree: HashTree,
  node: DirNode,
  prefix = '',
): Promise<{ cid: CID; size: number }> {
  const entries: DirEntry[] = []
  for (const name of Array.from(node.files.keys()).sort(cmpStr)) {
    const data = node.files.get(name)!
    const { cid, size } = await tree.putFile(data)
    const fullPath = prefix ? `${prefix}/${name}` : name
    const isMeta = fullPath === META_DIR || fullPath.startsWith(`${META_DIR}/`)
    const meta = isMeta ? undefined : { whole_file_hash: toHex(await sha256(data)) }
    const type = data.byteLength <= SAVE_CHUNK_SIZE ? LinkType.Blob : LinkType.File
    entries.push({ name, cid, size, type, ...(meta ? { meta } : {}) })
  }
  for (const name of Array.from(node.dirs.keys()).sort(cmpStr)) {
    const childPrefix = prefix ? `${prefix}/${name}` : name
    const child = await writeDirNode(tree, node.dirs.get(name)!, childPrefix)
    entries.push({ name, cid: child.cid, size: child.size, type: LinkType.Dir })
  }
  entries.sort((a, b) => cmpStr(a.name, b.name))
  return tree.putDirectory(entries)
}

/**
 * Store save bytes in a Hashtree store.
 * - `IHT1` containers become nested Hashtree directories with per-entry CHK
 *   encryption, giving automatic deduplication across unchanged subtrees.
 * - Opaque save blobs are chunked at `SAVE_CHUNK_SIZE` (48 KiB) so partial
 *   changes avoid rewriting a single 2 MiB block and fit within FIPS block sync.
 */
export async function putSaveTree(
  store: Store,
  bytes: Uint8Array,
): Promise<{ cid: CID; sharded: boolean }> {
  const tree = new HashTree({ store, chunkSize: SAVE_CHUNK_SIZE, compress: true })
  if (!isTreeContainer(bytes)) {
    const { cid } = await tree.putFile(bytes)
    return { cid, sharded: false }
  }
  const entries = decodeTreeContainer(bytes)
  const root = makeDirNode()
  for (const entry of entries) {
    const parts = entry.path.split('/')
    let cur = root
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]!
      if (cur.files.has(seg)) throw Error(`Path conflicts with file segment: ${entry.path}`)
      let next = cur.dirs.get(seg)
      if (!next) {
        next = makeDirNode()
        cur.dirs.set(seg, next)
      }
      cur = next
    }
    const leaf = parts[parts.length - 1]!
    if (cur.dirs.has(leaf)) throw Error(`File conflicts with directory segment: ${entry.path}`)
    cur.files.set(leaf, entry.data)
  }
  const { cid } = await writeDirNode(tree, root)
  return { cid, sharded: true }
}

/**
 * Read either a single-file Hashtree save or a sharded `IHT1` Hashtree
 * directory back into save bytes.
 */
export async function readSaveTree(
  store: Store,
  cid: CID,
  maxBytes = MAX_SAVE_BYTES,
): Promise<Uint8Array | undefined> {
  const tree = new HashTree({ store })
  const isDir = await tree.isDirectory(cid)
  if (!isDir) {
    const plain = await tree.readFile(cid, { maxBytes })
    return plain && plain.byteLength ? plain : undefined
  }
  const entries: TreeContainerEntry[] = []
  let remaining = maxBytes
  const walk = async (dirCid: CID, prefix: string, depth: number): Promise<void> => {
    if (depth > 16) throw Error('Tree save directory depth limit exceeded.')
    const items = await tree.listDirectory(dirCid)
    items.sort((a, b) => cmpStr(a.name, b.name))
    for (const item of items) {
      const fullPath = prefix ? `${prefix}/${item.name}` : item.name
      if (!isValidTreePath(fullPath)) throw Error(`Invalid tree save path: ${fullPath}`)
      if (item.type === LinkType.Dir) {
        await walk(item.cid, fullPath, depth + 1)
      } else {
        if (entries.length >= MAX_TREE_ENTRIES) throw Error('Tree save entry limit exceeded.')
        const data = await tree.readFile(item.cid, { maxBytes: remaining })
        if (!data) throw Error(`Missing tree save entry: ${fullPath}`)
        remaining -= data.byteLength
        if (remaining < 0) throw Error('Tree save exceeds byte limit.')
        entries.push({ path: fullPath, data })
      }
    }
  }
  await walk(cid, '', 0)
  if (entries.length === 0) return undefined
  return encodeTreeContainer(entries)
}

export interface TreeDiffBlock {
  hash: Hash
  hex: string
  data: Uint8Array
}

export interface TreeDiffResult {
  blocks: TreeDiffBlock[]
  skippedSubtrees: number
}

/**
 * Merkle tree diff with subtree pruning (mirrors `hashtree-core`'s `tree_diff`).
 * Walks `rootCid` top-down, skipping any subtree whose root hash is already in
 * `knownHashes`, and returns missing blocks in bottom-up (children before parent)
 * order so remote stores never observe dangling roots.
 */
export async function collectTreeDiffBlocks(
  store: Store,
  rootCid: CID,
  knownHashes: ReadonlySet<string>,
  options: {
    remoteHas?: (hash: Hash) => Promise<boolean>
    fallbackStore?: Store
    onRemotePresent?: (hex: string) => void
  } = {},
): Promise<TreeDiffResult> {
  const visited = new Set<string>()
  const blocks: TreeDiffBlock[] = []
  let skippedSubtrees = 0

  const visit = async (hash: Hash, key?: Uint8Array): Promise<void> => {
    const hex = toHex(hash)
    if (visited.has(hex)) return
    visited.add(hex)
    if (knownHashes.has(hex)) {
      skippedSubtrees++
      return
    }
    let raw = await store.get(hash)
    if (!raw) {
      // Untouched lazily-pulled World Tree subtrees may remain remote without ever
      // being fetched into local IDB; skip if already present on the destination remote.
      if (options.remoteHas && (await options.remoteHas(hash).catch(() => false))) {
        options.onRemotePresent?.(hex)
        skippedSubtrees++
        return
      }
      if (options.fallbackStore) {
        raw = await options.fallbackStore.get(hash)
      }
    }
    if (!raw) throw Error(`Missing block during tree diff: ${hex}`)
    const isCompressedLeaf = key !== undefined && key.length === 33 && (key[0] === 3 || key[0] === 4)
    if (!isCompressedLeaf) {
      let plaintext = raw
      if (key) {
        try {
          plaintext = await decryptObject(raw, key)
        } catch {
          plaintext = raw
        }
      }
      const node = tryDecodeTreeNode(plaintext)
      if (node) {
        for (const link of node.links) {
          await visit(link.hash, link.key)
        }
      }
    }
    blocks.push({ hash, hex, data: raw })
  }

  await visit(rootCid.hash, rootCid.key)
  return { blocks, skippedSubtrees }
}

/**
 * Push only blocks missing from `knownHashes` to `remote`, pruning unchanged
 * Merkle subtrees and recording uploaded hashes once confirmed.
 */
export async function pushTreeDiff(
  source: Store,
  rootCid: CID,
  remote: Store,
  knownHashes?: Set<string>,
  concurrency = 4,
  fallbackStore?: Store,
): Promise<{ uploaded: number; skippedSubtrees: number; uploadedBytes: number }> {
  const known = knownHashes ?? new Set<string>()
  const { blocks, skippedSubtrees } = await collectTreeDiffBlocks(source, rootCid, known, {
    remoteHas: (hash) => remote.has(hash),
    fallbackStore,
    onRemotePresent: knownHashes ? (hex) => rememberBoundedHash(knownHashes, hex) : undefined,
  })
  if (blocks.length === 0) {
    return { uploaded: 0, skippedSubtrees, uploadedBytes: 0 }
  }
  let uploadedBytes = 0
  // Upload leaf/child blocks concurrently, then commit the root block last.
  const children = blocks.slice(0, -1)
  const rootBlock = blocks[blocks.length - 1]!
  const limit = Math.max(1, Math.min(concurrency, children.length || 1))
  let nextIdx = 0
  const workers = Array.from({ length: limit }, async () => {
    while (nextIdx < children.length) {
      const idx = nextIdx++
      const block = children[idx]!
      await remote.put(block.hash, block.data)
      uploadedBytes += block.data.byteLength
      if (knownHashes) {
        rememberBoundedHash(knownHashes, block.hex)
      }
    }
  })
  await Promise.all(workers)
  await remote.put(rootBlock.hash, rootBlock.data)
  uploadedBytes += rootBlock.data.byteLength
  if (knownHashes) {
    rememberBoundedHash(knownHashes, rootBlock.hex)
  }
  return { uploaded: blocks.length, skippedSubtrees, uploadedBytes }
}

const MAX_KNOWN_HASHES = 8192

export function rememberBoundedHash(set: Set<string>, hex: string): void {
  if (set.has(hex)) return
  if (set.size >= MAX_KNOWN_HASHES) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
  set.add(hex)
}

/**
 * Causal multi-writer merge for sharded `IHT1` world snapshots.
 * Mirrors `@hashtree/merge`'s `mergeCausalSnapshots` (maximal causal frontier,
 * `.hashtree/root.json`, `.hashtree/tombstones/<path>`, content-hash convergence,
 * and order-independent conflict provenance).
 */
export interface WorldCausalObservation {
  seq: number
  rootCid: string
}

export interface WorldCausalRootMeta {
  schema: 1
  driveId?: string
  writerId: string
  seq: number
  publishedAt: number
  rootCid: string
  dckGeneration?: number
  observed: Record<string, WorldCausalObservation>
  localOnly?: boolean
}

export interface WorldCausalConflict {
  path: string
  kind: 'write_write' | 'write_delete'
  entries: Array<{ writerId: string; seq: number; rootCid: string; contentHash: string; data: Uint8Array }>
  tombstone?: { writerId: string; seq: number; rootCid: string; tombstonedAt: number }
}

export interface MergedWorldTree {
  bytes: Uint8Array
  entries: TreeContainerEntry[]
  tombstones: Array<{ path: string; tombstonedAt: number; writerId: string }>
  conflicts: WorldCausalConflict[]
}

export interface WorldTreeSnapshotInput {
  writerId: string
  rootCid: string
  publishedAt: number
  bytes: Uint8Array
}

export function tombstonePath(path: string): string {
  return `${TOMBSTONE_PREFIX}/${path.replace(/^\/+|\/+$/g, '')}`
}

export function originalPathFromTombstone(path: string): string | undefined {
  const prefix = `${TOMBSTONE_PREFIX}/`
  return path.startsWith(prefix) ? path.slice(prefix.length) : undefined
}

/**
 * Encode `.hashtree/root.json` in `iris-drive`'s `DriveRootMeta` schema 1
 * format so sharded world directories can be inspected and merged directly by
 * `iris-drive`, `iris-drive-web`, and `hashtree-merge`.
 */
export function encodeCausalRootMeta(meta: WorldCausalRootMeta): Uint8Array {
  const observed: Record<string, { app_key_seq: number; root_cid: string }> = {}
  for (const key of Object.keys(meta.observed).sort(cmpStr)) {
    const o = meta.observed[key]!
    observed[key] = { app_key_seq: o.seq, root_cid: o.rootCid }
  }
  return utf8Encoder.encode(
    JSON.stringify({
      schema: 1,
      drive_id: meta.driveId ?? 'world',
      app_key_pubkey: meta.writerId,
      app_key_seq: meta.seq,
      dck_generation: meta.dckGeneration ?? 1,
      ...(meta.localOnly ? { local_only: true } : {}),
      ...(meta.rootCid ? { root_cid: meta.rootCid } : {}),
      observed,
      created_at: meta.publishedAt,
    }),
  )
}

export function decodeCausalRootMeta(bytes: Uint8Array): WorldCausalRootMeta | undefined {
  try {
    const raw = JSON.parse(utf8Decoder.decode(bytes)) as Record<string, unknown>
    if (!raw || raw.schema !== 1) return undefined
    const writerId =
      typeof raw.app_key_pubkey === 'string'
        ? raw.app_key_pubkey
        : typeof raw.device_id === 'string'
          ? raw.device_id
          : typeof raw.writerId === 'string'
            ? raw.writerId
            : ''
    const seqRaw =
      typeof raw.app_key_seq === 'number'
        ? raw.app_key_seq
        : typeof raw.device_seq === 'number'
          ? raw.device_seq
          : typeof raw.seq === 'number'
            ? raw.seq
            : undefined
    const pubRaw =
      typeof raw.created_at === 'number'
        ? raw.created_at
        : typeof raw.publishedAt === 'number'
          ? raw.publishedAt
          : undefined
    const rootCid =
      typeof raw.root_cid === 'string'
        ? raw.root_cid
        : typeof raw.rootCid === 'string'
          ? raw.rootCid
          : ''
    if (!writerId || seqRaw === undefined || pubRaw === undefined) {
      return undefined
    }
    const observed: Record<string, WorldCausalObservation> = {}
    if (raw.observed && typeof raw.observed === 'object') {
      for (const [k, v] of Object.entries(raw.observed as Record<string, unknown>)) {
        if (!v || typeof v !== 'object') continue
        const obj = v as Record<string, unknown>
        const oSeq =
          typeof obj.app_key_seq === 'number'
            ? obj.app_key_seq
            : typeof obj.device_seq === 'number'
              ? obj.device_seq
              : typeof obj.seq === 'number'
                ? obj.seq
                : undefined
        const oCid =
          typeof obj.root_cid === 'string'
            ? obj.root_cid
            : typeof obj.rootCid === 'string'
              ? obj.rootCid
              : undefined
        if (oSeq !== undefined && oCid !== undefined) {
          observed[k] = {
            seq: Math.max(0, Math.floor(oSeq)),
            rootCid: oCid,
          }
        }
      }
    }
    const localOnly = raw.local_only === true || raw.localOnly === true
    return {
      schema: 1,
      ...(typeof raw.drive_id === 'string' ? { driveId: raw.drive_id } : {}),
      writerId,
      seq: Math.max(0, Math.floor(seqRaw)),
      publishedAt: Math.floor(pubRaw),
      rootCid,
      ...(typeof raw.dck_generation === 'number' ? { dckGeneration: raw.dck_generation } : {}),
      observed,
      ...(localOnly ? { localOnly: true } : {}),
    }
  } catch {
    return undefined
  }
}

const HEX_64 = /^[0-9a-fA-F]{64}$/

function cidIdentityMatches(left: string, right: string): boolean {
  if (left === right) return true
  const parseHash = (cid: string): string | undefined => {
    const colon = cid.indexOf(':')
    if (colon === -1) return HEX_64.test(cid) ? cid.toLowerCase() : undefined
    const h = cid.slice(0, colon)
    const k = cid.slice(colon + 1)
    return HEX_64.test(h) && HEX_64.test(k) ? h.toLowerCase() : undefined
  }
  const lh = parseHash(left)
  const rh = parseHash(right)
  return lh !== undefined && lh === rh
}

function refCovers(seq: number, cid: string, candSeq: number, candCid: string): boolean {
  if (seq === 0 || candSeq === 0 || seq === candSeq) return cidIdentityMatches(cid, candCid)
  return seq > candSeq
}

function isCausal(meta: WorldCausalRootMeta): boolean {
  return meta.seq > 0 || Object.keys(meta.observed).length > 0
}

function rootObserves(newer: WorldCausalRootMeta, cand: WorldCausalRootMeta): boolean {
  if (cidIdentityMatches(newer.rootCid, cand.rootCid)) return true
  if (newer.writerId === cand.writerId && newer.seq > 0 && cand.seq > 0 && newer.seq > cand.seq) {
    return true
  }
  const obs = newer.observed[cand.writerId]
  return obs ? refCovers(obs.seq, obs.rootCid, cand.seq, cand.rootCid) : false
}

type Relation = 'same' | 'left_descends' | 'right_descends' | 'concurrent'

function causalRelation(left: WorldCausalRootMeta, right: WorldCausalRootMeta): Relation {
  if (left.writerId === right.writerId && left.seq > 0 && right.seq > 0 && left.seq !== right.seq) {
    return left.seq > right.seq ? 'left_descends' : 'right_descends'
  }
  if (cidIdentityMatches(left.rootCid, right.rootCid)) return 'same'
  const ld = rootObserves(left, right)
  const rd = rootObserves(right, left)
  if (ld && !rd) return 'left_descends'
  if (!ld && rd) return 'right_descends'
  return 'concurrent'
}

interface WriteCand {
  path: string
  data: Uint8Array
  contentHash: string
  meta: WorldCausalRootMeta
}

interface TombCand {
  path: string
  tombstonedAt: number
  meta: WorldCausalRootMeta
}

function maximalFrontier<T extends { meta: WorldCausalRootMeta }>(items: T[]): T[] {
  const out: T[] = []
  for (let i = 0; i < items.length; i++) {
    const a = items[i]!
    let dominated = false
    for (let j = 0; j < items.length; j++) {
      if (i === j) continue
      if (causalRelation(items[j]!.meta, a.meta) === 'left_descends') {
        dominated = true
        break
      }
    }
    if (!dominated) out.push(a)
  }
  return out
}

function cmpWriteCand(a: WriteCand, b: WriteCand): number {
  return (
    a.meta.publishedAt - b.meta.publishedAt ||
    cmpStr(a.meta.writerId, b.meta.writerId) ||
    a.meta.seq - b.meta.seq ||
    cmpStr(a.meta.rootCid, b.meta.rootCid) ||
    cmpStr(a.contentHash, b.contentHash)
  )
}

function cmpTombCand(a: TombCand, b: TombCand): number {
  return (
    a.tombstonedAt - b.tombstonedAt ||
    cmpStr(a.meta.writerId, b.meta.writerId) ||
    a.meta.seq - b.meta.seq ||
    cmpStr(a.meta.rootCid, b.meta.rootCid)
  )
}

/**
 * Merge multiple authorized writers' `IHT1` sharded world snapshots using
 * maximal causal frontier resolution (order-independent and idempotent).
 */
export async function mergeWorldTreeSnapshots(
  authorizedWriters: Iterable<string>,
  snapshots: readonly WorldTreeSnapshotInput[],
): Promise<MergedWorldTree> {
  const allow = new Set(authorizedWriters)
  const normalWrites = new Map<string, WriteCand[]>()
  const normalTombs = new Map<string, TombCand[]>()
  const localWrites = new Map<string, WriteCand[]>()
  const localTombs = new Map<string, TombCand[]>()

  for (const snap of snapshots) {
    if (!allow.has(snap.writerId) || !isTreeContainer(snap.bytes)) continue
    const decoded = decodeTreeContainer(snap.bytes)
    let meta: WorldCausalRootMeta = {
      schema: 1,
      writerId: snap.writerId,
      seq: 0,
      publishedAt: snap.publishedAt,
      rootCid: snap.rootCid,
      observed: {},
    }
    const metaEntry = decoded.find((e) => e.path === ROOT_META_PATH)
    if (metaEntry) {
      const parsed = decodeCausalRootMeta(metaEntry.data)
      if (parsed && parsed.writerId === snap.writerId) {
        meta = { ...parsed, rootCid: parsed.rootCid || snap.rootCid }
      }
    }
    const wMap = meta.localOnly ? localWrites : normalWrites
    const tMap = meta.localOnly ? localTombs : normalTombs

    for (const entry of decoded) {
      if (entry.path === ROOT_META_PATH) continue
      const tombTarget = originalPathFromTombstone(entry.path)
      if (tombTarget !== undefined) {
        const at = Number(utf8Decoder.decode(entry.data).trim())
        const tombstonedAt = Number.isFinite(at) ? Math.floor(at) : meta.publishedAt
        let list = tMap.get(tombTarget)
        if (!list) {
          list = []
          tMap.set(tombTarget, list)
        }
        list.push({ path: tombTarget, tombstonedAt, meta })
        continue
      }
      if (entry.path === META_DIR || entry.path.startsWith(`${META_DIR}/`)) continue
      const contentHash = toHex(await sha256(entry.data))
      let list = wMap.get(entry.path)
      if (!list) {
        list = []
        wMap.set(entry.path, list)
      }
      list.push({ path: entry.path, data: entry.data, contentHash, meta })
    }
  }

  const winningWrites = new Map<string, WriteCand>()
  const conflictMap = new Map<string, WorldCausalConflict>()

  for (const [path, cands] of normalWrites) {
    const frontier = maximalFrontier(cands)
    if (!frontier.length) continue
    let winner = frontier[0]!
    for (let i = 1; i < frontier.length; i++) {
      if (cmpWriteCand(frontier[i]!, winner) > 0) winner = frontier[i]!
    }
    winningWrites.set(path, winner)

    const causalFrontier = frontier.filter((c) => isCausal(c.meta))
    const divergent =
      causalFrontier.length >= 2 &&
      causalFrontier.slice(1).some((c) => c.contentHash !== causalFrontier[0]!.contentHash)
    if (divergent) {
      const entries = causalFrontier
        .map((c) => ({
          writerId: c.meta.writerId,
          seq: c.meta.seq,
          rootCid: c.meta.rootCid,
          contentHash: c.contentHash,
          data: c.data,
        }))
        .sort(
          (a, b) =>
            cmpStr(a.writerId, b.writerId) ||
            a.seq - b.seq ||
            cmpStr(a.rootCid, b.rootCid) ||
            cmpStr(a.contentHash, b.contentHash),
        )
      conflictMap.set(path, { path, kind: 'write_write', entries })
    }
  }

  const winningTombs = new Map<string, TombCand>()
  for (const [path, cands] of normalTombs) {
    const frontier = maximalFrontier(cands)
    if (!frontier.length) continue
    let winner = frontier[0]!
    for (let i = 1; i < frontier.length; i++) {
      if (cmpTombCand(frontier[i]!, winner) > 0) winner = frontier[i]!
    }
    winningTombs.set(path, winner)
  }

  for (const [path, cands] of localWrites) {
    if (winningWrites.has(path) || winningTombs.has(path)) continue
    const frontier = maximalFrontier(cands)
    if (!frontier.length) continue
    let winner = frontier[0]!
    for (let i = 1; i < frontier.length; i++) {
      if (cmpWriteCand(frontier[i]!, winner) > 0) winner = frontier[i]!
    }
    winningWrites.set(path, winner)
  }

  for (const [path, cands] of localTombs) {
    if (winningWrites.has(path) || winningTombs.has(path)) continue
    const frontier = maximalFrontier(cands)
    if (!frontier.length) continue
    let winner = frontier[0]!
    for (let i = 1; i < frontier.length; i++) {
      if (cmpTombCand(frontier[i]!, winner) > 0) winner = frontier[i]!
    }
    winningTombs.set(path, winner)
  }

  const outEntries: TreeContainerEntry[] = []
  const outTombs: Array<{ path: string; tombstonedAt: number; writerId: string }> = []

  for (const path of Array.from(winningWrites.keys()).sort(cmpStr)) {
    const write = winningWrites.get(path)!
    const tomb = winningTombs.get(path)
    let suppressed = false
    if (tomb) {
      const sameRoot =
        tomb.meta.writerId === write.meta.writerId &&
        cidIdentityMatches(tomb.meta.rootCid, write.meta.rootCid)
      if (!sameRoot) {
        const rel = causalRelation(tomb.meta, write.meta)
        if (rel === 'same' || rel === 'left_descends') {
          suppressed = true
        } else if (rel === 'concurrent') {
          if (isCausal(write.meta) && isCausal(tomb.meta) && !write.meta.localOnly && !tomb.meta.localOnly) {
            const existing = conflictMap.get(path)
            const entrySide = {
              writerId: write.meta.writerId,
              seq: write.meta.seq,
              rootCid: write.meta.rootCid,
              contentHash: write.contentHash,
              data: write.data,
            }
            const detail: WorldCausalConflict = existing ?? {
              path,
              kind: 'write_delete',
              entries: [entrySide],
            }
            detail.kind = 'write_delete'
            detail.tombstone = {
              writerId: tomb.meta.writerId,
              seq: tomb.meta.seq,
              rootCid: tomb.meta.rootCid,
              tombstonedAt: tomb.tombstonedAt,
            }
            conflictMap.set(path, detail)
          }
          suppressed = tomb.tombstonedAt >= write.meta.publishedAt
        }
      }
    }
    if (!suppressed) {
      outEntries.push({ path, data: write.data })
    }
  }

  for (const path of Array.from(winningTombs.keys()).sort(cmpStr)) {
    const tomb = winningTombs.get(path)!
    outTombs.push({ path, tombstonedAt: tomb.tombstonedAt, writerId: tomb.meta.writerId })
    outEntries.push({
      path: tombstonePath(path),
      data: utf8Encoder.encode(String(tomb.tombstonedAt)),
    })
  }

  outEntries.sort((a, b) => cmpStr(a.path, b.path))
  const conflicts = Array.from(conflictMap.keys())
    .sort(cmpStr)
    .map((p) => conflictMap.get(p)!)

  return {
    bytes: outEntries.length > 0 ? encodeTreeContainer(outEntries) : new Uint8Array(0),
    entries: outEntries,
    tombstones: outTombs,
    conflicts,
  }
}

// Re-export decodeTreeNode check utility for callers inspecting raw nodes.
export { decodeTreeNode }
