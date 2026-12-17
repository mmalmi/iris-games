import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { performance } from 'node:perf_hooks'
import { get } from 'svelte/store'
import { identityFromSecretKey, toHex, type FipsIdentity } from '@fips/core'
import { FLAG_ENCRYPTED, TRACK_AUDIO, encodeCallV4, senderTagFromPeer } from '@iris/calls/protocolV4'
import {
  acquireMic,
  listAudioInputDevices,
  mediaIndicator,
  releaseMic,
  setMicConsumerTalking,
  setPreferredMicDeviceId,
  setPttHeld,
  stopAllMic,
  syncIndicatorMicMode,
} from '../src/media-devices.ts'
import { NET_DATA, ROLE_CLIENT, ROLE_HOST } from '../src/sandbox/abi.ts'
import { SandboxNet, VoicePriorityScheduler, type RawLink } from '../src/sandbox/net.ts'
import {
  CTRL_CAP,
  CTRL_FWD_SUB,
  CTRL_ORIGIN_COMMIT,
  MAX_VOICE_BYTES,
  SESSION_VOICE_PORT,
  TYPE_PEER_DIRECTORY,
  TYPE_VOICE,
  VoiceRateLimiter,
  decodePeerDirectory,
  decodeVoiceControl,
  decodeVoicePacket,
  encodePeerDirectory,
  encodeVoiceControl,
  encodeVoicePacket,
  type PeerDirectoryEntry,
  type SessionVoicePacket,
} from '../src/sandbox/session-voice.ts'
import { SessionVoiceMesh, canonicalVoicePeer } from '../src/sandbox/voice-mesh.ts'
import {
  SandboxElectedNet,
  SandboxMeshNet,
  createWorldTarget,
  type PresenceBusLike,
  type WorldPresenceMessage,
} from '../src/sandbox/world-room.ts'

function waitUntil(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const poll = () => {
      if (fn()) return resolve()
      if (Date.now() > deadline) return reject(new Error('Timed out waiting for condition'))
      setTimeout(poll, 10)
    }
    poll()
  })
}

function createInMemoryFipsHub() {
  const gameHandlers = new Map<string, (from: string, data: Uint8Array) => void>()
  const portHandlers = new Map<string, (from: string, data: Uint8Array) => void>()
  const makeLink =
    (identity: FipsIdentity) =>
    (onPacket: (from: string, data: Uint8Array) => void): RawLink & { peerFull: string } => {
      const peerFull = toHex(identity.publicKey)
      const localAddr = toHex(identity.xOnlyPubkey)
      gameHandlers.set(localAddr, onPacket)
      return {
        localAddr,
        peerFull,
        identity,
        registerPort(port: number, handler: (from: string, data: Uint8Array) => void) {
          const key = `${localAddr}:${port}`
          portHandlers.set(key, handler)
          return () => {
            if (portHandlers.get(key) === handler) portHandlers.delete(key)
          }
        },
        sendPort(dstAddr: string, port: number, data: Uint8Array) {
          const short = dstAddr.length === 66 ? dstAddr.slice(2) : dstAddr
          const copy = data.slice()
          queueMicrotask(() => portHandlers.get(`${short}:${port}`)?.(localAddr, copy))
          return Promise.resolve()
        },
        send(dstAddr: string, data: Uint8Array) {
          const short = dstAddr.length === 66 ? dstAddr.slice(2) : dstAddr
          const copy = data.slice()
          queueMicrotask(() => gameHandlers.get(short)?.(localAddr, copy))
        },
        close() {
          gameHandlers.delete(localAddr)
          portHandlers.delete(`${localAddr}:${SESSION_VOICE_PORT}`)
        },
      }
    }
  return { makeLink }
}

function createInMemoryPresenceBus() {
  const listeners = new Set<(msg: WorldPresenceMessage) => void>()
  return (onMessage: (msg: WorldPresenceMessage) => void): PresenceBusLike => {
    listeners.add(onMessage)
    return {
      send(msg: WorldPresenceMessage) {
        queueMicrotask(() => {
          for (const listener of listeners) listener(msg)
        })
      },
      close() {
        listeners.delete(onMessage)
      },
    }
  }
}

async function deterministicIdentities(count: number): Promise<FipsIdentity[]> {
  return Promise.all(
    Array.from({ length: count }, (_, i) => {
      const secret = new Uint8Array(32)
      secret[31] = (i + 1) & 0xff
      secret[30] = ((i + 1) >>> 8) & 0xff
      secret[0] = (i * 29 + 7) & 0xff
      return identityFromSecretKey(secret)
    }),
  )
}

describe('IC04 P2P mesh & assisted multiplayer voice chat', () => {
  it('encodes and decodes voice packets, chunked peer directories, and compact IV01 control packets', () => {
    const tag = new Uint8Array(16).fill(0x5a)
    const opus = Uint8Array.from([0xf8, 0xff, 0xfe, 1, 2, 3, 4])
    const pkt = encodeVoicePacket(tag, 7, 42, 123456, opus)
    assert.ok(pkt)
    assert.equal(pkt[16], TYPE_VOICE)
    assert.equal(pkt.byteLength, 17 + 10 + opus.byteLength)

    const decoded = decodeVoicePacket(pkt.subarray(17))
    assert.ok(decoded)
    assert.equal(decoded.peerId, 7)
    assert.equal(decoded.seq, 42)
    assert.equal(decoded.timestampMs, 123456)
    assert.deepEqual(decoded.bytes, opus)

    assert.equal(encodeVoicePacket(tag, 0, 1, 1, new Uint8Array(0)), null)
    assert.equal(encodeVoicePacket(tag, 0, 1, 1, new Uint8Array(MAX_VOICE_BYTES + 1)), null)
    assert.equal(decodeVoicePacket(new Uint8Array(10)), null)
    assert.equal(decodeVoicePacket(new Uint8Array(10 + MAX_VOICE_BYTES + 1)), null)

    // Chunked peer directory fits 64 peers into 3 MTU-safe packets (24 + 24 + 16 <= 834B each).
    const entries: PeerDirectoryEntry[] = Array.from({ length: 64 }, (_, i) => ({
      peerId: i,
      addr: (i + 1).toString(16).padStart(64, '0'),
    }))
    const chunks = encodePeerDirectory(tag, entries, false)
    assert.equal(chunks.length, 3)
    const roundtripped: PeerDirectoryEntry[] = []
    for (const chunk of chunks) {
      assert.equal(chunk[16], TYPE_PEER_DIRECTORY)
      assert.ok(chunk.byteLength <= 834)
      const dec = decodePeerDirectory(chunk.subarray(17))
      assert.ok(dec)
      assert.equal(dec.remove, false)
      roundtripped.push(...dec.entries)
    }
    assert.deepEqual(roundtripped, entries)

    // Compact IV01 control packets stay tiny even for 63 subscribed senders.
    const roomTag8 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
    const capWire = encodeVoiceControl(roomTag8, {
      type: CTRL_CAP,
      direct: true,
      mobile: false,
      background: false,
      listen: true,
      bundle: true,
      uplinkKbps: 30_000,
      maxFanout: 63,
      rttMs: 20,
      peerId: 5,
    })
    assert.ok(capWire && capWire.byteLength === 21)
    const capDec = decodeVoiceControl(capWire, roomTag8)
    assert.deepEqual(capDec, {
      type: CTRL_CAP,
      direct: true,
      mobile: false,
      background: false,
      listen: true,
      bundle: true,
      uplinkKbps: 30_000,
      maxFanout: 63,
      rttMs: 20,
      peerId: 5,
    })

    const allTags = Array.from({ length: 63 }, (_, i) => (i + 100) >>> 0)
    const fwdWire = encodeVoiceControl(roomTag8, { type: CTRL_FWD_SUB, senderTags: allTags })
    assert.ok(fwdWire && fwdWire.byteLength === 14 + 63 * 4)
    const fwdDec = decodeVoiceControl(fwdWire, roomTag8)
    assert.deepEqual(fwdDec, { type: CTRL_FWD_SUB, senderTags: allTags })

    const commitWire = encodeVoiceControl(roomTag8, {
      type: CTRL_ORIGIN_COMMIT,
      commit: {
        senderTag: 0x12345678,
        sigHex: 'ab'.repeat(64),
        entries: [
          { trackId: TRACK_AUDIO, keyEpoch: 2, seq: 10, hashHex: 'cd'.repeat(16) },
          { trackId: TRACK_AUDIO, keyEpoch: 2, seq: 11, hashHex: 'ef'.repeat(16) },
        ],
      },
    })
    assert.ok(commitWire && commitWire.byteLength === 13 + 71 + 40)
    const commitDec = decodeVoiceControl(commitWire, roomTag8)
    assert.equal(commitDec?.type, CTRL_ORIGIN_COMMIT)

    // Rate limiter bounds bursts and refills over time.
    const limiter = new VoiceRateLimiter()
    let allowed = 0
    for (let i = 0; i < 40; i++) {
      if (limiter.allow('peer-a', 1000)) allowed++
    }
    assert.equal(allowed, 25)
    assert.equal(limiter.allow('peer-a', 1000), false)
    assert.equal(limiter.allow('peer-a', 1100), true)
  })

  it('delivers direct P2P IC04 SFrame voice across SandboxNet host and clients with zero WASM leakage', async () => {
    const hub = createInMemoryFipsHub()
    const [hostId, aliceId, bobId] = await deterministicIdentities(3)

    const hostVoice: SessionVoicePacket[] = []
    const aliceVoice: SessionVoicePacket[] = []
    const bobVoice: SessionVoicePacket[] = []

    const host = new SandboxNet(ROLE_HOST, {
      onStatus() {},
      onVoice: (p) => hostVoice.push(p),
    })
    const alice = new SandboxNet(ROLE_CLIENT, {
      onStatus() {},
      onVoice: (p) => aliceVoice.push(p),
    })
    const bob = new SandboxNet(ROLE_CLIENT, {
      onStatus() {},
      onVoice: (p) => bobVoice.push(p),
    })

    try {
      const target = await host.host(1337, { createLink: hub.makeLink(hostId) })
      await Promise.all([
        alice.join(target, { createLink: hub.makeLink(aliceId) }),
        bob.join(target, { createLink: hub.makeLink(bobId) }),
      ])
      await waitUntil(
        () =>
          host.peerCount === 2 &&
          alice.getVoiceMetrics()?.peerCount === 2 &&
          bob.getVoiceMetrics()?.peerCount === 2,
      )

      // 3-player room stays in 1-hop direct P2P mesh (host does zero forwarding).
      assert.equal(alice.getVoiceMetrics()?.mode, 'mesh')
      assert.equal(host.getVoiceMetrics()?.forwarderStats?.outPackets ?? 0, 0)

      host.drainInbox()
      alice.drainInbox()
      bob.drainInbox()

      const frameA = Uint8Array.from([0xf8, 10, 20, 30])
      alice.sendVoice(frameA, 1, 1000)
      await waitUntil(() => hostVoice.length === 1 && bobVoice.length === 1)

      assert.equal(hostVoice[0].peerId, alice.peerId)
      assert.deepEqual(hostVoice[0].bytes, frameA)
      assert.equal(bobVoice[0].peerId, alice.peerId)
      assert.deepEqual(bobVoice[0].bytes, frameA)
      assert.equal(aliceVoice.length, 0)
      // Host forwarded 0 packets — Bob received Alice's IC04 datagram directly P2P!
      assert.equal(host.getVoiceMetrics()?.forwarderStats?.outPackets ?? 0, 0)

      // Host voice reaches both clients with peerId 0.
      const frameH = Uint8Array.from([0xf8, 99, 88])
      host.sendVoice(frameH, 2, 1020)
      await waitUntil(() => aliceVoice.length === 1 && bobVoice.length === 2)
      assert.equal(aliceVoice[0].peerId, 0)
      assert.deepEqual(aliceVoice[0].bytes, frameH)

      // Voice frames never leak into WASM game net inbox.
      assert.deepEqual(
        host.drainInbox().filter((m) => m.kind === NET_DATA),
        [],
      )
      assert.deepEqual(
        alice.drainInbox().filter((m) => m.kind === NET_DATA),
        [],
      )
      assert.deepEqual(
        bob.drainInbox().filter((m) => m.kind === NET_DATA),
        [],
      )
    } finally {
      host.close()
      alice.close()
      bob.close()
    }
  })

  it('scales to 64 players with O(1) speaker upload, 4 sharded desktop helpers, zero game-host relay, deafen suppression, and revocation', async () => {
    const N = 64
    const roomId = 'be'.repeat(16)
    const identities = await deterministicIdentities(N)
    const handlers = new Map<string, (from: string, payload: Uint8Array) => void>()
    const received = new Map<number, SessionVoicePacket[]>()
    const meshes: SessionVoiceMesh[] = []

    const directPeersForAll = new Set(identities.map((id) => canonicalVoicePeer(toHex(id.publicKey))))

    for (let i = 0; i < N; i++) {
      const id = identities[i]
      const myPeer = canonicalVoicePeer(toHex(id.publicKey))
      received.set(i, [])
      const mesh = new SessionVoiceMesh({
        roomId,
        identity: id,
        isGameHost: i === 0,
        localPeerId: i,
        // Peers 1..19 are foreground desktop clients; peers 20..63 are mobile/leaf clients.
        mobile: i >= 20,
        background: false,
        listenEnabled: true,
        getDirectPeers: () => directPeersForAll,
        registerHandler: (fn) => {
          handlers.set(myPeer, fn)
          return () => handlers.delete(myPeer)
        },
        sendDatagram: async (dst, payload) => {
          const target = canonicalVoicePeer(dst)
          const copy = payload.slice()
          queueMicrotask(() => handlers.get(target)?.(myPeer, copy))
        },
        onVoice: (pkt) => received.get(i)!.push(pkt),
      })
      meshes.push(mesh)
    }

    try {
      // Admit all 64 peers to each other's voice mesh.
      const peerList = identities.map((id, idx) => ({
        peerId: idx,
        addr: toHex(id.xOnlyPubkey),
        canonical: canonicalVoicePeer(toHex(id.publicKey)),
      }))
      for (let i = 0; i < N; i++) {
        for (let j = 0; j < N; j++) {
          if (i !== j) meshes[i].admitPeer(peerList[j].peerId, peerList[j].addr)
        }
      }
      // Allow capability & subscription microtasks to settle.
      await new Promise((r) => setTimeout(r, 40))

      // Verify all 64 peers converged on assisted mode and the exact same 8 non-host desktop helpers.
      const hostPeer = peerList[0].canonical
      const pool0 = meshes[0].metrics().helperPool
      assert.equal(pool0.length, 8)
      assert.ok(!pool0.includes(hostPeer), 'game host must be excluded from assisted helper pool')
      for (let i = 0; i < N; i++) {
        const m = meshes[i].metrics()
        assert.equal(m.mode, 'assisted')
        assert.deepEqual(m.helperPool, pool0)
      }

      // Peer 40 deafens -> must receive ZERO audio packets.
      meshes[40].setListenEnabled(false)
      await new Promise((r) => setTimeout(r, 20))

      // Mobile leaf peer 25 sends 12 Opus frames -> uploads O(K=8) to balanced helper pool (NOT 63x!).
      const speakerIdx = 25
      const FRAMES = 12
      const beforeUpload = meshes[speakerIdx].metrics().uploadedPackets
      const t0 = performance.now()
      const opusFrame = new Uint8Array(60).fill(0xf8)
      for (let f = 0; f < FRAMES; f++) {
        meshes[speakerIdx].sendVoice(opusFrame, f, 1000 + f * 40)
      }
      await waitUntil(() => (received.get(0)?.length ?? 0) === FRAMES && (received.get(63)?.length ?? 0) === FRAMES)
      meshes[speakerIdx].flushOriginCommit()
      const elapsedMs = performance.now() - t0

      const uploadedDelta = meshes[speakerIdx].metrics().uploadedPackets - beforeUpload
      assert.equal(uploadedDelta, FRAMES * pool0.length, 'active speaker must upload O(K=8) to helper pool, not 63x')

      // All 62 listening peers received all 20 frames; self (25) and deaf peer (40) received 0.
      for (let i = 0; i < N; i++) {
        if (i === speakerIdx || i === 40) {
          assert.equal(received.get(i)!.length, 0)
        } else {
          assert.equal(received.get(i)!.length, FRAMES, `peer ${i} should receive all ${FRAMES} frames`)
          assert.equal(received.get(i)![0].peerId, speakerIdx)
        }
      }

      // Game host forwarded ZERO voice packets!
      assert.equal(meshes[0].metrics().forwardedPackets, 0)

      // Origin commitments verified across listeners via disjoint helper relay!
      await waitUntil(() => meshes[0].metrics().originVerified > 0 && meshes[63].metrics().originVerified > 0)
      assert.equal(meshes[0].metrics().originForged, 0)

      // Member removal revokes access: remove peer 63, verify epoch rotates and peer 63 cannot decrypt future frames!
      const beforeEpoch = meshes[speakerIdx].metrics().epoch
      meshes[speakerIdx].removePeer(peerList[63].addr)
      assert.equal(meshes[speakerIdx].metrics().epoch, beforeEpoch + 1)
      const countBeforeRevoke = received.get(63)!.length
      const countHostBefore = received.get(0)!.length
      meshes[speakerIdx].sendVoice(Uint8Array.from([0xf8, 77, 88, 99]), 51, 2200)
      await waitUntil(() => received.get(0)!.length === countHostBefore + 1)
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(received.get(63)!.length, countBeforeRevoke, 'removed peer must not decrypt post-revocation audio')

      assert.ok(elapsedMs < 3000, `64-player voice pipeline took too long: ${elapsedMs.toFixed(1)}ms`)
    } finally {
      for (const m of meshes) m.close()
    }
  })

  it('enforces gameplay > audio precedence, fast silent 1-helper + multi-helper failover, and 0-helper guard', async () => {
    // 1. VoicePriorityScheduler guarantees game traffic always dispatches first and sheds stale voice media under backpressure.
    const orderLog: string[] = []
    const blockers: Array<() => void> = []
    const levels: number[] = []
    const sched = new VoicePriorityScheduler(
      async (_dst, port, data) => {
        orderLog.push(port === 39514 ? 'game' : data[0] === 0x49 && data[1] === 0x43 ? 'voice-media' : 'voice-ctrl')
        await new Promise<void>((r) => blockers.push(r))
      },
      { maxVoiceInFlight: 2, maxMediaQueue: 2, onCongestion: (l) => levels.push(l) },
    )
    const ic04 = Uint8Array.from([0x49, 0x43, 0x30, 0x34, 1, 2, 3])
    const iv01 = Uint8Array.from([0x49, 0x56, 0x30, 0x31, 1, 2, 3])
    void sched.sendGame('p1', 39514, Uint8Array.from([1]))
    // While game is in-flight, submit 6 voice media frames + 1 voice control packet + another game packet.
    for (let i = 0; i < 6; i++) void sched.sendVoice('p1', 39515, ic04)
    void sched.sendVoice('p1', 39515, iv01)
    void sched.sendGame('p1', 39514, Uint8Array.from([2]))
    assert.deepEqual(orderLog, ['game', 'game'], 'game packets must dispatch immediately while voice yields')
    assert.ok(sched.droppedMediaCount >= 4, 'excess stale voice media must be shed immediately under congestion')
    assert.ok(levels.some((l) => l >= 1), 'congestion pressure must notify voice mesh to step speakers 4 -> 2 -> 1')
    while (blockers.length) blockers.shift()!()
    await new Promise((r) => setTimeout(r, 10))
    while (blockers.length) blockers.shift()!()
    assert.equal(orderLog[2], 'voice-ctrl', 'voice control must flush ahead of queued voice media')
    sched.close()

    // 2. Fast silent 1-helper drop (~3.5s) + multi-helper drop -> 0-helper guard (never 63x full mesh!).
    const N = 10
    const roomId = 'dd'.repeat(16)
    const identities = await deterministicIdentities(N)
    const handlers = new Map<string, (from: string, payload: Uint8Array) => void>()
    const droppedPeers = new Set<string>()
    const directAll = new Set(identities.map((id) => canonicalVoicePeer(toHex(id.publicKey))))
    const received = new Map<number, SessionVoicePacket[]>()
    const meshes: SessionVoiceMesh[] = []

    for (let i = 0; i < N; i++) {
      const id = identities[i]
      const myPeer = canonicalVoicePeer(toHex(id.publicKey))
      received.set(i, [])
      meshes.push(
        new SessionVoiceMesh({
          roomId,
          identity: id,
          isGameHost: i === 0,
          localPeerId: i,
          mobile: i >= 4,
          getDirectPeers: () => directAll,
          registerHandler: (fn) => {
            handlers.set(myPeer, fn)
            return () => handlers.delete(myPeer)
          },
          sendDatagram: async (dst, payload) => {
            const target = canonicalVoicePeer(dst)
            if (droppedPeers.has(myPeer) || droppedPeers.has(target)) return
            const copy = payload.slice()
            queueMicrotask(() => handlers.get(target)?.(myPeer, copy))
          },
          onVoice: (pkt) => received.get(i)!.push(pkt),
        }),
      )
    }
    try {
      const peers = identities.map((id, idx) => ({
        peerId: idx,
        addr: toHex(id.xOnlyPubkey),
        canonical: canonicalVoicePeer(toHex(id.publicKey)),
      }))
      for (let i = 0; i < N; i++) {
        for (let j = 0; j < N; j++) {
          if (i !== j) meshes[i].admitPeer(peers[j].peerId, peers[j].addr)
        }
      }
      await new Promise((r) => setTimeout(r, 30))

      const leafIdx = 5
      const speakerIdx = 6
      const origPrimary = meshes[leafIdx].metrics().primaryHelper!
      assert.ok(origPrimary && origPrimary !== peers[0].canonical)

      // Silent 1-helper drop (no CTRL_LEAVE, blackholes pings/media).
      droppedPeers.add(origPrimary)
      const baseNow = performance.now() + 2000
      meshes[leafIdx].tick(baseNow) // sends CTRL_HELPER_PING
      meshes[leafIdx].tick(baseNow + 3600) // ~3.6s timeout -> markHelperUnhealthy & failover!
      await new Promise((r) => setTimeout(r, 20))

      const nextPrimary = meshes[leafIdx].metrics(baseNow + 3600).primaryHelper!
      assert.notEqual(nextPrimary, origPrimary, 'must fail over from silent crashed helper in ~3.5s')
      assert.ok(meshes[leafIdx].metrics(baseNow + 3600).helperFailovers >= 1)

      // Audio still flows through new helper!
      meshes[speakerIdx].sendVoice(Uint8Array.from([0xf8, 4, 5, 6]), 0, 5000)
      await waitUntil(() => (received.get(leafIdx)?.length ?? 0) === 1)

      // Multi-helper drop: kill ALL remaining non-host helpers -> 0-helper degraded guard!
      for (let i = 1; i < 4; i++) {
        droppedPeers.add(peers[i].canonical)
        directAll.delete(peers[i].canonical)
      }
      for (let i = 0; i < N; i++) {
        if (!droppedPeers.has(peers[i].canonical)) meshes[i].refreshTopology(baseNow + 4000)
      }
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(meshes[speakerIdx].metrics(baseNow + 4000).degradedZeroHelpers, true)
      const beforeU = meshes[speakerIdx].metrics(baseNow + 4000).uploadedPackets
      meshes[speakerIdx].sendVoice(Uint8Array.from([0xf8, 9, 9, 9]), 1, 5100)
      const deltaU = meshes[speakerIdx].metrics(baseNow + 4000).uploadedPackets - beforeU
      assert.ok(deltaU <= 4, `0-helper guard must cap direct fan-out <= 4, got ${deltaU}`)
    } finally {
      for (const m of meshes) m.close()
    }
  })

  it('detects helper forgery via BIP-340 origin commitments and fails over to standby helper', async () => {
    const N = 6
    const roomId = 'fe'.repeat(16)
    const identities = await deterministicIdentities(N)
    const handlers = new Map<string, (from: string, payload: Uint8Array) => void>()
    const forgeries: Array<{ listener: number; sender: string; helper?: string }> = []
    const received = new Map<number, SessionVoicePacket[]>()
    const directAll = new Set(identities.map((id) => canonicalVoicePeer(toHex(id.publicKey))))
    const meshes: SessionVoiceMesh[] = []

    for (let i = 0; i < N; i++) {
      const id = identities[i]
      const myPeer = canonicalVoicePeer(toHex(id.publicKey))
      received.set(i, [])
      meshes.push(
        new SessionVoiceMesh({
          roomId,
          identity: id,
          isGameHost: i === 0,
          localPeerId: i,
          mobile: i >= 4,
          getDirectPeers: () => directAll,
          registerHandler: (fn) => {
            handlers.set(myPeer, fn)
            return () => handlers.delete(myPeer)
          },
          sendDatagram: async (dst, payload) => {
            const target = canonicalVoicePeer(dst)
            const copy = payload.slice()
            queueMicrotask(() => handlers.get(target)?.(myPeer, copy))
          },
          onVoice: (pkt) => received.get(i)!.push(pkt),
          onOriginForgery: (senderPeer, helperPeer) =>
            forgeries.push({ listener: i, sender: senderPeer, helper: helperPeer }),
        }),
      )
    }

    try {
      const peers = identities.map((id, idx) => ({
        peerId: idx,
        addr: toHex(id.xOnlyPubkey),
        canonical: canonicalVoicePeer(toHex(id.publicKey)),
      }))
      for (let i = 0; i < N; i++) {
        for (let j = 0; j < N; j++) {
          if (i !== j) meshes[i].admitPeer(peers[j].peerId, peers[j].addr)
        }
      }
      await new Promise((r) => setTimeout(r, 30))

      // Alice (peer 5, mobile) sends frames 0 and 2 via listener 4's primary helper, while that helper
      // injects an uncommitted forged frame at seq 1 (valid key-holder forging inside commit span [0, 2]).
      const aliceIdx = 5
      const alicePeer = peers[aliceIdx].canonical
      const aliceTag = senderTagFromPeer(alicePeer)
      const primaryPeer = meshes[4].metrics().primaryHelper!
      const standbyPeer = meshes[4].metrics().standbyHelper!
      assert.ok(primaryPeer && standbyPeer && primaryPeer !== standbyPeer)

      meshes[aliceIdx].sendVoice(Uint8Array.from([0xf8, 1, 2, 3]), 0, 1000)
      await waitUntil(() => (received.get(4)?.length ?? 0) === 1)

      // Inject forged seq 1 from primary helper to listener 4 using Alice's epoch key (simulating malicious key-holding forwarder).
      // Extract Alice's media key via a clean test frame? Even simpler: forge a valid ciphertext using key-holder's installed key
      // by letting primary helper replay/inject a different ciphertext with Alice's seq=1!
      const forgedKey = (meshes[4] as unknown as { keyRing: { remoteMediaKey: (t: number, e: number) => Uint8Array } }).keyRing.remoteMediaKey(aliceTag, 1)
      const { sealCallV4Frame } = await import('@iris/calls/crypto')
      const forgedHdr = {
        roomTag: meshes[4].roomTag,
        senderTag: aliceTag,
        trackId: TRACK_AUDIO,
        flags: FLAG_ENCRYPTED,
        keyEpoch: 1,
        seq: 1,
        timestampUs: 1_020_000,
      }
      const forgedCipher = sealCallV4Frame(forgedKey, forgedHdr, Uint8Array.from([0xf8, 9, 9, 9]))
      const forgedPkt = encodeCallV4({ ...forgedHdr, payload: forgedCipher })[0]
      handlers.get(peers[4].canonical)?.(primaryPeer, forgedPkt)

      // Alice now sends real seq 1 (dropped) and seq 2, then flushes signed origin commit via disjoint helper!
      meshes[aliceIdx].sendVoice(Uint8Array.from([0xf8, 4, 5, 6]), 1, 1020)
      meshes[aliceIdx].sendVoice(Uint8Array.from([0xf8, 7, 8, 9]), 2, 1040)
      await waitUntil(() => (received.get(4)?.length ?? 0) >= 3)
      meshes[aliceIdx].flushOriginCommit()

      await waitUntil(() => forgeries.some((f) => f.listener === 4 && f.helper === primaryPeer))
      assert.ok(meshes[4].metrics().originForged >= 1)
      // Listener 4 marked primary unhealthy and excluded it from eligible helpers!
      assert.ok(!meshes[4].metrics().eligibleHelpers.includes(primaryPeer))
    } finally {
      for (const m of meshes) m.close()
    }
  })

  it('delivers IC04 voice packets in SandboxMeshNet and SandboxElectedNet worlds', async () => {
    const hub = createInMemoryFipsHub()
    const bus = createInMemoryPresenceBus()
    const target = createWorldTarget()
    const [peerA, peerB] = await deterministicIdentities(2)

    const receivedA: SessionVoicePacket[] = []
    const receivedB: SessionVoicePacket[] = []
    const meshA = new SandboxMeshNet(target, { onStatus() {}, onVoice: (p) => receivedA.push(p) })
    const meshB = new SandboxMeshNet(target, { onStatus() {}, onVoice: (p) => receivedB.push(p) })

    try {
      await Promise.all([
        meshA.start({ createLink: hub.makeLink(peerA), createBus: bus }),
        meshB.start({ createLink: hub.makeLink(peerB), createBus: bus }),
      ])
      await waitUntil(() => meshA.peerCount === 1 && meshB.peerCount === 1)

      const frame = Uint8Array.from([0xf8, 7, 8, 9])
      meshA.sendVoice(frame, 5, 500)
      await waitUntil(() => receivedB.length === 1)
      assert.deepEqual(receivedB[0].bytes, frame)
    } finally {
      meshA.close()
      meshB.close()
    }

    // Elected-host shared world
    const hub2 = createInMemoryFipsHub()
    const bus2 = createInMemoryPresenceBus()
    const target2 = createWorldTarget()
    const electedRecvA: SessionVoicePacket[] = []
    const electedRecvB: SessionVoicePacket[] = []
    const eA = new SandboxElectedNet(target2, {
      onStatus() {},
      onRoleChanged() {},
      onVoice: (p) => electedRecvA.push(p),
    })
    const eB = new SandboxElectedNet(target2, {
      onStatus() {},
      onRoleChanged() {},
      onVoice: (p) => electedRecvB.push(p),
    })
    try {
      await Promise.all([
        eA.start({ createLink: hub2.makeLink(peerA), createBus: bus2, discoveryWaitMs: 40 }),
        eB.start({ createLink: hub2.makeLink(peerB), createBus: bus2, discoveryWaitMs: 40 }),
      ])
      await waitUntil(() => eA.isConnected && eB.isConnected && (eA.peerCount > 0 || eB.peerCount > 0))
      const frame = Uint8Array.from([0xf8, 42, 43])
      eA.sendVoice(frame, 9, 900)
      await waitUntil(() => electedRecvB.length === 1)
      assert.deepEqual(electedRecvB[0].bytes, frame)
      assert.equal(electedRecvA.length, 0)
    } finally {
      eA.close()
      eB.close()
    }
  })

  it('tracks real voice speaking state and switches microphone input devices seamlessly', async () => {
    const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    const constraintsSeen: unknown[] = []
    const stoppedStreams: string[] = []
    let streamCount = 0

    const fakeNav = {
      mediaDevices: {
        async enumerateDevices() {
          return [
            { kind: 'audioinput', deviceId: 'default', label: 'Default' },
            { kind: 'audioinput', deviceId: 'mic-builtin', label: 'MacBook Pro Microphone' },
            { kind: 'audioinput', deviceId: 'mic-usb', label: 'Blue Yeti' },
            { kind: 'audiooutput', deviceId: 'spk-1', label: 'Speakers' },
          ]
        },
        async getUserMedia(constraints: { audio?: { deviceId?: { exact?: string } } }) {
          constraintsSeen.push(constraints)
          const id = `stream-${++streamCount}`
          let state: 'live' | 'ended' = 'live'
          const track = {
            get readyState() {
              return state
            },
            addEventListener() {},
            stop() {
              state = 'ended'
              stoppedStreams.push(id)
            },
          }
          return {
            id,
            getTracks: () => [track],
            getAudioTracks: () => [track],
          } as unknown as MediaStream
        },
      },
    }
    Object.defineProperty(globalThis, 'navigator', { value: fakeNav, configurable: true })

    try {
      const listed = await listAudioInputDevices()
      assert.equal(listed.hasLabels, true)
      assert.deepEqual(listed.devices, [
        { deviceId: 'mic-builtin', label: 'MacBook Pro Microphone' },
        { deviceId: 'mic-usb', label: 'Blue Yeti' },
      ])

      const swapped: string[] = []
      let endedCount = 0
      await setPreferredMicDeviceId('mic-builtin')
      syncIndicatorMicMode('open')

      const first = await acquireMic('voice', {
        muted: false,
        talking: false,
        onEnded: () => endedCount++,
        onStreamChanged: (s) => swapped.push((s as unknown as { id: string }).id),
      })
      assert.equal((first as unknown as { id: string }).id, 'stream-1')
      assert.deepEqual(
        (constraintsSeen[0] as { audio?: { deviceId?: { exact?: string } } }).audio?.deviceId,
        { exact: 'mic-builtin' },
      )
      assert.equal(get(mediaIndicator).micActive, true)
      assert.equal(get(mediaIndicator).transmitting, false)
      setMicConsumerTalking('voice', true)
      assert.equal(get(mediaIndicator).transmitting, true)
      setMicConsumerTalking('voice', false)
      assert.equal(get(mediaIndicator).transmitting, false)

      await setPreferredMicDeviceId('mic-usb')
      assert.deepEqual(swapped, ['stream-2'])
      assert.deepEqual(
        (constraintsSeen[1] as { audio?: { deviceId?: { exact?: string } } }).audio?.deviceId,
        { exact: 'mic-usb' },
      )
      assert.deepEqual(stoppedStreams, ['stream-1'])
      assert.equal(endedCount, 0)

      syncIndicatorMicMode('ptt')
      assert.equal(get(mediaIndicator).transmitting, false)
      setPttHeld(true)
      assert.equal(get(mediaIndicator).transmitting, true)
      setPttHeld(false)
      assert.equal(get(mediaIndicator).transmitting, false)

      releaseMic('voice')
      assert.equal(get(mediaIndicator).micActive, false)
      assert.deepEqual(stoppedStreams, ['stream-1', 'stream-2'])
    } finally {
      stopAllMic()
      await setPreferredMicDeviceId('')
      setPttHeld(false)
      syncIndicatorMicMode('ptt')
      if (origNav) Object.defineProperty(globalThis, 'navigator', origNav)
      else Reflect.deleteProperty(globalThis, 'navigator')
    }
  })
})
