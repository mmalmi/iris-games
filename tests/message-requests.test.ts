import assert from 'node:assert/strict'
import test from 'node:test'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { FriendChatEngine, encodeWire, decodeWire } from '../src/friend-chat.ts'
import { recordRecentPlayers } from '../src/message-requests.ts'
import { buildPresenceEvent } from '../src/presence.ts'
import { readGamesSettings, writeGamesSettings } from '../src/playtime.ts'

const day = 86_400_000

function fixture() {
  let now = 1_760_000_000_000
  let outgoing = 0
  let dials = 0
  let id = 0
  const data = new Map<string, string>()
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value) },
    removeItem: (key: string) => { data.delete(key) },
  }
  const viewer = getPublicKey(generateSecretKey())
  function open(ownerPubkey = viewer) {
    return new FriendChatEngine({
      ownerPubkey,
      localPeerFull: '02' + getPublicKey(generateSecretKey()),
      sendDatagram: (_, bytes) => { if (decodeWire(bytes)?.type === 'ack') outgoing++ },
      dialDirect: () => { dials++ },
      storage,
      nowMs: () => now,
    })
  }
  function peer() {
    const key = generateSecretKey()
    const pubkey = getPublicKey(key)
    const addr = getPublicKey(generateSecretKey())
    const proof = () => finalizeEvent(
      buildPresenceEvent({ mode: 'online', fipsPeer: '02' + addr, nowSec: Math.floor(now / 1000) }),
      key,
    )
    function message(text = 'Hello', attach = true) {
      return encodeWire({ v: 1, type: 'msg', id: (++id).toString(16).padStart(16, '0'), text, proof: attach ? proof() : undefined })
    }
    return { pubkey, addr, message, hello: () => encodeWire({ v: 1, type: 'hello', proof: proof() }) }
  }
  return {
    open, peer, storage, viewer, now: () => now,
    acks: () => outgoing, dials: () => dials,
    advance: (delta: number) => { now += delta },
  }
}

test('recent players can request a chat without opening a thread, call or direct connection', () => {
  const { open, peer, acks, dials } = fixture()
  const chat = open()
  const player = peer()
  const other = peer()
  const msg = player.message()
  assert.equal(chat.handleDatagram(player.addr, msg), false)
  chat.rememberPlayers([player.pubkey])
  assert.equal(chat.handleDatagram(other.addr, msg), false)
  assert.equal(chat.handleDatagram(player.addr, msg), true)
  assert.equal(chat.handleDatagram(player.addr, msg), false)
  assert.equal(acks(), 2)
  assert.equal(chat.handleDatagram(player.addr, player.message('spam')), false)
  assert.equal(acks(), 2)
  assert.deepEqual(chat.getRequests().map(m => m.text), ['Hello'])
  assert.equal(chat.getThreads().size, 0)
  assert.equal(chat.getLastIncoming(), null)
  assert.equal(chat.getTotalUnread(), 0)
  assert.equal(chat.getFriendForFipsPeer(player.addr), null)
  assert.equal(chat.isAllowedFipsPeer(player.addr), false)
  assert.equal(chat.getPresence(player.pubkey), undefined)
  assert.equal(dials(), 0)
  assert.equal(chat.acceptRequest(player.pubkey), true)
  assert.equal(chat.getRequests().length, 0)
  assert.equal(chat.getThreads().get(player.pubkey)?.[0].text, 'Hello')
  assert.equal(chat.getLastIncoming(), null)
  assert.equal(chat.getTotalUnread(), 0)
  assert.equal(chat.handleDatagram(player.addr, player.message('reply')), true)
  assert.equal(chat.getLastIncoming()?.text, 'reply')
  assert.equal(chat.getTotalUnread(), 1)
  assert.equal(chat.getFriendForFipsPeer(player.addr), null)
  assert.equal(chat.isAllowedFipsPeer(player.addr), false)
  chat.setMessagePolicy('friends')
  assert.equal(chat.handleDatagram(player.addr, player.message('blocked')), false)
  chat.setAllowedFriends([player.pubkey])
  assert.equal(chat.handleDatagram(player.addr, player.message('friend')), true)
  assert.equal(chat.getFriendForFipsPeer(player.addr)?.pubkey, player.pubkey)
  chat.close()
})

test('requests allow a separate signed hello, expire and respect account isolation and decline cooldown', () => {
  const { open, peer, advance } = fixture()
  const p = peer()
  const first = open()
  first.rememberPlayers([p.pubkey])
  assert.equal(first.handleDatagram(p.addr, p.hello()), true)
  assert.equal(first.handleDatagram(p.addr, p.message('Hi', false)), true)
  first.close()
  const other = open(getPublicKey(generateSecretKey()))
  assert.equal(other.getRequests().length, 0)
  assert.equal(other.handleDatagram(p.addr, p.message()), false)
  other.close()
  const same = open()
  assert.equal(same.getRequests()[0]?.text, 'Hi')
  same.declineRequest(p.pubkey)
  same.close()
  const resumed = open()
  advance(day)
  resumed.rememberPlayers([p.pubkey])
  assert.equal(resumed.handleDatagram(p.addr, p.message()), false)
  advance(6 * day)
  assert.equal(resumed.handleDatagram(p.addr, p.message()), true)
  advance(7 * day)
  assert.equal(resumed.getRequests().length, 0)
  assert.equal(resumed.handleDatagram(p.addr, p.message()), false)
  resumed.close()
})

test('everyone still limits requests, including across reloads, without blocking friends', () => {
  const { open, peer, advance } = fixture()
  const chat = open()
  chat.setMessagePolicy('everyone')
  const peers = Array.from({ length: 11 }, peer)
  for (const p of peers) chat.handleDatagram(p.addr, p.message())
  assert.equal(chat.getRequests().length, 10)
  chat.declineRequest(peers[0].pubkey)
  chat.close()
  const next = open()
  next.setMessagePolicy('everyone')
  const last = peers.at(-1)!
  assert.equal(next.handleDatagram(last.addr, last.message()), false)
  advance(day / 24)
  assert.equal(next.handleDatagram(last.addr, last.message()), true)
  const friend = peer()
  next.setAllowedFriends([friend.pubkey])
  assert.equal(next.handleDatagram(friend.addr, friend.message()), true)
  assert.equal(next.getTotalUnread(), 1)
  next.setMessagePolicy('friends')
  assert.equal(next.getRequests().length, 0)
  next.close()
})

test('the default policy is recent players and does not enable public presence', () => {
  const { storage } = fixture()
  assert.equal(readGamesSettings(storage).messagePolicy, 'recent')
  assert.equal(writeGamesSettings({ messagePolicy: 'friends' }, storage).showPresence, false)
  assert.equal(writeGamesSettings({ showPlaying: true }, storage).messagePolicy, 'friends')
  assert.equal(writeGamesSettings({ messagePolicy: 'everyone' }, storage).showPresence, false)
})

test('verified sessions played with public presence off still count locally for one week', () => {
  const { open, peer, storage, viewer, now, advance } = fixture()
  const player = peer()
  const other = peer()
  recordRecentPlayers(viewer, storage, [player.pubkey, viewer, 'guest'], now())
  assert.equal(readGamesSettings(storage).showPresence, false)
  advance(6 * day)
  const chat = open()
  assert.equal(chat.handleDatagram(other.addr, other.message()), false)
  assert.equal(chat.handleDatagram(player.addr, player.message()), true)
  chat.close()
  advance(day)
  const expired = open()
  assert.equal(expired.handleDatagram(player.addr, player.message()), false)
  expired.close()
})

test('friends-only suspends approved chats without deleting approvals or enabling calls', () => {
  const { open, peer } = fixture()
  const player = peer()
  const chat = open()
  chat.setMessagePolicy('everyone')
  assert.equal(chat.handleDatagram(player.addr, player.message()), true)
  assert.equal(chat.acceptRequest(player.pubkey), true)
  chat.setMessagePolicy('friends')
  chat.close()
  const next = open()
  next.setMessagePolicy('friends')
  assert.equal(next.handleDatagram(player.addr, player.message()), false)
  next.setMessagePolicy('recent')
  assert.equal(next.handleDatagram(player.addr, player.message()), true)
  assert.equal(next.getTotalUnread(), 1)
  assert.equal(next.getRequests().length, 0)
  assert.equal(next.getFriendForFipsPeer(player.addr), null)
  next.close()
})

test('a late follow list delivers a pending message and unfollow revokes access', () => {
  const { open, peer } = fixture()
  const player = peer()
  const chat = open()
  chat.setMessagePolicy('everyone')
  assert.equal(chat.handleDatagram(player.addr, player.message()), true)
  chat.setAllowedFriends([player.pubkey])
  assert.equal(chat.getTotalUnread(), 1)
  assert.equal(chat.getRequests().length, 0)
  assert.equal(chat.getThreads().get(player.pubkey)?.length, 1)
  chat.setAllowedFriends([])
  assert.equal(chat.handleDatagram(player.addr, player.message()), false)
  assert.equal(chat.getFriendForFipsPeer(player.addr), null)
  chat.close()
})
