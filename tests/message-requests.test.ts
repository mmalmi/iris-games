import assert from 'node:assert/strict'
import test from 'node:test'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { LocalFriendsStore } from '../src/friends-store.ts'
import { readRecentPlayerSet, recordRecentPlayers } from '../src/message-requests.ts'
import { generatePresenceChannel, type OpenedFriendWrap } from '../src/presence.ts'
import { readGamesSettings, writeGamesSettings } from '../src/playtime.ts'

const day = 86_400_000

function fixture() {
  let now = 1_760_000_000_000
  let wrapSeq = 0
  const data = new Map<string, string>()
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value) },
    removeItem: (key: string) => { data.delete(key) },
  }
  const viewer = getPublicKey(generateSecretKey())
  const open = (owner = viewer) => new LocalFriendsStore({ owner, storage, now: () => now })
  const makeWrapId = () => (++wrapSeq).toString(16).padStart(64, '0')
  const makeReq = (sender: string): OpenedFriendWrap => ({
    wrapId: makeWrapId(),
    sender,
    createdAt: Math.floor(now / 1000),
    signal: { v: 1, app: 'iris-games', type: 'friend_request' },
  })
  const makeGrant = (sender: string, epoch = 1): OpenedFriendWrap => {
    const ch = generatePresenceChannel(epoch - 1, Math.floor(now / 1000))
    return {
      wrapId: makeWrapId(),
      sender,
      createdAt: Math.floor(now / 1000),
      signal: {
        v: 1,
        app: 'iris-games',
        type: 'presence_grant',
        channelPk: ch.channelPk,
        readSk: ch.readSk,
        epoch: ch.epoch,
      },
    }
  }
  return {
    open,
    makeReq,
    makeGrant,
    storage,
    viewer,
    now: () => now,
    advance: (delta: number) => { now += delta },
  }
}

test('local friend requests enforce recent/everyone/off policies, decline cooldown, and account isolation', () => {
  const { open, makeReq, storage, viewer, now, advance } = fixture()
  const store = open()
  const player = getPublicKey(generateSecretKey())
  const other = getPublicKey(generateSecretKey())

  // Under recent policy, non-recent player is ignored.
  assert.deepEqual(store.applyIncomingWrap(makeReq(player), 'recent', readRecentPlayerSet(viewer, storage, now())), {
    action: 'ignored',
  })

  recordRecentPlayers(viewer, storage, [player, viewer, 'guest'], now())
  advance(6 * day)
  assert.deepEqual(store.applyIncomingWrap(makeReq(other), 'recent', readRecentPlayerSet(viewer, storage, now())), {
    action: 'ignored',
  })
  assert.deepEqual(store.applyIncomingWrap(makeReq(player), 'recent', readRecentPlayerSet(viewer, storage, now())), {
    action: 'incoming_request',
    pubkey: player,
  })
  assert.equal(store.getIncomingRequests().length, 1)

  // Account isolation: a different account sees zero requests.
  const otherAccount = open(getPublicKey(generateSecretKey()))
  assert.equal(otherAccount.getIncomingRequests().length, 0)

  // Declining mutes retries for 7 days.
  assert.equal(store.declineRequest(player), true)
  const reloaded = open()
  assert.equal(reloaded.getIncomingRequests().length, 0)
  assert.deepEqual(reloaded.applyIncomingWrap(makeReq(player), 'everyone', new Set()), { action: 'ignored' })
  advance(7 * day)
  assert.deepEqual(reloaded.applyIncomingWrap(makeReq(player), 'everyone', new Set()), {
    action: 'incoming_request',
    pubkey: player,
  })

  // Policy off prunes pending incoming requests.
  assert.equal(reloaded.pruneIncomingByPolicy('off', new Set()), true)
  assert.equal(reloaded.getIncomingRequests().length, 0)
})

test('crossed friend requests and accepted grants promote automatically and unfriend rotates the channel', () => {
  const { open, makeReq, makeGrant } = fixture()
  const store = open()
  const alice = getPublicKey(generateSecretKey())
  const bob = getPublicKey(generateSecretKey())

  // Outgoing request + incoming presence grant from recipient promotes to mutual friend and triggers return grant.
  assert.deepEqual(store.requestFriend(alice, 'Alice'), { status: 'outgoing', needsRequest: true })
  const grantWrap = makeGrant(alice, 1)
  assert.deepEqual(store.applyIncomingWrap(grantWrap, 'everyone', new Set()), {
    action: 'send_grant',
    pubkey: alice,
    promoted: true,
  })
  assert.equal(store.isFriend(alice), true)
  assert.equal(store.getGrants().length, 1)

  // Crossed outgoing + incoming friend_request promotes immediately.
  assert.deepEqual(store.requestFriend(bob, 'Bob'), { status: 'outgoing', needsRequest: true })
  assert.deepEqual(store.applyIncomingWrap(makeReq(bob), 'everyone', new Set()), {
    action: 'send_grant',
    pubkey: bob,
    promoted: true,
  })
  assert.equal(store.isFriend(bob), true)

  const chBefore = store.ensureChannel()
  store.markGrantDelivered(alice, chBefore.epoch)
  store.markGrantDelivered(bob, chBefore.epoch)
  assert.deepEqual(store.listPendingGrants(), [])

  // Removing Bob rotates our channel key and queues re-grant for Alice.
  const removed = store.removeFriend(bob)
  assert.equal(removed.removed, true)
  assert.equal(removed.oldChannel?.channelPk, chBefore.channelPk)
  assert.notEqual(removed.nextChannel?.channelPk, chBefore.channelPk)
  assert.ok((removed.nextChannel?.epoch ?? 0) > chBefore.epoch)
  assert.deepEqual(removed.remainingFriends, [alice])
  assert.deepEqual(store.listPendingGrants(), [alice])
  assert.equal(store.isFriend(bob), false)
})

test('default presence settings are friends-only online with everyone friend requests and toggle cleanly', () => {
  const { storage } = fixture()
  const defaults = readGamesSettings(storage)
  assert.equal(defaults.presenceStatus, 'online')
  assert.equal(defaults.showPlaying, true)
  assert.equal(defaults.friendRequestPolicy, 'everyone')

  assert.equal(writeGamesSettings({ presenceStatus: 'invisible' }, storage).presenceStatus, 'invisible')
  assert.equal(writeGamesSettings({ friendRequestPolicy: 'off' }, storage).friendRequestPolicy, 'off')
  assert.equal(readGamesSettings(storage).presenceStatus, 'invisible')
})
