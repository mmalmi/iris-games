import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { HashTree, MemoryStore, nhashDecode, sha256, toHex } from '@hashtree/core'
import { ReliableCodec, roomTag, type RawLink } from '../src/sandbox/net.ts'
import { HashtreeSaveStorage } from '../src/sandbox/storage.ts'
import {
  ROOT_META_PATH,
  decodeCausalRootMeta,
  decodeTreeContainer,
  encodeCausalRootMeta,
  encodeTreeContainer,
  mergeWorldTreeSnapshots,
  pushTreeDiff,
  putSaveTree,
  readSaveTree,
  tombstonePath,
} from '../src/sandbox/world-tree.ts'
import {
  PeerBlockSync,
  TYPE_BLOCK_REQ,
  TYPE_BLOCK_RES,
} from '../src/sandbox/world-sync.ts'
import {
  WorldCheckpointStore,
  WorldSharedChannel,
  createWorldTarget,
} from '../src/sandbox/world-room.ts'

describe('ordered reliable delivery', () => {
  it('buffers out-of-order reliable messages per peer and delivers in strict sequence order', () => {
    const sender = new ReliableCodec()
    const receiver = new ReliableCodec()
    const tag = roomTag('11223344556677889900aabbccddeeff')

    // Per-peer independent sequence IDs: sending to peerB must not create gaps for peerA.
    const m1 = sender.encode(tag, 'peerA', 1, Buffer.from('seg-0'), 1000)
    sender.encode(tag, 'peerB', 1, Buffer.from('other-peer'), 1000)
    const m2 = sender.encode(tag, 'peerA', 1, Buffer.from('seg-1'), 1005)
    const m3 = sender.encode(tag, 'peerA', 1, Buffer.from('seg-2'), 1010)

    // Deliver m3 then m2 before m1 arrives.
    const r3 = receiver.onFrag(tag, 'host', m3[0]!.subarray(17), 1020)
    assert.ok(r3)
    assert.equal(r3.delivered, undefined)

    const r2 = receiver.onFrag(tag, 'host', m2[0]!.subarray(17), 1025)
    assert.ok(r2)
    assert.equal(r2.delivered, undefined)

    // Once m1 arrives, receiver flushes [m1, m2, m3] in exact order.
    const r1 = receiver.onFrag(tag, 'host', m1[0]!.subarray(17), 1030)
    assert.ok(r1?.delivered)
    assert.deepEqual(
      r1.delivered.map((m) => Buffer.from(m.payload).toString()),
      ['seg-0', 'seg-1', 'seg-2'],
    )
  })

  it('recovers cleanly past a permanently lost packet without deadlocking', () => {
    const sender = new ReliableCodec()
    const receiver = new ReliableCodec()
    const tag = roomTag('11223344556677889900aabbccddeeff')

    const m1 = sender.encode(tag, 'peerA', 1, Buffer.from('ok-1'), 1000)
    sender.encode(tag, 'peerA', 1, Buffer.from('lost-2'), 1005)
    const m3 = sender.encode(tag, 'peerA', 1, Buffer.from('ok-3'), 1010)

    const r1 = receiver.onFrag(tag, 'host', m1[0]!.subarray(17), 1015)
    assert.equal(Buffer.from(r1!.delivered![0]!.payload).toString(), 'ok-1')

    const r3 = receiver.onFrag(tag, 'host', m3[0]!.subarray(17), 1020)
    assert.equal(r3?.delivered, undefined)

    const flushed: string[] = []
    receiver.pollRetransmits(
      8000,
      () => {},
      (_addr, msg) => flushed.push(Buffer.from(msg.payload).toString()),
    )
    assert.deepEqual(flushed, ['ok-3'])
  })
})

describe('sharded Iris-Drive-compatible Hashtree saves and Merkle diff sync', () => {
  it('stores IHT1 containers as nested Hashtree directories with whole_file_hash metadata and deduplicates unchanged subtrees', async () => {
    const local = new MemoryStore()
    const blossom = new MemoryStore()
    const known = new Set<string>()

    const makeBlob = (seed: number, len: number) => {
      const b = new Uint8Array(len)
      for (let i = 0; i < len; i++) b[i] = (i * 31 + seed) & 0xff
      return b
    }

    const modelA = makeBlob(1, 32_000)
    const modelB = makeBlob(2, 32_000)
    const planet1 = makeBlob(3, 16_000)
    const cell0 = makeBlob(4, 2_000)
    const cell1 = makeBlob(5, 2_000)

    const v1 = encodeTreeContainer([
      { path: 'models/aaa', data: modelA },
      { path: 'models/bbb', data: modelB },
      { path: 'planets/0/cells/0', data: cell0 },
      { path: 'planets/0/cells/1', data: cell1 },
      { path: 'planets/1/cells/0', data: planet1 },
    ])

    const saved1 = await putSaveTree(local, v1)
    assert.equal(saved1.sharded, true)
    const tree = new HashTree({ store: local })
    assert.equal(await tree.isDirectory(saved1.cid), true)

    // Verify Iris-Drive whole_file_hash link metadata on directory entries.
    const modelsDir = await tree.resolvePath(saved1.cid, 'models')
    assert.ok(modelsDir)
    const modelEntries = await tree.listDirectory(modelsDir.cid)
    const entryA = modelEntries.find((e) => e.name === 'aaa')
    assert.ok(entryA)
    assert.equal(entryA.meta?.whole_file_hash, toHex(await sha256(modelA)))

    // Full initial push to remote Blossom store.
    const push1 = await pushTreeDiff(local, saved1.cid, blossom, known)
    assert.ok(push1.uploaded > 5)
    assert.ok(push1.uploadedBytes > 80_000)

    // Edit only 1 tiny 2 KB cell while keeping all models and other cells untouched.
    const cell0Edited = makeBlob(99, 2_000)
    const v2 = encodeTreeContainer([
      { path: 'models/aaa', data: modelA },
      { path: 'models/bbb', data: modelB },
      { path: 'planets/0/cells/0', data: cell0Edited },
      { path: 'planets/0/cells/1', data: cell1 },
      { path: 'planets/1/cells/0', data: planet1 },
    ])
    const saved2 = await putSaveTree(local, v2)
    const push2 = await pushTreeDiff(local, saved2.cid, blossom, known)

    // Unchanged models/ and planets/1/ and cells/1 subtrees must be pruned!
    assert.ok(push2.skippedSubtrees >= 3, `expected >=3 skipped subtrees, got ${push2.skippedSubtrees}`)
    assert.ok(
      push2.uploadedBytes < 8_000,
      `expected incremental diff < 8 KB, got ${push2.uploadedBytes} bytes`,
    )

    // Round-trip read from remote Blossom reproduces exact canonical IHT1 bytes.
    const restored = await readSaveTree(blossom, saved2.cid)
    assert.ok(restored)
    assert.deepEqual(restored, v2)
  })

  it('syncs only missing Merkle diff blocks over FIPS PeerBlockSync and rejects tampered blocks', async () => {
    const tag = roomTag('abcdef0123456789abcdef0123456789')
    const hostStorage = new HashtreeSaveStorage(new MemoryStore())
    const clientStorage = new HashtreeSaveStorage(new MemoryStore())

    const sharedModel = new Uint8Array(40_000).fill(0x42)
    const v1 = encodeTreeContainer([
      { path: 'models/castle', data: sharedModel },
      { path: 'planets/0/cells/0', data: Buffer.from('village-v1') },
    ])
    const v2 = encodeTreeContainer([
      { path: 'models/castle', data: sharedModel },
      { path: 'planets/0/cells/0', data: Buffer.from('village-v2-edited') },
    ])

    // Both host and client already have v1 cached locally.
    await hostStorage.save('world:test', v1)
    await clientStorage.save('world:test', v1)

    // Host edits one cell -> v2.
    const hostV2 = await hostStorage.save('world:test', v2)

    let requestedBlocks = 0
    let bytesSentOverFips = 0
    let hostSync!: PeerBlockSync
    let clientSync!: PeerBlockSync

    const hostLink: RawLink = {
      localAddr: 'host',
      send(_dst, pkt) {
        bytesSentOverFips += pkt.byteLength
        if (pkt[16] === TYPE_BLOCK_RES) clientSync.onBlockRes('host', pkt.subarray(17))
      },
      close() {},
    }
    const clientLink: RawLink = {
      localAddr: 'client',
      send(_dst, pkt) {
        if (pkt[16] === TYPE_BLOCK_REQ) {
          requestedBlocks++
          hostSync.onBlockReq('client', pkt.subarray(17))
        }
      },
      close() {},
    }

    hostSync = new PeerBlockSync(tag, hostStorage.local, () => hostLink)
    clientSync = new PeerBlockSync(tag, clientStorage.local, () => clientLink)

    const peerStore = clientSync.createPeerReadStore(() => ['host'])
    const synced = await clientStorage.readByHash(hostV2.nhash, undefined, peerStore)
    assert.ok(synced)
    assert.deepEqual(synced, v2)

    // Client already had the 40 KB model cached -> must transfer only small tree/cell diff!
    assert.ok(requestedBlocks <= 6, `expected <=6 diff blocks, got ${requestedBlocks}`)
    assert.ok(
      bytesSentOverFips < 4_000,
      `expected <4 KB transferred over FIPS, got ${bytesSentOverFips} bytes`,
    )

    // Verify explicit miss returns null promptly without waiting for timeout.
    const missing = await peerStore.get(new Uint8Array(32).fill(0xee))
    assert.equal(missing, null)

    // Verify tampered response bytes are rejected immediately by SHA-256 verification.
    let clientSync2!: PeerBlockSync
    const evilLink: RawLink = {
      localAddr: 'evil',
      send(_dst, pkt) {
        if (pkt[16] === TYPE_BLOCK_RES) {
          const tampered = new Uint8Array(pkt)
          tampered[tampered.length - 1] ^= 0xff
          clientSync2.onBlockRes('host', tampered.subarray(17))
        }
      },
      close() {},
    }
    const evilSync = new PeerBlockSync(tag, hostStorage.local, () => evilLink)
    clientSync2 = new PeerBlockSync(tag, new MemoryStore(), () => ({
      localAddr: 'client',
      send(_dst, pkt) {
        if (pkt[16] === TYPE_BLOCK_REQ) evilSync.onBlockReq('client', pkt.subarray(17))
      },
      close() {},
    }))
    const cidV2 = nhashDecode(hostV2.nhash)
    const tamperedRead = await clientSync2.fetchFromPeer('host', cidV2.hash)
    assert.equal(tamperedRead, null)

    hostSync.close()
    clientSync.close()
    evilSync.close()
    clientSync2.close()
  })

  it('merges multi-writer IHT1 world snapshots causally with Iris-Drive root.json compatibility', async () => {
    const anaMeta = encodeCausalRootMeta({
      schema: 1,
      driveId: 'world-1',
      writerId: 'ana',
      seq: 1,
      publishedAt: 100,
      rootCid: 'cid-ana-1',
      observed: {},
    })
    // Verify DriveRootMeta JSON round-trips cleanly.
    const decodedMeta = decodeCausalRootMeta(anaMeta)
    assert.equal(decodedMeta?.writerId, 'ana')
    assert.equal(decodedMeta?.seq, 1)

    const anaSnap = encodeTreeContainer([
      { path: ROOT_META_PATH, data: anaMeta },
      { path: 'models/bridge', data: Buffer.from('bridge-mesh') },
      { path: 'plans/railing', data: Buffer.from('ana-railing') },
      { path: 'plans/shared', data: Buffer.from('v1') },
    ])

    const boMeta = encodeCausalRootMeta({
      schema: 1,
      driveId: 'world-1',
      writerId: 'bo',
      seq: 1,
      publishedAt: 120,
      rootCid: 'cid-bo-1',
      observed: { ana: { seq: 1, rootCid: 'cid-ana-1' } },
    })
    const boSnap = encodeTreeContainer([
      { path: ROOT_META_PATH, data: boMeta },
      { path: 'plans/stairs', data: Buffer.from('bo-stairs') },
      { path: 'plans/shared', data: Buffer.from('v2-from-bo') },
      { path: tombstonePath('models/old'), data: Buffer.from('120') },
    ])

    const forward = await mergeWorldTreeSnapshots(['ana', 'bo'], [
      { writerId: 'ana', rootCid: 'cid-ana-1', publishedAt: 100, bytes: anaSnap },
      { writerId: 'bo', rootCid: 'cid-bo-1', publishedAt: 120, bytes: boSnap },
    ])
    const reverse = await mergeWorldTreeSnapshots(['ana', 'bo'], [
      { writerId: 'bo', rootCid: 'cid-bo-1', publishedAt: 120, bytes: boSnap },
      { writerId: 'ana', rootCid: 'cid-ana-1', publishedAt: 100, bytes: anaSnap },
    ])

    assert.deepEqual(forward.bytes, reverse.bytes)
    assert.equal(forward.conflicts.length, 0)
    const entries = decodeTreeContainer(forward.bytes)
    const byPath = new Map(entries.map((e) => [e.path, Buffer.from(e.data).toString()]))
    assert.equal(byPath.get('models/bridge'), 'bridge-mesh')
    assert.equal(byPath.get('plans/railing'), 'ana-railing')
    assert.equal(byPath.get('plans/stairs'), 'bo-stairs')
    assert.equal(byPath.get('plans/shared'), 'v2-from-bo')
    assert.equal(byPath.get(tombstonePath('models/old')), '120')
  })

  it('skips unchanged checkpoints in WorldCheckpointStore', async () => {
    const target = createWorldTarget()
    const channel = new WorldSharedChannel(target.secret)
    const store = new WorldCheckpointStore(target, channel, 'elected', false)
    const bytes = encodeTreeContainer([{ path: 'meta', data: Buffer.from('world-v1') }])

    const first = await store.saveCheckpoint(bytes, { dTag: 'world-head', rev: 1 })
    assert.equal(first.skippedUnchanged, false)
    const second = await store.saveCheckpoint(bytes, { dTag: 'world-head', rev: 2 })
    assert.equal(second.skippedUnchanged, true)
    assert.equal(second.nhash, first.nhash)
  })
})
