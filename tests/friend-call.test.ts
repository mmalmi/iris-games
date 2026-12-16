import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import type { MediaFrame } from '@iris/calls/protocolV3'
import { FriendCallEngine } from '../src/friend-call.ts'

function peer(prefix: '02' | '03' = '02'): string {
  return prefix + getPublicKey(generateSecretKey())
}

test('FriendCallEngine handles offer, answer, media frames, media_state, keyframe, and hangup between authenticated friends', (t) => {
  const alicePk = getPublicKey(generateSecretKey())
  const bobPk = getPublicKey(generateSecretKey())
  const strangerPk = getPublicKey(generateSecretKey())
  const alicePeer = peer('02')
  const bobPeer = peer('03')
  const strangerPeer = peer('02')

  let now = 1_760_000_000_000
  const wire: Array<{ from: string; to: string; payload: Uint8Array }> = []
  const aliceReceivedFrames: MediaFrame[] = []
  const bobReceivedFrames: MediaFrame[] = []
  let aliceKeyframeRequests = 0

  const alice = new FriendCallEngine({
    nowMs: () => now,
    sendDatagram: (dst, payload) => {
      wire.push({ from: alicePeer, to: dst, payload })
    },
    resolveFriend: (fromPeerId) =>
      fromPeerId === bobPeer.slice(2) ? { pubkey: bobPk, peerFull: bobPeer } : null,
    onMediaFrame: (f) => aliceReceivedFrames.push(f),
    onKeyframeRequest: () => aliceKeyframeRequests++,
  })

  const bob = new FriendCallEngine({
    nowMs: () => now,
    sendDatagram: (dst, payload) => {
      wire.push({ from: bobPeer, to: dst, payload })
    },
    resolveFriend: (fromPeerId) =>
      fromPeerId === alicePeer.slice(2) ? { pubkey: alicePk, peerFull: alicePeer } : null,
    onMediaFrame: (f) => bobReceivedFrames.push(f),
  })

  const stranger = new FriendCallEngine({
    nowMs: () => now,
    sendDatagram: (dst, payload) => {
      wire.push({ from: strangerPeer, to: dst, payload })
    },
    resolveFriend: () => ({ pubkey: bobPk, peerFull: bobPeer }),
  })
  t.after(() => {
    alice.close()
    bob.close()
    stranger.close()
  })

  const flush = () => {
    while (wire.length) {
      const next = wire.shift()!
      if (next.to === bobPeer) bob.handlePacket(next.from.slice(2), next.payload)
      else if (next.to === alicePeer) alice.handlePacket(next.from.slice(2), next.payload)
      else if (next.to === strangerPeer) stranger.handlePacket(next.from.slice(2), next.payload)
    }
  }

  // Stranger offer is dropped silently without ringing Bob.
  stranger.startCall(bobPk, bobPeer, true)
  flush()
  assert.equal(bob.getState().phase, 'idle')

  // Alice places a video call to Bob.
  assert.equal(alice.startCall(bobPk, bobPeer, true), true)
  assert.equal(alice.getState().phase, 'outgoing')
  flush()
  assert.equal(bob.getState().phase, 'incoming')
  assert.equal(bob.getState().peerPubkey, alicePk)
  assert.equal(bob.getState().remoteVideo, true)

  // Bob accepts with video enabled.
  assert.equal(bob.acceptCall(true), true)
  flush()
  assert.equal(alice.getState().phase, 'active')
  assert.equal(bob.getState().phase, 'active')
  assert.equal(alice.getState().remoteVideo, true)
  assert.equal(bob.getState().localVideo, true)
  assert.ok(aliceKeyframeRequests >= 1)

  // Bidirectional audio & video MediaFrame transport over @iris/calls/protocolV3.
  const audioFrame: MediaFrame = {
    kind: 1,
    seq: 1,
    timestamp: 20_000,
    key: true,
    bytes: Uint8Array.from([0xf8, 1, 2, 3, 4]),
  }
  const videoFrame: MediaFrame = {
    kind: 2,
    seq: 1,
    timestamp: 40_000,
    key: true,
    bytes: Uint8Array.from([0x10, 0, 0, 0x9d, 1, 0x2a, 64, 1, 240, 0, 1, 2, 3]),
  }
  alice.sendMediaFrame(audioFrame)
  bob.sendMediaFrame(videoFrame)
  flush()
  assert.equal(bobReceivedFrames.length, 1)
  assert.deepEqual(bobReceivedFrames[0].bytes, audioFrame.bytes)
  assert.equal(aliceReceivedFrames.length, 1)
  assert.deepEqual(aliceReceivedFrames[0].bytes, videoFrame.bytes)

  // Media state toggle syncs remoteVideo / remoteMuted.
  bob.setLocalMediaState({ video: false, muted: true })
  flush()
  assert.equal(alice.getState().remoteVideo, false)
  assert.equal(alice.getState().remoteMuted, true)

  // Graceful hangup resets both sides cleanly.
  alice.endCall()
  flush()
  assert.equal(alice.getState().phase, 'idle')
  assert.equal(bob.getState().phase, 'idle')
  assert.equal(bob.getState().notice, 'Call ended.')

  alice.close()
  bob.close()
  stranger.close()
  void strangerPk
})

test('FriendCallEngine replies busy when already in a call and times out unanswered calls', (t) => {
  const alicePk = getPublicKey(generateSecretKey())
  const bobPk = getPublicKey(generateSecretKey())
  const carolPk = getPublicKey(generateSecretKey())
  const alicePeer = peer('02')
  const bobPeer = peer('03')
  const carolPeer = peer('02')

  let now = 1_760_000_000_000
  const wire: Array<{ from: string; to: string; payload: Uint8Array }> = []

  const alice = new FriendCallEngine({
    nowMs: () => now,
    sendDatagram: (dst, payload) => {
      wire.push({ from: alicePeer, to: dst, payload })
    },
    resolveFriend: (id) =>
      id === bobPeer.slice(2) ? { pubkey: bobPk, peerFull: bobPeer } : null,
  })
  const bob = new FriendCallEngine({
    nowMs: () => now,
    sendDatagram: (dst, payload) => {
      wire.push({ from: bobPeer, to: dst, payload })
    },
    resolveFriend: (id) =>
      id === alicePeer.slice(2)
        ? { pubkey: alicePk, peerFull: alicePeer }
        : id === carolPeer.slice(2)
          ? { pubkey: carolPk, peerFull: carolPeer }
          : null,
  })
  const carol = new FriendCallEngine({
    nowMs: () => now,
    sendDatagram: (dst, payload) => {
      wire.push({ from: carolPeer, to: dst, payload })
    },
    resolveFriend: (id) =>
      id === bobPeer.slice(2) ? { pubkey: bobPk, peerFull: bobPeer } : null,
  })
  t.after(() => {
    alice.close()
    bob.close()
    carol.close()
  })

  const flush = () => {
    while (wire.length) {
      const next = wire.shift()!
      if (next.to === bobPeer) bob.handlePacket(next.from.slice(2), next.payload)
      else if (next.to === alicePeer) alice.handlePacket(next.from.slice(2), next.payload)
      else if (next.to === carolPeer) carol.handlePacket(next.from.slice(2), next.payload)
    }
  }

  alice.startCall(bobPk, bobPeer, false)
  flush()
  bob.acceptCall(false)
  flush()
  assert.equal(bob.getState().phase, 'active')

  // Carol calls Bob while Bob is busy -> Carol immediately gets busy reject.
  carol.startCall(bobPk, bobPeer, false)
  flush()
  assert.equal(carol.getState().phase, 'idle')
  assert.equal(carol.getState().notice, 'Friend is on another call.')

  alice.endCall()
  flush()

  // Unanswered ring times out cleanly after 30s.
  carol.startCall(bobPk, bobPeer, false)
  now += 31_000
  carol.tick()
  assert.equal(carol.getState().phase, 'idle')
  assert.equal(carol.getState().notice, 'No answer.')

  alice.close()
  bob.close()
  carol.close()
})
