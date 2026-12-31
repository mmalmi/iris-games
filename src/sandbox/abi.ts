export const ABI_MAGIC = 0x5741534d // "WASM"
export const ABI_VERSION = 1
export const ABI_HEADER_BYTES = 128
export const INPUT_BYTES = 128
// Optional raw touch buffer for games that draw their own touch controls.
export const TOUCH_BYTES = 128
export const TOUCH_MAX = 10
export const TOUCH_BEGAN = 1
export const TOUCH_ENDED = 2
export const SCENE_BYTES = 128
export const DRAW_BYTES = 80
export const AUDIO_BYTES = 20
export const VERTEX_BYTES = 36
export const SKINNED_VERTEX_BYTES = 44
export const TANGENT_VERTEX_BYTES = 52
export const SKINNED_TANGENT_VERTEX_BYTES = 60
export const MAX_MATERIAL_SHADERS = 15
export const DEFAULT_GPU_UNIFORMS = 4096
// Exact 64 KiB WebGPU minimum maxUniformBufferBindingSize minus the 80 B host header.
export const MAX_GPU_UNIFORMS = 65456
export const DEFAULT_GPU_LIGHTS = 1024
export const MAX_GPU_LIGHTS = 65536
export const MAX_GPU_PALETTE = 1024 * 1024

export const MAX_DRAWS = 65536
export const MAX_MESHES = 32768
export const MAX_VERTICES_PER_MESH = 1048576
export const MAX_INDICES_PER_MESH = 3145728
export const MAX_TEXTURES = 1024
export const MAX_TEXTURE_DIM = 8192
export const MAX_AUDIO_CUES = 128
export const MAX_PCM_FRAMES = 16384
export const MAX_HUD_BYTES = 1024 * 1024
export const MAX_HUD_OPS = 8192
export const MAX_HUD_TEXT_BYTES = 1024
export const MAX_MESH_OPS_BYTES = 1024 * 1024
export const MAX_MESH_OPS = 8192
export const MAX_TEX_OPS_BYTES = 16384
export const MAX_TEX_OPS = 1024
export const MAX_STEP_UPLOAD_BYTES = 128 * 1024 * 1024
export const MAX_NET_BYTES = 1024 * 1024
export const MAX_NET_PACKET = 65000
export const MAX_SAVE_BYTES = 4 * 1024 * 1024
export const MAX_IO_BYTES = 1024 * 1024
export const MAX_IO_PAYLOAD = 240 * 1024
export const MAX_IO_OUT_FRAMES = 128
export const MAX_WORLD_TREE_BYTES = 1024 * 1024 * 1024
export const MAX_WORLD_FILE_BYTES = 64 * 1024 * 1024
export const MAX_WORLD_FILES = 65_536
export const MAX_WORLD_READ_CHUNK = MAX_IO_PAYLOAD - 8

export const IO_OP_PKG_LOAD = 1
export const IO_OP_PKG_READ = 2
export const IO_OP_STORAGE_READ = 3
export const IO_OP_STORAGE_WRITE = 4
export const IO_OP_STATUS = 5
export const IO_OP_RETAIN = 6
export const IO_OP_RELEASE = 7
export const IO_OP_RESOLVE = 8
export const IO_OP_SOCIAL_GRAPH = 9
export const IO_OP_PICK_MODEL = 10
export const IO_OP_NOSTR_PROFILES = 11
export const IO_OP_UPLOAD_FILE = 12
export const IO_OP_WORLD_LIST = 13
export const IO_OP_WORLD_READ = 14
export const IO_OP_WORLD_WRITE = 15
export const IO_OP_WORLD_DELETE = 16
export const IO_OP_PUBLIC_WORLD_PUBLISH = 17
export const IO_OP_PUBLIC_WORLD_READ = 18
export const IO_OP_SETTINGS_READ = 19
export const IO_OP_SETTINGS_WRITE = 20
export const IO_OP_COMPUTE = 21
export const MAX_COMPUTE_IN_FLIGHT = 128

export const IO_STATUS_OK = 0
export const IO_STATUS_NOT_FOUND = 1
export const IO_STATUS_DENIED = 2
export const IO_STATUS_INVALID = 3
export const IO_STATUS_QUOTA = 4
export const IO_STATUS_ERROR = 5

export const IO_PERM_NETWORKING = 1 << 0
export const IO_PERM_STORAGE_READ = 1 << 1
export const IO_PERM_STORAGE_WRITE = 1 << 2
export const IO_PERM_SOCIAL_GRAPH = 1 << 3

export const STEP_RENDER = 1 << 0
export const STEP_POINTER_LOCK = 1 << 1
export const STEP_SAVE_DIRTY = 1 << 2
export const STEP_OPEN_MULTIPLAYER = 1 << 3
export const STEP_QUIT = 1 << 4
export const STEP_TOUCH_GESTURES = 1 << 5
export const STEP_TEXT_INPUT = 1 << 6
export const STEP_TOUCH_POINTS = 1 << 7

export const MESH_OP_UPLOAD = 1
export const MESH_OP_DELETE = 2
export const MESH_OP_INSTANCES = 3
export const MAX_INSTANCES_PER_GROUP = 65536
export const TEX_OP_UPLOAD = 1

export const MESH_ALPHA_CUTOUT = 1 << 0
export const MESH_TRANSLUCENT = 1 << 1
export const MESH_UNLIT = 1 << 2
export const MESH_DOUBLE_SIDED = 1 << 3
export const MESH_LINES = 1 << 4
export const MESH_SKINNED = 1 << 5
export const MESH_TANGENT = 1 << 6
export const MESH_PROJECTED = 1 << 7
export const MESH_MATERIAL_SHIFT = 8
export const MESH_MATERIAL_MASK = 0xf << MESH_MATERIAL_SHIFT
export const MESH_SHADER_TAG_SHIFT = 16
export const MESH_SHADER_TAG_MASK = (0xffff << MESH_SHADER_TAG_SHIFT) >>> 0

export const DRAW_TRANSLUCENT = 1 << 0
export const DRAW_UNLIT = 1 << 1
export const DRAW_DOUBLE_SIDED = 1 << 2
export const DRAW_OVERLAY = 1 << 3
export const DRAW_ALPHA_CUTOUT = 1 << 4
export const DRAW_LINES = 1 << 5
export const DRAW_ALT_SOLID = 1 << 6
export const DRAW_LEAN = 1 << 7
export const DRAW_SKY = 1 << 8
export const DRAW_MATERIAL_SHIFT = 16
export const DRAW_MATERIAL_MASK = 0xf << DRAW_MATERIAL_SHIFT
export const DRAW_INDIRECT_GROUP = 1 << 30

export const TEX_NEAREST = 1 << 0
export const TEX_REPEAT = 1 << 1
export const TEX_MIPMAP = 1 << 2
export const TEX_INDEXED = 1 << 3
export const TEX_BC7 = 1 << 4
export const TEX_ASTC_4X4 = 1 << 5
export const TEX_BC3 = 1 << 6
export const TEX_COMPRESSED_MASK = TEX_BC7 | TEX_ASTC_4X4 | TEX_BC3

export function vertexStride(flags: number): number {
  return VERTEX_BYTES + ((flags & MESH_SKINNED) !== 0 ? 8 : 0) + ((flags & MESH_TANGENT) !== 0 ? 16 : 0)
}

export function compressedTextureBytes(width: number, height: number, mipmap: boolean): number {
  let total = 0
  let w = width
  let h = height
  const levels = mipmap ? 1 + Math.floor(Math.log2(Math.max(w, h))) : 1
  for (let i = 0; i < levels; i++) {
    total += Math.ceil(w / 4) * Math.ceil(h / 4) * 16
    w = Math.max(1, w >> 1)
    h = Math.max(1, h >> 1)
  }
  return total
}

export const HUD_RECT = 1
export const HUD_SPRITE = 2
export const HUD_TEXT = 3
export const HUD_CLIP = 4

export const NET_DATA = 0
export const NET_JOIN = 1
export const NET_LEAVE = 2
export const NET_BROADCAST = 0xffff

export const ROLE_SOLO = 0
export const ROLE_HOST = 1
export const ROLE_CLIENT = 2
export const ROLE_MESH = 3

export const INPUT_WORLD_ONLY_LOAD = 1 << 3
export const INPUT_MULTIPLAYER_MENU = 1 << 4
export const INPUT_QUIT = 1 << 5
export const INPUT_HUD_PEER_TOKENS = 1 << 6
export const INPUT_TEX_INDEXED = 1 << 7
export const INPUT_SKIP_RENDER = 1 << 8
export const INPUT_PICK_MODEL = 1 << 9
export const INPUT_UNIX_SECONDS = 1 << 11
export const INPUT_HUD_CLIP = 1 << 12
export const INPUT_TEXT_INPUT = 1 << 13
export const INPUT_UPLOAD_FILE = 1 << 14
export const INPUT_WORLD_TREE = 1 << 15
export const INPUT_TOUCH_POINTS = 1 << 16
export const INPUT_PUBLIC_WORLDS = 1 << 17
export const INPUT_MANY_REQUESTS = 1 << 18
export const INPUT_TEX_BC = 1 << 19
export const INPUT_TEX_ASTC = 1 << 20
export const INPUT_MESH_TANGENT = 1 << 21
export const INPUT_COMPUTE = 1 << 22
export const INPUT_GPU_INDIRECT = 1 << 23
/** The item picker returns a model with its skeleton (`IMD3`) to a game that asks for one. */
export const INPUT_PICK_RIG = 1 << 24

// Renderer selected for games with custom shaders. Older players leave both bits clear.
export const INPUT_WEBGL = 1 << 25
export const INPUT_WEBGPU = 1 << 26
export const INPUT_RENDERER_MASK = INPUT_WEBGL | INPUT_WEBGPU
export const INPUT_WEBGL_MANUAL = 3 << 25

export const SCENE_WEBGL_DETAIL = 1 << 2
export const SCENE_GPU = 1 << 8
export const SCENE_GPU_PALETTE = 1 << 9
// 2-bit internal 3D render-resolution mode in SceneState.flags [10..12]:
// 0 = Auto (adaptive RenderScale), 1 = Native (100%), 2 = 75%, 3 = 50%.
export const SCENE_RES_SHIFT = 10
export const SCENE_RES_MASK = 3 << SCENE_RES_SHIFT
export const SCENE_RES_AUTO = 0 << SCENE_RES_SHIFT
export const SCENE_RES_NATIVE = 1 << SCENE_RES_SHIFT
export const SCENE_RES_75 = 2 << SCENE_RES_SHIFT
export const SCENE_RES_50 = 3 << SCENE_RES_SHIFT
// 2-bit shader quality ceiling hint in SceneState.flags [12..14] for `tierVariants`:
// 0 = Full/Ultra (MAX_TIER=3), 1 = Low (MAX_TIER=0), 2 = Med (MAX_TIER=1), 3 = High (MAX_TIER=2).
export const SCENE_GPU_TIER_SHIFT = 12
export const SCENE_GPU_TIER_MASK = 3 << SCENE_GPU_TIER_SHIFT
export const SCENE_GPU_TIER_FULL = 0 << SCENE_GPU_TIER_SHIFT
export const SCENE_GPU_TIER_LOW = 1 << SCENE_GPU_TIER_SHIFT
export const SCENE_GPU_TIER_MED = 2 << SCENE_GPU_TIER_SHIFT
export const SCENE_GPU_TIER_HIGH = 3 << SCENE_GPU_TIER_SHIFT

const HUD_PEER_TOKEN_RE = /\x1e(\d{1,5}):([^\x1e\x1f]*)\x1f/g

export function resolveHudText(
  text: string,
  flags: number,
  names?: ReadonlyMap<number, string>,
): { text: string; peerReplaced: boolean } {
  // Bits 2..7 hold peer ID + 1. Zero preserves ordinary HUD text (with optional inline peer tokens).
  const ref = flags >>> 2
  if (ref) {
    const name = names?.get(ref - 1)
    return { text: name || text, peerReplaced: Boolean(name) }
  }
  if (text.includes('\x1e')) {
    const resolved = text.replace(HUD_PEER_TOKEN_RE, (_m, rawId: string, fallback: string) => {
      const id = Number(rawId)
      return names?.get(id) || fallback
    })
    return { text: resolved, peerReplaced: false }
  }
  return { text, peerReplaced: false }
}

export const KEY_LO: Record<string, number> = {
  KeyW: 0,
  KeyA: 1,
  KeyS: 2,
  KeyD: 3,
  Space: 4,
  ShiftLeft: 5,
  ShiftRight: 5,
  ControlLeft: 6,
  ControlRight: 6,
  KeyE: 7,
  KeyQ: 8,
  KeyF: 9,
  KeyR: 10,
  KeyC: 11,
  KeyG: 12,
  KeyB: 13,
  KeyI: 14,
  Tab: 15,
  ArrowUp: 16,
  ArrowDown: 17,
  ArrowLeft: 18,
  ArrowRight: 19,
  Enter: 20,
  Escape: 21,
  Digit1: 22,
  Digit2: 23,
  Digit3: 24,
  Digit4: 25,
  Digit5: 26,
  Digit6: 27,
  Digit7: 28,
  Digit8: 29,
  Digit9: 30,
  Digit0: 31,
}

export const KEY_HI: Record<string, number> = {
  KeyX: 0,
  KeyZ: 1,
  KeyV: 2,
  KeyH: 3,
  KeyM: 4,
  KeyN: 5,
  KeyK: 6,
  KeyL: 7,
  KeyO: 8,
  KeyU: 9,
  KeyY: 10,
  BracketLeft: 11,
  BracketRight: 12,
  Minus: 13,
  Equal: 14,
  Backspace: 15,
  KeyJ: 16,
  KeyP: 17,
  KeyT: 18,
  Slash: 19,
  Period: 20,
  Comma: 21,
  Backquote: 22,
  CapsLock: 23,
}

export type AbiHeader = {
  inputPtr: number
  scenePtr: number
  meshOpsPtr: number
  meshOpsLen: number
  texOpsPtr: number
  texOpsLen: number
  drawsPtr: number
  drawsCount: number
  hudPtr: number
  hudLen: number
  audioPtr: number
  audioCount: number
  netInPtr: number
  netInCap: number
  netInLen: number
  netOutPtr: number
  netOutCap: number
  netOutLen: number
  savePtr: number
  saveCap: number
  pcmPtr: number
  pcmFrames: number
  pcmRate: number
  ioInPtr: number
  ioInCap: number
  ioInLen: number
  ioOutPtr: number
  ioOutCap: number
  ioOutLen: number
  /** `TouchState` offset, or 0 when the game has none. */
  touchPtr: number
}

export type InputPacket = {
  width: number
  height: number
  dpr: number
  flags: number
  keysLo: number
  keysHi: number
  keysPressedLo: number
  keysPressedHi: number
  mouseDx: number
  mouseDy: number
  mouseX: number
  mouseY: number
  wheelY: number
  mouseButtons: number
  touchMoveX: number
  touchMoveY: number
  netRole: number
  netPeerId: number
  netPeerCount: number
  netConnected: number
  timeMs: number
  text?: Uint8Array
  textFlags?: number
  /** Active host compute-worker pool size (`0..=255`), written at InputState byte 94. */
  computeWorkers?: number
  /** Raw canvas touches as `[id, flags, x, y]` quads in CSS pixels, sent only while the game owns touch input. */
  touches?: number[]
}

export type NetInMessage = {
  peerId: number
  kind: number
  flags?: number
  payload?: Uint8Array
}

export type NetOutMessage = {
  target: number
  reliable: boolean
  channel: number
  payload: Uint8Array
}

export type MeshUpload = {
  op: typeof MESH_OP_UPLOAD
  meshId: number
  texId: number
  flags: number
  vertices: ArrayBuffer
  vertexCount: number
  indices?: ArrayBuffer
  indexCount: number
}

export type MeshDelete = {
  op: typeof MESH_OP_DELETE
  meshId: number
}

export type MeshInstances = {
  op: typeof MESH_OP_INSTANCES
  groupId: number
  texId: number
  auxId: number
  targetMeshId: number
  flags: number
  instances: ArrayBuffer
  instanceCount: number
}

export type MeshOp = MeshUpload | MeshDelete | MeshInstances

export type TexUpload = {
  texId: number
  width: number
  height: number
  flags: number
  rgba: ArrayBuffer
}

export type SceneData = {
  uniforms?: Uint8Array
  viewProj: Float32Array
  cameraPos: [number, number, number]
  flags: number
  sunDir: [number, number, number]
  fogNear: number
  fogFar: number
  skyTop: number
  skyHorizon: number
  fogColor: number
  sunColor: number
  ambientColor: number
}

export type HudCommand =
  | { op: typeof HUD_RECT; x: number; y: number; w: number; h: number; rgba: number }
  | {
      op: typeof HUD_SPRITE
      texId: number
      x: number
      y: number
      w: number
      h: number
      u0: number
      v0: number
      u1: number
      v1: number
      rgba: number
    }
  | {
      op: typeof HUD_TEXT
      align: number
      flags: number
      x: number
      y: number
      size: number
      rgba: number
      text: string
    }
  | { op: typeof HUD_CLIP; x: number; y: number; w: number; h: number }

export type AudioCueData = {
  kind: number
  freq: number
  durMs: number
  gain: number
  pan: number
}

export type IoRequest = {
  reqId: number
  op: number
  flags: number
  payload: Uint8Array
}

export type IoResponse = {
  reqId: number
  status: number
  op: number
  payload?: Uint8Array
}

export type FramePacket = {
  stepFlags: number
  scene?: SceneData
  draws?: ArrayBuffer
  drawsCount: number
  meshOps: MeshOp[]
  texOps: TexUpload[]
  hudOps: HudCommand[]
  hudUnchanged?: boolean
  audioCues: AudioCueData[]
  pcm?: ArrayBuffer
  pcmRate?: number
  netOut?: ArrayBuffer
  ioOut?: ArrayBuffer
  freshInput?: boolean
  stepMs?: number
  memoryBytes?: number
}

const utf8 = new TextDecoder('utf-8', { fatal: false })

export function align4(n: number) {
  return (n + 3) & ~3
}

export function takePooledBuffer(pool: ArrayBuffer[] | undefined, byteLen: number): ArrayBuffer {
  if (pool) {
    for (let i = pool.length - 1; i >= 0; i--) {
      const buf = pool[i]
      if (buf.byteLength === byteLen) {
        pool[i] = pool[pool.length - 1]
        pool.pop()
        return buf
      }
      if (buf.byteLength === 0) {
        pool[i] = pool[pool.length - 1]
        pool.pop()
      }
    }
  }
  return new ArrayBuffer(byteLen)
}

/**
 * Reuse a pooled ArrayBuffer whose capacity fits `byteLen` without hoarding oversized buffers.
 * Callers must pass an explicit byte range (`new Uint8Array(buf, 0, byteLen)`) when reading/uploading.
 */
export function takeReusableBuffer(pool: ArrayBuffer[] | undefined, byteLen: number): ArrayBuffer {
  if (byteLen === 0) return new ArrayBuffer(0)
  if (pool && pool.length > 0) {
    const maxCap = Math.max(65_536, byteLen * 2)
    let bestIdx = -1
    let bestLen = Infinity
    for (let i = pool.length - 1; i >= 0; i--) {
      const buf = pool[i]
      const len = buf.byteLength
      if (len === 0) {
        pool[i] = pool[pool.length - 1]
        pool.pop()
        continue
      }
      if (len === byteLen) {
        pool[i] = pool[pool.length - 1]
        pool.pop()
        return buf
      }
      if (len > byteLen && len <= maxCap && len < bestLen) {
        bestLen = len
        bestIdx = i
      }
    }
    if (bestIdx >= 0) {
      const buf = pool[bestIdx]
      pool[bestIdx] = pool[pool.length - 1]
      pool.pop()
      return buf
    }
  }
  return new ArrayBuffer(byteLen)
}

export function checkSlice(memLen: number, ptr: number, len: number, align = 1) {
  if (
    !Number.isSafeInteger(ptr) ||
    !Number.isSafeInteger(len) ||
    ptr < 0 ||
    len < 0 ||
    ptr % align !== 0 ||
    ptr + len > memLen
  ) {
    throw Error('ABI out-of-bounds memory access')
  }
}

export function readHeader(view: DataView, base: number): AbiHeader {
  checkSlice(view.byteLength, base, ABI_HEADER_BYTES, 8)
  const magic = view.getUint32(base + 0, true)
  const version = view.getUint32(base + 4, true)
  if (magic !== ABI_MAGIC || version !== ABI_VERSION) {
    throw Error('Invalid wasm-v1 ABI header')
  }
  const inputPtr = view.getUint32(base + 8, true)
  const scenePtr = view.getUint32(base + 12, true)
  const meshOpsPtr = view.getUint32(base + 16, true)
  const meshOpsLen = view.getUint32(base + 20, true)
  const texOpsPtr = view.getUint32(base + 24, true)
  const texOpsLen = view.getUint32(base + 28, true)
  const drawsPtr = view.getUint32(base + 32, true)
  const drawsCount = view.getUint32(base + 36, true)
  const hudPtr = view.getUint32(base + 40, true)
  const hudLen = view.getUint32(base + 44, true)
  const audioPtr = view.getUint32(base + 48, true)
  const audioCount = view.getUint32(base + 52, true)
  const netInPtr = view.getUint32(base + 56, true)
  const netInCap = view.getUint32(base + 60, true)
  const netInLen = view.getUint32(base + 64, true)
  const netOutPtr = view.getUint32(base + 68, true)
  const netOutCap = view.getUint32(base + 72, true)
  const netOutLen = view.getUint32(base + 76, true)
  const savePtr = view.getUint32(base + 80, true)
  const saveCap = view.getUint32(base + 84, true)
  const pcmPtr = view.getUint32(base + 88, true)
  const pcmFrames = view.getUint32(base + 92, true)
  const pcmRate = view.getUint32(base + 96, true)
  const ioInPtr = view.getUint32(base + 100, true)
  const ioInCap = view.getUint32(base + 104, true)
  const ioInLen = view.getUint32(base + 108, true)
  const ioOutPtr = view.getUint32(base + 112, true)
  const ioOutCap = view.getUint32(base + 116, true)
  const ioOutLen = view.getUint32(base + 120, true)
  // Older games leave this word zero. Ignore a value that cannot hold a TouchState.
  const rawTouchPtr = view.getUint32(base + 124, true)
  const touchPtr =
    rawTouchPtr !== 0 && rawTouchPtr % 4 === 0 && rawTouchPtr + TOUCH_BYTES <= view.byteLength ? rawTouchPtr : 0

  checkSlice(view.byteLength, inputPtr, INPUT_BYTES, 4)
  checkSlice(view.byteLength, scenePtr, SCENE_BYTES, 4)
  if (
    netInCap > MAX_NET_BYTES ||
    netOutCap > MAX_NET_BYTES ||
    saveCap > MAX_SAVE_BYTES ||
    ioInCap > MAX_IO_BYTES ||
    ioOutCap > MAX_IO_BYTES
  ) {
    throw Error('ABI buffer capacity exceeds limit')
  }
  if (netInCap > 0) checkSlice(view.byteLength, netInPtr, netInCap, 4)
  if (netOutCap > 0) checkSlice(view.byteLength, netOutPtr, netOutCap, 4)
  if (saveCap > 0) checkSlice(view.byteLength, savePtr, saveCap, 4)
  if (ioInCap > 0) checkSlice(view.byteLength, ioInPtr, ioInCap, 4)
  if (ioOutCap > 0) checkSlice(view.byteLength, ioOutPtr, ioOutCap, 4)

  return {
    inputPtr,
    scenePtr,
    meshOpsPtr,
    meshOpsLen,
    texOpsPtr,
    texOpsLen,
    drawsPtr,
    drawsCount,
    hudPtr,
    hudLen,
    audioPtr,
    audioCount,
    netInPtr,
    netInCap,
    netInLen,
    netOutPtr,
    netOutCap,
    netOutLen,
    savePtr,
    saveCap,
    pcmPtr,
    pcmFrames,
    pcmRate,
    ioInPtr,
    ioInCap,
    ioInLen,
    ioOutPtr,
    ioOutCap,
    ioOutLen,
    touchPtr,
  }
}

/**
 * Writes `TouchState` and marks it valid in `InputState.flags`. Call after `writeInput`.
 * Does nothing for games without a touch buffer or outside touch mode.
 */
export function writeTouches(view: DataView, inputPtr: number, touchPtr: number, input: InputPacket) {
  if (!touchPtr || !(input.flags & 2)) return
  view.setUint32(inputPtr + 12, (view.getUint32(inputPtr + 12, true) | INPUT_TOUCH_POINTS) >>> 0, true)
  const touches = input.touches
  const count = touches ? Math.min(TOUCH_MAX, touches.length >> 2) : 0
  view.setUint32(touchPtr, count, true)
  for (let i = 0; i < count; i++) {
    const at = touchPtr + 4 + i * 12
    view.setUint16(at, touches![i * 4] & 0xffff, true)
    view.setUint16(at + 2, touches![i * 4 + 1] & 0xffff, true)
    view.setFloat32(at + 4, touches![i * 4 + 2], true)
    view.setFloat32(at + 8, touches![i * 4 + 3], true)
  }
}

export function writeInput(view: DataView, ptr: number, input: InputPacket) {
  view.setUint32(ptr + 0, input.width >>> 0, true)
  view.setUint32(ptr + 4, input.height >>> 0, true)
  view.setFloat32(ptr + 8, input.dpr, true)
  const seconds = Math.floor(Date.now() / 1000)
  const clock = seconds > 0 && seconds <= 0xffffffff ? seconds : 0
  const flags = (input.flags & ~INPUT_UNIX_SECONDS) | (clock ? INPUT_UNIX_SECONDS : 0)
  view.setUint32(ptr + 12, flags >>> 0, true)
  view.setUint32(ptr + 16, input.keysLo >>> 0, true)
  view.setUint32(ptr + 20, input.keysHi >>> 0, true)
  view.setUint32(ptr + 24, input.keysPressedLo >>> 0, true)
  view.setUint32(ptr + 28, input.keysPressedHi >>> 0, true)
  view.setFloat32(ptr + 32, input.mouseDx, true)
  view.setFloat32(ptr + 36, input.mouseDy, true)
  view.setFloat32(ptr + 40, input.mouseX, true)
  view.setFloat32(ptr + 44, input.mouseY, true)
  view.setFloat32(ptr + 48, input.wheelY, true)
  view.setUint32(ptr + 52, input.mouseButtons >>> 0, true)
  view.setFloat32(ptr + 56, input.touchMoveX, true)
  view.setFloat32(ptr + 60, input.touchMoveY, true)
  view.setUint32(ptr + 64, input.netRole >>> 0, true)
  view.setUint32(ptr + 68, input.netPeerId >>> 0, true)
  view.setUint32(ptr + 72, input.netPeerCount >>> 0, true)
  view.setUint32(ptr + 76, input.netConnected >>> 0, true)
  view.setFloat64(ptr + 80, input.timeMs, true)
  view.setUint32(ptr + 88, clock, true)
  const textLen = Math.min(32, input.text?.byteLength ?? 0)
  view.setUint8(ptr + 92, textLen)
  view.setUint8(ptr + 93, (input.textFlags ?? 0) & 0xff)
  view.setUint8(ptr + 94, Math.max(0, Math.min(255, (input.computeWorkers ?? 0) | 0)))
  view.setUint8(ptr + 95, 0)
  if (textLen > 0 && input.text) {
    const memBytes = new Uint8Array(view.buffer, view.byteOffset + ptr + 96, 32)
    memBytes.set(input.text.subarray(0, textLen), 0)
    if (textLen < 32) memBytes.fill(0, textLen)
  } else {
    // Zero-fill 32 bytes without allocating a temporary Uint8Array view every frame.
    const base = ptr + 96
    view.setUint32(base, 0, true)
    view.setUint32(base + 4, 0, true)
    view.setUint32(base + 8, 0, true)
    view.setUint32(base + 12, 0, true)
    view.setUint32(base + 16, 0, true)
    view.setUint32(base + 20, 0, true)
    view.setUint32(base + 24, 0, true)
    view.setUint32(base + 28, 0, true)
  }
}

export function packNetIn(messages: NetInMessage[], maxBytes = MAX_NET_BYTES): ArrayBuffer | undefined {
  if (messages.length === 0 || maxBytes < 8) return undefined
  let totalBytes = 0
  let count = 0
  for (let i = 0; i < messages.length; i++) {
    const len = messages[i].payload?.byteLength ?? 0
    if (len > MAX_NET_PACKET) continue
    const total = align4(8 + len)
    if (totalBytes + total > maxBytes) break
    totalBytes += total
    count = i + 1
  }
  if (totalBytes === 0) return undefined
  const buf = new ArrayBuffer(totalBytes)
  const view = new DataView(buf)
  const bytes = new Uint8Array(buf)
  let offset = 0
  for (let i = 0; i < count; i++) {
    const msg = messages[i]
    const payload = msg.payload
    const len = payload?.byteLength ?? 0
    if (len > MAX_NET_PACKET) continue
    const total = align4(8 + len)
    view.setUint16(offset + 0, msg.peerId & 0xffff, true)
    view.setUint8(offset + 2, msg.kind & 0xff)
    view.setUint8(offset + 3, (msg.flags ?? 0) & 0xff)
    view.setUint16(offset + 4, len, true)
    view.setUint16(offset + 6, 0, true)
    if (payload && len > 0) bytes.set(payload, offset + 8)
    offset += total
  }
  return buf
}

export function writeNetInSlab(
  view: DataView,
  bytes: Uint8Array,
  headerBase: number,
  ptr: number,
  cap: number,
  slab: ArrayBuffer | undefined,
) {
  if (!slab || slab.byteLength === 0 || cap === 0) {
    view.setUint32(headerBase + 64, 0, true)
    return
  }
  let copyLen = slab.byteLength
  if (copyLen > cap) {
    // Clip cleanly at the last whole frame that fits inside the game's net_in buffer.
    const srcView = new DataView(slab)
    let off = 0
    while (off + 8 <= slab.byteLength) {
      const len = srcView.getUint16(off + 4, true)
      const total = align4(8 + len)
      if (off + total > cap || off + total > slab.byteLength) break
      off += total
    }
    copyLen = off
  }
  if (copyLen > 0) {
    checkSlice(view.byteLength, ptr, copyLen, 4)
    bytes.set(new Uint8Array(slab, 0, copyLen), ptr)
  }
  view.setUint32(headerBase + 64, copyLen, true)
}

export function writeNetIn(
  view: DataView,
  bytes: Uint8Array,
  headerBase: number,
  ptr: number,
  cap: number,
  messages: NetInMessage[],
) {
  let offset = 0
  for (const msg of messages) {
    const payload = msg.payload
    const len = payload?.byteLength ?? 0
    if (len > MAX_NET_PACKET) continue
    const total = align4(8 + len)
    if (offset + total > cap) break
    view.setUint16(ptr + offset + 0, msg.peerId & 0xffff, true)
    view.setUint8(ptr + offset + 2, msg.kind & 0xff)
    view.setUint8(ptr + offset + 3, (msg.flags ?? 0) & 0xff)
    view.setUint16(ptr + offset + 4, len, true)
    view.setUint16(ptr + offset + 6, 0, true)
    if (payload && len > 0) bytes.set(payload, ptr + offset + 8)
    offset += total
  }
  view.setUint32(headerBase + 64, offset, true)
}

export const MAX_NET_OUT_FRAMES = 2048

export function readNetOutSlab(
  view: DataView,
  bytes: Uint8Array,
  ptr: number,
  len: number,
  cap: number,
): ArrayBuffer | undefined {
  if (len === 0) return undefined
  if (len > cap || len > MAX_NET_BYTES) throw Error('Network outbox overflow')
  checkSlice(view.byteLength, ptr, len, 4)
  let offset = 0
  let frames = 0
  while (offset < len) {
    if (offset + 8 > len) throw Error('Truncated network frame')
    const size = view.getUint16(ptr + offset + 4, true)
    if (size > MAX_NET_PACKET || offset + 8 + size > len) throw Error('Invalid network payload length')
    offset += align4(8 + size)
    if (++frames > MAX_NET_OUT_FRAMES) throw Error('Too many outgoing network frames')
  }
  // Copy the validated outbox region once into a single transferable slab so worker
  // postMessage transfers 1 raw ArrayBuffer with zero JS frame objects.
  return bytes.slice(ptr, ptr + len).buffer
}

export function forEachNetOut(
  input: NetOutMessage[] | ArrayBuffer,
  visit: (target: number, reliable: boolean, channel: number, payload: Uint8Array) => void,
) {
  if (input instanceof ArrayBuffer) {
    const len = input.byteLength
    if (len === 0) return
    const view = new DataView(input)
    const bytes = new Uint8Array(input)
    let offset = 0
    while (offset < len) {
      if (offset + 8 > len) break
      const target = view.getUint16(offset + 0, true)
      const reliable = view.getUint8(offset + 2) !== 0
      const channel = view.getUint8(offset + 3)
      const size = view.getUint16(offset + 4, true)
      if (size > MAX_NET_PACKET || offset + 8 + size > len) break
      visit(target, reliable, channel, bytes.subarray(offset + 8, offset + 8 + size))
      offset += align4(8 + size)
    }
    return
  }
  for (let i = 0; i < input.length; i++) {
    const msg = input[i]
    visit(msg.target, msg.reliable, msg.channel, msg.payload)
  }
}

export function readNetOut(
  view: DataView,
  bytes: Uint8Array,
  ptr: number,
  len: number,
  cap: number,
): NetOutMessage[] {
  const slab = readNetOutSlab(view, bytes, ptr, len, cap)
  if (!slab) return []
  const out: NetOutMessage[] = []
  forEachNetOut(slab, (target, reliable, channel, payload) => {
    out.push({ target, reliable, channel, payload })
  })
  return out
}

export function packIoIn(responses: IoResponse[], maxBytes = MAX_IO_BYTES): { slab?: ArrayBuffer; taken: number } {
  if (responses.length === 0 || maxBytes < 12) return { taken: 0 }
  let totalBytes = 0
  let taken = 0
  for (let i = 0; i < responses.length; i++) {
    const len = responses[i].payload?.byteLength ?? 0
    if (len > MAX_IO_PAYLOAD) {
      if (taken === 0) taken = 1
      break
    }
    const total = align4(12 + len)
    if (totalBytes + total > maxBytes) break
    totalBytes += total
    taken = i + 1
  }
  if (totalBytes === 0) return { taken }
  const buf = new ArrayBuffer(totalBytes)
  const view = new DataView(buf)
  const bytes = new Uint8Array(buf)
  let offset = 0
  for (let i = 0; i < taken; i++) {
    const res = responses[i]
    const payload = res.payload
    const len = payload?.byteLength ?? 0
    if (len > MAX_IO_PAYLOAD) continue
    const total = align4(12 + len)
    view.setUint32(offset + 0, res.reqId >>> 0, true)
    view.setUint16(offset + 4, res.status & 0xffff, true)
    view.setUint16(offset + 6, res.op & 0xffff, true)
    view.setUint32(offset + 8, len >>> 0, true)
    if (payload && len > 0) bytes.set(payload, offset + 12)
    offset += total
  }
  return { slab: buf, taken }
}

export function writeIoInSlab(
  view: DataView,
  bytes: Uint8Array,
  headerBase: number,
  ptr: number,
  cap: number,
  slab: ArrayBuffer | undefined,
) {
  if (!slab || slab.byteLength === 0 || cap === 0) {
    view.setUint32(headerBase + 108, 0, true)
    return
  }
  let copyLen = slab.byteLength
  if (copyLen > cap) {
    const srcView = new DataView(slab)
    let off = 0
    while (off + 12 <= slab.byteLength) {
      const len = srcView.getUint32(off + 8, true)
      const total = align4(12 + len)
      if (off + total > cap || off + total > slab.byteLength) break
      off += total
    }
    copyLen = off
  }
  if (copyLen > 0) {
    checkSlice(view.byteLength, ptr, copyLen, 4)
    bytes.set(new Uint8Array(slab, 0, copyLen), ptr)
  }
  view.setUint32(headerBase + 108, copyLen, true)
}

export function readIoOutSlab(
  view: DataView,
  bytes: Uint8Array,
  ptr: number,
  len: number,
  cap: number,
): ArrayBuffer | undefined {
  if (len === 0) return undefined
  if (len > cap || len > MAX_IO_BYTES) throw Error('Host IO outbox overflow')
  checkSlice(view.byteLength, ptr, len, 4)
  let offset = 0
  let frames = 0
  while (offset < len) {
    if (offset + 12 > len) throw Error('Truncated host IO frame')
    const size = view.getUint32(ptr + offset + 8, true)
    if (size > MAX_IO_PAYLOAD || offset + 12 + size > len) throw Error('Invalid host IO payload length')
    offset += align4(12 + size)
    if (++frames > MAX_IO_OUT_FRAMES) throw Error('Too many host IO requests')
  }
  return bytes.slice(ptr, ptr + len).buffer
}

export function parseIoOut(slab: ArrayBuffer): IoRequest[] {
  const len = slab.byteLength
  if (len === 0) return []
  const view = new DataView(slab)
  const bytes = new Uint8Array(slab)
  const out: IoRequest[] = []
  let offset = 0
  while (offset + 12 <= len) {
    const reqId = view.getUint32(offset + 0, true)
    const op = view.getUint16(offset + 4, true)
    const flags = view.getUint16(offset + 6, true)
    const size = view.getUint32(offset + 8, true)
    if (size > MAX_IO_PAYLOAD || offset + 12 + size > len) break
    out.push({
      reqId,
      op,
      flags,
      payload: bytes.slice(offset + 12, offset + 12 + size),
    })
    offset += align4(12 + size)
  }
  return out
}

export type ComputeJobRequest = {
  reqId: number
  kind: number
  payload: ArrayBuffer
}

/**
 * Splits `IO_OP_COMPUTE` requests out of an `io_out` slab so compute jobs dispatch
 * straight to stateless compute workers without waking main-thread host I/O.
 * Returns the original `slab` untouched (zero copy) when no compute frames are present.
 */
export function splitComputeIoOut(slab: ArrayBuffer): {
  compute: ComputeJobRequest[]
  host?: ArrayBuffer
} {
  const len = slab.byteLength
  if (len === 0) return { compute: [] }
  const view = new DataView(slab)
  const bytes = new Uint8Array(slab)
  let hasCompute = false
  let hostBytes = 0
  let offset = 0
  while (offset + 12 <= len) {
    const op = view.getUint16(offset + 4, true)
    const size = view.getUint32(offset + 8, true)
    if (size > MAX_IO_PAYLOAD || offset + 12 + size > len) break
    const total = align4(12 + size)
    if (op === IO_OP_COMPUTE) hasCompute = true
    else hostBytes += total
    offset += total
  }
  if (!hasCompute) return { compute: [], host: slab }
  const compute: ComputeJobRequest[] = []
  const hostBuf = hostBytes > 0 ? new ArrayBuffer(hostBytes) : undefined
  const hostDst = hostBuf ? new Uint8Array(hostBuf) : undefined
  let hostOff = 0
  offset = 0
  while (offset + 12 <= len) {
    const reqId = view.getUint32(offset + 0, true)
    const op = view.getUint16(offset + 4, true)
    const flags = view.getUint16(offset + 6, true)
    const size = view.getUint32(offset + 8, true)
    if (size > MAX_IO_PAYLOAD || offset + 12 + size > len) break
    const total = align4(12 + size)
    if (op === IO_OP_COMPUTE) {
      compute.push({
        reqId,
        kind: flags,
        payload: bytes.slice(offset + 12, offset + 12 + size).buffer,
      })
    } else if (hostDst) {
      const sliceEnd = Math.min(len, offset + total)
      hostDst.set(bytes.subarray(offset, sliceEnd), hostOff)
      hostOff += total
    }
    offset += total
  }
  return { compute, host: hostBuf }
}

/**
 * Merges an incoming host `io_in` slab with completed compute job responses into a single
 * `io_in` slab bounded by `maxBytes`. Host responses come first; compute responses fill
 * remaining space and any overflow stays queued for the next step.
 */
export function mergeIoInSlabs(
  hostSlab: ArrayBuffer | undefined,
  extra: IoResponse[],
  maxBytes = MAX_IO_BYTES,
): { slab?: ArrayBuffer; taken: number } {
  if (extra.length === 0) return { slab: hostSlab, taken: 0 }
  if (!hostSlab || hostSlab.byteLength === 0) return packIoIn(extra, maxBytes)
  const hostLen = align4(hostSlab.byteLength)
  if (hostLen >= maxBytes) return { slab: hostSlab, taken: 0 }
  const { slab: extraSlab, taken } = packIoIn(extra, maxBytes - hostLen)
  if (!extraSlab || extraSlab.byteLength === 0) return { slab: hostSlab, taken }
  const merged = new ArrayBuffer(hostLen + extraSlab.byteLength)
  const dst = new Uint8Array(merged)
  dst.set(new Uint8Array(hostSlab), 0)
  dst.set(new Uint8Array(extraSlab), hostLen)
  return { slab: merged, taken }
}

export function readScene(
  view: DataView,
  ptr: number,
  transfer?: Transferable[],
  pool?: ArrayBuffer[],
): SceneData {
  checkSlice(view.byteLength, ptr, SCENE_BYTES, 4)
  const flags = view.getUint32(ptr + 76, true)
  let uniforms: Uint8Array | undefined
  if (flags & SCENE_GPU) {
    const start = view.getUint32(ptr + 120, true)
    const size = view.getUint32(ptr + 124, true)
    const maxSize =
      flags & SCENE_GPU_PALETTE ? MAX_GPU_UNIFORMS + MAX_GPU_LIGHTS + MAX_GPU_PALETTE : MAX_GPU_UNIFORMS
    if (size <= maxSize && !(size % 16) && !(start % 4) && start + size <= view.byteLength) {
      if (size === 0) {
        uniforms = new Uint8Array(0)
      } else {
        const buf = takePooledBuffer(pool, size)
        const dst = new Uint8Array(buf)
        dst.set(new Uint8Array(view.buffer, view.byteOffset + start, size))
        uniforms = dst
        if (transfer) transfer.push(buf)
      }
    }
  }
  const viewProj = new Float32Array(16)
  for (let i = 0; i < 16; i++) viewProj[i] = view.getFloat32(ptr + i * 4, true)
  return {
    viewProj,
    cameraPos: [
      view.getFloat32(ptr + 64, true),
      view.getFloat32(ptr + 68, true),
      view.getFloat32(ptr + 72, true),
    ],
    flags,
    ...(uniforms && { uniforms }),
    sunDir: [
      view.getFloat32(ptr + 80, true),
      view.getFloat32(ptr + 84, true),
      view.getFloat32(ptr + 88, true),
    ],
    fogNear: view.getFloat32(ptr + 92, true),
    fogFar: view.getFloat32(ptr + 96, true),
    skyTop: view.getUint32(ptr + 100, true),
    skyHorizon: view.getUint32(ptr + 104, true),
    fogColor: view.getUint32(ptr + 108, true),
    sunColor: view.getUint32(ptr + 112, true),
    ambientColor: view.getUint32(ptr + 116, true),
  }
}

export function readMeshOps(
  view: DataView,
  bytes: Uint8Array,
  ptr: number,
  len: number,
  transfer: Transferable[],
  pool?: ArrayBuffer[],
  budget: { remaining: number } = { remaining: MAX_STEP_UPLOAD_BYTES },
): MeshOp[] {
  if (len === 0) return []
  if (len > MAX_MESH_OPS_BYTES) throw Error('Mesh command buffer too large')
  checkSlice(view.byteLength, ptr, len, 4)
  const ops: MeshOp[] = []
  let offset = 0
  while (offset < len) {
    if (offset + 8 > len) throw Error('Truncated mesh op')
    const op = view.getUint16(ptr + offset + 0, true)
    const arg = view.getUint16(ptr + offset + 2, true)
    const meshId = view.getUint32(ptr + offset + 4, true)
    if (meshId === 0 || meshId > MAX_MESHES) throw Error('Invalid mesh ID')
    if (op === MESH_OP_UPLOAD) {
      if (offset + 28 > len) throw Error('Truncated mesh upload op')
      if (arg >= MAX_TEXTURES) throw Error('Invalid texture slot')
      const flags = view.getUint32(ptr + offset + 8, true)
      const vertexPtr = view.getUint32(ptr + offset + 12, true)
      const vertexCount = view.getUint32(ptr + offset + 16, true)
      const indexPtr = view.getUint32(ptr + offset + 20, true)
      const indexCount = view.getUint32(ptr + offset + 24, true)
      if (vertexCount > MAX_VERTICES_PER_MESH || indexCount > MAX_INDICES_PER_MESH) {
        throw Error('Mesh geometry exceeds limit')
      }
      const stride = vertexStride(flags)
      const vBytes = vertexCount * stride
      const iBytes = indexCount * 4
      if (vBytes + iBytes > budget.remaining) throw Error('Frame upload budget exceeded')
      budget.remaining -= vBytes + iBytes
      checkSlice(view.byteLength, vertexPtr, vBytes, 4)
      const vertices = takeReusableBuffer(pool, vBytes)
      if (vBytes > 0) new Uint8Array(vertices, 0, vBytes).set(bytes.subarray(vertexPtr, vertexPtr + vBytes))
      transfer.push(vertices)
      let indices: ArrayBuffer | undefined
      if (indexCount > 0) {
        checkSlice(view.byteLength, indexPtr, iBytes, 4)
        indices = takeReusableBuffer(pool, iBytes)
        new Uint8Array(indices, 0, iBytes).set(bytes.subarray(indexPtr, indexPtr + iBytes))
        transfer.push(indices)
      }
      ops.push({ op: MESH_OP_UPLOAD, meshId, texId: arg, flags, vertices, vertexCount, indices, indexCount })
      offset += 28
    } else if (op === MESH_OP_DELETE) {
      ops.push({ op: MESH_OP_DELETE, meshId })
      offset += 8
    } else if (op === MESH_OP_INSTANCES) {
      if (offset + 28 > len) throw Error('Truncated mesh instances op')
      if (arg >= MAX_TEXTURES) throw Error('Invalid texture slot')
      const flags = view.getUint32(ptr + offset + 8, true)
      const instPtr = view.getUint32(ptr + offset + 12, true)
      const instanceCount = view.getUint32(ptr + offset + 16, true)
      const auxId = view.getUint32(ptr + offset + 20, true)
      const targetMeshId = view.getUint32(ptr + offset + 24, true)
      if (instanceCount > MAX_INSTANCES_PER_GROUP || auxId >= MAX_TEXTURES || targetMeshId > MAX_MESHES) {
        throw Error('Invalid instance group upload')
      }
      if (instanceCount > 0 && targetMeshId === 0) throw Error('Invalid target mesh ID')
      const byteLen = instanceCount * DRAW_BYTES
      if (byteLen > budget.remaining) throw Error('Frame upload budget exceeded')
      budget.remaining -= byteLen
      checkSlice(view.byteLength, instPtr, byteLen, 4)
      const instances = takeReusableBuffer(pool, byteLen)
      if (byteLen > 0) new Uint8Array(instances, 0, byteLen).set(bytes.subarray(instPtr, instPtr + byteLen))
      transfer.push(instances)
      ops.push({
        op: MESH_OP_INSTANCES,
        groupId: meshId,
        texId: arg,
        auxId,
        targetMeshId,
        flags,
        instances,
        instanceCount,
      })
      offset += 28
    } else {
      throw Error('Unknown mesh op')
    }
    if (ops.length > MAX_MESH_OPS) throw Error('Too many mesh ops per step')
  }
  return ops
}

export function readTexOps(
  view: DataView,
  bytes: Uint8Array,
  ptr: number,
  len: number,
  transfer: Transferable[],
  pool?: ArrayBuffer[],
  budget: { remaining: number } = { remaining: MAX_STEP_UPLOAD_BYTES },
): TexUpload[] {
  if (len === 0) return []
  if (len > MAX_TEX_OPS_BYTES) throw Error('Texture op buffer too large')
  checkSlice(view.byteLength, ptr, len, 4)
  const ops: TexUpload[] = []
  let offset = 0
  while (offset < len) {
    if (offset + 16 > len) throw Error('Truncated texture op')
    const op = view.getUint16(ptr + offset + 0, true)
    const texId = view.getUint16(ptr + offset + 2, true)
    const width = view.getUint16(ptr + offset + 4, true)
    const height = view.getUint16(ptr + offset + 6, true)
    const flags = view.getUint32(ptr + offset + 8, true)
    const rgbaPtr = view.getUint32(ptr + offset + 12, true)
    const indexed = (flags & TEX_INDEXED) !== 0
    const compBits = flags & TEX_COMPRESSED_MASK
    const compressed = compBits !== 0
    const singleComp = (compBits & (compBits - 1)) === 0
    if (
      op !== TEX_OP_UPLOAD ||
      texId === 0 ||
      texId >= MAX_TEXTURES ||
      width === 0 ||
      height === 0 ||
      width > MAX_TEXTURE_DIM ||
      height > MAX_TEXTURE_DIM ||
      (indexed && (compressed || (flags & TEX_NEAREST) === 0 || (flags & TEX_MIPMAP) !== 0)) ||
      (compressed && (!singleComp || width < 4 || height < 4 || (width & 3) !== 0 || (height & 3) !== 0))
    ) {
      throw Error('Invalid texture upload')
    }
    const byteLen = indexed
      ? 1024 + width * height
      : compressed
        ? compressedTextureBytes(width, height, (flags & TEX_MIPMAP) !== 0)
        : width * height * 4
    if (byteLen > budget.remaining) throw Error('Frame upload budget exceeded')
    budget.remaining -= byteLen
    checkSlice(view.byteLength, rgbaPtr, byteLen, 1)
    const rgba = takePooledBuffer(pool, byteLen)
    new Uint8Array(rgba).set(bytes.subarray(rgbaPtr, rgbaPtr + byteLen))
    transfer.push(rgba)
    ops.push({ texId, width, height, flags, rgba })
    offset += 16
    if (ops.length > MAX_TEX_OPS) throw Error('Too many texture ops per step')
  }
  return ops
}

export function readHudOps(view: DataView, bytes: Uint8Array, ptr: number, len: number): HudCommand[] {
  if (len === 0) return []
  if (len > MAX_HUD_BYTES) throw Error('HUD command buffer too large')
  checkSlice(view.byteLength, ptr, len, 4)
  const ops: HudCommand[] = []
  let offset = 0
  while (offset < len) {
    if (offset + 4 > len) throw Error('Truncated HUD op')
    const op = view.getUint16(ptr + offset + 0, true)
    if (op === HUD_RECT) {
      if (offset + 24 > len) throw Error('Truncated HUD rect')
      ops.push({
        op: HUD_RECT,
        x: view.getFloat32(ptr + offset + 4, true),
        y: view.getFloat32(ptr + offset + 8, true),
        w: view.getFloat32(ptr + offset + 12, true),
        h: view.getFloat32(ptr + offset + 16, true),
        rgba: view.getUint32(ptr + offset + 20, true),
      })
      offset += 24
    } else if (op === HUD_SPRITE) {
      if (offset + 44 > len) throw Error('Truncated HUD sprite')
      const texId = view.getUint16(ptr + offset + 2, true)
      if (texId >= MAX_TEXTURES) throw Error('Invalid HUD texture ID')
      ops.push({
        op: HUD_SPRITE,
        texId,
        x: view.getFloat32(ptr + offset + 4, true),
        y: view.getFloat32(ptr + offset + 8, true),
        w: view.getFloat32(ptr + offset + 12, true),
        h: view.getFloat32(ptr + offset + 16, true),
        u0: view.getFloat32(ptr + offset + 20, true),
        v0: view.getFloat32(ptr + offset + 24, true),
        u1: view.getFloat32(ptr + offset + 28, true),
        v1: view.getFloat32(ptr + offset + 32, true),
        rgba: view.getUint32(ptr + offset + 36, true),
      })
      offset += 44
    } else if (op === HUD_TEXT) {
      if (offset + 28 > len) throw Error('Truncated HUD text')
      const align = view.getUint8(ptr + offset + 2)
      const flags = view.getUint8(ptr + offset + 3)
      const x = view.getFloat32(ptr + offset + 4, true)
      const y = view.getFloat32(ptr + offset + 8, true)
      const size = view.getFloat32(ptr + offset + 12, true)
      const rgba = view.getUint32(ptr + offset + 16, true)
      const strPtr = view.getUint32(ptr + offset + 20, true)
      const strLen = view.getUint32(ptr + offset + 24, true)
      if (strLen > MAX_HUD_TEXT_BYTES) throw Error('HUD text too long')
      checkSlice(view.byteLength, strPtr, strLen, 1)
      const text = utf8.decode(bytes.subarray(strPtr, strPtr + strLen))
      ops.push({ op: HUD_TEXT, align, flags, x, y, size, rgba, text })
      offset += 28
    } else if (op === HUD_CLIP) {
      if (offset + 20 > len) throw Error('Truncated HUD clip')
      ops.push({
        op: HUD_CLIP,
        x: view.getFloat32(ptr + offset + 4, true),
        y: view.getFloat32(ptr + offset + 8, true),
        w: view.getFloat32(ptr + offset + 12, true),
        h: view.getFloat32(ptr + offset + 16, true),
      })
      offset += 20
    } else {
      throw Error('Unknown HUD op')
    }
    if (ops.length > MAX_HUD_OPS) throw Error('Too many HUD commands')
  }
  return ops
}

export function readAudioCues(view: DataView, ptr: number, count: number): AudioCueData[] {
  if (count === 0) return []
  if (count > MAX_AUDIO_CUES) throw Error('Too many audio cues')
  checkSlice(view.byteLength, ptr, count * AUDIO_BYTES, 4)
  const cues: AudioCueData[] = []
  for (let i = 0; i < count; i++) {
    const base = ptr + i * AUDIO_BYTES
    cues.push({
      kind: view.getUint16(base + 0, true),
      freq: view.getFloat32(base + 4, true),
      durMs: view.getFloat32(base + 8, true),
      gain: view.getFloat32(base + 12, true),
      pan: view.getFloat32(base + 16, true),
    })
  }
  return cues
}

export function readPcm(
  view: DataView,
  bytes: Uint8Array,
  ptr: number,
  frames: number,
  rate: number,
  transfer: Transferable[],
  pool?: ArrayBuffer[],
): { pcm?: ArrayBuffer; pcmRate?: number } {
  if (frames === 0) return {}
  if (frames > MAX_PCM_FRAMES) throw Error('PCM frame count exceeded limit')
  if (rate < 8000 || rate > 48000) throw Error('Invalid PCM sample rate')
  const byteLen = frames * 4 // stereo i16 (2 channels * 2 bytes)
  checkSlice(view.byteLength, ptr, byteLen, 2)
  const pcm = takePooledBuffer(pool, byteLen)
  new Uint8Array(pcm).set(bytes.subarray(ptr, ptr + byteLen))
  transfer.push(pcm)
  return { pcm, pcmRate: rate }
}
