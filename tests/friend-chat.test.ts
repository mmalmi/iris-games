import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { SocialGraph } from 'nostr-social-graph'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { npubEncode } from 'nostr-tools/nip19'
import { resetNostrBusForTests, useNostrWebSocketImplementation } from '../src/nostr-bus.ts'
import {
  FriendChatEngine,
  decodeWire,
  encodeWire,
  sanitizeInvite,
  verifyEncryptedPresenceProof,
} from '../src/friend-chat.ts'
import { encodeJoinToken } from '../src/haps-address.ts'
import {
  PRESENCE_HEARTBEAT_MS,
  buildEncryptedPresenceEvent,
  createPresenceController,
  decryptPresenceEvent,
  generatePresenceChannel,
  parseEncryptedPresenceEvents,
  type FriendPresenceGrant,
} from '../src/presence.ts'
import { computeSocialContext, parseProfileEvent } from '../src/publisher-trust.ts'
import {
  buildUpdatedContactsEvent,
  favoritePubkeysFor,
  isFavoriteUser,
  isMutualFavorite,
  markMutualFavorite,
  setFavoriteUser,
  togglePublicFollow,
  togglePublicMute,
  type StorageLike,
} from '../src/user-relations.ts'

function makeStorage(): StorageLike {
  const data = new Map<string, string>()
  return {
    get length() {
      return data.size
    },
    key(i: number) {
      return [...data.keys()][i] ?? null
    },
    getItem(k: string) {
      return data.get(k) ?? null
    },
    setItem(k: string, v: string) {
      data.set(k, v)
    },
  }
}

function makePeerFull(prefix: '02' | '03' = '02'): string {
  return prefix + getPublicKey(generateSecretKey())
}

test('encrypted presence encodes and validates optional fips peer and strips it on clear', () => {
  const pk = getPublicKey(generateSecretKey())
  const ch = generatePresenceChannel(0, 1_760_000_000)
  const grant: FriendPresenceGrant = {
    pubkey: pk,
    channelPk: ch.channelPk,
    readSk: ch.readSk,
    epoch: ch.epoch,
  }
  const grants = new Map([[grant.channelPk, grant]])
  const peer = makePeerFull('02')
  const now = 1_760_000_000

  const ev = buildEncryptedPresenceEvent(ch, { mode: 'online', fipsPeer: peer, nowSec: now })
  assert.equal(ev.pubkey, ch.channelPk)
  assert.notEqual(ev.pubkey, pk)
  assert.equal(ev.content.includes(peer), false)

  const parsed = parseEncryptedPresenceEvents(grants, [ev], now + 5).online.get(pk)
  assert.equal(parsed?.status, 'online')
  assert.equal(parsed?.fipsPeer, peer)

  const verified = verifyEncryptedPresenceProof(grants, peer.slice(2), ev, now + 5)
  assert.equal(verified?.pubkey, pk)
  assert.equal(verifyEncryptedPresenceProof(grants, makePeerFull('02').slice(2), ev, now + 5), null)
  assert.equal(verifyEncryptedPresenceProof(grants, peer.slice(2), ev, now + 500), null)

  // Malformed fips peer is ignored.
  const badEv = buildEncryptedPresenceEvent(ch, { mode: 'online', fipsPeer: '04bad', nowSec: now })
  const badParsed = decryptPresenceEvent(grant, badEv, now + 5)
  assert.ok(badParsed?.kind === 'presence')
  assert.equal(badParsed.presence.fipsPeer, undefined)

  // Clear produces empty content without leaking fips.
  const clearEv = buildEncryptedPresenceEvent(ch, { mode: 'clear', fipsPeer: peer, nowSec: now + 1 })
  assert.equal(clearEv.content, '')
  assert.deepEqual(decryptPresenceEvent(grant, clearEv, now + 5), {
    kind: 'clear',
    pubkey: pk,
    updatedAt: now + 1,
  })
})

test('profile about bio and social graph context parse cleanly', async () => {
  const parsed = parseProfileEvent({
    kind: 0,
    created_at: 100,
    content: JSON.stringify({
      display_name: 'Nova',
      about: '  Building\u202E indie games\r\n\r\n\r\non Iris  ',
    }),
  })
  assert.equal(parsed?.display_name, 'Nova')
  assert.equal(parsed?.about, 'Building indie games\n\non Iris')

  const viewerSk = generateSecretKey()
  const viewer = getPublicKey(viewerSk)
  const mutualSk = generateSecretKey()
  const mutual = getPublicKey(mutualSk)
  const subjectSk = generateSecretKey()
  const subject = getPublicKey(subjectSk)
  const now = Math.floor(Date.now() / 1000)

  const graph = new SocialGraph(viewer)
  graph.handleEvent(
    [
      finalizeEvent({ kind: 3, created_at: now, tags: [['p', mutual]], content: '' }, viewerSk),
      finalizeEvent({ kind: 3, created_at: now, tags: [['p', subject]], content: '' }, mutualSk),
      finalizeEvent({ kind: 3, created_at: now, tags: [['p', viewer]], content: '' }, subjectSk),
    ],
    true,
  )
  await graph.setRoot(viewer)

  const ctx = computeSocialContext(graph, subject, viewer, viewer, 3)
  assert.deepEqual(ctx.followedBy, { pubkeys: [mutual], total: 1 })
  assert.equal(ctx.followsViewer, true)
})

test('FriendChatEngine authenticates friends via encrypted presence grants, rejects strangers, delivers acks and sanitizes invites', () => {
  const alicePk = getPublicKey(generateSecretKey())
  const bobPk = getPublicKey(generateSecretKey())
  const strangerPk = getPublicKey(generateSecretKey())

  const alicePeer = makePeerFull('02')
  const bobPeer = makePeerFull('03')
  const strangerPeer = makePeerFull('02')

  let nowMs = 1_760_000_000_000
  const nowSec = () => Math.floor(nowMs / 1000)

  const aliceCh = generatePresenceChannel(0, nowSec())
  const bobCh = generatePresenceChannel(0, nowSec())
  const strangerCh = generatePresenceChannel(0, nowSec())

  const aliceGrant: FriendPresenceGrant = {
    pubkey: alicePk,
    channelPk: aliceCh.channelPk,
    readSk: aliceCh.readSk,
    epoch: aliceCh.epoch,
  }
  const bobGrant: FriendPresenceGrant = {
    pubkey: bobPk,
    channelPk: bobCh.channelPk,
    readSk: bobCh.readSk,
    epoch: bobCh.epoch,
  }

  const aliceProof = buildEncryptedPresenceEvent(aliceCh, { mode: 'online', fipsPeer: alicePeer, nowSec: nowSec() })
  const bobProof = buildEncryptedPresenceEvent(bobCh, { mode: 'online', fipsPeer: bobPeer, nowSec: nowSec() })
  const strangerProof = buildEncryptedPresenceEvent(strangerCh, {
    mode: 'online',
    fipsPeer: strangerPeer,
    nowSec: nowSec(),
  })

  const inbox: Array<{ from: string; to: string; payload: Uint8Array }> = []
  let alice!: FriendChatEngine
  let bob!: FriendChatEngine

  const route = (fromPeerFull: string) => (dstPeerFull: string, payload: Uint8Array) => {
    inbox.push({ from: fromPeerFull, to: dstPeerFull, payload })
  }

  alice = new FriendChatEngine({
    ownerPubkey: alicePk,
    localPeerFull: alicePeer,
    localChannel: aliceCh,
    sendDatagram: route(alicePeer),
    nowMs: () => nowMs,
    retryDelaysMs: [],
    deliveryTimeoutMs: 60_000,
  })
  bob = new FriendChatEngine({
    ownerPubkey: bobPk,
    localPeerFull: bobPeer,
    localChannel: bobCh,
    sendDatagram: route(bobPeer),
    nowMs: () => nowMs,
    retryDelaysMs: [],
    deliveryTimeoutMs: 60_000,
  })

  const flush = () => {
    while (inbox.length) {
      const next = inbox.shift()!
      const target = next.to.slice(2) === bobPeer.slice(2) ? bob : next.to.slice(2) === alicePeer.slice(2) ? alice : null
      target?.handleDatagram(next.from.slice(2), next.payload)
    }
  }

  alice.setLocalProof(aliceProof)
  bob.setLocalProof(bobProof)
  alice.setFriendGrants([bobPk], [bobGrant])
  bob.setFriendGrants([alicePk], [aliceGrant])

  // Alice learns Bob's live presence and sends a text + canonical game invite.
  alice.ingestPresence(
    parseEncryptedPresenceEvents(new Map([[bobGrant.channelPk, bobGrant]]), [bobProof], nowSec()).online.values(),
  )
  const sent = alice.sendMessage(bobPk, {
    text: 'Ready for Pond Hop?',
    invite: { game: 'Pond Hop', url: 'https://games.iris.to/?pond' },
  })
  assert.equal(sent.status, 'sending')

  flush()

  // Bob receives authenticated message and unread count increments; Alice gets delivery ack.
  const bobMsgs = bob.getThreads().get(alicePk) ?? []
  assert.equal(bobMsgs.length, 1)
  assert.equal(bobMsgs[0].text, 'Ready for Pond Hop?')
  assert.deepEqual(bobMsgs[0].invite, { game: 'Pond Hop', url: 'https://games.iris.to/?pond' })
  assert.equal(bob.getTotalUnread(), 1)

  const aliceMsgs = alice.getThreads().get(bobPk) ?? []
  assert.equal(aliceMsgs[0].status, 'delivered')

  // Opening thread clears unread; Bob can reply immediately because Alice's proof populated Bob's live presence.
  bob.setActiveThread(alicePk)
  assert.equal(bob.getTotalUnread(), 0)
  bob.sendMessage(alicePk, { text: 'Joining now!' })
  flush()
  assert.equal(alice.getThreads().get(bobPk)?.length, 2)
  assert.equal(alice.getThreads().get(bobPk)?.[1].text, 'Joining now!')
  assert.equal(alice.getTotalUnread(), 1)

  // Duplicate delivery is ignored cleanly.
  const dup = encodeWire({ v: 1, type: 'msg', id: sent.id, text: 'Duplicate', proof: aliceProof })
  assert.equal(bob.handleDatagram(alicePeer.slice(2), dup), false)
  assert.equal(bob.getThreads().get(alicePk)?.length, 2)

  assert.equal(bob.getLastIncoming()?.text, 'Ready for Pond Hop?')
  assert.equal(bob.getLastIncoming()?.invite?.game, 'Pond Hop')
  assert.equal(alice.getLastIncoming()?.text, 'Joining now!')

  // Stranger not in grants is silently rejected.
  const spam = encodeWire({ v: 1, type: 'msg', id: 'abcdef0123456789', text: 'spam', proof: strangerProof })
  assert.equal(bob.handleDatagram(strangerPeer.slice(2), spam), false)
  assert.equal(bob.getThreads().has(strangerPk), false)

  // Spoofed proof from wrong FIPS peer is rejected.
  const spoofed = encodeWire({ v: 1, type: 'msg', id: 'fedcba9876543210', text: 'impostor', proof: aliceProof })
  assert.equal(bob.handleDatagram(strangerPeer.slice(2), spoofed), false)

  // Receiver without cached proof triggers need_proof and recovers automatically.
  const freshBob = new FriendChatEngine({
    ownerPubkey: bobPk,
    localPeerFull: bobPeer,
    localChannel: bobCh,
    sendDatagram: route(bobPeer),
    nowMs: () => nowMs,
    retryDelaysMs: [],
    deliveryTimeoutMs: 60_000,
  })
  freshBob.setFriendGrants([alicePk], [aliceGrant])
  const noProofMsg = encodeWire({ v: 1, type: 'msg', id: '1122334455667788', text: 'hello' })
  assert.equal(freshBob.handleDatagram(alicePeer.slice(2), noProofMsg), false)
  assert.equal(decodeWire(inbox.pop()!.payload)?.type, 'need_proof')

  // Clear event removes friend from online presence immediately.
  const clearEv = buildEncryptedPresenceEvent(bobCh, { mode: 'clear', nowSec: nowSec() + 2 })
  const clearRes = decryptPresenceEvent(bobGrant, clearEv, nowSec() + 2)!
  alice.applyPresenceResult(clearRes)
  assert.equal(alice.getPresence(bobPk), undefined)

  // Invite URL sanitizer restricts to canonical Iris Games origin.
  assert.equal(sanitizeInvite({ game: 'Evil', url: 'javascript:alert(1)' }), undefined)
  assert.equal(sanitizeInvite({ game: 'Evil', url: 'https://evil.example/?pond' }), undefined)
  assert.equal(sanitizeInvite({ game: 'Evil', url: 'https://worlds.iris.to/#nhash1abc' }), undefined)
  assert.equal(sanitizeInvite({ game: 'Evil', url: 'https://user:pass@games.iris.to/?pond' }), undefined)
  assert.deepEqual(sanitizeInvite({ game: 'Pond Hop', url: 'https://games.iris.to/?pond' }), {
    game: 'Pond Hop',
    url: 'https://games.iris.to/?pond',
  })
  const cleanInvite = `https://games.iris.to/${npubEncode(alicePk)}/pond-hop/play#join=${encodeJoinToken(alicePeer, 'a'.repeat(48))}`
  assert.deepEqual(sanitizeInvite({ game: 'Pond Hop', url: cleanInvite }), {
    game: 'Pond Hop',
    url: cleanInvite,
  })
  assert.equal(sanitizeInvite({ game: 'Bad', url: 'https://games.iris.to/arbitrary/path' }), undefined)

  alice.close()
  bob.close()
  freshBob.close()
})

test('FriendChatEngine queues messages for offline friends, persists across restarts, and delivers on live presence', () => {
  const alicePk = getPublicKey(generateSecretKey())
  const samPk = getPublicKey(generateSecretKey())
  const alicePeer = makePeerFull('02')
  const samPeer = makePeerFull('03')
  const storage = makeStorage()

  let nowMs = 1_760_000_000_000
  const nowSec = () => Math.floor(nowMs / 1000)

  const aliceCh = generatePresenceChannel(0, nowSec())
  const samCh = generatePresenceChannel(0, nowSec())
  const aliceGrant: FriendPresenceGrant = {
    pubkey: alicePk,
    channelPk: aliceCh.channelPk,
    readSk: aliceCh.readSk,
    epoch: aliceCh.epoch,
  }
  const samGrant: FriendPresenceGrant = {
    pubkey: samPk,
    channelPk: samCh.channelPk,
    readSk: samCh.readSk,
    epoch: samCh.epoch,
  }

  const aliceProof = buildEncryptedPresenceEvent(aliceCh, { mode: 'online', fipsPeer: alicePeer, nowSec: nowSec() })
  const samProof = buildEncryptedPresenceEvent(samCh, { mode: 'online', fipsPeer: samPeer, nowSec: nowSec() })

  const inbox: Array<{ from: string; to: string; payload: Uint8Array }> = []
  const route = (fromPeerFull: string) => (dstPeerFull: string, payload: Uint8Array) => {
    inbox.push({ from: fromPeerFull, to: dstPeerFull, payload })
  }

  const alice1 = new FriendChatEngine({
    ownerPubkey: alicePk,
    localPeerFull: alicePeer,
    localChannel: aliceCh,
    sendDatagram: route(alicePeer),
    nowMs: () => nowMs,
    storage,
    retryDelaysMs: [],
    deliveryTimeoutMs: 60_000,
  })
  alice1.setLocalProof(aliceProof)
  alice1.setFriendGrants([samPk], [samGrant])

  // Sam is offline -> message is queued locally with distinct status and zero datagrams sent.
  const queued = alice1.sendMessage(samPk, { text: 'Catch you when you are back!' })
  assert.equal(queued.status, 'queued')
  assert.equal(inbox.length, 0)
  alice1.close()

  // Simulate reload: new FriendChatEngine hydrates the persisted queued message.
  const alice2 = new FriendChatEngine({
    ownerPubkey: alicePk,
    localPeerFull: alicePeer,
    localChannel: aliceCh,
    sendDatagram: route(alicePeer),
    nowMs: () => nowMs,
    storage,
    retryDelaysMs: [],
    deliveryTimeoutMs: 60_000,
  })
  const sam = new FriendChatEngine({
    ownerPubkey: samPk,
    localPeerFull: samPeer,
    localChannel: samCh,
    sendDatagram: route(samPeer),
    nowMs: () => nowMs,
    retryDelaysMs: [],
    deliveryTimeoutMs: 60_000,
  })
  alice2.setLocalProof(aliceProof)
  alice2.setFriendGrants([samPk], [samGrant])
  sam.setLocalProof(samProof)
  sam.setFriendGrants([alicePk], [aliceGrant])

  assert.equal(alice2.getThreads().get(samPk)?.[0].status, 'queued')
  assert.equal(alice2.getThreads().get(samPk)?.[0].text, 'Catch you when you are back!')

  // Sam comes online -> Alice ingests Sam's encrypted presence -> queue flushes automatically and transitions to delivered on ack!
  alice2.ingestPresence(
    parseEncryptedPresenceEvents(new Map([[samGrant.channelPk, samGrant]]), [samProof], nowSec()).online.values(),
  )
  assert.equal(alice2.getThreads().get(samPk)?.[0].status, 'sending')
  assert.ok(inbox.length > 0)

  while (inbox.length) {
    const next = inbox.shift()!
    const target = next.to.slice(2) === samPeer.slice(2) ? sam : next.to.slice(2) === alicePeer.slice(2) ? alice2 : null
    target?.handleDatagram(next.from.slice(2), next.payload)
  }

  assert.equal(sam.getThreads().get(alicePk)?.[0].text, 'Catch you when you are back!')
  assert.equal(alice2.getThreads().get(samPk)?.[0].status, 'delivered')

  // Verify delivered message was cleared from persisted queue storage.
  const alice3 = new FriendChatEngine({
    ownerPubkey: alicePk,
    localPeerFull: alicePeer,
    localChannel: aliceCh,
    sendDatagram: route(alicePeer),
    nowMs: () => nowMs,
    storage,
  })
  assert.equal(alice3.getThreads().has(samPk), false)

  alice2.close()
  alice3.close()
  sam.close()
})

test('private favorites stay account-scoped and local without touching other accounts or self', () => {
  const storage = makeStorage()
  const viewerA = getPublicKey(generateSecretKey())
  const viewerB = getPublicKey(generateSecretKey())
  const target = getPublicKey(generateSecretKey())

  assert.equal(isFavoriteUser(viewerA, target, storage), false)
  setFavoriteUser(viewerA, target, true, 'River', storage)
  assert.equal(isFavoriteUser(viewerA, target, storage), true)
  assert.equal(isFavoriteUser(viewerB, target, storage), false)
  assert.deepEqual(favoritePubkeysFor(viewerA, storage), [target])
  assert.deepEqual(favoritePubkeysFor(viewerB, storage), [])

  // Cannot favorite self.
  setFavoriteUser(viewerA, viewerA, true, 'Me', storage)
  assert.equal(isFavoriteUser(viewerA, viewerA, storage), false)

  // Mutual favorite marks private favorite and clears cleanly when unfavorited.
  markMutualFavorite(viewerA, target, 'River', storage)
  assert.equal(isFavoriteUser(viewerA, target, storage), true)
  assert.equal(isMutualFavorite(viewerA, target, storage), true)
  assert.equal(isMutualFavorite(viewerB, target, storage), false)

  // Unfavorite removes cleanly (including mutual favorite status).
  setFavoriteUser(viewerA, target, false, 'River', storage)
  assert.equal(isFavoriteUser(viewerA, target, storage), false)
  assert.equal(isMutualFavorite(viewerA, target, storage), false)
  assert.deepEqual(favoritePubkeysFor(viewerA, storage), [])
})

// Mock relay pool for public follow and mute list updates.
let relayEvents: Event[] = []
let published: Event[] = []
let stallRelay = false
let rejectPublish = false

useNostrWebSocketImplementation(
  class {
    static readonly OPEN = 1
    readyState = 1
    onopen?: () => void
    onmessage?: (event: { data: string }) => void
    onerror?: () => void
    onclose?: () => void
    constructor(_url: string) {
      queueMicrotask(() => this.onopen?.())
    }
    send(raw: string) {
      const [verb, a, filter] = JSON.parse(raw)
      if (verb === 'REQ') {
        if (stallRelay) return
        queueMicrotask(() => {
          if (filter?.kinds?.includes(3) || filter?.kinds?.includes(10000)) {
            for (const ev of relayEvents) this.onmessage?.({ data: JSON.stringify(['EVENT', a, ev]) })
          }
          this.onmessage?.({ data: JSON.stringify(['EOSE', a]) })
        })
      } else if (verb === 'EVENT') {
        published.push(a as Event)
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(['OK', a.id, !rejectPublish, rejectPublish ? 'blocked' : '']) }))
      }
    }
    close() {
      this.readyState = 3
    }
  } as unknown as typeof WebSocket,
)

beforeEach(async () => {
  await resetNostrBusForTests()
  relayEvents = []
  published = []
  rejectPublish = false
  stallRelay = false
})
after(async () => {
  await resetNostrBusForTests()
  useNostrWebSocketImplementation(undefined)
})

test('checking presence does not postpone the heartbeat and a failed renewal retries before expiry', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const channel = generatePresenceChannel()
  const signed: Event[] = []
  const controller = createPresenceController({ channel: () => channel, onSigned: (ev) => signed.push(ev) })
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms)
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  try {
    await controller.sync()
    await advance(PRESENCE_HEARTBEAT_MS - 10_000)
    await controller.sync()
    assert.equal(signed.length, 1)
    rejectPublish = true
    await advance(10_000)
    assert.equal(signed.length, 2)
    rejectPublish = false
    await advance(15_000)
    assert.equal(signed.length, 3)
    const expiry = signed[0].tags.find(([name]) => name === 'expiration')?.[1]
    assert.ok(signed[2].created_at < Number(expiry))
    assert.ok(published.some((event) => event.id === signed[2].id))
  } finally {
    controller.stop()
    await advance(2 * PRESENCE_HEARTBEAT_MS)
    assert.equal(published.at(-1)?.content, '')
  }
})

test('public follow merges safely onto latest kind-3 list, preserves metadata and refuses blind overwrite', async () => {
  const viewerSk = generateSecretKey()
  const viewer = getPublicKey(viewerSk)
  const friendA = getPublicKey(generateSecretKey())
  const friendB = getPublicKey(generateSecretKey())
  const existing = finalizeEvent(
    {
      kind: 3,
      created_at: 1000,
      tags: [
        ['p', friendA, 'wss://relay.example', 'Alpha'],
        ['t', 'keep-me'],
      ],
      content: '{"wss://relay.example":{"read":true}}',
    },
    viewerSk,
  )

  const added = buildUpdatedContactsEvent(existing, friendB, true, 900)
  assert.equal(added.created_at, 1001)
  assert.equal(added.content, existing.content)
  assert.deepEqual(added.tags, [
    ['p', friendA, 'wss://relay.example', 'Alpha'],
    ['t', 'keep-me'],
    ['p', friendB],
  ])

  const removed = buildUpdatedContactsEvent({ ...existing, tags: added.tags, created_at: added.created_at }, friendA, false, 1005)
  assert.deepEqual(removed.tags, [
    ['t', 'keep-me'],
    ['p', friendB],
  ])

  // Refuses to wipe follows when relays fail to respond and no base list is cached.
  stallRelay = true
  const signer = {
    pubkey: viewer,
    signEvent: (draft: Parameters<typeof finalizeEvent>[0]) => finalizeEvent(draft, viewerSk),
  }
  await assert.rejects(
    togglePublicFollow(viewer, friendB, true, {
      signer,
      readTimeoutMs: 60,
      ingest: async () => {},
    }),
    /follow list/i,
  )
  assert.equal(published.length, 0)

  // With latest kind-3 available on relay, merges and publishes cleanly.
  stallRelay = false
  relayEvents = [existing]
  const ingested: Event[] = []
  const signed = await togglePublicFollow(viewer, friendB, true, {
    signer,
    ingest: async (events) => {
      ingested.push(...events)
    },
  })
  assert.equal(signed.kind, 3)
  assert.equal(signed.tags.some((t) => t[0] === 'p' && t[1] === friendA && t[3] === 'Alpha'), true)
  assert.equal(signed.tags.some((t) => t[0] === 'p' && t[1] === friendB), true)
  assert.equal(ingested.length, 1)
  assert.ok(published.length >= 1)
})

test('public mute edits only the chosen p tag, preserves private content and uses the latest accepted list', async () => {
  const sk = generateSecretKey()
  const viewer = getPublicKey(sk)
  const target = getPublicKey(generateSecretKey())
  const other = getPublicKey(generateSecretKey())
  const tags = [['p', other, 'wss://hint.example', 'nickname'], ['e', 'f'.repeat(64)], ['word', 'spoilers']]
  const base = finalizeEvent({ kind: 10000, created_at: 300, tags, content: 'opaque encrypted content' }, sk)
  relayEvents = [base, finalizeEvent({ kind: 10000, created_at: 100, tags: [], content: '' }, sk)]
  const ingested: Event[] = []
  const options = {
    signer: { pubkey: viewer, signEvent: (draft: Parameters<typeof finalizeEvent>[0]) => finalizeEvent(draft, sk) },
    ingest: async (events: readonly Event[]) => { ingested.push(...events) },
  }
  const muted = await togglePublicMute(viewer, target, true, options)
  assert.equal(muted.kind, 10000)
  assert.deepEqual(muted.tags, [...tags, ['p', target]])
  assert.equal(muted.content, base.content)
  assert.ok(published.some(event => event.id === muted.id))
  const unmuted = await togglePublicMute(viewer, target, false, options)
  assert.ok(unmuted.created_at > muted.created_at)
  assert.deepEqual(unmuted.tags, tags)
  assert.equal(unmuted.content, base.content)
  assert.deepEqual(ingested, [muted, unmuted])
})

test('public mute rejects self, blind writes, overlapping updates and signer changes', async () => {
  const sk = generateSecretKey()
  const viewer = getPublicKey(sk)
  const target = getPublicKey(generateSecretKey())
  const options = {
    signer: { pubkey: viewer, signEvent: (draft: Parameters<typeof finalizeEvent>[0]) => finalizeEvent({ ...draft, tags: [] }, sk) },
    readTimeoutMs: 120,
    ingest: async () => assert.fail('must not change the graph'),
  }
  await assert.rejects(togglePublicMute(viewer, viewer, true, options), /Invalid profile/)
  stallRelay = true
  const first = togglePublicMute(viewer, target, true, options)
  await assert.rejects(togglePublicMute(viewer, getPublicKey(generateSecretKey()), true, options), /in progress/)
  await assert.rejects(first, /check your current mute list/)
  stallRelay = false
  await assert.rejects(togglePublicMute(viewer, target, false, options), /check your current mute list/)
  await assert.rejects(togglePublicMute(viewer, target, true, options), /sign the mute update/)
  assert.equal(published.length, 0)
})

test('public mute keeps an oversized list intact and cancels an abandoned signature request', async () => {
  const sk = generateSecretKey()
  const viewer = getPublicKey(sk)
  const target = getPublicKey(generateSecretKey())
  const controller = new AbortController()
  let signCalls = 0
  const options = {
    signer: {
      pubkey: viewer,
      signEvent(draft: Parameters<typeof finalizeEvent>[0]) {
        signCalls++
        controller.abort()
        return finalizeEvent(draft, sk)
      },
    },
    signal: controller.signal,
    ingest: async () => assert.fail('must not change the graph'),
  }
  relayEvents = [finalizeEvent({ kind: 10000, created_at: 300, tags: [], content: 'x'.repeat(16385) }, sk)]
  await assert.rejects(togglePublicMute(viewer, target, true, options), /check your current mute list/)
  assert.equal(signCalls, 0)
  relayEvents = []
  await assert.rejects(togglePublicMute(viewer, target, true, options), { name: 'AbortError' })
  assert.equal(signCalls, 1)
  assert.equal(published.length, 0)
})

test('relay rejection leaves the mute list unchanged', async () => {
  const sk = generateSecretKey()
  const viewer = getPublicKey(sk)
  const target = getPublicKey(generateSecretKey())
  const options = {
    signer: { pubkey: viewer, signEvent: (draft: Parameters<typeof finalizeEvent>[0]) => finalizeEvent(draft, sk) },
    ingest: async () => assert.fail('must not change the graph'),
  }
  rejectPublish = true
  await assert.rejects(togglePublicMute(viewer, target, true, options), /publish your mute update/)
  assert.ok(published.length > 0)
  assert.equal(published[0].kind, 10000)
})
