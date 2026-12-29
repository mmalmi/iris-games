import { sha256, toHex } from '@hashtree/core'
import { getEventHash, verifyEvent, type Event } from 'nostr-tools/pure'
import type { BlossomEventSigner } from '../sandbox/storage.ts'
import { parseItem } from './catalog.ts'
import { GLB_LIMIT } from './glb.ts'

type Transport = {
  upload(bytes: Uint8Array): Promise<{ nhash: string; uploadedRemote: boolean }>
  publish(event: Event): Promise<{ relayAccepted: boolean }>
}

// Only the original file that passed the local preview is offered here. A retry
// updates the same address for this account, even after a lost relay response.
export async function publishItem(
  bytes: Uint8Array,
  title: string,
  license: string,
  signer: BlossomEventSigner,
  transport: Transport,
  signal: AbortSignal,
) {
  title = title.trim()
  license = license.trim()
  if (!title || title.length > 80 || !license || license.length > 64 || /[\p{Cc}\p{Cf}]/u.test(title + license))
    throw Error('Enter a title and license without hidden characters.')
  if (!bytes.length || bytes.length > GLB_LIMIT) throw Error('Choose a GLB up to 8 MiB.')
  const digest = toHex(await sha256(bytes))
  signal.throwIfAborted()
  const file = await transport.upload(bytes)
  signal.throwIfAborted()
  if (!file.uploadedRemote) throw Error('Upload failed. No listing was sent.')
  const tags = [
    ['d', digest],
    ['title', title],
    ['license', license],
    ['price', '0', 'USD'],
    ['t', 'iris-asset'],
    ['asset', 'glb', 'htree://' + file.nhash, String(bytes.length), digest],
  ]
  parseItem(tags, '')
  const draft = { kind: 30402, content: '', tags, created_at: Math.floor(Date.now() / 1000) }
  const id = getEventHash({ ...draft, pubkey: signer.pubkey })
  const event = await signer.signEvent(draft)
  signal.throwIfAborted()
  if (event.id !== id || !verifyEvent(event) || getEventHash(event) !== id)
    throw Error('Could not verify the signed listing.')
  const result = await transport.publish(event)
  if (!result.relayAccepted) throw Error('No relay confirmed publication. The item may already be public.')
}
