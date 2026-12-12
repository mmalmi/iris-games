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

// The renderer supports a flat directory of small, public, single-block
// textures. Verify the pinned directory before reading any child identifiers.
async function block(hash: Hash, limit: number, signal: AbortSignal) {
  const response = await fetch('./blocks/' + toHex(hash), {
    signal,
    mode: 'same-origin',
    redirect: 'error',
    credentials: 'omit',
  })
  if (!response.ok || !response.body) throw Error('Missing art block')
  const reader = response.body.getReader()
  const buffer = new Uint8Array(limit)
  let length = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (value.length > limit - length) throw Error('Oversized art block')
      buffer.set(value, length)
      length += value.length
    }
  } finally {
    await reader.cancel()
  }
  const data = buffer.subarray(0, length)
  if (!hashEquals(await sha256(data), hash)) throw Error('Art block failed verification')
  return data
}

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
