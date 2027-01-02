import {
  BlossomStore,
  HashTree,
  MemoryStore,
  nhashEncode,
  toHex,
  type BlossomSigner,
  type CID,
  type Hash,
  type Store,
} from '@hashtree/core'
import { RoutedStore } from '@hashtree/mesh'
import { verifyEvent, type Event, type EventTemplate } from 'nostr-tools/pure'
import { getSharedBlockCache, MAX_CACHE_BLOCK_BYTES, type BoundedBlockStore } from './block-cache.ts'
import {
  lookupBlossomServersSWR,
  mergeOwnBlossomServers,
  resolveAuthorBlossomReadServers,
  type BlossomServerEntry,
} from './blossom-servers.ts'
import {
  formatHtreePictureUrl,
  isHashtreePictureUrl,
  parseHtreePictureUrl,
  SAFE_RASTER_IMAGE_MIMES,
  sanitizeHtreePictureFilename,
  sanitizeHtreePictureUrl,
  sniffRasterImageMime,
  type ParsedHtreePictureUrl,
} from './htree-picture.ts'
import {
  getBlossomServers,
  getRoutedBlockStore,
  getScopedBlobRouter,
} from './pack.ts'
import { isHexPubkey, sanitizePictureUrl } from './publisher-trust.ts'

export {
  formatHtreePictureUrl,
  isHashtreePictureUrl,
  parseHtreePictureUrl,
  SAFE_RASTER_IMAGE_MIMES,
  sanitizeHtreePictureFilename,
  sanitizeHtreePictureUrl,
  sniffRasterImageMime,
  type ParsedHtreePictureUrl,
}

export const DEFAULT_BLOSSOM_WRITE_URL = 'https://upload.iris.to'
export const DEFAULT_BLOSSOM_READ_HOST = 'cdn.iris.to'
export const BLOSSOM_AUTH_KIND = 24242
export const BLOSSOM_AUTH_EXPIRATION_SECONDS = 300
const MAX_HTREE_PICTURE_BYTES = 10 * 1024 * 1024
const routedReadStores = new WeakSet<Store>()

export function isRoutedReadStore(store: Store | undefined): boolean {
  return Boolean(store && (store instanceof RoutedStore || routedReadStores.has(store)))
}

const MIME_EXTENSIONS: Record<string, string> = {
  'image/avif': '.avif',
  'image/bmp': '.bmp',
  'image/gif': '.gif',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
}

export interface HashtreeEventSigner {
  pubkey: string
  signEvent(draft: EventTemplate): Promise<Event> | Event
}

export interface PutEncryptedFileOptions {
  mimeType: string
  fileName: string
  pubkey?: string
  signer?: HashtreeEventSigner
  /** Explicit Blossom override for tests; omit to let the Hashtree instance decide. */
  serverUrl?: string
  serverUrls?: readonly string[]
  discoverOwnServers?: boolean
  signal?: AbortSignal
  onProgress?: (progress: number) => void
  fetchImpl?: typeof fetch
  localStore?: Store | null
}

export interface PutEncryptedFileResult {
  cid: CID
  hash: Hash
  hashHex: string
  nhash: string
  /** Canonical `htree://<nhash>/<filename>` URL (CHK-encrypted, matching Iris Chat). */
  url: string
  mimeType: string
  size: number
  storedLocal: boolean
  /** Blossom servers that accepted the encrypted blocks (empty in P2P-only mode). */
  servers: string[]
}

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

function extensionForMime(mimeType: string, fileName: string): string {
  if (MIME_EXTENSIONS[mimeType]) return MIME_EXTENSIONS[mimeType]
  const dot = fileName.lastIndexOf('.')
  if (dot >= 0) {
    const ext = fileName.slice(dot).toLowerCase()
    if (/^\.[a-z0-9]{1,8}$/.test(ext)) return ext
  }
  return '.png'
}

export function normalizeUploadedBlobUrl(
  rawUrl: unknown,
  hashHex: string,
  mimeType: string,
  fileName: string,
): string {
  if (typeof rawUrl === 'string' && rawUrl.trim()) {
    const safe = sanitizePictureUrl(rawUrl)
    if (!safe) throw new Error('Upload server returned an invalid URL.')
    const parsed = new URL(safe)
    const host = parsed.hostname.toLowerCase()
    if (host === 'blossom.iris.to' || host === 'upload.iris.to') {
      parsed.hostname = DEFAULT_BLOSSOM_READ_HOST
    }
    return parsed.href
  }
  return `https://${DEFAULT_BLOSSOM_READ_HOST}/${hashHex}${extensionForMime(mimeType, fileName)}`
}

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  if (typeof btoa === 'function') {
    let binary = ''
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    }
    return btoa(binary)
  }
  return Buffer.from(bytes).toString('base64')
}

export function createBlossomUploadAuthEvent(
  fileName: string,
  hashHex: string,
  nowSec = Math.floor(Date.now() / 1000),
): EventTemplate {
  const safeName = fileName.trim().split('/').filter(Boolean).pop() || 'blob'
  return {
    kind: BLOSSOM_AUTH_KIND,
    created_at: nowSec,
    content: `Upload ${safeName}`,
    tags: [
      ['t', 'upload'],
      ['x', hashHex],
      ['expiration', String(nowSec + BLOSSOM_AUTH_EXPIRATION_SECONDS)],
    ],
  }
}

function extractUploadError(status: number, bodyText: string, reasonHeader: string | null): string {
  const header = reasonHeader?.trim()
  if (header) return header
  try {
    const parsed = JSON.parse(bodyText) as { error?: unknown; message?: unknown }
    if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim()
    if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim()
  } catch {
    /* Plain text fallback. */
  }
  const plain = bodyText.trim()
  if (plain && plain.length <= 160) return plain
  return `Upload failed (HTTP ${status}).`
}

function validateBlossomUploadResponse(
  status: number,
  bodyText: string,
  reasonHeader: string | null,
  hashHex: string,
): void {
  if (status < 200 || status >= 300) {
    throw new Error(extractUploadError(status, bodyText, reasonHeader))
  }
  if (!bodyText.trim()) return
  try {
    const parsed: unknown = JSON.parse(bodyText)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const descriptor = parsed as { sha256?: unknown }
      if (typeof descriptor.sha256 === 'string' && descriptor.sha256.toLowerCase() !== hashHex) {
        throw new Error('Uploaded block checksum did not match.')
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('checksum')) throw err
    /* Non-JSON 2xx is accepted. */
  }
}

function uploadBlockWithXhr(
  uploadUrl: string,
  bytes: Uint8Array<ArrayBuffer>,
  hashHex: string,
  authHeader: string,
  signal: AbortSignal | undefined,
  onProgress: ((loadedBytes: number) => void) | undefined,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = () => {
      xhr.abort()
      finish(() => reject(new DOMException('Upload cancelled', 'AbortError')))
    }
    if (signal?.aborted) {
      finish(() => reject(new DOMException('Upload cancelled', 'AbortError')))
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    xhr.open('PUT', uploadUrl)
    xhr.timeout = 45_000
    xhr.setRequestHeader('Accept', 'application/json')
    xhr.setRequestHeader('Authorization', authHeader)
    xhr.setRequestHeader('Content-Type', 'application/octet-stream')
    xhr.setRequestHeader('X-SHA-256', hashHex)
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        onProgress?.(Math.min(bytes.byteLength, ev.loaded))
      }
    }
    xhr.onload = () => {
      finish(() => {
        try {
          validateBlossomUploadResponse(
            xhr.status,
            xhr.responseText || '',
            xhr.getResponseHeader('x-reason'),
            hashHex,
          )
          onProgress?.(bytes.byteLength)
          resolve()
        } catch (err) {
          reject(err)
        }
      })
    }
    xhr.onerror = () => finish(() => reject(new Error('Network error uploading picture.')))
    xhr.ontimeout = () => finish(() => reject(new Error('Picture upload timed out.')))
    xhr.send(new Blob([bytes], { type: 'application/octet-stream' }))
  })
}

/**
 * Derive configured Blossom read/write entries from the Hashtree mirror configuration.
 * An explicit empty list (`getBlossomServers() === []`) means Blossom-free local/P2P mode.
 */
export function deriveConfiguredBlossomServers(): BlossomServerEntry[] {
  const configured = getBlossomServers()
  if (configured.length === 0) return []
  const out: BlossomServerEntry[] = []
  const seen = new Set<string>()
  const push = (entry: BlossomServerEntry) => {
    const norm = normalizeUrl(entry.url)
    if (!norm || seen.has(norm)) return
    seen.add(norm)
    out.push({ ...entry, url: norm })
  }
  for (const raw of configured) {
    const norm = normalizeUrl(raw)
    if (!norm) continue
    try {
      const host = new URL(norm).hostname.toLowerCase()
      if (host === 'cdn.iris.to') {
        push({ url: norm, read: true, write: false })
        push({ url: DEFAULT_BLOSSOM_WRITE_URL, read: false, write: true })
      } else if (host === 'blossom.primal.net') {
        push({ url: norm, read: true, write: false })
      } else {
        push({ url: norm, read: true, write: true })
      }
    } catch {
      /* Ignore malformed entries. */
    }
  }
  return out
}

function toBlossomSigner(signer: HashtreeEventSigner): BlossomSigner {
  return async (draft) => {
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
  }
}

function createBlossomStoreForServers(
  signer: HashtreeEventSigner | undefined,
  servers: readonly BlossomServerEntry[],
  onUploadProgress?: (serverUrl: string, status: 'uploaded' | 'skipped' | 'failed') => void,
): BlossomStore {
  return new BlossomStore({
    servers: servers.map((s) => ({ ...s })),
    ...(onUploadProgress ? { onUploadProgress } : {}),
    ...(signer ? { signer: toBlossomSigner(signer) } : {}),
    getTimeoutMs: 12_000,
    putTimeoutMs: 20_000,
  })
}

function createNonBlockingMultiWriteStore(
  signer: HashtreeEventSigner | undefined,
  servers: readonly BlossomServerEntry[],
  onUploadProgress?: (serverUrl: string, status: 'uploaded' | 'skipped' | 'failed') => void,
): Store {
  const combined = createBlossomStoreForServers(signer, servers, onUploadProgress)
  const writeServers = servers.filter((s) => s.write)
  if (!signer || writeServers.length <= 1) return combined

  const perServerWriters = writeServers.map((server) =>
    createBlossomStoreForServers(signer, [server], onUploadProgress),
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

/**
 * Shared Hashtree instance owning local verified block storage (used for P2P seeding)
 * and deciding which Blossom servers (if any) outbound writes mirror to.
 */
export class HashtreeInstance {
  get localStore(): BoundedBlockStore {
    return getSharedBlockCache()
  }

  /** Resolve effective Blossom servers according to Hashtree's config and optional BUD-03 user list. */
  async resolveBlossomServers(options?: {
    pubkey?: string
    discoverOwnServers?: boolean
    signal?: AbortSignal
    headStartMs?: number
  }): Promise<BlossomServerEntry[]> {
    const base = deriveConfiguredBlossomServers()
    if (base.length === 0) return []
    const pubkey = options?.pubkey
    if (options?.discoverOwnServers === false || !pubkey || !isHexPubkey(pubkey)) {
      return base
    }
    const { initial } = await lookupBlossomServersSWR(pubkey, {
      headStartMs: options?.headStartMs ?? 600,
      signal: options?.signal,
    })
    return mergeOwnBlossomServers(base, initial)
  }

  /** Resolve outbound Blossom write server URLs decided by this Hashtree instance (may be empty). */
  async resolveWriteBlossomUrls(options?: {
    pubkey?: string
    serverUrl?: string
    serverUrls?: readonly string[]
    discoverOwnServers?: boolean
    signal?: AbortSignal
    headStartMs?: number
  }): Promise<string[]> {
    if (options?.serverUrls !== undefined) {
      return [...new Set(options.serverUrls.map(normalizeUrl).filter(Boolean))]
    }
    if (options?.serverUrl !== undefined) {
      const norm = normalizeUrl(options.serverUrl)
      return norm ? [norm] : []
    }
    const servers = await this.resolveBlossomServers({
      pubkey: options?.pubkey,
      discoverOwnServers: options?.discoverOwnServers,
      signal: options?.signal,
      headStartMs: options?.headStartMs,
    })
    return servers.filter((s) => s.write).map((s) => s.url)
  }

  /**
   * CHK-encrypt a file into Hashtree blocks, store every ciphertext block in local Hashtree
   * (for immediate local readback and P2P seeding), and mirror those encrypted blocks to
   * whichever Blossom write servers this Hashtree instance selects (if any).
   *
   * Because blocks are CHK-encrypted, servers like `upload.iris.to` accept them, and the
   * resulting `htree://<nhash>/<filename>` URL matches Iris Chat.
   */
  async putEncryptedFile(
    bytes: Uint8Array<ArrayBuffer>,
    options: PutEncryptedFileOptions,
  ): Promise<PutEncryptedFileResult> {
    if (bytes.byteLength === 0) throw new Error('Selected file is empty.')
    options.signal?.throwIfAborted()

    const staged = new MemoryStore({ copyOnRead: false })
    const tree = new HashTree({ store: staged })
    const { cid } = await tree.putFile(bytes)
    if (!cid.key) throw new Error('Could not encrypt file.')
    options.signal?.throwIfAborted()

    const nhash = nhashEncode(cid)
    const rootHashHex = toHex(cid.hash)
    const url = formatHtreePictureUrl(nhash, options.fileName, options.mimeType)

    // Order children before root so partial mirrors never expose a dangling root block.
    const stagedBlocks: Array<{ hash: Hash; hashHex: string; data: Uint8Array<ArrayBuffer> }> = []
    let rootEntry: { hash: Hash; hashHex: string; data: Uint8Array<ArrayBuffer> } | undefined
    for (const hash of staged.keys()) {
      const raw = await staged.get(hash)
      if (!raw || raw.byteLength === 0) continue
      const copy = new Uint8Array(new ArrayBuffer(raw.byteLength))
      copy.set(raw)
      const entry = { hash, hashHex: toHex(hash), data: copy }
      if (entry.hashHex === rootHashHex) {
        rootEntry = entry
      } else {
        stagedBlocks.push(entry)
      }
    }
    if (rootEntry) stagedBlocks.push(rootEntry)
    if (stagedBlocks.length === 0) throw new Error('Could not prepare file blocks.')

    // 1. Always persist encrypted blocks into local Hashtree store first for local reads + P2P seeding.
    const cache = options.localStore === undefined ? this.localStore : options.localStore
    let storedLocal = false
    if (cache) {
      try {
        for (const block of stagedBlocks) {
          if ('putVerified' in cache && typeof (cache as BoundedBlockStore).putVerified === 'function') {
            await (cache as BoundedBlockStore).putVerified(block.hash, block.data)
          } else {
            await cache.put(block.hash, block.data)
          }
        }
        storedLocal = true
      } catch {
        storedLocal = false
      }
    }

    // 2. Ask this Hashtree instance which Blossom write servers (if any) to mirror to.
    const discover =
      options.discoverOwnServers !== undefined
        ? options.discoverOwnServers
        : !options.fetchImpl
    const targetServers = await this.resolveWriteBlossomUrls({
      pubkey: options.pubkey ?? options.signer?.pubkey,
      serverUrl: options.serverUrl,
      serverUrls: options.serverUrls,
      discoverOwnServers: discover,
      signal: options.signal,
    })

    if (targetServers.length === 0) {
      options.onProgress?.(1)
      return {
        cid,
        hash: cid.hash,
        hashHex: rootHashHex,
        nhash,
        url,
        mimeType: options.mimeType,
        size: bytes.byteLength,
        storedLocal,
        servers: [],
      }
    }

    const signer = options.signer
    const expectedPubkey = options.pubkey ?? signer?.pubkey
    if (!signer || (expectedPubkey && signer.pubkey !== expectedPubkey)) {
      throw new Error('Sign in to upload a picture.')
    }

    const totalEncryptedBytes = stagedBlocks.reduce((sum, b) => sum + b.data.byteLength, 0)
    let uploadedBytes = 0
    const acceptedServers = new Set<string>()

    const uploadOneBlockToServer = async (
      serverBase: string,
      block: { hashHex: string; data: Uint8Array<ArrayBuffer> },
      authHeader: string,
      reportProgress: boolean,
    ): Promise<string> => {
      const uploadUrl = `${serverBase}/upload`
      const baseBytes = uploadedBytes
      if (!options.fetchImpl && typeof XMLHttpRequest === 'function') {
        await uploadBlockWithXhr(
          uploadUrl,
          block.data,
          block.hashHex,
          authHeader,
          options.signal,
          reportProgress && totalEncryptedBytes > 0
            ? (loaded) => options.onProgress?.(Math.min(1, (baseBytes + loaded) / totalEncryptedBytes))
            : undefined,
        )
      } else {
        const fetcher = options.fetchImpl ?? fetch
        const timeoutSignal = AbortSignal.timeout(45_000)
        const reqSignal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal
        const response = await fetcher(uploadUrl, {
          method: 'PUT',
          credentials: 'omit',
          headers: {
            Accept: 'application/json',
            Authorization: authHeader,
            'Content-Type': 'application/octet-stream',
            'X-SHA-256': block.hashHex,
          },
          body: block.data,
          signal: reqSignal,
        })
        const text = await response.text()
        validateBlossomUploadResponse(response.status, text, response.headers.get('x-reason'), block.hashHex)
      }
      return serverBase
    }

    for (const block of stagedBlocks) {
      options.signal?.throwIfAborted()
      const authDraft = createBlossomUploadAuthEvent(options.fileName, block.hashHex)
      const signedAuth = await signer.signEvent(authDraft)
      options.signal?.throwIfAborted()
      if (
        !signedAuth ||
        signedAuth.kind !== BLOSSOM_AUTH_KIND ||
        (expectedPubkey && signedAuth.pubkey !== expectedPubkey) ||
        !verifyEvent(signedAuth)
      ) {
        throw new Error('Couldn’t authorize the picture upload.')
      }
      const authHeader = `Nostr ${utf8ToBase64(JSON.stringify(signedAuth))}`

      await new Promise<void>((resolve, reject) => {
        let settled = false
        let remaining = targetServers.length
        let firstError: unknown
        let hasError = false

        targetServers.forEach((serverBase, idx) => {
          uploadOneBlockToServer(serverBase, block, authHeader, idx === 0).then(
            (server) => {
              acceptedServers.add(server)
              if (!settled) {
                settled = true
                resolve()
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
        })
      })

      uploadedBytes += block.data.byteLength
      if (totalEncryptedBytes > 0) {
        options.onProgress?.(Math.min(1, uploadedBytes / totalEncryptedBytes))
      }
    }

    return {
      cid,
      hash: cid.hash,
      hashHex: rootHashHex,
      nhash,
      url,
      mimeType: options.mimeType,
      size: bytes.byteLength,
      storedLocal,
      servers: [...acceptedServers],
    }
  }

  /**
   * Read and decrypt a Hashtree file via local cache -> 1-hop P2P -> Blossom mirrors
   * (including optional author BUD-03 servers) -> bounded `htl: 2` P2P fallback.
   */
  async readHtreeFile(
    cid: CID,
    options?: {
      maxBytes?: number
      authorPubkey?: string
      signal?: AbortSignal
      localStore?: Store | null
    },
  ): Promise<Uint8Array | null> {
    const maxBytes = options?.maxBytes ?? MAX_HTREE_PICTURE_BYTES
    const cache = options?.localStore === undefined ? this.localStore : options.localStore
    let extraBlossomServers: string[] | undefined
    if (options?.authorPubkey && isHexPubkey(options.authorPubkey) && getBlossomServers().length > 0) {
      const lookup = await resolveAuthorBlossomReadServers(options.authorPubkey, {
        signal: options.signal,
      }).catch(() => ({ initial: [] as string[] }))
      if (lookup.initial.length > 0) extraBlossomServers = lookup.initial
    }

    const routed = getRoutedBlockStore()
    const sig = options?.signal ?? AbortSignal.timeout(15_000)
    const readStore: Store =
      cache === routed.primary
        ? this.createRoutedReadStore({
            extraBlossomServers,
            signal: sig,
            maxBytes: MAX_CACHE_BLOCK_BYTES,
          })
        : {
            async get(hash: Hash): Promise<Uint8Array | null> {
              sig.throwIfAborted()
              if (cache) {
                const hit = await cache.get(hash).catch(() => null)
                if (hit) return hit
              }
              const router = getScopedBlobRouter(extraBlossomServers)
              try {
                const fetched = await routed.read(hash, {
                  signal: sig,
                  maxBytes: MAX_CACHE_BLOCK_BYTES,
                  router,
                })
                if (fetched && cache && fetched.byteLength <= MAX_CACHE_BLOCK_BYTES) {
                  void (
                    'putVerified' in cache && typeof (cache as BoundedBlockStore).putVerified === 'function'
                      ? (cache as BoundedBlockStore).putVerified(hash, fetched)
                      : cache.put(hash, fetched)
                  ).catch(() => {})
                }
                return fetched
              } catch {
                return null
              }
            },
            has: (hash: Hash) => (cache ? cache.has(hash) : Promise.resolve(false)),
            put: async () => false,
            delete: async () => false,
          }

    const tree = new HashTree({ store: readStore })
    const data = await tree.readFile(cid, { maxBytes })
    if (!data || data.byteLength === 0 || data.byteLength > maxBytes) return null
    return data
  }

  /**
   * Read-only `Store` backed by the shared Hashtree `RoutedStore` + adaptive `BlobRouter`
   * (local verified cache -> 1-hop P2P + Blossom mirrors -> bounded `htl=2` P2P + session peers).
   * Resolves the live router on each read so dynamic P2P/session peers and mirror overrides apply.
   */
  createRoutedReadStore(options?: {
    extraBlossomServers?: readonly string[]
    signal?: AbortSignal
    maxBytes?: number
  }): Store {
    const extraBlossomServers = options?.extraBlossomServers?.length
      ? [...options.extraBlossomServers]
      : undefined
    const signal = options?.signal
    const maxBytes = options?.maxBytes ?? MAX_CACHE_BLOCK_BYTES
    const store: Store = {
      async get(hash: Hash): Promise<Uint8Array | null> {
        signal?.throwIfAborted()
        const routed = getRoutedBlockStore()
        const router = extraBlossomServers ? getScopedBlobRouter(extraBlossomServers) : undefined
        try {
          return await routed.read(hash, {
            ...(signal ? { signal } : {}),
            maxBytes,
            expectedBytes: Math.min(maxBytes, MAX_CACHE_BLOCK_BYTES),
            ...(router ? { router } : {}),
          })
        } catch (err) {
          if (signal?.aborted) throw err
          return null
        }
      },
      has: (hash: Hash) => getRoutedBlockStore().has(hash),
      put: async () => false,
      delete: async () => false,
    }
    routedReadStores.add(store)
    return store
  }

  /**
   * Build a long-lived read-only routed `Store` governed by this Hashtree instance,
   * optionally merging a user's BUD-03 kind 10063 read servers into a scoped `BlobRouter`.
   * Any `signal` bounds only server discovery, never subsequent lazy reads from the store.
   */
  async createReadStore(options?: {
    pubkey?: string
    discoverOwnServers?: boolean
    signal?: AbortSignal
    maxBytes?: number
  }): Promise<Store> {
    let extraBlossomServers: string[] | undefined
    if (
      options?.discoverOwnServers !== false &&
      options?.pubkey &&
      isHexPubkey(options.pubkey) &&
      getBlossomServers().length > 0
    ) {
      const servers = await this.resolveBlossomServers({
        pubkey: options.pubkey,
        discoverOwnServers: options.discoverOwnServers,
        signal: options.signal,
      }).catch(() => [] as BlossomServerEntry[])
      const readUrls = servers.filter((s) => s.read).map((s) => s.url)
      if (readUrls.length > 0) extraBlossomServers = readUrls
    }
    return this.createRoutedReadStore({
      extraBlossomServers,
      maxBytes: options?.maxBytes,
    })
  }

  /**
   * Create a Blossom-backed `Store` for explicit server entries (defaulting to Hashtree's
   * configured servers). Prefer `createWriteStore` for outbound writes so Hashtree decides
   * write servers and Blossom-free mode automatically.
   */
  createBlossomStore(
    signer?: HashtreeEventSigner,
    servers: readonly BlossomServerEntry[] = deriveConfiguredBlossomServers(),
    onUploadProgress?: (serverUrl: string, status: 'uploaded' | 'skipped' | 'failed') => void,
  ): BlossomStore {
    return createBlossomStoreForServers(signer, servers, onUploadProgress)
  }

  /**
   * Build a remote/local write `Store` governed by this Hashtree instance's Blossom policy.
   * When configured Blossom-free, writes land only in local Hashtree storage for P2P seeding.
   */
  async createWriteStore(
    signer?: HashtreeEventSigner,
    options?: {
      pubkey?: string
      signal?: AbortSignal
      onUploadProgress?: (serverUrl: string, status: 'uploaded' | 'skipped' | 'failed') => void
    },
  ): Promise<Store> {
    const servers = await this.resolveBlossomServers({
      pubkey: options?.pubkey ?? signer?.pubkey,
      signal: options?.signal,
    })
    if (servers.length === 0) {
      return this.localStore
    }
    return createNonBlockingMultiWriteStore(signer, servers, options?.onUploadProgress)
  }
}

let sharedInstance: HashtreeInstance | undefined

export function getHashtreeInstance(): HashtreeInstance {
  return (sharedInstance ??= new HashtreeInstance())
}

/**
 * Hashtree byte loader registered with `@iris/svelte-ui/htreeImage` (`setHtreeImageLoader`),
 * delegating shrunk-thumbnail caching and `ProxyImg`/`Avatar` rendering to Iris Kit.
 */
export async function loadHtreePictureBytes(request: {
  canonical: string
  authorPubkey?: string
  maxBytes?: number
  signal?: AbortSignal
}): Promise<Uint8Array | null> {
  const parsed = parseHtreePictureUrl(request.canonical)
  if (!parsed) return null
  return getHashtreeInstance().readHtreeFile(parsed.cid, {
    maxBytes: request.maxBytes ?? MAX_HTREE_PICTURE_BYTES,
    authorPubkey: request.authorPubkey,
    signal: request.signal,
  })
}
