import { strict as assert } from 'node:assert'
import { test, after, beforeEach } from 'node:test'
import { npubEncode } from 'nostr-tools/nip19'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { chatAddress, findFriends, nameBatch, withNames } from '../src/friends.ts'
import { HASHTREE_ROOT_KIND } from '@hashtree/nostr'
import {
  HASHTREE_INDEX_ARCHIVE_AUTHOR,
  HASHTREE_INDEX_NAME,
  resetNostrBusForTests,
  useNostrWebSocketImplementation,
} from '../src/nostr-bus.ts'

const connections: string[] = []
const frames: unknown[][] = []
let closed = 0
let responses: Event[] = []
let stall = false

useNostrWebSocketImplementation(
  class {
    static readonly OPEN = 1
    readyState = 1
    onopen?: () => void
    onmessage?: (event: { data: string }) => void
    onerror?: () => void
    onclose?: () => void
    constructor(url: string) {
      connections.push(url)
      queueMicrotask(() => this.onopen?.())
    }
    send(raw: string) {
      const frame = JSON.parse(raw)
      frames.push(frame)
      const [verb, id, filter] = frame
      if (verb !== 'REQ') return
      if (filter?.kinds?.[0] === HASHTREE_ROOT_KIND && filter?.authors?.[0] === HASHTREE_INDEX_ARCHIVE_AUTHOR) {
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(['EOSE', id]) }))
        return
      }
      if (stall) return
      queueMicrotask(() => {
        for (const event of responses) this.onmessage?.({ data: JSON.stringify(['EVENT', id, event]) })
        this.onmessage?.({ data: JSON.stringify(['EOSE', id]) })
      })
    }
    close() {
      this.readyState = 3
      closed++
    }
  } as unknown as typeof WebSocket,
)

beforeEach(async () => {
  await resetNostrBusForTests()
  connections.length = frames.length = closed = 0
  responses = []
  stall = false
})

after(async () => {
  await resetNostrBusForTests()
  useNostrWebSocketImplementation(undefined)
})

const alice = generateSecretKey(),
  bob = generateSecretKey()
const a = getPublicKey(alice),
  b = getPublicKey(bob)
const profile = (data: unknown, key = alice, created_at = 1) =>
  finalizeEvent({ kind: 0, created_at, tags: [], content: JSON.stringify(data) }, key)
const signal = new AbortController().signal

test('withNames resolves signed profiles without querying public follow lists', async () => {
  responses = [
    profile({ name: 'old' }),
    profile({ name: 'A', display_name: ' Ali\u202ece  ', picture: 'https://untrusted.invalid/' }, alice, 2),
    { ...profile({}, alice, 3), content: '{"name":"Forged"}' },
    profile({ name: 'Ignored' }, bob),
  ]
  const friends = await withNames(
    [
      { pubkey: a, npub: npubEncode(a), name: '' },
      { pubkey: b, npub: npubEncode(b), name: 'Bee' },
    ],
    signal,
  )
  assert.deepEqual(
    friends.map((f) => f.name),
    ['Alice', 'Bee'],
  )
  for (const term of ['alice', '@AL', npubEncode(a), a])
    assert.deepEqual(findFriends(friends, term), [friends[0]])
  assert.equal(chatAddress(friends[0].pubkey), 'https://chat.iris.to/#/' + npubEncode(a))
  assert.throws(() => chatAddress(a + '?invite=secret'))
  assert.equal(connections.length, 3)
  assert.ok(
    connections.every((url) =>
      ['vault.iris.to', 'relay.primal.net', 'relay.damus.io'].includes(new URL(url).hostname),
    ),
  )
  const reqFilters = frames.filter(([verb]) => verb === 'REQ').map((frame) => frame[2]) as Record<string, unknown>[]
  const appFilters = reqFilters.filter(
    (f) => !(Array.isArray(f.kinds) && f.kinds[0] === HASHTREE_ROOT_KIND && Array.isArray(f['#d']) && f['#d'][0] === HASHTREE_INDEX_NAME),
  )
  assert.deepEqual(appFilters, Array(3).fill({ kinds: [0], authors: [a], limit: 1 }))
  await resetNostrBusForTests()
  assert.equal(closed, connections.length)
})

test('bad input and aborted profile lookups close cleanly', async () => {
  await assert.rejects(withNames([{ pubkey: a, npub: npubEncode(a), name: '' }], AbortSignal.abort()), /abort/i)
  await assert.rejects(withNames(Array(nameBatch + 1).fill({ pubkey: a, npub: npubEncode(a), name: '' }), signal), /Too many/)
  assert.equal(connections.length, 0)
  const controller = new AbortController()
  stall = true
  const waiting = withNames([{ pubkey: a, npub: npubEncode(a), name: '' }], controller.signal)
  await new Promise<void>((resolve) => setTimeout(resolve, 40))
  controller.abort()
  await assert.rejects(waiting, /abort/i)
  assert.equal(connections.length, 3)
  assert.ok(frames.filter(([verb]) => verb === 'CLOSE').length >= 3)
  await resetNostrBusForTests()
  assert.equal(closed, connections.length)
})
