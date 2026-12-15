import { checkModule } from '../wasm-policy.ts'
import { MAX_SAVE_BYTES, type FramePacket, type InputPacket, type NetInMessage } from './abi.ts'

export type SandboxCallbacks = {
  frame(frame: FramePacket): void
  stopped(reason: string): void
}

export type SandboxBinaryAsset = { slot: number; bytes: Blob }

export class SandboxRuntime {
  private worker?: Worker
  private cancelInit?: (error: Error) => void
  private pending = false
  private deadline?: ReturnType<typeof setTimeout>
  private saving?: Promise<Uint8Array | null>
  private saveWaiter?: (bytes: Uint8Array | null) => void
  private loadWaiters: Array<(ok: boolean) => void> = []
  private callbacks: SandboxCallbacks
  private disposed = false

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
    checkModule(wasm, 'game', memoryMiB)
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
          this.clearDeadline()
          this.cancelInit = undefined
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
        this.clearDeadline()
        this.pending = false
        this.callbacks.frame(data.frame as FramePacket)
      } else if (data?.type === 'saved') {
        const waiter = this.saveWaiter
        this.saveWaiter = undefined
        waiter?.(data.data ? new Uint8Array(data.data as ArrayBuffer) : null)
      } else if (data?.type === 'loaded') {
        const waiter = this.loadWaiters.shift()
        waiter?.(Boolean(data.ok))
      } else if (data?.type === 'error') {
        this.fail(data.message || 'Simulation stopped.')
      }
    }
  }

  get busy() {
    return this.pending || Boolean(this.cancelInit)
  }

  step(dtMs: number, input: InputPacket, netIn: NetInMessage[]) {
    if (!this.worker || this.busy) return false
    this.pending = true
    this.deadline = setTimeout(() => this.fail('Game simulation timed out.'), 3000)
    const transfer: Transferable[] = []
    let totalBytes = 0
    for (const msg of netIn) {
      if (msg.payload) totalBytes += msg.payload.byteLength
    }
    let cloned: NetInMessage[]
    if (totalBytes > 0) {
      const slab = new Uint8Array(totalBytes)
      let off = 0
      cloned = netIn.map((msg) => {
        if (!msg.payload || msg.payload.byteLength === 0) return msg
        const len = msg.payload.byteLength
        slab.set(msg.payload, off)
        const view = slab.subarray(off, off + len)
        off += len
        return { ...msg, payload: view }
      })
      transfer.push(slab.buffer)
    } else {
      cloned = netIn
    }
    this.worker.postMessage({ type: 'step', dtMs, input, netIn: cloned }, transfer)
    return true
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
    this.clearDeadline()
    this.saveWaiter?.(null)
    this.saveWaiter = undefined
    for (const waiter of this.loadWaiters.splice(0)) waiter(false)
    this.worker?.terminate()
    this.worker = undefined
  }
}
