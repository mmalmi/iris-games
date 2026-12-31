import type { SandboxBinaryAsset } from './runtime.ts'
import { checkModule } from '../wasm-policy.ts'
import {
  DRAW_BYTES,
  HUD_CLIP,
  HUD_RECT,
  HUD_SPRITE,
  HUD_TEXT,
  INPUT_COMPUTE,
  INPUT_WORLD_ONLY_LOAD,
  IO_OP_COMPUTE,
  IO_STATUS_ERROR,
  IO_STATUS_QUOTA,
  MAX_COMPUTE_IN_FLIGHT,
  MAX_DRAWS,
  MAX_HUD_TEXT_BYTES,
  MAX_STEP_UPLOAD_BYTES,
  STEP_OPEN_MULTIPLAYER,
  STEP_QUIT,
  STEP_RENDER,
  checkSlice,
  mergeIoInSlabs,
  readAudioCues,
  readHeader,
  readHudOps,
  readIoOutSlab,
  readMeshOps,
  readNetOutSlab,
  readPcm,
  readScene,
  readTexOps,
  splitComputeIoOut,
  takeReusableBuffer,
  writeInput,
  writeTouches,
  writeIoInSlab,
  writeNetInSlab,
  type FramePacket,
  type InputPacket,
  type IoResponse,
} from './abi.ts'

type GameExports = {
  memory: WebAssembly.Memory
  init(seed: number, role: number): number
  step(dtMs: number): number
  load_save?: (len: number) => number
  write_save?: () => number
  alloc_asset?: (len: number) => number
  load_asset?: (slot: number, ptr: number, len: number) => number
  alloc_job?: (len: number) => number
  run_job?: (kind: number, inPtr: number, inLen: number) => number
}

type InitRequest = {
  type: 'init'
  wasm: Uint8Array
  memoryMiB?: number
  seed: number
  role: number
  save?: Uint8Array
  assets?: SandboxBinaryAsset[]
}
type StepRequest = {
  type: 'step'
  dtMs: number
  input: InputPacket
  netIn?: ArrayBuffer
  ioIn?: ArrayBuffer
  recycle?: ArrayBuffer[]
}
type SaveRequest = { type: 'save' }
type LoadSaveRequest = { type: 'loadSave'; data: Uint8Array }
type DeliverAssetRequest = { type: 'deliverAsset'; reqId: number; slot: number; bytes: Blob }
type AttachComputeRequest = { type: 'attachCompute'; ports: MessagePort[] }
type ComputeFailedRequest = { type: 'computeFailed'; index: number; port?: MessagePort }
type Request =
  | InitRequest
  | StepRequest
  | SaveRequest
  | LoadSaveRequest
  | DeliverAssetRequest
  | AttachComputeRequest
  | ComputeFailedRequest

type ComputeReplyMessage = {
  reqId: number
  status: number
  payload?: ArrayBuffer
}

const post = self.postMessage.bind(self) as (message: unknown, transfer?: Transferable[]) => void

let exportsObj: GameExports | undefined
let headerBase = 0
let cachedMemBuf: ArrayBuffer | undefined
let cachedMemView: DataView | undefined
let cachedMemBytes: Uint8Array | undefined
const MAX_POOL_BUFFERS = 16
const MAX_POOL_BYTES = 12 * 1024 * 1024
const MAX_SINGLE_POOL_BUFFER = 8 * 1024 * 1024
const bufferPool: ArrayBuffer[] = []
const EMPTY_HUD: FramePacket['hudOps'] = []
let lastHudLen = -1
let lastHudBytes = new Uint8Array(0)
let lastHudTextLen = 0
let lastHudTextBytes = new Uint8Array(0)
let computePorts: Array<MessagePort | undefined> = []
let computePendingIds: Set<number>[] = []
let totalComputeInFlight = 0
let computeCursor = 0
const completedCompute: IoResponse[] = []

function closeComputePorts() {
  for (let i = 0; i < computePorts.length; i++) {
    const port = computePorts[i]
    if (!port) continue
    port.onmessage = null
    port.close()
  }
  computePorts = []
  computePendingIds = []
  totalComputeInFlight = 0
  computeCursor = 0
  completedCompute.length = 0
}

function bindComputePort(idx: number, port: MessagePort) {
  computePorts[idx] = port
  port.onmessage = ({ data }: MessageEvent<ComputeReplyMessage>) => {
    if (computePorts[idx] !== port) return
    const reqId = data.reqId >>> 0
    if (computePendingIds[idx]?.delete(reqId) && totalComputeInFlight > 0) {
      totalComputeInFlight--
    }
    completedCompute.push({
      reqId,
      op: IO_OP_COMPUTE,
      status: data.status & 0xffff,
      payload: data.payload ? new Uint8Array(data.payload) : undefined,
    })
  }
}

function handleAttachCompute(req: AttachComputeRequest) {
  closeComputePorts()
  computePorts = new Array(req.ports.length)
  computePendingIds = Array.from({ length: req.ports.length }, () => new Set<number>())
  for (let i = 0; i < req.ports.length; i++) {
    bindComputePort(i, req.ports[i])
  }
}

function handleComputeFailed(req: ComputeFailedRequest) {
  const idx = req.index
  if (idx < 0 || idx >= computePorts.length) {
    req.port?.close()
    return
  }
  const old = computePorts[idx]
  if (old) {
    old.onmessage = null
    old.close()
    computePorts[idx] = undefined
  }
  const pending = computePendingIds[idx]
  if (pending) {
    for (const reqId of pending) {
      if (totalComputeInFlight > 0) totalComputeInFlight--
      completedCompute.push({ reqId, op: IO_OP_COMPUTE, status: IO_STATUS_ERROR })
    }
    pending.clear()
  }
  if (req.port) {
    bindComputePort(idx, req.port)
  }
}

function pickComputePort(): number {
  const n = computePorts.length
  let best = -1
  let bestLoad = Infinity
  for (let step = 0; step < n; step++) {
    const idx = (computeCursor + step) % n
    if (!computePorts[idx]) continue
    const load = computePendingIds[idx]!.size
    if (load < bestLoad) {
      best = idx
      bestLoad = load
      if (load === 0) break
    }
  }
  if (best >= 0) computeCursor = (best + 1) % n
  return best
}

function hudBytesEqual(view: DataView, bytes: Uint8Array, ptr: number, len: number): boolean {
  if (len !== lastHudLen) return false
  for (let i = 0; i < len; i++) {
    if (bytes[ptr + i] !== lastHudBytes[i]) return false
  }
  if (lastHudTextLen === 0) return true
  let offset = 0
  let textOff = 0
  while (offset < len) {
    if (offset + 4 > len) return false
    const op = view.getUint16(ptr + offset, true)
    if (op === HUD_RECT) {
      offset += 24
    } else if (op === HUD_SPRITE) {
      offset += 44
    } else if (op === HUD_TEXT) {
      if (offset + 28 > len) return false
      const strPtr = view.getUint32(ptr + offset + 20, true)
      const strLen = view.getUint32(ptr + offset + 24, true)
      if (strLen > MAX_HUD_TEXT_BYTES || strPtr + strLen > bytes.byteLength) return false
      if (textOff + strLen > lastHudTextLen) return false
      for (let i = 0; i < strLen; i++) {
        if (bytes[strPtr + i] !== lastHudTextBytes[textOff + i]) return false
      }
      textOff += strLen
      offset += 28
    } else if (op === HUD_CLIP) {
      offset += 20
    } else {
      return false
    }
  }
  return textOff === lastHudTextLen
}

function saveHudBytes(view: DataView, bytes: Uint8Array, ptr: number, len: number) {
  if (len > lastHudBytes.byteLength) {
    lastHudBytes = new Uint8Array(Math.max(len, lastHudBytes.byteLength * 2))
  }
  if (len > 0) lastHudBytes.set(bytes.subarray(ptr, ptr + len), 0)
  lastHudLen = len

  let totalText = 0
  let offset = 0
  while (offset < len) {
    const op = view.getUint16(ptr + offset, true)
    if (op === HUD_RECT) {
      offset += 24
    } else if (op === HUD_SPRITE) {
      offset += 44
    } else if (op === HUD_TEXT) {
      totalText += view.getUint32(ptr + offset + 24, true)
      offset += 28
    } else if (op === HUD_CLIP) {
      offset += 20
    } else {
      break
    }
  }
  if (totalText > lastHudTextBytes.byteLength) {
    lastHudTextBytes = new Uint8Array(Math.max(totalText, lastHudTextBytes.byteLength * 2))
  }
  let textOff = 0
  offset = 0
  while (offset < len) {
    const op = view.getUint16(ptr + offset, true)
    if (op === HUD_RECT) {
      offset += 24
    } else if (op === HUD_SPRITE) {
      offset += 44
    } else if (op === HUD_TEXT) {
      const strPtr = view.getUint32(ptr + offset + 20, true)
      const strLen = view.getUint32(ptr + offset + 24, true)
      if (strLen > 0) {
        lastHudTextBytes.set(bytes.subarray(strPtr, strPtr + strLen), textOff)
        textOff += strLen
      }
      offset += 28
    } else if (op === HUD_CLIP) {
      offset += 20
    } else {
      break
    }
  }
  lastHudTextLen = textOff
}

async function streamBlobToGuest(blob: Blob, ptr: number, len: number) {
  checkSlice(memView().bytes.byteLength, ptr, len, 1)
  // Copy directly into guest memory in bounded pieces. A 256 MiB pack
  // does not need another 256 MiB scratch buffer in this worker.
  const chunk = 4 * 1024 * 1024
  for (let offset = 0; offset < len; offset += chunk) {
    const part = await blob.slice(offset, offset + chunk).arrayBuffer()
    // The game may have stepped and grown its memory in the meantime, which detaches older views.
    memView().bytes.set(new Uint8Array(part), ptr + offset)
  }
}

function memView() {
  const buf = exportsObj!.memory.buffer
  if (buf !== cachedMemBuf) {
    cachedMemBuf = buf
    cachedMemView = new DataView(buf)
    cachedMemBytes = new Uint8Array(buf)
  }
  return { view: cachedMemView!, bytes: cachedMemBytes! }
}

async function handleInit(req: InitRequest) {
  closeComputePorts()
  cachedMemBuf = cachedMemView = cachedMemBytes = undefined
  bufferPool.length = 0
  lastHudLen = -1
  checkModule(req.wasm, 'game', req.memoryMiB)
  const module = await WebAssembly.compile(req.wasm as BufferSource)
  const instance = await WebAssembly.instantiate(module, {})
  exportsObj = instance.exports as unknown as GameExports
  if (req.assets?.length) {
    if (!exportsObj.alloc_asset || !exportsObj.load_asset) throw Error('Missing binary asset exports')
    for (const asset of req.assets) {
      const len = asset.bytes.size
      if (!len) continue
      const ptr = exportsObj.alloc_asset(len) >>> 0
      await streamBlobToGuest(asset.bytes, ptr, len)
      const ok = exportsObj.load_asset(asset.slot | 0, ptr, len) | 0
      if (ok === 0) throw Error('Game rejected binary asset')
    }
  }
  headerBase = exportsObj.init(req.seed | 0, req.role | 0) >>> 0
  const { view, bytes } = memView()
  const header = readHeader(view, headerBase)
  if (req.save?.byteLength) {
    if (!exportsObj.load_save) throw Error('Game does not support loading saves.')
    if (req.save.byteLength > header.saveCap) throw Error('Save exceeds game capacity.')
    bytes.set(req.save, header.savePtr)
    if (!exportsObj.load_save(req.save.byteLength)) throw Error('Game rejected save.')
  }
  const hasCompute = Boolean(exportsObj.alloc_job && exportsObj.run_job)
  const readyBase = {
    type: 'ready',
    netInCap: header.netInCap,
    ioInCap: header.ioInCap,
    memoryBytes: bytes.byteLength,
    hasCompute,
  }
  if (hasCompute) {
    try {
      post({ ...readyBase, computeModule: module })
      return
    } catch {
      // Fallback when the host environment cannot structured-clone WebAssembly.Module.
    }
  }
  post(readyBase)
}

// Games keep one buffer for the file that is on its way in, and copying a file waits in between. So one file at a time:
// a second `alloc_asset` would free the buffer that the first copy is still being written to.
let delivering: Promise<void> = Promise.resolve()

function queueDelivery(req: DeliverAssetRequest) {
  const done = delivering.then(() => handleDeliverAsset(req))
  delivering = done.catch(() => {})
  return done
}

async function handleDeliverAsset(req: DeliverAssetRequest) {
  if (!exportsObj) throw Error('Not initialized')
  if (!exportsObj.alloc_asset || !exportsObj.load_asset) {
    post({ type: 'assetDelivered', reqId: req.reqId, ok: false })
    return
  }
  const len = req.bytes.size
  if (!len) {
    post({ type: 'assetDelivered', reqId: req.reqId, ok: false })
    return
  }
  const ptr = exportsObj.alloc_asset(len) >>> 0
  await streamBlobToGuest(req.bytes, ptr, len)
  const ok = (exportsObj.load_asset(req.slot | 0, ptr, len) | 0) !== 0
  post({ type: 'assetDelivered', reqId: req.reqId, ok, memoryBytes: memView().bytes.byteLength })
}

function handleStep(req: StepRequest) {
  if (!exportsObj) throw Error('Not initialized')
  if (req.recycle?.length) {
    let totalBytes = 0
    for (let i = 0; i < bufferPool.length; i++) totalBytes += bufferPool[i].byteLength
    for (let i = 0; i < req.recycle.length; i++) {
      const buf = req.recycle[i]
      const len = buf instanceof ArrayBuffer ? buf.byteLength : 0
      if (len > 0 && len <= MAX_SINGLE_POOL_BUFFER) {
        while (bufferPool.length > 0 && (bufferPool.length >= MAX_POOL_BUFFERS || totalBytes + len > MAX_POOL_BYTES)) {
          const evicted = bufferPool.shift()!
          totalBytes -= evicted.byteLength
        }
        bufferPool.push(buf)
        totalBytes += len
      }
    }
  }
  const dt = Math.max(0, Math.min(160, Number.isFinite(req.dtMs) ? req.dtMs : 16.67))

  let { view, bytes } = memView()
  let header = readHeader(view, headerBase)
  const computeActive = computePorts.length > 0
  const stepInput = computeActive
    ? {
        ...req.input,
        flags: (req.input.flags | INPUT_COMPUTE) >>> 0,
        computeWorkers: computePorts.length,
      }
    : req.input
  writeInput(view, header.inputPtr, stepInput)
  writeTouches(view, header.inputPtr, header.touchPtr, stepInput)
  if (header.netInCap > 0) {
    writeNetInSlab(view, bytes, headerBase, header.netInPtr, header.netInCap, req.netIn)
  }
  if (header.ioInCap > 0) {
    let ioSlab = req.ioIn
    if (completedCompute.length > 0) {
      // Sort completed compute jobs by reqId for deterministic delivery order across cores.
      completedCompute.sort((a, b) => a.reqId - b.reqId)
      for (const item of completedCompute) {
        const framed = ((12 + (item.payload?.length ?? 0) + 3) & ~3)
        if (framed > header.ioInCap) {
          item.status = IO_STATUS_QUOTA
          delete item.payload
        }
      }
      const merged = mergeIoInSlabs(req.ioIn, completedCompute, header.ioInCap)
      ioSlab = merged.slab
      if (merged.taken > 0) completedCompute.splice(0, merged.taken)
    }
    writeIoInSlab(view, bytes, headerBase, header.ioInPtr, header.ioInCap, ioSlab)
  }
  // Reset WASM-produced lengths before step so stale outputs are never re-read.
  view.setUint32(headerBase + 20, 0, true) // mesh_ops_len
  view.setUint32(headerBase + 28, 0, true) // tex_ops_len
  view.setUint32(headerBase + 36, 0, true) // draws_count
  view.setUint32(headerBase + 44, 0, true) // hud_len
  view.setUint32(headerBase + 52, 0, true) // audio_count
  view.setUint32(headerBase + 76, 0, true) // net_out_len
  view.setUint32(headerBase + 92, 0, true) // pcm_frames
  view.setUint32(headerBase + 120, 0, true) // io_out_len

  const t0 = performance.now()
  let stepFlags = exportsObj.step(dt) | 0
  const stepMs = performance.now() - t0

  // Check the original input packet, never the game's writable copy. A held
  // button or a standing request must not reopen a dismissed dialog.
  const { keysPressedLo, keysPressedHi, mouseButtons } = req.input
  const freshInput = Boolean(keysPressedLo || keysPressedHi || (mouseButtons & 0x700))
  if (!freshInput) stepFlags &= ~(STEP_OPEN_MULTIPLAYER | STEP_QUIT)

  // Re-acquire memory views in case WASM grew its linear memory during step.
  ;({ view, bytes } = memView())
  header = readHeader(view, headerBase)

  const transfer: Transferable[] = []
  const uploadBudget = { remaining: MAX_STEP_UPLOAD_BYTES }
  const meshOps = readMeshOps(view, bytes, header.meshOpsPtr, header.meshOpsLen, transfer, bufferPool, uploadBudget)
  const texOps = readTexOps(view, bytes, header.texOpsPtr, header.texOpsLen, transfer, bufferPool, uploadBudget)
  const netOut =
    header.netOutCap > 0
      ? readNetOutSlab(view, bytes, header.netOutPtr, header.netOutLen, header.netOutCap)
      : undefined
  if (netOut) transfer.push(netOut)

  let ioOut =
    header.ioOutCap > 0
      ? readIoOutSlab(view, bytes, header.ioOutPtr, header.ioOutLen, header.ioOutCap)
      : undefined
  if (ioOut && computePorts.length > 0) {
    const split = splitComputeIoOut(ioOut)
    for (let i = 0; i < split.compute.length; i++) {
      const job = split.compute[i]
      if (totalComputeInFlight >= MAX_COMPUTE_IN_FLIGHT) {
        completedCompute.push({ reqId: job.reqId, op: IO_OP_COMPUTE, status: IO_STATUS_QUOTA })
        continue
      }
      const idx = pickComputePort()
      if (idx < 0) {
        completedCompute.push({ reqId: job.reqId, op: IO_OP_COMPUTE, status: IO_STATUS_ERROR })
        continue
      }
      computePendingIds[idx]!.add(job.reqId)
      totalComputeInFlight++
      computePorts[idx]!.postMessage(job, [job.payload])
    }
    ioOut = split.host
  }
  if (ioOut) transfer.push(ioOut)

  const { pcm, pcmRate } = readPcm(view, bytes, header.pcmPtr, header.pcmFrames, header.pcmRate, transfer, bufferPool)

  let scene: FramePacket['scene']
  let draws: ArrayBuffer | undefined
  let drawsCount = 0
  let hudOps: FramePacket['hudOps'] = EMPTY_HUD
  let hudUnchanged = false
  let audioCues: FramePacket['audioCues'] = []

  if (stepFlags & STEP_RENDER) {
    scene = readScene(view, header.scenePtr, transfer, bufferPool)
    drawsCount = header.drawsCount
    if (drawsCount > MAX_DRAWS) throw Error('Draw count exceeded limit')
    if (drawsCount > 0) {
      const byteLen = drawsCount * DRAW_BYTES
      checkSlice(view.byteLength, header.drawsPtr, byteLen, 4)
      draws = takeReusableBuffer(bufferPool, byteLen)
      new Uint8Array(draws, 0, byteLen).set(bytes.subarray(header.drawsPtr, header.drawsPtr + byteLen))
      transfer.push(draws)
    }
    const hudLen = header.hudLen
    if (hudLen > 0) checkSlice(bytes.byteLength, header.hudPtr, hudLen, 4)
    if (hudBytesEqual(view, bytes, header.hudPtr, hudLen)) {
      hudUnchanged = true
    } else {
      hudOps = readHudOps(view, bytes, header.hudPtr, hudLen)
      saveHudBytes(view, bytes, header.hudPtr, hudLen)
    }
    audioCues = readAudioCues(view, header.audioPtr, header.audioCount)
  }

  const frame: FramePacket & { hudUnchanged?: boolean } = {
    stepFlags,
    scene,
    draws,
    drawsCount,
    meshOps,
    texOps,
    hudOps,
    ...(hudUnchanged ? { hudUnchanged: true } : {}),
    audioCues,
    pcm,
    pcmRate,
    netOut,
    ioOut,
    freshInput,
    stepMs,
    memoryBytes: bytes.byteLength,
  }
  post({ type: 'frame', frame }, transfer)
}

function handleSave() {
  if (!exportsObj) throw Error('Not initialized')
  if (!exportsObj.write_save) {
    post({ type: 'saved', data: null })
    return
  }
  const len = exportsObj.write_save() >>> 0
  const { view, bytes } = memView()
  const header = readHeader(view, headerBase)
  if (len === 0) {
    post({ type: 'saved', data: null })
    return
  }
  if (len > header.saveCap) throw Error('Save output overflow')
  const copy = bytes.slice(header.savePtr, header.savePtr + len).buffer
  post({ type: 'saved', data: copy }, [copy])
}

function handleLoadSave(req: LoadSaveRequest) {
  if (!exportsObj) throw Error('Not initialized')
  if (!exportsObj.load_save || !req.data.byteLength) {
    post({ type: 'loaded', ok: false })
    return
  }
  const { view, bytes } = memView()
  const header = readHeader(view, headerBase)
  if (req.data.byteLength > header.saveCap) {
    post({ type: 'loaded', ok: false })
    return
  }
  bytes.set(req.data, header.savePtr)
  const prevFlags = view.getUint32(header.inputPtr + 12, true)
  view.setUint32(header.inputPtr + 12, (prevFlags | INPUT_WORLD_ONLY_LOAD) >>> 0, true)
  let ok = false
  try {
    ok = (exportsObj.load_save(req.data.byteLength) | 0) !== 0
  } finally {
    const cur = memView().view
    cur.setUint32(header.inputPtr + 12, prevFlags >>> 0, true)
  }
  post({ type: 'loaded', ok })
}

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  try {
    if (data.type === 'init') await handleInit(data)
    else if (data.type === 'step') handleStep(data)
    else if (data.type === 'save') handleSave()
    else if (data.type === 'loadSave') handleLoadSave(data)
    else if (data.type === 'deliverAsset') await queueDelivery(data)
    else if (data.type === 'attachCompute') handleAttachCompute(data)
    else if (data.type === 'computeFailed') handleComputeFailed(data)
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Simulation failed'
    post({ type: 'error', message })
  }
}
