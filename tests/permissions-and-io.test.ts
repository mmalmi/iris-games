import assert from 'node:assert/strict'
import test from 'node:test'
import { NostrProfiles } from '../src/sandbox/nostr-profiles.ts'
import { sha256 } from '@hashtree/core'
import {
  ABI_HEADER_BYTES,
  ABI_MAGIC,
  ABI_VERSION,
  INPUT_HUD_PEER_TOKENS,
  IO_OP_PKG_LOAD,
  IO_OP_PKG_READ,
  IO_OP_STATUS,
  IO_OP_SOCIAL_GRAPH,
  IO_OP_NOSTR_PROFILES,
  IO_OP_PICK_MODEL,
  IO_OP_UPLOAD_FILE,
  IO_PERM_SOCIAL_GRAPH,
  IO_OP_STORAGE_READ,
  IO_OP_STORAGE_WRITE,
  IO_OP_SETTINGS_READ,
  IO_OP_SETTINGS_WRITE,
  IO_PERM_NETWORKING,
  IO_PERM_STORAGE_READ,
  IO_PERM_STORAGE_WRITE,
  IO_STATUS_DENIED,
  IO_STATUS_INVALID,
  IO_STATUS_NOT_FOUND,
  IO_STATUS_ERROR,
  IO_STATUS_OK,
  IO_STATUS_QUOTA,
  align4,
  packIoIn,
  parseIoOut,
  readHeader,
  readIoOutSlab,
  resolveHudText,
  writeIoInSlab,
} from '../src/sandbox/abi.ts'
import { parseSandbox, sandboxLimits } from '../src/sandbox/spec.ts'
import { readHapsManifest, getLazyAssets } from '../src/haps-files.ts'
import { prepare } from '../src/game-import.ts'
import {
  DEFAULT_GAME_PERMISSIONS,
  PACKAGE_STORAGE_COPY,
  PERMISSION_COPY,
  getGamePermissions,
  migrateLegacyGamePermissions,
  rememberedPermissions,
  resolveGameScopeId,
  listGamePermissions,
  permissionMask,
  removeGamePermissions,
  setGamePermission,
  type PermissionStorage,
} from '../src/sandbox/permissions.ts'
import { npubEncode } from 'nostr-tools/nip19'
import { GameStorageQuotaError, MemoryGameExtraStorage } from '../src/sandbox/game-storage.ts'
import { SandboxHostIo } from '../src/sandbox/host-io.ts'
import { MAX_GAME_SETTINGS, localGameSettings } from '../src/sandbox/game-settings.ts'
import { DEFAULT_GAMES_SETTINGS, readGamesSettings, writeGamesSettings } from '../src/playtime.ts'

function memoryStorage(): PermissionStorage {
  const map = new Map<string, string>()
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  }
}

function encodeIoRequest(reqId: number, op: number, payload: Uint8Array = new Uint8Array(0)): ArrayBuffer {
  const total = align4(12 + payload.byteLength)
  const buf = new ArrayBuffer(total)
  const view = new DataView(buf)
  view.setUint32(0, reqId >>> 0, true)
  view.setUint16(4, op, true)
  view.setUint16(6, 0, true)
  view.setUint32(8, payload.byteLength >>> 0, true)
  new Uint8Array(buf).set(payload, 12)
  return buf
}

function decodeIoIn(slab: ArrayBuffer) {
  const view = new DataView(slab)
  const bytes = new Uint8Array(slab)
  const out: Array<{ reqId: number; status: number; op: number; payload: Uint8Array }> = []
  let off = 0
  while (off + 12 <= slab.byteLength) {
    const reqId = view.getUint32(off + 0, true)
    const status = view.getUint16(off + 4, true)
    const op = view.getUint16(off + 6, true)
    const len = view.getUint32(off + 8, true)
    out.push({ reqId, status, op, payload: bytes.slice(off + 12, off + 12 + len) })
    off += align4(12 + len)
  }
  return out
}

async function flush() {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0))
}

async function waitForIoIn(io: SandboxHostIo, cap: number): Promise<ArrayBuffer> {
  for (let i = 0; i < 40; i++) {
    const out = io.drainIoIn(cap)
    if (out) return out
    await new Promise((r) => setTimeout(r, 5))
  }
  throw Error('Timed out waiting for IO_IN response')
}

test('spec validates lazyAssets disjoint from assets and rejects duplicates/overflow', () => {
  const ok = parseSandbox(
    JSON.stringify({
      engine: 'wasm-v1',
      title: 'Lazy Quest',
      objective: 'Load worlds on demand.',
      assets: ['assets/core.pak'],
      lazyAssets: ['assets/maps/e1m1.pak', 'assets/music/track02.pak'],
    }),
  )
  assert.deepEqual(ok.assets, ['assets/core.pak'])
  assert.deepEqual(ok.lazyAssets, ['assets/maps/e1m1.pak', 'assets/music/track02.pak'])

  assert.throws(() =>
    parseSandbox(
      JSON.stringify({
        engine: 'wasm-v1',
        title: 'Overlap',
        objective: 'Invalid overlap.',
        assets: ['assets/core.pak'],
        lazyAssets: ['assets/core.pak'],
      }),
    ),
  )

  const atLimit = Array.from({ length: sandboxLimits.lazyAssets }, (_, i) => `assets/p${i}.pak`)
  assert.equal(
    parseSandbox(
      JSON.stringify({
        engine: 'wasm-v1',
        title: 'Tiered',
        objective: 'Many lazy tiers.',
        lazyAssets: atLimit,
      }),
    ).lazyAssets.length,
    sandboxLimits.lazyAssets,
  )

  const tooMany = Array.from({ length: sandboxLimits.lazyAssets + 1 }, (_, i) => `assets/p${i}.pak`)
  assert.throws(() =>
    parseSandbox(
      JSON.stringify({
        engine: 'wasm-v1',
        title: 'Too Many',
        objective: 'Invalid count.',
        lazyAssets: tooMany,
      }),
    ),
  )
})

test('readHapsManifest keeps lazyAssets unloaded at launch and supports package-scoped range reads', async () => {
  const enc = new TextEncoder()
  const manifestJson = enc.encode(
    JSON.stringify({
      engine: 'wasm-v1',
      title: 'Lazy Package',
      objective: 'Stream levels from signed package.',
      assets: ['assets/core.pak'],
      lazyAssets: ['assets/level1.pak'],
    }),
  )
  const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
  const coreBytes = enc.encode('CORE-PACK-DATA')
  const lazyBytes = enc.encode('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ')

  const blobs = new Map<string, Uint8Array>()
  const put = async (bytes: Uint8Array) => {
    const hash = await sha256(bytes)
    const hex = Buffer.from(hash).toString('hex')
    blobs.set(hex, bytes)
    return hex
  }

  const hapsManifest = enc.encode(
    JSON.stringify({
      schema: 'haps.files.v1',
      files: [
        { path: 'game.json', cid: await put(manifestJson), size: manifestJson.byteLength, executable: false },
        { path: 'game.wasm', cid: await put(wasmBytes), size: wasmBytes.byteLength, executable: false },
        { path: 'assets/core.pak', cid: await put(coreBytes), size: coreBytes.byteLength, executable: false },
        { path: 'assets/level1.pak', cid: await put(lazyBytes), size: lazyBytes.byteLength, executable: false },
      ],
    }),
  )
  const manifestCid = await put(hapsManifest)
  const lazyHashHex = Buffer.from(await sha256(lazyBytes)).toString('hex')
  const fetched: string[] = []

  const read = async (hash: Uint8Array) => {
    const hex = Buffer.from(hash).toString('hex')
    fetched.push(hex)
    const data = blobs.get(hex)
    if (!data) throw Error('missing block')
    return data
  }

  const files = await readHapsManifest(manifestCid, read, new AbortController().signal)
  assert.equal(files.has('game.json'), true)
  assert.equal(files.has('game.wasm'), true)
  assert.equal(files.has('assets/core.pak'), true)
  assert.equal(files.has('assets/level1.pak'), false)
  assert.equal(fetched.includes(lazyHashHex), false, 'lazy asset must not be fetched at startup')

  const lazy = getLazyAssets(files)
  assert.ok(lazy)
  const entry = lazy.get('assets/level1.pak')!
  assert.equal(entry.size, lazyBytes.byteLength)

  const slice = await entry.read(10, 6)
  assert.equal(new TextDecoder().decode(slice), 'ABCDEF')
  assert.equal(fetched.includes(lazyHashHex), true)

  const prepared = await prepare(files)
  assert.ok(prepared.sandbox.lazyAssets?.has('assets/level1.pak'))
  assert.equal(new TextDecoder().decode(await prepared.sandbox.lazyAssets!.get('assets/level1.pak')!.read()), new TextDecoder().decode(lazyBytes))
})

test('permissions default disabled except socialGraph and storageRead, persist per game, and use zero protocol jargon in copy', () => {
  const storage = memoryStorage()
  assert.deepEqual(getGamePermissions('game-a', storage), DEFAULT_GAME_PERMISSIONS)
  assert.equal(DEFAULT_GAME_PERMISSIONS.socialGraph, true)
  assert.equal(DEFAULT_GAME_PERMISSIONS.storageRead, true)
  assert.equal(
    permissionMask(getGamePermissions('game-a', storage)),
    IO_PERM_STORAGE_READ | IO_PERM_SOCIAL_GRAPH,
  )

  const updated = setGamePermission('game-a', 'storageWrite', true, 'Space Craft', storage)
  assert.equal(updated.networking, false)
  assert.equal(updated.storageRead, true)
  assert.equal(updated.storageWrite, true)
  assert.equal(updated.socialGraph, true)
  assert.equal(permissionMask(updated), IO_PERM_STORAGE_READ | IO_PERM_STORAGE_WRITE | IO_PERM_SOCIAL_GRAPH)

  setGamePermission('game-a', 'networking', true, 'Space Craft', storage)
  assert.equal(
    permissionMask(getGamePermissions('game-a', storage)),
    IO_PERM_NETWORKING | IO_PERM_STORAGE_READ | IO_PERM_STORAGE_WRITE | IO_PERM_SOCIAL_GRAPH,
  )
  setGamePermission('game-a', 'socialGraph', false, 'Space Craft', storage)
  assert.equal(
    permissionMask(getGamePermissions('game-a', storage)),
    IO_PERM_NETWORKING | IO_PERM_STORAGE_READ | IO_PERM_STORAGE_WRITE,
  )
  setGamePermission('game-a', 'storageRead', false, 'Space Craft', storage)
  assert.equal(
    permissionMask(getGamePermissions('game-a', storage)),
    IO_PERM_NETWORKING | IO_PERM_STORAGE_WRITE,
  )
  assert.equal(listGamePermissions(storage).length, 1)
  removeGamePermissions('game-a', storage)
  assert.deepEqual(getGamePermissions('game-a', storage), DEFAULT_GAME_PERMISSIONS)

  const forbidden = /\b(hashtree|fips|nostr|blossom|nhash|wasm|merkle|webrtc|cid)\b/i
  const copyStrings = [
    PACKAGE_STORAGE_COPY.label,
    PACKAGE_STORAGE_COPY.summary,
    PACKAGE_STORAGE_COPY.status,
    ...Object.values(PERMISSION_COPY).flatMap((c) => [
      c.label,
      c.summary,
      c.promptTitle('Quake'),
      c.promptBody('Quake'),
    ]),
  ]
  for (const text of copyStrings) {
    assert.equal(forbidden.test(text), false, `Found tech jargon in player-facing copy: ${text}`)
  }
})

test('sixteen requests are answered at once and the next one fails right away', async () => {
  const ends: Array<() => void> = []
  const waits = () => new Promise<Uint8Array>((resolve) => ends.push(() => resolve(new Uint8Array(4))))
  const io = new SandboxHostIo({
    gameId: 'busy-game',
    eagerAssetCount: 0,
    eagerBytes: 0,
    lazyAssetPaths: ['assets/slow.pak'],
    lazyAssets: new Map([['assets/slow.pak', { size: 4, digest: 'slow', read: waits }]]),
    getPermissions: () => ({ socialGraph: false, networking: false, storageRead: true, storageWrite: false }),
    requestPermission: async () => false,
    deliverAsset: async () => true,
    externalRead: async () => new Uint8Array(),
    extraStorage: new MemoryGameExtraStorage(128),
  })
  const part = new Uint8Array(12)
  new DataView(part.buffer).setUint32(0, 1, true)
  new DataView(part.buffer).setUint32(8, 4, true)
  for (let id = 1; id <= 17; id++) io.handleIoOut(encodeIoRequest(id, IO_OP_PKG_READ, part))
  await flush()
  const refused = decodeIoIn(io.drainIoIn(4096)!)
  assert.deepEqual(refused.map((r) => [r.reqId, r.status]), [[17, IO_STATUS_ERROR]])
  assert.equal(ends.length, 16)
  for (const end of ends) end()
  await flush()
  const answers = decodeIoIn(io.drainIoIn(4096)!)
  assert.equal(answers.filter((r) => r.status === IO_STATUS_OK).length, 16)
})

test('MemoryGameExtraStorage enforces per-game quota, deduplicates, and clears cleanly', async () => {
  const store = new MemoryGameExtraStorage(1024)
  const a = new Uint8Array(600).fill(7)
  const first = await store.put('game-1', a)
  assert.equal(first.usedBytes, 600)
  assert.equal(first.addedBytes, 600)

  // Identical payload deduplicates with zero extra quota consumed.
  const dup = await store.put('game-1', a)
  assert.equal(dup.usedBytes, 600)
  assert.equal(dup.addedBytes, 0)
  assert.equal(dup.hashHex, first.hashHex)

  // Separate game has its own independent quota bucket.
  const other = await store.put('game-2', new Uint8Array(900).fill(3))
  assert.equal(other.usedBytes, 900)

  // Exceeding game-1's 1024-byte quota throws GameStorageQuotaError.
  await assert.rejects(() => store.put('game-1', new Uint8Array(500).fill(9)), GameStorageQuotaError)

  const readBack = await store.get('game-1', first.hash)
  assert.deepEqual(readBack, a)

  await store.clear('game-1')
  assert.equal((await store.usage('game-1')).usedBytes, 0)
  assert.equal((await store.usage('game-2')).usedBytes, 900)
})

test('SandboxHostIo allows package-scoped lazy reads and external storage reads without prompting and gates storage write with quota', async () => {
  const perms = { socialGraph: false, networking: false, storageRead: true, storageWrite: false }
  const prompted: string[] = []
  const delivered: Array<{ slot: number; bytes: Uint8Array; path?: string }> = []
  const lazyPayload = new TextEncoder().encode('LAZY-LEVEL-BYTES-0123456789')
  const extraStorage = new MemoryGameExtraStorage(128)
  const remotePayload = new TextEncoder().encode('REMOTE-SHARED-DATA')
  const remoteHash = await sha256(remotePayload)

  let allowPrompt = false
  const io = new SandboxHostIo({
    gameId: 'test-game',
    eagerAssetCount: 1,
    eagerBytes: 1000,
    lazyAssetPaths: ['assets/track02.pak', 'assets/hd_paving.webp'],
    lazyAssets: new Map([
      [
        'assets/track02.pak',
        {
          size: lazyPayload.byteLength,
          digest: 'digest-track02',
          async read(offset?: number, length?: number) {
            if (offset === undefined && length === undefined) return lazyPayload
            return lazyPayload.slice(offset ?? 0, (offset ?? 0) + (length ?? lazyPayload.byteLength))
          },
        },
      ],
      [
        'assets/hd_paving.webp',
        {
          size: 4,
          digest: 'digest-paving',
          async read() {
            return new Uint8Array([82, 73, 70, 70])
          },
        },
      ],
    ]),
    getPermissions: () => ({ ...perms }),
    requestPermission: async (kind) => {
      prompted.push(kind)
      if (allowPrompt) perms[kind] = true
      return allowPrompt
    },
    deliverAsset: async (slot, bytes, path) => {
      delivered.push({ slot, bytes, path })
      return true
    },
    externalRead: async (hash) => {
      if (Buffer.from(hash).equals(Buffer.from(remoteHash))) return remotePayload
      throw Error('not found')
    },
    extraStorage,
  })

  // 1. Package-scoped lazy full load (slot 2) works with ZERO permission prompts.
  const slotBuf = new Uint8Array(4)
  new DataView(slotBuf.buffer).setUint32(0, 2, true)
  io.handleIoOut(encodeIoRequest(1, IO_OP_PKG_LOAD, slotBuf))
  await flush()
  assert.equal(prompted.length, 0)
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].slot, 2)
  assert.equal(delivered[0].path, 'assets/track02.pak')
  assert.deepEqual(delivered[0].bytes, lazyPayload)
  const res1 = decodeIoIn(io.drainIoIn(4096)!)
  assert.equal(res1[0].reqId, 1)
  assert.equal(res1[0].status, IO_STATUS_OK)
  assert.equal(new DataView(res1[0].payload.buffer).getUint32(0, true), lazyPayload.byteLength)

  // 1b. Package-scoped lazy image load passes path so host decodes directly to GPU texture slot.
  new DataView(slotBuf.buffer).setUint32(0, 3, true)
  io.handleIoOut(encodeIoRequest(11, IO_OP_PKG_LOAD, slotBuf))
  await flush()
  assert.equal(prompted.length, 0)
  assert.equal(delivered.length, 2)
  assert.equal(delivered[1].slot, 3)
  assert.equal(delivered[1].path, 'assets/hd_paving.webp')
  const res1b = decodeIoIn(io.drainIoIn(4096)!)
  assert.equal(res1b[0].reqId, 11)
  assert.equal(res1b[0].status, IO_STATUS_OK)

  // 2. Package-scoped lazy byte-range read works without prompting and bounds-checks.
  const rangeBuf = new Uint8Array(12)
  const rv = new DataView(rangeBuf.buffer)
  rv.setUint32(0, 2, true)
  rv.setUint32(4, 5, true)
  rv.setUint32(8, 5, true)
  io.handleIoOut(encodeIoRequest(2, IO_OP_PKG_READ, rangeBuf))
  rv.setUint32(4, 100, true) // out of bounds
  io.handleIoOut(encodeIoRequest(3, IO_OP_PKG_READ, rangeBuf))
  await flush()
  assert.equal(prompted.length, 0)
  const res23 = decodeIoIn(io.drainIoIn(4096)!)
  const r2 = res23.find((r) => r.reqId === 2)!
  const r3 = res23.find((r) => r.reqId === 3)!
  assert.equal(r2.status, IO_STATUS_OK)
  assert.equal(new TextDecoder().decode(r2.payload), 'LEVEL')
  assert.equal(r3.status, IO_STATUS_INVALID)

  // 3. Storage write denied by default when user declines prompt.
  allowPrompt = false
  io.handleIoOut(encodeIoRequest(4, IO_OP_STORAGE_WRITE, new Uint8Array(64).fill(1)))
  await flush()
  assert.deepEqual(prompted, ['storageWrite'])
  assert.equal(decodeIoIn(io.drainIoIn(4096)!)[0].status, IO_STATUS_DENIED)

  // 4. Storage write succeeds when allowed, returns SHA-256 hash, and enforces quota.
  allowPrompt = true
  const writeData = new Uint8Array(80).fill(42)
  io.handleIoOut(encodeIoRequest(5, IO_OP_STORAGE_WRITE, writeData))
  await flush()
  const wRes = decodeIoIn(io.drainIoIn(4096)!)[0]
  assert.equal(wRes.status, IO_STATUS_OK)
  assert.equal(wRes.payload.byteLength, 32)
  assert.deepEqual(wRes.payload, await sha256(writeData))

  // Second 80-byte write exceeds 128-byte quota -> IO_STATUS_QUOTA.
  io.handleIoOut(encodeIoRequest(6, IO_OP_STORAGE_WRITE, new Uint8Array(80).fill(99)))
  await flush()
  assert.equal(decodeIoIn(io.drainIoIn(4096)!)[0].status, IO_STATUS_QUOTA)

  // 5. External storage read is allowed by default with zero prompts and respects explicit revocation without prompting.
  const promptsBeforeRead = prompted.length
  const readReq = new Uint8Array(72)
  readReq.set(remoteHash, 0)
  new DataView(readReq.buffer).setUint32(64, 7, true) // offset
  new DataView(readReq.buffer).setUint32(68, 6, true) // len -> "SHARED"
  io.handleIoOut(encodeIoRequest(7, IO_OP_STORAGE_READ, readReq))
  await flush()
  const rRes = decodeIoIn(io.drainIoIn(4096)!)[0]
  assert.equal(rRes.status, IO_STATUS_OK)
  assert.equal(new TextDecoder().decode(rRes.payload), 'SHARED')
  assert.equal(prompted.length, promptsBeforeRead)

  perms.storageRead = false
  io.handleIoOut(encodeIoRequest(8, IO_OP_STORAGE_READ, readReq))
  await flush()
  assert.equal(decodeIoIn(io.drainIoIn(4096)!)[0].status, IO_STATUS_DENIED)
  assert.equal(prompted.length, promptsBeforeRead)
  perms.storageRead = true

  // 6. Status op reports granted permission mask.
  io.handleIoOut(encodeIoRequest(9, IO_OP_STATUS))
  const sRes = decodeIoIn(io.drainIoIn(4096)!)[0]
  assert.equal(sRes.status, IO_STATUS_OK)
  assert.equal(new DataView(sRes.payload.buffer).getUint32(0, true), IO_PERM_STORAGE_READ | IO_PERM_STORAGE_WRITE)
  io.dispose()
})

test('abi header validates io_in/io_out slabs and showActivity defaults false', () => {
  const mem = new ArrayBuffer(4096)
  const view = new DataView(mem)
  const bytes = new Uint8Array(mem)
  view.setUint32(0, ABI_MAGIC, true)
  view.setUint32(4, ABI_VERSION, true)
  view.setUint32(8, 128, true) // input
  view.setUint32(12, 256, true) // scene
  view.setUint32(100, 512, true) // io_in_ptr
  view.setUint32(104, 256, true) // io_in_cap
  view.setUint32(112, 768, true) // io_out_ptr
  view.setUint32(116, 256, true) // io_out_cap

  const header = readHeader(view, 0)
  assert.equal(header.ioInPtr, 512)
  assert.equal(header.ioInCap, 256)
  assert.equal(header.ioOutPtr, 768)
  assert.equal(header.ioOutCap, 256)

  const { slab } = packIoIn([{ reqId: 11, status: IO_STATUS_OK, op: IO_OP_STATUS, payload: new Uint8Array([1, 2, 3, 4]) }], 256)
  writeIoInSlab(view, bytes, 0, header.ioInPtr, header.ioInCap, slab)
  assert.equal(view.getUint32(108, true), 16)

  const reqSlab = encodeIoRequest(22, IO_OP_PKG_LOAD, new Uint8Array([2, 0, 0, 0]))
  bytes.set(new Uint8Array(reqSlab), header.ioOutPtr)
  const parsed = parseIoOut(readIoOutSlab(view, bytes, header.ioOutPtr, reqSlab.byteLength, header.ioOutCap)!)
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].reqId, 22)
  assert.equal(parsed[0].op, IO_OP_PKG_LOAD)
  assert.equal(ABI_HEADER_BYTES, 128)

  const st = memoryStorage()
  assert.equal(DEFAULT_GAMES_SETTINGS.showActivity, false)
  assert.equal(readGamesSettings(st).showActivity, false)
  assert.equal(writeGamesSettings({ showActivity: true }, st).showActivity, true)
  assert.equal(readGamesSettings(st).showActivity, true)
})

test('resolveHudText resolves scoreboard flags and inline peer tokens with clean fallbacks', () => {
  assert.equal(INPUT_HUD_PEER_TOKENS, 64)
  const names = new Map<number, string>([
    [0, 'Alice'],
    [2, 'Swift Otter'],
  ])
  // Whole-cell scoreboard peer ID ref
  assert.deepEqual(resolveHudText('Host', 2 | ((0 + 1) << 2), names), {
    text: 'Alice',
    peerReplaced: true,
  })
  assert.deepEqual(resolveHudText('Guest 5', 2 | ((5 + 1) << 2), names), {
    text: 'Guest 5',
    peerReplaced: false,
  })
  // Inline tokens inside killfeed / banner / spectator strings
  assert.deepEqual(
    resolveHudText('\x1e2:Guest 2\x1f chewed on \x1e0:Host\x1f\'s boomstick', 3, names),
    { text: 'Swift Otter chewed on Alice\'s boomstick', peerReplaced: false },
  )
  assert.deepEqual(
    resolveHudText('\x1e5:Guest 5\x1f joined \x1e0:Host\x1f', 3, names),
    { text: 'Guest 5 joined Alice', peerReplaced: false },
  )
  // When Show players in game is off (empty/no map), strip tokens cleanly to fallback
  assert.deepEqual(
    resolveHudText('\x1e2:Guest 2\x1f WINS (20 frags)', 3, new Map()),
    { text: 'Guest 2 WINS (20 frags)', peerReplaced: false },
  )
  assert.deepEqual(resolveHudText('Plain HUD text', 3, names), {
    text: 'Plain HUD text',
    peerReplaced: false,
  })
})

test('named storage isolates games and retains shared blocks until the last release', async () => {
  const store = new MemoryGameExtraStorage(1024)
  const put = async (value: number) => (await store.put('game', new Uint8Array(100).fill(value))).hash
  const a = await put(1), b = await put(2), shared = await put(3), loose = await put(4)
  assert.equal(await store.retain('other', 'save', [a]), false)
  assert.equal(await store.retain('game', 'save', [a, shared, shared]), true)
  assert.equal(await store.retain('game', 'backup', [b, shared]), true)
  assert.equal(await store.retain('game', 'save', [b, new Uint8Array(32)]), false)
  assert.deepEqual(await store.resolve('game', 'save'), a)
  assert.equal(await store.retain('game', 'save', [b]), true)
  assert.equal(await store.get('game', a), null)
  assert.equal(await store.release('game', 'backup'), true)
  assert.equal(await store.get('game', shared), null)
  assert.deepEqual(await store.resolve('game', 'save'), b)
  assert.equal(await store.release('game', 'save'), true)
  assert.equal(await store.release('game', 'save'), false)
  assert.equal(await store.get('game', b), null)
  assert.ok(await store.get('game', loose))
  assert.equal((await store.usage('game')).usedBytes, 100)
})

test('retain, resolve and release validate manifests and enforce separate permissions', async () => {
  const extraStorage = new MemoryGameExtraStorage()
  const { hash } = await extraStorage.put('one', new Uint8Array([31]))
  const permissions = { ...DEFAULT_GAME_PERMISSIONS }
  const io = new SandboxHostIo({
    gameId: 'one', eagerAssetCount: 0, eagerBytes: 0, lazyAssetPaths: [], extraStorage,
    getPermissions: () => permissions, requestPermission: async () => false, deliverAsset: async () => false,
  })
  const run = async (op: number, data: number[]) => {
    io.handleIoOut(encodeIoRequest(1, op, new Uint8Array(data)))
    await flush()
    return decodeIoIn(io.drainIoIn(4096)!)[0]
  }
  const name = [1, 97]
  const payload = [...name, ...hash]
  assert.equal((await run(6, payload)).status, IO_STATUS_DENIED)
  permissions.storageWrite = true
  for (const bad of [[], name, [1, 47, ...hash], payload.slice(0, -1), [2, ...payload.slice(1)]]) {
    assert.equal((await run(6, bad)).status, IO_STATUS_INVALID)
  }
  assert.equal((await run(6, payload)).status, IO_STATUS_OK)
  // Resolve is allowed by default via storageRead and respects explicit revocation.
  assert.deepEqual((await run(8, name)).payload, hash)
  permissions.storageRead = false
  assert.equal((await run(8, name)).status, IO_STATUS_DENIED)
  permissions.storageRead = true
  assert.deepEqual((await run(8, name)).payload, hash)
  permissions.storageWrite = false
  assert.equal((await run(7, name)).status, IO_STATUS_DENIED)
  permissions.storageWrite = true
  assert.equal((await run(7, name)).status, IO_STATUS_OK)
  assert.equal((await run(8, name)).status, IO_STATUS_NOT_FOUND)
  assert.equal(io.getStats().extraUsedBytes, 0)
  io.dispose()
})

test('public graph snapshots are allowed by default without prompting and respect explicit revocation', async () => {
  const { legacySocialSnapshot } = await import('../src/sandbox/social-snapshot.ts')
  const [me, a, b, muted, hidden] = Array.from({ length: 5 }, (_, i) => String(i).repeat(64))
  const fake = {
    getInternalData: () => ({ ids: new Map([[me, 1]]) }),
    getFollowedByUser: () => new Set([a, b, me, muted, hidden]),
    isOvermuted: (key: string) => key === hidden,
    isMuting: (_: string, key: string) => key === muted,
    isFollowing: (from: string, to: string) => from === a && (to === b || to === me),
  }
  const sample = legacySocialSnapshot(fake, me, pk => pk === a ? 'A' : 'B')
  assert.deepEqual([...sample], [1, 0, 2, 0, 1, 1, 65, 0, 1, 66, 0, 1])
  const perms = { ...DEFAULT_GAME_PERMISSIONS }
  assert.equal(perms.socialGraph, true)
  let reads = 0
  let prompts = 0
  const io = new SandboxHostIo({
    gameId: 'graph', eagerAssetCount: 0, eagerBytes: 0, lazyAssetPaths: [],
    extraStorage: new MemoryGameExtraStorage(128),
    getPermissions: () => perms, requestPermission: async () => { prompts++; return false },
    deliverAsset: async () => false, socialGraph: async () => { reads++; return sample },
  })
  const drain = () => decodeIoIn(io.drainIoIn(8192)!)[0]
  const request = async (payload?: Uint8Array) => {
    io.handleIoOut(encodeIoRequest(44, IO_OP_SOCIAL_GRAPH, payload))
    await flush()
  }
  await request(new Uint8Array([0]))
  assert.equal(drain().status, IO_STATUS_INVALID)
  // Allowed by default with zero permission prompts.
  assert.equal(permissionMask(perms), IO_PERM_STORAGE_READ | IO_PERM_SOCIAL_GRAPH)
  await request()
  assert.deepEqual(drain().payload, sample)
  assert.equal(prompts, 0)
  assert.equal(reads, 1)
  // Revoking before draining drops queued reply.
  await request()
  perms.socialGraph = false
  assert.equal(drain().status, IO_STATUS_DENIED)
  // Explicitly revoked socialGraph denies immediately without prompting.
  await request()
  assert.equal(drain().status, IO_STATUS_DENIED)
  assert.equal(prompts, 0)
  assert.equal(reads, 2)
  const store = memoryStorage()
  assert.equal(permissionMask(getGamePermissions('graph', store)), IO_PERM_STORAGE_READ | IO_PERM_SOCIAL_GRAPH)
  assert.deepEqual(rememberedPermissions('graph', store, 'alice'), {})
  setGamePermission('graph', 'socialGraph', false, 'Test', store, 'alice')
  assert.deepEqual(rememberedPermissions('graph', store, 'alice'), { socialGraph: false })
  assert.equal(getGamePermissions('graph', store, 'alice').socialGraph, false)
  assert.deepEqual(rememberedPermissions('other', store, 'alice'), {})
  assert.deepEqual(rememberedPermissions('graph', store, 'bob'), {})
  setGamePermission('graph', 'socialGraph', undefined, 'Test', store, 'alice')
  assert.deepEqual(rememberedPermissions('graph', store, 'alice'), {})
  assert.equal(getGamePermissions('graph', store, 'alice').socialGraph, true)
  io.dispose()
})

test('model picker accepts only a fresh, empty request and only returns the selected mesh', async () => {
  let picks = 0
  const rigs: boolean[] = []
  let chosen: Uint8Array | undefined
  const io = new SandboxHostIo({
    gameId: 'picker', eagerAssetCount: 0, eagerBytes: 0, lazyAssetPaths: [],
    extraStorage: new MemoryGameExtraStorage(128),
    getPermissions: () => DEFAULT_GAME_PERMISSIONS,
    requestPermission: async () => false,
    deliverAsset: async () => false,
    pickModel: async (rig) => { picks++; rigs.push(rig); return chosen },
  })
  const request = async (fresh: boolean, data?: Uint8Array, cap = 8192) => {
    io.handleIoOut(encodeIoRequest(44, IO_OP_PICK_MODEL, data), fresh)
    await flush()
    return decodeIoIn(io.drainIoIn(cap)!)[0]
  }
  assert.equal((await request(false)).status, IO_STATUS_DENIED)
  for (const wrong of [[0], [2], [1, 1]])
    assert.equal((await request(true, new Uint8Array(wrong))).status, IO_STATUS_INVALID)
  assert.equal(picks,0)
  assert.equal((await request(true)).status, IO_STATUS_DENIED)
  chosen = new Uint8Array(64).fill(42)
  assert.equal((await request(true, undefined, 32)).status, IO_STATUS_QUOTA)
  assert.deepEqual((await request(true)).payload, chosen)
  assert.ok(!rigs.includes(true))
  assert.deepEqual((await request(true, new Uint8Array([1]))).payload, chosen)
  assert.equal(rigs.at(-1), true, 'the game asked for skeletons')
  chosen = new Uint8Array(250000)
  assert.equal((await request(true)).status, IO_STATUS_QUOTA)
  io.dispose()
})

test('social graph pages retain 100k keys and directed links across the u16 boundary', async () => {
  const { SocialGraph } = await import('nostr-social-graph')
  const { socialSnapshot } = await import('../src/sandbox/social-snapshot.ts')
  const { MAX_IO_PAYLOAD } = await import('../src/sandbox/abi.ts')
  const key = (n: number) => n.toString(16).padStart(64, '0')
  const count = 100000
  const graph = new SocialGraph(key(0))
  const { ids, followedByUser, mutedByUser } = graph.getInternalData()
  for (let i = 0; i <= count + 1; i++) ids.id(key(i))
  for (let i = 0; i < count; i++) {
    followedByUser.set(ids.get(key(i))!, new Set([ids.get(key((i + 1) % count))!]))
  }
  // One muted account and one ID known only from a mute list.
  mutedByUser.set(ids.get(key(0))!, new Set([ids.get(key(count))!, ids.get(key(count + 1))!]))
  followedByUser.get(ids.get(key(1))!)!.add(ids.get(key(count))!)
  const data = socialSnapshot(graph, key(0), () => 'A\u0000')!
  assert.equal(data.length, 16 + 42 * count)
  const perms = { ...DEFAULT_GAME_PERMISSIONS, socialGraph: true }
  const io = new SandboxHostIo({
    gameId: 'snapshot', eagerAssetCount: 0, eagerBytes: 0, lazyAssetPaths: [],
    extraStorage: new MemoryGameExtraStorage(128),
    getPermissions: () => perms, requestPermission: async () => assert.fail('unexpected prompt'),
    deliverAsset: async () => false, socialGraph: async legacy => { assert(!legacy); return data },
  })
  const request = async (offset: number) => {
    const payload = new Uint8Array(4)
    new DataView(payload.buffer).setUint32(0, offset, true)
    io.handleIoOut(encodeIoRequest(44, IO_OP_SOCIAL_GRAPH, payload))
    await flush()
  }
  const drain = () => decodeIoIn(io.drainIoIn(MAX_IO_PAYLOAD + 12)!)[0]
  await request(1)
  assert.equal(drain().status, IO_STATUS_INVALID)
  const bytes = Buffer.alloc(data.length)
  let offset = 0
  while (offset < data.length) {
    await request(offset)
    const page = drain()
    assert.equal(page.status, IO_STATUS_OK)
    assert.equal(page.payload.length, Math.min(MAX_IO_PAYLOAD, data.length - offset))
    bytes.set(page.payload, offset)
    offset += page.payload.length
  }
  assert.deepEqual([...bytes.subarray(0, 4)], [2,0,0,0])
  assert.equal(bytes.readUInt32LE(4), bytes.length)
  assert.equal(bytes.readUInt32LE(8), count)
  assert.equal(bytes.readUInt32LE(12), count)
  for (const i of [0, 1, 96, 65535, 65536, 99999]) {
    const pos = 16 + i * 42
    assert.equal(bytes.toString('hex', pos, pos + 32), key(i))
    assert.deepEqual([...bytes.subarray(pos + 32, pos + 34)], [1, 65])
    assert.equal(bytes.readUInt32LE(pos + 34), 1)
    assert.equal(bytes.readUInt32LE(pos + 38), (i + 1) % count)
  }
  await request(MAX_IO_PAYLOAD)
  perms.socialGraph = false
  assert.equal(drain().status, IO_STATUS_DENIED)
  await request(MAX_IO_PAYLOAD)
  assert.equal(drain().status, IO_STATUS_DENIED)
  io.dispose()
})

test('profile lookups are scoped to granted keys, bounded, polled and revocable', async () => {
  const perms = { ...DEFAULT_GAME_PERMISSIONS, socialGraph: false }
  const names = new Map<string, { name: string; display_name: string }>()
  const key = '07'.repeat(32)
  let calls = 0
  const profiles = new NostrProfiles(new Set([key]), pk => names.get(pk), async (keys, signal) => {
    calls++
    assert.deepEqual(keys, [key])
    assert(!signal.aborted)
    await Promise.resolve()
    names.set(key, { name: ' a\n', display_name: '✨'.repeat(25) })
  })
  const io = new SandboxHostIo({
    gameId: 'graph', eagerAssetCount: 0, eagerBytes: 0, lazyAssetPaths: [],
    extraStorage: new MemoryGameExtraStorage(128),
    getPermissions: () => perms, requestPermission: async () => assert.fail('unexpected prompt'),
    deliverAsset: async () => false, nostrProfiles: keys => profiles.read(keys),
  })
  const send = (size = 32, value = 7) =>
    io.handleIoOut(encodeIoRequest(44, IO_OP_NOSTR_PROFILES, new Uint8Array(size).fill(value)))
  const read = () => decodeIoIn(io.drainIoIn(8192)!)[0]
  send()
  assert.equal(read().status, IO_STATUS_DENIED)
  perms.socialGraph = true
  for (const n of [0, 31, 513, 544]) { send(n); await flush(); assert.equal(read().status, IO_STATUS_INVALID) }
  send(32, 8)
  assert.equal(read().status, IO_STATUS_NOT_FOUND)
  assert.equal(calls, 0)
  send()
  assert.deepEqual([...read().payload], [1, 1, 255])
  await flush()
  send()
  assert.deepEqual([...read().payload], [1, 1, 48, ...new TextEncoder().encode('✨'.repeat(16)), 1, 97])
  assert.equal(calls, 1)
  send()
  io.revokeSocialGraph()
  assert.equal(read().status, IO_STATUS_DENIED)
  profiles.close()
  assert.equal(profiles.read([key]), undefined)
  io.dispose()
})

test('a file counts as uploaded only when a server stored every block', async () => {
  const { MemoryStore, toHex } = await import('@hashtree/core')
  const { uploadFileToHashtree } = await import('../src/sandbox/file-upload.ts')
  // Several distinct blocks plus the root that links them.
  const bytes = new Uint8Array(5 * 1024 * 1024)
  for (let i = 0; i < bytes.length; i += 4096) new DataView(bytes.buffer).setUint32(i, i + 1, true)
  const upload = async (rejects: (attempt: number) => boolean, signal?: AbortSignal) => {
    const stored = new MemoryStore()
    const cache = new MemoryStore()
    const progress: Array<{ phase: string; completed: number; total: number }> = []
    let attempts = 0
    const remote = {
      get: (hash: Uint8Array) => stored.get(hash),
      has: (hash: Uint8Array) => stored.has(hash),
      delete: (hash: Uint8Array) => stored.delete(hash),
      async put(hash: Uint8Array, data: Uint8Array) {
        const attempt = ++attempts
        if (rejects(attempt)) throw Error(`server refused block ${attempt}`)
        return stored.put(hash, data)
      },
    }
    const outcome = await uploadFileToHashtree(bytes, { name: 'song.mp3', mime: 'audio/mpeg' }, {
      remote, cache, signal, onProgress: (p) => progress.push({ ...p }),
    })
    const uploading = progress.filter((p) => p.phase === 'uploading')
    return { outcome, stored, cache, attempts, progress, uploading, last: uploading.at(-1)! }
  }

  const ok = await upload(() => false)
  const total = ok.attempts
  assert.ok(total >= 3, 'the sample must span several blocks')
  assert.equal(ok.outcome.uploadedRemote, true)
  assert.equal(ok.outcome.remoteError, undefined)
  assert.deepEqual(ok.last, { phase: 'uploading', completed: total, total })
  assert.equal(ok.progress.at(-1)!.phase, 'done')

  const none = await upload(() => true)
  assert.equal(none.attempts, total)
  assert.equal(none.outcome.uploadedRemote, false)
  assert.equal(none.outcome.remoteError, 'server refused block 1')
  assert.deepEqual(none.uploading, [{ phase: 'uploading', completed: 0, total }])
  assert.ok(none.progress.every((p) => p.phase !== 'done'))
  // The same file still works on this device.
  assert.deepEqual(none.outcome.payload, ok.outcome.payload)
  for (const hash of ok.stored.keys()) assert.ok(await none.cache.has(hash), toHex(hash))

  // One missing block makes the file unreadable for everyone else.
  const some = await upload((attempt) => attempt === 2)
  assert.equal(some.attempts, total)
  assert.equal(some.outcome.uploadedRemote, false)
  assert.equal(some.outcome.remoteError, 'server refused block 2')
  assert.equal(some.last.completed, total - 1)
  assert.ok(some.progress.every((p) => p.phase !== 'done'))

  // Closing the dialog midway must not end as a finished upload.
  const ctrl = new AbortController()
  await assert.rejects(
    upload((attempt) => {
      if (attempt === 1) ctrl.abort()
      return false
    }, ctrl.signal),
    { name: 'AbortError' },
  )
})

test('generic file upload op validates accept filters, requires fresh input, and round-trips via storage read', async () => {
  const { MemoryStore } = await import('@hashtree/core')
  const {
    DEFAULT_UPLOAD_MAX_BYTES,
    decodeUploadFileResult,
    encodeUploadFileResult,
    parseUploadFileRequest,
    uploadFileToHashtree,
  } = await import('../src/sandbox/file-upload.ts')

  assert.deepEqual(parseUploadFileRequest(new Uint8Array(0)), {
    maxBytes: DEFAULT_UPLOAD_MAX_BYTES,
    accept: '',
  })
  const acceptBytes = new TextEncoder().encode('audio/*,.mp3,.flac')
  const reqBuf = new Uint8Array(5 + acceptBytes.length)
  new DataView(reqBuf.buffer).setUint32(0, 8 * 1024 * 1024, true)
  reqBuf[4] = acceptBytes.length
  reqBuf.set(acceptBytes, 5)
  assert.deepEqual(parseUploadFileRequest(reqBuf), {
    maxBytes: 8 * 1024 * 1024,
    accept: 'audio/*,.mp3,.flac',
  })
  // Reject control chars / unsafe filter chars / wrong length
  const badBuf = new Uint8Array(6)
  badBuf[4] = 1
  badBuf[5] = '<'.charCodeAt(0)
  assert.equal(parseUploadFileRequest(badBuf), null)
  assert.equal(parseUploadFileRequest(new Uint8Array([1, 2, 3])), null)

  // Upload a real payload to mock cache + remote Blossom store and verify IO_OP_STORAGE_READ reads it back.
  const cache = new MemoryStore()
  const remote = new MemoryStore()
  const sample = new Uint8Array(4096)
  for (let i = 0; i < sample.length; i++) sample[i] = (i * 37 + 11) & 0xff
  const uploaded = await uploadFileToHashtree(
    sample,
    { name: '../secret/track\x07.mp3', mime: 'audio/mpeg; charset=utf-8' },
    { cache, remote },
  )
  assert.equal(uploaded.uploadedRemote, true)
  assert.ok(uploaded.nhash.startsWith('nhash1'))
  const decoded = decodeUploadFileResult(uploaded.payload)
  assert.ok(decoded)
  assert.equal(decoded.size, sample.length)
  assert.equal(decoded.name, 'track.mp3')
  assert.equal(decoded.mime, 'audio/mpeg')
  assert.equal(decoded.hash.length, 32)
  assert.ok(decoded.key.length === 32 || decoded.key.length === 33)

  // Wire through SandboxHostIo: requires fresh input, validates payload, and pairs with IO_OP_STORAGE_READ.
  // Files uploaded by the user in the current session are immediately readable without a redundant prompt,
  // while arbitrary external hashes still require storageRead permission.
  let uploadCalls = 0
  let permRequests = 0
  let lastReq: { maxBytes: number; accept: string } | undefined
  let nextResult: Uint8Array | undefined
  const perms = { ...DEFAULT_GAME_PERMISSIONS, storageRead: false }
  const io = new SandboxHostIo({
    gameId: 'uploader',
    eagerAssetCount: 0,
    eagerBytes: 0,
    lazyAssetPaths: [],
    extraStorage: new MemoryGameExtraStorage(128),
    getPermissions: () => perms,
    requestPermission: async () => {
      permRequests++
      return false
    },
    deliverAsset: async () => false,
    uploadFile: async (req) => {
      uploadCalls++
      lastReq = req
      return nextResult
    },
    externalRead: async (hash) => {
      const hit = await cache.get(hash) ?? await remote.get(hash)
      if (!hit) throw Error('missing')
      return hit
    },
  })
  const sendUpload = async (fresh: boolean, data?: Uint8Array, cap = 8192) => {
    io.handleIoOut(encodeIoRequest(51, IO_OP_UPLOAD_FILE, data), fresh)
    await flush()
    return decodeIoIn(io.drainIoIn(cap)!)[0]
  }
  assert.equal((await sendUpload(false, reqBuf)).status, IO_STATUS_DENIED)
  assert.equal((await sendUpload(true, badBuf)).status, IO_STATUS_INVALID)
  assert.equal(uploadCalls, 0)
  assert.equal((await sendUpload(true, reqBuf)).status, IO_STATUS_DENIED)
  assert.equal(uploadCalls, 1)
  assert.deepEqual(lastReq, { maxBytes: 8 * 1024 * 1024, accept: 'audio/*,.mp3,.flac' })

  nextResult = encodeUploadFileResult({
    hash: decoded.hash,
    key: decoded.key,
    size: decoded.size,
    name: decoded.name,
    mime: decoded.mime,
  })
  const okRes = await sendUpload(true, reqBuf)
  assert.equal(okRes.status, IO_STATUS_OK)
  assert.deepEqual(okRes.payload, nextResult)

  // Read back slice [512..1536) via IO_OP_STORAGE_READ using the returned (hash, key): zero extra prompt!
  const readReq = new Uint8Array(32 + decoded.key.length + 8)
  readReq.set(decoded.hash, 0)
  readReq.set(decoded.key, 32)
  new DataView(readReq.buffer).setUint32(32 + decoded.key.length, 512, true)
  new DataView(readReq.buffer).setUint32(32 + decoded.key.length + 4, 1024, true)
  io.handleIoOut(encodeIoRequest(52, IO_OP_STORAGE_READ, readReq))
  const readRes = decodeIoIn(await waitForIoIn(io, 8192))[0]
  assert.equal(readRes.status, IO_STATUS_OK)
  assert.equal(permRequests, 0)
  assert.deepEqual(readRes.payload, sample.subarray(512, 1536))

  // When storageRead is explicitly revoked, an unrelated external hash is denied immediately with zero prompts.
  const otherReq = new Uint8Array(72)
  otherReq.fill(0xab, 0, 32)
  new DataView(otherReq.buffer).setUint32(64, 0, true)
  new DataView(otherReq.buffer).setUint32(68, 64, true)
  io.handleIoOut(encodeIoRequest(53, IO_OP_STORAGE_READ, otherReq))
  const otherRes = decodeIoIn(await waitForIoIn(io, 8192))[0]
  assert.equal(otherRes.status, IO_STATUS_DENIED)
  assert.equal(permRequests, 0)
  io.dispose()
})

test('resolveGameScopeId scopes published games by npub/name across versions and keeps direct hashes/local bundles pinned', () => {
  const author = 'a'.repeat(64)
  const npub = npubEncode(author)
  const expected = `pkg:${npub}/iris-worlds`

  assert.equal(resolveGameScopeId({ bundleGameId: 'hash-v1', author, packageName: 'iris-worlds' }), expected)
  assert.equal(resolveGameScopeId({ bundleGameId: 'hash-v2', author, packageName: 'iris-worlds' }), expected)
  assert.equal(
    resolveGameScopeId({ bundleGameId: 'hash-v1', pathname: `/${npub}/iris-worlds/play` }),
    expected,
  )
  assert.equal(
    resolveGameScopeId({
      bundleGameId: 'hash-v2',
      pathname: `/${npub}/iris-worlds/play`,
      search: '?version=2.1.0',
      hash: '#join=abc',
    }),
    expected,
  )
  assert.equal(
    resolveGameScopeId({
      bundleGameId: 'hash-v3',
      pathname: '/',
      hash: `#/${npub}/iris-worlds/play?version=3.0.0&world=xyz`,
    }),
    expected,
  )
  assert.equal(
    resolveGameScopeId({
      bundleGameId: 'hash-v4',
      pathname: '/',
      search: `?game=${npub}/iris-worlds&version=4.0.0`,
    }),
    expected,
  )

  // Direct content-addressed nhash, local folder, dev sandbox and invalid inputs stay on bundleGameId.
  assert.equal(
    resolveGameScopeId({
      bundleGameId: 'hash-nhash',
      pathname: '/',
      hash: '#/nhash1qqsqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqs5y6x4v',
    }),
    'hash-nhash',
  )
  assert.equal(resolveGameScopeId({ bundleGameId: 'hash-local', pathname: '/', search: '', hash: '' }), 'hash-local')
  assert.equal(resolveGameScopeId({ bundleGameId: 'hash-dev', pathname: '/', search: '?sandbox' }), 'hash-dev')
  assert.equal(
    resolveGameScopeId({ bundleGameId: 'hash-bad', author: 'not-hex', packageName: '../evil' }),
    'hash-bad',
  )
})

test('migrateLegacyGamePermissions promotes hash-keyed decisions per viewer without duplicating or overwriting newer choices', () => {
  const store = memoryStorage()
  const pkgScope = `pkg:${npubEncode('b'.repeat(64))}/iris-worlds`
  const oldHash = '1'.repeat(64)

  setGamePermission(oldHash, 'socialGraph', true, 'Iris Worlds', store, 'alice')
  setGamePermission(oldHash, 'storageWrite', false, 'Iris Worlds', store, 'alice')
  setGamePermission(oldHash, 'socialGraph', true, 'Iris Worlds', store, null)

  // Existing decision on the canonical pkg scope must win over the legacy hash entry.
  setGamePermission(pkgScope, 'storageWrite', true, 'Iris Worlds', store, 'alice')

  assert.equal(migrateLegacyGamePermissions(oldHash, pkgScope, 'Iris Worlds', store, 'alice'), true)
  assert.equal(migrateLegacyGamePermissions(oldHash, pkgScope, 'Iris Worlds', store, 'alice'), false)

  assert.deepEqual(rememberedPermissions(pkgScope, store, 'alice'), { socialGraph: true, storageWrite: true })
  assert.deepEqual(rememberedPermissions(oldHash, store, 'alice'), {})
  assert.equal(listGamePermissions(store, 'alice').length, 1)
  assert.equal(listGamePermissions(store, 'alice')[0].gameId, pkgScope)

  // Guest decisions stay isolated until guest migrates too.
  assert.deepEqual(rememberedPermissions(oldHash, store, null), { socialGraph: true })
  assert.equal(migrateLegacyGamePermissions(oldHash, pkgScope, 'Iris Worlds', store, null), true)
  assert.deepEqual(rememberedPermissions(pkgScope, store, null), { socialGraph: true })
  assert.equal(listGamePermissions(store, null).length, 1)
})

test('IO_OP_STORAGE_READ returns Dir/Fanout nodes in 1 fetch, caches root on chunked files, and accepts u64 offsets', async () => {
  const { encodeAndHash, encryptObject, HashTree, LinkType, MemoryStore, tryDecodeTreeNode } = await import('@hashtree/core')
  const store = new MemoryStore()
  const childDummy = new Uint8Array(32).fill(0x55)

  // 1. Encrypted Dir node (32-byte legacy-chk) with 4 child links that must NOT be fetched.
  const dirPlain = (await encodeAndHash({
    type: LinkType.Dir,
    links: Array.from({ length: 4 }, (_, i) => ({
      hash: new Uint8Array(32).fill(i + 1),
      name: `p:helsinki:${i}`,
      size: 128,
      type: LinkType.Dir,
    })),
  })).data
  const encDir = await encryptObject(dirPlain, 'legacy-chk')
  const dirHash = await sha256(encDir.ciphertext)
  await store.put(dirHash, encDir.ciphertext)

  // 2. Encrypted Fanout node (33-byte chk-v1) with child links that must NOT be fetched.
  const fanoutPlain = (await encodeAndHash({
    type: LinkType.Fanout,
    links: [{ hash: childDummy, name: '_chunk_0', size: 64, type: LinkType.Dir }],
  })).data
  const encFanout = await encryptObject(fanoutPlain, 'chk-v1')
  const fanoutHash = await sha256(encFanout.ciphertext)
  await store.put(fanoutHash, encFanout.ciphertext)

  // 3. Multi-chunk encrypted file (chunkSize 64 B -> root File tree node + 4 leaf blobs).
  const fileTree = new HashTree({ store, chunkSize: 64 })
  const fileBytes = new Uint8Array(256)
  for (let i = 0; i < fileBytes.length; i++) fileBytes[i] = (i * 13 + 7) & 0xff
  const { cid: fileCid } = await fileTree.putFile(fileBytes)
  assert.ok(fileCid.key && (fileCid.key.length === 32 || fileCid.key.length === 33))

  const fetchedHex: string[] = []
  const perms = { ...DEFAULT_GAME_PERMISSIONS, storageRead: true }
  const io = new SandboxHostIo({
    gameId: 'btree-fast-read',
    eagerAssetCount: 0,
    eagerBytes: 0,
    lazyAssetPaths: [],
    extraStorage: new MemoryGameExtraStorage(128),
    getPermissions: () => perms,
    requestPermission: async () => assert.fail('unexpected prompt'),
    deliverAsset: async () => false,
    externalRead: async (hash) => {
      fetchedHex.push(Buffer.from(hash).toString('hex'))
      const hit = await store.get(hash)
      if (!hit) throw Error('missing block')
      return hit
    },
  })

  const sendStorageRead = async (reqId: number, hash: Uint8Array, key: Uint8Array, offset: number | bigint, len: number, useU64 = false) => {
    const req = new Uint8Array(32 + key.length + (useU64 ? 12 : 8))
    req.set(hash, 0)
    req.set(key, 32)
    const view = new DataView(req.buffer)
    if (useU64) {
      view.setBigUint64(32 + key.length, BigInt(offset), true)
      view.setUint32(32 + key.length + 8, len, true)
    } else {
      view.setUint32(32 + key.length, Number(offset), true)
      view.setUint32(32 + key.length + 4, len, true)
    }
    io.handleIoOut(encodeIoRequest(reqId, IO_OP_STORAGE_READ, req))
    return decodeIoIn(await waitForIoIn(io, 65536))[0]
  }

  // Dir node: strictly 1 fetch, zero child traversals, returns exact decrypted MsgPack bytes.
  fetchedHex.length = 0
  const dirRes = await sendStorageRead(101, dirHash, encDir.key, 0, 4096)
  assert.equal(dirRes.status, IO_STATUS_OK)
  assert.equal(fetchedHex.length, 1, 'Dir node must be fetched once without walking child entries')
  assert.deepEqual(dirRes.payload, dirPlain)
  assert.equal(tryDecodeTreeNode(dirRes.payload)?.links.length, 4)

  // Fanout node with 33-byte chk-v1 key: strictly 1 fetch.
  fetchedHex.length = 0
  const fanRes = await sendStorageRead(102, fanoutHash, encFanout.key, 0, 4096)
  assert.equal(fanRes.status, IO_STATUS_OK)
  assert.equal(fetchedHex.length, 1, 'Fanout node must be fetched once without walking child entries')
  assert.deepEqual(fanRes.payload, fanoutPlain)

  // Chunked file with 64-bit offset: reads middle chunk cleanly AND reuses cached root (2 fetches, not 3).
  fetchedHex.length = 0
  const fileRes = await sendStorageRead(103, fileCid.hash, fileCid.key, 70n, 50, true)
  assert.equal(fileRes.status, IO_STATUS_OK)
  assert.deepEqual(fileRes.payload, fileBytes.subarray(70, 120))
  assert.equal(fetchedHex.length, 2, 'Chunked file read should fetch root once + 1 leaf chunk')

  // Overflowing u64 offset (> Number.MAX_SAFE_INTEGER) is rejected cleanly as IO_STATUS_INVALID.
  const badRes = await sendStorageRead(104, fileCid.hash, fileCid.key, BigInt(Number.MAX_SAFE_INTEGER) + 1n, 16, true)
  assert.equal(badRes.status, IO_STATUS_INVALID)

  io.dispose()
})

test('a game keeps its own settings on the device, the same for every world and role', async () => {
  const kept = new Map<string, string>()
  const settings = localGameSettings(() => ({ getItem: k => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v) }))
  const open = (gameId: string) =>
    new SandboxHostIo({
      gameId,
      eagerAssetCount: 0,
      eagerBytes: 0,
      lazyAssetPaths: [],
      getPermissions: () => ({ ...DEFAULT_GAME_PERMISSIONS, storageRead: false, storageWrite: false }),
      requestPermission: async () => assert.fail('settings never ask'),
      deliverAsset: async () => true,
      extraStorage: new MemoryGameExtraStorage(),
      settings,
    })
  const ask = async (io: SandboxHostIo, op: number, payload = new Uint8Array(0)) => {
    io.handleIoOut(encodeIoRequest(1, op, payload))
    return decodeIoIn(await waitForIoIn(io, 65536))[0]
  }
  const alone = open('npub/game')
  assert.equal((await ask(alone, IO_OP_SETTINGS_READ)).status, IO_STATUS_NOT_FOUND)
  const chosen = Uint8Array.of(1, 200, 0, 255, 7)
  assert.equal((await ask(alone, IO_OP_SETTINGS_WRITE, chosen)).status, IO_STATUS_OK)
  assert.equal((await ask(alone, IO_OP_SETTINGS_WRITE)).status, IO_STATUS_INVALID)
  assert.equal((await ask(alone, IO_OP_SETTINGS_WRITE, new Uint8Array(MAX_GAME_SETTINGS + 1))).status, IO_STATUS_INVALID)
  const guest = await ask(open('npub/game'), IO_OP_SETTINGS_READ)
  assert.equal(guest.status, IO_STATUS_OK)
  assert.deepEqual(guest.payload, chosen)
  assert.equal((await ask(open('npub/other'), IO_OP_SETTINGS_READ)).status, IO_STATUS_NOT_FOUND)

  const full = localGameSettings(() => ({ getItem: () => null, setItem: () => { throw Error('full') } }))
  assert.equal(full.write('npub/game', chosen), false)
})
