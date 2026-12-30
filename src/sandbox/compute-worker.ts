import {
  IO_STATUS_ERROR,
  IO_STATUS_INVALID,
  IO_STATUS_OK,
  IO_STATUS_QUOTA,
  MAX_IO_PAYLOAD,
} from './abi.ts'

type ComputeExports = {
  memory: WebAssembly.Memory
  alloc_job(len: number): number
  run_job(kind: number, inPtr: number, inLen: number): number
}

type InitMessage = {
  type: 'init'
  module?: WebAssembly.Module
  wasm?: Uint8Array
  port: MessagePort
}

type JobMessage = {
  reqId: number
  kind: number
  payload: ArrayBuffer
}

const post = self.postMessage.bind(self) as (message: unknown, transfer?: Transferable[]) => void

let compiledModule: WebAssembly.Module | undefined
let wasmBytes: Uint8Array | undefined
let exportsObj: ComputeExports | undefined
let cachedMemBuf: ArrayBuffer | undefined
let cachedMemView: DataView | undefined
let cachedMemBytes: Uint8Array | undefined
let jobPort: MessagePort | undefined

function dropInstance() {
  exportsObj = undefined
  cachedMemBuf = undefined
  cachedMemView = undefined
  cachedMemBytes = undefined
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

async function ensureInstance(): Promise<ComputeExports> {
  if (exportsObj) return exportsObj
  if (!compiledModule) {
    if (!wasmBytes) throw Error('Compute worker not initialized')
    compiledModule = await WebAssembly.compile(wasmBytes as BufferSource)
    wasmBytes = undefined
  }
  const instance = await WebAssembly.instantiate(compiledModule, {})
  const ex = instance.exports as unknown as Partial<ComputeExports>
  if (!(ex.memory instanceof WebAssembly.Memory) || typeof ex.alloc_job !== 'function' || typeof ex.run_job !== 'function') {
    throw Error('Missing compute exports')
  }
  exportsObj = ex as ComputeExports
  cachedMemBuf = undefined
  cachedMemView = undefined
  cachedMemBytes = undefined
  return exportsObj
}

async function handleJob(job: JobMessage) {
  const port = jobPort
  if (!port) return
  try {
    const ex = await ensureInstance()
    const inLen = job.payload.byteLength >>> 0
    if (inLen > MAX_IO_PAYLOAD) {
      port.postMessage({ reqId: job.reqId, status: IO_STATUS_QUOTA })
      return
    }
    let inPtr = 0
    if (inLen > 0) {
      inPtr = ex.alloc_job(inLen) >>> 0
      const { bytes } = memView()
      if (inPtr === 0 || inPtr + inLen > bytes.byteLength) {
        port.postMessage({ reqId: job.reqId, status: IO_STATUS_QUOTA })
        return
      }
      bytes.set(new Uint8Array(job.payload), inPtr)
    }
    const outPtr = ex.run_job(job.kind | 0, inPtr | 0, inLen | 0) >>> 0
    if (outPtr === 0) {
      port.postMessage({ reqId: job.reqId, status: IO_STATUS_INVALID })
      return
    }
    const { view, bytes } = memView()
    if ((outPtr & 3) !== 0 || outPtr + 4 > bytes.byteLength) {
      port.postMessage({ reqId: job.reqId, status: IO_STATUS_ERROR })
      return
    }
    const outLen = view.getUint32(outPtr, true)
    if (outLen > MAX_IO_PAYLOAD) {
      port.postMessage({ reqId: job.reqId, status: IO_STATUS_QUOTA })
      return
    }
    if (outPtr + 4 + outLen > bytes.byteLength) {
      port.postMessage({ reqId: job.reqId, status: IO_STATUS_ERROR })
      return
    }
    if (outLen === 0) {
      port.postMessage({ reqId: job.reqId, status: IO_STATUS_OK })
      return
    }
    const outBuf = bytes.slice(outPtr + 4, outPtr + 4 + outLen).buffer
    port.postMessage({ reqId: job.reqId, status: IO_STATUS_OK, payload: outBuf }, [outBuf])
  } catch {
    // Discard potentially corrupted stateless instance so the next job starts fresh.
    dropInstance()
    port.postMessage({ reqId: job.reqId, status: IO_STATUS_ERROR })
  }
}

let queue: Promise<void> = Promise.resolve()

self.onmessage = ({ data }: MessageEvent<InitMessage>) => {
  if (data?.type !== 'init') return
  dropInstance()
  compiledModule = data.module
  wasmBytes = data.wasm
  if (jobPort) {
    jobPort.onmessage = null
    jobPort.close()
  }
  jobPort = data.port
  jobPort.onmessage = ({ data: job }: MessageEvent<JobMessage>) => {
    queue = queue.then(() => handleJob(job)).catch(() => {})
  }
  post({ type: 'ready' })
}
