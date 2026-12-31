import {
  decryptObject,
  hashEquals,
  HashTree,
  LinkType,
  nhashDecode,
  nhashEncode,
  sha256,
  toHex,
} from '@hashtree/core'
import { gameTarget, parseCid } from './haps-address.ts'
import {
  parseAssetSourceUrl,
  parseSandbox,
  sandboxFileLimit,
  sandboxLimits,
  type AssetSource,
  type SandboxSpec,
} from './sandbox/spec.ts'

export type LazyAssetSource = {
  size: number
  digest: string
  read(offset?: number, length?: number, signal?: AbortSignal): Promise<Uint8Array>
}

const lazyAssetRegistry = new WeakMap<Map<string, Uint8Array>, Map<string, LazyAssetSource>>()

export function attachLazyAssets(
  files: Map<string, Uint8Array>,
  lazy: Map<string, LazyAssetSource>,
): Map<string, Uint8Array> {
  if (lazy.size > 0) lazyAssetRegistry.set(files, lazy)
  return files
}

export function getLazyAssets(files: Map<string, Uint8Array>): Map<string, LazyAssetSource> | undefined {
  return lazyAssetRegistry.get(files)
}

const SINGLE_CHUNK_LIMIT = 2 * 1024 * 1024
// Allow a tree root and a partial chunk per file plus local catalog metadata.
export const hapsFileLimit =
  sandboxLimits.total / SINGLE_CHUNK_LIMIT + 2 * (sandboxLimits.assets + sandboxLimits.lazyAssets + 2) + 32
const eventJsonLimit = 16 * 1024
const manifestJsonLimit = 256 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true })
export type LoadProgress = {
  phase: 'discover' | 'download' | 'verify'
  loaded?: number
  total?: number
  filesDone?: number
  filesTotal?: number
}
export type HapsBlockRead = (
  hash: Uint8Array,
  limit: number,
  signal: AbortSignal,
  onChunk?: (bytes: number) => void,
) => Promise<Uint8Array>
type Read = HapsBlockRead

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function content(event: unknown) {
  if (
    !record(event) ||
    event.kind !== 30078 ||
    typeof event.content !== 'string' ||
    event.content.length > eventJsonLimit
  )
    throw Error('Invalid Haps event.')
  const data: unknown = JSON.parse(event.content)
  if (!record(data)) throw Error('Invalid Haps metadata.')
  return data
}

async function checked(hash: Uint8Array, bytes: Uint8Array, limit: number) {
  if (!bytes.length || bytes.length > limit || !hashEquals(await sha256(bytes), hash))
    throw Error('Invalid Haps block.')
  // Network readers can return tiny views of large preallocated buffers.
  return bytes.buffer.byteLength > 2 * bytes.length ? new Uint8Array(bytes) : bytes
}

// Haps stores small files in a single object (at most the default 2 MiB chunk)
// and chunks larger files (> 2 MiB) into a Hashtree file tree.
async function object(
  cid: ReturnType<typeof parseCid>,
  limit: number,
  read: Read,
  signal: AbortSignal,
  onChunk?: (bytes: number) => void,
) {
  signal.throwIfAborted()
  const max = limit + (cid.key ? 28 : 0) // Largest supported encryption overhead, including IV
  const raw = await checked(cid.hash, await read(cid.hash, max, signal, onChunk), max)
  const bytes = cid.key ? await decryptObject(raw, cid.key, { maxSize: limit }) : raw
  signal.throwIfAborted()
  if (bytes.length > limit) throw Error('Oversized Haps object.')
  return bytes
}

// Read a signed Haps file entry. Files <= 2 MiB are read as a single object
// without following inner tree pointers; larger sandbox assets (> 2 MiB) are
// streamed through a strictly bounded HashTree backed by verified SHA-256 reads.
export async function readHapsFileObject(
  cid: ReturnType<typeof parseCid>,
  size: number,
  read: Read,
  signal: AbortSignal,
  onChunk?: (bytes: number) => void,
) {
  if (size <= SINGLE_CHUNK_LIMIT) {
    return object(cid, size, read, signal, onChunk)
  }
  signal.throwIfAborted()
  const chunkLimit = SINGLE_CHUNK_LIMIT + 64
  let lookups = Math.ceil(size / SINGLE_CHUNK_LIMIT) * 2 + 32
  const readonly = async (): Promise<never> => {
    throw Error('Read-only Haps file.')
  }
  const tree = new HashTree({
    store: {
      has: readonly,
      put: readonly,
      delete: readonly,
      async get(hash) {
        signal.throwIfAborted()
        if (--lookups < 0) throw Error('Too many Haps file blocks.')
        return checked(hash, await read(hash, chunkLimit, signal), chunkLimit)
      },
    },
  })
  const out = new Uint8Array(size)
  let offset = 0
  for await (const chunk of tree.readFileStream(cid, { prefetch: 4 })) {
    signal.throwIfAborted()
    if (offset + chunk.byteLength > size) throw Error('Oversized Haps object.')
    out.set(chunk, offset)
    offset += chunk.byteLength
    onChunk?.(chunk.byteLength)
  }
  if (offset !== size) throw Error('Incomplete game file.')
  return out
}

async function readHapsFileRange(
  cid: ReturnType<typeof parseCid>,
  size: number,
  offset: number,
  length: number,
  read: Read,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > size) {
    throw Error('Out-of-bounds package read.')
  }
  if (length === 0) return new Uint8Array(0)
  if (size <= SINGLE_CHUNK_LIMIT) {
    const full = await object(cid, size, read, signal)
    return full.slice(offset, offset + length)
  }
  signal.throwIfAborted()
  const chunkLimit = SINGLE_CHUNK_LIMIT + 64
  let lookups = Math.ceil(length / SINGLE_CHUNK_LIMIT) * 2 + 32
  const readonly = async (): Promise<never> => {
    throw Error('Read-only Haps file.')
  }
  const tree = new HashTree({
    store: {
      has: readonly,
      put: readonly,
      delete: readonly,
      async get(hash) {
        signal.throwIfAborted()
        if (--lookups < 0) throw Error('Too many Haps file blocks.')
        return checked(hash, await read(hash, chunkLimit, signal), chunkLimit)
      },
    },
  })
  const slice = await tree.readFileRange(cid, offset, offset + length)
  signal.throwIfAborted()
  if (!slice || slice.byteLength !== length) throw Error('Incomplete package range read.')
  return slice
}

export function createHapsLazyAsset(
  cid: ReturnType<typeof parseCid>,
  rawCid: string,
  size: number,
  onDemandRead: Read,
): LazyAssetSource {
  let cachedSmall: Uint8Array | undefined
  return {
    size,
    digest: rawCid,
    async read(offset?: number, length?: number, reqSignal?: AbortSignal) {
      const sig = reqSignal ?? AbortSignal.timeout(30_000)
      if (offset === undefined && length === undefined) {
        if (cachedSmall) return cachedSmall
        const bytes = await readHapsFileObject(cid, size, onDemandRead, sig)
        if (bytes.length !== size) throw Error('Incomplete game file.')
        if (size <= SINGLE_CHUNK_LIMIT) cachedSmall = bytes
        return bytes
      }
      const start = offset ?? 0
      const len = length ?? size - start
      if (cachedSmall && start >= 0 && len >= 0 && start + len <= cachedSmall.byteLength) {
        return cachedSmall.slice(start, start + len)
      }
      return readHapsFileRange(cid, size, start, len, onDemandRead, sig)
    },
  }
}

export function createExternalAssetSource(source: AssetSource, onDemandRead: Read): LazyAssetSource {
  const parsed = parseAssetSourceUrl(source.url)
  if (!parsed) throw Error('Invalid asset source URL.')
  return createHapsLazyAsset(parsed.cid, parsed.rawCid, source.size, onDemandRead)
}

export async function readExternalAssetBytes(
  source: AssetSource,
  read: Read,
  signal: AbortSignal,
  onChunk?: (bytes: number) => void,
): Promise<Uint8Array> {
  const parsed = parseAssetSourceUrl(source.url)
  if (!parsed) throw Error('Invalid asset source URL.')
  const bytes = await readHapsFileObject(parsed.cid, source.size, read, signal, onChunk)
  if (bytes.length !== source.size) throw Error('Incomplete game file.')
  return bytes
}

export async function readHapsJson(cid: string, read: Read, signal: AbortSignal, limit = manifestJsonLimit): Promise<unknown> {
  return JSON.parse(decoder.decode(await object(parseCid(cid), limit, read, signal)))
}

export async function readHapsFiles(
  event: unknown,
  read: Read,
  signal: AbortSignal,
  onProgress?: (progress: LoadProgress) => void,
  lazyRead?: Read,
  externalRead?: Read,
) {
  const release = content(event)
  const spec = release.package
  if (
    release.schema !== 'haps.release.v1' ||
    typeof release.manifest !== 'string' ||
    !record(spec) ||
    spec.target !== gameTarget ||
    (spec.commands !== undefined && (!record(spec.commands) || Object.keys(spec.commands).length)) ||
    (spec.dependencies !== undefined && (!Array.isArray(spec.dependencies) || spec.dependencies.length)) ||
    spec.app !== undefined ||
    spec.desktop !== undefined
  )
    throw Error('Select a self-contained Iris game.')

  return readHapsManifest(release.manifest, read, signal, onProgress, lazyRead, externalRead)
}

export async function readHapsManifest(
  cid: string,
  read: Read,
  signal: AbortSignal,
  onProgress?: (progress: LoadProgress) => void,
  lazyRead?: Read,
  externalRead?: Read,
) {
  const manifest = await readHapsJson(cid, read, signal)
  if (!record(manifest) || manifest.schema !== 'haps.files.v1' || !Array.isArray(manifest.files))
    throw Error('Invalid Haps file manifest.')

  const paths = manifest.files.map((f) => (record(f) && typeof f.path === 'string' ? f.path : ''))
  if (!paths.includes('game.json') || !paths.includes('game.wasm')) {
    throw Error('Incomplete game manifest.')
  }
  const maxFiles = sandboxLimits.assets + sandboxLimits.lazyAssets + 2
  if (manifest.files.length > maxFiles) throw Error('Too many files in game manifest.')
  const files = new Map<string, { cid: ReturnType<typeof parseCid>; rawCid: string; size: number }>()
  let totalSize = 0
  for (const file of manifest.files) {
    if (
      !record(file) ||
      typeof file.path !== 'string' ||
      files.has(file.path) ||
      file.executable !== false ||
      typeof file.size !== 'number' ||
      !Number.isSafeInteger(file.size) ||
      file.size < 1
    )
      throw Error('Invalid game file in Haps package.')
    const limit = sandboxFileLimit(file.path)
    if (!limit || file.size > limit) throw Error('Invalid game file in Haps package.')
    totalSize += file.size
    if (totalSize > sandboxLimits.total) throw Error('Game package exceeds size limit.')
    files.set(file.path, { cid: parseCid(file.cid), rawCid: String(file.cid), size: file.size })
  }

  // Read game.json first so package-scoped lazyAssets stay unloaded until requested
  // and external content-addressed assetSources resolve directly without catalog indirection.
  const entries = new Map<string, Uint8Array>()
  const jsonMeta = files.get('game.json')!
  const jsonBytes = await readHapsFileObject(jsonMeta.cid, jsonMeta.size, read, signal)
  if (jsonBytes.length !== jsonMeta.size) throw Error('Incomplete game file.')
  entries.set('game.json', jsonBytes)

  let spec: SandboxSpec | undefined
  let lazyPaths = new Set<string>()
  try {
    spec = parseSandbox(decoder.decode(jsonBytes))
    lazyPaths = new Set(spec.lazyAssets)
  } catch {
    // Keep downstream validation behavior intact for malformed game.json fixtures.
  }

  type EagerTask = {
    name: string
    cid: ReturnType<typeof parseCid>
    size: number
    reader: Read
  }
  const eagerEntries: EagerTask[] = []
  const lazyMap = new Map<string, LazyAssetSource>()
  const onDemandRead = lazyRead ?? read
  const directRead = externalRead ?? read

  if (spec?.assetSources) {
    for (const [name, source] of Object.entries(spec.assetSources)) {
      const parsed = parseAssetSourceUrl(source.url)
      if (!parsed) throw Error('Invalid asset source URL.')
      const packaged = files.get(name)
      if (packaged) {
        if (packaged.size !== source.size || packaged.rawCid !== parsed.rawCid) {
          throw Error('Packaged asset differs from assetSources.')
        }
        continue
      }
      totalSize += source.size
      if (totalSize > sandboxLimits.total) throw Error('Game package exceeds size limit.')
      if (lazyPaths.has(name)) {
        lazyMap.set(name, createHapsLazyAsset(parsed.cid, parsed.rawCid, source.size, directRead))
      } else {
        eagerEntries.push({ name, cid: parsed.cid, size: source.size, reader: directRead })
      }
    }
  }

  for (const [name, meta] of files) {
    if (name === 'game.json') continue
    if (lazyPaths.has(name)) {
      lazyMap.set(name, createHapsLazyAsset(meta.cid, meta.rawCid, meta.size, onDemandRead))
    } else {
      eagerEntries.push({ name, cid: meta.cid, size: meta.size, reader: read })
    }
  }

  const total = jsonMeta.size + eagerEntries.reduce((sum, item) => sum + item.size, 0)
  const filesTotal = 1 + eagerEntries.length
  let loaded = jsonMeta.size
  let filesDone = 1
  onProgress?.({ phase: 'download', loaded, total, filesDone, filesTotal })
  const pending = eagerEntries.values()
  async function loadFiles() {
    for (const { name, cid: fileCid, size, reader } of pending) {
      let fileSeen = 0
      const bytes = await readHapsFileObject(fileCid, size, reader, signal, (delta) => {
        const next = Math.min(size, fileSeen + delta)
        loaded += next - fileSeen
        fileSeen = next
        onProgress?.({ phase: 'download', loaded: Math.min(loaded, total), total, filesDone, filesTotal })
      })
      if (bytes.length !== size) throw Error('Incomplete game file.')
      if (fileSeen < size) loaded += size - fileSeen
      filesDone++
      onProgress?.({ phase: 'download', loaded: Math.min(loaded, total), total, filesDone, filesTotal })
      entries.set(name, bytes)
    }
  }
  await Promise.all([loadFiles(), loadFiles()])
  onProgress?.({ phase: 'verify', loaded: total, total, filesDone: filesTotal, filesTotal })
  return attachLazyAssets(entries, lazyMap)
}

export function hapsBlockPath(hash: Uint8Array) {
  const hex = toHex(hash)
  return 'blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4)
}

export async function openHapsFolder(files: File[], signal: AbortSignal, externalRead?: Read) {
  signal.throwIfAborted()
  if (files.length > hapsFileLimit) throw Error('Select a single game catalog.')
  const selected = new Map(files.map((file) => [file.webkitRelativePath, file]))
  const roots = files.filter((file) => /^[^/]+\/catalog\.json$/.test(file.webkitRelativePath))
  const index = roots[0]
  if (roots.length !== 1 || selected.size !== files.length || index.size > eventJsonLimit)
    throw Error('Invalid Haps catalog.')
  const base = index.webkitRelativePath.slice(0, -'catalog.json'.length)
  const read: Read = async (hash, limit) => {
    const file = selected.get(base + hapsBlockPath(hash))
    if (!file || file.size > limit) throw Error('Missing or oversized local Haps block.')
    return new Uint8Array(await file.arrayBuffer())
  }
  const head = content(JSON.parse(decoder.decode(await index.arrayBuffer())))
  if (head.schema !== 'haps.catalog.v1' || typeof head.root !== 'string') throw Error('Invalid Haps catalog.')
  const catalog = await readHapsJson(head.root, read, signal)
  if (!record(catalog) || !Array.isArray(catalog.releases) || catalog.releases.length !== 1)
    throw Error('Select a catalog with one game release.')
  return readHapsFiles(await readHapsJson(catalog.releases[0], read, signal), read, signal, undefined, read, externalRead)
}

// Haps publishes its catalog as a Hashtree directory. Its block files are
// themselves encrypted and sometimes chunked again by the outer tree.
export function hapsPayloadReader(payload: string, fetchBlock: Read, signal: AbortSignal): Read {
  const name = /^htree:\/\/(nhash1[a-z0-9]{1,128})$/.exec(payload)?.[1]
  if (!name) throw Error('Invalid Haps payload.')
  const root = nhashDecode(name)
  if (nhashEncode(root) !== name) throw Error('Invalid Haps payload.')
  const cache = new Map<string, Promise<Uint8Array>>()
  let remaining = sandboxLimits.total + 64 * 1024 * 1024
  let totalLookups = 32768
  async function readCatalogBlock(hash: Uint8Array, limit: number, abort: AbortSignal) {
    abort.throwIfAborted()
    if (--totalLookups < 0) throw Error('Too many Haps blocks.')
    const key = toHex(hash)
    let pending = cache.get(key)
    if (!pending) {
      if (remaining < limit) throw Error('Haps payload too large.')
      remaining -= limit
      // Tie the shared fetch to the reader's session `signal`, not an individual
      // caller's abort, and evict + refund budget if the fetch fails.
      const fetchPromise = fetchBlock(hash, limit, signal)
        .then((bytes) => {
          remaining += limit - bytes.length
          return checked(hash, bytes, limit)
        })
        .catch((err) => {
          remaining += limit
          if (cache.get(key) === fetchPromise) cache.delete(key)
          throw err
        })
      pending = fetchPromise
      cache.set(key, pending)
    }
    // Retain small directory nodes, never a second copy of the game.
    const data = await pending
    abort.throwIfAborted()
    if (data.length > 64 * 1024 && cache.get(key) === pending) cache.delete(key)
    if (data.length > limit) throw Error('Oversized Haps block.')
    return data
  }
  function tree(limit: number, abort: AbortSignal, stepLookups = 64) {
    const readonly = async (): Promise<never> => {
      throw Error('Read-only catalog.')
    }
    return new HashTree({
      store: {
        has: readonly,
        put: readonly,
        delete: readonly,
        async get(hash) {
          abort.throwIfAborted()
          // Count cache hits too, so repeated fanout links cannot expand forever.
          if (--stepLookups < 0) throw Error('Too many Haps blocks.')
          return readCatalogBlock(hash, limit, abort)
        },
      },
    })
  }
  return async (hash, limit, request, onChunk) => {
    const abort = signal === request ? signal : AbortSignal.any([signal, request])
    const entry = await tree(64 * 1024, abort).resolvePath(root, hapsBlockPath(hash), abort)
    if (!entry || (entry.type !== LinkType.Blob && entry.type !== LinkType.File))
      throw Error('Missing Haps block.')
    let bytes: Uint8Array | null
    if (entry.type === LinkType.Blob) {
      // Single unchunked catalog blob (including unencrypted Haps 0.1.37+ File tree nodes):
      // read raw bytes directly so HashTree.get() never expands an inner File tree node.
      const rawLimit = limit + (entry.cid.key ? 28 : 0)
      const raw = await readCatalogBlock(entry.cid.hash, rawLimit, abort)
      abort.throwIfAborted()
      bytes = entry.cid.key ? await decryptObject(raw, entry.cid.key, { maxSize: limit }) : raw
      if (bytes.byteLength > limit) throw Error('Oversized Haps block.')
    } else {
      bytes = await tree(limit + 28, abort).get(entry.cid, { maxBytes: limit })
    }
    abort.throwIfAborted()
    if (!bytes) throw Error('Missing Haps file.')
    onChunk?.(bytes.byteLength)
    return bytes
  }
}
