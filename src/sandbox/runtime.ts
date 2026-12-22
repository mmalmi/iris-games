import { checkModule } from '../wasm-policy.ts'
import {
  MAX_NET_BYTES,
  MAX_SAVE_BYTES,
  packNetIn,
  type FramePacket,
  type InputPacket,
  type NetInMessage,
} from './abi.ts'

export type SandboxCallbacks = {
  frame(frame: FramePacket): void
  stopped(reason: string): void
}

export type SandboxBinaryAsset = { slot: number; bytes: Blob }

export class SandboxRuntime {
  private worker?: Worker
  private cancelInit?: (error: Error) => void
  private pending = false
  private pendingSince = 0
  private deadline?: ReturnType<typeof setTimeout>
  private watchdog?: ReturnType<typeof setInterval>
  private recycleQueue: ArrayBuffer[] = []
  private recycleBytes = 0
  private saving?: Promise<Uint8Array | null>
  private saveWaiter?: (bytes: Uint8Array | null) => void
  private loadWaiters: Array<(ok: boolean) => void> = []
  private assetWaiters = new Map<number, (ok: boolean) => void>()
  private nextAssetReqId = 1
  private callbacks: SandboxCallbacks
  private disposed = false
  private _netInCap = 0
  private _ioInCap = 0
  private _memoryBytes = 0

  constructor(callbacks: SandboxCallbacks) {
    this.callbacks = callbacks
  }

  async start(
    wasm: Uint8Array,
    seed: number,
    role: number,
    save?: Uint8Array,
    assets?: SandboxBinaryAsset[],
    memoryMiB?: number,
  ) {
    this.stop()
    if (save && save.byteLength > MAX_SAVE_BYTES) throw Error('Save exceeds the 4 MiB limit.')
    this.disposed = false
    // Validate limits/exports synchronously before spawning a worker; full
    // bytecode scanning and WebAssembly.validate run once off-thread in worker.ts.
    checkModule(wasm, 'game', memoryMiB, { skipCode: true })
    const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
    this.worker = worker

    await new Promise<void>((resolve, reject) => {
      this.cancelInit = reject
      this.deadline = setTimeout(() => this.fail('Game failed to initialize in time.'), 8000)
      worker.onerror = () => {
        if (this.worker === worker) this.fail('Game worker crashed.')
      }
      worker.onmessage = ({ data }: MessageEvent) => {
        if (this.worker !== worker) return
        if (data?.type === 'ready') {
          this._netInCap = typeof data.netInCap === 'number' && data.netInCap > 0 ? data.netInCap : 0
          this._ioInCap = typeof data.ioInCap === 'number' && data.ioInCap > 0 ? data.ioInCap : 0
          this._memoryBytes = typeof data.memoryBytes === 'number' && data.memoryBytes > 0 ? data.memoryBytes : 0
          this.clearDeadline()
          this.cancelInit = undefined
          this.attachHandlers(worker)
          this.startWatchdog(worker)
          resolve()
        } else if (data?.type === 'error') {
          this.fail(data.message || 'Game init failed')
        }
      }

      const copy = new Uint8Array(wasm)
      const saveCopy = save ? new Uint8Array(save) : undefined
      const transfer: Transferable[] = [copy.buffer]
      if (saveCopy) transfer.push(saveCopy.buffer)
      worker.postMessage(
        { type: 'init', wasm: copy, seed, role, save: saveCopy, assets, memoryMiB },
        transfer,
      )
    })
  }

  private attachHandlers(worker: Worker) {
    worker.onmessage = ({ data }: MessageEvent) => {
      if (this.disposed || this.worker !== worker) return
      if (data?.type === 'frame') {
        this.pending = false
        this.pendingSince = 0
        const frame = data.frame as FramePacket
        if (typeof frame.memoryBytes === 'number' && frame.memoryBytes > 0) {
          this._memoryBytes = frame.memoryBytes
        }
        this.callbacks.frame(frame)
      } else if (data?.type === 'saved') {
        const waiter = this.saveWaiter
        this.saveWaiter = undefined
        waiter?.(data.data ? new Uint8Array(data.data as ArrayBuffer) : null)
      } else if (data?.type === 'loaded') {
        const waiter = this.loadWaiters.shift()
        waiter?.(Boolean(data.ok))
      } else if (data?.type === 'assetDelivered') {
        if (typeof data.memoryBytes === 'number' && data.memoryBytes > 0) {
          this._memoryBytes = data.memoryBytes
        }
        const waiter = this.assetWaiters.get(data.reqId as number)
        if (waiter) {
          this.assetWaiters.delete(data.reqId as number)
          waiter(Boolean(data.ok))
        }
      } else if (data?.type === 'error') {
        this.fail(data.message || 'Simulation stopped.')
      }
    }
  }

  get busy() {
    return this.pending || Boolean(this.cancelInit)
  }

  get netInCap() {
    return this._netInCap
  }

  get ioInCap() {
    return this._ioInCap
  }

  get memoryBytes() {
    return this._memoryBytes
  }

  recycleBuffers(buffers: ArrayBuffer[]) {
    if (!this.worker || this.disposed) return
    const maxBuffers = 16
    const maxBytes = 12 * 1024 * 1024
    const maxSingle = 8 * 1024 * 1024
    for (let i = 0; i < buffers.length; i++) {
      const buf = buffers[i]
      if (!buf) continue
      const len = buf.byteLength
      if (len === 0 || len > maxSingle) continue
      if (this.recycleQueue.includes(buf)) continue
      while (
        this.recycleQueue.length > 0 &&
        (this.recycleQueue.length >= maxBuffers || this.recycleBytes + len > maxBytes)
      ) {
        const evicted = this.recycleQueue.shift()!
        this.recycleBytes = Math.max(0, this.recycleBytes - evicted.byteLength)
      }
      this.recycleQueue.push(buf)
      this.recycleBytes += len
    }
  }

  step(dtMs: number, input: InputPacket, netIn?: NetInMessage[] | ArrayBuffer, ioIn?: ArrayBuffer) {
    if (!this.worker || this.busy) return false
    this.pending = true
    this.pendingSince = performance.now()
    const slab =
      netIn instanceof ArrayBuffer
        ? netIn.byteLength > 0
          ? netIn
          : undefined
        : netIn && netIn.length > 0
          ? packNetIn(netIn, this._netInCap > 0 ? this._netInCap : MAX_NET_BYTES)
          : undefined
    const ioSlab = ioIn && ioIn.byteLength > 0 ? ioIn : undefined
    const transfer: Transferable[] = []
    if (slab) transfer.push(slab)
    if (ioSlab) transfer.push(ioSlab)
    let recycle: ArrayBuffer[] | undefined
    if (this.recycleQueue.length > 0) {
      recycle = []
      for (let i = 0; i < this.recycleQueue.length; i++) {
        const buf = this.recycleQueue[i]
        if (buf.byteLength > 0) {
          recycle.push(buf)
          transfer.push(buf)
        }
      }
      this.recycleQueue.length = 0
      this.recycleBytes = 0
      if (recycle.length === 0) recycle = undefined
    }
    this.worker.postMessage({ type: 'step', dtMs, input, netIn: slab, ioIn: ioSlab, recycle }, transfer)
    return true
  }

  async deliverAsset(slot: number, bytes: Blob | Uint8Array): Promise<boolean> {
    if (!this.worker || this.cancelInit || this.disposed) return false
    const blob = bytes instanceof Blob ? bytes : new Blob([bytes as BlobPart])
    if (!blob.size) return false
    const reqId = this.nextAssetReqId++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.assetWaiters.delete(reqId)) resolve(false)
      }, 6000)
      this.assetWaiters.set(reqId, (ok) => {
        clearTimeout(timer)
        resolve(ok)
      })
      this.worker?.postMessage({ type: 'deliverAsset', reqId, slot, bytes: blob })
    })
  }

  async requestSave(): Promise<Uint8Array | null> {
    if (!this.worker || this.cancelInit) return null
    if (this.saving) return this.saving
    this.saving = new Promise((resolve) => {
      const timer = setTimeout(() => this.fail('Game save timed out.'), 1000)
      this.saveWaiter = (bytes) => {
        clearTimeout(timer)
        this.saving = undefined
        resolve(bytes)
      }
      this.worker?.postMessage({ type: 'save' })
    })
    return this.saving
  }

  async applySave(bytes: Uint8Array): Promise<boolean> {
    if (!this.worker || this.cancelInit || !bytes.byteLength || bytes.byteLength > MAX_SAVE_BYTES) return false
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer)
        resolve(ok)
      }
      const timer = setTimeout(() => this.fail('Game load timed out.'), 2000)
      this.loadWaiters.push(done)
      const copy = new Uint8Array(bytes)
      this.worker?.postMessage({ type: 'loadSave', data: copy }, [copy.buffer])
    })
  }

  private startWatchdog(worker: Worker) {
    this.clearWatchdog()
    this.watchdog = setInterval(() => {
      if (this.worker === worker && this.pending && this.pendingSince > 0 && performance.now() - this.pendingSince > 3000) {
        this.fail('Game simulation timed out.')
      }
    }, 1000)
  }

  private clearWatchdog() {
    if (this.watchdog !== undefined) {
      clearInterval(this.watchdog)
      this.watchdog = undefined
    }
  }

  private clearDeadline() {
    if (this.deadline !== undefined) {
      clearTimeout(this.deadline)
      this.deadline = undefined
    }
  }

  private fail(reason: string) {
    if (this.disposed) return
    this.cancelInit?.(Error(reason))
    this.cancelInit = undefined
    this.stop()
    this.callbacks.stopped(reason)
  }

  stop() {
    this.cancelInit?.(Error('Game start cancelled.'))
    this.cancelInit = undefined
    this.disposed = true
    this.pending = false
    this.pendingSince = 0
    this.recycleQueue.length = 0
    this.recycleBytes = 0
    this._netInCap = 0
    this._ioInCap = 0
    this._memoryBytes = 0
    this.clearDeadline()
    this.clearWatchdog()
    this.saveWaiter?.(null)
    this.saveWaiter = undefined
    for (const waiter of this.loadWaiters.splice(0)) waiter(false)
    for (const waiter of this.assetWaiters.values()) waiter(false)
    this.assetWaiters.clear()
    this.worker?.terminate()
    this.worker = undefined
  }
}
