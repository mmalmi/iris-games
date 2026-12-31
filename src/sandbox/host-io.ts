import {
  decryptObject,
  encryptionMode,
  hashEquals,
  HashTree,
  isCompressedMode,
  LinkType,
  sha256,
  tryDecodeTreeNode,
} from '@hashtree/core'
import type { LazyAssetSource } from '../haps-files.ts'
import {
  IO_OP_PKG_LOAD,
  IO_OP_PKG_READ,
  IO_OP_STATUS,
  IO_OP_SOCIAL_GRAPH,
  IO_PERM_SOCIAL_GRAPH,
  IO_OP_NOSTR_PROFILES,
  IO_OP_PICK_MODEL,
  IO_OP_UPLOAD_FILE,
  IO_OP_RETAIN,
  IO_OP_RELEASE,
  IO_OP_RESOLVE,
  IO_OP_STORAGE_READ,
  IO_OP_STORAGE_WRITE,
  IO_OP_WORLD_LIST,
  IO_OP_WORLD_READ,
  IO_OP_WORLD_WRITE,
  IO_OP_WORLD_DELETE,
  IO_OP_PUBLIC_WORLD_PUBLISH,
  IO_OP_PUBLIC_WORLD_READ,
  IO_OP_SETTINGS_READ,
  IO_OP_SETTINGS_WRITE,
  IO_STATUS_DENIED,
  IO_STATUS_ERROR,
  IO_STATUS_INVALID,
  IO_STATUS_NOT_FOUND,
  IO_STATUS_OK,
  IO_STATUS_QUOTA,
  MAX_IO_PAYLOAD,
  packIoIn,
  parseIoOut,
  type IoRequest,
  type IoResponse,
} from './abi.ts'
import {
  GameStorageQuotaError,
  MAX_ROOT_BLOCKS,
  validRootName,
  getSharedGameExtraStorage,
  type GameExtraStorage,
} from './game-storage.ts'
import { MAX_GAME_SETTINGS, localGameSettings, type GameSettings } from './game-settings.ts'
import { permissionMask, type GamePermissions, type PermissionKind } from './permissions.ts'
import { parseUploadFileRequest, type UploadFileRequest } from './file-upload.ts'
import {
  WorldTreeError,
  encodeWorldDeleteResponse,
  encodeWorldListResponse,
  encodeWorldReadResponse,
  encodeWorldWriteResponse,
  parseWorldDeleteRequest,
  parseWorldListRequest,
  parseWorldReadRequest,
  parseWorldWriteRequest,
  type WorldTreeSession,
} from './world-tree-session.ts'
import {
  parsePublicWorldPublishRequest,
  parsePublicWorldReadRequest,
  type PublicWorldHub,
} from './public-worlds.ts'

export type ExternalBlobReader = (hash: Uint8Array, limit: number, signal: AbortSignal) => Promise<Uint8Array>

export interface HostIoStats {
  packageLoadedBytes: number
  packageTotalBytes: number
  lazyLoadedBytes: number
  lazyTotalBytes: number
  externalReadBytes: number
  extraWrittenBytes: number
  extraUsedBytes: number
  extraQuotaBytes: number
}

export interface SandboxHostIoOptions {
  gameId: string
  eagerAssetCount: number
  eagerBytes: number
  lazyAssetPaths: readonly string[]
  lazyAssets?: ReadonlyMap<string, LazyAssetSource>
  getPermissions: () => GamePermissions
  requestPermission: (kind: PermissionKind) => Promise<boolean>
  deliverAsset: (slot: number, bytes: Uint8Array, path?: string) => Promise<boolean>
  pickModel?: (rigs: boolean) => Promise<Uint8Array | undefined>
  uploadFile?: (req: UploadFileRequest) => Promise<Uint8Array | undefined>
  nostrProfiles?: (keys: string[]) => Uint8Array | undefined
  socialGraph?: (legacy: boolean, start: boolean) => Promise<Uint8Array | undefined>
  externalRead?: ExternalBlobReader
  extraStorage?: GameExtraStorage
  settings?: GameSettings
  worldTree?: WorldTreeSession
  publicWorlds?: PublicWorldHub
  onStatsChange?: (stats: HostIoStats) => void
}

// Announced to games with INPUT_MANY_REQUESTS. Older ones keep to 4.
const MAX_IN_FLIGHT = 16
const MAX_QUEUED_RESPONSES = 64
const SINGLE_BLOCK_LIMIT = 2 * 1024 * 1024
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))

function hexKey32(bytes: Uint8Array, offset: number): string {
  let s = ''
  for (let i = 0; i < 32; i++) s += HEX[bytes[offset + i]!]!
  return s
}

function allZero(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i++) if (bytes[i] !== 0) return false
  return true
}

function u32Bytes(value: number): Uint8Array {
  const buf = new ArrayBuffer(4)
  new DataView(buf).setUint32(0, value >>> 0, true)
  return new Uint8Array(buf)
}

function statusPayload(perms: GamePermissions, usedBytes: number, quotaBytes: number): Uint8Array {
  const buf = new ArrayBuffer(12)
  const view = new DataView(buf)
  view.setUint32(0, permissionMask(perms), true)
  view.setUint32(4, Math.ceil(usedBytes / 1024) >>> 0, true)
  view.setUint32(8, Math.floor(quotaBytes / 1024) >>> 0, true)
  return new Uint8Array(buf)
}

/**
 * Host-side dispatcher for zero-import wasm-v1 io_out / io_in requests:
 * - Package-scoped lazy reads (`IO_OP_PKG_LOAD`, `IO_OP_PKG_READ`) are always allowed.
 * - External content-addressed reads (`IO_OP_STORAGE_READ`) are allowed by default (revocable via `storageRead`, no prompt).
 * - Quota-limited local writes (`IO_OP_STORAGE_WRITE`) require `storageWrite`.
 */
export class SandboxHostIo {
  private readonly opts: SandboxHostIoOptions
  private readonly storage: GameExtraStorage
  private readonly responses: IoResponse[] = []
  private readonly loadedLazySlots = new Set<number>()
  private readonly uploadedHashes = new Set<string>()
  private abort = new AbortController()
  private epoch = 0
  private inFlight = 0
  private graphEpoch = 0
  private graphRevoked = false
  private graphPending = false
  private disposed = false
  private stats: HostIoStats

  constructor(opts: SandboxHostIoOptions) {
    this.opts = opts
    this.storage = opts.extraStorage ?? getSharedGameExtraStorage()
    let lazyTotalBytes = 0
    if (opts.lazyAssets) {
      for (const path of opts.lazyAssetPaths) {
        lazyTotalBytes += opts.lazyAssets.get(path)?.size ?? 0
      }
    }
    this.stats = {
      packageLoadedBytes: opts.eagerBytes,
      packageTotalBytes: opts.eagerBytes + lazyTotalBytes,
      lazyLoadedBytes: 0,
      lazyTotalBytes,
      externalReadBytes: 0,
      extraWrittenBytes: 0,
      extraUsedBytes: 0,
      extraQuotaBytes: this.storage.quotaBytes,
    }
    void this.refreshUsage()
  }

  getStats(): HostIoStats {
    return { ...this.stats }
  }

  async refreshUsage(): Promise<HostIoStats> {
    try {
      const usage = await this.storage.usage(this.opts.gameId)
      if (!this.disposed) {
        this.stats.extraUsedBytes = usage.usedBytes
        this.stats.extraQuotaBytes = usage.quotaBytes
        this.emitStats()
      }
    } catch {
      /* Ignore storage probe error. */
    }
    return this.getStats()
  }

  private emitStats() {
    this.opts.onStatsChange?.(this.getStats())
  }

  private enqueue(res: IoResponse, epoch = this.epoch) {
    if (this.disposed || epoch !== this.epoch) return
    if (this.responses.length >= MAX_QUEUED_RESPONSES) this.responses.shift()
    this.responses.push(res)
  }

  reset(): void {
    if (this.disposed) return
    this.epoch++
    this.graphEpoch++
    this.graphPending = false
    this.abort.abort()
    this.abort = new AbortController()
    this.responses.length = 0
    this.loadedLazySlots.clear()
    this.inFlight = 0
    this.stats.lazyLoadedBytes = 0
    this.stats.packageLoadedBytes = this.opts.eagerBytes
    this.emitStats()
  }

  revokeSocialGraph() {
    this.graphEpoch++
    // A new account can also have a remembered grant. Signal loss of the
    // previous snapshot before reporting that grant to a running guest.
    this.graphRevoked = true
    for (const res of this.responses) {
      if (res.op === IO_OP_STATUS && res.payload) res.payload[0] &= ~IO_PERM_SOCIAL_GRAPH
      if (res.op === IO_OP_SOCIAL_GRAPH || res.op === IO_OP_NOSTR_PROFILES) {
        res.status = IO_STATUS_DENIED
        delete res.payload
      }
    }
  }

  drainIoIn(maxBytes: number): ArrayBuffer | undefined {
    if (this.responses.length === 0 || maxBytes < 12) return undefined
    for (const response of this.responses) {
      if (
        (response.op === IO_OP_SOCIAL_GRAPH || response.op === IO_OP_NOSTR_PROFILES) &&
        response.status === IO_STATUS_OK &&
        !this.opts.getPermissions().socialGraph
      ) {
        response.status = IO_STATUS_DENIED
        delete response.payload
        continue
      }
      const framed = ((12 + (response.payload?.length ?? 0) + 3) & ~3)
      if (framed > maxBytes) {
        response.status = IO_STATUS_QUOTA
        delete response.payload
      }
    }
    const { slab, taken } = packIoIn(this.responses, maxBytes)
    if (taken > 0) this.responses.splice(0, taken)
    return slab
  }

  handleIoOut(slab: ArrayBuffer, freshInput = false): void {
    if (this.disposed || slab.byteLength === 0) return
    const requests = parseIoOut(slab)
    for (const req of requests) {
      if (req.op === IO_OP_SETTINGS_READ || req.op === IO_OP_SETTINGS_WRITE) {
        this.handleSettings(req)
        continue
      }
      if (this.inFlight >= MAX_IN_FLIGHT && req.op !== IO_OP_STATUS) {
        this.enqueue({ reqId: req.reqId, status: IO_STATUS_ERROR, op: req.op })
        continue
      }
      if (req.op === IO_OP_PICK_MODEL) {
        const { reqId, op } = req
        // One byte, 1, asks for skeletons too.
        if (req.flags || req.payload.length > 1 || (req.payload.length && req.payload[0] !== 1)) {
          this.enqueue({ reqId, op, status: IO_STATUS_INVALID })
          continue
        }
        if (!freshInput || !this.opts.pickModel) {
          this.enqueue({ reqId, op, status: IO_STATUS_DENIED })
          continue
        }
        freshInput = false
      } else if (req.op === IO_OP_UPLOAD_FILE) {
        const { reqId, op } = req
        if (req.flags || !parseUploadFileRequest(req.payload)) {
          this.enqueue({ reqId, op, status: IO_STATUS_INVALID })
          continue
        }
        if (!freshInput || !this.opts.uploadFile) {
          this.enqueue({ reqId, op, status: IO_STATUS_DENIED })
          continue
        }
        freshInput = false
      } else if (req.op === IO_OP_PUBLIC_WORLD_PUBLISH) {
        const { reqId, op } = req
        if (!parsePublicWorldPublishRequest(req.flags, req.payload)) {
          this.enqueue({ reqId, op, status: IO_STATUS_INVALID })
          continue
        }
        if (!freshInput || !this.opts.publicWorlds) {
          this.enqueue({ reqId, op, status: IO_STATUS_DENIED })
          continue
        }
        freshInput = false
      }
      this.dispatch(req)
    }
  }

  private resolveLazySlot(slot: number): { path: string; source: LazyAssetSource } | null {
    const idx = slot - this.opts.eagerAssetCount - 1
    if (idx < 0 || idx >= this.opts.lazyAssetPaths.length) return null
    const path = this.opts.lazyAssetPaths[idx]
    const source = this.opts.lazyAssets?.get(path)
    return source ? { path, source } : null
  }

  private dispatch(req: IoRequest) {
    if (req.op === IO_OP_STATUS) {
      const payload = statusPayload(this.opts.getPermissions(), this.stats.extraUsedBytes, this.stats.extraQuotaBytes)
      if (this.graphRevoked) {
        payload[0] &= ~IO_PERM_SOCIAL_GRAPH
        this.graphRevoked = false
      }
      this.enqueue({
        reqId: req.reqId,
        status: IO_STATUS_OK,
        op: req.op,
        payload,
      })
      return
    }

    const epoch = this.epoch
    this.inFlight++
    void this.runAsync(req, epoch).finally(() => {
      if (epoch === this.epoch) this.inFlight = Math.max(0, this.inFlight - 1)
    })
  }

  private async runAsync(req: IoRequest, epoch: number): Promise<void> {
    const stale = () => this.disposed || epoch !== this.epoch
    try {
      if (req.op === IO_OP_PICK_MODEL) {
        const { reqId, op } = req
        const payload = await this.opts.pickModel?.(req.payload[0] === 1)
        if (stale()) return
        if (!payload) return this.enqueue({ reqId, op, status: IO_STATUS_DENIED }, epoch)
        if (payload.length > MAX_IO_PAYLOAD) return this.enqueue({ reqId, op, status: IO_STATUS_QUOTA }, epoch)
        this.enqueue({ reqId, op, payload, status: IO_STATUS_OK }, epoch)
      } else if (req.op === IO_OP_UPLOAD_FILE) {
        const { reqId, op } = req
        const parsed = parseUploadFileRequest(req.payload)
        if (!parsed) return this.enqueue({ reqId, op, status: IO_STATUS_INVALID }, epoch)
        const payload = await this.opts.uploadFile?.(parsed)
        if (stale()) return
        if (!payload) return this.enqueue({ reqId, op, status: IO_STATUS_DENIED }, epoch)
        if (payload.length > MAX_IO_PAYLOAD) return this.enqueue({ reqId, op, status: IO_STATUS_QUOTA }, epoch)
        if (payload.length >= 32) this.uploadedHashes.add(hexKey32(payload, 0))
        this.enqueue({ reqId, op, payload, status: IO_STATUS_OK }, epoch)
      } else if (req.op === IO_OP_NOSTR_PROFILES) {
        const { reqId, op } = req
        const n = req.payload.length / 32
        if (req.flags || !Number.isInteger(n) || n < 1 || n > 16)
          return this.enqueue({ reqId, op, status: IO_STATUS_INVALID }, epoch)
        if (!this.opts.getPermissions().socialGraph)
          return this.enqueue({ reqId, op, status: IO_STATUS_DENIED }, epoch)
        const keys: string[] = new Array(n)
        for (let i = 0; i < n; i++) keys[i] = hexKey32(req.payload, i * 32)
        const payload = this.opts.nostrProfiles?.(keys)
        this.enqueue({ reqId, op, payload, status: payload ? IO_STATUS_OK : IO_STATUS_NOT_FOUND }, epoch)
      } else if (req.op === IO_OP_SOCIAL_GRAPH) {
        const graphEpoch = this.graphEpoch
        const { reqId, op } = req
        const legacy = !req.payload.length
        if (req.flags || (!legacy && req.payload.length !== 4))
          return this.enqueue({ reqId, op, status: IO_STATUS_INVALID }, epoch)
        const offset = legacy ? 0 : new DataView(req.payload.buffer, req.payload.byteOffset, 4).getUint32(0, true)
        if (offset % MAX_IO_PAYLOAD) return this.enqueue({ reqId, op, status: IO_STATUS_INVALID }, epoch)
        if (!this.opts.socialGraph) return this.enqueue({ reqId, op, status: IO_STATUS_NOT_FOUND }, epoch)
        if (this.graphPending) return this.enqueue({ reqId, op, status: IO_STATUS_QUOTA }, epoch)
        this.graphPending = true
        try {
          if (graphEpoch !== this.graphEpoch || stale() || !this.opts.getPermissions().socialGraph)
            return this.enqueue({ reqId, op, status: IO_STATUS_DENIED }, epoch)
          const snapshot = await this.opts.socialGraph(legacy, offset === 0)
          if (stale()) return
          if (graphEpoch !== this.graphEpoch || !this.opts.getPermissions().socialGraph) return this.enqueue({ reqId, op, status: IO_STATUS_DENIED }, epoch)
          if (!snapshot) return this.enqueue({ reqId, op, status: IO_STATUS_NOT_FOUND }, epoch)
          if (offset >= snapshot.length) return this.enqueue({ reqId, op, status: IO_STATUS_INVALID }, epoch)
          if (!offset) this.graphRevoked = false
          const payload = snapshot.subarray(offset, offset + MAX_IO_PAYLOAD)
          this.enqueue({ reqId, op, payload, status: IO_STATUS_OK }, epoch)
        } finally {
          if (epoch === this.epoch) this.graphPending = false
        }
      } else if (req.op === IO_OP_PKG_LOAD) {
        await this.handlePkgLoad(req, epoch)
      } else if (req.op === IO_OP_PKG_READ) {
        await this.handlePkgRead(req, epoch)
      } else if (req.op === IO_OP_STORAGE_READ) {
        await this.handleStorageRead(req, epoch)
      } else if (req.op === IO_OP_STORAGE_WRITE) {
        await this.handleStorageWrite(req, epoch)
      } else if (req.op === IO_OP_RETAIN || req.op === IO_OP_RELEASE || req.op === IO_OP_RESOLVE) {
        await this.handleRoot(req, epoch)
      } else if (
        req.op === IO_OP_WORLD_LIST ||
        req.op === IO_OP_WORLD_READ ||
        req.op === IO_OP_WORLD_WRITE ||
        req.op === IO_OP_WORLD_DELETE
      ) {
        await this.handleWorldTree(req, epoch)
      } else if (
        req.op === IO_OP_PUBLIC_WORLD_PUBLISH ||
        req.op === IO_OP_PUBLIC_WORLD_READ
      ) {
        await this.handlePublicWorld(req, epoch)
      } else {
        this.enqueue({ reqId: req.reqId, status: IO_STATUS_INVALID, op: req.op }, epoch)
      }
    } catch (err) {
      if (stale()) return
      if (err instanceof WorldTreeError) {
        const status =
          err.code === 'invalid'
            ? IO_STATUS_INVALID
            : err.code === 'not_found'
              ? IO_STATUS_NOT_FOUND
              : err.code === 'denied'
                ? IO_STATUS_DENIED
                : err.code === 'quota'
                  ? IO_STATUS_QUOTA
                  : IO_STATUS_ERROR
        this.enqueue({ reqId: req.reqId, status, op: req.op }, epoch)
        return
      }
      if (err instanceof GameStorageQuotaError) {
        this.stats.extraUsedBytes = err.usedBytes
        this.emitStats()
        this.enqueue({ reqId: req.reqId, status: IO_STATUS_QUOTA, op: req.op }, epoch)
        return
      }
      this.enqueue({ reqId: req.reqId, status: IO_STATUS_ERROR, op: req.op }, epoch)
    }
  }

  private async handlePkgLoad(req: IoRequest, epoch: number): Promise<void> {
    if (req.payload.byteLength !== 4) {
      this.enqueue({ reqId: req.reqId, status: IO_STATUS_INVALID, op: req.op }, epoch)
      return
    }
    const slot = new DataView(req.payload.buffer, req.payload.byteOffset, 4).getUint32(0, true)
    const entry = this.resolveLazySlot(slot)
    if (!entry) {
      this.enqueue({ reqId: req.reqId, status: IO_STATUS_NOT_FOUND, op: req.op }, epoch)
      return
    }
    const sig = AbortSignal.any([this.abort.signal, AbortSignal.timeout(30_000)])
    const bytes = await entry.source.read(undefined, undefined, sig)
    if (this.disposed || epoch !== this.epoch) return
    if (!this.loadedLazySlots.has(slot)) {
      this.loadedLazySlots.add(slot)
      this.stats.lazyLoadedBytes += bytes.byteLength
      this.stats.packageLoadedBytes = this.opts.eagerBytes + this.stats.lazyLoadedBytes
      this.emitStats()
    }
    const ok = await this.opts.deliverAsset(slot, bytes, entry.path)
    if (this.disposed || epoch !== this.epoch) return
    this.enqueue(
      {
        reqId: req.reqId,
        status: ok ? IO_STATUS_OK : IO_STATUS_ERROR,
        op: req.op,
        payload: ok ? u32Bytes(bytes.byteLength) : undefined,
      },
      epoch,
    )
  }

  private async handlePkgRead(req: IoRequest, epoch: number): Promise<void> {
    if (req.payload.byteLength !== 12) {
      this.enqueue({ reqId: req.reqId, status: IO_STATUS_INVALID, op: req.op }, epoch)
      return
    }
    const view = new DataView(req.payload.buffer, req.payload.byteOffset, 12)
    const slot = view.getUint32(0, true)
    const offset = view.getUint32(4, true)
    const len = view.getUint32(8, true)
    const entry = this.resolveLazySlot(slot)
    if (!entry) {
      this.enqueue({ reqId: req.reqId, status: IO_STATUS_NOT_FOUND, op: req.op }, epoch)
      return
    }
    if (len > MAX_IO_PAYLOAD || offset > entry.source.size || offset + len > entry.source.size) {
      this.enqueue({ reqId: req.reqId, status: IO_STATUS_INVALID, op: req.op }, epoch)
      return
    }
    const sig = AbortSignal.any([this.abort.signal, AbortSignal.timeout(30_000)])
    const slice = await entry.source.read(offset, len, sig)
    if (this.disposed || epoch !== this.epoch) return
    if (!this.loadedLazySlots.has(slot)) {
      this.stats.lazyLoadedBytes = Math.min(this.stats.lazyTotalBytes, this.stats.lazyLoadedBytes + slice.byteLength)
      this.stats.packageLoadedBytes = this.opts.eagerBytes + this.stats.lazyLoadedBytes
      this.emitStats()
    }
    this.enqueue({ reqId: req.reqId, status: IO_STATUS_OK, op: req.op, payload: slice }, epoch)
  }

  /** Kept for the game itself, apart from its saves. Never shown, sent or synced. */
  private handleSettings({ reqId, op, flags, payload }: IoRequest) {
    const settings = this.opts.settings ?? localGameSettings()
    const read = op === IO_OP_SETTINGS_READ
    if (flags || (read ? payload.length !== 0 : !payload.length || payload.length > MAX_GAME_SETTINGS)) {
      this.enqueue({ reqId, op, status: IO_STATUS_INVALID })
    } else if (read) {
      const kept = settings.read(this.opts.gameId)
      this.enqueue({ reqId, op, status: kept ? IO_STATUS_OK : IO_STATUS_NOT_FOUND, payload: kept })
    } else {
      this.enqueue({ reqId, op, status: settings.write(this.opts.gameId, payload) ? IO_STATUS_OK : IO_STATUS_QUOTA })
    }
  }

  private async ensurePermission(kind: PermissionKind): Promise<boolean> {
    if (this.opts.getPermissions()[kind]) return true
    return this.opts.requestPermission(kind)
  }

  private async handleStorageRead(req: IoRequest, epoch: number): Promise<void> {
    const plen = req.payload.byteLength
    const isU64Offset = plen === 76 || plen === 77
    if (plen !== 72 && plen !== 73 && !isU64Offset) {
      this.enqueue({ reqId: req.reqId, status: IO_STATUS_INVALID, op: req.op }, epoch)
      return
    }
    const keyLen = plen - (isU64Offset ? 44 : 40)
    const hash = req.payload.slice(0, 32)
    const key = req.payload.slice(32, 32 + keyLen)
    const tailOffset = req.payload.byteOffset + 32 + keyLen
    let offset: number
    let len: number
    if (isU64Offset) {
      const view = new DataView(req.payload.buffer, tailOffset, 12)
      const rawOff = view.getBigUint64(0, true)
      if (rawOff > BigInt(Number.MAX_SAFE_INTEGER)) {
        this.enqueue({ reqId: req.reqId, status: IO_STATUS_INVALID, op: req.op }, epoch)
        return
      }
      offset = Number(rawOff)
      len = view.getUint32(8, true)
    } else {
      const view = new DataView(req.payload.buffer, tailOffset, 8)
      offset = view.getUint32(0, true)
      len = view.getUint32(4, true)
    }
    if (len === 0 || len > MAX_IO_PAYLOAD) {
      this.enqueue({ reqId: req.reqId, status: IO_STATUS_INVALID, op: req.op }, epoch)
      return
    }
    if (keyLen === 33 && !allZero(key) && (key[0] < 1 || key[0] > 4)) {
      this.enqueue({ reqId: req.reqId, status: IO_STATUS_INVALID, op: req.op }, epoch)
      return
    }
    const allowed = this.uploadedHashes.has(hexKey32(hash, 0)) || this.opts.getPermissions().storageRead
    if (this.disposed || epoch !== this.epoch) return
    if (!allowed) {
      this.enqueue({ reqId: req.reqId, status: IO_STATUS_DENIED, op: req.op }, epoch)
      return
    }

    // Check the game's own local extra storage first (fast, zero network traffic).
    const local = await this.storage.get(this.opts.gameId, hash)
    if (this.disposed || epoch !== this.epoch) return
    if (local) {
      const end = Math.min(local.byteLength, offset + len)
      const slice = offset < local.byteLength ? local.slice(offset, end) : new Uint8Array(0)
      this.stats.externalReadBytes += slice.byteLength
      this.emitStats()
      this.enqueue({ reqId: req.reqId, status: IO_STATUS_OK, op: req.op, payload: slice }, epoch)
      return
    }

    if (!this.opts.externalRead) {
      this.enqueue({ reqId: req.reqId, status: IO_STATUS_NOT_FOUND, op: req.op }, epoch)
      return
    }

    const sig = AbortSignal.any([this.abort.signal, AbortSignal.timeout(60_000)])
    const hasKey = !allZero(key)
    const readBlock = this.opts.externalRead
    // Fetch & verify the root block ONCE. Raw blobs and directory/fanout nodes (e.g. Hashtree
    // BTree index nodes) return directly in 1 fetch instead of triggering chunked-file traversal
    // across child directory entries.
    const rootRaw = await readBlock(hash, SINGLE_BLOCK_LIMIT + 64, sig)
    if (!hashEquals(await sha256(rootRaw), hash)) throw Error('Corrupt block.')
    let rootPlain: Uint8Array
    if (hasKey) {
      try {
        rootPlain = await decryptObject(rootRaw, key)
      } catch (err) {
        if (key.length === 32 && tryDecodeTreeNode(rootRaw)) rootPlain = rootRaw
        else throw err
      }
    } else {
      rootPlain = rootRaw
    }
    const rootNode = hasKey && isCompressedMode(encryptionMode(key)) ? null : tryDecodeTreeNode(rootPlain)

    let data: Uint8Array | null = null
    if (!rootNode || rootNode.type === LinkType.Dir || rootNode.type === LinkType.Fanout) {
      data = offset < rootPlain.byteLength
        ? rootPlain.slice(offset, Math.min(rootPlain.byteLength, offset + len))
        : new Uint8Array(0)
    } else {
      let lookups = 16
      const rootHex = hexKey32(hash, 0)
      const readonly = async (): Promise<never> => {
        throw Error('Read-only storage.')
      }
      const tree = new HashTree({
        store: {
          has: readonly,
          put: readonly,
          delete: readonly,
          async get(blockHash) {
            sig.throwIfAborted()
            if (hexKey32(blockHash, 0) === rootHex) return rootRaw
            if (--lookups < 0) throw Error('Too many blocks.')
            const raw = await readBlock(blockHash, SINGLE_BLOCK_LIMIT + 64, sig)
            if (!hashEquals(await sha256(raw), blockHash)) throw Error('Corrupt block.')
            return raw
          },
        },
      })
      data = hasKey
        ? await tree.readFileRange({ hash, key }, offset, offset + len)
        : await tree.readFileRange({ hash }, offset, offset + len)
    }

    if (this.disposed || epoch !== this.epoch) return
    if (!data) {
      this.enqueue({ reqId: req.reqId, status: IO_STATUS_NOT_FOUND, op: req.op }, epoch)
      return
    }
    this.stats.externalReadBytes += data.byteLength
    this.emitStats()
    this.enqueue({ reqId: req.reqId, status: IO_STATUS_OK, op: req.op, payload: data }, epoch)
  }

  private async handleRoot({ reqId, op, payload }: IoRequest, epoch: number) {
    const n = payload[0]
    const name = String.fromCharCode(...payload.subarray(1, 1 + n))
    const count = (payload.length - n - 1) / 32
    if (!validRootName(name) || !Number.isInteger(count) ||
        (op === IO_OP_RETAIN ? count < 1 || count > MAX_ROOT_BLOCKS : count !== 0)) {
      this.enqueue({ reqId, op, status: IO_STATUS_INVALID }, epoch)
      return
    }
    const read = op === IO_OP_RESOLVE
    const allowed = read ? this.opts.getPermissions().storageRead : await this.ensurePermission('storageWrite')
    if (this.disposed || epoch !== this.epoch) return
    if (!allowed) {
      this.enqueue({ reqId, op, status: IO_STATUS_DENIED }, epoch)
      return
    }
    const game = this.opts.gameId
    if (read) {
      const hash = await this.storage.resolve(game, name)
      this.enqueue({ reqId, op, status: hash ? IO_STATUS_OK : IO_STATUS_NOT_FOUND, payload: hash ?? undefined }, epoch)
      return
    }
    const ok = op === IO_OP_RELEASE
      ? await this.storage.release(game, name)
      : await this.storage.retain(game, name, Array.from({ length: count }, (_, i) =>
          payload.subarray(1 + n + 32 * i, 1 + n + 32 * (i + 1))))
    if (ok) await this.refreshUsage()
    this.enqueue({ reqId, op, status: ok ? IO_STATUS_OK : IO_STATUS_NOT_FOUND }, epoch)
  }

  private async handleStorageWrite(req: IoRequest, epoch: number): Promise<void> {
    if (req.payload.byteLength === 0 || req.payload.byteLength > MAX_IO_PAYLOAD) {
      this.enqueue({ reqId: req.reqId, status: IO_STATUS_INVALID, op: req.op }, epoch)
      return
    }
    const allowed = await this.ensurePermission('storageWrite')
    if (this.disposed || epoch !== this.epoch) return
    if (!allowed) {
      this.enqueue({ reqId: req.reqId, status: IO_STATUS_DENIED, op: req.op }, epoch)
      return
    }
    const res = await this.storage.put(this.opts.gameId, req.payload)
    if (this.disposed || epoch !== this.epoch) return
    this.stats.extraWrittenBytes += req.payload.byteLength
    this.stats.extraUsedBytes = res.usedBytes
    this.stats.extraQuotaBytes = res.quotaBytes
    this.emitStats()
    this.enqueue({ reqId: req.reqId, status: IO_STATUS_OK, op: req.op, payload: res.hash }, epoch)
  }

  private async handleWorldTree(req: IoRequest, epoch: number): Promise<void> {
    const { reqId, op, flags, payload } = req
    if (flags !== 0) {
      this.enqueue({ reqId, op, status: IO_STATUS_INVALID }, epoch)
      return
    }
    const worldTree = this.opts.worldTree
    if (!worldTree) {
      this.enqueue({ reqId, op, status: IO_STATUS_DENIED }, epoch)
      return
    }
    if (op === IO_OP_WORLD_LIST) {
      const parsed = parseWorldListRequest(payload)
      if (!parsed) {
        this.enqueue({ reqId, op, status: IO_STATUS_INVALID }, epoch)
        return
      }
      const res = await worldTree.list(parsed.prefix, parsed.startIndex, parsed.maxEntries, MAX_IO_PAYLOAD)
      if (this.disposed || epoch !== this.epoch) return
      this.enqueue({ reqId, op, status: IO_STATUS_OK, payload: encodeWorldListResponse(res) }, epoch)
    } else if (op === IO_OP_WORLD_READ) {
      const parsed = parseWorldReadRequest(payload)
      if (!parsed) {
        this.enqueue({ reqId, op, status: IO_STATUS_INVALID }, epoch)
        return
      }
      const res = await worldTree.read(parsed.path, parsed.offset, parsed.len)
      if (this.disposed || epoch !== this.epoch) return
      if (!res) {
        this.enqueue({ reqId, op, status: IO_STATUS_NOT_FOUND }, epoch)
        return
      }
      this.enqueue({ reqId, op, status: IO_STATUS_OK, payload: encodeWorldReadResponse(res.totalSize, res.data) }, epoch)
    } else if (op === IO_OP_WORLD_WRITE) {
      const parsed = parseWorldWriteRequest(payload)
      if (!parsed) {
        this.enqueue({ reqId, op, status: IO_STATUS_INVALID }, epoch)
        return
      }
      const res = await worldTree.writeChunk(parsed.path, parsed.offset, parsed.totalLen, parsed.chunk)
      if (this.disposed || epoch !== this.epoch) return
      this.enqueue({
        reqId,
        op,
        status: IO_STATUS_OK,
        payload: encodeWorldWriteResponse(res.committed, res.contentHash, res.usedBytes, res.quotaBytes),
      }, epoch)
    } else if (op === IO_OP_WORLD_DELETE) {
      const parsed = parseWorldDeleteRequest(payload)
      if (!parsed) {
        this.enqueue({ reqId, op, status: IO_STATUS_INVALID }, epoch)
        return
      }
      const res = await worldTree.deleteFile(parsed.path)
      if (this.disposed || epoch !== this.epoch) return
      if (!res.deleted) {
        this.enqueue({ reqId, op, status: IO_STATUS_NOT_FOUND }, epoch)
        return
      }
      this.enqueue({ reqId, op, status: IO_STATUS_OK, payload: encodeWorldDeleteResponse(res.usedBytes, res.quotaBytes) }, epoch)
    }
  }

  private async handlePublicWorld(req: IoRequest, epoch: number): Promise<void> {
    const { reqId, op, flags, payload } = req
    const hub = this.opts.publicWorlds
    if (!hub) {
      this.enqueue({ reqId, op, status: IO_STATUS_DENIED }, epoch)
      return
    }
    if (op === IO_OP_PUBLIC_WORLD_PUBLISH) {
      const parsed = parsePublicWorldPublishRequest(flags, payload)
      if (!parsed) {
        this.enqueue({ reqId, op, status: IO_STATUS_INVALID }, epoch)
        return
      }
      const resPayload = await hub.publish(parsed)
      if (this.disposed || epoch !== this.epoch) return
      this.enqueue({ reqId, op, status: IO_STATUS_OK, payload: resPayload }, epoch)
    } else if (op === IO_OP_PUBLIC_WORLD_READ) {
      const parsed = parsePublicWorldReadRequest(flags, payload)
      if (!parsed) {
        this.enqueue({ reqId, op, status: IO_STATUS_INVALID }, epoch)
        return
      }
      const res = await hub.read(parsed, Boolean(this.opts.getPermissions().socialGraph))
      if (this.disposed || epoch !== this.epoch) return
      const status =
        res.status === 'ok'
          ? IO_STATUS_OK
          : res.status === 'denied'
            ? IO_STATUS_DENIED
            : IO_STATUS_NOT_FOUND
      this.enqueue({ reqId, op, status, payload: res.payload }, epoch)
    }
  }

  dispose(): void {
    this.disposed = true
    this.abort.abort()
    this.responses.length = 0
  }
}
