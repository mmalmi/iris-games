import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MemoryStore, fromHex, toHex } from '@hashtree/core'
import * as nip44 from 'nostr-tools/nip44'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event, type EventTemplate } from 'nostr-tools/pure'
import { registerP2PBlockFetcher, setBlossomServersOverride } from '../src/pack.ts'
import {
  IO_OP_PUBLIC_WORLD_PUBLISH,
  IO_OP_PUBLIC_WORLD_READ,
  IO_OP_WORLD_WRITE,
  IO_STATUS_DENIED,
  IO_STATUS_NOT_FOUND,
  IO_STATUS_OK,
} from '../src/sandbox/abi.ts'
import {
  ensureDeviceKeySession,
  resetDeviceKeyMemoryForTest,
  type DeviceKeyRelayTransport,
  type IdentityDelegationSigner,
} from '../src/sandbox/device-key.ts'
import { SandboxHostIo } from '../src/sandbox/host-io.ts'
import { DEFAULT_GAME_PERMISSIONS, type GamePermissions, type PermissionStorage } from '../src/sandbox/permissions.ts'
import {
  PUBLIC_WORLD_EVENT_KIND,
  PUBLIC_WORLD_MODE_LIST,
  PUBLIC_WORLD_MODE_READ,
  PUBLIC_WORLD_PENDING_BYTE,
  PUBLIC_WORLD_READY_BYTE,
  PublicWorldHub,
  publicWorldDTag,
  publicWorldNamespace,
} from '../src/sandbox/public-worlds.ts'
import { WorldTreeSession } from '../src/sandbox/world-tree-session.ts'
import { isIndexableNostrFilter, isPublicP2PEvent } from '../src/p2p-policy.ts'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function memoryStorage(): PermissionStorage {
  const map = new Map<string, string>()
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  }
}

class MemoryTransport implements DeviceKeyRelayTransport {
  readonly events = new Map<string, Event>()
  publishDelayMs = 0

  async publish(events: readonly Event[]): Promise<void> {
    if (this.publishDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.publishDelayMs))
    }
    for (const ev of events) this.events.set(ev.id, ev)
  }

  async query(filter: Record<string, unknown>): Promise<Event[]> {
    const kinds = Array.isArray(filter.kinds) ? new Set(filter.kinds as number[]) : undefined
    const authors = Array.isArray(filter.authors) ? new Set(filter.authors as string[]) : undefined
    const iTags = Array.isArray(filter['#i']) ? new Set(filter['#i'] as string[]) : undefined
    const dTags = Array.isArray(filter['#d']) ? new Set(filter['#d'] as string[]) : undefined
    const out: Event[] = []
    for (const ev of this.events.values()) {
      if (kinds && !kinds.has(ev.kind)) continue
      if (authors && !authors.has(ev.pubkey)) continue
      if (iTags && !ev.tags.some((t) => t[0] === 'i' && iTags.has(t[1] ?? ''))) continue
      if (dTags && !ev.tags.some((t) => t[0] === 'd' && dTags.has(t[1] ?? ''))) continue
      out.push(ev)
    }
    return out
  }
}

function makeSigner(): IdentityDelegationSigner {
  const sk = generateSecretKey()
  const pubkey = getPublicKey(sk)
  return {
    pubkey,
    async signEvent(draft: EventTemplate): Promise<Event> {
      return finalizeEvent(draft, sk)
    },
    async nip44Encrypt(recipient: string, plaintext: string): Promise<string> {
      const conv = nip44.v2.utils.getConversationKey(sk, recipient)
      return nip44.v2.encrypt(plaintext, conv)
    },
    async nip44Decrypt(sender: string, ciphertext: string): Promise<string> {
      const conv = nip44.v2.utils.getConversationKey(sk, sender)
      return nip44.v2.decrypt(ciphertext, conv)
    },
  }
}

function packIoRequest(reqId: number, op: number, flags: number, payload: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(12 + payload.byteLength)
  const view = new DataView(buf)
  view.setUint32(0, reqId, true)
  view.setUint16(4, op, true)
  view.setUint16(6, flags, true)
  view.setUint32(8, payload.byteLength, true)
  new Uint8Array(buf, 12).set(payload)
  return buf
}

function encodeWorldWritePayload(path: string, data: Uint8Array): Uint8Array {
  const p = encoder.encode(path)
  const out = new Uint8Array(2 + p.byteLength + 8 + data.byteLength)
  const view = new DataView(out.buffer)
  view.setUint16(0, p.byteLength, true)
  out.set(p, 2)
  view.setUint32(2 + p.byteLength, 0, true)
  view.setUint32(6 + p.byteLength, data.byteLength, true)
  out.set(data, 10 + p.byteLength)
  return out
}

function encodePublishPayload(prefix: string): Uint8Array {
  if (!prefix) return new Uint8Array(0)
  const p = encoder.encode(prefix)
  const out = new Uint8Array(2 + p.byteLength)
  new DataView(out.buffer).setUint16(0, p.byteLength, true)
  out.set(p, 2)
  return out
}

function encodePublicListPayload(targetHex: string | null, prefix: string, startIndex = 0, maxEntries = 64): Uint8Array {
  const p = encoder.encode(prefix)
  const out = new Uint8Array(32 + 1 + 2 + p.byteLength + 6)
  if (targetHex) out.set(fromHex(targetHex), 0)
  out[32] = PUBLIC_WORLD_MODE_LIST
  const view = new DataView(out.buffer)
  view.setUint16(33, p.byteLength, true)
  out.set(p, 35)
  view.setUint32(35 + p.byteLength, startIndex, true)
  view.setUint16(39 + p.byteLength, maxEntries, true)
  return out
}

function encodePublicReadPayload(targetHex: string | null, path: string, offset = 0, len = 4096): Uint8Array {
  const p = encoder.encode(path)
  const out = new Uint8Array(32 + 1 + 2 + p.byteLength + 8)
  if (targetHex) out.set(fromHex(targetHex), 0)
  out[32] = PUBLIC_WORLD_MODE_READ
  const view = new DataView(out.buffer)
  view.setUint16(33, p.byteLength, true)
  out.set(p, 35)
  view.setUint32(35 + p.byteLength, offset, true)
  view.setUint32(39 + p.byteLength, len, true)
  return out
}

function parseIoIn(slab: ArrayBuffer): Array<{ reqId: number; status: number; op: number; payload?: Uint8Array }> {
  const view = new DataView(slab)
  const bytes = new Uint8Array(slab)
  const out: Array<{ reqId: number; status: number; op: number; payload?: Uint8Array }> = []
  let offset = 0
  while (offset + 12 <= slab.byteLength) {
    const reqId = view.getUint32(offset, true)
    const status = view.getUint16(offset + 4, true)
    const op = view.getUint16(offset + 6, true)
    const len = view.getUint32(offset + 8, true)
    const payload = len > 0 ? bytes.slice(offset + 12, offset + 12 + len) : undefined
    out.push({ reqId, status, op, payload })
    offset += ((12 + len + 3) & ~3)
  }
  return out
}

async function sendAndDrain(hostIo: SandboxHostIo, reqBuf: ArrayBuffer, freshInput = false) {
  hostIo.handleIoOut(reqBuf, freshInput)
  for (let i = 0; i < 40; i++) {
    const slab = hostIo.drainIoIn(65_536)
    if (slab) {
      const parsed = parseIoIn(slab)
      if (parsed.length > 0) return parsed[0]!
    }
    await new Promise((r) => setTimeout(r, 2))
  }
  throw Error('Timed out waiting for SandboxHostIo response')
}

describe('P2P policy for delegated identity and public worlds', () => {
  it('permits kind 7368 identity ops and iris-games/public/v1 pointers while keeping private saves off P2P', () => {
    const sk = generateSecretKey()
    const rosterEv = finalizeEvent(
      {
        kind: 7368,
        created_at: 1_700_000_000,
        tags: [['i', '11111111-1111-4111-8111-111111111111', 'subject']],
        content: '{}',
      },
      sk,
    )
    const publicWorldEv = finalizeEvent(
      {
        kind: PUBLIC_WORLD_EVENT_KIND,
        created_at: 1_700_000_000,
        tags: [['d', 'iris-games/public/v1/fmt:iris-worlds/v1']],
        content: '{"v":1}',
      },
      sk,
    )
    const privateSaveV2Ev = finalizeEvent(
      {
        kind: PUBLIC_WORLD_EVENT_KIND,
        created_at: 1_700_000_000,
        tags: [['d', 'iris-games/save/v2/slot-1']],
        content: 'ciphertext',
      },
      sk,
    )

    assert.equal(isPublicP2PEvent(rosterEv), true)
    assert.equal(isPublicP2PEvent(publicWorldEv), true)
    assert.equal(isPublicP2PEvent(privateSaveV2Ev), false)
    assert.equal(isIndexableNostrFilter({ kinds: [7368], authors: [getPublicKey(sk)] }), true)
    assert.equal(
      isIndexableNostrFilter({
        kinds: [PUBLIC_WORLD_EVENT_KIND],
        '#d': ['iris-games/public/v1/fmt:iris-worlds/v1'],
      }),
      true,
    )
    assert.equal(
      isIndexableNostrFilter({
        kinds: [PUBLIC_WORLD_EVENT_KIND],
        '#d': ['iris-games/save/v2/slot-1'],
      }),
      false,
    )
  })
})

describe('PublicWorldHub + SandboxHostIo ops 17 & 18', () => {
  it('publishes only public/ subtree immediately with zero relay wait, blocks spoofing, and lets visitors read lazily', async () => {
    resetDeviceKeyMemoryForTest()
    const transport = new MemoryTransport()
    const sharedRemoteStore = new MemoryStore()
    const namespace = publicWorldNamespace('npub1game/iris-worlds', 'iris-worlds/v1')

    // Alice sets up her device key and writes both private/ and public/ files.
    const aliceOwner = makeSigner()
    const aliceStorage = memoryStorage()
    const aliceLocal = new MemoryStore()
    const aliceWorldTree = new WorldTreeSession(aliceLocal)
    const aliceDevice = await ensureDeviceKeySession(aliceOwner, {
      storage: aliceStorage,
      transport,
    })

    // Simulate slow network publish (200 ms delay) to verify op 17 never blocks on relays!
    transport.publishDelayMs = 200
    const aliceHub = new PublicWorldHub({
      namespace,
      localStore: aliceLocal,
      worldTree: aliceWorldTree,
      getOwnPubkey: () => aliceOwner.pubkey,
      ensureDeviceSession: async () => aliceDevice,
      remoteWriteStore: sharedRemoteStore,
      remoteReadStore: sharedRemoteStore,
      transport,
      storage: aliceStorage,
    })
    const alicePerms: GamePermissions = { ...DEFAULT_GAME_PERMISSIONS }
    const aliceHostIo = new SandboxHostIo({
      gameId: 'iris-worlds',
      eagerAssetCount: 0,
      eagerBytes: 0,
      lazyAssetPaths: [],
      getPermissions: () => alicePerms,
      requestPermission: async () => false,
      deliverAsset: async () => true,
      worldTree: aliceWorldTree,
      publicWorlds: aliceHub,
    })

    const secretBytes = encoder.encode('private-planet-coords-and-inventory')
    const homeBytes = encoder.encode('ALICE_PUBLIC_HOME_WORLD_PAYLOAD_0123456789')
    const indexBytes = encoder.encode('{"systems":["home"]}')

    let res = await sendAndDrain(
      aliceHostIo,
      packIoRequest(1, IO_OP_WORLD_WRITE, 0, encodeWorldWritePayload('private/s1.iwld', secretBytes)),
    )
    assert.equal(res.status, IO_STATUS_OK)
    res = await sendAndDrain(
      aliceHostIo,
      packIoRequest(2, IO_OP_WORLD_WRITE, 0, encodeWorldWritePayload('public/home.iwld', homeBytes)),
    )
    assert.equal(res.status, IO_STATUS_OK)
    res = await sendAndDrain(
      aliceHostIo,
      packIoRequest(3, IO_OP_WORLD_WRITE, 0, encodeWorldWritePayload('public/index.bin', indexBytes)),
    )
    assert.equal(res.status, IO_STATUS_OK)

    // Without freshInput, publish must be denied.
    res = await sendAndDrain(
      aliceHostIo,
      packIoRequest(4, IO_OP_PUBLIC_WORLD_PUBLISH, 0, encodePublishPayload('public')),
      false,
    )
    assert.equal(res.status, IO_STATUS_DENIED)

    // With freshInput, publish returns immediately without waiting for the 200ms relay publish.
    const t0 = Date.now()
    res = await sendAndDrain(
      aliceHostIo,
      packIoRequest(5, IO_OP_PUBLIC_WORLD_PUBLISH, 0, encodePublishPayload('public')),
      true,
    )
    const elapsed = Date.now() - t0
    assert.equal(res.status, IO_STATUS_OK)
    assert.ok(elapsed < 150, `Expected immediate local publish (<150ms), got ${elapsed}ms`)
    assert.equal(res.payload?.byteLength, 44)
    const pubView = new DataView(res.payload!.buffer, res.payload!.byteOffset, 44)
    assert.equal(Number(pubView.getBigUint64(32, true)), homeBytes.byteLength + indexBytes.byteLength)
    assert.equal(pubView.getUint32(40, true), 2)

    // Own read (target = all zeros) works immediately even without socialGraph permission!
    res = await sendAndDrain(
      aliceHostIo,
      packIoRequest(6, IO_OP_PUBLIC_WORLD_READ, 0, encodePublicListPayload(null, '')),
    )
    assert.equal(res.status, IO_STATUS_OK)
    assert.equal(res.payload?.[0], PUBLIC_WORLD_READY_BYTE)
    const listView = new DataView(res.payload!.buffer, res.payload!.byteOffset + 1)
    assert.equal(listView.getUint32(0, true), 2) // ONLY home.iwld & index.bin; private/s1.iwld excluded!

    // Finish background upload + broadcast for Alice.
    await aliceHub.flushForTest()
    transport.publishDelayMs = 0

    // Inject a forged spoofing event from a stranger claiming Alice's ownerPubkey with a MUCH newer timestamp!
    const strangerSk = generateSecretKey()
    const spoofed = finalizeEvent(
      {
        kind: PUBLIC_WORLD_EVENT_KIND,
        created_at: Math.floor(Date.now() / 1000) + 3600,
        tags: [
          ['d', publicWorldDTag(namespace)],
          ['o', aliceOwner.pubkey],
        ],
        content: JSON.stringify({
          v: 1,
          ownerPubkey: aliceOwner.pubkey,
          app_key_pubkey: getPublicKey(strangerSk),
          app_key_seq: 999,
          unpublished: true,
          fileCount: 0,
          totalBytes: 0,
          updatedAt: Math.floor(Date.now() / 1000) + 3600,
        }),
      },
      strangerSk,
    )
    await transport.publish([spoofed])

    // Bob visits Alice's star from a completely fresh store & storage!
    resetDeviceKeyMemoryForTest()
    const bobOwner = makeSigner()
    const bobLocal = new MemoryStore()
    const bobWorldTree = new WorldTreeSession(bobLocal)
    const bobHub = new PublicWorldHub({
      namespace,
      localStore: bobLocal,
      worldTree: bobWorldTree,
      getOwnPubkey: () => bobOwner.pubkey,
      ensureDeviceSession: async () => {
        throw Error('Unused')
      },
      remoteReadStore: sharedRemoteStore,
      transport,
      storage: memoryStorage(),
    })
    const bobPerms: GamePermissions = { ...DEFAULT_GAME_PERMISSIONS, socialGraph: false }
    const bobHostIo = new SandboxHostIo({
      gameId: 'iris-worlds',
      eagerAssetCount: 0,
      eagerBytes: 0,
      lazyAssetPaths: [],
      getPermissions: () => bobPerms,
      requestPermission: async () => false,
      deliverAsset: async () => true,
      worldTree: bobWorldTree,
      publicWorlds: bobHub,
    })

    // Without socialGraph permission, reading Alice's star is denied.
    res = await sendAndDrain(
      bobHostIo,
      packIoRequest(10, IO_OP_PUBLIC_WORLD_READ, 0, encodePublicListPayload(aliceOwner.pubkey, '')),
    )
    assert.equal(res.status, IO_STATUS_DENIED)

    // With socialGraph permission, first read returns [255] (pending) immediately!
    bobPerms.socialGraph = true
    res = await sendAndDrain(
      bobHostIo,
      packIoRequest(11, IO_OP_PUBLIC_WORLD_READ, 0, encodePublicListPayload(aliceOwner.pubkey, '')),
    )
    assert.equal(res.status, IO_STATUS_OK)
    assert.deepEqual(Array.from(res.payload ?? []), [PUBLIC_WORLD_PENDING_BYTE])

    // Wait for Bob's background NostrIdentity roster + public pointer resolution.
    await bobHub.flushForTest()

    // Now Bob's list returns READY with Alice's authentic 2 files (ignoring stranger's forged event!).
    res = await sendAndDrain(
      bobHostIo,
      packIoRequest(12, IO_OP_PUBLIC_WORLD_READ, 0, encodePublicListPayload(aliceOwner.pubkey, '')),
    )
    assert.equal(res.status, IO_STATUS_OK)
    assert.equal(res.payload?.[0], PUBLIC_WORLD_READY_BYTE)
    const bobListBody = res.payload!.subarray(1)
    const bobListView = new DataView(bobListBody.buffer, bobListBody.byteOffset, bobListBody.byteLength)
    assert.equal(bobListView.getUint32(0, true), 2)
    // Extract listed paths to verify private/s1.iwld is NOT present.
    const paths: string[] = []
    let pos = 10
    const count = bobListView.getUint16(8, true)
    for (let i = 0; i < count; i++) {
      const pLen = bobListView.getUint16(pos, true)
      pos += 2
      paths.push(decoder.decode(bobListBody.subarray(pos, pos + pLen)))
      pos += pLen + 8 + 32
    }
    assert.deepEqual(paths, ['home.iwld', 'index.bin'])

    // Lazy range read of Alice's home.iwld slice [6..18].
    res = await sendAndDrain(
      bobHostIo,
      packIoRequest(13, IO_OP_PUBLIC_WORLD_READ, 0, encodePublicReadPayload(aliceOwner.pubkey, 'home.iwld', 6, 12)),
    )
    assert.equal(res.status, IO_STATUS_OK)
    assert.equal(res.payload?.[0], PUBLIC_WORLD_READY_BYTE)
    const readBody = res.payload!.subarray(1)
    const readView = new DataView(readBody.buffer, readBody.byteOffset, readBody.byteLength)
    assert.equal(Number(readView.getBigUint64(0, true)), homeBytes.byteLength)
    assert.equal(decoder.decode(readBody.subarray(8)), 'PUBLIC_HOME_')

    // Alice unpublishes her world (flags = 1) -> returns immediately, own read becomes NOT_FOUND.
    res = await sendAndDrain(
      aliceHostIo,
      packIoRequest(7, IO_OP_PUBLIC_WORLD_PUBLISH, 1, new Uint8Array(0)),
      true,
    )
    assert.equal(res.status, IO_STATUS_OK)
    res = await sendAndDrain(
      aliceHostIo,
      packIoRequest(8, IO_OP_PUBLIC_WORLD_READ, 0, encodePublicListPayload(null, '')),
    )
    assert.equal(res.status, IO_STATUS_NOT_FOUND)

    // Verify local offline pointer persistence: a fresh Alice PublicWorldHub remembers unpublished state with zero relays.
    const aliceOfflineHub = new PublicWorldHub({
      namespace,
      localStore: aliceLocal,
      worldTree: aliceWorldTree,
      getOwnPubkey: () => aliceOwner.pubkey,
      ensureDeviceSession: async () => aliceDevice,
      transport: { query: async () => [], publish: async () => {} },
      storage: aliceStorage,
    })
    const offlineRead = await aliceOfflineHub.read(
      { targetPubkey: null, mode: PUBLIC_WORLD_MODE_LIST, prefix: '', startIndex: 0, maxEntries: 10 },
      false,
    )
    assert.equal(offlineRead.status, 'not_found')

    aliceHostIo.dispose()
    aliceHub.dispose()
    aliceOfflineHub.dispose()
    bobHostIo.dispose()
    bobHub.dispose()
  })

  it('denies op 17 cleanly when signed out', async () => {
    const local = new MemoryStore()
    const worldTree = new WorldTreeSession(local)
    const hub = new PublicWorldHub({
      namespace: 'fmt:iris-worlds/v1',
      localStore: local,
      worldTree,
      getOwnPubkey: () => undefined,
      ensureDeviceSession: async () => {
        throw Error('Sign in required')
      },
      transport: { query: async () => [], publish: async () => {} },
      storage: memoryStorage(),
    })
    const hostIo = new SandboxHostIo({
      gameId: 'iris-worlds',
      eagerAssetCount: 0,
      eagerBytes: 0,
      lazyAssetPaths: [],
      getPermissions: () => ({ ...DEFAULT_GAME_PERMISSIONS }),
      requestPermission: async () => false,
      deliverAsset: async () => true,
      worldTree,
      publicWorlds: hub,
    })
    const res = await sendAndDrain(
      hostIo,
      packIoRequest(1, IO_OP_PUBLIC_WORLD_PUBLISH, 0, encodePublishPayload('public')),
      true,
    )
    assert.equal(res.status, IO_STATUS_DENIED)
    hostIo.dispose()
    hub.dispose()
  })

  it('routes default PublicWorldHub reads through shared Hashtree RoutedStore + BlobRouter', async () => {
    resetDeviceKeyMemoryForTest()
    const transport = new MemoryTransport()
    const aliceOwner = makeSigner()
    const aliceStorage = memoryStorage()
    const aliceLocal = new MemoryStore()
    const aliceWorldTree = new WorldTreeSession(aliceLocal)
    const aliceDevice = await ensureDeviceKeySession(aliceOwner, {
      storage: aliceStorage,
      transport,
    })

    const namespace = publicWorldNamespace('iris-worlds', 'iris-worlds/v1')
    const remotePublishedBlocks = new MemoryStore()
    const aliceHub = new PublicWorldHub({
      namespace,
      localStore: aliceLocal,
      worldTree: aliceWorldTree,
      getOwnPubkey: () => aliceOwner.pubkey,
      ensureDeviceSession: async () => aliceDevice,
      remoteWriteStore: remotePublishedBlocks,
      transport,
      storage: aliceStorage,
    })
    const homeBytes = encoder.encode('HELSINKI_STAR_VIA_ROUTED_STORE')
    await aliceWorldTree.writeChunk('public/star.bin', 0, homeBytes.byteLength, homeBytes)
    await aliceHub.publish({ prefix: 'public', unpublish: false })
    await aliceHub.flushForTest()

    const blocks = new Map<string, Uint8Array>()
    for (const h of remotePublishedBlocks.keys()) {
      const raw = await remotePublishedBlocks.get(h)
      if (raw) blocks.set(toHex(h), raw)
    }

    // Bob uses default PublicWorldHub (no remoteReadStore override) in Blossom-free mode.
    const bobLocal = new MemoryStore()
    const bobWorldTree = new WorldTreeSession(bobLocal)
    const bobHub = new PublicWorldHub({
      namespace,
      localStore: bobLocal,
      worldTree: bobWorldTree,
      getOwnPubkey: () => undefined,
      ensureDeviceSession: async () => {
        throw Error('Sign in required')
      },
      transport,
      storage: memoryStorage(),
    })

    const seenHtls: number[] = []
    setBlossomServersOverride([])
    registerP2PBlockFetcher(async (reqHash, _limit, _signal, opts) => {
      seenHtls.push(opts?.htl ?? 0)
      if ((opts?.htl ?? 0) === 0) return null
      return blocks.get(toHex(reqHash)) ?? null
    })
    try {
      const pending = await bobHub.read(
        {
          targetPubkey: aliceOwner.pubkey,
          mode: PUBLIC_WORLD_MODE_READ,
          path: 'star.bin',
          offset: 0,
          len: homeBytes.byteLength,
        },
        true,
      )
      assert.equal(pending.status, 'ok')
      assert.equal(pending.payload?.[0], PUBLIC_WORLD_PENDING_BYTE)
      await bobHub.flushForTest()

      const ready = await bobHub.read(
        {
          targetPubkey: aliceOwner.pubkey,
          mode: PUBLIC_WORLD_MODE_READ,
          path: 'star.bin',
          offset: 0,
          len: homeBytes.byteLength,
        },
        true,
      )
      assert.equal(ready.status, 'ok')
      assert.equal(ready.payload?.[0], PUBLIC_WORLD_READY_BYTE)
      assert.equal(decoder.decode(ready.payload!.subarray(9)), 'HELSINKI_STAR_VIA_ROUTED_STORE')
      assert.ok(seenHtls.some((htl) => htl > 0), 'must route via BlobRouter tier-1 fallback')
    } finally {
      registerP2PBlockFetcher(null)
      setBlossomServersOverride(undefined)
      aliceHub.dispose()
      bobHub.dispose()
    }
  })
})
