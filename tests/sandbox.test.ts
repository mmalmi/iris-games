import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { checkModule } from '../src/wasm-policy.ts'
import {
  effectiveMaxPlayers,
  parseSandbox,
  isSandboxAsset,
  resolveShooterTouchButtons,
} from '../src/sandbox/spec.ts'
import {
  ABI_HEADER_BYTES,
  ABI_MAGIC,
  ABI_VERSION,
  HUD_CLIP,
  HUD_RECT,
  HUD_SPRITE,
  HUD_TEXT,
  INPUT_BYTES,
  INPUT_UNIX_SECONDS,
  INPUT_SKIP_RENDER,
  INPUT_TEX_INDEXED,
  MAX_NET_OUT_FRAMES,
  MAX_NET_PACKET,
  MESH_OP_DELETE,
  MESH_OP_UPLOAD,
  NET_BROADCAST,
  NET_DATA,
  NET_JOIN,
  TEX_INDEXED,
  TEX_MIPMAP,
  TEX_NEAREST,
  TEX_OP_UPLOAD,
  VERTEX_BYTES,
  forEachNetOut,
  packNetIn,
  readAudioCues,
  readHeader,
  readHudOps,
  readMeshOps,
  readNetOut,
  readNetOutSlab,
  readPcm,
  readScene,
  readTexOps,
  takePooledBuffer,
  takeReusableBuffer,
  writeInput,
  writeTouches,
  writeNetIn,
  writeNetInSlab,
  type HudCommand,
} from '../src/sandbox/abi.ts'
import { SandboxRuntime } from '../src/sandbox/runtime.ts'
import { HudLayer } from '../src/sandbox/hud.ts'
import { MemoryStore, HashTree } from '@hashtree/core'
import { generateIdentity, toHex } from '@fips/core'
import { SocialGraph } from 'nostr-social-graph'
import {
  AuthRejectedError,
  AuthRequiredError,
  JOIN_SLOW_MS,
  JOIN_TIMEOUT_MS,
  MAX_MESH_PEERS,
  MAX_PEERS,
  ReliableCodec,
  SandboxNet,
  TYPE_HELLO,
  TYPE_WELCOME,
  acceptPongProbe,
  createPingTracker,
  encodePingBody,
  formatJoin,
  parseJoin,
  roomTag,
  summarizeLinkStats,
  wrapPacket,
} from '../src/sandbox/net.ts'
import { SESSION_MAX_PLAYERS } from '../src/sandbox/lobby.ts'
import { ROLE_CLIENT, ROLE_HOST, ROLE_MESH } from '../src/sandbox/abi.ts'
import {
  WORLD_PRESENCE_KIND,
  WORLD_STATE_KIND,
  WorldCheckpointStore,
  WorldSharedChannel,
  base64ToBytes,
  bytesToBase64,
  createWorldTarget,
  electHost,
  formatWorldHash,
  parseWorldHash,
  writerIdFromKey,
  writerTagFromKey,
} from '../src/sandbox/world-room.ts'
import { gameQuery } from '../src/haps-address.ts'
import {
  SESSION_ENDED_EXPIRY_SEC,
  SESSION_EXPIRY_SEC,
  SESSION_KIND,
  SESSION_PRUNE_MS,
  SESSION_TTL_SEC,
  buildSessionEvent,
  rankOpenSessions,
  selectSessions,
  subscribeOpenSessions,
  type OpenSession,
  type OpenSessionsState,
} from '../src/sandbox/lobby.ts'
import { WebSocketServer, type WebSocket as WsSocket } from 'ws'
import { HashtreeSaveStorage, formatSaveHash, parseSaveHash, saveRootKey } from '../src/sandbox/storage.ts'
import { formatGameTitle, mergeStoreGames, type StoreGame } from '../src/store-catalog.ts'
import { isListingImage, selectGames } from '../src/haps.ts'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import {
  PUBLIC_SOCIAL_ROOT,
  computeRelationship,
  emptyRelationship,
  evaluateSessionAccess,
} from '../src/publisher-trust.ts'
import { prepare } from '../src/game-import.ts'
import { readHapsFiles, type LoadProgress } from '../src/haps-files.ts'
import { catalog, json } from './haps-fixture.ts'

// Build a minimal valid wasm32 module exporting memory, init(i32, i32)->i32, step(f32)->i32
// with zero imports and bounded memory (1..2 pages).
function buildMinimalGameWasm(opts?: { withImport?: boolean; maxPages?: number }): Uint8Array {
  const bytes: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]
  const uleb = (n: number) => {
    const out: number[] = []
    do {
      let b = n & 0x7f
      n >>>= 7
      if (n !== 0) b |= 0x80
      out.push(b)
    } while (n !== 0)
    return out
  }
  const section = (id: number, body: number[]) => {
    bytes.push(id, ...uleb(body.length), ...body)
  }
  const str = (s: string) => [s.length, ...Array.from(s, (c) => c.charCodeAt(0))]

  // Type section: type 0 = (i32, i32) -> i32; type 1 = (f32) -> i32
  section(1, [
    2,
    0x60,
    2,
    0x7f,
    0x7f,
    1,
    0x7f,
    0x60,
    1,
    0x7d,
    1,
    0x7f,
  ])
  if (opts?.withImport) {
    // Import section (forbidden by policy)
    section(2, [1, ...str('e'), ...str('f'), 0x00, 0])
  }
  // Function section: 2 functions
  section(3, [2, 0, 1])
  // Memory section: 1 bounded memory (min 1, max N)
  const maxPages = opts?.maxPages ?? 2
  section(5, [1, 1, 1, ...uleb(maxPages)])
  // Export section: memory, init, step
  const fnOffset = opts?.withImport ? 1 : 0
  section(7, [
    3,
    ...str('memory'),
    2,
    0,
    ...str('init'),
    0,
    fnOffset,
    ...str('step'),
    0,
    fnOffset + 1,
  ])
  // Code section: both return i32.const 0
  const body = [0, 0x41, 0, 0x0b]
  section(10, [2, body.length, ...body, body.length, ...body])
  return new Uint8Array(bytes)
}

describe('wasm-v1 policy and manifest', () => {
  it('accepts zero-import game.wasm and rejects imports or oversized memory', () => {
    const ok = buildMinimalGameWasm()
    assert.doesNotThrow(() => checkModule(ok, 'game'))
    assert.throws(() => checkModule(buildMinimalGameWasm({ withImport: true }), 'game'), /imports forbidden/)
    assert.doesNotThrow(() => checkModule(buildMinimalGameWasm({ maxPages: 2048 }), 'game'))
    assert.throws(
      () => checkModule(buildMinimalGameWasm({ maxPages: 2049 }), 'game'),
      /memory or table limit/,
    )
  })

  it('validates wasm-v1 manifest and asset paths', () => {
    const spec = parseSandbox(
      JSON.stringify({
        engine: 'wasm-v1',
        title: 'Classic Blocks',
        objective: 'Build and host friends from your browser.',
        multiplayer: true,
        pointerLock: true,
        touchControls: 'fps',
        assets: ['assets/atlas.png'],
        controls: [
          { action: 'Fly', key: 'KeyF' },
          { action: 'Inventory', key: 'KeyE' },
        ],
      }),
    )
    assert.equal(spec.engine, 'wasm-v1')
    assert.equal(spec.multiplayer, true)
    assert.equal(spec.touchControls, 'fps')
    assert.equal(spec.controls.length, 2)
    assert.equal(spec.controls[0].key, 'KeyF')
    const manyControls = Array.from({ length: 256 }, (_, i) => ({ action: `Action ${i}`, key: `Key${i}` }))
    assert.equal(
      parseSandbox(JSON.stringify({ engine: 'wasm-v1', title: 'A', objective: 'B', controls: manyControls })).controls.length,
      256,
    )
    assert.throws(() =>
      parseSandbox(
        JSON.stringify({
          engine: 'wasm-v1',
          title: 'A',
          objective: 'B',
          controls: [...manyControls, { action: 'Action 256', key: 'Key256' }],
        }),
      ),
    )
    assert.equal(effectiveMaxPlayers(spec), 64)
    const capped = parseSandbox(
      JSON.stringify({ engine: 'wasm-v1', title: 'Arena', objective: 'Cap test.', multiplayer: true, maxPlayers: 40 }),
    )
    assert.equal(capped.maxPlayers, 40)
    assert.equal(effectiveMaxPlayers(capped), 40)
    const meshSpec = parseSandbox(
      JSON.stringify({ engine: 'wasm-v1', title: 'Mesh', objective: 'Mesh cap.', multiplayer: true, netMode: 'mesh', maxPlayers: 32 }),
    )
    assert.equal(effectiveMaxPlayers(meshSpec), 9)
    assert.throws(() => parseSandbox(JSON.stringify({ engine: 'wasm-v1', title: 'X', objective: 'Y', maxPlayers: 1 })))
    assert.throws(() => parseSandbox(JSON.stringify({ engine: 'wasm-v1', title: 'X', objective: 'Y', maxPlayers: 65 })))
    assert.throws(() => parseSandbox(JSON.stringify({ engine: 'wasm-v1', title: 'X', objective: 'Y', maxPlayers: 4.5 })))
    assert.equal(isSandboxAsset('assets/blocks/atlas.webp'), true)
    assert.equal(isSandboxAsset('../secret.png'), false)
    assert.equal(isSandboxAsset('assets/evil.js'), false)
    assert.throws(() => parseSandbox(JSON.stringify({ engine: 'wasm-v1', title: 'X', objective: 'Y', url: 'https://x' })))
  })

  it('prepares a wasm-v1 package Map deterministically', async () => {
    const manifest = new TextEncoder().encode(
      JSON.stringify({ engine: 'wasm-v1', title: 'Demo', objective: 'Test game.', multiplayer: true }),
    )
    const wasm = buildMinimalGameWasm()
    const res = await prepare(
      new Map([
        ['game.json', manifest],
        ['game.wasm', wasm],
      ]),
    )
    assert.ok(res.sandbox)
    assert.equal(res.sandbox.spec.title, 'Demo')
    assert.equal(res.sandbox.gameId.length, 64)

    await assert.rejects(
      prepare(new Map([['game.json', new TextEncoder().encode(JSON.stringify({ version: 1, engine: 'pond-v1', title: 'Old' }))]])),
      /Expected a wasm-v1 game/,
    )
  })

  it('reports monotonic byte progress when loading a wasm-v1 Haps package', async () => {
    const manifest = json({ engine: 'wasm-v1', title: 'Demo', objective: 'Progress test.' })
    const wasm = buildMinimalGameWasm()
    const { blocks, release } = await catalog({ 'game.json': manifest, 'game.wasm': wasm })
    const events: LoadProgress[] = []
    const files = await readHapsFiles(
      { kind: 30078, content: JSON.stringify(release) },
      async (hash, _limit, _sig, onChunk) => {
        const hex = Buffer.from(hash).toString('hex')
        const data = blocks.get('blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4))!
        onChunk?.(data.byteLength)
        return data
      },
      new AbortController().signal,
      (p) => events.push(p),
    )
    assert.equal(files.size, 2)
    assert.ok(events.some((e) => e.phase === 'download' && e.total === manifest.byteLength + wasm.byteLength))
    const last = events.at(-1)
    assert.equal(last?.phase, 'verify')
    assert.equal(last?.loaded, last?.total)
  })
})

describe('wasm-v1 ABI binary codecs', () => {
  it('round-trips header, input, scene, mesh, texture, HUD, audio, and network frames', () => {
    const buf = new ArrayBuffer(65536)
    const view = new DataView(buf)
    const bytes = new Uint8Array(buf)

    const headerBase = 64
    const inputPtr = 256
    const scenePtr = 512
    const meshOpsPtr = 1024
    const texOpsPtr = 2048
    const hudPtr = 4096
    const audioPtr = 6144
    const netInPtr = 8192
    const netOutPtr = 16384
    const vertexPtr = 24576
    const rgbaPtr = 28672
    const textPtr = 30000

    view.setUint32(headerBase + 0, ABI_MAGIC, true)
    view.setUint32(headerBase + 4, ABI_VERSION, true)
    view.setUint32(headerBase + 8, inputPtr, true)
    view.setUint32(headerBase + 12, scenePtr, true)
    view.setUint32(headerBase + 16, meshOpsPtr, true)
    view.setUint32(headerBase + 20, 28 + 8, true)
    view.setUint32(headerBase + 24, texOpsPtr, true)
    view.setUint32(headerBase + 28, 16, true)
    view.setUint32(headerBase + 40, hudPtr, true)
    view.setUint32(headerBase + 44, 24 + 28, true)
    view.setUint32(headerBase + 48, audioPtr, true)
    view.setUint32(headerBase + 52, 1, true)
    view.setUint32(headerBase + 56, netInPtr, true)
    view.setUint32(headerBase + 60, 4096, true)
    view.setUint32(headerBase + 68, netOutPtr, true)
    view.setUint32(headerBase + 72, 4096, true)
    view.setUint32(headerBase + 76, 16, true)

    const header = readHeader(view, headerBase)
    assert.equal(header.inputPtr, inputPtr)
    assert.equal(ABI_HEADER_BYTES, 128)
    assert.equal(INPUT_BYTES, 128)

    const startSeconds = Math.floor(Date.now() / 1000)
    writeInput(view, inputPtr, {
      width: 1280,
      height: 720,
      dpr: 2,
      flags: 5,
      keysLo: 3,
      keysHi: 1,
      keysPressedLo: 1,
      keysPressedHi: 0,
      mouseDx: 4.5,
      mouseDy: -2.25,
      mouseX: 100,
      mouseY: 200,
      wheelY: 1,
      mouseButtons: 1,
      touchMoveX: 0.5,
      touchMoveY: -0.5,
      netRole: 1,
      netPeerId: 0,
      netPeerCount: 2,
      netConnected: 1,
      timeMs: 1234.5,
    })
    assert.equal(view.getUint32(inputPtr, true), 1280)
    assert.equal(view.getFloat64(inputPtr + 80, true), 1234.5)
    assert.equal(view.getUint32(inputPtr + 12, true), 5 | INPUT_UNIX_SECONDS)
    const seconds = view.getUint32(inputPtr + 88, true)
    assert(seconds >= startSeconds && seconds <= Math.floor(Date.now() / 1000))

    // Scene
    view.setFloat32(scenePtr + 0, 1, true)
    view.setFloat32(scenePtr + 64, 10, true)
    view.setUint32(scenePtr + 100, 0xffcc8844, true)
    const scene = readScene(view, scenePtr)
    assert.equal(scene.cameraPos[0], 10)
    assert.equal(scene.skyTop, 0xffcc8844)

    // Mesh ops (upload + delete)
    view.setUint16(meshOpsPtr + 0, MESH_OP_UPLOAD, true)
    view.setUint16(meshOpsPtr + 2, 1, true)
    view.setUint32(meshOpsPtr + 4, 42, true)
    view.setUint32(meshOpsPtr + 8, 0, true)
    view.setUint32(meshOpsPtr + 12, vertexPtr, true)
    view.setUint32(meshOpsPtr + 16, 3, true)
    view.setUint32(meshOpsPtr + 20, 0, true)
    view.setUint32(meshOpsPtr + 24, 0, true)
    view.setUint16(meshOpsPtr + 28, MESH_OP_DELETE, true)
    view.setUint32(meshOpsPtr + 32, 99, true)
    const transfer: Transferable[] = []
    const meshOps = readMeshOps(view, bytes, meshOpsPtr, 36, transfer)
    assert.equal(meshOps.length, 2)
    assert.equal(meshOps[0].op, MESH_OP_UPLOAD)
    if (meshOps[0].op === MESH_OP_UPLOAD) {
      assert.equal(meshOps[0].vertices.byteLength, 3 * VERTEX_BYTES)
    }
    assert.equal(meshOps[1].op, MESH_OP_DELETE)

    // Texture op
    view.setUint16(texOpsPtr + 0, TEX_OP_UPLOAD, true)
    view.setUint16(texOpsPtr + 2, 1, true)
    view.setUint16(texOpsPtr + 4, 2, true)
    view.setUint16(texOpsPtr + 6, 2, true)
    view.setUint32(texOpsPtr + 8, 1, true)
    view.setUint32(texOpsPtr + 12, rgbaPtr, true)
    const texOps = readTexOps(view, bytes, texOpsPtr, 16, transfer)
    assert.equal(texOps.length, 1)
    assert.equal(texOps[0].rgba.byteLength, 16)

    // HUD ops
    const label = new TextEncoder().encode('Hello')
    bytes.set(label, textPtr)
    view.setUint16(hudPtr + 0, HUD_RECT, true)
    view.setFloat32(hudPtr + 4, 10, true)
    view.setFloat32(hudPtr + 8, 20, true)
    view.setFloat32(hudPtr + 12, 30, true)
    view.setFloat32(hudPtr + 16, 40, true)
    view.setUint32(hudPtr + 20, 0xffffffff, true)
    view.setUint16(hudPtr + 24, HUD_TEXT, true)
    view.setUint8(hudPtr + 26, 1)
    view.setUint8(hudPtr + 27, 2)
    view.setFloat32(hudPtr + 28, 100, true)
    view.setFloat32(hudPtr + 32, 50, true)
    view.setFloat32(hudPtr + 36, 16, true)
    view.setUint32(hudPtr + 40, 0xffffffff, true)
    view.setUint32(hudPtr + 44, textPtr, true)
    view.setUint32(hudPtr + 48, label.length, true)
    const hudOps = readHudOps(view, bytes, hudPtr, 52)
    assert.equal(hudOps.length, 2)
    assert.equal(hudOps[1].op, HUD_TEXT)
    if (hudOps[1].op === HUD_TEXT) assert.equal(hudOps[1].text, 'Hello')

    // Audio
    view.setUint16(audioPtr, 4, true)
    view.setFloat32(audioPtr + 4, 440, true)
    view.setFloat32(audioPtr + 8, 60, true)
    view.setFloat32(audioPtr + 12, 0.5, true)
    const cues = readAudioCues(view, audioPtr, 1)
    assert.equal(cues[0].freq, 440)

    // Network inbox & outbox
    writeNetIn(view, bytes, headerBase, netInPtr, 4096, [
      { peerId: 3, kind: NET_DATA, payload: new Uint8Array([9, 8, 7]) },
    ])
    assert.equal(view.getUint32(headerBase + 64, true), 12)
    view.setUint16(netOutPtr + 0, 0xffff, true)
    view.setUint8(netOutPtr + 2, 1)
    view.setUint8(netOutPtr + 3, 2)
    view.setUint16(netOutPtr + 4, 5, true)
    bytes.set([1, 2, 3, 4, 5], netOutPtr + 8)
    const netOut = readNetOut(view, bytes, netOutPtr, 16, 4096)
    assert.equal(netOut.length, 1)
    assert.equal(netOut[0].reliable, true)
    assert.deepEqual(Array.from(netOut[0].payload), [1, 2, 3, 4, 5])
  })
})

describe('wasm-v1 P2P join links and reliable fragmentation', () => {
  it('parses and formats FIPS join hashes without endpoints and rejects legacy local tabs links', () => {
    assert.equal(parseJoin('#join=local.0123456789abcdef01234567'), undefined)
    const peer = '02' + 'a'.repeat(64)
    const secret = 'b'.repeat(48)
    const fipsHash = formatJoin({ kind: 'fips', peer, secret })
    assert.match(fipsHash, /^#join=[A-Za-z0-9_-]{76}$/)
    assert.deepEqual(parseJoin(fipsHash), { kind: 'fips', peer, secret })
    assert.equal(parseJoin(`#join=${peer}.${secret}`), undefined)
    assert.equal(parseJoin('#join=wss://evil.example/room'), undefined)
  })

  it('roundtrips real @fips/core generated compressed public keys through formatJoin/parseJoin', async () => {
    for (let i = 0; i < 6; i++) {
      const id = await generateIdentity()
      const peerFull = toHex(id.publicKey)
      assert.equal(peerFull.length, 66)
      assert.equal(toHex(id.xOnlyPubkey), peerFull.slice(2))
      const secret = 'c'.repeat(48)
      const parsed = parseJoin(formatJoin({ kind: 'fips', peer: peerFull, secret }))
      assert.deepEqual(parsed, { kind: 'fips', peer: peerFull, secret })
    }
  })

  it('fragments, reassembles, and ACKs multi-kilobyte reliable chunks', () => {
    const sender = new ReliableCodec()
    const receiver = new ReliableCodec()
    const tag = roomTag('deadbeefcafebabe0123456789abcdef')
    const big = new Uint8Array(3500)
    for (let i = 0; i < big.length; i++) big[i] = (i * 37) & 0xff

    const packets = sender.encode(tag, 'peer1', 2, big, 1000)
    assert.ok(packets.length >= 4)

    // Deliver out of order and verify exact reassembly + ACK clearing.
    const order = [packets[2], packets[0], packets[3], packets[1]]
    let done: Uint8Array | undefined
    for (const pkt of order) {
      const res = receiver.onFrag(tag, 'host', pkt.subarray(17), 1010)
      assert.ok(res)
      sender.onAck('peer1', res.ack.subarray(17))
      if (res.completed) done = res.completed.payload
    }
    assert.ok(done)
    assert.deepEqual(done, big)

    // No retransmits should fire after all ACKs received.
    let resent = 0
    sender.pollRetransmits(2000, () => resent++)
    assert.equal(resent, 0)
  })
})

describe('wasm-v1 unified Hashtree storage (local + Blossom fallback)', () => {
  it('stores CHK-encrypted saves in Hashtree, pushes to remote store, and restores via fallback', async () => {
    const localStore = new MemoryStore()
    const remoteStore = new MemoryStore()
    const storage = new HashtreeSaveStorage(localStore)
    const raw = new Uint8Array(12_345)
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 131 + 7) & 0xff

    const saved = await storage.save('pkg:pub/classic', raw, 'pub1')
    assert.ok(saved.nhash.startsWith('nhash1'))
    assert.equal(parseSaveHash(formatSaveHash(saved.nhash)), saved.nhash)
    assert.equal(parseSaveHash('#save=https://evil.example'), undefined)
    assert.notEqual(saveRootKey('pkg:a/b', 'pub1'), saveRootKey('pkg:a/b'))

    // Local Hashtree read matches exact bytes.
    const localRead = await storage.loadLocal('pkg:pub/classic', 'pub1')
    assert.ok(localRead)
    assert.deepEqual(localRead.bytes, raw)

    // Push encrypted blocks to remote adapter (simulating Blossom) and read from a fresh device.
    await new HashTree({ store: localStore }).push(saved.cid, remoteStore)
    const freshDevice = new HashtreeSaveStorage(new MemoryStore())
    const restored = await freshDevice.readByHash(saved.nhash, remoteStore)
    assert.ok(restored)
    assert.deepEqual(restored, raw)
  })
})

describe('store catalog Haps discovery merge, artwork and trust ranking', () => {
  it('validates content-addressed listing artwork and parses title/icon/images from kind 32267', () => {
    const icon = `https://cdn.iris.to/${'aa'.repeat(32)}.png`
    const shot1 = `https://cdn.iris.to/${'bb'.repeat(32)}.png`
    const shot2 = `https://cdn.zapstore.dev/${'cc'.repeat(32)}.webp`
    assert.equal(isListingImage(icon), true)
    assert.equal(isListingImage(shot2), true)
    assert.equal(isListingImage('https://evil.example/tracker.png'), false)
    assert.equal(isListingImage('https://cdn.iris.to/not-a-hash.png'), false)

    const sk = generateSecretKey()
    const event = finalizeEvent(
      {
        kind: 32267,
        created_at: 1700000000,
        tags: [
          ['d', 'iris-classic'],
          ['name', 'Iris Classic'],
          ['t', 'haps'],
          ['t', 'iris-game'],
          ['haps_head', '1'],
          ['icon', icon],
          ['image', shot1],
          ['image', shot1], // duplicate
          ['image', 'https://evil.example/a.png'], // rejected
          ['image', shot2],
        ],
        content: JSON.stringify({
          schema: 'haps.package-head.v1',
          payload: 'htree://nhash1qqstestpayload',
          description: 'Classic voxel sandbox.',
          card: '0'.repeat(64),
          releases: [{ id: '1'.repeat(64), cid: '2'.repeat(64), version: '0.1.0', target: 'iris-game-v1' }],
        }),
      },
      sk,
    )
    const [parsed] = selectGames([event])
    assert.equal(parsed.title, 'Iris Classic')
    assert.equal(parsed.icon, icon)
    assert.deepEqual(parsed.images, [shot1, shot2])

    const many = Array.from({ length: 20 }, (_, i) => `https://cdn.iris.to/${i.toString(16).padStart(64, '0')}.png`)
    const full = { ...event, tags: [...event.tags.filter((t) => t[0] !== 'image'), ...many.map((url) => ['image', url])] }
    const [gallery] = selectGames([finalizeEvent({ kind: full.kind, created_at: full.created_at, tags: full.tags, content: full.content }, sk)])
    assert.deepEqual(gallery.images, many.slice(0, 16))
  })

  it('deduplicates packages, carries artwork, and ranks in-network publishers before unknown and muted', () => {
    assert.equal(formatGameTitle('iris-voxel-survival'), 'Iris Voxel Survival')
    const shelfAuthor = 'a'.repeat(64)
    const friendAuthor = 'b'.repeat(64)
    const strangerAuthor = 'c'.repeat(64)
    const mutedAuthor = 'd'.repeat(64)
    const bundled: StoreGame[] = [
      {
        key: `${shelfAuthor}/pond-hop`,
        packageName: 'pond-hop',
        name: 'Pond Hop',
        url: './?game=pond',
        author: shelfAuthor,
        publisher: 'Iris Games',
        images: [],
        genre: 'Arcade',
        mode: 'Single player',
        description: 'Hop',
      },
    ]
    const icon = `https://cdn.iris.to/${'11'.repeat(32)}.png`
    const shot = `https://cdn.iris.to/${'22'.repeat(32)}.png`
    const makeListing = (author: string, name: string, updatedAt: number, withArt = false) => ({
      author,
      name,
      version: '0.1.0',
      description: 'Voxel sandbox multiplayer',
      icon: withArt ? icon : undefined,
      images: withArt ? [shot] : [],
      payload: 'htree://nhash1test',
      release: { version: '0.1.0', id: '0'.repeat(64), cid: '0'.repeat(64), target: 'iris-game-v1' },
      updatedAt,
    })
    const merged = mergeStoreGames(
      bundled,
      [
        makeListing(shelfAuthor, 'pond-hop', 500, true), // deduplicated with bundled
        makeListing(mutedAuthor, 'spam-game', 900),
        makeListing(strangerAuthor, 'stranger-craft', 800),
        makeListing(friendAuthor, 'friend-blocks', 400),
        makeListing(shelfAuthor, 'iris-classic', 700, true),
      ],
      shelfAuthor,
      (author) => {
        const base = emptyRelationship(author, 'e'.repeat(64), false)
        if (author === friendAuthor) return { ...base, follows: true, distance: 1 }
        if (author === mutedAuthor) return { ...base, muted: true }
        return base
      },
    )
    assert.deepEqual(
      merged.map((g) => g.packageName),
      ['pond-hop', 'iris-classic', 'friend-blocks', 'stranger-craft', 'spam-game'],
    )
    assert.deepEqual(merged[0].images, [shot])
    assert.equal(merged[1].cover, icon)
    assert.equal(merged[1].hero, shot)
    assert.deepEqual(merged[1].images, [shot])
  })
})

describe('open multiplayer sessions and nostr-social-graph access control', () => {
  it('evaluates follows, friends-of-friends, muted, and overmuted access correctly', async () => {
    const hostSk = generateSecretKey()
    const hostPk = getPublicKey(hostSk)
    const friendSk = generateSecretKey()
    const friendPk = getPublicKey(friendSk)
    const fofSk = generateSecretKey()
    const fofPk = getPublicKey(fofSk)
    const mutedSk = generateSecretKey()
    const mutedPk = getPublicKey(mutedSk)
    const strangerPk = getPublicKey(generateSecretKey())

    const graph = new SocialGraph(hostPk)
    const now = Math.floor(Date.now() / 1000)
    const hostFollows = finalizeEvent(
      {
        kind: 3,
        created_at: now,
        tags: [
          ['p', friendPk],
          ['p', mutedPk],
        ],
        content: '',
      },
      hostSk,
    )
    const hostMutes = finalizeEvent(
      {
        kind: 10000,
        created_at: now,
        tags: [['p', mutedPk]],
        content: '',
      },
      hostSk,
    )
    const friendFollows = finalizeEvent(
      {
        kind: 3,
        created_at: now,
        tags: [['p', fofPk]],
        content: '',
      },
      friendSk,
    )
    graph.handleEvent([hostFollows, hostMutes, friendFollows], true)
    await graph.recalculateFollowDistances(5000, 100000, () => {})

    // Follows-only admits self & direct follow, rejects fof, stranger, muted
    assert.equal(evaluateSessionAccess(graph, hostPk, hostPk, 'follows').allowed, true)
    assert.equal(evaluateSessionAccess(graph, hostPk, friendPk, 'follows').allowed, true)
    assert.equal(evaluateSessionAccess(graph, hostPk, fofPk, 'follows').allowed, false)
    assert.equal(evaluateSessionAccess(graph, hostPk, strangerPk, 'follows').allowed, false)
    assert.equal(evaluateSessionAccess(graph, hostPk, mutedPk, 'follows').allowed, false)

    // Friends-of-friends admits self, direct follow, and 2-hop friend, rejects stranger & muted
    assert.equal(evaluateSessionAccess(graph, hostPk, friendPk, 'fof').allowed, true)
    assert.equal(evaluateSessionAccess(graph, hostPk, fofPk, 'fof').allowed, true)
    assert.equal(evaluateSessionAccess(graph, hostPk, strangerPk, 'fof').allowed, false)
    assert.equal(evaluateSessionAccess(graph, hostPk, mutedPk, 'fof').allowed, false)
  })

  it('enforces cryptographic Nostr challenge-response handshake in SandboxNet', async () => {
    const friendSk = generateSecretKey()
    const friendPk = getPublicKey(friendSk)
    const strangerSk = generateSecretKey()
    const strangerPk = getPublicKey(strangerSk)

    const hub = new Map<string, (from: string, data: Uint8Array) => void>()
    const makeLink = (peerFull: string) => (onPacket: (from: string, data: Uint8Array) => void) => {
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

    const host = new SandboxNet(ROLE_HOST, {
      onStatus() {},
    })
    try {
      const target = await host.host(4242, {
        access: 'follows',
        checkPeer: (pk) =>
          pk === friendPk
            ? { allowed: true }
            : { allowed: false, reason: 'This session is limited to people the host follows.' },
        createLink: makeLink('02' + '1'.repeat(64)),
      })

      // 1. Unsigned guest gets AuthRequiredError
      const anonClient = new SandboxNet(ROLE_CLIENT, { onStatus() {} })
      await assert.rejects(
        () => anonClient.join(target, { createLink: makeLink('02' + '2'.repeat(64)) }),
        (err: unknown) => err instanceof AuthRequiredError && err.access === 'follows',
      )

      // 2. Unfollowed signed guest gets AuthRejectedError and is not admitted
      const strangerClient = new SandboxNet(ROLE_CLIENT, { onStatus() {} })
      await assert.rejects(
        () =>
          strangerClient.join(target, {
            signer: { pubkey: strangerPk, signEvent: (d) => finalizeEvent(d, strangerSk) },
            createLink: makeLink('02' + '3'.repeat(64)),
          }),
        (err: unknown) =>
          err instanceof AuthRejectedError && /people the host follows/i.test(err.message),
      )
      assert.equal(host.peerCount, 0)

      // 3. Followed signed guest proves Nostr identity and is admitted with verified pubkey
      const friendClient = new SandboxNet(ROLE_CLIENT, { onStatus() {} })
      try {
        const joined = await friendClient.join(target, {
          signer: { pubkey: friendPk, signEvent: (d) => finalizeEvent(d, friendSk) },
          createLink: makeLink('02' + '4'.repeat(64)),
        })
        assert.equal(joined.seed, 4242)
        assert.equal(joined.peerId, 1)
        assert.equal(host.peerCount, 1)
        assert.deepEqual(
          host.getConnectedPeers().map(({ peerId, pubkey, isHost }) => ({ peerId, pubkey, isHost })),
          [{ peerId: 1, pubkey: friendPk, isHost: false }],
        )
      } finally {
        friendClient.close()
      }
    } finally {
      host.close()
    }
  })

  it('exchanges verified host/peer Nostr profiles and private mutual-favorite friend requests over SandboxNet', async () => {
    const hostSk = generateSecretKey()
    const hostPk = getPublicKey(hostSk)
    const aliceSk = generateSecretKey()
    const alicePk = getPublicKey(aliceSk)
    const bobSk = generateSecretKey()
    const bobPk = getPublicKey(bobSk)

    const hub = new Map<string, (from: string, data: Uint8Array) => void>()
    const makeLink = (peerFull: string) => (onPacket: (from: string, data: Uint8Array) => void) => {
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

    const hostReqs: string[] = []
    const aliceAccepted: string[] = []
    const bobReqs: string[] = []
    const aliceAcceptedFromBob: string[] = []

    const host = new SandboxNet(ROLE_HOST, {
      onStatus() {},
      onFriendRequest: (pk) => hostReqs.push(pk),
    })
    const alice = new SandboxNet(ROLE_CLIENT, {
      onStatus() {},
      onFriendAccepted: (pk) => {
        if (pk === hostPk) aliceAccepted.push(pk)
        if (pk === bobPk) aliceAcceptedFromBob.push(pk)
      },
    })
    const bob = new SandboxNet(ROLE_CLIENT, {
      onStatus() {},
      onFriendRequest: (pk) => bobReqs.push(pk),
    })

    const waitUntil = async (fn: () => boolean) => {
      for (let i = 0; i < 40; i++) {
        if (fn()) return
        await new Promise((r) => setTimeout(r, 10))
      }
      assert.ok(fn(), 'Timed out waiting for condition')
    }

    const hostSigner = { pubkey: hostPk, signEvent: (d: Parameters<typeof finalizeEvent>[0]) => finalizeEvent(d, hostSk) }
    const aliceSigner = { pubkey: alicePk, signEvent: (d: Parameters<typeof finalizeEvent>[0]) => finalizeEvent(d, aliceSk) }
    const bobSigner = { pubkey: bobPk, signEvent: (d: Parameters<typeof finalizeEvent>[0]) => finalizeEvent(d, bobSk) }

    try {
      const target = await host.host(777, {
        access: 'link',
        signer: hostSigner,
        createLink: makeLink('02' + '1'.repeat(64)),
      })

      await alice.join(target, { signer: aliceSigner, createLink: makeLink('02' + '2'.repeat(64)) })
      await bob.join(target, { signer: bobSigner, createLink: makeLink('02' + '3'.repeat(64)) })

      // Host sees both Alice and Bob; Alice sees Host and Bob; Bob sees Host and Alice.
      await waitUntil(() => host.getConnectedPeers().filter((p) => p.pubkey).length === 2)
      await waitUntil(() => alice.getConnectedPeers().some((p) => p.pubkey === hostPk && p.isHost))
      await waitUntil(() => alice.getConnectedPeers().some((p) => p.pubkey === bobPk && !p.isHost))
      await waitUntil(() => bob.getConnectedPeers().some((p) => p.pubkey === alicePk))

      // Alice sends friend request to Host -> Host receives and accepts -> Alice gets acceptance.
      assert.equal(await alice.sendFriendRequest(hostPk, aliceSigner), true)
      await waitUntil(() => hostReqs.includes(alicePk))
      assert.equal(await host.acceptFriendRequest(alicePk, hostSigner), true)
      await waitUntil(() => aliceAccepted.includes(hostPk))

      // Alice sends friend request to Bob (client-to-client relayed via Host) -> Bob accepts.
      assert.equal(await alice.sendFriendRequest(bobPk, aliceSigner), true)
      await waitUntil(() => bobReqs.includes(alicePk))
      assert.equal(await bob.acceptFriendRequest(alicePk, bobSigner), true)
      await waitUntil(() => aliceAcceptedFromBob.includes(bobPk))

      // When Bob disconnects, Alice's session roster drops Bob cleanly.
      bob.close()
      await waitUntil(() => !alice.getConnectedPeers().some((p) => p.pubkey === bobPk))
    } finally {
      bob.close()
      alice.close()
      host.close()
    }
  })

  it('validates, deduplicates, expires, and trust-ranks open session announcements', () => {
    const now = 1797200000
    const pubSk = generateSecretKey()
    const pubPk = getPublicKey(pubSk)
    const friendSk = generateSecretKey()
    const friendPk = getPublicKey(friendSk)
    const mutedSk = generateSecretKey()
    const mutedPk = getPublicKey(mutedSk)
    const strangerSk = generateSecretKey()
    const strangerPk = getPublicKey(strangerSk)

    const author = pubPk
    const gameKey = `${author}/iris-classic`
    const query = gameQuery({ author, name: 'iris-classic' })
    const peerA = '02' + 'a'.repeat(64)
    const peerB = '03' + 'b'.repeat(64)
    const peerC = '02' + 'c'.repeat(64)
    const secret = 'f'.repeat(48)

    const openFriend = finalizeEvent(
      buildSessionEvent({
        gameKey,
        gameQuery: query,
        title: 'Iris Classic',
        access: 'follows',
        players: 2,
        peer: peerA,
        secret,
        startedAt: now - 30,
        nowSec: now - 10,
      }),
      friendSk,
    )
    const openStranger = finalizeEvent(
      buildSessionEvent({
        gameKey,
        gameQuery: query,
        title: 'Iris Classic',
        access: 'open',
        players: 1,
        peer: peerB,
        secret,
        startedAt: now - 20,
        nowSec: now - 5,
      }),
      strangerSk,
    )
    // Ended tombstone supersedes older open announcement
    const endedOlder = finalizeEvent(
      buildSessionEvent({
        gameKey,
        gameQuery: query,
        title: 'Iris Classic',
        access: 'open',
        players: 1,
        peer: peerC,
        secret,
        startedAt: now - 60,
        nowSec: now - 40,
      }),
      pubSk,
    )
    const endedNewer = finalizeEvent(
      buildSessionEvent({
        gameKey,
        gameQuery: query,
        title: 'Iris Classic',
        access: 'open',
        players: 1,
        peer: peerC,
        secret,
        startedAt: now - 60,
        ended: true,
        nowSec: now - 2,
      }),
      pubSk,
    )
    // Muted host
    const mutedOpen = finalizeEvent(
      buildSessionEvent({
        gameKey,
        gameQuery: query,
        title: 'Iris Classic',
        access: 'open',
        players: 1,
        peer: '02' + 'd'.repeat(64),
        secret,
        startedAt: now - 10,
        nowSec: now - 1,
      }),
      mutedSk,
    )
    // Malicious external game URL rejected
    const badGame = finalizeEvent(
      {
        kind: SESSION_KIND,
        created_at: now - 1,
        tags: [
          ['d', 'iris-game-session:' + '02' + 'e'.repeat(64)],
          ['t', 'iris-game-session'],
          ['status', 'open'],
          ['access', 'open'],
          ['game', 'https://evil.example/?game=bad'],
          ['peer', '02' + 'e'.repeat(64)],
          ['secret', secret],
          ['expiration', String(now + 120)],
        ],
        content: '',
      },
      strangerSk,
    )
    // Legacy NIP-53 kind 30311 and NIP-40 expired events rejected
    const legacy30311 = finalizeEvent(
      {
        ...buildSessionEvent({
          gameKey,
          gameQuery: query,
          title: 'Legacy Live',
          access: 'open',
          players: 1,
          peer: '02' + '9'.repeat(64),
          secret,
          startedAt: now - 10,
          nowSec: now - 1,
        }),
        kind: 30311,
      },
      strangerSk,
    )
    const nip40Expired = finalizeEvent(
      {
        ...buildSessionEvent({
          gameKey,
          gameQuery: query,
          title: 'Expired Session',
          access: 'open',
          players: 1,
          peer: '02' + '8'.repeat(64),
          secret,
          startedAt: now - 10,
          nowSec: now - 5,
        }),
        tags: buildSessionEvent({
          gameKey,
          gameQuery: query,
          title: 'Expired Session',
          access: 'open',
          players: 1,
          peer: '02' + '8'.repeat(64),
          secret,
          startedAt: now - 10,
          nowSec: now - 5,
        }).tags.map((t) => (t[0] === 'expiration' ? ['expiration', String(now)] : t)),
      },
      strangerSk,
    )

    assert.equal(SESSION_KIND, 30078)
    assert.equal(openFriend.kind, 30078)
    assert.deepEqual(
      openFriend.tags.find((t) => t[0] === 'expiration'),
      ['expiration', String(now - 10 + SESSION_EXPIRY_SEC)],
    )
    assert.deepEqual(
      endedNewer.tags.find((t) => t[0] === 'expiration'),
      ['expiration', String(now - 2 + SESSION_ENDED_EXPIRY_SEC)],
    )

    const selected = selectSessions(
      [openFriend, openStranger, endedOlder, endedNewer, mutedOpen, badGame, legacy30311, nip40Expired],
      now,
      gameKey,
    )
    assert.equal(selected.length, 3)
    assert.ok(
      selected.every(
        (s) => s.joinUrl.startsWith('/npub1') && s.joinUrl.includes('/play#join='),
      ),
    )

    const ranked = rankOpenSessions(selected, (pk) => {
      const base = emptyRelationship(pk, pubPk, false)
      if (pk === friendPk) return { ...base, follows: true, distance: 1 }
      if (pk === mutedPk) return { ...base, muted: true }
      return base
    })
    assert.deepEqual(
      ranked.map((s) => s.host),
      [friendPk, strangerPk],
    )
  })

  it('sorts open sessions by social graph distance, mutual friends, favorites, and signed vs anonymous hosts', async () => {
    const now = 1797200500
    const viewerSk = generateSecretKey()
    const viewerPk = getPublicKey(viewerSk)
    const favFollowSk = generateSecretKey()
    const favFollowPk = getPublicKey(favFollowSk)
    const favPrivateSk = generateSecretKey()
    const favPrivatePk = getPublicKey(favPrivateSk)
    const followStrongSk = generateSecretKey()
    const followStrongPk = getPublicKey(followStrongSk)
    const followPlainSk = generateSecretKey()
    const followPlainPk = getPublicKey(followPlainSk)
    const fofStrongSk = generateSecretKey()
    const fofStrongPk = getPublicKey(fofStrongSk)
    const fofWeakSk = generateSecretKey()
    const fofWeakPk = getPublicKey(fofWeakSk)
    const hop3Sk = generateSecretKey()
    const hop3Pk = getPublicKey(hop3Sk)
    const hop4Sk = generateSecretKey()
    const hop4Pk = getPublicKey(hop4Sk)
    const hop5Sk = generateSecretKey()
    const hop5Pk = getPublicKey(hop5Sk)
    const strangerSk = generateSecretKey()
    const anonSk = generateSecretKey()
    const mutedSk = generateSecretKey()
    const mutedPk = getPublicKey(mutedSk)
    const overmutedSk = generateSecretKey()
    const overmutedPk = getPublicKey(overmutedSk)

    const graph = new SocialGraph(viewerPk)
    graph.setPprMinRankRatio(0)
    graph.handleEvent(
      [
        finalizeEvent(
          {
            kind: 3,
            created_at: now - 100,
            tags: [
              ['p', favFollowPk],
              ['p', followStrongPk],
              ['p', followPlainPk],
            ],
            content: '',
          },
          viewerSk,
        ),
        finalizeEvent({ kind: 10000, created_at: now - 100, tags: [['p', mutedPk]], content: '' }, viewerSk),
        finalizeEvent(
          {
            kind: 3,
            created_at: now - 100,
            tags: [
              ['p', followStrongPk],
              ['p', fofStrongPk],
              ['p', fofWeakPk],
            ],
            content: '',
          },
          favFollowSk,
        ),
        finalizeEvent(
          {
            kind: 3,
            created_at: now - 100,
            tags: [['p', fofStrongPk]],
            content: '',
          },
          followStrongSk,
        ),
        finalizeEvent(
          {
            kind: 3,
            created_at: now - 100,
            tags: [
              ['p', followStrongPk],
              ['p', fofStrongPk],
            ],
            content: '',
          },
          followPlainSk,
        ),
        finalizeEvent({ kind: 3, created_at: now - 100, tags: [['p', hop3Pk]], content: '' }, fofWeakSk),
        finalizeEvent({ kind: 3, created_at: now - 100, tags: [['p', hop4Pk]], content: '' }, hop3Sk),
        finalizeEvent({ kind: 3, created_at: now - 100, tags: [['p', hop5Pk]], content: '' }, hop4Sk),
        finalizeEvent({ kind: 10000, created_at: now - 100, tags: [['p', overmutedPk]], content: '' }, favFollowSk),
        finalizeEvent({ kind: 10000, created_at: now - 100, tags: [['p', overmutedPk]], content: '' }, followStrongSk),
        finalizeEvent({ kind: 10000, created_at: now - 100, tags: [['p', overmutedPk]], content: '' }, followPlainSk),
      ],
      true,
    )
    await graph.recalculateFollowDistances(5000, 100000, () => {})

    const gameKey = `${viewerPk}/iris-classic`
    const query = gameQuery({ author: viewerPk, name: 'iris-classic' })
    const secret = 'a'.repeat(48)
    let peerIdx = 1
    const makeSession = (sk: Uint8Array, title: string, nowSec: number, anonymous = false) =>
      finalizeEvent(
        buildSessionEvent({
          gameKey,
          gameQuery: query,
          title,
          access: 'open',
          players: 1,
          peer: '02' + (peerIdx++).toString(16).padStart(64, '0'),
          secret,
          startedAt: nowSec,
          nowSec,
          anonymous,
        }),
        sk,
      )

    // Intentionally give weaker social-graph hosts newer timestamps so sorting must come from the graph.
    const events = [
      makeSession(anonSk, 'Anon Newest', now - 1, true),
      makeSession(strangerSk, 'Signed Stranger', now - 2),
      makeSession(mutedSk, 'Muted Host', now - 3),
      makeSession(overmutedSk, 'Overmuted Host', now - 4),
      makeSession(hop5Sk, 'Hop 5', now - 5),
      makeSession(hop4Sk, 'Hop 4', now - 6),
      makeSession(hop3Sk, 'Hop 3', now - 7),
      makeSession(fofWeakSk, 'FoF 1 Friend', now - 8),
      makeSession(fofStrongSk, 'FoF 3 Friends', now - 9),
      makeSession(followPlainSk, 'Follow Plain', now - 10),
      makeSession(followStrongSk, 'Follow Mutual', now - 11),
      makeSession(favPrivateSk, 'Private Favorite', now - 12),
      makeSession(favFollowSk, 'Favorite Follow', now - 13),
      makeSession(viewerSk, 'Self Session', now - 14),
    ]
    const selected = selectSessions(events, now, gameKey)
    const favorites = new Set([favFollowPk, favPrivatePk, mutedPk])
    const ranked = rankOpenSessions(
      selected,
      (pk) => computeRelationship(graph, pk, viewerPk, viewerPk),
      { isFavorite: (pk) => favorites.has(pk) },
    )
    assert.deepEqual(
      ranked.map((s) => s.title),
      [
        'Self Session',
        'Favorite Follow',
        'Private Favorite',
        'Follow Mutual',
        'Follow Plain',
        'FoF 3 Friends',
        'FoF 1 Friend',
        'Hop 3',
        'Hop 4',
        'Hop 5',
        'Signed Stranger',
        'Anon Newest',
      ],
    )

    // Public-graph browsing (signed out): active discovery root (distance 0) ranks ahead of distance 1..N and randos.
    const pubGraph = new SocialGraph(PUBLIC_SOCIAL_ROOT)
    pubGraph.setPprMinRankRatio(0)
    pubGraph.addFollower(PUBLIC_SOCIAL_ROOT, followPlainPk)
    pubGraph.addFollower(followPlainPk, fofWeakPk)
    pubGraph.addFollower(fofWeakPk, hop3Pk)
    await pubGraph.recalculateFollowDistances(5000, 100000, () => {})

    const rootSession: OpenSession = {
      ...selected[0],
      id: `${PUBLIC_SOCIAL_ROOT}:root`,
      host: PUBLIC_SOCIAL_ROOT,
      anonymous: false,
      title: 'Public Root',
      updatedAt: now - 30,
    }
    const pubRanked = rankOpenSessions(
      [
        ...selected.filter((s) =>
          ['Anon Newest', 'Signed Stranger', 'Hop 3', 'FoF 1 Friend', 'Follow Plain'].includes(s.title),
        ),
        rootSession,
      ],
      (pk) => computeRelationship(pubGraph, pk, null, PUBLIC_SOCIAL_ROOT),
    )
    assert.deepEqual(
      pubRanked.map((s) => s.title),
      ['Public Root', 'Follow Plain', 'FoF 1 Friend', 'Hop 3', 'Signed Stranger', 'Anon Newest'],
    )
  })

  it('streams live open sessions, replaces with ended tombstones without resurrection, and prunes expired sessions', async () => {
    assert.equal(SESSION_PRUNE_MS, 15_000)

    const hostSk = generateSecretKey()
    const hostPk = getPublicKey(hostSk)
    const gameKey = `${hostPk}/iris-classic`
    const query = gameQuery({ author: hostPk, name: 'iris-classic' })
    const peerA = '02' + 'a'.repeat(64)
    const peerB = '03' + 'b'.repeat(64)
    const secret = 'e'.repeat(48)
    let fakeNowSec = Math.floor(Date.now() / 1000)

    const openA = finalizeEvent(
      buildSessionEvent({
        gameKey,
        gameQuery: query,
        title: 'Live Alpha',
        access: 'open',
        players: 1,
        peer: peerA,
        secret,
        startedAt: fakeNowSec - 10,
        nowSec: fakeNowSec,
      }),
      hostSk,
    )
    const endedA = finalizeEvent(
      buildSessionEvent({
        gameKey,
        gameQuery: query,
        title: 'Live Alpha',
        access: 'open',
        players: 1,
        peer: peerA,
        secret,
        startedAt: fakeNowSec - 10,
        ended: true,
        nowSec: fakeNowSec + 5,
      }),
      hostSk,
    )
    const shortExpiryDraft = buildSessionEvent({
      gameKey,
      gameQuery: query,
      title: 'Short Expiry',
      access: 'open',
      players: 1,
      peer: peerB,
      secret,
      startedAt: fakeNowSec,
      nowSec: fakeNowSec + 6,
    })
    const shortExpiryB = finalizeEvent(
      {
        ...shortExpiryDraft,
        tags: shortExpiryDraft.tags.map((t) =>
          t[0] === 'expiration' ? ['expiration', String(fakeNowSec + 30)] : t,
        ),
      },
      hostSk,
    )

    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    const subs = new Map<WsSocket, string>()
    let closeCount = 0
    wss.on('connection', (ws) => {
      ws.on('close', () => {
        subs.delete(ws)
        closeCount++
      })
      ws.on('message', (raw) => {
        const [type, id] = JSON.parse(String(raw))
        if (type === 'REQ') {
          subs.set(ws, id)
          ws.send(JSON.stringify(['EVENT', id, openA]))
          ws.send(JSON.stringify(['EOSE', id]))
        } else if (type === 'CLOSE') {
          subs.delete(ws)
        }
      })
    })
    await new Promise<void>((resolve) => wss.once('listening', resolve))
    const addr = wss.address()
    assert.ok(addr && typeof addr !== 'string')
    const relayUrl = `ws://127.0.0.1:${addr.port}`

    const updates: Array<{ sessions: OpenSession[]; state: OpenSessionsState }> = []
    const waiters: Array<() => void> = []
    const waitFor = (predicate: () => boolean, timeoutMs = 3000) =>
      new Promise<void>((resolve, reject) => {
        if (predicate()) return resolve()
        const timer = setTimeout(() => reject(new Error('Timed out waiting for live session update')), timeoutMs)
        const check = () => {
          if (!predicate()) return
          clearTimeout(timer)
          resolve()
        }
        waiters.push(check)
      })
    const pushEvent = (ev: typeof openA) => {
      for (const [ws, id] of subs) ws.send(JSON.stringify(['EVENT', id, ev]))
    }

    const sub = subscribeOpenSessions(
      (sessions, state) => {
        updates.push({ sessions, state })
        for (const fn of [...waiters]) fn()
      },
      gameKey,
      { relays: [relayUrl], pruneMs: 30, now: () => fakeNowSec * 1000 },
    )

    try {
      // 1. Initial open session arrives and EOSE clears loading.
      await waitFor(() => updates.some((u) => !u.state.loading && u.sessions.length === 1))
      assert.equal(updates.at(-1)?.sessions[0].title, 'Live Alpha')

      // 2. Live ended event immediately clears the session over the open subscription.
      pushEvent(endedA)
      await waitFor(() => updates.at(-1)?.sessions.length === 0)

      // 3. Replaying the older open event cannot resurrect the ended session.
      const beforeReplay = updates.length
      pushEvent(openA)
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(updates.length, beforeReplay)
      assert.equal(updates.at(-1)?.sessions.length, 0)

      // 4. Live open session with NIP-40 expiration arrives immediately, then expires via prune timer.
      pushEvent(shortExpiryB)
      await waitFor(() => updates.at(-1)?.sessions.length === 1 && updates.at(-1)?.sessions[0].title === 'Short Expiry')
      fakeNowSec += 35
      await waitFor(() => updates.at(-1)?.sessions.length === 0)

      // 5. Session without short NIP-40 expiry still expires past SESSION_TTL_SEC.
      const ttlSession = finalizeEvent(
        buildSessionEvent({
          gameKey,
          gameQuery: query,
          title: 'TTL Session',
          access: 'open',
          players: 1,
          peer: peerA,
          secret,
          startedAt: fakeNowSec,
          nowSec: fakeNowSec,
        }),
        hostSk,
      )
      pushEvent(ttlSession)
      await waitFor(() => updates.at(-1)?.sessions.length === 1 && updates.at(-1)?.sessions[0].title === 'TTL Session')
      fakeNowSec += SESSION_TTL_SEC + 5
      await waitFor(() => updates.at(-1)?.sessions.length === 0)
    } finally {
      sub.close()
      await new Promise((r) => setTimeout(r, 50))
      wss.close()
    }
    assert.ok(closeCount >= 1)
  })
})

describe('shared-secret worlds (SharedChannel, CRDT mesh, and dynamic host failover)', () => {
  it('parses netMode in wasm-v1 manifests and rejects invalid values', () => {
    const meshSpec = parseSandbox(
      JSON.stringify({
        engine: 'wasm-v1',
        title: 'Classic CRDT',
        objective: 'Hostless mesh voxel world.',
        multiplayer: true,
        netMode: 'mesh',
      }),
    )
    assert.equal(meshSpec.netMode, 'mesh')
    const electedSpec = parseSandbox(
      JSON.stringify({
        engine: 'wasm-v1',
        title: 'Survival Auto-Host',
        objective: 'Auto-failover survival world.',
        multiplayer: true,
        netMode: 'elected',
      }),
    )
    assert.equal(electedSpec.netMode, 'elected')
    const defaultSpec = parseSandbox(
      JSON.stringify({ engine: 'wasm-v1', title: 'Legacy', objective: 'Default host mode.' }),
    )
    assert.equal(defaultSpec.netMode, 'host')
    assert.throws(() =>
      parseSandbox(
        JSON.stringify({
          engine: 'wasm-v1',
          title: 'Bad',
          objective: 'Invalid netMode.',
          netMode: 'wss://evil.example',
        }),
      ),
    )
  })

  it('validates #world= hashes and rejects external endpoints and legacy local links', () => {
    const fips = createWorldTarget()
    assert.deepEqual(parseWorldHash(formatWorldHash(fips)), fips)
    assert.equal(parseWorldHash('#world=local.0123456789abcdef01234567'), undefined)
    assert.equal(parseWorldHash('#world=wss://evil.example/room'), undefined)
    assert.equal(parseWorldHash('#world=short'), undefined)
    assert.equal(parseWorldHash('#join=local.0123456789abcdef'), undefined)
    assert.equal(ROLE_MESH, 3)
  })

  it('encrypts SharedChannel presence and checkpoints with NIP-44 and rejects forgeries', async () => {
    const secret = 'ab'.repeat(32)
    const ch = new WorldSharedChannel(secret)
    const chSame = new WorldSharedChannel(secret)
    assert.equal(ch.publicKey, chSame.publicKey)
    assert.equal(ch.seed, chSame.seed)
    assert.deepEqual(ch.fipsTag, chSame.fipsTag)

    const peerFull = '02' + '1'.repeat(64)
    const now = 1797200000
    const ev = ch.createPresenceEvent(
      {
        v: 1,
        t: 'here',
        peer: peerFull,
        mode: 'mesh',
        epoch: 0,
        hosting: false,
        rev: 0,
        sentAt: now * 1000,
      },
      now,
    )
    assert.equal(ev.kind, WORLD_PRESENCE_KIND)
    assert.equal(ev.pubkey, ch.publicKey)
    // Ciphertext and tags must never leak the secret or peer FIPS pubkey to relays.
    assert.ok(!ev.content.includes(peerFull))
    assert.ok(!ev.content.includes(secret))
    assert.ok(!JSON.stringify(ev.tags).includes(peerFull))

    const dec = ch.decryptPresenceEvent(ev, now + 5)
    assert.deepEqual(dec, {
      v: 1,
      t: 'here',
      peer: peerFull,
      mode: 'mesh',
      epoch: 0,
      hosting: false,
      rev: 0,
      sentAt: now * 1000,
    })

    // Reject stale presence (> 90s), wrong secret, and forged pubkeys.
    assert.equal(ch.decryptPresenceEvent(ev, now + 200), undefined)
    const other = new WorldSharedChannel('cd'.repeat(32))
    assert.equal(other.decryptPresenceEvent(ev, now + 5), undefined)
    const forgedSk = generateSecretKey()
    const forged = finalizeEvent(
      { kind: WORLD_PRESENCE_KIND, created_at: now, tags: [['p', ch.publicKey]], content: ev.content },
      forgedSk,
    )
    assert.equal(ch.decryptPresenceEvent(forged, now), undefined)

    // Encrypted checkpoint roundtrip + d-tag binding check.
    const raw = new Uint8Array([73, 67, 76, 86, 2, 0, 1, 2, 3, 4])
    const store = new HashtreeSaveStorage(new MemoryStore())
    const saved = await store.save('test-world', raw)
    const cpPayload = {
      v: 1 as const,
      mode: 'mesh' as const,
      dTag: 'crdt:' + writerTagFromKey('deadbeef'.repeat(4)),
      nhash: saved.nhash,
      size: saved.size,
      rev: 3,
      updatedAt: now,
      inline: bytesToBase64(raw),
    }
    const cpEv = ch.createCheckpointEvent(cpPayload, now)
    assert.equal(cpEv.kind, WORLD_STATE_KIND)
    assert.ok(!cpEv.content.includes(saved.nhash))
    const cpDec = ch.decryptCheckpointEvent(cpEv)
    assert.deepEqual(cpDec, cpPayload)
    assert.deepEqual(base64ToBytes(cpDec!.inline!), raw)

    // Replay into another d-tag fails because inner dTag must match outer d tag.
    const replayed = finalizeEvent(
      { kind: WORLD_STATE_KIND, created_at: now, tags: [['d', 'other-slot'], ['p', ch.publicKey]], content: cpEv.content },
      ch.secretKey,
    )
    assert.equal(ch.decryptCheckpointEvent(replayed), undefined)

    // Writer ID derivation is deterministic and non-zero.
    const wid = writerIdFromKey('0123456789abcdef0123456789abcdef')
    assert.ok(wid > 0 && wid <= 0xffffffff)
    assert.equal(wid, writerIdFromKey('0123456789abcdef0123456789abcdef'))

    // WorldCheckpointStore roundtrips encrypted Hashtree checkpoints in memory without remote sync.
    const worldTarget = createWorldTarget()
    const cpStore = new WorldCheckpointStore(
      worldTarget,
      new WorldSharedChannel(worldTarget.secret),
      'elected',
      false,
    )
    const written = await cpStore.saveCheckpoint(raw, { dTag: 'world-head', rev: 1 })
    assert.equal(written.rev, 1)
    const loaded = await cpStore.loadAll(AbortSignal.timeout(2000))
    assert.equal(loaded.length, 1)
    assert.deepEqual(loaded[0].bytes, raw)
  })

  it('elects hosts deterministically with sticky incumbent, failover, and split-brain healing', () => {
    const peerA = '02' + '1'.repeat(64)
    const peerB = '02' + '5'.repeat(64)
    const peerC = '03' + '9'.repeat(64)

    // 1. Cold start (no active host): lowest peer key wins deterministically regardless of input order.
    assert.equal(
      electHost([
        { peer: peerC, hosting: false, epoch: 0, rev: 0 },
        { peer: peerA, hosting: false, epoch: 0, rev: 0 },
        { peer: peerB, hosting: false, epoch: 0, rev: 0 },
      ]),
      peerA,
    )

    // 2. Sticky incumbent: even when lower-pubkey peerA joins later, active host peerC stays host.
    assert.equal(
      electHost([
        { peer: peerA, hosting: false, epoch: 0, rev: 0 },
        { peer: peerC, hosting: true, epoch: 1, rev: 4 },
        { peer: peerB, hosting: false, epoch: 0, rev: 0 },
      ]),
      peerC,
    )

    // 3. Failover: when active host peerC drops, remaining peers [peerB, peerA] both elect peerA.
    assert.equal(
      electHost([
        { peer: peerB, hosting: false, epoch: 0, rev: 0 },
        { peer: peerA, hosting: false, epoch: 0, rev: 0 },
      ]),
      peerA,
    )

    // 4. Split-brain healing: higher epoch wins; equal epoch -> higher rev wins; equal rev -> lowest peer wins.
    assert.equal(
      electHost([
        { peer: peerA, hosting: true, epoch: 1, rev: 9 },
        { peer: peerC, hosting: true, epoch: 2, rev: 1 },
      ]),
      peerC,
    )
    assert.equal(
      electHost([
        { peer: peerA, hosting: true, epoch: 2, rev: 3 },
        { peer: peerB, hosting: true, epoch: 2, rev: 7 },
      ]),
      peerB,
    )
    assert.equal(
      electHost([
        { peer: peerB, hosting: true, epoch: 2, rev: 7 },
        { peer: peerA, hosting: true, epoch: 2, rev: 7 },
      ]),
      peerA,
    )
  })

  it('accepts .pak sandbox assets and bounded stereo PCM audio streams', () => {
    assert.equal(isSandboxAsset('assets/pak0.pak'), true)
    assert.equal(isSandboxAsset('assets/id1/pak0.pak'), true)
    assert.equal(isSandboxAsset('assets/evil.js'), false)
    const spec = parseSandbox(
      JSON.stringify({
        engine: 'wasm-v1',
        title: 'Iris Quake',
        objective: 'Arena combat',
        multiplayer: true,
        pointerLock: true,
        touchControls: 'fps',
        assets: ['assets/pak0.pak'],
      }),
    )
    assert.deepEqual(spec.assets, ['assets/pak0.pak'])

    const mem = new ArrayBuffer(2048)
    const view = new DataView(mem)
    const bytes = new Uint8Array(mem)
    view.setUint32(0, ABI_MAGIC, true)
    view.setUint32(4, ABI_VERSION, true)
    view.setUint32(8, 256, true) // inputPtr
    view.setUint32(12, 512, true) // scenePtr
    view.setUint32(88, 1024, true) // pcmPtr
    view.setUint32(92, 4, true) // pcmFrames
    view.setUint32(96, 11025, true) // pcmRate
    for (let i = 0; i < 8; i++) view.setInt16(1024 + i * 2, (i - 4) * 1000, true)

    const header = readHeader(view, 0)
    assert.equal(header.pcmPtr, 1024)
    assert.equal(header.pcmFrames, 4)
    assert.equal(header.pcmRate, 11025)
    const transfer: Transferable[] = []
    const res = readPcm(view, bytes, header.pcmPtr, header.pcmFrames, header.pcmRate, transfer)
    assert.equal(res.pcmRate, 11025)
    assert.equal(res.pcm?.byteLength, 16)
    assert.equal(transfer.length, 1)
    assert.deepEqual(Array.from(new Int16Array(res.pcm!)), [-4000, -3000, -2000, -1000, 0, 1000, 2000, 3000])

    assert.throws(() => readPcm(view, bytes, 1024, 99999, 11025, []), /PCM frame count/)
    assert.throws(() => readPcm(view, bytes, 1024, 4, 100, []), /Invalid PCM sample rate/)
  })

  it('reports raw touches only to games that expose a touch buffer', () => {
    const buf = new ArrayBuffer(2048)
    const view = new DataView(buf)
    view.setUint32(0, 0x5741534d, true)
    view.setUint32(4, 1, true)
    view.setUint32(8, 256, true) // inputPtr
    view.setUint32(12, 512, true) // scenePtr
    const input = {
      width: 390, height: 844, dpr: 2, flags: 2 | 4, keysLo: 0, keysHi: 0, keysPressedLo: 0, keysPressedHi: 0,
      mouseDx: 0, mouseDy: 0, mouseX: 0, mouseY: 0, wheelY: 0, mouseButtons: 0, touchMoveX: 0, touchMoveY: 0,
      netRole: 0, netPeerId: 0, netPeerCount: 0, netConnected: 0, timeMs: 0,
      touches: [0, 1, 40.5, 700, 3, 2, 300, 650.25],
    }

    // Older games leave the word zero: nothing is written and the flag stays clear.
    assert.equal(readHeader(view, 0).touchPtr, 0)
    writeInput(view, 256, input)
    writeTouches(view, 256, readHeader(view, 0).touchPtr, input)
    assert.equal(view.getUint32(256 + 12, true) & 65536, 0)

    // Misaligned or out-of-range offsets are ignored instead of trusted.
    view.setUint32(124, 1026, true)
    assert.equal(readHeader(view, 0).touchPtr, 0)
    view.setUint32(124, 2048 - 64, true)
    assert.equal(readHeader(view, 0).touchPtr, 0)

    view.setUint32(124, 1024, true)
    const { touchPtr } = readHeader(view, 0)
    assert.equal(touchPtr, 1024)
    writeInput(view, 256, input)
    writeTouches(view, 256, touchPtr, input)
    assert.equal(view.getUint32(256 + 12, true) & 65536, 65536)
    assert.equal(view.getUint32(1024, true), 2)
    assert.deepEqual(
      [view.getUint16(1028, true), view.getUint16(1030, true), view.getFloat32(1032, true), view.getFloat32(1036, true)],
      [0, 1, 40.5, 700],
    )
    assert.deepEqual(
      [view.getUint16(1040, true), view.getUint16(1042, true), view.getFloat32(1044, true), view.getFloat32(1048, true)],
      [3, 2, 300, 650.25],
    )

    // With no touches the count is cleared, and outside touch mode the buffer is left alone.
    writeInput(view, 256, { ...input, touches: undefined })
    writeTouches(view, 256, touchPtr, { ...input, touches: undefined })
    assert.equal(view.getUint32(1024, true), 0)
    view.setUint32(1024, 7, true)
    writeInput(view, 256, { ...input, flags: 4 })
    writeTouches(view, 256, touchPtr, { ...input, flags: 4 })
    assert.equal(view.getUint32(1024, true), 7)
    assert.equal(view.getUint32(256 + 12, true) & 65536, 0)
  })

  it('admits up to 63 remote peers (64 total), enforces host maxPlayers cap + live updates, and reuses one buffer on unreliable broadcast', async () => {
    assert.equal(MAX_PEERS, 63)
    assert.equal(MAX_MESH_PEERS, 8)
    assert.equal(SESSION_MAX_PLAYERS, 64)

    const handlers = new Map<string, (from: string, data: Uint8Array) => void>()
    const sentFromHost: Uint8Array[] = []
    let captureHostSends = false
    const makeLink = (peerFull: string) => (onPacket: (from: string, data: Uint8Array) => void) => {
      const localAddr = peerFull.slice(2)
      handlers.set(localAddr, onPacket)
      return {
        localAddr,
        peerFull,
        send(dstAddr: string, data: Uint8Array) {
          if (captureHostSends && localAddr === '0'.repeat(64)) sentFromHost.push(data)
          queueMicrotask(() => handlers.get(dstAddr)?.(localAddr, data))
        },
        close() {
          handlers.delete(localAddr)
        },
      }
    }

    const host = new SandboxNet(ROLE_HOST, { onStatus() {} })
    const clients: SandboxNet[] = []
    try {
      const target = await host.host(1337, { maxPlayers: 4, createLink: makeLink('02' + '0'.repeat(64)) })
      assert.equal(host.maxPlayers, 4)
      for (let i = 1; i <= 3; i++) {
        const c = new SandboxNet(ROLE_CLIENT, { onStatus() {} })
        clients.push(c)
        const hex = i.toString(16).padStart(64, '0')
        const joined = await c.join(target, { createLink: makeLink('02' + hex) })
        assert.equal(joined.peerId, i)
      }
      assert.equal(host.peerCount, 3)

      // 4th remote (5th player) rejected while cap is 4.
      const blocked = new SandboxNet(ROLE_CLIENT, { onStatus() {} })
      clients.push(blocked)
      await assert.rejects(
        () => blocked.join(target, { createLink: makeLink('02' + (4).toString(16).padStart(64, '0')) }),
        /session is full/i,
      )

      // Host raises cap live to full 64 players; remaining 60 remote peers join cleanly.
      host.setMaxPlayers(64)
      assert.equal(host.maxPlayers, 64)
      for (let i = 4; i <= MAX_PEERS; i++) {
        const c = new SandboxNet(ROLE_CLIENT, { onStatus() {} })
        clients.push(c)
        const hex = i.toString(16).padStart(64, '0')
        const joined = await c.join(target, { createLink: makeLink('02' + hex) })
        assert.equal(joined.peerId, i)
      }
      assert.equal(host.peerCount, MAX_PEERS)

      // 64th remote (65th total player) must be rejected as full.
      const overflow = new SandboxNet(ROLE_CLIENT, { onStatus() {} })
      clients.push(overflow)
      const overflowHex = (MAX_PEERS + 1).toString(16).padStart(64, '0')
      await assert.rejects(
        () => overflow.join(target, { createLink: makeLink('02' + overflowHex) }),
        /session is full/i,
      )

      // Unreliable broadcast wraps once and hands the same buffer to all 63 peers.
      captureHostSends = true
      host.sendOutbox([
        { target: NET_BROADCAST, reliable: false, channel: 0, payload: new Uint8Array([1, 2, 3, 4]) },
      ])
      assert.equal(sentFromHost.length, MAX_PEERS)
      for (const pkt of sentFromHost) {
        assert.equal(pkt, sentFromHost[0])
      }
    } finally {
      for (const c of clients) c.close()
      host.close()
    }
  })

  it('readNetOut handles up to 1024 frames backed by a single shared slab', () => {
    const count = 400
    const frameBytes = 12 // 8-byte header + 4-byte payload
    const mem = new ArrayBuffer(count * frameBytes + 64)
    const view = new DataView(mem)
    const bytes = new Uint8Array(mem)
    for (let i = 0; i < count; i++) {
      const off = i * frameBytes
      view.setUint16(off + 0, i + 1, true)
      view.setUint8(off + 2, 0)
      view.setUint8(off + 3, 0)
      view.setUint16(off + 4, 4, true)
      view.setUint32(off + 8, i, true)
    }
    const frames = readNetOut(view, bytes, 0, count * frameBytes, count * frameBytes)
    assert.equal(frames.length, count)
    const sharedBuf = frames[0].payload.buffer
    for (let i = 0; i < count; i++) {
      assert.equal(frames[i].target, i + 1)
      assert.equal(frames[i].payload.buffer, sharedBuf)
      assert.equal(new DataView(frames[i].payload.buffer, frames[i].payload.byteOffset, 4).getUint32(0, true), i)
    }

    // Exceeding MAX_NET_OUT_FRAMES still throws.
    const tooMany = MAX_NET_OUT_FRAMES + 1
    const bigMem = new ArrayBuffer(tooMany * 8)
    const bigView = new DataView(bigMem)
    const bigBytes = new Uint8Array(bigMem)
    assert.throws(
      () => readNetOut(bigView, bigBytes, 0, tooMany * 8, tooMany * 8),
      /Too many outgoing network frames/,
    )
  })

  it('packNetIn and writeNetInSlab match writeNetIn byte-for-byte and clip cleanly at cap', () => {
    const messages = [
      { peerId: 1, kind: NET_JOIN },
      { peerId: 2, kind: NET_DATA, flags: 3, payload: new Uint8Array([0xaa]) },
      { peerId: 3, kind: NET_DATA, flags: 0, payload: new Uint8Array([1, 2, 3]) },
      { peerId: 4, kind: NET_DATA, flags: 7, payload: new Uint8Array(MAX_NET_PACKET + 1) },
      { peerId: 5, kind: NET_DATA, flags: 9, payload: new Uint8Array([10, 20, 30, 40, 50]) },
    ]
    const memA = new ArrayBuffer(1024)
    const memB = new ArrayBuffer(1024)
    const headerBase = 0
    const netInPtr = 128

    writeNetIn(new DataView(memA), new Uint8Array(memA), headerBase, netInPtr, 512, messages)
    const slab = packNetIn(messages, 512)
    assert.ok(slab instanceof ArrayBuffer)
    writeNetInSlab(new DataView(memB), new Uint8Array(memB), headerBase, netInPtr, 512, slab)

    assert.deepEqual(new Uint8Array(memB), new Uint8Array(memA))
    assert.equal(new DataView(memB).getUint32(headerBase + 64, true), 8 + 12 + 12 + 16)

    // When a pre-packed slab exceeds a smaller game netInCap, writeNetInSlab clips at a frame boundary.
    const memClip = new ArrayBuffer(1024)
    writeNetInSlab(new DataView(memClip), new Uint8Array(memClip), headerBase, netInPtr, 24, slab)
    // First two frames are 8 + 12 = 20 bytes; third frame (+12 = 32) must not be partially copied.
    assert.equal(new DataView(memClip).getUint32(headerBase + 64, true), 20)
    assert.deepEqual(
      new Uint8Array(memClip, netInPtr, 20),
      new Uint8Array(memA, netInPtr, 20),
    )
    assert.equal(new Uint8Array(memClip)[netInPtr + 20], 0)

    // Empty input packs to undefined and zeroes net_in_len.
    assert.equal(packNetIn([]), undefined)
    writeNetInSlab(new DataView(memClip), new Uint8Array(memClip), headerBase, netInPtr, 512, undefined)
    assert.equal(new DataView(memClip).getUint32(headerBase + 64, true), 0)
  })

  it('readNetOutSlab transfers raw ABI frames directly into SandboxNet.sendOutbox', async () => {
    const bus = new Map<string, (from: string, data: Uint8Array) => void>()
    const makeLink = (peerFull: string) => (onPacket: (from: string, data: Uint8Array) => void) => {
      const short = peerFull.slice(2)
      bus.set(short, onPacket)
      return {
        localAddr: short,
        peerFull,
        send(dst: string, data: Uint8Array) {
          bus.get(dst)?.(short, data)
        },
        close() {
          bus.delete(short)
        },
      }
    }
    const hostPeer = '02' + 'aa'.repeat(32)
    const guestPeer = '02' + 'bb'.repeat(32)
    const host = new SandboxNet(ROLE_HOST, { onStatus() {} })
    const guest = new SandboxNet(ROLE_CLIENT, { onStatus() {} })
    try {
      const target = await host.host(42, { createLink: makeLink(hostPeer) })
      await guest.join(target, { createLink: makeLink(guestPeer) })
      host.drainInbox()
      guest.drainInbox()

      // Build two WASM net_out frames: 1 unreliable broadcast (3B) + 1 reliable unicast (5B).
      const mem = new ArrayBuffer(256)
      const view = new DataView(mem)
      const bytes = new Uint8Array(mem)
      // Frame 0: broadcast, unreliable, channel 2, len 3 -> padded to 12 bytes
      view.setUint16(0, NET_BROADCAST, true)
      view.setUint8(2, 0)
      view.setUint8(3, 2)
      view.setUint16(4, 3, true)
      bytes.set([7, 8, 9], 8)
      // Frame 1: peerId 1, reliable, channel 5, len 5 -> padded to 16 bytes
      view.setUint16(12, 1, true)
      view.setUint8(14, 1)
      view.setUint8(15, 5)
      view.setUint16(16, 5, true)
      bytes.set([11, 22, 33, 44, 55], 20)

      const slab = readNetOutSlab(view, bytes, 0, 28, 256)
      assert.ok(slab instanceof ArrayBuffer)
      assert.equal(slab.byteLength, 28)

      const visited: Array<{ target: number; reliable: boolean; channel: number; payload: number[] }> = []
      forEachNetOut(slab, (t, r, c, p) => visited.push({ target: t, reliable: r, channel: c, payload: [...p] }))
      assert.deepEqual(visited, [
        { target: NET_BROADCAST, reliable: false, channel: 2, payload: [7, 8, 9] },
        { target: 1, reliable: true, channel: 5, payload: [11, 22, 33, 44, 55] },
      ])

      host.sendOutbox(slab)
      const received = guest.drainInbox()
      assert.equal(received.length, 2)
      assert.equal(received[0].flags, 2)
      assert.deepEqual([...received[0].payload!], [7, 8, 9])
      assert.equal(received[1].flags, 5)
      assert.deepEqual([...received[1].payload!], [11, 22, 33, 44, 55])

      // Validation errors still throw in readNetOutSlab.
      assert.throws(() => readNetOutSlab(view, bytes, 0, 4, 256), /Truncated network frame/)
      view.setUint16(4, 100, true)
      assert.throws(() => readNetOutSlab(view, bytes, 0, 12, 256), /Invalid network payload length/)
    } finally {
      guest.close()
      host.close()
    }
  })

  it('SandboxRuntime.step transfers a single packed netIn ArrayBuffer with zero frame objects', async () => {
    const posted: Array<{ data: Record<string, unknown>; transfer?: Transferable[] }> = []
    let workerInstance: TestWorker | undefined
    class TestWorker {
      onmessage?: (event: { data: Record<string, unknown> }) => void
      onerror?: () => void
      constructor() {
        workerInstance = this
      }
      postMessage(data: Record<string, unknown>, transfer?: Transferable[]) {
        posted.push({ data, transfer })
      }
      terminate() {}
    }
    const original = Object.getOwnPropertyDescriptor(globalThis, 'Worker')
    Object.defineProperty(globalThis, 'Worker', { configurable: true, value: TestWorker })
    try {
      const wasm = new Uint8Array([
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
        0x01, 0x0c, 0x02, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f, 0x60, 0x01, 0x7d, 0x01, 0x7f,
        0x03, 0x03, 0x02, 0x00, 0x01,
        0x05, 0x04, 0x01, 0x01, 0x01, 0x02,
        0x07, 0x18, 0x03, 0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00,
        0x04, 0x69, 0x6e, 0x69, 0x74, 0x00, 0x00, 0x04, 0x73, 0x74, 0x65, 0x70, 0x00, 0x01,
        0x0a, 0x0b, 0x02, 0x04, 0x00, 0x41, 0x00, 0x0b, 0x04, 0x00, 0x41, 0x00, 0x0b,
      ])
      const runtime = new SandboxRuntime({ frame() {}, stopped() {} })
      const started = runtime.start(wasm, 1, 0)
      workerInstance!.onmessage!({ data: { type: 'ready', netInCap: 16_384 } })
      await started
      assert.equal(runtime.netInCap, 16_384)

      const input = {
        width: 800, height: 600, dpr: 1, flags: 0,
        keysLo: 0, keysHi: 0, keysPressedLo: 0, keysPressedHi: 0,
        mouseDx: 0, mouseDy: 0, mouseX: 0, mouseY: 0, wheelY: 0, mouseButtons: 0,
        touchMoveX: 0, touchMoveY: 0, netRole: 1, netPeerId: 0,
        netPeerCount: 1, netConnected: 1, timeMs: 100,
      }
      const msgs = [
        { peerId: 3, kind: NET_DATA, flags: 1, payload: new Uint8Array([9, 8, 7]) },
        { peerId: 4, kind: NET_JOIN },
      ]
      assert.equal(runtime.step(16, input, msgs), true)
      const stepPost = posted.at(-1)!
      assert.ok(stepPost.data.netIn instanceof ArrayBuffer)
      assert.equal(stepPost.transfer?.length, 1)
      assert.equal(stepPost.transfer![0], stepPost.data.netIn)
      assert.equal((stepPost.data.netIn as ArrayBuffer).byteLength, 20)

      // Complete frame, then step with empty inbox -> zero transfers.
      workerInstance!.onmessage!({
        data: {
          type: 'frame',
          frame: { stepFlags: 0, drawsCount: 0, meshOps: [], texOps: [], hudOps: [], audioCues: [] },
        },
      })
      assert.equal(runtime.step(16, input, []), true)
      const emptyPost = posted.at(-1)!
      assert.equal(emptyPost.data.netIn, undefined)
      assert.deepEqual(emptyPost.transfer, [])

      // Recycled frame buffers deduplicate and ride along on the next step transfer list.
      const texBuf = new ArrayBuffer(64)
      const drawBuf = new ArrayBuffer(80)
      const emptyBuf = new ArrayBuffer(0)
      runtime.recycleBuffers([texBuf, texBuf, emptyBuf, drawBuf])
      workerInstance!.onmessage!({
        data: {
          type: 'frame',
          frame: { stepFlags: 0, drawsCount: 0, meshOps: [], texOps: [], hudOps: [], audioCues: [] },
        },
      })
      assert.equal(runtime.step(16, input, []), true)
      const recycledPost = posted.at(-1)!
      assert.deepEqual(recycledPost.data.recycle, [texBuf, drawBuf])
      assert.deepEqual(recycledPost.transfer, [texBuf, drawBuf])

      // Pooled ABI reads reuse exact-size buffers without reallocating.
      const mem = new ArrayBuffer(512)
      const view = new DataView(mem)
      const bytes = new Uint8Array(mem)
      view.setUint16(0, TEX_OP_UPLOAD, true)
      view.setUint16(2, 1, true)
      view.setUint16(4, 2, true)
      view.setUint16(6, 2, true)
      view.setUint32(8, 1, true)
      view.setUint32(12, 64, true)
      bytes.set([10, 20, 30, 40, 50, 60, 70, 80, 1, 2, 3, 4, 5, 6, 7, 8], 64)
      const exactTex = new ArrayBuffer(16)
      const mismatched = new ArrayBuffer(32)
      const pool: ArrayBuffer[] = [mismatched, exactTex]
      const transfer: Transferable[] = []
      const ops = readTexOps(view, bytes, 0, 16, transfer, pool)
      assert.equal(ops.length, 1)
      assert.equal(ops[0].rgba, exactTex)
      assert.deepEqual(Array.from(new Uint8Array(ops[0].rgba)), [10, 20, 30, 40, 50, 60, 70, 80, 1, 2, 3, 4, 5, 6, 7, 8])
      assert.equal(transfer[0], exactTex)
      assert.deepEqual(pool, [mismatched])
      assert.equal(takePooledBuffer(pool, 32), mismatched)
      assert.equal(pool.length, 0)

      // Capacity-bounded reusable pooling prefers exact match, reuses slightly larger buffers, and avoids huge waste.
      const small = new ArrayBuffer(128)
      const medium = new ArrayBuffer(256)
      const huge = new ArrayBuffer(512 * 1024)
      const reusePool: ArrayBuffer[] = [huge, medium, small]
      assert.equal(takeReusableBuffer(reusePool, 128), small)
      assert.equal(takeReusableBuffer(reusePool, 200), medium)
      const fresh = takeReusableBuffer(reusePool, 1024)
      assert.notEqual(fresh, huge)
      assert.equal(fresh.byteLength, 1024)
      assert.deepEqual(reusePool, [huge])

      // Indexed textures (TEX_NEAREST | TEX_INDEXED) transfer 1024-byte palette + w*h indices and reject mipmaps / non-nearest.
      assert.equal(INPUT_TEX_INDEXED, 128)
      assert.equal(TEX_INDEXED, 8)
      const idxMem = new ArrayBuffer(2048)
      const idxView = new DataView(idxMem)
      const idxBytes = new Uint8Array(idxMem)
      idxView.setUint16(0, TEX_OP_UPLOAD, true)
      idxView.setUint16(2, 1, true)
      idxView.setUint16(4, 3, true)
      idxView.setUint16(6, 2, true)
      idxView.setUint32(8, TEX_NEAREST | TEX_INDEXED, true)
      idxView.setUint32(12, 64, true)
      idxBytes.set([11, 22, 33, 255], 64 + 7 * 4) // palette entry 7
      idxBytes.set([7, 0, 7, 1, 2, 7], 64 + 1024)
      const idxPool = [new ArrayBuffer(1024 + 6)]
      const idxTransfer: Transferable[] = []
      const idxOps = readTexOps(idxView, idxBytes, 0, 16, idxTransfer, idxPool)
      assert.equal(idxOps.length, 1)
      assert.equal(idxOps[0].rgba.byteLength, 1024 + 6)
      assert.equal(idxOps[0].flags, TEX_NEAREST | TEX_INDEXED)
      assert.equal(new Uint8Array(idxOps[0].rgba)[7 * 4 + 1], 22)
      assert.equal(new Uint8Array(idxOps[0].rgba)[1024], 7)
      assert.equal(idxPool.length, 0)
      // Reject TEX_INDEXED without TEX_NEAREST or with TEX_MIPMAP.
      idxView.setUint32(8, TEX_INDEXED, true)
      assert.throws(() => readTexOps(idxView, idxBytes, 0, 16, []), /Invalid texture upload/)
      idxView.setUint32(8, TEX_NEAREST | TEX_MIPMAP | TEX_INDEXED, true)
      assert.throws(() => readTexOps(idxView, idxBytes, 0, 16, []), /Invalid texture upload/)

      runtime.stop()
      assert.equal(runtime.netInCap, 0)
    } finally {
      if (original) Object.defineProperty(globalThis, 'Worker', original)
      else Reflect.deleteProperty(globalThis, 'Worker')
    }
  })

  it('derives mobile shooter touch button labels and keys from game.json controls', () => {
    const doom = resolveShooterTouchButtons([
      { action: 'Use / Open Door', key: 'KeyE' },
      { action: 'Fire Weapon', key: 'KeyF' },
      { action: 'Automap', key: 'Tab' },
      { action: 'Match & Map Menu', key: 'KeyM' },
    ])
    assert.deepEqual(doom, {
      secondaryLabel: 'Use',
      secondaryAria: 'Use / Open Door',
      secondaryKey: 'KeyE',
      mapsLabel: 'Menu',
      mapsAria: 'Match & Map Menu',
      tabLabel: 'Map',
      tabAria: 'Automap',
    })

    const wolfenberg = resolveShooterTouchButtons([
      { action: 'Jump', key: 'Space' },
      { action: 'Fire', key: 'KeyF' },
      { action: 'Map', key: 'KeyM' },
      { action: 'Score', key: 'Tab' },
    ])
    assert.deepEqual(wolfenberg, {
      secondaryLabel: 'Jump',
      secondaryAria: 'Jump',
      secondaryKey: 'Space',
      mapsLabel: 'Map',
      mapsAria: 'Map',
      tabLabel: 'Score',
      tabAria: 'Score',
    })

    const defaultShooter = resolveShooterTouchButtons([{ action: 'Fire', key: 'KeyF' }])
    assert.deepEqual(defaultShooter, {
      secondaryLabel: 'Jump',
      secondaryAria: 'Jump',
      secondaryKey: 'Space',
      mapsLabel: 'Maps',
      mapsAria: 'Maps',
      tabLabel: 'Score',
      tabAria: 'Scoreboard',
    })
  })

  it('SandboxNet.join times out cleanly on an unreachable host and aborts immediately when closed', async () => {
    const deadTarget = {
      kind: 'fips' as const,
      peer: '02' + 'ab'.repeat(32),
      secret: 'cd'.repeat(24),
    }
    const noopLink = () => ({
      localAddr: '11'.repeat(32),
      send() {},
      close() {},
    })

    assert.equal(JOIN_SLOW_MS, 3_000)
    assert.equal(JOIN_TIMEOUT_MS, 60_000)

    // 1. Unreachable host rejects after timeoutMs with a clear status + error.
    const statuses: Array<{ status: string; detail?: string }> = []
    const timedOut = new SandboxNet(ROLE_CLIENT, {
      onStatus(status, detail) {
        statuses.push({ status, detail })
      },
    })
    await assert.rejects(
      () => timedOut.join(deadTarget, { createLink: noopLink, timeoutMs: 80 }),
      /not reachable anymore/i,
    )
    assert.equal(statuses.at(-1)?.status, 'error')
    assert.match(statuses.at(-1)?.detail ?? '', /not reachable anymore/i)

    // 2. Late host reply still succeeds after multiple HELLO retries.
    let helloCount = 0
    let onLatePacket: ((from: string, data: Uint8Array) => void) | undefined
    const lateClient = new SandboxNet(ROLE_CLIENT, { onStatus() {} })
    try {
      const joined = await lateClient.join(deadTarget, {
        timeoutMs: 5_000,
        createLink(onPacket) {
          onLatePacket = onPacket
          return {
            localAddr: '11'.repeat(32),
            send(_dst, data) {
              if (data[16] === TYPE_HELLO) {
                helloCount += 1
                if (helloCount >= 3) {
                  const body = new Uint8Array(6)
                  const view = new DataView(body.buffer)
                  view.setUint16(0, 2, true)
                  view.setInt32(2, 4242, true)
                  onLatePacket?.(deadTarget.peer.slice(2), wrapPacket(roomTag(deadTarget.secret), TYPE_WELCOME, body))
                }
              }
            },
            close() {},
          }
        },
      })
      assert.equal(joined.peerId, 2)
      assert.equal(joined.seed, 4242)
      assert.ok(helloCount >= 3, 'client should keep retrying HELLO until late WELCOME arrives')
    } finally {
      lateClient.close()
    }

    // 3. Closing while connecting aborts immediately without waiting for timeout or emitting error status.
    const abortStatuses: Array<{ status: string; detail?: string }> = []
    const canceled = new SandboxNet(ROLE_CLIENT, {
      onStatus(status, detail) {
        abortStatuses.push({ status, detail })
      },
    })
    const started = performance.now()
    const pending = canceled.join(deadTarget, { createLink: noopLink, timeoutMs: 10_000 })
    setTimeout(() => canceled.close(), 20)
    await assert.rejects(() => pending, (err: unknown) => err instanceof Error && err.name === 'AbortError')
    assert.ok(performance.now() - started < 1000, 'close() must abort pending join immediately')
    assert.equal(abortStatuses.some((s) => s.status === 'error'), false)
  })

  it('SandboxNet measures bidirectional RTT and tracks Direct vs Relay transitions', async () => {
    const hostAddr = 'aa'.repeat(32)
    const clientAddr = 'bb'.repeat(32)
    let hostOnPacket: ((from: string, data: Uint8Array) => void) | undefined
    let clientOnPacket: ((from: string, data: Uint8Array) => void) | undefined
    let hostDirectCb: ((addr: string, direct: boolean) => void) | undefined
    let clientDirectCb: ((addr: string, direct: boolean) => void) | undefined
    let isDirect = false

    const host = new SandboxNet(ROLE_HOST, { onStatus() {} })
    const client = new SandboxNet(ROLE_CLIENT, { onStatus() {} })
    try {
      const target = await host.host(123, {
        createLink(onPacket) {
          hostOnPacket = onPacket
          return {
            localAddr: hostAddr,
            peerFull: '02' + hostAddr,
            isDirect: () => isDirect,
            setDirectListener(cb) {
              hostDirectCb = cb
            },
            send(_dst, data) {
              const copy = new Uint8Array(data)
              setTimeout(() => clientOnPacket?.(hostAddr, copy), 12)
            },
            close() {},
          }
        },
      })
      assert.deepEqual(host.getLinkStats(), {})

      await client.join(target, {
        createLink(onPacket) {
          clientOnPacket = onPacket
          return {
            localAddr: clientAddr,
            isDirect: () => isDirect,
            setDirectListener(cb) {
              clientDirectCb = cb
            },
            send(_dst, data) {
              const copy = new Uint8Array(data)
              setTimeout(() => hostOnPacket?.(clientAddr, copy), 12)
            },
            close() {},
          }
        },
      })

      const deadline = performance.now() + 1000
      while (performance.now() < deadline) {
        if (host.getLinkStats().rttMs !== undefined && client.getLinkStats().rttMs !== undefined) break
        await new Promise((r) => setTimeout(r, 15))
      }

      assert.equal(host.getLinkStats().direct, false)
      assert.equal(client.getLinkStats().direct, false)
      assert.ok((host.getLinkStats().rttMs ?? -1) >= 10)
      assert.ok((client.getLinkStats().rttMs ?? -1) >= 10)
      assert.equal(host.getConnectedPeers()[0]?.direct, false)
      assert.equal(client.getConnectedPeers()[0]?.direct, false)

      // Upgrade to direct WebRTC -> flips both sides immediately to Direct.
      isDirect = true
      hostDirectCb?.(clientAddr, true)
      clientDirectCb?.(hostAddr, true)
      assert.equal(host.getLinkStats().direct, true)
      assert.equal(client.getLinkStats().direct, true)
      assert.equal(host.getConnectedPeers()[0]?.direct, true)
      assert.equal(client.getConnectedPeers()[0]?.direct, true)
    } finally {
      host.close()
      client.close()
    }

    // Stale pong seq is ignored; empty legacy pong still resolves pending probe.
    const tracker = createPingTracker()
    tracker.seq = 2
    tracker.pendingSeq = 2
    tracker.pendingAt = 100
    assert.equal(acceptPongProbe(tracker, encodePingBody(1), 125), false)
    assert.equal(tracker.rttMs, undefined)
    assert.equal(acceptPongProbe(tracker, new Uint8Array(0), 125), true)
    assert.equal(tracker.rttMs, 25)

    assert.deepEqual(summarizeLinkStats([]), {})
    assert.deepEqual(
      summarizeLinkStats([
        { rttMs: 12, direct: true },
        { rttMs: 64, direct: false },
      ]),
      { rttMs: 64, direct: false },
    )
    assert.deepEqual(
      summarizeLinkStats([
        { rttMs: 8, direct: true },
        { rttMs: 19, direct: true },
      ]),
      { rttMs: 19, direct: true },
    )
  })

  it('preserves reliable join/map messages when unreliable snapshots flood the inbox and exposes INPUT_SKIP_RENDER', async () => {
    assert.equal(INPUT_SKIP_RENDER, 256)
    const hostAddr = 'cc'.repeat(32)
    const clientAddr = 'dd'.repeat(32)
    let hostOnPacket: ((from: string, data: Uint8Array) => void) | undefined
    let clientOnPacket: ((from: string, data: Uint8Array) => void) | undefined

    const host = new SandboxNet(ROLE_HOST, { onStatus() {} })
    const client = new SandboxNet(ROLE_CLIENT, { onStatus() {} })
    try {
      const target = await host.host(456, {
        createLink(onPacket) {
          hostOnPacket = onPacket
          return {
            localAddr: hostAddr,
            peerFull: '02' + hostAddr,
            send(_dst, data) {
              const copy = new Uint8Array(data)
              clientOnPacket?.(hostAddr, copy)
            },
            close() {},
          }
        },
      })
      await client.join(target, {
        createLink(onPacket) {
          clientOnPacket = onPacket
          return {
            localAddr: clientAddr,
            peerFull: '02' + clientAddr,
            send(_dst, data) {
              const copy = new Uint8Array(data)
              hostOnPacket?.(clientAddr, copy)
            },
            close() {},
          }
        },
      })

      // Send a reliable map packet (channel 3), then flood >4500 unreliable snapshots (channel 5)
      // before client drains its inbox (simulating slow WASM boot).
      host.sendOutbox([
        { target: 1, reliable: true, channel: 3, payload: Uint8Array.from([0xaa, 0xbb, 0xcc, 0xdd]) },
      ])
      const snap = new Uint8Array(16).fill(0x55)
      for (let i = 0; i < 4500; i++) {
        host.sendOutbox([{ target: 1, reliable: false, channel: 5, payload: snap }])
      }
      // Send a second reliable precache packet (channel 4) after the flood.
      host.sendOutbox([
        { target: 1, reliable: true, channel: 4, payload: Uint8Array.from([0x11, 0x22, 0x33]) },
      ])

      const drained = []
      for (let batch = client.drainInbox(65_536); batch.length > 0; batch = client.drainInbox(65_536)) {
        drained.push(...batch)
      }
      const reliableChannels = drained.filter((m) => m.kind === NET_DATA && (m.flags === 3 || m.flags === 4))
      assert.equal(reliableChannels.length, 2, 'reliable MSG_MAP and MSG_PRECACHES must never be evicted by unreliable bursts')
      assert.equal(reliableChannels[0].flags, 3)
      assert.deepEqual(Array.from(reliableChannels[0].payload ?? []), [0xaa, 0xbb, 0xcc, 0xdd])
      assert.equal(reliableChannels[1].flags, 4)
      assert.deepEqual(Array.from(reliableChannels[1].payload ?? []), [0x11, 0x22, 0x33])
      assert.ok(drained.some((m) => m.kind === NET_JOIN), 'NET_JOIN must remain intact')
    } finally {
      host.close()
      client.close()
    }
  })

  it('handles Firefox AudioContext resume rejection on dispose and keeps backdrop-filter off in-game overlays', async () => {
    const { readFileSync } = await import('node:fs')
    const { SandboxAudio } = await import('../src/sandbox/renderer.ts')

    let unhandled: unknown = null
    const onUnhandled = (err: unknown) => {
      unhandled = err
    }
    process.on('unhandledRejection', onUnhandled)
    const prevAudioContext = (globalThis as Record<string, unknown>).AudioContext
    let rejectResume: ((err: Error) => void) | undefined
    class FakeAudioContext {
      state = 'suspended'
      destination = {}
      createGain() {
        return { gain: { value: 1 }, connect() {}, disconnect() {} }
      }
      resume() {
        return new Promise<void>((_, reject) => {
          rejectResume = reject
        })
      }
      suspend() {
        return Promise.reject(new DOMException('Closed before suspend completed', 'InvalidStateError'))
      }
      close() {
        this.state = 'closed'
        rejectResume?.(new DOMException('Closed before resume completed', 'InvalidStateError'))
        return Promise.resolve()
      }
    }
    ;(globalThis as Record<string, unknown>).AudioContext = FakeAudioContext
    try {
      const audio = new SandboxAudio()
      audio.unlock()
      audio.setEnabled(false)
      audio.dispose()
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(unhandled, null, 'AudioContext resume/suspend/close rejections must be caught')
    } finally {
      process.off('unhandledRejection', onUnhandled)
      ;(globalThis as Record<string, unknown>).AudioContext = prevAudioContext
    }

    for (const rel of ['src/OverlayAlerts.svelte', 'src/sandbox/ActivityMonitor.svelte']) {
      const css = readFileSync(new URL('../' + rel, import.meta.url), 'utf8')
      assert.equal(
        /backdrop-filter\s*:\s*blur\(/i.test(css),
        false,
        `${rel} must not use backdrop-filter: blur() over live WebGL canvases`,
      )
    }
  })
})

describe('local save retention', () => {
  it('shares encrypted chunks across profiles and pins and rejects a stale deletion', async () => {
    const local = new MemoryStore()
    const storage = new HashtreeSaveStorage(local)
    const bytes = new Uint8Array(3 * 1024 * 1024).fill(17)
    const slot = 'pkg:publisher/demo'
    const original = await storage.save(slot, bytes, 'one')
    const [stale] = await storage.listLocal('one')
    assert.ok(local.size > 1)
    await storage.save(slot, bytes, 'two')
    const before = local.size
    await storage.save(slot, bytes, 'one', { pin: true })
    assert.equal(local.size, before)
    const changed = bytes.slice()
    changed[0] = 67
    await storage.save(slot, changed, 'one')
    await assert.rejects(storage.releaseLocal(stale, 'one'))
    const saved = await storage.listLocal('one')
    const pin = saved.find(s => s.root.pinOf)!
    await assert.rejects(storage.releaseLocal(pin, 'two'))
    await storage.releaseLocal(pin, 'one')
    assert.deepEqual((await storage.loadLocal(slot, 'two'))?.bytes, bytes)
    await storage.releaseLocal((await storage.listLocal('two'))[0], 'two')
    assert.equal(await local.has(original.cid.hash), false)
    assert.deepEqual((await storage.loadLocal(slot, 'one'))?.bytes, changed)
    await storage.releaseLocal((await storage.listLocal('one'))[0], 'one')
    assert.equal(local.size, 0)
    // An earlier snapshot may still be uploading while the local save changes.
    assert.deepEqual(await new HashTree({ store: original.staged }).readFile(original.cid), bytes)
  })
})

describe('pcm worklet underrun cushion & dispatch order', () => {
  it('absorbs a 45ms frame hitch without dropping audio and dispatches PCM before renderer.render', async () => {
    const { readFileSync } = await import('node:fs')
    const { runInNewContext } = await import('node:vm')
    const workletSrc = readFileSync(new URL('../public/pcm-worklet.js', import.meta.url), 'utf8')
    let ProcCtor: any
    runInNewContext(workletSrc, {
      AudioWorkletProcessor: class {
        port: any = { onmessage: null, postMessage() {} }
      },
      registerProcessor(_name: string, ctor: any) {
        ProcCtor = ctor
      },
      sampleRate: 48000,
    })
    assert.ok(ProcCtor, 'pcm-worklet.js must register SandboxPcmProcessor')
    const proc = new ProcCtor()
    const makeChunk = (frames: number) => {
      const i16 = new Int16Array(frames * 2)
      for (let i = 0; i < frames; i++) {
        i16[i * 2] = 12000
        i16[i * 2 + 1] = 12000
      }
      return i16.buffer
    }
    const pullQuantum = () => {
      const l = new Float32Array(128)
      const r = new Float32Array(128)
      proc.process([], [[l, r]])
      return Math.min(...l)
    }
    // Feed 4 frames @ 16.67ms (367 samples @ 22.05kHz each = 66.6ms) -> primes cleanly past 52ms.
    for (let f = 0; f < 4; f++) proc.port.onmessage({ data: { buf: makeChunk(367), rate: 22050 } })
    // Simulate a 45ms render hitch (~17 quanta @ 128/48000 = 45.3ms) with zero new PCM packets arriving.
    let minOut = 1
    for (let q = 0; q < 17; q++) {
      const m = pullQuantum()
      if (q >= 1) minOut = Math.min(minOut, m)
    }
    assert.ok(minOut > 0.1, `45ms hitch must not underrun pcm-worklet: minOut=${minOut}`)

    // After an extreme 120ms stall that drains the ring, recovery resumes after ~20ms (2 frames), not 52ms.
    for (let q = 0; q < 45; q++) pullQuantum()
    proc.port.onmessage({ data: { buf: makeChunk(367), rate: 22050 } })
    proc.port.onmessage({ data: { buf: makeChunk(367), rate: 22050 } })
    const recovered = pullQuantum()
    assert.ok(recovered > 0.01, `worklet must recover within ~2 frames after extreme stall: recovered=${recovered}`)

    const svelteSrc = readFileSync(new URL('../src/sandbox/Sandbox.svelte', import.meta.url), 'utf8')
    const playIdx = svelteSrc.indexOf('audio?.playPcm(')
    const renderIdx = svelteSrc.indexOf('renderer?.render(')
    assert.ok(playIdx > 0 && renderIdx > 0 && playIdx < renderIdx, 'Sandbox.svelte must dispatch PCM before renderer.render')
    const skipVisualIdx = svelteSrc.indexOf('skipVisual = audioOnly || hidden || gpuBusy')
    const stepIdx = svelteSrc.indexOf('runtime.step(')
    assert.ok(
      skipVisualIdx > 0 && stepIdx > 0 && skipVisualIdx < stepIdx,
      'Sandbox.svelte must keep stepping audio-only (INPUT_SKIP_RENDER) when WebGPU is backpressured (gpuBusy)',
    )
  })
})

describe('HudLayer sprite filtering', () => {
  it('enables smooth high-quality filtering for linear sprites and keeps TEX_NEAREST pixelated', () => {
    const drawCalls: Array<{ tex: unknown; smooth: boolean; quality: string }> = []
    const stateStack: Array<{ smooth: boolean; quality: string }> = []
    const ctx: any = {
      canvas: { width: 0, height: 0, style: { display: '' } },
      imageSmoothingEnabled: true,
      imageSmoothingQuality: 'low',
      globalAlpha: 1,
      textBaseline: 'top',
      fillStyle: '',
      font: '',
      textAlign: 'left',
      setTransform() {},
      clearRect() {},
      save() {
        stateStack.push({ smooth: this.imageSmoothingEnabled, quality: this.imageSmoothingQuality })
      },
      restore() {
        const s = stateStack.pop()
        if (s) {
          this.imageSmoothingEnabled = s.smooth
          this.imageSmoothingQuality = s.quality
        }
      },
      beginPath() {},
      rect() {},
      clip() {},
      fillRect() {},
      fillText() {},
      drawImage(img: unknown) {
        drawCalls.push({ tex: img, smooth: this.imageSmoothingEnabled, quality: this.imageSmoothingQuality })
      },
    }
    const origDoc = globalThis.document
    const spriteCanvases: any[] = []
    ;(globalThis as any).document = {
      createElement(tag: string) {
        assert.equal(tag, 'canvas')
        const c: any = {
          width: 0,
          height: 0,
          getContext() {
            return {
              createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
              putImageData() {},
            }
          },
        }
        spriteCanvases.push(c)
        return c
      },
    }
    try {
      const hud = new HudLayer({ style: { display: '' }, getContext: () => ctx } as any)
      const px = new Uint8Array(4 * 4 * 4)
      hud.setRaw(28, 4, 4, 0, px, true) // linear (e.g. TEX_SCOPE)
      hud.setRaw(29, 4, 4, TEX_NEAREST, px, true) // nearest pixel art
      hud.setImage(8, { width: 16, height: 16, close() {} } as any) // decoded WebP asset
      const spriteOp = (texId: number): HudCommand => ({
        op: HUD_SPRITE,
        texId,
        x: 0,
        y: 0,
        w: 256,
        h: 256,
        u0: 0,
        v0: 0,
        u1: 1,
        v1: 1,
        rgba: 0xffffffff,
      })
      hud.render(
        [
          { op: HUD_CLIP, x: 0, y: 0, w: 300, h: 300 },
          spriteOp(28),
          spriteOp(29),
          { op: HUD_CLIP, x: 0, y: 0, w: 0, h: 0 },
          spriteOp(28),
          spriteOp(8),
        ],
        300,
        300,
        2,
      )
      assert.equal(drawCalls.length, 4)
      assert.equal(drawCalls[0].smooth, true)
      assert.equal(drawCalls[0].quality, 'high')
      assert.equal(drawCalls[1].smooth, false)
      assert.equal(drawCalls[2].smooth, true)
      assert.equal(drawCalls[2].quality, 'high')
      assert.equal(drawCalls[3].smooth, true)
      assert.equal(drawCalls[3].quality, 'high')
    } finally {
      if (origDoc === undefined) delete (globalThis as any).document
      else (globalThis as any).document = origDoc
    }
  })
})

describe('high-refresh frame pacing and raw pointer input', () => {
  it('tracks refresh intervals and avoids late mid-vsync GPU wakeups that create stub-dt frames', async () => {
    const {
      GPU_BUSY_AUDIO_CADENCE_MS,
      OVERLAP_STEP_MIN_MS,
      canKickGpuStep,
      extractRawPointerDelta,
      requestRawPointerLock,
      updateRafPeriod,
    } = await import('../src/sandbox/frame-pacing.ts')

    assert.ok(GPU_BUSY_AUDIO_CADENCE_MS >= 36 && GPU_BUSY_AUDIO_CADENCE_MS < 50)
    assert.ok(OVERLAP_STEP_MIN_MS >= 4)

    // Converges cleanly to 144 Hz (6.94 ms) while ignoring pause/hitch outliers.
    let period = 1000 / 60
    for (let i = 0; i < 30; i++) period = updateRafPeriod(period, 1000 / 144)
    assert.ok(Math.abs(period - 1000 / 144) < 0.05, `expected ~6.94ms, got ${period}`)
    assert.equal(updateRafPeriod(period, 120), period, 'hitch outlier must not distort smoothed rAF period')
    assert.equal(updateRafPeriod(period, 0.5), period, 'tiny outlier must not distort smoothed rAF period')

    // At 60 Hz (16.67 ms), waking 2 ms after rAF keeps 60 fps, while 11 ms after rAF waits for the upcoming rAF.
    assert.equal(canKickGpuStep(2.0, 1000 / 60), true)
    assert.equal(canKickGpuStep(11.0, 1000 / 60), false)

    // At 144 Hz (6.94 ms), waking 4 ms after rAF (only 2.9 ms left) must wait for rAF instead of causing a 2.9 ms stub step.
    assert.equal(canKickGpuStep(1.5, 1000 / 144), true)
    assert.equal(canKickGpuStep(4.0, 1000 / 144), false)

    // At 240 Hz (4.17 ms), always wait for the next rAF (< 4.2 ms away).
    assert.equal(canKickGpuStep(0.5, 1000 / 240), false)

    // Raw pointer delta extraction sums coalesced samples and falls back to parent event when coalesced deltas are zero.
    assert.deepEqual(
      extractRawPointerDelta({
        movementX: 1,
        movementY: 2,
        getCoalescedEvents: () => [{ movementX: 3, movementY: -1 }, { movementX: 2, movementY: 4 }],
      }),
      { dx: 5, dy: 3 },
    )
    assert.deepEqual(
      extractRawPointerDelta({
        movementX: -6,
        movementY: 2,
        getCoalescedEvents: () => [{ movementX: 0, movementY: 0 }],
      }),
      { dx: -6, dy: 2 },
    )
    assert.deepEqual(extractRawPointerDelta({ movementX: 0, movementY: 0 }), { dx: 0, dy: 0 })

    // Pointer lock prefers unadjustedMovement and falls back cleanly on rejection or synchronous throw.
    const asyncCalls: Array<unknown> = []
    requestRawPointerLock({
      requestPointerLock(opts) {
        asyncCalls.push(opts)
        if (opts?.unadjustedMovement) return Promise.reject(new DOMException('unsupported', 'NotSupportedError'))
        return Promise.resolve()
      },
    })
    await Promise.resolve()
    await Promise.resolve()
    assert.deepEqual(asyncCalls, [{ unadjustedMovement: true }, undefined])

    const syncCalls: Array<unknown> = []
    requestRawPointerLock({
      requestPointerLock(opts) {
        syncCalls.push(opts)
        if (opts?.unadjustedMovement) throw new TypeError('unsupported options')
      },
    })
    assert.deepEqual(syncCalls, [{ unadjustedMovement: true }, undefined])
  })
})
