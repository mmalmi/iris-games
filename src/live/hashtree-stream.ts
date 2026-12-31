import {
  HashTree,
  hashEquals,
  sha256,
  toHex,
  type CID,
  type Hash,
  type Store,
} from '@hashtree/core'
import {
  HASHTREE_LABEL,
  HASHTREE_ROOT_KIND,
  HASHTREE_ROOT_KINDS,
  parseHashtreeRootEvent,
} from '@hashtree/nostr'
import {
  HashtreeLiveBroadcast,
  type BroadcastSnapshot,
  type BroadcastStopResult,
} from '@iris/live/broadcast'
import { liveTreeName, normalizePublicRelayHints, resolveLiveGatewayOrigin } from '@iris/live'
import {
  joinAtTime,
  LiveVideoPlayback,
  liveVideoSnapshot,
  mediaSourceFor,
  playbackRangeReader,
  type LiveVideoSnapshot,
} from '@iris/live/playback'
import { LiveStorage } from '@iris/live/storage'
import { verifyEvent, type Event } from 'nostr-tools/pure'
import { getSharedBlockCache, MAX_CACHE_BLOCK_BYTES } from '../block-cache.ts'
import { publishPublicNostr, subscribePublicNostr } from '../nostr-bus.ts'
import { getBlossomServers, remoteBlock } from '../pack.ts'
import {
  ensureP2PMesh,
  getActiveP2PMesh,
  registerLiveStreamBlockProvider,
} from '../p2p-mesh.ts'
import type { Signer } from './chat.ts'
import {
  address,
  announcement,
  canonicalGameUrl,
  GAMES_SITE_URL,
  invite,
  isFipsPeerId,
  streamDescription,
  videoReplayUrl,
  type Broadcast,
} from './links.ts'
import { computePipLayout, type PipLayout } from './media.ts'
import { deriveConfiguredBlossomServers } from '../hashtree.ts'

const MAX_LIVE_RAM_BYTES = 32 * 1024 * 1024
const CAPTURE_FPS = 24
const MAX_CAPTURE_EDGE = 1280
const LIVE_HEARTBEAT_MS = 5 * 60_000
const BLOSSOM_BACKOFF_BASE_MS = 5_000
const BLOSSOM_BACKOFF_MAX_MS = 30_000
const NIP71_VIDEO_KIND = 34235

function nowSec(): number {
  return Math.floor(Date.now() / 1000)
}

function isLoopbackHost(): boolean {
  if (typeof location === 'undefined') return false
  const host = location.hostname
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]'
}

function hasExplicitBlossomEnv(): boolean {
  const raw = (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_BLOSSOM_SERVERS
  return typeof raw === 'string' && raw.trim().length > 0
}

export function resolveLiveBlossomWriters(): string[] {
  const servers = deriveConfiguredBlossomServers().filter((s) => s.write).map((s) => s.url)
  if (servers.length === 0) return []
  if (isLoopbackHost() && !hasExplicitBlossomEnv()) return []
  return servers
}

function buildRoundedRectPath(x: number, y: number, w: number, h: number, r: number): Path2D | undefined {
  if (typeof Path2D === 'undefined') return undefined
  const path = new Path2D()
  const rad = Math.min(r, w / 2, h / 2)
  path.moveTo(x + rad, y)
  path.lineTo(x + w - rad, y)
  path.quadraticCurveTo(x + w, y, x + w, y + rad)
  path.lineTo(x + w, y + h - rad)
  path.quadraticCurveTo(x + w, y + h, x + w - rad, y + h)
  path.lineTo(x + rad, y + h)
  path.quadraticCurveTo(x, y + h, x, y + h - rad)
  path.lineTo(x, y + rad)
  path.quadraticCurveTo(x, y, x + rad, y)
  path.closePath()
  return path
}

/** Bounded RAM LRU block store for an active public live broadcast (optional local cache backup for replays). */
class LiveBlockBuffer implements Store {
  private readonly blocks = new Map<string, Uint8Array>()
  private totalBytes = 0
  private readonly persistLocally: boolean

  constructor(persistLocally: boolean) {
    this.persistLocally = persistLocally
  }

  async put(hash: Hash, data: Uint8Array): Promise<boolean> {
    if (!data.byteLength) return false
    const key = toHex(hash)
    const existed = this.blocks.has(key)
    const copy = data.slice()
    if (existed) {
      this.blocks.delete(key)
      this.blocks.set(key, copy)
    } else {
      while (this.totalBytes + copy.byteLength > MAX_LIVE_RAM_BYTES && this.blocks.size > 0) {
        const oldest = this.blocks.keys().next().value!
        this.totalBytes -= this.blocks.get(oldest)!.byteLength
        this.blocks.delete(oldest)
      }
      this.blocks.set(key, copy)
      this.totalBytes += copy.byteLength
    }
    if (this.persistLocally && copy.byteLength <= MAX_CACHE_BLOCK_BYTES) {
      void getSharedBlockCache().putVerified(hash, copy).catch(() => {})
    }
    return !existed
  }

  async get(hash: Hash): Promise<Uint8Array | null> {
    const key = toHex(hash)
    const hit = this.blocks.get(key)
    if (hit) {
      this.blocks.delete(key)
      this.blocks.set(key, hit)
      return hit
    }
    if (this.persistLocally) {
      return getSharedBlockCache().get(hash).catch(() => null)
    }
    return null
  }

  async has(hash: Hash): Promise<boolean> {
    if (this.blocks.has(toHex(hash))) return true
    if (this.persistLocally) {
      return getSharedBlockCache().has(hash).catch(() => false)
    }
    return false
  }

  async delete(hash: Hash): Promise<boolean> {
    const key = toHex(hash)
    const existing = this.blocks.get(key)
    if (!existing) return false
    this.totalBytes -= existing.byteLength
    this.blocks.delete(key)
    return true
  }

  clear(): void {
    this.blocks.clear()
    this.totalBytes = 0
  }
}

interface GameBroadcastMedia {
  readonly stream: MediaStream
  readonly compositeCanvas: HTMLCanvasElement
  setAudio(stream?: MediaStream): void
  setMic(stream?: MediaStream, live?: boolean): void
  setMicLive(live: boolean): void
  setCamera(stream?: MediaStream): void
  captureThumbnail(): Promise<Uint8Array | null>
  close(): void
}

function hasAudioTrack(stream: MediaStream | undefined): stream is MediaStream {
  return Boolean(stream && stream.getAudioTracks().length > 0)
}

function createGameBroadcastMedia(
  canvas: HTMLCanvasElement,
  initial: {
    audio?: MediaStream
    mic?: MediaStream
    micLive?: boolean
    camera?: MediaStream
  },
): GameBroadcastMedia {
  if (typeof canvas.captureStream !== 'function') {
    throw Error('Game streaming needs a browser that supports canvas capture.')
  }

  const rawW = canvas.width || 640
  const rawH = canvas.height || 360
  const scale = Math.min(1, MAX_CAPTURE_EDGE / Math.max(rawW, rawH))
  const outW = 2 * Math.max(1, Math.round((rawW * scale) / 2))
  const outH = 2 * Math.max(1, Math.round((rawH * scale) / 2))

  const compositeCanvas = document.createElement('canvas')
  compositeCanvas.width = outW
  compositeCanvas.height = outH
  const ctx = compositeCanvas.getContext('2d', { alpha: false })
  if (!ctx) throw Error('Could not initialize video capture canvas.')

  const gameVideo = document.createElement('video')
  gameVideo.muted = true
  gameVideo.playsInline = true
  const rawGameStream = canvas.captureStream(CAPTURE_FPS)
  gameVideo.srcObject = rawGameStream
  void gameVideo.play().catch(() => {})

  let closed = false
  let camStream: MediaStream | undefined = initial.camera
  let camVideo: HTMLVideoElement | undefined
  let pipCacheKey = ''
  let pipLayout: PipLayout | null = null
  let pipPath: Path2D | undefined

  function detachCamera() {
    if (!camVideo) return
    camVideo.pause()
    camVideo.srcObject = null
    camVideo = undefined
    pipCacheKey = ''
    pipLayout = null
    pipPath = undefined
  }

  function attachCamera() {
    detachCamera()
    if (closed || !camStream || !camStream.getVideoTracks().length) return
    const cam = (camVideo = document.createElement('video'))
    cam.muted = true
    cam.playsInline = true
    cam.srcObject = camStream
    void cam.play().catch(() => {})
  }
  attachCamera()

  function paint() {
    if (closed || !ctx) return
    if (gameVideo.readyState >= 2 && gameVideo.videoWidth > 0 && gameVideo.videoHeight > 0) {
      ctx.drawImage(gameVideo, 0, 0, outW, outH)
    } else if (canvas.width > 0 && canvas.height > 0) {
      ctx.drawImage(canvas, 0, 0, outW, outH)
    }
    if (camVideo && camVideo.readyState >= 2 && camVideo.videoWidth > 0 && camVideo.videoHeight > 0) {
      const key = `${outW}x${outH}:${camVideo.videoWidth}x${camVideo.videoHeight}`
      if (key !== pipCacheKey) {
        pipCacheKey = key
        pipLayout = computePipLayout(outW, outH, camVideo.videoWidth, camVideo.videoHeight)
        pipPath = pipLayout
          ? buildRoundedRectPath(pipLayout.dx, pipLayout.dy, pipLayout.dw, pipLayout.dh, pipLayout.radius)
          : undefined
      }
      if (pipLayout) {
        ctx.save()
        if (pipPath) ctx.clip(pipPath)
        else {
          ctx.beginPath()
          ctx.rect(pipLayout.dx, pipLayout.dy, pipLayout.dw, pipLayout.dh)
          ctx.clip()
        }
        ctx.translate(pipLayout.dx + pipLayout.dw, pipLayout.dy)
        ctx.scale(-1, 1)
        ctx.drawImage(
          camVideo,
          pipLayout.sx,
          pipLayout.sy,
          pipLayout.sw,
          pipLayout.sh,
          0,
          0,
          pipLayout.dw,
          pipLayout.dh,
        )
        ctx.restore()
        if (pipPath) {
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)'
          ctx.lineWidth = 1.5
          ctx.stroke(pipPath)
        }
      }
    }
  }

  paint()
  let lastPaintAt = performance.now()
  const onFrame = () => {
    if (closed) return
    lastPaintAt = performance.now()
    paint()
    if (typeof gameVideo.requestVideoFrameCallback === 'function') {
      gameVideo.requestVideoFrameCallback(onFrame)
    }
  }
  if (typeof gameVideo.requestVideoFrameCallback === 'function') {
    gameVideo.requestVideoFrameCallback(onFrame)
  }
  const fallbackTimer = window.setInterval(() => {
    if (!closed && performance.now() - lastPaintAt >= 80) {
      paint()
    }
  }, Math.round(1000 / CAPTURE_FPS))

  const captured = compositeCanvas.captureStream(CAPTURE_FPS)
  const tracks: MediaStreamTrack[] = [...captured.getVideoTracks()]

  // Only attach a WebAudio mixed track when game audio or mic is present so silent
  // games / headless browsers never stall MediaRecorder on a suspended AudioContext.
  let audioCtx: AudioContext | undefined
  let dest: MediaStreamAudioDestinationNode | undefined
  let gameAudioStream: MediaStream | undefined = initial.audio
  let micStream: MediaStream | undefined = initial.mic
  let micLive = initial.micLive ?? true
  let gameSource: MediaStreamAudioSourceNode | undefined
  let gameGain: GainNode | undefined
  let micSource: MediaStreamAudioSourceNode | undefined
  let micGain: GainNode | undefined

  function updateGains() {
    if (!audioCtx) return
    const now = audioCtx.currentTime
    const micActive = Boolean(micSource && micLive)
    if (micGain) {
      micGain.gain.cancelScheduledValues(now)
      micGain.gain.setTargetAtTime(micActive ? 1 : 0, now, 0.008)
    }
    if (gameGain) {
      gameGain.gain.cancelScheduledValues(now)
      gameGain.gain.setTargetAtTime(micActive ? 0.78 : 1, now, 0.015)
    }
  }

  function disconnectGameAudio() {
    try { gameSource?.disconnect() } catch { /* ignore */ }
    try { gameGain?.disconnect() } catch { /* ignore */ }
    gameSource = undefined
    gameGain = undefined
  }

  function disconnectMicAudio() {
    try { micSource?.disconnect() } catch { /* ignore */ }
    try { micGain?.disconnect() } catch { /* ignore */ }
    micSource = undefined
    micGain = undefined
  }

  function syncAudioNodes() {
    if (closed || !audioCtx || !dest) return
    if (hasAudioTrack(gameAudioStream)) {
      if (!gameSource) {
        try {
          gameSource = audioCtx.createMediaStreamSource(gameAudioStream)
          gameGain = audioCtx.createGain()
          gameSource.connect(gameGain)
          gameGain.connect(dest)
        } catch {
          disconnectGameAudio()
        }
      }
    } else if (gameSource) {
      disconnectGameAudio()
    }

    if (hasAudioTrack(micStream)) {
      if (!micSource) {
        try {
          micSource = audioCtx.createMediaStreamSource(micStream)
          micGain = audioCtx.createGain()
          micGain.gain.value = micLive ? 1 : 0
          micSource.connect(micGain)
          micGain.connect(dest)
        } catch {
          disconnectMicAudio()
        }
      }
    } else if (micSource) {
      disconnectMicAudio()
    }

    updateGains()
    if ((gameSource || micSource) && audioCtx.state === 'suspended') {
      void audioCtx.resume().catch(() => {})
    }
  }

  if (typeof AudioContext !== 'undefined') {
    try {
      audioCtx = new AudioContext()
      dest = audioCtx.createMediaStreamDestination()
      syncAudioNodes()
      const audioTrack = dest.stream.getAudioTracks()[0]
      if (audioTrack) tracks.push(audioTrack)
    } catch {
      void audioCtx?.close().catch(() => {})
      audioCtx = undefined
      dest = undefined
    }
  }

  const stream = new MediaStream(tracks)

  return {
    stream,
    compositeCanvas,
    setAudio(next) {
      if (closed || gameAudioStream === next) return
      gameAudioStream = next
      if (gameSource) disconnectGameAudio()
      syncAudioNodes()
    },
    setMic(next, live) {
      if (closed) return
      if (typeof live === 'boolean') micLive = live
      if (micStream !== next) {
        micStream = next
        if (micSource) disconnectMicAudio()
      }
      syncAudioNodes()
    },
    setMicLive(live) {
      if (closed || micLive === live) return
      micLive = live
      updateGains()
    },
    setCamera(next) {
      if (closed || camStream === next) return
      camStream = next
      attachCamera()
    },
    async captureThumbnail() {
      if (closed) return null
      paint()
      return new Promise<Uint8Array | null>((resolve) => {
        try {
          compositeCanvas.toBlob(
            async (blob) => {
              if (!blob) return resolve(null)
              resolve(new Uint8Array(await blob.arrayBuffer()))
            },
            'image/jpeg',
            0.8,
          )
        } catch {
          resolve(null)
        }
      })
    },
    close() {
      if (closed) return
      closed = true
      clearInterval(fallbackTimer)
      gameVideo.pause()
      gameVideo.srcObject = null
      rawGameStream.getTracks().forEach((t) => t.stop())
      captured.getTracks().forEach((t) => t.stop())
      detachCamera()
      disconnectGameAudio()
      disconnectMicAudio()
      const ctxToClose = audioCtx
      audioCtx = undefined
      dest = undefined
      void ctxToClose?.close().catch(() => {})
    },
  }
}

export interface HashtreeBroadcastHandle {
  setAudio(stream?: MediaStream): void
  setMic(stream?: MediaStream, live?: boolean): void
  setMicLive(live: boolean): void
  setCamera(stream?: MediaStream): void
  stop(): Promise<void>
}

export async function startHashtreeBroadcast(options: {
  room: Broadcast
  game: string
  gameUrl?: string
  signer: Signer
  canvas: HTMLCanvasElement
  audio?: MediaStream
  mic?: MediaStream
  micLive?: boolean
  camera?: MediaStream
  saveReplay: boolean
  relays: readonly string[]
  signal: AbortSignal
  notice(message: string): void
  ended(message: string): void
}): Promise<HashtreeBroadcastHandle> {
  const { room, game, gameUrl, signer, canvas, saveReplay, relays, signal } = options
  signal.throwIfAborted()
  const treeName = liveTreeName(room.peer)
  const relayHints = normalizePublicRelayHints(relays)

  const buffer = new LiveBlockBuffer(saveReplay)
  const tree = new HashTree({ store: buffer })
  const media = createGameBroadcastMedia(canvas, {
    audio: options.audio,
    mic: options.mic,
    micLive: options.micLive,
    camera: options.camera,
  })

  // Start FIPS P2P mesh so nearby / relay-free viewers can pull live Hashtree blocks directly.
  const meshPromise = ensureP2PMesh({ relays }).catch(() => null)
  registerLiveStreamBlockProvider((hash) => buffer.get(hash))

  const writers = resolveLiveBlossomWriters()
  const gatewayOrigin = resolveLiveGatewayOrigin(
    relays,
    writers.map((url) => ({ url, write: true })),
    GAMES_SITE_URL,
    { allowTestOrigin: import.meta.env.DEV || import.meta.env.MODE === 'test' },
  )

  const storage = writers.length
    ? new LiveStorage(writers, tree, async (event) => {
        const signed = await signer.signEvent(event)
        return { ...signed, kind: event.kind }
      })
    : undefined

  let blossomFailures = 0
  let blossomBackoffUntil = 0
  let lastRootAt = 0
  let lastActivityAt = 0
  let announcedGateway: string | undefined
  const startedSec = nowSec()
  let closed = false
  let activityPublishing: Promise<void> | undefined

  const publishEvent = async (event: Event) => {
    const res = await publishPublicNostr(event, { relays, includeP2P: true })
    if (!res.accepted) throw Error('Could not publish stream event.')
  }

  async function publishRoot(rootCid: CID): Promise<void> {
    lastRootAt = Math.max(lastRootAt + 1, nowSec())
    const tags: string[][] = [
      ['d', treeName],
      ['l', HASHTREE_LABEL],
      ['hash', toHex(rootCid.hash)],
    ]
    if (rootCid.key) tags.push(['key', toHex(rootCid.key)])
    const fipsPeerId = getActiveP2PMesh()?.localPeerId
    if (fipsPeerId && isFipsPeerId(fipsPeerId)) {
      tags.push(['fips', fipsPeerId])
    }
    const event = await signer.signEvent({
      kind: HASHTREE_ROOT_KIND,
      created_at: lastRootAt,
      content: '',
      tags,
    })
    if (event.pubkey !== room.host) return
    await publishEvent(event)
  }

  async function publishActivity(
    ended: boolean,
    opts?: { gateway?: string; includeRecording?: boolean },
  ): Promise<void> {
    lastActivityAt = Math.max(lastActivityAt + 1, nowSec())
    const draft = announcement(room, game, GAMES_SITE_URL, startedSec, lastActivityAt, ended, {
      gatewayOrigin: opts?.gateway,
      includeRecording: opts?.includeRecording ?? false,
      saveReplay,
      gameUrl,
      relayHints,
    })
    const event = await signer.signEvent(draft)
    if (event.pubkey !== room.host || (!ended && closed)) return
    await publishEvent(event)
  }

  function scheduleActivityHeartbeat(gateway?: string) {
    const upgrade = Boolean(gateway && gateway !== announcedGateway)
    if (activityPublishing || closed) return
    if (gateway) announcedGateway = gateway
    activityPublishing = publishActivity(false, { gateway: announcedGateway })
      .catch(() => {
        if (!closed && !upgrade) {
          options.notice('Could not list the stream. You can still share its link.')
        }
      })
      .finally(() => {
        activityPublishing = undefined
      })
  }

  async function publishReplayEvent(stopResult: BroadcastStopResult): Promise<void> {
    const watchUrl = `${GAMES_SITE_URL}/${invite(room)}`
    const replayUrl = videoReplayUrl(room)
    const gameLink = canonicalGameUrl(gameUrl, GAMES_SITE_URL)
    const durationSec = Math.max(1, Math.round(stopResult.durationMs / 1000))
    const tags: string[][] = [
      ['d', treeName],
      ['title', `${game} · Iris Games`],
      ['published_at', String(nowSec())],
      ['duration', String(durationSec)],
      ['r', replayUrl],
      ['r', watchUrl],
      ...(gameLink !== GAMES_SITE_URL ? [['r', gameLink]] : []),
      ['t', 'gaming'],
      ['t', 'iris-games'],
    ]
    if (stopResult.gatewayOrigin) {
      tags.push([
        'imeta',
        `url ${stopResult.gatewayOrigin}/live/${room.host}/${room.peer}/recording.m3u8`,
        'm application/vnd.apple.mpegurl',
      ])
    }
    const event = await signer.signEvent({
      kind: NIP71_VIDEO_KIND,
      created_at: nowSec(),
      content: streamDescription(room, game, GAMES_SITE_URL, {
        gameUrl,
        saveReplay: true,
        includeRecording: true,
      }),
      tags,
    })
    if (event.pubkey !== room.host) return
    await publishEvent(event).catch(() => {})
  }

  let broadcast: HashtreeLiveBroadcast
  try {
    await meshPromise
    signal.throwIfAborted()
    broadcast = await HashtreeLiveBroadcast.start({
      tree,
      id: room.peer,
      title: `${game} · Iris Games`,
      description: streamDescription(room, game, GAMES_SITE_URL, {
        gameUrl,
        saveReplay,
      }),
      activityAddress: address(room),
      input: media.stream,
      getPreview: () => media.compositeCanvas,
      videoBitsPerSecond: 1_600_000,
      enableDataSaver: false,
      hls: gatewayOrigin
        ? { gatewayOrigin, overlayText: 'HD on games.iris.to' }
        : undefined,
      snapshotIntervalMs: 1000,
      captureThumbnail: () => media.captureThumbnail(),
      async onSnapshot(snapshot: BroadcastSnapshot, snapSignal: AbortSignal) {
        if (storage) {
          const hasP2P = (getActiveP2PMesh()?.listConnectedPeerIds().length ?? 0) > 0
          const skipBlossom = snapshot.live && blossomBackoffUntil > Date.now() && hasP2P
          if (!skipBlossom) {
            try {
              await storage.ensure(snapshot.root, snapSignal)
              blossomFailures = 0
              blossomBackoffUntil = 0
            } catch (error) {
              if (snapSignal.aborted) throw error
              if (snapshot.live && hasP2P) {
                blossomFailures += 1
                blossomBackoffUntil =
                  Date.now() +
                  Math.min(
                    BLOSSOM_BACKOFF_MAX_MS,
                    BLOSSOM_BACKOFF_BASE_MS * 2 ** Math.min(4, blossomFailures - 1),
                  )
              } else if (!snapshot.live) {
                throw error
              }
            }
          }
        }
        if (snapshot.live && closed) return
        await publishRoot(snapshot.root)
        if (snapshot.live && snapshot.gatewayOrigin && snapshot.gatewayOrigin !== announcedGateway) {
          scheduleActivityHeartbeat(snapshot.gatewayOrigin)
        }
      },
      onError() {
        if (!closed) options.notice('Live update delayed. Still streaming locally.')
      },
    })
    if (signal.aborted) {
      closed = true
      await broadcast.stop({ finalizeArchive: false }).catch(() => {})
      registerLiveStreamBlockProvider(null)
      media.close()
      buffer.clear()
      signal.throwIfAborted()
    }
  } catch (error) {
    registerLiveStreamBlockProvider(null)
    media.close()
    buffer.clear()
    throw error
  }

  scheduleActivityHeartbeat()
  const heartbeatTimer = window.setInterval(() => {
    scheduleActivityHeartbeat(announcedGateway)
  }, LIVE_HEARTBEAT_MS)

  let stopping: Promise<void> | undefined
  function stop(): Promise<void> {
    if (stopping) return stopping
    closed = true
    clearInterval(heartbeatTimer)
    stopping = (async () => {
      try {
        const result = await broadcast.stop({ finalizeArchive: saveReplay })
        if (saveReplay && result.archived) {
          await Promise.resolve(activityPublishing).catch(() => {})
          await publishActivity(true, {
            gateway: result.gatewayOrigin ?? announcedGateway,
            includeRecording: Boolean(result.gatewayOrigin ?? announcedGateway),
          }).catch(() => {})
          await publishReplayEvent(result)
        } else {
          // Live-only stream: replace videos/live-<uuid> with an empty directory so no
          // stale live tree lingers and HLS immediately stops serving old segments.
          try {
            const emptyDir = await tree.putDirectory([])
            if (storage) {
              await storage.ensure(emptyDir.cid, AbortSignal.timeout(8000)).catch(() => {})
            }
            await publishRoot(emptyDir.cid).catch(() => {})
          } catch {
            /* best effort */
          }
          await Promise.resolve(activityPublishing).catch(() => {})
          await publishActivity(true, {
            gateway: undefined,
            includeRecording: false,
          }).catch(() => {})
        }
      } finally {
        media.close()
        // When a replay is saved without Blossom (pure P2P / local mode), keep serving the
        // finalized archive blocks until a newer stream starts or the page closes.
        if (saveReplay && !storage) {
          /* keep buffer registered for P2P replay readers */
        } else {
          registerLiveStreamBlockProvider(null)
          buffer.clear()
        }
      }
    })()
    return stopping
  }

  return {
    setAudio: (s) => media.setAudio(s),
    setMic: (s, live) => media.setMic(s, live),
    setMicLive: (live) => media.setMicLive(live),
    setCamera: (s) => media.setCamera(s),
    stop,
  }
}

function createLiveReadStore(
  signal: AbortSignal,
  getHostPeerId: () => string | undefined,
): Store {
  const cache = getSharedBlockCache()
  const useBlossom = getBlossomServers().length > 0 && (!isLoopbackHost() || hasExplicitBlossomEnv())
  return {
    async get(hash: Hash): Promise<Uint8Array | null> {
      if (signal.aborted) return null
      try {
        const cached = await cache.get(hash)
        if (cached && cached.byteLength > 0 && cached.byteLength <= MAX_CACHE_BLOCK_BYTES) {
          return cached
        }
      } catch {
        /* continue */
      }
      const provider = getActiveP2PMesh()
      const hostPeerId = getHostPeerId()
      const hex = toHex(hash)
      if (provider && hostPeerId) {
        try {
          const directSignal = AbortSignal.any([signal, AbortSignal.timeout(4500)])
          const direct = await provider.router.fetch(hex, hostPeerId, 0, directSignal)
          if (direct && direct.byteLength > 0 && direct.byteLength <= MAX_CACHE_BLOCK_BYTES) {
            if (hashEquals(await sha256(direct), hash)) {
              void cache.putVerified(hash, direct).catch(() => {})
              return direct
            }
          }
        } catch {
          /* fall through to Blossom / mesh */
        }
      }
      if (useBlossom) {
        try {
          return await remoteBlock(hash, MAX_CACHE_BLOCK_BYTES, signal, undefined, {
            extraBlossomServers: resolveLiveBlossomWriters(),
          })
        } catch {
          return null
        }
      }
      if (!provider) return null
      try {
        const reqSignal = AbortSignal.any([signal, AbortSignal.timeout(4500)])
        const data = await provider.router.fetch(hex, undefined, 2, reqSignal)
        if (!data || data.byteLength <= 0 || data.byteLength > MAX_CACHE_BLOCK_BYTES) return null
        if (!hashEquals(await sha256(data), hash)) return null
        void cache.putVerified(hash, data).catch(() => {})
        return data
      } catch {
        return null
      }
    },
    has(hash: Hash): Promise<boolean> {
      return cache.has(hash)
    },
    async put(): Promise<boolean> {
      return false
    },
    async delete(): Promise<boolean> {
      return false
    },
  }
}

export interface HashtreeWatchHandle {
  setMuted(muted: boolean): void
  close(): void
}

export async function startHashtreeWatch(options: {
  room: Broadcast
  video: HTMLVideoElement
  relays: readonly string[]
  signal: AbortSignal
  ready(): void
  ended(message: string): void
  notice(message: string): void
  onModeChange?(mode: 'live' | 'replay'): void
}): Promise<HashtreeWatchHandle> {
  const { room, video, relays, signal } = options
  signal.throwIfAborted()
  const treeName = liveTreeName(room.peer)
  const expectedHlsPrefix = `${GAMES_SITE_URL}/live/${room.host}/${room.peer}/`

  void ensureP2PMesh({ relays }).catch(() => null)

  let hostFipsPeerId: string | undefined
  const readStore = createLiveReadStore(signal, () => hostFipsPeerId)
  const tree = new HashTree({ store: readStore })

  let closed = false
  let muted = true
  let readyEmitted = false
  let playback: LiveVideoPlayback | undefined
  let playbackGeneration = 0
  let currentSnapshot: LiveVideoSnapshot | undefined
  let latestRootEvent: { id: string; created_at: number; cid: CID } | undefined
  let latestActivityEvent: { id: string; created_at: number; status?: string; streaming?: string; recording?: string } | undefined
  let usingNativeHls = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let endedGraceTimer: ReturnType<typeof setTimeout> | undefined
  let inspectionSeq = 0

  video.muted = muted
  video.playsInline = true
  video.autoplay = true

  const markReady = () => {
    if (closed || readyEmitted) return
    if (video.readyState >= 2 && video.videoWidth > 0) {
      readyEmitted = true
      options.ready()
    }
  }
  video.addEventListener('loadeddata', markReady)
  video.addEventListener('playing', markReady)
  video.addEventListener('canplay', markReady)

  function disposePlayback() {
    playbackGeneration++
    playback?.dispose()
    playback = undefined
    if (usingNativeHls) {
      usingNativeHls = false
      video.removeAttribute('src')
      video.load()
    }
  }

  function tryNativeHlsFallback(preferRecording = false): boolean {
    const fallbackFile = preferRecording || currentSnapshot?.live === false ? 'recording.m3u8' : 'index.m3u8'
    const hlsUrl =
      latestActivityEvent?.streaming ||
      latestActivityEvent?.recording ||
      `${expectedHlsPrefix}${fallbackFile}`
    if (!hlsUrl || !hlsUrl.startsWith(expectedHlsPrefix)) return false
    if (!video.canPlayType('application/vnd.apple.mpegurl')) return false
    disposePlayback()
    usingNativeHls = true
    options.onModeChange?.(hlsUrl.endsWith('/recording.m3u8') ? 'replay' : 'live')
    video.src = hlsUrl
    video.muted = muted
    void video.play().catch(() => {})
    return true
  }

  function startMsePlayback(snapshot: LiveVideoSnapshot, resumeAt?: number) {
    options.onModeChange?.(snapshot.live ? 'live' : 'replay')
    const Source = mediaSourceFor(snapshot.mimeType)
    if (!Source) {
      if (!tryNativeHlsFallback(!snapshot.live)) {
        options.notice('Waiting for compatible stream format…')
      }
      return
    }
    disposePlayback()
    const gen = playbackGeneration
    const readRange = playbackRangeReader(readStore, () => !closed && gen === playbackGeneration)
    // For ended replays opened fresh (resumeAt === undefined), start from 0:00
    // rather than jumping to the last live join point near EOF.
    const joinSnapshot =
      resumeAt !== undefined && snapshot.dvr
        ? { ...snapshot, join: joinAtTime(snapshot.dvr, resumeAt) }
        : snapshot.live
          ? snapshot
          : { ...snapshot, join: undefined }
    playback = new LiveVideoPlayback(
      Source,
      joinSnapshot,
      readRange,
      () => video,
      () => {
        if (closed || gen !== playbackGeneration) return
        if (!tryNativeHlsFallback(!snapshot.live)) {
          options.notice('Stream playback interrupted. Retrying…')
        }
      },
      resumeAt,
      undefined,
      () => markReady(),
      (seconds) => {
        if (closed || !currentSnapshot?.dvr) return
        startMsePlayback(currentSnapshot, seconds)
      },
    )
    video.src = playback.url
    video.muted = muted
    void video.play().catch(() => {})
  }

  function applySnapshot(snapshot: LiveVideoSnapshot) {
    if (closed) return
    clearTimeout(endedGraceTimer)
    endedGraceTimer = undefined
    currentSnapshot = snapshot
    options.onModeChange?.(snapshot.live ? 'live' : 'replay')
    if (playback && !usingNativeHls) {
      playback.update(snapshot)
    } else if (!usingNativeHls) {
      startMsePlayback(snapshot)
    }
  }

  async function inspectRoot(rootCid: CID, seq: number) {
    if (closed || seq !== inspectionSeq) return
    clearTimeout(retryTimer)
    retryTimer = undefined
    try {
      const listSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)])
      const entries = await tree.listDirectory(rootCid, listSignal)
      if (closed || seq !== inspectionSeq) return
      const videoEntry =
        entries.find((e) => e.name === 'video.webm' || e.name === 'video.mp4') ??
        entries.find((e) => e.name === 'hls.mp4')
      if (!videoEntry) {
        if (readyEmitted || latestActivityEvent?.status === 'ended') {
          options.ended('Stream ended')
        }
        return
      }
      const snapshot = liveVideoSnapshot(videoEntry)
      if (snapshot) {
        applySnapshot(snapshot)
        return
      }
    } catch {
      if (closed || seq !== inspectionSeq) return
      // Broadcaster's P2P peer or Blossom upload may still be converging; retry promptly.
      retryTimer = setTimeout(() => {
        if (!closed && seq === inspectionSeq && latestRootEvent) {
          void inspectRoot(latestRootEvent.cid, seq)
        }
      }, 450)
    }
  }

  function handleRootEvent(event: Event, peerHint?: string) {
    if (closed || event.pubkey !== room.host) return
    const fipsTag = event.tags.find((t) => t[0] === 'fips')?.[1]
    if (fipsTag && isFipsPeerId(fipsTag)) {
      hostFipsPeerId = fipsTag
      getActiveP2PMesh()?.observePeerHint(fipsTag)
    } else if (peerHint) {
      getActiveP2PMesh()?.observePeerHint(peerHint)
    }
    const parsed = parseHashtreeRootEvent(event)
    if (!parsed || parsed.treeName !== treeName || parsed.visibility !== 'public') return
    if (
      latestRootEvent &&
      (latestRootEvent.created_at > event.created_at ||
        (latestRootEvent.created_at === event.created_at && latestRootEvent.id <= event.id))
    ) {
      return
    }
    latestRootEvent = { id: event.id, created_at: event.created_at, cid: parsed.rootCid }
    const seq = ++inspectionSeq
    void inspectRoot(parsed.rootCid, seq)
  }

  function handleActivityEvent(event: Event) {
    if (closed || event.kind !== 30311 || event.pubkey !== room.host || !verifyEvent(event)) return
    const tag = (name: string) => event.tags.find((t) => t[0] === name)?.[1]
    if (tag('d') !== room.peer) return
    const status = tag('status')
    if (
      latestActivityEvent &&
      (latestActivityEvent.created_at > event.created_at ||
        (latestActivityEvent.created_at === event.created_at &&
          (latestActivityEvent.status === 'ended' || latestActivityEvent.id <= event.id)))
    ) {
      return
    }
    const streaming = event.tags.find((t) => t[0] === 'streaming' && t[1]?.startsWith(expectedHlsPrefix))?.[1]
    const recording = event.tags.find((t) => t[0] === 'recording' && t[1]?.startsWith(expectedHlsPrefix))?.[1]
    latestActivityEvent = { id: event.id, created_at: event.created_at, status, streaming, recording }

    if (status === 'ended' && !recording) {
      // Wait briefly for any saved 30064 replay root before declaring the stream ended
      // (a replay can exist in Hashtree even when HLS gateway recording URL is unset).
      if (currentSnapshot && !currentSnapshot.live) return
      clearTimeout(endedGraceTimer)
      endedGraceTimer = setTimeout(() => {
        if (closed) return
        if (currentSnapshot && !currentSnapshot.live) return
        if (!latestRootEvent || currentSnapshot?.live) {
          options.ended('Stream ended')
        }
      }, currentSnapshot?.live ? 500 : 2500)
      return
    }
    if (!playback && !usingNativeHls && (streaming || recording)) {
      const preferRec = !streaming && Boolean(recording)
      if (
        (currentSnapshot && !mediaSourceFor(currentSnapshot.mimeType)) ||
        (!currentSnapshot &&
          !mediaSourceFor('video/webm;codecs=vp8') &&
          !mediaSourceFor('video/mp4;codecs=avc1.42E01E'))
      ) {
        tryNativeHlsFallback(preferRec)
      }
    }
  }

  const sub = subscribePublicNostr(
    [
      { kinds: [...HASHTREE_ROOT_KINDS], authors: [room.host], '#d': [treeName], limit: 2 },
      { kinds: [30311], authors: [room.host], '#d': [room.peer], limit: 2 },
    ],
    {
      onEvent(event, info) {
        if (closed) return
        const src = info.source as string | { kind?: string; id?: string } | undefined
        const peerHint =
          typeof src === 'object' && src?.kind === 'fips-endpoint'
            ? src.id
            : typeof src === 'string' && /^(02|03)?[0-9a-f]{64}$/i.test(src)
              ? src
              : undefined
        if (event.kind === 30311) handleActivityEvent(event)
        else handleRootEvent(event, peerHint)
      },
    },
    { relays, includeIndex: false, includeP2P: true },
  )

  function close() {
    if (closed) return
    closed = true
    clearTimeout(retryTimer)
    retryTimer = undefined
    clearTimeout(endedGraceTimer)
    endedGraceTimer = undefined
    sub.close()
    video.removeEventListener('loadeddata', markReady)
    video.removeEventListener('playing', markReady)
    video.removeEventListener('canplay', markReady)
    disposePlayback()
    video.src = ''
  }

  signal.addEventListener('abort', close, { once: true })

  return {
    setMuted(next: boolean) {
      muted = next
      video.muted = next
      if (!next) void video.play().catch(() => {})
    },
    close,
  }
}
