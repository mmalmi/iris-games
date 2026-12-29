import { HashTree, MemoryStore, nhashEncode, type CID, type Store } from '@hashtree/core'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { getSharedBlockCache } from '../block-cache.ts'
import { createBlossomAdapterForUser, type BlossomEventSigner } from './storage.ts'

export const DEFAULT_UPLOAD_MAX_BYTES = 64 * 1024 * 1024
export const MAX_UPLOAD_ACCEPT_BYTES = 128
export const MAX_UPLOAD_NAME_BYTES = 128
export const MAX_UPLOAD_MIME_BYTES = 96

export interface UploadFileRequest {
  maxBytes: number
  accept: string
}

export interface UploadFileMeta {
  hash: Uint8Array
  key: Uint8Array
  size: number
  name: string
  mime: string
}

export interface UploadProgress {
  phase: 'reading' | 'encrypting' | 'uploading' | 'done'
  completed: number
  total: number
}

export interface UploadFileOutcome {
  cid: CID
  nhash: string
  size: number
  uploadedRemote: boolean
  remoteError?: string
  payload: Uint8Array
}

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

function isSafeAcceptByte(b: number): boolean {
  return (
    (b >= 0x30 && b <= 0x39) || // 0-9
    (b >= 0x41 && b <= 0x5a) || // A-Z
    (b >= 0x61 && b <= 0x7a) || // a-z
    b === 0x20 || // space
    b === 0x2a || // *
    b === 0x2b || // +
    b === 0x2c || // ,
    b === 0x2d || // -
    b === 0x2e || // .
    b === 0x2f || // /
    b === 0x5f // _
  )
}

function truncateUtf8(text: string, maxBytes: number): Uint8Array {
  let bytes = utf8Encoder.encode(text)
  if (bytes.byteLength <= maxBytes) return bytes
  let out = ''
  for (const ch of text) {
    const next = utf8Encoder.encode(out + ch)
    if (next.byteLength > maxBytes) break
    out += ch
  }
  bytes = utf8Encoder.encode(out)
  return bytes
}

export function sanitizeFileName(raw: string): string {
  const base = raw.split(/[/\\]/).pop() ?? ''
  let clean = ''
  for (const ch of base) {
    const code = ch.codePointAt(0) ?? 0
    if (code >= 0x20 && code !== 0x7f) clean += ch
  }
  return clean.trim()
}

export function sanitizeMimeType(raw: string): string {
  const base = raw.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (!base || base.length > MAX_UPLOAD_MIME_BYTES) return ''
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(base) ? base : ''
}

/**
 * Parse a guest IO_OP_UPLOAD_FILE request payload:
 * - empty: default limit (64 MiB), any file
 * - 5 + acceptLen bytes: u32 maxBytes (0 = default), u8 acceptLen (0..=128), ASCII accept list
 */
export function parseUploadFileRequest(payload: Uint8Array): UploadFileRequest | null {
  if (payload.byteLength === 0) {
    return { maxBytes: DEFAULT_UPLOAD_MAX_BYTES, accept: '' }
  }
  if (payload.byteLength < 5) return null
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const rawMax = view.getUint32(0, true)
  const acceptLen = payload[4]!
  if (acceptLen > MAX_UPLOAD_ACCEPT_BYTES || payload.byteLength !== 5 + acceptLen) return null
  const acceptSlice = payload.subarray(5, 5 + acceptLen)
  for (let i = 0; i < acceptSlice.length; i++) {
    if (!isSafeAcceptByte(acceptSlice[i]!)) return null
  }
  let accept = ''
  try {
    accept = utf8Decoder.decode(acceptSlice).trim()
  } catch {
    return null
  }
  const maxBytes =
    rawMax === 0 ? DEFAULT_UPLOAD_MAX_BYTES : Math.min(rawMax, DEFAULT_UPLOAD_MAX_BYTES)
  return { maxBytes, accept }
}

/**
 * Encode an uploaded CHK file descriptor returned to wasm-v1 via IO_OP_UPLOAD_FILE:
 * - [u8; 32] hash
 * - u8 key_len (0, 32, or 33) + [u8; key_len] key
 * - u64 file_size (LE)
 * - u8 name_len + utf8 name (<= 128 B)
 * - u8 mime_len + utf8 mime (<= 96 B)
 */
export function encodeUploadFileResult(meta: UploadFileMeta): Uint8Array {
  if (meta.hash.byteLength !== 32) {
    throw Error('Expected 32-byte content hash.')
  }
  const keyLen = meta.key.byteLength
  if (keyLen !== 0 && keyLen !== 32 && keyLen !== 33) {
    throw Error('Expected 0-, 32-, or 33-byte decryption key.')
  }
  if (!Number.isSafeInteger(meta.size) || meta.size < 0) {
    throw Error('Invalid file size.')
  }
  const nameBytes = truncateUtf8(sanitizeFileName(meta.name), MAX_UPLOAD_NAME_BYTES)
  const mimeBytes = truncateUtf8(sanitizeMimeType(meta.mime), MAX_UPLOAD_MIME_BYTES)
  const sizeOff = 33 + keyLen
  const nameOff = sizeOff + 8
  const mimeOff = nameOff + 1 + nameBytes.byteLength
  const out = new Uint8Array(mimeOff + 1 + mimeBytes.byteLength)
  out.set(meta.hash, 0)
  out[32] = keyLen
  if (keyLen > 0) out.set(meta.key, 33)
  const view = new DataView(out.buffer)
  view.setBigUint64(sizeOff, BigInt(meta.size), true)
  out[nameOff] = nameBytes.byteLength
  out.set(nameBytes, nameOff + 1)
  out[mimeOff] = mimeBytes.byteLength
  out.set(mimeBytes, mimeOff + 1)
  return out
}

export function decodeUploadFileResult(payload: Uint8Array): UploadFileMeta | null {
  if (payload.byteLength < 43) return null
  const hash = payload.slice(0, 32)
  const keyLen = payload[32]!
  if (keyLen !== 0 && keyLen !== 32 && keyLen !== 33) return null
  const sizeOff = 33 + keyLen
  const nameOff = sizeOff + 8
  if (payload.byteLength < nameOff + 2) return null
  const key = payload.slice(33, 33 + keyLen)
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const sizeBig = view.getBigUint64(sizeOff, true)
  if (sizeBig > BigInt(Number.MAX_SAFE_INTEGER)) return null
  const nameLen = payload[nameOff]!
  if (nameLen > MAX_UPLOAD_NAME_BYTES || payload.byteLength < nameOff + 2 + nameLen) return null
  const mimeOff = nameOff + 1 + nameLen
  const mimeLen = payload[mimeOff]!
  if (mimeLen > MAX_UPLOAD_MIME_BYTES || payload.byteLength !== mimeOff + 1 + mimeLen) return null
  try {
    const name = utf8Decoder.decode(payload.subarray(nameOff + 1, nameOff + 1 + nameLen))
    const mime = utf8Decoder.decode(payload.subarray(mimeOff + 1, mimeOff + 1 + mimeLen))
    return { hash, key, size: Number(sizeBig), name, mime }
  } catch {
    return null
  }
}

export function createEphemeralBlossomSigner(): BlossomEventSigner {
  const secretKey = generateSecretKey()
  const pubkey = getPublicKey(secretKey)
  return {
    pubkey,
    async signEvent(draft) {
      return finalizeEvent(draft, secretKey)
    },
  }
}

export async function uploadFileToHashtree(
  bytes: Uint8Array,
  meta: { name: string; mime?: string },
  options: {
    signer?: BlossomEventSigner
    pubkey?: string
    remote?: Store
    cache?: Store | null
    signal?: AbortSignal
    onProgress?: (progress: UploadProgress) => void
  } = {},
): Promise<UploadFileOutcome> {
  if (bytes.byteLength === 0) throw Error('Cannot upload an empty file.')
  options.signal?.throwIfAborted()
  options.onProgress?.({ phase: 'encrypting', completed: 0, total: 1 })

  const staged = new MemoryStore({ copyOnRead: false })
  const stagedTree = new HashTree({ store: staged, compress: true })
  const { cid } = await stagedTree.putFile(bytes)
  if (!cid.key) throw Error('Expected encrypted content hash.')
  options.signal?.throwIfAborted()

  const blockHashes = staged.keys()
  const cache = options.cache === undefined ? getSharedBlockCache() : options.cache
  if (cache) {
    for (const hash of blockHashes) {
      const data = await staged.get(hash)
      if (data) await cache.put(hash, data).catch(() => {})
    }
  }
  options.signal?.throwIfAborted()

  const totalBlocks = Math.max(1, blockHashes.length)
  options.onProgress?.({ phase: 'uploading', completed: 0, total: totalBlocks })

  let uploadedRemote = false
  let remoteError: string | undefined
  try {
    const signer = options.signer ?? createEphemeralBlossomSigner()
    const targetRemote =
      options.remote ??
      (await createBlossomAdapterForUser(signer, {
        pubkey: options.pubkey ?? options.signer?.pubkey,
        signal: options.signal,
      }))
    let done = 0
    const trackingRemote: Store = {
      get: (h) => targetRemote.get(h),
      has: (h) => targetRemote.has(h),
      delete: (h) => targetRemote.delete(h),
      async put(h, data) {
        options.signal?.throwIfAborted()
        const res = await targetRemote.put(h, data)
        done = Math.min(totalBlocks, done + 1)
        options.onProgress?.({ phase: 'uploading', completed: done, total: totalBlocks })
        return res
      },
    }
    // push() reports blocks it could not store instead of throwing. Others need every block.
    const pushed = await stagedTree.push(cid, trackingRemote, { signal: options.signal })
    options.signal?.throwIfAborted()
    if (pushed.failed > 0) throw pushed.errors[0]?.error ?? Error('Upload failed.')
    uploadedRemote = true
  } catch (err) {
    if (options.signal?.aborted) throw err
    remoteError = err instanceof Error ? err.message : 'Upload failed.'
  }

  if (uploadedRemote) options.onProgress?.({ phase: 'done', completed: totalBlocks, total: totalBlocks })
  const payload = encodeUploadFileResult({
    hash: cid.hash,
    key: cid.key,
    size: bytes.byteLength,
    name: meta.name,
    mime: meta.mime ?? '',
  })
  return {
    cid,
    nhash: nhashEncode(cid),
    size: bytes.byteLength,
    uploadedRemote,
    remoteError,
    payload,
  }
}
