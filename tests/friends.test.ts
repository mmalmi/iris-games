import { strict as assert } from 'node:assert'
import { test, after, beforeEach } from 'node:test'
import { npubEncode } from 'nostr-tools/nip19'
import { useWebSocketImplementation } from 'nostr-tools/pool'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { chatAddress, findFriends, follows, nameBatch, withNames } from '../src/friends.ts'

// Use the production pool, filters and signature checks with entirely
// in-memory relay sockets. No request leaves the test process.
const connections: string[] = []
const frames: string[][] = []
let closed = 0
let responses: Event[] = []
let stall = false
useWebSocketImplementation(
  class {
    readyState = 1
    onopen?: () => void
    onmessage?: (event: { data: string }) => void
    constructor(url: string) {
      connections.push(url)
      queueMicrotask(() => this.onopen?.())
    }
    send(raw: string) {
      const frame = JSON.parse(raw)
      frames.push(frame)
      const [verb, id] = frame
      if (verb !== 'REQ' || stall) return
      queueMicrotask(() => {
        for (const event of responses) this.onmessage?.({ data: JSON.stringify(['EVENT', id, event]) })
        this.onmessage?.({ data: JSON.stringify(['EOSE', id]) })
      })
    }
    close() {
      closed++
    }
  },
)
beforeEach(() => {
  connections.length = frames.length = closed = 0
  responses = []
  stall = false
})
after(() => useWebSocketImplementation(WebSocket))

const me = generateSecretKey(),
  alice = generateSecretKey(),
  bob = generateSecretKey()
const owner = getPublicKey(me),
  a = getPublicKey(alice),
  b = getPublicKey(bob)
const contacts = (tags: string[][], created_at = 1) =>
  finalizeEvent({ kind: 3, created_at, tags, content: '' }, me)
const profile = (data: unknown, key = alice, created_at = 1) =>
  finalizeEvent({ kind: 0, created_at, tags: [], content: JSON.stringify(data) }, key)
const signal = new AbortController().signal

test('only signed current follows and names contribute to the searchable friends list', async () => {
  responses = [
    contacts([]),
    contacts(
      [
        ['p', a, 'wss://untrusted.invalid'],
        ['p', owner],
        ['p', a],
        ['p', 'invalid'],
        ['p', b, '', 'Bee'],
      ],
      3,
    ),
    { ...contacts([['p', a]], 4), tags: [['p', b]] },
    profile({ name: 'old' }),
    profile({ name: 'A', display_name: ' Ali\u202ece  ', picture: 'https://untrusted.invalid/' }, alice, 2),
    { ...profile({}, alice, 3), content: '{"name":"Forged"}' },
    profile({ name: 'Ignored' }, bob),
  ]
  const friends = await withNames(await follows(owner, signal), signal)
  assert.deepEqual(
    friends.map((f) => f.name),
    ['Alice', 'Bee'],
  )
  for (const term of ['alice', '@AL', npubEncode(a), a])
    assert.deepEqual(findFriends(friends, term), [friends[0]])
  assert.equal(chatAddress(friends[0].pubkey), 'https://chat.iris.to/#/' + npubEncode(a))
  assert.throws(() => chatAddress(a + '?invite=secret'))
  assert.equal(connections.length, 6)
  assert.equal(closed, connections.length)
  assert.ok(
    connections.every((url) =>
      ['vault.iris.to', 'relay.primal.net', 'relay.damus.io'].includes(new URL(url).hostname),
    ),
  )
  assert.ok(frames.every(([verb]) => verb === 'REQ' || verb === 'CLOSE'))
  assert.deepEqual(
    frames.filter(([verb]) => verb === 'REQ').map((frame) => frame[2]),
    [
      ...Array(3).fill({ kinds: [3], authors: [owner], limit: 1 }),
      ...Array(3).fill({ kinds: [0], authors: [a], limit: 1 }),
    ],
  )
})

test('a later signed unfollow removes the recipient and missing names preserve addresses', async () => {
  responses = [
    contacts([
      ['p', a],
      ['p', b],
    ]),
    contacts([['p', b]], 2),
    profile({ name: 'Unrelated' }),
  ]
  const list = await follows(owner, signal)
  assert.deepEqual(await withNames(list, signal), [{ pubkey: b, npub: npubEncode(b), name: '' }])
  responses = [contacts([])]
  assert.deepEqual(await follows(owner, signal), [])
  responses = []
  await assert.rejects(follows(owner, signal), /public list/)
})

test('bad input and pre-cancelled lookups open no sockets and a dismissed lookup closes its sockets', async (t) => {
  await assert.rejects(follows(owner, AbortSignal.abort()), /abort/i)
  await assert.rejects(follows('bad', signal), /profile/)
  await assert.rejects(withNames(Array(nameBatch + 1).fill({ pubkey: a, name: '' }), signal), /Too many/)
  assert.equal(connections.length, 0)
  // The relay library keeps its end-of-stream deadline after an early close.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const controller = new AbortController()
  stall = true
  const waiting = follows(owner, controller.signal)
  await new Promise<void>((resolve) => setImmediate(resolve))
  controller.abort()
  await assert.rejects(waiting, /abort/i)
  assert.equal(connections.length, 3)
  assert.equal(closed, connections.length)
})
