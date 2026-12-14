import { SimplePool } from 'nostr-tools/pool'
import { verifyEvent, type Event, type EventTemplate } from 'nostr-tools/pure'
import { directoryRelays } from './relays.ts'
import { resolveBrowserSigner, type PresenceSigner } from './presence.ts'
import { isHexPubkey, sanitizePictureUrl } from './publisher-trust.ts'

export const BLOSSOM_UPLOAD_URL = 'https://upload.iris.to'
export const BLOSSOM_READ_HOST = 'cdn.iris.to'
export const BLOSSOM_AUTH_KIND = 24242
export const BLOSSOM_AUTH_EXPIRATION_SECONDS = 300
export const MAX_AVATAR_UPLOAD_BYTES = 10 * 1024 * 1024
export const MAX_PROFILE_NAME_LENGTH = 64
export const MAX_PROFILE_ABOUT_LENGTH = 280

export interface SimpleProfileFields {
  name: string
  about: string
  picture: string
}

export interface UploadedPicture {
  url: string
  hashHex: string
  mimeType: string
  size: number
}

export type ProfileEditorSigner = PresenceSigner

const MIME_EXTENSIONS: Record<string, string> = {
  'image/avif': '.avif',
  'image/gif': '.gif',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/svg+xml': '.svg',
  'image/webp': '.webp',
}

const EXT_MIMES: Record<string, string> = {
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
}

function isNewerEvent(candidate: Pick<Event, 'created_at' | 'id'>, existing: Pick<Event, 'created_at' | 'id'> | null): boolean {
  if (!existing) return true
  if (candidate.created_at !== existing.created_at) return candidate.created_at > existing.created_at
  return candidate.id < existing.id
}

export function isBoundedProfileEvent(event: Event): boolean {
  if (event.kind !== 0 || !isHexPubkey(event.pubkey) || !isHexPubkey(event.id)) return false
  if (typeof event.sig !== 'string' || event.sig.length !== 128) return false
  if (typeof event.content !== 'string' || event.content.length > 16384) return false
  if (!Number.isSafeInteger(event.created_at) || event.created_at < 0 || event.created_at > Date.now() / 1000 + 300) {
    return false
  }
  if (!Array.isArray(event.tags) || event.tags.length > 32) return false
  let remaining = 8192
  return event.tags.every(
    (tag) =>
      Array.isArray(tag) &&
      tag.length <= 16 &&
      tag.every((item) => typeof item === 'string' && item.length <= 1024 && (remaining -= item.length) >= 0),
  )
}

/**
 * Extract top-level JSON members preserving exact raw JSON source for untouched fields
 * (including nested values and numbers that might not round-trip through JS numbers).
 */
function readRawJsonObject(content: string): { parsed: Record<string, unknown>; members: Map<string, string> } {
  let value: unknown
  try {
    value = JSON.parse(content)
  } catch {
    throw new Error('Profile metadata contains unreadable JSON.')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Profile metadata must be a JSON object.')
  }

  const trimmed = content.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    throw new Error('Profile metadata must be a JSON object.')
  }

  const members = new Map<string, string>()
  const tokens = /"(?:\\[\s\S]|[^"\\])*"|[\[\]{},:]|[^\s\[\]{},:"]+/g
  let depth = 0
  let key: string | undefined
  let valueStart = 0
  for (const match of trimmed.matchAll(tokens)) {
    const token = match[0]
    if (depth === 1 && key === undefined && token.startsWith('"')) {
      key = JSON.parse(token) as string
    } else if (depth === 1 && token === ':') {
      valueStart = match.index + 1
    } else if (depth === 1 && (token === ',' || token === '}') && key !== undefined) {
      if (members.has(key)) throw new Error('Profile metadata contains duplicate fields.')
      members.set(key, trimmed.slice(valueStart, match.index).trim())
      key = undefined
    }
    if (token === '{' || token === '[') depth++
    if (token === '}' || token === ']') depth--
  }
  return { parsed: value as Record<string, unknown>, members }
}

/**
 * Parse name, about, and picture from a kind-0 event without mutating or losing other fields.
 * Returns null if the event content is malformed or not a JSON object.
 */
export function parseSimpleProfileFields(
  event: Pick<Event, 'content'> | null | undefined,
): SimpleProfileFields | null {
  if (!event) return { name: '', about: '', picture: '' }
  try {
    const { parsed } = readRawJsonObject(event.content)
    const displayName = typeof parsed.display_name === 'string' ? parsed.display_name : ''
    const username = typeof parsed.name === 'string' ? parsed.name : ''
    const about = typeof parsed.about === 'string' ? parsed.about : ''
    const picture = typeof parsed.picture === 'string' ? parsed.picture : ''
    return {
      name: displayName.trim() ? displayName : username,
      about,
      picture,
    }
  } catch {
    return null
  }
}

function cleanEditableName(value: string): string {
  return Array.from(value.replace(/[\p{Cc}\p{Bidi_Control}\p{Cs}]/gu, '').trim())
    .slice(0, MAX_PROFILE_NAME_LENGTH)
    .join('')
}

function cleanEditableAbout(value: string): string {
  return Array.from(
    value
      .replace(/\r\n?/g, '\n')
      .replace(/[\p{Cc}\p{Bidi_Control}\p{Cs}]/gu, (ch) => (ch === '\n' ? '\n' : ''))
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  )
    .slice(0, MAX_PROFILE_ABOUT_LENGTH)
    .join('')
}

function containsSecretKey(content: string, tags: readonly (readonly string[])[]): boolean {
  if (/nsec1/i.test(content) || /nsec1/i.test(JSON.stringify(tags))) return true
  try {
    if (/nsec1/i.test(JSON.stringify(JSON.parse(content)))) return true
  } catch {
    /* Raw check already ran. */
  }
  return false
}

function rawStringValue(raw: string | undefined): string | undefined {
  if (!raw || !raw.startsWith('"')) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'string' ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Build a lossless kind-0 draft updating only name, about, and/or picture while preserving
 * all other metadata fields and event tags.
 */
export function buildSimpleProfileDraft(
  base: Pick<Event, 'content' | 'tags' | 'created_at'> | null,
  edits: Partial<SimpleProfileFields>,
  nowSec = Math.floor(Date.now() / 1000),
): EventTemplate {
  if (
    !Number.isSafeInteger(nowSec) ||
    nowSec < 0 ||
    (base && (!Number.isSafeInteger(base.created_at) || base.created_at < 0 || base.created_at === Number.MAX_SAFE_INTEGER))
  ) {
    throw new Error('Invalid profile timestamp.')
  }

  const { parsed, members } = readRawJsonObject(base?.content ?? '{}')
  const previousPicture = rawStringValue(members.get('picture'))

  if (edits.name !== undefined) {
    const nextName = cleanEditableName(edits.name)
    const prevName = typeof parsed.name === 'string' ? parsed.name : ''
    const prevDisplay = typeof parsed.display_name === 'string' ? parsed.display_name : ''
    const hasName = prevName.trim().length > 0
    const hasDisplay = prevDisplay.trim().length > 0

    if (hasName && hasDisplay && prevName !== prevDisplay) {
      // Preserve a distinct handle in `name`; update only `display_name`.
      if (nextName) members.set('display_name', JSON.stringify(nextName))
      else members.delete('display_name')
    } else if (hasName && !hasDisplay) {
      if (nextName) members.set('name', JSON.stringify(nextName))
      else members.delete('name')
    } else if (!hasName && hasDisplay) {
      if (nextName) members.set('display_name', JSON.stringify(nextName))
      else members.delete('display_name')
    } else {
      // Fresh profile or identical `name` and `display_name`: keep both in sync.
      if (nextName) {
        members.set('name', JSON.stringify(nextName))
        members.set('display_name', JSON.stringify(nextName))
      } else {
        members.delete('name')
        members.delete('display_name')
      }
    }
  }

  if (edits.about !== undefined) {
    const nextAbout = cleanEditableAbout(edits.about)
    if (nextAbout) members.set('about', JSON.stringify(nextAbout))
    else members.delete('about')
  }

  if (edits.picture !== undefined) {
    const trimmed = edits.picture.trim()
    if (trimmed) {
      const safe = sanitizePictureUrl(trimmed)
      if (!safe) {
        throw new Error('Enter a valid http(s) picture URL.')
      }
      members.set('picture', JSON.stringify(safe))
    } else {
      members.delete('picture')
    }
  }

  // NIP-92: discard `imeta` attachment metadata only when an old picture URL is no longer referenced.
  const currentPicture = rawStringValue(members.get('picture'))
  const currentBanner = rawStringValue(members.get('banner'))
  const removedPicture =
    previousPicture && previousPicture !== currentPicture && previousPicture !== currentBanner
      ? previousPicture
      : undefined

  const tags = (base?.tags ?? [])
    .filter((tag) => {
      if (!removedPicture || tag[0] !== 'imeta') return true
      const urlPart = tag.find((part) => part.startsWith('url '))
      return !urlPart || urlPart.slice(4) !== removedPicture
    })
    .map((tag) => [...tag])

  const entries = Array.from(members, ([key, raw]) => JSON.stringify(key) + ':' + raw)
  const content = '{' + entries.join(',') + '}'
  if (containsSecretKey(content, tags)) {
    throw new Error('Remove the secret key before publishing.')
  }

  return {
    kind: 0,
    content,
    tags,
    created_at: Math.max(nowSec, (base?.created_at ?? -1) + 1),
  }
}

export function normalizeImageMimeType(fileType: string | undefined, fileName: string): string {
  const normalized = fileType?.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (normalized === 'image/jpg') return 'image/jpeg'
  if (normalized) return normalized
  const dot = fileName.lastIndexOf('.')
  if (dot >= 0) {
    const ext = fileName.slice(dot).toLowerCase()
    if (EXT_MIMES[ext]) return EXT_MIMES[ext]
  }
  return ''
}

function extensionForImage(mimeType: string, fileName: string): string {
  if (MIME_EXTENSIONS[mimeType]) return MIME_EXTENSIONS[mimeType]
  const dot = fileName.lastIndexOf('.')
  if (dot >= 0) {
    const ext = fileName.slice(dot).toLowerCase()
    if (/^\.[a-z0-9]{1,8}$/.test(ext)) return ext
  }
  return '.png'
}

export function normalizeUploadedPictureUrl(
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
      parsed.hostname = BLOSSOM_READ_HOST
    }
    return parsed.href
  }
  return `https://${BLOSSOM_READ_HOST}/${hashHex}${extensionForImage(mimeType, fileName)}`
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0')
  return out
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
  const safeName = fileName.trim().split('/').filter(Boolean).pop() || 'avatar.png'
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

function parseBlossomResponse(
  status: number,
  bodyText: string,
  reasonHeader: string | null,
  hashHex: string,
  mimeType: string,
  fileName: string,
): { url: string; mimeType: string } {
  if (status < 200 || status >= 300) {
    throw new Error(extractUploadError(status, bodyText, reasonHeader))
  }
  let descriptor: { url?: unknown; sha256?: unknown; type?: unknown } = {}
  if (bodyText.trim()) {
    try {
      const parsed: unknown = JSON.parse(bodyText)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        descriptor = parsed as { url?: unknown; sha256?: unknown; type?: unknown }
      }
    } catch {
      /* Empty or non-JSON 2xx falls back to hash URL. */
    }
  }
  if (typeof descriptor.sha256 === 'string' && descriptor.sha256.toLowerCase() !== hashHex) {
    throw new Error('Uploaded file checksum did not match.')
  }
  const finalMime =
    typeof descriptor.type === 'string' && descriptor.type.trim() ? descriptor.type.trim() : mimeType
  return {
    url: normalizeUploadedPictureUrl(descriptor.url, hashHex, finalMime, fileName),
    mimeType: finalMime,
  }
}

function uploadWithXhr(
  uploadUrl: string,
  bytes: Uint8Array<ArrayBuffer>,
  mimeType: string,
  fileName: string,
  hashHex: string,
  authHeader: string,
  signal: AbortSignal | undefined,
  onProgress: ((progress: number) => void) | undefined,
): Promise<{ url: string; mimeType: string }> {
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
    xhr.setRequestHeader('Content-Type', mimeType)
    xhr.setRequestHeader('X-SHA-256', hashHex)
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        onProgress?.(Math.max(0, Math.min(1, ev.loaded / ev.total)))
      }
    }
    xhr.onload = () => {
      finish(() => {
        try {
          resolve(
            parseBlossomResponse(
              xhr.status,
              xhr.responseText || '',
              xhr.getResponseHeader('x-reason'),
              hashHex,
              mimeType,
              fileName,
            ),
          )
        } catch (err) {
          reject(err)
        }
      })
    }
    xhr.onerror = () => finish(() => reject(new Error('Network error uploading picture.')))
    xhr.ontimeout = () => finish(() => reject(new Error('Picture upload timed out.')))
    xhr.send(new Blob([bytes], { type: mimeType }))
  })
}

export async function uploadProfilePicture(
  file: Blob & { name?: string },
  options: {
    pubkey: string
    signer?: ProfileEditorSigner
    serverUrl?: string
    signal?: AbortSignal
    onProgress?: (progress: number) => void
    fetchImpl?: typeof fetch
  },
): Promise<UploadedPicture> {
  if (!isHexPubkey(options.pubkey)) {
    throw new Error('Sign in to upload a picture.')
  }
  const fileName = file.name?.trim() || 'avatar.png'
  const mimeType = normalizeImageMimeType(file.type, fileName)
  if (!mimeType.startsWith('image/')) {
    throw new Error('Select an image file.')
  }
  if (file.size <= 0) {
    throw new Error('Selected image file is empty.')
  }
  if (file.size > MAX_AVATAR_UPLOAD_BYTES) {
    throw new Error('Image must be 10 MB or smaller.')
  }

  const rawBuffer = await file.arrayBuffer()
  options.signal?.throwIfAborted()
  const bytes = new Uint8Array(new ArrayBuffer(rawBuffer.byteLength))
  bytes.set(new Uint8Array(rawBuffer))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  options.signal?.throwIfAborted()
  const hashHex = bytesToHex(digest)

  const signer = options.signer ?? (await resolveBrowserSigner(options.pubkey))
  if (!signer || signer.pubkey !== options.pubkey) {
    throw new Error('Sign in to upload a picture.')
  }
  const authDraft = createBlossomUploadAuthEvent(fileName, hashHex)
  const signedAuth = await signer.signEvent(authDraft)
  options.signal?.throwIfAborted()
  if (!signedAuth || signedAuth.kind !== BLOSSOM_AUTH_KIND || signedAuth.pubkey !== options.pubkey || !verifyEvent(signedAuth)) {
    throw new Error('Couldn’t authorize the picture upload.')
  }

  const authHeader = `Nostr ${utf8ToBase64(JSON.stringify(signedAuth))}`
  const serverBase = (options.serverUrl ?? BLOSSOM_UPLOAD_URL).trim().replace(/\/+$/, '')
  const uploadUrl = `${serverBase}/upload`

  const uploaded =
    !options.fetchImpl && typeof XMLHttpRequest === 'function'
      ? await uploadWithXhr(
          uploadUrl,
          bytes,
          mimeType,
          fileName,
          hashHex,
          authHeader,
          options.signal,
          options.onProgress,
        )
      : await (async () => {
          const fetcher = options.fetchImpl ?? fetch
          const timeoutSignal = AbortSignal.timeout(45_000)
          const reqSignal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal
          const response = await fetcher(uploadUrl, {
            method: 'PUT',
            credentials: 'omit',
            headers: {
              Accept: 'application/json',
              Authorization: authHeader,
              'Content-Type': mimeType,
              'X-SHA-256': hashHex,
            },
            body: bytes,
            signal: reqSignal,
          })
          const text = await response.text()
          return parseBlossomResponse(
            response.status,
            text,
            response.headers.get('x-reason'),
            hashHex,
            mimeType,
            fileName,
          )
        })()

  return {
    url: uploaded.url,
    hashHex,
    mimeType: uploaded.mimeType,
    size: bytes.byteLength,
  }
}

export async function fetchLatestProfileEvent(
  pubkey: string,
  signal: AbortSignal,
  relays: readonly string[] = directoryRelays,
  timeoutMs = 4500,
): Promise<{ event: Event | null; settled: boolean }> {
  if (!isHexPubkey(pubkey)) return { event: null, settled: false }
  signal.throwIfAborted()

  const pool = new SimplePool({ enableReconnect: false })
  let newest: Event | null = null
  let settled = false
  let budget = 16
  pool.verifyEvent = (ev) => {
    if (--budget < 0 || ev.kind !== 0 || ev.pubkey !== pubkey) return false
    return isBoundedProfileEvent(ev) && verifyEvent(ev)
  }

  const localAbort = new AbortController()
  const onParentAbort = () => localAbort.abort(signal.reason)
  signal.addEventListener('abort', onParentAbort, { once: true })
  const timer = setTimeout(() => localAbort.abort(new DOMException('Profile read timed out', 'TimeoutError')), timeoutMs)
  const abort = localAbort.signal
  let sub: ReturnType<InstanceType<typeof SimplePool>['subscribe']> | undefined
  try {
    await new Promise<void>((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        abort.removeEventListener('abort', finish)
        resolve()
      }
      abort.addEventListener('abort', finish, { once: true })
      sub = pool.subscribe(
        [...relays],
        { kinds: [0], authors: [pubkey], limit: 2 },
        {
          abort,
          maxWait: Math.max(500, timeoutMs - 500),
          onevent(ev) {
            settled = true
            if (isNewerEvent(ev, newest)) newest = ev
          },
          oneose() {
            if ([...pool.listConnectionStatus().values()].some(Boolean)) {
              settled = true
            }
            finish()
          },
          onclose: finish,
        },
      )
    })
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onParentAbort)
    await sub?.close()
    await Promise.resolve()
    pool.destroy()
  }

  signal.throwIfAborted()
  return { event: newest, settled }
}

async function syncSharedAccountName(pubkey: string, name: string): Promise<void> {
  const trimmed = name.trim()
  if (!trimmed) return
  try {
    const { iris, supported } = await import('./accounts.ts')
    if (!supported) return
    const selected = iris.readSelection()
    if (selected?.kind !== 'shared' || selected.pubkey !== pubkey) return
    await iris.getClient().updateAccountMetadata(pubkey, { name: trimmed })
  } catch {
    /* Shared login metadata sync is optional. */
  }
}

export async function saveProfile(
  viewer: string,
  edits: Partial<SimpleProfileFields>,
  options?: {
    baseEvent?: Event | null
    signer?: ProfileEditorSigner
    relays?: readonly string[]
    signal?: AbortSignal
    readTimeoutMs?: number
    ingest?: (event: Event) => Promise<void> | void
  },
): Promise<Event> {
  if (!isHexPubkey(viewer)) {
    throw new Error('Sign in to edit your profile.')
  }
  const relays = options?.relays ?? directoryRelays
  const ownedAbort = options?.signal ? null : new AbortController()
  const ownedTimer = ownedAbort
    ? setTimeout(() => ownedAbort.abort(new DOMException('Profile save timed out', 'TimeoutError')), 12_000)
    : null
  const signal = options?.signal ?? ownedAbort!.signal

  try {
    const { event: remote, settled } = await fetchLatestProfileEvent(
      viewer,
      signal,
      relays,
      options?.readTimeoutMs ?? 4000,
    )
    const provided =
      options?.baseEvent && options.baseEvent.kind === 0 && options.baseEvent.pubkey === viewer && verifyEvent(options.baseEvent)
        ? options.baseEvent
        : null
    const base = remote && isNewerEvent(remote, provided) ? remote : provided

    // Refuse to fabricate a blank profile if relays never answered and we have no verified base event.
    if (!base && !settled) {
      throw new Error('Couldn’t load your current profile. Try again when relays are reachable.')
    }

    const draft = buildSimpleProfileDraft(base, edits)
    const signer = options?.signer ?? (await resolveBrowserSigner(viewer))
    if (!signer || signer.pubkey !== viewer) {
      throw new Error('Sign in to save your profile.')
    }
    const signed = await signer.signEvent(draft)
    signal.throwIfAborted()
    if (!signed || signed.kind !== 0 || signed.pubkey !== viewer || !verifyEvent(signed)) {
      throw new Error('Couldn’t sign the profile update.')
    }

    const pool = new SimplePool({ enableReconnect: false })
    let published = false
    try {
      const results = await Promise.allSettled(pool.publish([...relays], signed))
      published = results.some((r) => r.status === 'fulfilled')
    } finally {
      pool.destroy()
    }
    if (!published) {
      throw new Error('Couldn’t publish your profile to relays.')
    }

    if (options?.ingest) {
      await options.ingest(signed)
    } else {
      const { ingestProfileEvent } = await import('./publisher-directory.ts')
      await ingestProfileEvent(signed)
    }

    const parsedFields = parseSimpleProfileFields(signed)
    if (parsedFields?.name) {
      void syncSharedAccountName(viewer, parsedFields.name)
    }

    return signed
  } finally {
    if (ownedTimer) clearTimeout(ownedTimer)
  }
}
