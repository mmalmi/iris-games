import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { get } from 'svelte/store'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import {
  acquireMic,
  listAudioInputDevices,
  mediaIndicator,
  normalizeMicRms,
  releaseMic,
  setMicConsumerSignal,
  setMicConsumerTalking,
  setPreferredMicDeviceId,
  setPttHeld,
  stopAllMic,
  syncIndicatorMicMode,
} from '../src/media-devices.ts'
import { NET_DATA, ROLE_CLIENT, ROLE_HOST } from '../src/sandbox/abi.ts'
import { SandboxNet, type RawLink } from '../src/sandbox/net.ts'
import {
  MAX_VOICE_BYTES,
  TYPE_VOICE,
  VoiceRateLimiter,
  decodeVoicePacket,
  encodeVoicePacket,
  type SessionVoicePacket,
} from '../src/sandbox/session-voice.ts'
import {
  SandboxElectedNet,
  SandboxMeshNet,
  createWorldTarget,
  type PresenceBusLike,
  type WorldPresenceMessage,
} from '../src/sandbox/world-room.ts'

function waitUntil(fn: () => boolean, timeoutMs = 1500): Promise<void> {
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
  const hub = new Map<string, (from: string, data: Uint8Array) => void>()
  const makeLink =
    (peerFull: string) =>
    (onPacket: (from: string, data: Uint8Array) => void): RawLink & { peerFull: string } => {
      const localAddr = peerFull.slice(2)
      hub.set(localAddr, onPacket)
      return {
        localAddr,
        peerFull,
        send(dstAddr: string, data: Uint8Array) {
          const copy = data.slice()
          queueMicrotask(() => hub.get(dstAddr)?.(localAddr, copy))
        },
        close() {
          hub.delete(localAddr)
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

describe('unsigned FIPS multiplayer voice chat', () => {
  it('encodes and decodes compact binary voice packets and bounds invalid inputs', () => {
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

    // Rejects empty, oversized, or truncated payloads.
    assert.equal(encodeVoicePacket(tag, 0, 1, 1, new Uint8Array(0)), null)
    assert.equal(encodeVoicePacket(tag, 0, 1, 1, new Uint8Array(MAX_VOICE_BYTES + 1)), null)
    assert.equal(decodeVoicePacket(new Uint8Array(10)), null)
    assert.equal(decodeVoicePacket(new Uint8Array(10 + MAX_VOICE_BYTES + 1)), null)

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

  it('relays voice across SandboxNet host and clients with authoritative peerId and zero WASM leakage', async () => {
    const hub = createInMemoryFipsHub()
    const hostPeer = '02' + getPublicKey(generateSecretKey())
    const alicePeer = '02' + getPublicKey(generateSecretKey())
    const bobPeer = '03' + getPublicKey(generateSecretKey())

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
      const target = await host.host(1337, { createLink: hub.makeLink(hostPeer) })
      await Promise.all([
        alice.join(target, { createLink: hub.makeLink(alicePeer) }),
        bob.join(target, { createLink: hub.makeLink(bobPeer) }),
      ])
      await waitUntil(() => host.peerCount === 2)

      // Clear join events from WASM inboxes before voice traffic.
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
      // Sender never gets echoed back their own voice frame.
      assert.equal(aliceVoice.length, 0)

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

  it('delivers direct voice packets in SandboxMeshNet and SandboxElectedNet worlds', async () => {
    const hub = createInMemoryFipsHub()
    const bus = createInMemoryPresenceBus()
    const target = createWorldTarget()
    const peerA = '02' + getPublicKey(generateSecretKey())
    const peerB = '03' + getPublicKey(generateSecretKey())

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
      assert.equal(receivedB[0].seq, 5)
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
      // In Always on mode, voice starts armed (not transmitting) until VAD marks talking=true.
      assert.equal(get(mediaIndicator).micActive, true)
      assert.equal(get(mediaIndicator).transmitting, false)
      setMicConsumerTalking('voice', true)
      assert.equal(get(mediaIndicator).transmitting, true)
      setMicConsumerTalking('voice', false)
      assert.equal(get(mediaIndicator).transmitting, false)

      // Signal level & zero-signal warning propagate cleanly and reset on release.
      assert.equal(normalizeMicRms(0), 0)
      assert.ok(normalizeMicRms(0.03) > 0.45 && normalizeMicRms(0.03) < 0.55)
      setMicConsumerSignal('voice', 0, true)
      assert.equal(get(mediaIndicator).micLevel, 0)
      assert.equal(get(mediaIndicator).micNoSignal, true)
      setMicConsumerSignal('voice', 0.62, false)
      assert.equal(get(mediaIndicator).micLevel, 0.62)
      assert.equal(get(mediaIndicator).micNoSignal, false)

      // Live device switch acquires the new device, notifies consumer, stops old stream, never triggers onEnded.
      await setPreferredMicDeviceId('mic-usb')
      assert.deepEqual(swapped, ['stream-2'])
      assert.deepEqual(
        (constraintsSeen[1] as { audio?: { deviceId?: { exact?: string } } }).audio?.deviceId,
        { exact: 'mic-usb' },
      )
      assert.deepEqual(stoppedStreams, ['stream-1'])
      assert.equal(endedCount, 0)

      // PTT mode responds directly to pttHeld.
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
