import { checkModule } from '../wasm-policy.ts'
import type { FramePacket, InputPacket, NetInMessage } from './abi.ts'

export type SandboxCallbacks = {
  frame(frame: FramePacket): void
  stopped(reason: string): void
}

export type SandboxBinaryAsset = { slot: number; bytes: Uint8Array }

export class SandboxRuntime {
  private worker?: Worker
  private pending = false
  private deadline?: ReturnType<typeof setTimeout>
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
    this.disposed = false
    checkModule(wasm, 'game', memoryMiB)
    const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
    this.worker = worker

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail('Game failed to initialize in time.')
        reject(Error('Game init timeout'))
      }, 8000)

      worker.onerror = () => {
        clearTimeout(timer)
        this.fail('Game worker crashed.')
        reject(Error('Game worker error'))
      }

      worker.onmessage = ({ data }: MessageEvent) => {
        if (data?.type === 'ready') {
          clearTimeout(timer)
          this.attachHandlers(worker)
          resolve()
        } else if (data?.type === 'error') {
          clearTimeout(timer)
          this.stop()
          reject(Error(data.message || 'Game init failed'))
        }
      }

      const copy = new Uint8Array(wasm)
      const saveCopy = save ? new Uint8Array(save) : undefined
      const transfer: Transferable[] = [copy.buffer]
      if (saveCopy) transfer.push(saveCopy.buffer)
      const assetCopies = assets?.map((a) => {
        const bytes = new Uint8Array(a.bytes)
        transfer.push(bytes.buffer)
        return { slot: a.slot, bytes }
      })
      worker.postMessage(
        { type: 'init', wasm: copy, seed, role, save: saveCopy, assets: assetCopies, memoryMiB },
        transfer,
      )
    })
  }

  private attachHandlers(worker: Worker) {
    worker.onerror = () => this.fail('Game worker crashed.')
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
    return this.pending
  }

  step(dtMs: number, input: InputPacket, netIn: NetInMessage[]) {
    if (!this.worker || this.pending || this.disposed) return false
    this.pending = true
    this.deadline = setTimeout(() => this.fail('Game simulation timed out.'), 1000)
    const transfer: Transferable[] = []
    const cloned = netIn.map((msg) => {
      if (!msg.payload) return msg
      const copy = new Uint8Array(msg.payload)
      transfer.push(copy.buffer)
      return { ...msg, payload: copy }
    })
    this.worker.postMessage({ type: 'step', dtMs, input, netIn: cloned }, transfer)
    return true
  }

  async requestSave(): Promise<Uint8Array | null> {
    if (!this.worker || this.disposed) return null
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.saveWaiter = undefined
        resolve(null)
      }, 1000)
      this.saveWaiter = (bytes) => {
        clearTimeout(timer)
        resolve(bytes)
      }
      this.worker?.postMessage({ type: 'save' })
    })
  }

  async applySave(bytes: Uint8Array): Promise<boolean> {
    if (!this.worker || this.disposed || !bytes.byteLength) return false
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer)
        resolve(ok)
      }
      const timer = setTimeout(() => {
        const idx = this.loadWaiters.indexOf(done)
        if (idx >= 0) this.loadWaiters.splice(idx, 1)
        resolve(false)
      }, 2000)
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
    this.stop()
    this.callbacks.stopped(reason)
  }

  stop() {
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
