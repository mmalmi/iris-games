import { strict as assert } from 'node:assert'
import { hkdfSync } from 'node:crypto'
import { test } from 'node:test'
import { v2 as nip44 } from 'nostr-tools/nip44'
import { createWrap, unwrapEvent, wrapEvent } from 'nostr-tools/nip59'
import {
  finalizeEvent,
  getEventHash,
  getPublicKey,
  verifyEvent,
  type Event,
  type EventTemplate,
} from 'nostr-tools/pure'
import { LiveChat } from '../src/live/chat.ts'

function identity(byte: number) {
  const key = new Uint8Array(32).fill(byte)
  const pubkey = getPublicKey(key)
  return {
    key,
    pubkey,
    getPublicKey: () => pubkey,
    signEvent: (draft: EventTemplate) => finalizeEvent(draft, key),
    nip44Encrypt: (recipient: string, text: string) =>
      nip44.encrypt(text, nip44.utils.getConversationKey(key, recipient)),
  }
}

const author = identity(1)
const viewer = identity(2)
const address = '30311:' + author.pubkey + ':evening'
const secret = 'ab'.repeat(33)
// Independent implementation of the Iris Video link room derivation.
const roomKey = new Uint8Array(
  hkdfSync('sha256', Buffer.from(secret, 'hex'), 'iris-video/link-chat/v1', address, 32),
)
const recipient = getPublicKey(roomKey)
const draft = { kind: 1311, tags: [['a', address]], created_at: 1700000000, content: 'The fires are lit.' }

test('public chat signs 1311 and 7 events, handles early reactions and counts each emoji once per author', async () => {
  const chat = new LiveChat(address)
  assert.deepEqual(chat.filters, [
    { kinds: [1311], '#a': [address], limit: 40 },
    { kinds: [7], '#a': [address], limit: 40 },
    { kinds: [9735], '#a': [address], limit: 40 },
  ])
  const message = await chat.post('  evening  ', author)
  assert.equal(message.kind, 1311)
  assert.equal(message.content, 'evening')
  assert.deepEqual(message.tags, [['a', address]])
  assert.equal(chat.receive(message), true)
  assert.equal(chat.receive(message), false)
  const heart = await chat.react(message.id, '❤️', viewer)
  assert.equal(heart.kind, 7)
  assert.equal(heart.content, '+')
  assert.deepEqual(heart.tags, [
    ['a', address],
    ['e', message.id],
    ['p', author.pubkey],
    ['k', '1311'],
  ])
  const other = new LiveChat(address)
  assert.equal(other.receive(heart), false)
  assert.equal(other.receive(message), true)
  for (const content of ['', '+', '❤', '❤️']) {
    assert.equal(other.receive(viewer.signEvent({ ...heart, content })), false)
  }
  for (const emoji of ['😂', '👏', '😮'])
    assert.equal(other.receive(await chat.react(message.id, emoji, viewer)), true)
  assert.equal(other.receive(await chat.react(message.id, '👏', author)), true)
  const row = other.rows(viewer.pubkey)[0]
  assert.deepEqual(
    row.reactions.map((r) => [r.emoji, r.count, r.mine]),
    [
      ['❤️', 1, true],
      ['😂', 1, true],
      ['👏', 2, true],
      ['😮', 1, true],
    ],
  )
  row.reactions[0].count = 99
  assert.deepEqual(other.rows(author.pubkey)[0].reactions[0], { emoji: '❤️', count: 1, mine: false })
  await assert.rejects(chat.react(message.id, '-', viewer))
  await assert.rejects(chat.react(heart.id, '😮', viewer))
})

test('relay input and local signers are verified even with a cached verification symbol', async () => {
  const chat = new LiveChat(address)
  const event = author.signEvent({ ...draft })
  assert.ok(verifyEvent(event))
  for (const bad of [
    { ...event, content: 'mutated' },
    { ...event, sig: 'a'.repeat(128) },
    { ...event, id: 'g'.repeat(64) },
    { ...event, tags: [null] },
    null,
    {},
    { ...event, tags: Array(17).fill(['a', address]) },
    author.signEvent({ ...draft, created_at: Math.floor(Date.now() / 1000) + 3600 }),
    author.signEvent({ ...draft, content: '  ' }),
    author.signEvent({ ...draft, content: 'x'.repeat(2001) }),
    author.signEvent({ ...draft, tags: [['a', address + '-other']] }),
  ])
    assert.equal(chat.receive(bad as Event), false)
  assert.deepEqual(chat.rows(''), [])
  await assert.rejects(chat.post('  ', author))
  await assert.rejects(chat.post('x'.repeat(2001), author))
  await assert.rejects(chat.post('text', { ...viewer, signEvent: author.signEvent }))
  await assert.rejects(
    chat.post('text', { ...author, signEvent: (d) => author.signEvent({ ...d, content: 'changed' }) }),
  )
  assert.equal(chat.receive(event), true)
})

test('keeps only the latest forty rows in deterministic order despite out-of-order history', () => {
  const chat = new LiveChat(address)
  const events = Array.from({ length: 42 }, (_, i) =>
    author.signEvent({ ...draft, content: String(i), created_at: draft.created_at + Math.floor(i / 2) }),
  )
  for (const e of [...events].reverse()) chat.receive(e)
  assert.deepEqual(
    chat.rows('').map((r) => r.id),
    events
      .slice(2)
      .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
      .map((e) => e.id),
  )
  assert.equal(chat.receive(events[0]), false)
})

test('link messages and reactions interoperate with NIP-59 without sending public metadata', async () => {
  const chat = new LiveChat(address, secret)
  assert.deepEqual(chat.filters, [{ kinds: [1059], '#p': [recipient], limit: 80 }])
  const wire = await chat.post(draft.content, author)
  const post = unwrapEvent(wire, roomKey)
  assert.equal(post.kind, 1311)
  assert.equal(post.pubkey, author.pubkey)
  assert.equal(post.content, draft.content)
  assert.deepEqual(post.tags, draft.tags)
  assert.equal(chat.receive(wire), true)
  const reaction = await chat.react(post.id, '👏', viewer)
  assert.equal(unwrapEvent(reaction, roomKey).kind, 7)
  const other = new LiveChat(address, secret.toUpperCase())
  for (const event of [wire, reaction]) {
    assert.equal(event.kind, 1059)
    assert.ok(verifyEvent(event))
    assert.deepEqual(event.tags, [['p', recipient]])
    for (const text of [draft.content, post.id, address, secret, viewer.pubkey, author.pubkey, '👏'])
      assert.ok(!JSON.stringify(event).includes(text))
    assert.equal(new LiveChat(address).receive(event), false)
    assert.equal(new LiveChat(address, secret.slice(2)).receive(event), false)
    assert.equal(new LiveChat(address + '-other', secret).receive(event), false)
    assert.equal(other.receive({ ...event, sig: 'a'.repeat(128) }), false)
    assert.equal(other.receive(event), true)
    assert.equal(other.receive(event), false)
  }
  assert.deepEqual(other.rows(viewer.pubkey)[0].reactions[2], { emoji: '👏', count: 1, mine: true })
  const incoming = wrapEvent({ ...draft, content: 'from another client' }, viewer.key, recipient)
  assert.equal(other.receive(incoming), true)
  assert.equal(other.rows('')[0].text, 'from another client')
})

test('no plaintext fallback, cross-room substitution, forged seals or impersonated rumors', async () => {
  for (const key of ['', '00', 'gg'.repeat(32), 'aa'.repeat(34)])
    assert.throws(() => new LiveChat(address, key))
  const chat = new LiveChat(address, secret)
  await assert.rejects(chat.post('text', { ...author, nip44Encrypt: undefined }), /NIP-44/)
  await assert.rejects(chat.post('text', { ...author, nip44Encrypt: (_, text) => text }))
  await assert.rejects(chat.post('text', { ...author, signEvent: viewer.signEvent }))
  assert.equal(chat.receive(author.signEvent({ ...draft })), false)
  assert.equal(
    chat.receive(wrapEvent({ ...draft, tags: [['a', address + '-other']] }, viewer.key, recipient)),
    false,
  )
  const message = { ...draft, pubkey: author.pubkey }
  const rumor = { ...message, id: getEventHash(message) }
  function seal(sender: typeof author, payload: unknown) {
    return sender.signEvent({
      kind: 13,
      tags: [],
      created_at: draft.created_at,
      content: sender.nip44Encrypt(recipient, JSON.stringify(payload)),
    })
  }
  for (const bad of [
    seal(viewer, rumor),
    seal(author, { ...rumor, id: '1'.repeat(64) }),
    { ...seal(author, rumor), sig: 'a'.repeat(128) },
    seal(author, { ...rumor, tags: null }),
    seal(author, null),
  ])
    assert.equal(chat.receive(createWrap(bad, recipient)), false)
  assert.deepEqual(chat.rows(''), [])
  assert.equal(chat.receive(createWrap(seal(author, rumor), recipient)), true)
  assert.equal(chat.receive(createWrap(seal(author, rumor), recipient)), false)
})

test('a 32-byte broadcast secret accepts a full-length Unicode message without plaintext fallback', async () => {
  const stream = '30311:' + author.pubkey + ':02' + 'd7'.repeat(32)
  const chat = new LiveChat(stream, secret.slice(2))
  const text = '🔥'.repeat(1000)
  const wire = await chat.post(text, author)
  assert.equal(wire.kind, 1059)
  assert.equal(chat.receive({ ...wire, content: 'A'.repeat(50000) }), false)
  assert.equal(chat.receive(wire), true)
  assert.equal(chat.rows('')[0].text, text)
  assert.throws(() => new LiveChat('not-an-address', secret))
})

function syntheticBolt11(sats: number): string {
  const hrp = `lnbc${sats * 10}n`
  const charset = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]
  const polymod = (values: number[]) => {
    let chk = 1
    for (const v of values) {
      const top = chk >> 25
      chk = ((chk & 0x1ffffff) << 5) ^ v
      for (let i = 0; i < 5; i += 1) if ((top >> i) & 1) chk ^= gen[i]
    }
    return chk >>> 0
  }
  const hrpExpand = [...hrp].map((c) => c.charCodeAt(0) >> 5).concat(
    [0],
    [...hrp].map((c) => c.charCodeAt(0) & 31),
  )
  const data = new Array<number>(112).fill(0)
  const mod = polymod([...hrpExpand, ...data, 0, 0, 0, 0, 0, 0]) ^ 1
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >> (5 * (5 - i))) & 31)
  return `${hrp}1${[...data, ...checksum].map((w) => charset[w]).join('')}`
}

test('public stream chat displays verified kind 9735 tips chronologically and rejects forged receipts', async () => {
  const provider = identity(9)
  const attacker = identity(10)
  const chat = new LiveChat(address)
  const msg = author.signEvent({ ...draft, created_at: 1700000010, content: 'Welcome!' })
  assert.equal(chat.receive(msg), true)

  const reqPublic = viewer.signEvent({
    kind: 9734,
    created_at: 1700000015,
    tags: [
      ['p', author.pubkey],
      ['a', address],
      ['amount', '500000'],
    ],
    content: 'Great stream!',
  })
  const receiptPublic = provider.signEvent({
    kind: 9735,
    created_at: 1700000015,
    tags: [
      ['p', author.pubkey],
      ['a', address],
      ['bolt11', syntheticBolt11(500)],
      ['description', JSON.stringify(reqPublic)],
    ],
    content: '',
  })

  const reqAnon = viewer.signEvent({
    kind: 9734,
    created_at: 1700000005,
    tags: [
      ['p', author.pubkey],
      ['a', address],
      ['amount', '100000'],
      ['anon', ''],
    ],
    content: 'Secret cheer',
  })
  const receiptAnon = provider.signEvent({
    kind: 9735,
    created_at: 1700000005,
    tags: [
      ['p', author.pubkey],
      ['a', address],
      ['bolt11', syntheticBolt11(100)],
      ['description', JSON.stringify(reqAnon)],
    ],
    content: '',
  })

  const forgedReceipt = attacker.signEvent({
    kind: 9735,
    created_at: 1700000020,
    tags: [
      ['p', author.pubkey],
      ['a', address],
      ['bolt11', syntheticBolt11(999)],
      ['description', JSON.stringify(reqPublic)],
    ],
    content: '',
  })

  assert.equal(chat.receiveTip(forgedReceipt, provider.pubkey), false)
  assert.equal(chat.receiveTip(receiptPublic, provider.pubkey), true)
  assert.equal(chat.receiveTip(receiptPublic, provider.pubkey), false)
  assert.equal(chat.receiveTip(receiptAnon, provider.pubkey), true)

  const rows = chat.rows(viewer.pubkey)
  assert.equal(rows.length, 3)
  assert.deepEqual(rows[0].tip, { amountSats: 100, anonymous: true })
  assert.equal(rows[0].pubkey, '')
  assert.equal(rows[0].text, 'Secret cheer')
  assert.equal(rows[1].tip, undefined)
  assert.equal(rows[1].text, 'Welcome!')
  assert.deepEqual(rows[2].tip, { amountSats: 500, anonymous: false })
  assert.equal(rows[2].pubkey, viewer.pubkey)
  assert.equal(rows[2].text, 'Great stream!')

  // Encrypted link-only rooms reject public tip receipts.
  const privateChat = new LiveChat(address, secret)
  assert.equal(privateChat.receiveTip(receiptPublic, provider.pubkey), false)
})
