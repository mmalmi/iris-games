import { fromHex } from '@hashtree/core'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { npubEncode } from 'nostr-tools/nip19'
import { gameQuery, listingPath, manifestHash, playPath } from '../src/haps-address.ts'
import { catalog, json, upload } from './haps-fixture.ts'

// Hand-assembled zero-import wasm-v1 module:
// - exports memory (min 2, default max 4 pages), init(seed, role) -> 64, step(dt) -> 1, write_save, load_save
// - populates AbiHeader at byte 64, animated sky gradient in SceneState at byte 512,
//   and draws a HUD rectangle so canvas rendering and live streaming always produce changing frames.
export function buildTestWasm(options?: { requestMenu?: boolean; maxPages?: number; saveBytes?: number }): Uint8Array {
  const requestMenu = options?.requestMenu ?? false
  const saveBytes = options?.saveBytes ?? 0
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
  const sleb = (n: number) => {
    const out: number[] = []
    for (;;) {
      let b = n & 0x7f
      n >>= 7
      const done = (n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0)
      if (!done) b |= 0x80
      out.push(b)
      if (done) break
    }
    return out
  }
  const section = (id: number, body: number[]) => bytes.push(id, ...uleb(body.length), ...body)
  const str = (s: string) => [s.length, ...Array.from(s, (c) => c.charCodeAt(0))]
  const i32Const = (v: number) => [0x41, ...sleb(v)]
  const i32Load = (offset: number) => [0x28, 2, ...uleb(offset)]
  const i32Store = (offset: number) => [0x36, 2, ...uleb(offset)]

  // Types: 0 = (i32, i32) -> i32; 1 = (f32) -> i32; 2 = () -> i32; 3 = (i32) -> i32
  section(1, [
    4,
    0x60, 2, 0x7f, 0x7f, 1, 0x7f,
    0x60, 1, 0x7d, 1, 0x7f,
    0x60, 0, 1, 0x7f,
    0x60, 1, 0x7f, 1, 0x7f,
  ])
  section(3, [4, 0, 1, 2, 3])
  section(5, [1, 1, 2, ...uleb(options?.maxPages ?? 4)])
  section(7, [
    5,
    ...str('memory'), 2, 0,
    ...str('init'), 0, 0,
    ...str('step'), 0, 1,
    ...str('write_save'), 0, 2,
    ...str('load_save'), 0, 3,
  ])

  const initCode: number[] = [
    0,
    ...i32Const(64), ...i32Const(0x5741534d), ...i32Store(0),
    ...i32Const(64), ...i32Const(1), ...i32Store(4),
    ...i32Const(64), ...i32Const(256), ...i32Store(8),
    ...i32Const(64), ...i32Const(512), ...i32Store(12),
    ...i32Const(64), ...i32Const(1024), ...i32Store(40),
    ...i32Const(64), ...i32Const(4096), ...i32Store(56),
    ...i32Const(64), ...i32Const(4096), ...i32Store(60),
    ...i32Const(64), ...i32Const(8192), ...i32Store(68),
    ...i32Const(64), ...i32Const(4096), ...i32Store(72),
    ...i32Const(64), ...i32Const(12288), ...i32Store(80),
    ...i32Const(64), ...i32Const(1024), ...i32Store(84),
    ...i32Const(512), ...i32Const(2), ...i32Store(76),
    ...i32Const(512), ...i32Const(0xffcc6622 | 0), ...i32Store(100),
    ...i32Const(512), ...i32Const(0xffffcc99 | 0), ...i32Store(104),
    ...i32Const(64),
    0x0b,
  ]

  // local 1 (i32) = animated frame counter stored at memory[16]
  const stepCode: number[] = [
    1, 1, 0x7f,
    // local1 = (memory[16] + 1) & 0xff; memory[16] = local1
    ...i32Const(16), ...i32Load(0), ...i32Const(1), 0x6a, ...i32Const(0xff), 0x71,
    0x22, 1, // local.tee 1
    ...i32Const(16), 0x20, 1, ...i32Store(0),
    0x1a, // drop tee result
    // skyTop = 0xffcc0000 | (local1 << 8) | (local1 ^ 0x55)
    ...i32Const(512),
    ...i32Const(0xffcc0000 | 0),
    0x20, 1, ...i32Const(8), 0x74, 0x72, // | (local1 << 8)
    0x20, 1, ...i32Const(0x55), 0x73, 0x72, // | (local1 ^ 0x55)
    ...i32Store(100),
    // skyHorizon = 0xff00cc00 | ((0xff - local1) << 16) | local1
    ...i32Const(512),
    ...i32Const(0xff00cc00 | 0),
    ...i32Const(0xff), 0x20, 1, 0x6b, ...i32Const(16), 0x74, 0x72,
    0x20, 1, 0x72,
    ...i32Store(104),
    // HUD_RECT at 1024 (24 bytes)
    ...i32Const(1024), ...i32Const(1), ...i32Store(0),
    ...i32Const(1024), ...i32Const(0x41a00000), ...i32Store(4),
    ...i32Const(1024), ...i32Const(0x41a00000), ...i32Store(8),
    ...i32Const(1024), ...i32Const(0x42c80000), ...i32Store(12),
    ...i32Const(1024), ...i32Const(0x42200000), ...i32Store(16),
    ...i32Const(1024), ...i32Const(0xff78ffd5 | 0), ...i32Store(20),
    ...i32Const(64), ...i32Const(24), ...i32Store(44),
    ...(requestMenu
      ? [
          ...i32Const(256), ...i32Load(24), ...i32Const(16), 0x71,
          0x04, 0x40, ...i32Const(9), 0x0f, 0x0b,
        ]
      : []),
    ...i32Const(1),
    0x0b,
  ]

  const writeSaveCode: number[] =
    saveBytes > 0
      ? [0, ...i32Const(12288), ...i32Const(0x574f524c), ...i32Store(0), ...i32Const(saveBytes), 0x0b]
      : [0, ...i32Const(0), 0x0b]
  const loadSaveCode: number[] = [0, ...i32Const(1), 0x0b]

  section(10, [
    4,
    ...uleb(initCode.length), ...initCode,
    ...uleb(stepCode.length), ...stepCode,
    ...uleb(writeSaveCode.length), ...writeSaveCode,
    ...uleb(loadSaveCode.length), ...loadSaveCode,
  ])

  return new Uint8Array(bytes)
}

export function makeWasmFiles(options?: {
  title?: string
  objective?: string
  multiplayer?: boolean
  netMode?: 'host' | 'mesh' | 'elected'
  maxPlayers?: number
  memoryMiB?: number
  touchControls?: 'none' | 'dpad' | 'fps'
  controls?: { action: string; key: string }[]
  assets?: Record<string, Uint8Array>
  requestMenu?: boolean
}): Record<string, Uint8Array> {
  const assets = options?.assets ?? {}
  const assetPaths = Object.keys(assets)
  const manifest: Record<string, unknown> = {
    engine: 'wasm-v1',
    title: options?.title ?? 'Star Catch',
    objective: options?.objective ?? 'Catch five stars in a row.',
  }
  if (options?.memoryMiB) manifest.memoryMiB = options.memoryMiB
  if (options?.multiplayer) manifest.multiplayer = true
  if (options?.netMode) manifest.netMode = options.netMode
  if (options?.maxPlayers) manifest.maxPlayers = options.maxPlayers
  if (options?.touchControls) manifest.touchControls = options.touchControls
  if (options?.controls) manifest.controls = options.controls
  if (assetPaths.length) manifest.assets = assetPaths
  return {
    'game.json': json(manifest),
    'game.wasm': buildTestWasm({ requestMenu: options?.requestMenu, maxPages: options?.memoryMiB && options.memoryMiB * 16 }),
    ...assets,
  }
}

export type PublishedWasmGame = {
  key: Uint8Array
  author: string
  npub: string
  name: string
  title: string
  description: string
  version: string
  manifest: string
  nhash: string
  payload: string
  listingPath: string
  unpinnedPlayPath: string
  playPath: string
  legacyPlayPath: string
  releaseEvent: Event
  listingEvent: Event
  getBlock: (hex: string) => Promise<Uint8Array | null>
  getDirectBlock: (hex: string) => Uint8Array | null
}

export async function buildPublishedWasmGame(options?: {
  key?: Uint8Array
  name?: string
  title?: string
  description?: string
  objective?: string
  version?: string
  multiplayer?: boolean
  netMode?: 'host' | 'mesh' | 'elected'
  maxPlayers?: number
  touchControls?: 'none' | 'dpad' | 'fps'
  memoryMiB?: number
  /** Another program than the plain test game. */
  wasm?: Uint8Array
  icon?: string
  images?: string[]
  repository?: string
  source?: { git: string; rev: string }
  createdAt?: number
  tags?: string[][]
}): Promise<PublishedWasmGame> {
  const key = options?.key ?? generateSecretKey()
  const author = getPublicKey(key)
  const npub = npubEncode(author)
  const name = options?.name ?? 'star-catch'
  const title = options?.title ?? 'Star Catch'
  const description = options?.description ?? options?.objective ?? 'Catch five stars in a row.'
  const version = options?.version ?? '1.0.0'
  const createdAt = options?.createdAt ?? Math.floor(Date.now() / 1000)

  const files = makeWasmFiles({
    title,
    objective: options?.objective ?? description,
    multiplayer: options?.multiplayer,
    netMode: options?.netMode,
    maxPlayers: options?.maxPlayers,
    touchControls: options?.touchControls,
    memoryMiB: options?.memoryMiB,
  })
  if (options?.wasm) files['game.wasm'] = options.wasm
  const { blocks, release, put } = await catalog(files, {
    name,
    version,
    ...(options?.source ? { source: options.source } : {}),
  })
  const releaseEvent = finalizeEvent(
    {
      kind: 30078,
      created_at: createdAt,
      tags: [['d', `haps/release/${name}/${version}/iris-game-v1`]],
      content: JSON.stringify(release),
    },
    key,
  )
  const releaseCid = await put(json(releaseEvent))
  const { payload, store } = await upload(blocks)
  const nhash = manifestHash(release.manifest)

  const listingTags: string[][] = [
    ['d', name],
    ['name', title],
    ['t', 'haps'],
    ['t', 'iris-game'],
    ['haps_head', '1'],
    ...(options?.icon ? [['icon', options.icon]] : []),
    ...(options?.repository ? [['repository', options.repository]] : []),
    ...(options?.images ?? []).map((img) => ['image', img]),
    ...(options?.tags ?? []),
  ]
  const listingEvent = finalizeEvent(
    {
      kind: 32267,
      created_at: createdAt,
      tags: listingTags,
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload,
        description,
        card: releaseCid,
        releases: [
          {
            version,
            id: releaseEvent.id,
            cid: releaseCid,
            target: 'iris-game-v1',
          },
        ],
      }),
    },
    key,
  )

  return {
    key,
    author,
    npub,
    name,
    title,
    description,
    version,
    manifest: release.manifest,
    nhash,
    payload,
    listingPath: listingPath({ author, name }),
    unpinnedPlayPath: playPath({ author, name }),
    playPath: playPath({ author, name }),
    legacyPlayPath: '/' + gameQuery({ author, name }),
    releaseEvent,
    listingEvent,
    getBlock: async (hex: string) =>
      (await store.get(fromHex(hex))) ??
      blocks.get('blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4)) ??
      null,
    getDirectBlock: (hex: string) =>
      blocks.get('blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4)) ?? null,
  }
}
