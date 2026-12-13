import {
  HashTree,
  MemoryStore,
  LinkType,
  nhashDecode,
  sha256,
  hashEquals,
  toHex,
  type Hash,
} from '@hashtree/core'

// Both art and game packages use bounded, hash-verified same-origin blocks.
export async function block(hash: Hash, limit: number, signal: AbortSignal) {
  const response = await fetch('./blocks/' + toHex(hash), {
    signal,
    mode: 'same-origin',
    redirect: 'error',
    credentials: 'omit',
  })
  return checkedBlock(response, hash, limit)
}

export async function checkedBlock(
  response: Response,
  hash: Hash,
  limit: number,
  onChunk?: (bytes: number) => void,
) {
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw Error('Missing block')
  }
  const reader = response.body.getReader()
  const buffer = new Uint8Array(limit)
  let length = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (value.length > limit - length) throw Error('Oversized block')
      buffer.set(value, length)
      length += value.length
      onChunk?.(value.length)
    }
  } finally {
    await reader.cancel()
  }
  const data = buffer.subarray(0, length)
  if (!hashEquals(await sha256(data), hash)) throw Error('Block failed verification')
  return data
}

// Verify the pinned directory before reading any child identifiers.
export async function openMaterials(nhash: string, signal: AbortSignal) {
  const cid = nhashDecode(nhash)
  const store = new MemoryStore()
  await store.put(cid.hash, await block(cid.hash, 16384, signal))
  const entries = await new HashTree({ store }).listDirectory(cid, signal)
  return async (name: string) => {
    const entry = entries.find((item) => item.name === name + '.webp')
    if (!entry || entry.cid.key || entry.type !== LinkType.File || entry.size < 1 || entry.size > 512 * 1024)
      throw Error('Invalid texture')
    const data = await block(entry.cid.hash, entry.size, signal)
    if (data.length !== entry.size) throw Error('Incomplete texture')
    return createImageBitmap(new Blob([data], { type: 'image/webp' }), { colorSpaceConversion: 'none' })
  }
}

const servers = ['https://cdn.iris.to', 'https://blossom.primal.net']
export async function remoteBlock(
  hash: Uint8Array,
  limit: number,
  signal: AbortSignal,
  onChunk?: (bytes: number) => void,
) {
  const hex = toHex(hash)
  for (const server of servers) {
    for (const suffix of ['.bin', '']) {
      signal.throwIfAborted()
      try {
        const response = await fetch(server + '/' + hex + suffix, {
          redirect: 'error',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
        })
        if (response.status === 404 && suffix) {
          await response.body?.cancel()
          continue
        }
        return await checkedBlock(response, hash, limit, onChunk)
      } catch {
        break
      }
    }
  }
  throw Error('Game download failed.')
}
