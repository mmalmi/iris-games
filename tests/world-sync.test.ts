import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { HashTree, LinkType, MemoryStore, nhashDecode, sha256, toHex } from '@hashtree/core'
import { ReliableCodec, roomTag, type RawLink } from '../src/sandbox/net.ts'
import {
  IO_OP_WORLD_DELETE,
  IO_OP_WORLD_LIST,
  IO_OP_WORLD_READ,
  IO_OP_WORLD_WRITE,
  IO_STATUS_DENIED,
  IO_STATUS_INVALID,
  IO_STATUS_NOT_FOUND,
  IO_STATUS_OK,
  IO_STATUS_QUOTA,
  MAX_IO_BYTES,
  MAX_IO_PAYLOAD,
  MAX_SAVE_BYTES,
} from '../src/sandbox/abi.ts'
import { SandboxHostIo } from '../src/sandbox/host-io.ts'
import { DEFAULT_GAME_PERMISSIONS } from '../src/sandbox/permissions.ts'
import { HashtreeSaveStorage } from '../src/sandbox/storage.ts'
import {
  WorldTreeSession,
  encodeWorldDeleteRequest,
  encodeWorldListRequest,
  encodeWorldReadRequest,
  encodeWorldWriteRequest,
} from '../src/sandbox/world-tree-session.ts'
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
    // Directory manifests stay uncompressed (suite 01); compressible leaves >= 2 KiB use suite 03.
    assert.equal(saved1.cid.key?.[0], 1)
    assert.equal(entryA.cid.key?.[0], 3)

    // Full initial push to remote Blossom store (compressed leaves shrink 84 KB synthetic data sharply).
    const push1 = await pushTreeDiff(local, saved1.cid, blossom, known)
    assert.ok(push1.uploaded > 5)
    assert.ok(push1.uploadedBytes > 1_000 && push1.uploadedBytes < 20_000)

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

  it('scales WorldTreeSession beyond 4 MiB with incremental commits, GC, and lazy FIPS tile reads', async () => {
    const hostStorage = new HashtreeSaveStorage(new MemoryStore())
    const session = new WorldTreeSession(hostStorage.local)

    // Write >5 MiB across 12 files (exceeding legacy 4 MiB MAX_SAVE_BYTES), including a
    // multi-chunk streamed 1 MiB model exceeding MAX_IO_PAYLOAD.
    const modelBytes = new Uint8Array(1024 * 1024)
    for (let i = 0; i < modelBytes.length; i++) modelBytes[i] = (i * 37 + (i >> 8) * 11 + (i >> 16) * 23) & 0xff
    const chunkA = modelBytes.subarray(0, 200_000)
    const chunkB = modelBytes.subarray(200_000, 600_000)
    const chunkC = modelBytes.subarray(600_000)
    assert.equal((await session.writeChunk('models/cathedral.imdl', 0, modelBytes.length, chunkA)).committed, false)
    assert.equal((await session.writeChunk('models/cathedral.imdl', 200_000, modelBytes.length, chunkB)).committed, false)
    const committedModel = await session.writeChunk('models/cathedral.imdl', 600_000, modelBytes.length, chunkC)
    assert.equal(committedModel.committed, true)

    for (let t = 0; t < 11; t++) {
      const tile = new Uint8Array(400 * 1024)
      for (let i = 0; i < tile.length; i++) tile[i] = (i * 31 + (i >> 8) * 7 + (i >> 16) * 19 + (t + 1) * 13) & 0xff
      await session.writeChunk(`planets/0/cells/${t}_0.bin`, 0, tile.length, tile)
    }

    const core = new TextEncoder().encode('core-header-v1')
    const rec1 = await hostStorage.saveWorldTree('pkg:test/worlds', session, core)
    assert.ok(rec1.size > MAX_SAVE_BYTES, `expected >4 MiB world, got ${rec1.size}`)

    // Push initial tree via Merkle diff to remote mock store (zero orphaned intermediate blocks!).
    const remote = new MemoryStore()
    const known = new Set<string>()
    const push1 = await pushTreeDiff(hostStorage.local, rec1.cid, remote, known)
    assert.ok(push1.uploaded > 100)
    assert.equal((hostStorage.local as MemoryStore).keys().length, push1.uploaded)

    // Update ONE 4 KiB tile and re-save: only dirty Merkle spine should be written & pushed!
    const smallTile = new Uint8Array(4096).fill(0x5a)
    await session.writeChunk('planets/0/cells/3_0.bin', 0, smallTile.length, smallTile)
    const rec2 = await hostStorage.saveWorldTree('pkg:test/worlds', session, core)
    assert.notEqual(rec2.nhash, rec1.nhash)
    const push2 = await pushTreeDiff(hostStorage.local, rec2.cid, remote, known)
    assert.ok(push2.uploaded <= 8, `expected <=8 dirty blocks, got ${push2.uploaded}`)
    assert.ok(push2.skippedSubtrees >= 10)

    // Lazy client joins over FIPS PeerBlockSync: opening root downloads ONLY world.json + core!
    const tag = new Uint8Array(16).fill(0x3c)
    let servedBlocks = 0
    let clientSync!: PeerBlockSync
    const hostSync = new PeerBlockSync(tag, hostStorage.local, () => ({
      localAddr: 'host',
      send(_dst, pkt) {
        if (pkt[16] === TYPE_BLOCK_RES) {
          if (pkt[17 + 4] === 0 && pkt[17 + 5] === 0 && pkt[17 + 6] === 0) servedBlocks++
          clientSync.onBlockRes('host', pkt.subarray(17))
        }
      },
      close() {},
    }))
    const clientStorage = new HashtreeSaveStorage(new MemoryStore())
    clientSync = new PeerBlockSync(tag, clientStorage.local, () => ({
      localAddr: 'client',
      send(_dst, pkt) {
        if (pkt[16] === TYPE_BLOCK_REQ) hostSync.onBlockReq('client', pkt.subarray(17))
      },
      close() {},
    }))
    const peerStore = clientSync.createPeerReadStore(() => ['host'])

    const loaded = await clientStorage.readRootByHash(rec2.nhash, undefined, peerStore)
    assert.ok(loaded)
    assert.equal(loaded.worldTree, true)
    assert.deepEqual(loaded.bytes, core)
    const blocksOnBoot = servedBlocks
    assert.ok(blocksOnBoot <= 6, `lazy boot should fetch only core + meta, fetched ${blocksOnBoot} blocks`)

    // Client lazily reads a 256 B range from the 1 MiB model without pulling other tiles!
    const clientSession = new WorldTreeSession(clientStorage.local, { writable: false })
    await clientSession.attachRoot(loaded.cid, loaded.remoteStore)
    const slice = await clientSession.read('models/cathedral.imdl', 500_000, 256)
    assert.ok(slice)
    assert.equal(slice.totalSize, modelBytes.length)
    assert.deepEqual(slice.data, modelBytes.subarray(500_000, 500_256))
    assert.ok(servedBlocks - blocksOnBoot <= 6, `lazy range read should fetch only path+chunk, got ${servedBlocks - blocksOnBoot}`)

    // Deleting a 1 MiB file garbage-collects its blocks from host local store on commit.
    const hostBlocksBefore = (hostStorage.local as MemoryStore).keys().length
    const del = await session.deleteFile('models/cathedral.imdl')
    assert.equal(del.deleted, true)
    await hostStorage.saveWorldTree('pkg:test/worlds', session, core)
    const hostBlocksAfter = (hostStorage.local as MemoryStore).keys().length
    assert.ok(hostBlocksAfter < hostBlocksBefore - 15, `expected GC to reclaim model chunks (${hostBlocksBefore} -> ${hostBlocksAfter})`)

    hostSync.close()
    clientSync.close()
  })

  it('dispatches World Tree host I/O ops 13..16 without extra permissions and enforces role/path rules', async () => {
    const store = new MemoryStore()
    const worldTree = new WorldTreeSession(store, { writable: true })
    const hostIo = new SandboxHostIo({
      gameId: 'pkg:test/world-io',
      eagerAssetCount: 0,
      eagerBytes: 0,
      lazyAssetPaths: [],
      getPermissions: () => ({ ...DEFAULT_GAME_PERMISSIONS }),
      requestPermission: async () => false,
      deliverAsset: async () => false,
      worldTree,
    })

    const encodeIoReq = (reqId: number, op: number, payload: Uint8Array): ArrayBuffer => {
      const total = Math.ceil((12 + payload.byteLength) / 4) * 4
      const buf = new ArrayBuffer(total)
      const view = new DataView(buf)
      view.setUint32(0, reqId, true)
      view.setUint16(4, op, true)
      view.setUint16(6, 0, true)
      view.setUint32(8, payload.byteLength, true)
      new Uint8Array(buf).set(payload, 12)
      return buf
    }
    const decodeIoRes = (slab: ArrayBuffer) => {
      const view = new DataView(slab)
      const reqId = view.getUint32(0, true)
      const status = view.getUint16(4, true)
      const op = view.getUint16(6, true)
      const len = view.getUint32(8, true)
      return { reqId, status, op, payload: new Uint8Array(slab, 12, len) }
    }
    const roundtrip = async (op: number, payload: Uint8Array, reqId: number) => {
      hostIo.handleIoOut(encodeIoReq(reqId, op, payload), false)
      for (let i = 0; i < 40; i++) {
        const out = hostIo.drainIoIn(MAX_IO_BYTES)
        if (out && out.byteLength >= 12) {
          return decodeIoRes(out)
        }
        await new Promise((r) => setTimeout(r, 5))
      }
      throw Error(`Timed out waiting for op ${op}`)
    }

    const tile = new TextEncoder().encode('tile-data-12345')
    const wRes = await roundtrip(IO_OP_WORLD_WRITE, encodeWorldWriteRequest('cells/0_0.bin', 0, tile.length, tile), 1)
    assert.equal(wRes.status, IO_STATUS_OK)
    assert.equal(wRes.payload[0], 1)

    const lRes = await roundtrip(IO_OP_WORLD_LIST, encodeWorldListRequest('cells', 0, 16), 2)
    assert.equal(lRes.status, IO_STATUS_OK)
    const lView = new DataView(lRes.payload.buffer, lRes.payload.byteOffset, lRes.payload.byteLength)
    assert.equal(lView.getUint32(0, true), 1)
    assert.equal(lView.getUint16(8, true), 1)

    const rRes = await roundtrip(IO_OP_WORLD_READ, encodeWorldReadRequest('cells/0_0.bin', 5, 4), 3)
    assert.equal(rRes.status, IO_STATUS_OK)
    assert.equal(new DataView(rRes.payload.buffer, rRes.payload.byteOffset, 8).getBigUint64(0, true), BigInt(tile.length))
    assert.equal(new TextDecoder().decode(rRes.payload.subarray(8)), 'data')

    // Reserved metadata path rejected.
    const badRes = await roundtrip(IO_OP_WORLD_WRITE, encodeWorldWriteRequest('.hashtree/world.json', 0, 2, new Uint8Array([123, 125])), 4)
    assert.equal(badRes.status, IO_STATUS_INVALID)

    // Client read-only mode denies writes/deletes while still serving reads.
    worldTree.setWritable(false)
    const deniedRes = await roundtrip(IO_OP_WORLD_WRITE, encodeWorldWriteRequest('cells/1_0.bin', 0, 1, new Uint8Array([1])), 5)
    assert.equal(deniedRes.status, IO_STATUS_DENIED)
    const roRead = await roundtrip(IO_OP_WORLD_READ, encodeWorldReadRequest('cells/0_0.bin', 0, 4), 6)
    assert.equal(roRead.status, IO_STATUS_OK)
    assert.equal(new TextDecoder().decode(roRead.payload.subarray(8)), 'tile')

    // Writable delete removes entry cleanly.
    worldTree.setWritable(true)
    const dRes = await roundtrip(IO_OP_WORLD_DELETE, encodeWorldDeleteRequest('cells/0_0.bin'), 7)
    assert.equal(dRes.status, IO_STATUS_OK)
    const missRes = await roundtrip(IO_OP_WORLD_READ, encodeWorldReadRequest('cells/0_0.bin', 0, 4), 8)
    assert.equal(missRes.status, IO_STATUS_NOT_FOUND)
    assert.ok(MAX_IO_PAYLOAD > 0)

    hostIo.dispose()
  })

  it('preserves concurrent delta blocks across commit, diffs lazy remote trees, and avoids io_in head-of-line deadlock', async () => {
    // 1. Concurrent write during commit: acknowledgeCommitted(deltaHashes, gen, persistedHashes) must retain new unpersisted blocks.
    const baseStore = new MemoryStore()
    const session = new WorldTreeSession(baseStore, { writable: true })
    await session.writeChunk('cells/a.bin', 0, 4, new Uint8Array([1, 2, 3, 4]))
    // Overwrite cells/a.bin before first commit so [1,2,3,4] becomes an unreachable hash in deltaHashes.
    await session.writeChunk('cells/a.bin', 0, 4, new Uint8Array([9, 9, 9, 9]))
    const committed = await session.commitCore(new Uint8Array([1]))
    // Simulate IDB persisting committed.newBlocks while a concurrent write recreates [1,2,3,4] in cells/b.bin!
    for (const [hex, bytes] of committed.newBlocks) {
      await baseStore.put(Uint8Array.from(Buffer.from(hex, 'hex')), bytes)
    }
    await session.writeChunk('cells/b.bin', 0, 4, new Uint8Array([1, 2, 3, 4]))
    await session.acknowledgeCommitted(committed.deltaHashes, committed.generation, committed.newBlocks.keys())
    // Flush the second commit and verify the recreated [1,2,3,4] block is still intact and readable!
    const committed2 = await session.commitCore(new Uint8Array([2]))
    assert.ok(committed2.newBlocks.size > 0)
    const readBack = await session.read('cells/b.bin', 0, 4)
    assert.deepEqual(readBack?.data, new Uint8Array([1, 2, 3, 4]))

    // 2. pushTreeDiff succeeds when an unmodified subtree is missing locally but present on remote/fallback.
    const remoteStore = new MemoryStore()
    const remoteTree = new HashTree({ store: remoteStore })
    const { cid: subFile } = await remoteTree.putFile(new Uint8Array([9, 8, 7, 6]))
    const { cid: remoteDir } = await remoteTree.putDirectory([
      { name: 'keep.bin', cid: subFile, size: 4, type: LinkType.Blob },
    ])
    const localPartial = new MemoryStore()
    // Put ONLY the root directory node and one new file into localPartial (missing remoteDir's children).
    const localTree = new HashTree({ store: localPartial })
    const { cid: newFile } = await localTree.putFile(new Uint8Array([4, 3, 2, 1]))
    const { cid: nextRoot } = await localTree.putDirectory([
      { name: 'remote_sub', cid: remoteDir, size: 4, type: LinkType.Dir },
      { name: 'fresh.bin', cid: newFile, size: 4, type: LinkType.Blob },
    ])
    const pushed = await pushTreeDiff(localPartial, nextRoot, remoteStore, undefined, undefined, remoteStore)
    assert.ok(pushed.uploaded >= 2)
    assert.ok(await remoteStore.has(nextRoot.hash))

    // 3. SandboxHostIo.drainIoIn downgrades oversized responses to IO_STATUS_QUOTA instead of deadlocking.
    const bigSession = new WorldTreeSession(new MemoryStore(), { writable: true })
    const payload = new Uint8Array(200).fill(0x41)
    await bigSession.writeChunk('cells/big.bin', 0, payload.length, payload)
    const hostIo = new SandboxHostIo({
      gameId: 'quota-test',
      eagerAssetCount: 0,
      eagerBytes: 0,
      lazyAssetPaths: [],
      getPermissions: () => ({ ...DEFAULT_GAME_PERMISSIONS }),
      requestPermission: async () => false,
      deliverAsset: async () => false,
      worldTree: bigSession,
    })
    const makeFrame = (reqId: number, op: number, body: Uint8Array) => {
      const total = (12 + body.length + 3) & ~3
      const out = new Uint8Array(total)
      const dv = new DataView(out.buffer)
      dv.setUint32(0, reqId, true)
      dv.setUint16(4, op, true)
      dv.setUint16(6, 0, true)
      dv.setUint32(8, body.length, true)
      out.set(body, 12)
      return out
    }
    const f1 = makeFrame(10, IO_OP_WORLD_READ, encodeWorldReadRequest('cells/big.bin', 0, 200))
    const f2 = makeFrame(11, IO_OP_WORLD_READ, encodeWorldReadRequest('cells/missing.bin', 0, 4))
    const combined = new Uint8Array(f1.length + f2.length)
    combined.set(f1, 0)
    combined.set(f2, f1.length)
    // A drain consumes whatever is already queued. Both reads must have finished to
    // test that a single drain can return the second response past the oversized one.
    const waitForReads = async () => {
      for (let i = 0; i < 40; i++) {
        if (hostIo['inFlight'] === 0) return
        await new Promise((r) => setTimeout(r, 5))
      }
      assert.equal(hostIo['inFlight'], 0, 'Timed out waiting for the world reads')
    }
    hostIo.handleIoOut(combined.buffer, false)
    await waitForReads()
    const drained = hostIo.drainIoIn(64)
    assert.ok(drained)
    assert.equal(drained.byteLength, 24)
    const dv = new DataView(drained)
    assert.equal(dv.getUint32(0, true), 10)
    assert.equal(dv.getUint16(4, true), IO_STATUS_QUOTA)
    assert.equal(dv.getUint32(8, true), 0)
    assert.equal(dv.getUint32(12, true), 11)
    assert.equal(dv.getUint16(16, true), IO_STATUS_NOT_FOUND)
    // Reset clears queued responses cleanly.
    hostIo.handleIoOut(f2.buffer.slice(0), false)
    await waitForReads()
    hostIo.reset()
    assert.equal(hostIo.drainIoIn(64), undefined)
    hostIo.dispose()

    // 4. ReliableCodec rejects malformed fragment metadata and stops ACKing past 128 pending messages.
    const codec = new ReliableCodec()
    const tag = roomTag('test-room')
    const frag = (msgId: number, idx: number, total: number, channel = 0) => {
      const b = new Uint8Array(10)
      const v = new DataView(b.buffer)
      v.setUint32(0, msgId, true)
      v.setUint8(4, channel)
      v.setUint16(5, idx, true)
      v.setUint16(7, total, true)
      b[9] = 0x42
      return b
    }
    assert.ok(codec.onFrag(tag, 'peer-a', frag(1, 0, 2, 0), 1000))
    assert.equal(codec.onFrag(tag, 'peer-a', frag(1, 1, 3, 0), 1000), undefined) // mismatched total
    assert.equal(codec.onFrag(tag, 'peer-a', frag(1, 1, 2, 5), 1000), undefined) // mismatched channel
    for (let id = 2; id <= 128; id++) {
      assert.ok(codec.onFrag(tag, 'peer-a', frag(id, 0, 2, 0), 1000))
    }
    assert.equal(codec.onFrag(tag, 'peer-a', frag(129, 0, 2, 0), 1000), undefined) // cap reached: must not ACK dropped fragment
  })
})
