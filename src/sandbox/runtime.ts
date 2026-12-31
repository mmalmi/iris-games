import { checkModule } from '../wasm-policy.ts'
import {
  MAX_NET_BYTES,
  MAX_SAVE_BYTES,
  packNetIn,
  type FramePacket,
  type InputPacket,
  type NetInMessage,
} from './abi.ts'

export type SandboxSlowPhase = 'init' | 'step' | 'save' | 'load' | 'asset'

export type SandboxCallbacks = {
  frame(frame: FramePacket): void
  stopped(reason: string): void
  slow?(phase: SandboxSlowPhase | null): void
}

export type SandboxRuntimeOptions = {
  slowThresholdMs?: number
}

export type SandboxBinaryAsset = { slot: number; bytes: Blob }

const DEFAULT_SLOW_THRESHOLD_MS = 4000

function computePoolSize(): number {
  const cores = typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number'
    ? navigator.hardwareConcurrency
    : 4
  return Math.max(1, Math.min(8, Math.floor(cores) - 2))
}

export class SandboxRuntime {
  private worker?: Worker
  private computeWorkers: Array<Worker | undefined> = []
  private _computeWorkerCount = 0
  private cancelInit?: (error: Error) => void
  private initSince = 0
  private pending = false
  private pendingSince = 0
  private saveSince = 0
  private loadSince = 0
  private assetSince = 0
  private slowPhase: SandboxSlowPhase | null = null
  private slowThresholdMs: number
  private monitor?: ReturnType<typeof setInterval>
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

  constructor(callbacks: SandboxCallbacks, options?: SandboxRuntimeOptions) {
    this.callbacks = callbacks
    this.slowThresholdMs = Math.max(50, options?.slowThresholdMs ?? DEFAULT_SLOW_THRESHOLD_MS)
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
      this.initSince = performance.now()
      this.startMonitor(worker)
      worker.onerror = () => {
        if (this.worker === worker) this.fail('Game worker crashed.')
      }
      worker.onmessage = ({ data }: MessageEvent) => {
        if (this.worker !== worker) return
        if (data?.type === 'ready') {
          this._netInCap = typeof data.netInCap === 'number' && data.netInCap > 0 ? data.netInCap : 0
          this._ioInCap = typeof data.ioInCap === 'number' && data.ioInCap > 0 ? data.ioInCap : 0
          this._memoryBytes = typeof data.memoryBytes === 'number' && data.memoryBytes > 0 ? data.memoryBytes : 0
          if (data.hasCompute) {
            this.startComputePool(worker, data.computeModule as WebAssembly.Module | undefined, wasm)
          }
          this.initSince = 0
          this.cancelInit = undefined
          this.syncSlowState()
          this.attachHandlers(worker)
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
        this.syncSlowState()
        const frame = data.frame as FramePacket
        if (typeof frame.memoryBytes === 'number' && frame.memoryBytes > 0) {
          this._memoryBytes = frame.memoryBytes
        }
        this.callbacks.frame(frame)
      } else if (data?.type === 'saved') {
        this.saveSince = 0
        this.syncSlowState()
        const waiter = this.saveWaiter
        this.saveWaiter = undefined
        waiter?.(data.data ? new Uint8Array(data.data as ArrayBuffer) : null)
      } else if (data?.type === 'loaded') {
        const waiter = this.loadWaiters.shift()
        if (this.loadWaiters.length === 0) this.loadSince = 0
        this.syncSlowState()
        waiter?.(Boolean(data.ok))
      } else if (data?.type === 'assetDelivered') {
        if (typeof data.memoryBytes === 'number' && data.memoryBytes > 0) {
          this._memoryBytes = data.memoryBytes
        }
        const waiter = this.assetWaiters.get(data.reqId as number)
        if (waiter) {
          this.assetWaiters.delete(data.reqId as number)
          if (this.assetWaiters.size === 0) this.assetSince = 0
          this.syncSlowState()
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

  get computeWorkerCount() {
    return this._computeWorkerCount
  }

  private startComputePool(
    simWorker: Worker,
    compiledModule: WebAssembly.Module | undefined,
    wasm: Uint8Array,
  ) {
    this.stopComputePool()
    if (typeof Worker === 'undefined' || typeof MessageChannel === 'undefined') return
    const count = computePoolSize()
    const workers: Array<Worker | undefined> = []
    const simPorts: MessagePort[] = []
    const respawns = new Array<number>(count).fill(0)
    const spawnSlot = (idx: number): { worker: Worker; simPort: MessagePort } => {
      const cw = new Worker(new URL('./compute-worker.ts', import.meta.url), { type: 'module' })
      const ch = new MessageChannel()
      const transfer: Transferable[] = [ch.port1]
      if (compiledModule) {
        cw.postMessage({ type: 'init', module: compiledModule, port: ch.port1 }, transfer)
      } else {
        const copy = new Uint8Array(wasm)
        transfer.push(copy.buffer)
        cw.postMessage({ type: 'init', wasm: copy, port: ch.port1 }, transfer)
      }
      const onCrash = (e?: Event) => {
        e?.preventDefault?.()
        if (this.disposed || this.worker !== simWorker || this.computeWorkers[idx] !== cw) return
        cw.terminate()
        this.computeWorkers[idx] = undefined
        if (respawns[idx]! < 3) {
          respawns[idx]!++
          try {
            const replacement = spawnSlot(idx)
            this.computeWorkers[idx] = replacement.worker
            simWorker.postMessage({ type: 'computeFailed', index: idx, port: replacement.simPort }, [replacement.simPort])
            return
          } catch {
            /* Fall through to retire slot. */
          }
        }
        this._computeWorkerCount = this.computeWorkers.filter(Boolean).length
        simWorker.postMessage({ type: 'computeFailed', index: idx })
      }
      cw.onerror = onCrash
      cw.onmessageerror = onCrash
      return { worker: cw, simPort: ch.port2 }
    }
    try {
      for (let i = 0; i < count; i++) {
        const { worker, simPort } = spawnSlot(i)
        workers.push(worker)
        simPorts.push(simPort)
      }
      simWorker.postMessage({ type: 'attachCompute', ports: simPorts }, simPorts)
      this.computeWorkers = workers
      this._computeWorkerCount = workers.length
    } catch {
      for (const cw of workers) cw?.terminate()
      for (const p of simPorts) p.close()
      this.computeWorkers = []
      this._computeWorkerCount = 0
    }
  }

  private stopComputePool() {
    for (let i = 0; i < this.computeWorkers.length; i++) {
      this.computeWorkers[i]?.terminate()
    }
    this.computeWorkers = []
    this._computeWorkerCount = 0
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
      if (this.assetSince === 0) this.assetSince = performance.now()
      this.assetWaiters.set(reqId, (ok) => {
        resolve(ok)
      })
      this.worker?.postMessage({ type: 'deliverAsset', reqId, slot, bytes: blob })
    })
  }

  async requestSave(): Promise<Uint8Array | null> {
    if (!this.worker || this.cancelInit) return null
    if (this.saving) return this.saving
    this.saving = new Promise((resolve) => {
      this.saveSince = performance.now()
      this.saveWaiter = (bytes) => {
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
      if (this.loadSince === 0) this.loadSince = performance.now()
      this.loadWaiters.push(resolve)
      const copy = new Uint8Array(bytes)
      this.worker?.postMessage({ type: 'loadSave', data: copy }, [copy.buffer])
    })
  }

  private startMonitor(worker: Worker) {
    this.clearMonitor()
    const pollMs = Math.min(1000, Math.max(50, Math.floor(this.slowThresholdMs / 4)))
    this.monitor = setInterval(() => {
      if (this.disposed || this.worker !== worker) return
      this.syncSlowState()
    }, pollMs)
  }

  private syncSlowState(now = performance.now()) {
    const threshold = this.slowThresholdMs
    let next: SandboxSlowPhase | null = null
    if (this.initSince > 0 && now - this.initSince >= threshold) next = 'init'
    else if (this.saveSince > 0 && now - this.saveSince >= threshold) next = 'save'
    else if (this.loadSince > 0 && now - this.loadSince >= threshold) next = 'load'
    else if (this.pending && this.pendingSince > 0 && now - this.pendingSince >= threshold) next = 'step'
    else if (this.assetSince > 0 && now - this.assetSince >= threshold) next = 'asset'
    if (next !== this.slowPhase) {
      this.slowPhase = next
      this.callbacks.slow?.(next)
    }
  }

  private clearMonitor() {
    if (this.monitor !== undefined) {
      clearInterval(this.monitor)
      this.monitor = undefined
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
    this.initSince = 0
    this.pending = false
    this.pendingSince = 0
    this.saveSince = 0
    this.loadSince = 0
    this.assetSince = 0
    this.recycleQueue.length = 0
    this.recycleBytes = 0
    this._netInCap = 0
    this._ioInCap = 0
    this._memoryBytes = 0
    this.clearMonitor()
    if (this.slowPhase !== null) {
      this.slowPhase = null
      this.callbacks.slow?.(null)
    }
    this.saveWaiter?.(null)
    this.saveWaiter = undefined
    this.saving = undefined
    for (const waiter of this.loadWaiters.splice(0)) waiter(false)
    for (const waiter of this.assetWaiters.values()) waiter(false)
    this.assetWaiters.clear()
    this.stopComputePool()
    this.worker?.terminate()
    this.worker = undefined
  }
}
