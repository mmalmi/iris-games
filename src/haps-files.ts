import {
  decryptObject,
  fromHex,
  hashEquals,
  HashTree,
  LinkType,
  nhashDecode,
  nhashEncode,
  objectKeyFromHex,
  sha256,
  toHex,
} from '@hashtree/core'
import { gameLimits } from './game-spec.ts'
import { gameTarget } from './haps-address.ts'

export const hapsFileLimit = 128
const jsonLimit = 16 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true })
type Read = (hash: Uint8Array, limit: number, signal: AbortSignal) => Promise<Uint8Array>

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function content(event: unknown) {
  if (
    !record(event) ||
    event.kind !== 30078 ||
    typeof event.content !== 'string' ||
    event.content.length > jsonLimit
  )
    throw Error('Invalid Haps event.')
  const data: unknown = JSON.parse(event.content)
  if (!record(data)) throw Error('Invalid Haps metadata.')
  return data
}

function parseCid(value: unknown) {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}(?::[0-9a-f]{64}(?:[0-9a-f]{2})?)?$/.test(value))
    throw Error('Invalid Haps content ID.')
  const [hex, key] = value.split(':')
  return { hash: fromHex(hex), key: key ? objectKeyFromHex(key) : undefined }
}

async function checked(hash: Uint8Array, bytes: Uint8Array, limit: number) {
  if (!bytes.length || bytes.length > limit || !hashEquals(await sha256(bytes), hash))
    throw Error('Invalid Haps block.')
  // Network readers can return tiny views of large preallocated buffers.
  return bytes.buffer.byteLength > 2 * bytes.length ? new Uint8Array(bytes) : bytes
}

// Haps stores the file manifest and each supported file in a single object
// (at most the default 2 MiB chunk). Don't follow pointers inside game bytes.
async function object(cid: ReturnType<typeof parseCid>, limit: number, read: Read, signal: AbortSignal) {
  signal.throwIfAborted()
  const max = limit + (cid.key ? 28 : 0) // Largest supported encryption overhead, including IV
  const raw = await checked(cid.hash, await read(cid.hash, max, signal), max)
  const bytes = cid.key ? await decryptObject(raw, cid.key) : raw
  signal.throwIfAborted()
  if (bytes.length > limit) throw Error('Oversized Haps object.')
  return bytes
}

export async function readHapsJson(cid: string, read: Read, signal: AbortSignal): Promise<unknown> {
  return JSON.parse(decoder.decode(await object(parseCid(cid), jsonLimit, read, signal)))
}

export async function readHapsFiles(event: unknown, read: Read, signal: AbortSignal) {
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

  return readHapsManifest(release.manifest, read, signal)
}

export async function readHapsManifest(cid: string, read: Read, signal: AbortSignal) {
  const manifest = await readHapsJson(cid, read, signal)
  if (!record(manifest) || manifest.schema !== 'haps.files.v1' || !Array.isArray(manifest.files))
    throw Error('Invalid Haps file manifest.')
  const limits: Record<string, number> = manifest.files.length === 1 ? { 'game.json': 2048 } : gameLimits
  if (manifest.files.length !== Object.keys(limits).length) throw Error('Incomplete game manifest.')
  const files = new Map<string, { cid: ReturnType<typeof parseCid>; size: number }>()
  for (const file of manifest.files) {
    if (
      !record(file) ||
      typeof file.path !== 'string' ||
      !Object.hasOwn(limits, file.path) ||
      files.has(file.path) ||
      file.executable !== false ||
      typeof file.size !== 'number' ||
      !Number.isSafeInteger(file.size) ||
      file.size < 1 ||
      file.size > limits[file.path]
    )
      throw Error('Invalid game file in Haps package.')
    files.set(file.path, { cid: parseCid(file.cid), size: file.size })
  }
  // Validate the entire, exact file set before asking for any payload blocks.
  return new Map(
    await Promise.all(
      Array.from(files, async ([name, { cid, size }]) => {
        const bytes = await object(cid, size, read, signal)
        if (bytes.length !== size) throw Error('Incomplete game file.')
        return [name, bytes] as const
      }),
    ),
  )
}

export function hapsBlockPath(hash: Uint8Array) {
  const hex = toHex(hash)
  return 'blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4)
}

export async function openHapsFolder(files: File[], signal: AbortSignal) {
  signal.throwIfAborted()
  if (files.length > hapsFileLimit) throw Error('Select a single game catalog.')
  const selected = new Map(files.map((file) => [file.webkitRelativePath, file]))
  const roots = files.filter((file) => /^[^/]+\/catalog\.json$/.test(file.webkitRelativePath))
  const index = roots[0]
  if (roots.length !== 1 || selected.size !== files.length || index.size > jsonLimit)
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
  return readHapsFiles(await readHapsJson(catalog.releases[0], read, signal), read, signal)
}

// Haps publishes its catalog as a Hashtree directory. Its block files are
// themselves encrypted and sometimes chunked again by the outer tree.
export function hapsPayloadReader(payload: string, fetchBlock: Read, signal: AbortSignal): Read {
  const name = /^htree:\/\/(nhash1[a-z0-9]{1,128})$/.exec(payload)?.[1]
  if (!name) throw Error('Invalid Haps payload.')
  const root = nhashDecode(name)
  if (nhashEncode(root) !== name) throw Error('Invalid Haps payload.')
  const cache = new Map<string, Promise<Uint8Array>>()
  let remaining = 8 * 1024 * 1024
  let lookups = 64
  function tree(limit: number, abort: AbortSignal) {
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
          if (--lookups < 0) throw Error('Too many Haps blocks.')
          const key = toHex(hash)
          let pending = cache.get(key)
          if (!pending) {
            if (remaining < limit) throw Error('Haps payload too large.')
            remaining -= limit
            pending = fetchBlock(hash, limit, abort).then((bytes) => {
              remaining += limit - bytes.length
              return checked(hash, bytes, limit)
            })
            cache.set(key, pending)
          }
          const data = await pending
          if (data.length > limit) throw Error('Oversized Haps block.')
          return data
        },
      },
    })
  }
  return async (hash, limit, request) => {
    const abort = signal === request ? signal : AbortSignal.any([signal, request])
    const entry = await tree(64 * 1024, abort).resolvePath(root, hapsBlockPath(hash), abort)
    if (!entry || (entry.type !== LinkType.Blob && entry.type !== LinkType.File))
      throw Error('Missing Haps block.')
    const bytes = await tree(limit + 28, abort).get(entry.cid, { maxBytes: limit })
    abort.throwIfAborted()
    if (!bytes) throw Error('Missing Haps file.')
    return bytes
  }
}
