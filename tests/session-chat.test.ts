import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { NET_DATA, ROLE_CLIENT, ROLE_HOST } from '../src/sandbox/abi.ts'
import { SandboxNet, type RawLink } from '../src/sandbox/net.ts'
import {
  MAX_CHAT_NAME,
  MAX_CHAT_TEXT,
  SessionChatQueue,
  TYPE_CHAT,
  TYPE_CHAT_ACK,
  decodeChatAck,
  decodeChatPacket,
  encodeChatPacket,
  sanitizeChatName,
  sanitizeChatText,
  type SessionChatMessage,
} from '../src/sandbox/session-chat.ts'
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

function createInMemoryFipsHub(options?: {
  onSend?: (fromAddr: string, dstAddr: string, data: Uint8Array) => boolean | void
}) {
  const hub = new Map<string, (from: string, data: Uint8Array) => void>()
  const sentPackets: { from: string; to: string; data: Uint8Array }[] = []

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
          sentPackets.push({ from: localAddr, to: dstAddr, data: copy })
          if (options?.onSend?.(localAddr, dstAddr, copy) === false) return
          queueMicrotask(() => hub.get(dstAddr)?.(localAddr, copy))
        },
        close() {
          hub.delete(localAddr)
        },
      }
    }

  return { makeLink, sentPackets }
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

describe('unsigned FIPS session chat', () => {
  it('sanitizes text/names and encodes strictly unsigned wire packets', () => {
    const tag = new Uint8Array(16).fill(0xab)
    assert.equal(sanitizeChatText('  hi\u202e\u0007  there \n  now  '), 'hi there now')
    assert.equal(sanitizeChatText('   '), '')
    assert.equal(sanitizeChatText('a'.repeat(400)).length, MAX_CHAT_TEXT)
    assert.equal(sanitizeChatName('  \u200fBob\tSmith  '), 'Bob Smith')
    assert.equal(sanitizeChatName('n'.repeat(80)).length, MAX_CHAT_NAME)

    const pkt = encodeChatPacket(tag, { id: 'abcdef0123456789', text: 'hello fips', peerId: 2, name: 'Bob' })
    assert.ok(pkt)
    assert.equal(pkt[16], TYPE_CHAT)

    const rawJson = JSON.parse(new TextDecoder().decode(pkt.subarray(17))) as Record<string, unknown>
    assert.equal(rawJson.sig, undefined)
    assert.equal(rawJson.kind, undefined)
    assert.equal(rawJson.pubkey, undefined)
    assert.equal(rawJson.tags, undefined)
    assert.equal(rawJson.created_at, undefined)
    assert.deepEqual(rawJson, { id: 'abcdef0123456789', text: 'hello fips', peerId: 2, name: 'Bob' })

    const decoded = decodeChatPacket(pkt.subarray(17))
    assert.deepEqual(decoded, { id: 'abcdef0123456789', text: 'hello fips', peerId: 2, name: 'Bob' })

    assert.equal(decodeChatPacket(new TextEncoder().encode('not json')), null)
    assert.equal(decodeChatPacket(new TextEncoder().encode(JSON.stringify({ id: 'bad', text: 'hi' }))), null)
    assert.equal(decodeChatPacket(new TextEncoder().encode(JSON.stringify({ id: 'abcdef0123456789', text: '   ' }))), null)
    assert.equal(decodeChatAck(new TextEncoder().encode('bad')), null)
    assert.equal(decodeChatAck(new TextEncoder().encode('abcdef0123456789')), 'abcdef0123456789')
  })

  it('delivers unsigned FIPS chat across SandboxNet host and clients without Nostr signing or WASM inbox leakage', async () => {
    const hostSk = generateSecretKey()
    const hostPk = getPublicKey(hostSk)
    const aliceSk = generateSecretKey()
    const alicePk = getPublicKey(aliceSk)

    let hostSignCount = 0
    let aliceSignCount = 0
    const hostSigner = {
      pubkey: hostPk,
      signEvent: (d: Parameters<typeof finalizeEvent>[0]) => {
        hostSignCount++
        return finalizeEvent(d, hostSk)
      },
    }
    const aliceSigner = {
      pubkey: alicePk,
      signEvent: (d: Parameters<typeof finalizeEvent>[0]) => {
        aliceSignCount++
        return finalizeEvent(d, aliceSk)
      },
    }

    const { makeLink, sentPackets } = createInMemoryFipsHub()
    const hostChats: SessionChatMessage[] = []
    const aliceChats: SessionChatMessage[] = []
    const bobChats: SessionChatMessage[] = []

    const host = new SandboxNet(ROLE_HOST, { onStatus() {}, onChat: (m) => hostChats.push(m) })
    const alice = new SandboxNet(ROLE_CLIENT, { onStatus() {}, onChat: (m) => aliceChats.push(m) })
    const bob = new SandboxNet(ROLE_CLIENT, { onStatus() {}, onChat: (m) => bobChats.push(m) })

    try {
      const target = await host.host(1337, {
        access: 'link',
        signer: hostSigner,
        createLink: makeLink('02' + '1'.repeat(64)),
      })

      // Hosting alone with no connected peers cannot send chat.
      assert.equal(host.sendChat('nobody here'), null)

      await alice.join(target, { signer: aliceSigner, createLink: makeLink('02' + '2'.repeat(64)) })
      await bob.join(target, { createLink: makeLink('02' + '3'.repeat(64)) })

      // Wait for verified identity proofs to propagate.
      await waitUntil(() => host.getConnectedPeers().some((p) => p.pubkey === alicePk))
      await waitUntil(() => alice.getConnectedPeers().some((p) => p.pubkey === hostPk))
      await waitUntil(() => bob.getConnectedPeers().some((p) => p.pubkey === alicePk))

      const hostSignsBeforeChat = hostSignCount
      const aliceSignsBeforeChat = aliceSignCount

      // 1. Host sends chat -> Alice and Bob both receive with verified host pubkey.
      const sentByHost = host.sendChat('welcome all!', 'Host Alice')
      assert.ok(sentByHost)
      assert.equal(sentByHost.mine, true)
      await waitUntil(() => aliceChats.length === 1 && bobChats.length === 1)
      assert.equal(aliceChats[0].text, 'welcome all!')
      assert.equal(aliceChats[0].pubkey, hostPk)
      assert.equal(aliceChats[0].isHost, true)
      assert.equal(bobChats[0].text, 'welcome all!')
      assert.equal(bobChats[0].pubkey, hostPk)

      // 2. Alice (signed in) sends chat -> Host and Bob receive with Alice's verified pubkey; Alice gets no self-echo.
      const sentByAlice = alice.sendChat('gg everyone', 'Alice')
      assert.ok(sentByAlice)
      await waitUntil(() => hostChats.length === 1 && bobChats.length === 2)
      assert.equal(hostChats[0].text, 'gg everyone')
      assert.equal(hostChats[0].pubkey, alicePk)
      assert.equal(bobChats[1].text, 'gg everyone')
      assert.equal(bobChats[1].pubkey, alicePk)
      assert.equal(aliceChats.length, 1)

      // 3. Bob (anonymous guest) sends chat -> Host and Alice receive with NO pubkey and guest slot.
      const sentByBob = bob.sendChat('hi from guest')
      assert.ok(sentByBob)
      await waitUntil(() => hostChats.length === 2 && aliceChats.length === 2)
      assert.equal(hostChats[1].text, 'hi from guest')
      assert.equal(hostChats[1].pubkey, undefined)
      assert.equal(hostChats[1].name, 'Guest 2')
      assert.equal(aliceChats[1].text, 'hi from guest')
      assert.equal(aliceChats[1].pubkey, undefined)
      assert.equal(aliceChats[1].name, 'Guest 2')

      // 4. ZERO Nostr signEvent calls happened during chat!
      assert.equal(hostSignCount, hostSignsBeforeChat)
      assert.equal(aliceSignCount, aliceSignsBeforeChat)

      // 5. Inspect every raw TYPE_CHAT FIPS packet: strictly unsigned JSON (cannot be published to Nostr relays).
      const chatPackets = sentPackets.filter((p) => p.data.byteLength >= 17 && p.data[16] === TYPE_CHAT)
      assert.ok(chatPackets.length >= 5)
      for (const pkt of chatPackets) {
        const parsed = JSON.parse(new TextDecoder().decode(pkt.data.subarray(17))) as Record<string, unknown>
        assert.equal(parsed.sig, undefined, 'chat packet must never carry a Nostr signature')
        assert.equal(parsed.kind, undefined, 'chat packet must never be a Nostr event')
        assert.equal(parsed.pubkey, undefined, 'chat packet must not carry raw pubkey claims')
        assert.equal(parsed.tags, undefined)
      }

      // 6. Chat ACKs were exchanged and ZERO chat frames leaked into WASM NET_DATA inboxes.
      const ackPackets = sentPackets.filter((p) => p.data.byteLength >= 17 && p.data[16] === TYPE_CHAT_ACK)
      assert.ok(ackPackets.length >= 5)
      assert.equal(host.drainInbox().some((m) => m.kind === NET_DATA), false)
      assert.equal(alice.drainInbox().some((m) => m.kind === NET_DATA), false)
      assert.equal(bob.drainInbox().some((m) => m.kind === NET_DATA), false)
    } finally {
      bob.close()
      alice.close()
      host.close()
    }
  })

  it('retransmits dropped FIPS chat packets, deduplicates retries, and ignores spoofed peerId claims', async () => {
    let droppedFirstChat = false
    let spoofLinkSend: ((dst: string, data: Uint8Array) => void) | undefined
    const hostAddr = 'a'.repeat(64)
    const { makeLink } = createInMemoryFipsHub({
      onSend(_from, _dst, data) {
        if (!droppedFirstChat && data.byteLength >= 17 && data[16] === TYPE_CHAT) {
          droppedFirstChat = true
          return false
        }
      },
    })

    const hostChats: SessionChatMessage[] = []
    const aliceChats: SessionChatMessage[] = []
    const bobChats: SessionChatMessage[] = []
    const host = new SandboxNet(ROLE_HOST, { onStatus() {}, onChat: (m) => hostChats.push(m) })
    const alice = new SandboxNet(ROLE_CLIENT, { onStatus() {}, onChat: (m) => aliceChats.push(m) })
    const bob = new SandboxNet(ROLE_CLIENT, { onStatus() {}, onChat: (m) => bobChats.push(m) })

    try {
      const target = await host.host(99, { access: 'link', createLink: makeLink('02' + hostAddr) })
      await alice.join(target, {
        createLink: (onPacket) => {
          const link = makeLink('02' + 'b'.repeat(64))(onPacket)
          spoofLinkSend = link.send
          return link
        },
      })
      await bob.join(target, { createLink: makeLink('02' + 'c'.repeat(64)) })

      assert.ok(alice.sendChat('survives drop'))
      assert.equal(droppedFirstChat, true)
      await waitUntil(() => hostChats.length === 1 && bobChats.length === 1, 2000)
      assert.equal(hostChats[0].text, 'survives drop')
      assert.equal(hostChats[0].peerId, 1)
      assert.equal(bobChats[0].peerId, 1)

      // Spoofing peerId: 0 in raw TYPE_CHAT wire JSON must be overwritten by host with Alice's actual FIPS slot (1).
      const { roomTag } = await import('../src/sandbox/net.ts')
      const spoofed = encodeChatPacket(roomTag(target.secret), {
        id: '1122334455667788',
        peerId: 0,
        text: 'impersonation attempt',
      })
      assert.ok(spoofed && spoofLinkSend)
      spoofLinkSend(hostAddr, spoofed)
      await waitUntil(() => hostChats.length === 2 && bobChats.length === 2, 1500)
      assert.equal(hostChats[1].peerId, 1)
      assert.equal(hostChats[1].isHost, false)
      assert.equal(bobChats[1].peerId, 1)
      assert.equal(bobChats[1].isHost, false)

      // Duplicate retransmits shouldn't duplicate messages.
      spoofLinkSend(hostAddr, spoofed)
      await new Promise((r) => setTimeout(r, 450))
      assert.equal(hostChats.length, 2)
      assert.equal(bobChats.length, 2)
    } finally {
      bob.close()
      alice.close()
      host.close()
    }
  })

  it('delivers direct unsigned FIPS chat in hostless mesh worlds (SandboxMeshNet)', async () => {
    const { makeLink, sentPackets } = createInMemoryFipsHub()
    const makeBus = createInMemoryPresenceBus()
    const target = createWorldTarget()

    const chatsA: SessionChatMessage[] = []
    const chatsB: SessionChatMessage[] = []
    const peerA = new SandboxMeshNet(target, { onStatus() {}, onChat: (m) => chatsA.push(m) })
    const peerB = new SandboxMeshNet(target, { onStatus() {}, onChat: (m) => chatsB.push(m) })

    try {
      await peerA.start({ createLink: makeLink('02' + '4'.repeat(64)), createBus: makeBus })
      await peerB.start({ createLink: makeLink('02' + '5'.repeat(64)), createBus: makeBus })

      await waitUntil(() => peerA.peerCount === 1 && peerB.peerCount === 1)

      assert.ok(peerA.sendChat('hello mesh!', 'Miner A'))
      await waitUntil(() => chatsB.length === 1)
      assert.equal(chatsB[0].text, 'hello mesh!')
      assert.equal(chatsB[0].name, 'Miner A')

      assert.ok(peerB.sendChat('hi back!'))
      await waitUntil(() => chatsA.length === 1)
      assert.equal(chatsA[0].text, 'hi back!')

      const chatPackets = sentPackets.filter((p) => p.data.byteLength >= 17 && p.data[16] === TYPE_CHAT)
      assert.ok(chatPackets.length >= 2)
      for (const pkt of chatPackets) {
        const parsed = JSON.parse(new TextDecoder().decode(pkt.data.subarray(17))) as Record<string, unknown>
        assert.equal(parsed.sig, undefined)
        assert.equal(parsed.kind, undefined)
      }
    } finally {
      peerB.close()
      peerA.close()
    }
  })

  it('delivers unsigned FIPS chat in elected-host shared worlds (SandboxElectedNet)', async () => {
    const { makeLink, sentPackets } = createInMemoryFipsHub()
    const makeBus = createInMemoryPresenceBus()
    const target = createWorldTarget()

    const chatsA: SessionChatMessage[] = []
    const chatsB: SessionChatMessage[] = []
    const chatsC: SessionChatMessage[] = []
    const peerA = new SandboxElectedNet(target, {
      onStatus() {},
      onRoleChanged() {},
      onChat: (m) => chatsA.push(m),
    })
    const peerB = new SandboxElectedNet(target, {
      onStatus() {},
      onRoleChanged() {},
      onChat: (m) => chatsB.push(m),
    })
    const peerC = new SandboxElectedNet(target, {
      onStatus() {},
      onRoleChanged() {},
      onChat: (m) => chatsC.push(m),
    })

    try {
      await peerA.start({
        createLink: makeLink('02' + '6'.repeat(64)),
        createBus: makeBus,
        discoveryWaitMs: 30,
      })
      await peerB.start({
        createLink: makeLink('02' + '7'.repeat(64)),
        createBus: makeBus,
        discoveryWaitMs: 30,
      })
      await peerC.start({
        createLink: makeLink('02' + '8'.repeat(64)),
        createBus: makeBus,
        discoveryWaitMs: 30,
      })

      await waitUntil(() => peerA.peerCount === 2 && peerB.isConnected && peerC.isConnected)

      // Client B chats -> Host A and Client C both receive over FIPS.
      assert.ok(peerB.sendChat('from elected client', 'Builder B'))
      await waitUntil(() => chatsA.length === 1 && chatsC.length === 1)
      assert.equal(chatsA[0].text, 'from elected client')
      assert.equal(chatsA[0].name, 'Builder B')
      assert.equal(chatsC[0].text, 'from elected client')
      assert.equal(chatsC[0].name, 'Builder B')
      assert.equal(chatsB.length, 0)

      // Host A chats -> Client B and Client C both receive.
      assert.ok(peerA.sendChat('from elected host'))
      await waitUntil(() => chatsB.length === 1 && chatsC.length === 2)
      assert.equal(chatsB[0].text, 'from elected host')
      assert.equal(chatsC[1].text, 'from elected host')

      const chatPackets = sentPackets.filter((p) => p.data.byteLength >= 17 && p.data[16] === TYPE_CHAT)
      assert.ok(chatPackets.length >= 4)
      for (const pkt of chatPackets) {
        const parsed = JSON.parse(new TextDecoder().decode(pkt.data.subarray(17))) as Record<string, unknown>
        assert.equal(parsed.sig, undefined)
        assert.equal(parsed.kind, undefined)
      }
    } finally {
      peerC.close()
      peerB.close()
      peerA.close()
    }
  })

  it('keeps client roster and bidirectional chat working when host and guest share the same Nostr profile', async () => {
    const sharedSk = generateSecretKey()
    const sharedPk = getPublicKey(sharedSk)
    const signer = {
      pubkey: sharedPk,
      signEvent: (d: Parameters<typeof finalizeEvent>[0]) => finalizeEvent(d, sharedSk),
    }

    const { makeLink } = createInMemoryFipsHub()
    const hostChats: SessionChatMessage[] = []
    const clientChats: SessionChatMessage[] = []
    let clientPeerCount = 0

    const host = new SandboxNet(ROLE_HOST, { onStatus() {}, onChat: (m) => hostChats.push(m) })
    const client = new SandboxNet(ROLE_CLIENT, {
      onStatus() {},
      onPeersChanged(count) {
        clientPeerCount = count
      },
      onChat: (m) => clientChats.push(m),
    })

    try {
      const target = await host.host(2026, {
        access: 'link',
        signer,
        createLink: makeLink('02' + 'd'.repeat(64)),
      })
      await client.join(target, {
        signer,
        createLink: makeLink('02' + 'e'.repeat(64)),
      })

      // Wait until both sides have exchanged and verified each other's signed identity proofs.
      await waitUntil(() => host.getConnectedPeers().some((p) => p.pubkey === sharedPk))
      await waitUntil(() => client.getConnectedPeers().some((p) => p.pubkey === sharedPk && p.isHost))
      assert.equal(clientPeerCount, 1)
      assert.equal(client.getConnectedPeers().length, 1)

      assert.ok(client.sendChat('hello from second tab', 'Sirius'))
      await waitUntil(() => hostChats.length === 1)
      assert.equal(hostChats[0].text, 'hello from second tab')
      assert.equal(hostChats[0].pubkey, sharedPk)

      assert.ok(host.sendChat('reply from host tab', 'Sirius'))
      await waitUntil(() => clientChats.length === 1)
      assert.equal(clientChats[0].text, 'reply from host tab')
      assert.equal(clientChats[0].pubkey, sharedPk)
    } finally {
      client.close()
      host.close()
    }
  })

  it('tracks peer roster and keeps elected-host shared-world chat working after host failover', async () => {
    const { makeLink } = createInMemoryFipsHub()
    const makeBus = createInMemoryPresenceBus()
    const target = createWorldTarget()

    const chatsB: SessionChatMessage[] = []
    const chatsC: SessionChatMessage[] = []
    let peersB: number[] = []
    const peerA = new SandboxElectedNet(target, { onStatus() {}, onRoleChanged() {} })
    const peerB = new SandboxElectedNet(target, {
      onStatus() {},
      onRoleChanged() {},
      onPeersChanged(_count, peers) {
        peersB = peers.map((p) => p.peerId)
      },
      onChat: (m) => chatsB.push(m),
    })
    const peerC = new SandboxElectedNet(target, {
      onStatus() {},
      onRoleChanged() {},
      onChat: (m) => chatsC.push(m),
    })

    try {
      await peerA.start({ createLink: makeLink('02' + '6'.repeat(64)), createBus: makeBus, discoveryWaitMs: 30 })
      await peerB.start({ createLink: makeLink('02' + '7'.repeat(64)), createBus: makeBus, discoveryWaitMs: 30 })
      await peerC.start({ createLink: makeLink('02' + '8'.repeat(64)), createBus: makeBus, discoveryWaitMs: 30 })

      await waitUntil(() => peerA.peerCount === 2 && peerB.isConnected && peerC.isConnected)
      // Client B sees both Host (0) and Client C in its peer roster via peer directory.
      await waitUntil(() => peersB.includes(0) && peersB.length >= 2)

      // Host leaves -> Peer B takes over as host and Peer C migrates cleanly.
      peerA.close()
      await waitUntil(() => peerB.role === ROLE_HOST && peerB.peerCount === 1 && peerC.isConnected, 4000)

      assert.ok(peerC.sendChat('still chatting after failover'))
      await waitUntil(() => chatsB.some((m) => m.text === 'still chatting after failover'), 2000)
      assert.ok(peerB.sendChat('new host confirms'))
      await waitUntil(() => chatsC.some((m) => m.text === 'new host confirms'), 2000)
    } finally {
      peerC.close()
      peerB.close()
      peerA.close()
    }
  })

  it('reports delivery failure when a host drops TYPE_CHAT without acknowledging (e.g. older native host)', async () => {
    const queue = new SessionChatQueue()
    const tag = new Uint8Array(16).fill(0x55)
    const pkt = encodeChatPacket(tag, { id: 'abcdef0123456789', text: 'hello older host' })!
    queue.trackLocal('abcdef0123456789', 1)
    queue.trackSend('hostaddr', 'abcdef0123456789', pkt, 0)

    const failed: string[] = []
    let retransmits = 0
    for (let t = 400; t <= 4000; t += 400) {
      queue.pollRetransmits(
        t,
        () => {
          retransmits++
        },
        (id) => failed.push(id),
      )
    }
    assert.equal(retransmits, 8)
    assert.deepEqual(failed, ['abcdef0123456789'])

    // Multi-peer broadcast only fails if zero peers acknowledge.
    const pkt2 = encodeChatPacket(tag, { id: 'fedcba9876543210', text: 'hello room' })!
    queue.trackLocal('fedcba9876543210', 2)
    queue.trackSend('peer1', 'fedcba9876543210', pkt2, 5000)
    queue.trackSend('peer2', 'fedcba9876543210', pkt2, 5000)
    queue.onAck('peer1', 'fedcba9876543210')
    for (let t = 5400; t <= 9000; t += 400) {
      queue.pollRetransmits(t, () => {}, (id) => failed.push(id))
    }
    assert.deepEqual(failed, ['abcdef0123456789'])
  })

  it('isolates client inbound chat rate limits per sender so one burst does not block other players', async () => {
    const { makeLink } = createInMemoryFipsHub()
    const aliceChats: SessionChatMessage[] = []
    const host = new SandboxNet(ROLE_HOST, { onStatus() {} })
    const alice = new SandboxNet(ROLE_CLIENT, { onStatus() {}, onChat: (m) => aliceChats.push(m) })
    const bob = new SandboxNet(ROLE_CLIENT, { onStatus() {} })

    try {
      const target = await host.host(4242, { access: 'link', createLink: makeLink('02' + '1'.repeat(64)) })
      await alice.join(target, { createLink: makeLink('02' + '2'.repeat(64)) })
      await bob.join(target, { createLink: makeLink('02' + '3'.repeat(64)) })
      await waitUntil(() => host.peerCount === 2 && alice.isConnected && bob.isConnected)

      // Bob exhausts his own 10-message burst bucket.
      for (let i = 0; i < 10; i++) {
        assert.ok(bob.sendChat(`bob burst ${i}`, 'Bob'))
      }
      await waitUntil(() => aliceChats.filter((m) => m.name === 'Bob').length === 10)

      // Host's message must still arrive immediately on Alice in its own sender bucket.
      assert.ok(host.sendChat('host gets through', 'Host'))
      await waitUntil(() => aliceChats.some((m) => m.text === 'host gets through'))
    } finally {
      bob.close()
      alice.close()
      host.close()
    }
  })
})
