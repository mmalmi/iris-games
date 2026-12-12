import { HashTree, MemoryStore, hashEquals, nhashDecode, nhashEncode, sha256 } from '@hashtree/core'

// Small world recipes fit into a single Hashtree block. Carry both the CID
// and that block in the URL fragment so no storage server is required.
const maxBytes = 2048

const encode = (data: Uint8Array) =>
  btoa(String.fromCharCode(...data))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')

export async function snapshot(json: string) {
  const bytes = new TextEncoder().encode(json)
  if (bytes.length > maxBytes) throw new Error('World is too large to share in a link.')
  const store = new MemoryStore()
  const { cid } = await new HashTree({ store }).putFile(bytes)
  const block = await store.get(cid.hash)
  if (!block) throw new Error('World block was not saved.')
  const nhash = nhashEncode(cid)
  return { nhash, fragment: '#' + nhash + '.' + encode(block) }
}

export async function readSnapshot(fragment: string) {
  const match = /^#(nhash1[a-z0-9]{1,140})\.([A-Za-z0-9_-]{1,2900})$/.exec(fragment)
  if (!match) throw new Error('Invalid world link.')
  const [, nhash, payload] = match
  const cid = nhashDecode(nhash)
  const block = Uint8Array.from(atob(payload.replaceAll('-', '+').replaceAll('_', '/')), (c) =>
    c.charCodeAt(0),
  )
  if (
    !cid.key ||
    nhashEncode(cid) !== nhash ||
    encode(block) !== payload ||
    !hashEquals(await sha256(block), cid.hash)
  )
    throw new Error('World block failed verification.')
  const store = new MemoryStore()
  await store.put(cid.hash, block)
  const bytes = await new HashTree({ store }).readFile(cid, { maxBytes })
  if (!bytes) throw new Error('World block is unavailable.')
  return { nhash, json: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
}
