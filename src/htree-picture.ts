import { nhashDecode, nhashEncode, type CID } from '@hashtree/core'

export const SAFE_RASTER_IMAGE_MIMES = new Set([
  'image/avif',
  'image/bmp',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/webp',
])

const EXT_TO_MIME: Record<string, string> = {
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.gif': 'image/gif',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
}

const MIME_TO_EXT: Record<string, string> = {
  'image/avif': '.avif',
  'image/bmp': '.bmp',
  'image/gif': '.gif',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
}

export interface ParsedHtreePictureUrl {
  nhash: string
  cid: CID
  filename: string
  mimeType: string
  canonical: string
}

export function isHashtreePictureUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  return trimmed.startsWith('htree://') || trimmed.startsWith('nhash://')
}

function safeDecodeFilename(raw: string): string | null {
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot >= 0 ? name.slice(dot).toLowerCase() : ''
}

function hasDisallowedFilenameChars(name: string): boolean {
  if (!name || name.length > 128 || name === '.' || name === '..') return true
  if (name.includes('/') || name.includes('\\')) return true
  for (const ch of name) {
    const code = ch.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

/**
 * Parse and validate an `htree://nhash1…[/<filename>]` or `nhash://nhash1…[/<filename>]`
 * profile picture reference (matching Iris Chat's `htree://<nhash>/<filename>` convention).
 * Rejects SVG filenames, traversal, control characters, and non-canonical nhashes.
 */
export function parseHtreePictureUrl(raw: unknown): ParsedHtreePictureUrl | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 512) return null

  let rest = ''
  if (trimmed.startsWith('htree://')) {
    rest = trimmed.slice('htree://'.length)
  } else if (trimmed.startsWith('nhash://')) {
    rest = trimmed.slice('nhash://'.length)
  } else {
    return null
  }

  const slash = rest.indexOf('/')
  const nhash = slash >= 0 ? rest.slice(0, slash) : rest
  const rawName = slash >= 0 ? rest.slice(slash + 1) : ''
  if (!nhash.startsWith('nhash1') || nhash.length > 200) return null
  if (slash >= 0 && (!rawName || rawName.includes('/'))) return null

  let cid: CID
  try {
    cid = nhashDecode(nhash)
    if (nhashEncode(cid) !== nhash) return null
  } catch {
    return null
  }

  let filename = ''
  let mimeType = ''
  if (rawName) {
    const decoded = safeDecodeFilename(rawName)
    if (!decoded || hasDisallowedFilenameChars(decoded)) return null
    const ext = extensionOf(decoded)
    const extMime = EXT_TO_MIME[ext]
    if (!extMime) return null
    filename = decoded
    mimeType = extMime
  }

  const canonical = filename
    ? `htree://${nhash}/${encodeURIComponent(filename)}`
    : `htree://${nhash}`

  return { nhash, cid, filename, mimeType, canonical }
}

export function sanitizeHtreePictureUrl(raw: unknown): string {
  return parseHtreePictureUrl(raw)?.canonical ?? ''
}

export function sanitizeHtreePictureFilename(fileName: string, mimeType?: string): string {
  const base = fileName.trim().split(/[/\\]/).pop() ?? ''
  let clean = ''
  for (const ch of base) {
    const code = ch.codePointAt(0) ?? 0
    if (code >= 0x20 && code !== 0x7f && ch !== '/' && ch !== '\\') {
      clean += ch
    }
  }
  clean = clean.trim()
  const existingExt = extensionOf(clean)
  const preferredExt = (mimeType && MIME_TO_EXT[mimeType.toLowerCase()]) || ''
  if (clean && EXT_TO_MIME[existingExt]) {
    if (clean.length <= 96) return clean
    const stem = clean.slice(0, Math.max(1, 96 - existingExt.length))
    return `${stem}${existingExt}`
  }
  const ext = preferredExt || '.png'
  const stemRaw = clean && clean !== '.' && clean !== '..' ? clean.replace(/\.[^.]*$/, '') : 'avatar'
  const stem = stemRaw.slice(0, Math.max(1, 96 - ext.length)) || 'avatar'
  return `${stem}${ext}`
}

export function formatHtreePictureUrl(nhash: string, fileName: string, mimeType?: string): string {
  const safeName = sanitizeHtreePictureFilename(fileName, mimeType)
  return `htree://${nhash}/${encodeURIComponent(safeName)}`
}

/** Sniff a safe raster image MIME type from raw file bytes (returns '' for non-images or SVG). */
export function sniffRasterImageMime(bytes: Uint8Array): string {
  if (bytes.byteLength >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return 'image/png'
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (bytes.byteLength >= 6 &&
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    return 'image/gif'
  }
  if (bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return 'image/bmp'
  }
  if (bytes.byteLength >= 12 &&
    bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!)
    if (brand === 'avif' || brand === 'avis' || brand === 'mif1') {
      return 'image/avif'
    }
  }
  return ''
}
