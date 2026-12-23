import { SocialGraph } from 'nostr-social-graph'
import {
  checkMobileGraphCoverage,
  DEFAULT_GRAPH_SNAPSHOT,
  MOBILE_GRAPH_MAX_BYTES,
  mobileGraphFile,
  openGraphSnapshot,
  PUBLIC_MOBILE_MIN_USERS,
  type GraphSnapshotOptions,
} from 'nostr-social-graph/hashtreeSnapshot'
import { graphSyncAuthors, syncGraphLists, type GraphSyncStats } from 'nostr-social-graph/publicGraphSync'
import type { Event } from 'nostr-tools/pure'
import { p2pActivity, type P2PActivityState } from './p2p-policy.ts'
import { PUBLIC_SOCIAL_ROOT } from './publisher-trust.ts'
import { graphSyncRelays } from './relays.ts'

export const SNAPSHOT_CHECK_TTL_MS = 24 * 60 * 60 * 1000
export const SNAPSHOT_FAILURE_BACKOFF_MS = 15 * 60 * 1000
export const NEGENTROPY_INTERVAL_MS = 5 * 60 * 1000
export const STARTUP_SETTLE_DELAY_MS = 3_000
export const IDLE_RESUME_DELAY_MS = 2_000
export const DEFAULT_NEGENTROPY_MAX_AUTHORS = 256
export const DEFAULT_NEGENTROPY_MAX_BYTES = 512 * 1024
export const DEFAULT_NEGENTROPY_TIMEOUT_MS = 6_000
export const DEFAULT_NEGENTROPY_DURATION_MS = 12_000
const RELAY_UNSUPPORTED_TTL_MS = 24 * 60 * 60 * 1000
const RELAY_FAILURE_COOLDOWN_MS = 10 * 60 * 1000
const MAX_CACHED_RELAYS = 64

export type RelayNegentropySupport = 'unknown' | 'supported' | 'unsupported'

interface RelayCapabilityEntry {
  support: RelayNegentropySupport
  updatedAt: number
  retryAfter: number
}

const relayCapabilities = new Map<string, RelayCapabilityEntry>()

function normalizeRelayKey(url: string): string {
  try {
    return new URL(url).href
  } catch {
    return url.trim()
  }
}

export function knownGraphRelaySupport(url: string, now = Date.now()): RelayNegentropySupport {
  const entry = relayCapabilities.get(normalizeRelayKey(url))
  if (!entry) return 'unknown'
  if (entry.support === 'unsupported' && now - entry.updatedAt >= RELAY_UNSUPPORTED_TTL_MS) {
    relayCapabilities.delete(normalizeRelayKey(url))
    return 'unknown'
  }
  return entry.support
}

export function rememberGraphRelaySupport(url: string, support: RelayNegentropySupport, now = Date.now()): void {
  if (support === 'unknown') return
  const key = normalizeRelayKey(url)
  const prev = relayCapabilities.get(key)
  relayCapabilities.delete(key)
  relayCapabilities.set(key, {
    support,
    updatedAt: now,
    retryAfter: support === 'supported' ? 0 : (prev?.retryAfter ?? 0),
  })
  if (relayCapabilities.size > MAX_CACHED_RELAYS) {
    const oldest = relayCapabilities.keys().next().value
    if (oldest !== undefined) relayCapabilities.delete(oldest)
  }
}

export function recordGraphRelayFailure(url: string, now = Date.now()): void {
  const key = normalizeRelayKey(url)
  const prev = relayCapabilities.get(key)
  relayCapabilities.delete(key)
  relayCapabilities.set(key, {
    support: prev?.support ?? 'unknown',
    updatedAt: prev?.updatedAt ?? now,
    retryAfter: now + RELAY_FAILURE_COOLDOWN_MS,
  })
  if (relayCapabilities.size > MAX_CACHED_RELAYS) {
    const oldest = relayCapabilities.keys().next().value
    if (oldest !== undefined) relayCapabilities.delete(oldest)
  }
}

export function resetGraphRelayCapabilities(): void {
  relayCapabilities.clear()
}

export function selectEligibleGraphRelays(relays: readonly string[], now = Date.now()): string[] {
  const seen = new Set<string>()
  const supported: string[] = []
  const unknown: string[] = []
  for (const raw of relays) {
    const key = normalizeRelayKey(raw)
    if (seen.has(key)) continue
    seen.add(key)
    const support = knownGraphRelaySupport(raw, now)
    if (support === 'unsupported') continue
    const entry = relayCapabilities.get(key)
    if (entry && entry.retryAfter > now) continue
    if (support === 'supported') supported.push(raw)
    else unknown.push(raw)
  }
  return [...supported, ...unknown]
}

export function explicitlyRejectsNegentropy(raw: unknown, session: string): boolean {
  if (!session || typeof raw !== 'string' || raw.length > 2_048 || !/^\s*\[\s*"(NEG-ERR|NOTICE)"/.test(raw)) {
    return false
  }
  try {
    const frame = JSON.parse(raw) as unknown[]
    const protocol = /neg-open|negentropy|nip-?77/i
    const reason =
      frame[0] === 'NEG-ERR' && frame[1] === session
        ? frame[2]
        : frame[0] === 'NOTICE' && typeof frame[1] === 'string' && protocol.test(frame[1])
          ? frame[1]
          : null
    if (typeof reason !== 'string') return false
    return (
      /^(?:(?:blocked|error):\s*)?(?:unsupported|not supported|not implemented|disabled|not enabled)[.!]?$/i.test(
        reason.trim(),
      ) ||
      (protocol.test(reason) &&
        /unsupported|not supported|unknown (?:command|message|verb)|unrecognized|not implemented|disabled|not enabled/i.test(
          reason,
        ))
    )
  } catch {
    return false
  }
}

/**
 * Wrap a WebSocket constructor to detect relays that explicitly reject NIP-77
 * `NEG-OPEN` (closing immediately instead of burning a full batch timeout) and
 * mark relays that complete a valid `NEG-CLOSE` as supported.
 */
export function observingGraphSocket(
  Base: typeof WebSocket,
  report: (url: string, support: RelayNegentropySupport) => void = rememberGraphRelaySupport,
): typeof WebSocket {
  return class ObservingGraphSocket extends Base {
    private negotiation = ''
    private readonly relayUrl: string

    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols)
      this.relayUrl = typeof url === 'string' ? url : url.href
      this.addEventListener('message', (event) => {
        if (explicitlyRejectsNegentropy(event.data, this.negotiation)) {
          report(this.url || this.relayUrl, 'unsupported')
          this.negotiation = ''
          if (
            typeof event.data === 'string' &&
            /^\s*\[\s*"NOTICE"/.test(event.data) &&
            this.readyState < Base.CLOSING
          ) {
            this.close()
          }
        }
      })
    }

    override send(data: Parameters<WebSocket['send']>[0]): void {
      super.send(data)
      if (typeof data !== 'string') return
      const opening = /^\["NEG-OPEN","([^"]{1,128})",/.exec(data)
      if (opening) {
        this.negotiation = opening[1]!
      } else if (this.negotiation && data === JSON.stringify(['NEG-CLOSE', this.negotiation])) {
        report(this.url || this.relayUrl, 'supported')
        this.negotiation = ''
      }
    }
  }
}

export interface AuthorSweepCursor {
  root?: string
  nearOffset: number
  farOffset: number
}

function takeCircular(list: readonly string[], offset: number, count: number): string[] {
  const n = Math.max(0, Math.min(count, list.length))
  if (n === 0) return []
  const out = new Array<string>(n)
  const start = offset % list.length
  for (let i = 0; i < n; i++) {
    out[i] = list[(start + i) % list.length]!
  }
  return out
}

/**
 * Pick a bounded near-first author batch for one Negentropy pass: up to half
 * on distance 0–1 (root + direct follows) and the remainder rotating outward.
 */
export function selectSyncAuthorBatch(
  graph: SocialGraph,
  cursor: AuthorSweepCursor,
  maxAuthors = DEFAULT_NEGENTROPY_MAX_AUTHORS,
): { authors: string[]; nearCount: number; farCount: number } {
  const root = graph.getRoot()
  if (cursor.root !== root) {
    cursor.root = root
    cursor.nearOffset = 0
    cursor.farOffset = 0
  }
  const all = graphSyncAuthors(graph)
  if (!all.length || maxAuthors <= 0) return { authors: [], nearCount: 0, farCount: 0 }

  const split = maxAuthors < 2 ? 0 : all.findIndex((pk) => graph.getFollowDistance(pk) > 1)
  const near = split < 0 ? all : all.slice(0, split)
  const far = split < 0 ? [] : all.slice(split)

  const nearBudget = Math.max(maxAuthors >> 1, maxAuthors - far.length)
  const nearBatch = takeCircular(near, cursor.nearOffset, nearBudget)
  const farBatch = takeCircular(far, cursor.farOffset, maxAuthors - nearBatch.length)
  return {
    authors: [...nearBatch, ...farBatch],
    nearCount: nearBatch.length,
    farCount: farBatch.length,
  }
}

export function advanceAuthorSweepCursor(
  cursor: AuthorSweepCursor,
  nearCount: number,
  farCount: number,
  completedAuthors: number,
): void {
  const completedNear = Math.min(completedAuthors, nearCount)
  const completedFar = Math.min(farCount, Math.max(0, completedAuthors - nearCount))
  cursor.nearOffset += completedNear
  cursor.farOffset += completedFar
}

export interface SignedSnapshotRefreshOptions {
  root?: string
  currentCompletedAt?: number
  currentEventId?: string
  minUsers?: number
  maxBytes?: number
  signal?: AbortSignal
  snapshot?: GraphSnapshotOptions
}

export type SignedSnapshotRefreshResult =
  | { status: 'up-to-date'; completedAt: number; eventId: string }
  | { status: 'updated'; graph: SocialGraph; completedAt: number; eventId: string; bytes: number }

/**
 * Check the signed Hashtree social-graph directory (`manifest.json` ~1 KB first)
 * and download the bounded mobile `.bin` projection only when a newer generation
 * exists. Never throws away local state; callers merge the returned graph.
 */
export async function refreshSignedSnapshot(
  options: SignedSnapshotRefreshOptions = {},
): Promise<SignedSnapshotRefreshResult> {
  const root = options.root ?? PUBLIC_SOCIAL_ROOT
  const maxBytes = options.maxBytes ?? MOBILE_GRAPH_MAX_BYTES
  const timeout = AbortSignal.timeout(8_000)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout

  const snapshot = await openGraphSnapshot({ ...options.snapshot, signal })
  const completedAt = snapshot.manifest.graph_completed_at
  const eventId = snapshot.eventId

  if (
    (options.currentEventId && eventId === options.currentEventId) ||
    (options.currentCompletedAt && completedAt <= options.currentCompletedAt)
  ) {
    return { status: 'up-to-date', completedAt, eventId }
  }

  const file = mobileGraphFile(snapshot.manifest, root)
  const bytes = await snapshot.readFile(file, { signal, maxBytes })
  const graph = await SocialGraph.fromBinary(root, bytes)
  const minUsers =
    options.minUsers ??
    (snapshot.publisher === DEFAULT_GRAPH_SNAPSHOT.publisher && snapshot.treeName === DEFAULT_GRAPH_SNAPSHOT.treeName
      ? PUBLIC_MOBILE_MIN_USERS
      : 0)
  checkMobileGraphCoverage(graph.size().users, snapshot.publisher, snapshot.treeName, minUsers)
  const size = graph.size()
  if (!graph.getListRevision(root, 3) && !graph.getFollowedByUser(root).size) {
    throw new Error('Signed graph snapshot has no discovery root list')
  }
  if (graph.getInternalData().ids.size > 30_000 || size.users > 30_000 || size.follows + size.mutes > 180_000) {
    throw new Error('Signed graph snapshot exceeds node/edge budget')
  }

  return { status: 'updated', graph, completedAt, eventId, bytes: bytes.byteLength }
}

export interface NegentropyPassOptions {
  graph: SocialGraph
  cursor: AuthorSweepCursor
  relays?: readonly string[]
  maxAuthors?: number
  maxBytes?: number
  timeoutMs?: number
  maxDurationMs?: number
  signal?: AbortSignal
  onEvent?: (event: Event) => void
  webSocket?: typeof WebSocket
  now?: () => number
}

export interface NegentropyPassResult {
  attemptedRelays: number
  succeededRelay: string | null
  stats: GraphSyncStats
}

/**
 * Run one bounded near-first NIP-77 catch-up pass. Tries eligible relays one at
 * a time and stops immediately once a single healthy relay completes the batch,
 * avoiding redundant multi-relay negotiation overhead.
 */
export async function runNegentropySyncPass(options: NegentropyPassOptions): Promise<NegentropyPassResult> {
  const nowFn = options.now ?? (() => Date.now())
  const now = nowFn()
  const maxAuthors = options.maxAuthors ?? DEFAULT_NEGENTROPY_MAX_AUTHORS
  const maxBytes = options.maxBytes ?? DEFAULT_NEGENTROPY_MAX_BYTES
  const timeoutMs = options.timeoutMs ?? DEFAULT_NEGENTROPY_TIMEOUT_MS
  const maxDurationMs = options.maxDurationMs ?? DEFAULT_NEGENTROPY_DURATION_MS

  const emptyStats: GraphSyncStats = {
    sentBytes: 0,
    receivedBytes: 0,
    receivedEvents: 0,
    appliedEvents: 0,
    batches: 0,
    fallbackBatches: 0,
    elapsedMs: 0,
    limited: false,
    failedRelays: 0,
    completedAuthors: 0,
  }

  const { authors, nearCount, farCount } = selectSyncAuthorBatch(options.graph, options.cursor, maxAuthors)
  if (!authors.length) {
    return { attemptedRelays: 0, succeededRelay: null, stats: emptyStats }
  }

  const eligible = selectEligibleGraphRelays(options.relays ?? graphSyncRelays, now)
  if (!eligible.length) {
    return { attemptedRelays: 0, succeededRelay: null, stats: emptyStats }
  }

  const BaseSocket = options.webSocket ?? globalThis.WebSocket
  if (!BaseSocket) {
    return { attemptedRelays: 0, succeededRelay: null, stats: emptyStats }
  }
  const wrappedSocket = observingGraphSocket(BaseSocket, (url, support) =>
    rememberGraphRelaySupport(url, support, nowFn()),
  )

  const combined: GraphSyncStats = { ...emptyStats }
  const overallDeadline = now + maxDurationMs
  let attemptedRelays = 0
  let succeededRelay: string | null = null

  for (const relay of eligible) {
    options.signal?.throwIfAborted()
    const remainingMs = overallDeadline - nowFn()
    if (remainingMs < 200) {
      combined.limited = true
      break
    }
    const remainingBytes = maxBytes - (combined.sentBytes + combined.receivedBytes)
    if (remainingBytes < 4096) {
      combined.limited = true
      break
    }
    attemptedRelays++
    const passStats = await syncGraphLists({
      graph: options.graph,
      relays: [relay],
      authors,
      maxAuthors: authors.length,
      maxBytes: remainingBytes,
      timeoutMs: Math.min(timeoutMs, remainingMs),
      maxDurationMs: Math.max(100, remainingMs),
      signal: options.signal,
      onEvent: options.onEvent,
      webSocket: wrappedSocket,
    })
    combined.sentBytes += passStats.sentBytes
    combined.receivedBytes += passStats.receivedBytes
    combined.receivedEvents += passStats.receivedEvents
    combined.appliedEvents += passStats.appliedEvents
    combined.batches += passStats.batches
    combined.elapsedMs += passStats.elapsedMs
    combined.failedRelays += passStats.failedRelays
    combined.completedAuthors = Math.max(combined.completedAuthors, passStats.completedAuthors)

    if (passStats.failedRelays === 0 && passStats.completedAuthors >= authors.length) {
      succeededRelay = relay
      break
    }
    if (passStats.failedRelays > 0 && knownGraphRelaySupport(relay, nowFn()) !== 'unsupported') {
      recordGraphRelayFailure(relay, nowFn())
    }
  }

  if (combined.completedAuthors > 0) {
    advanceAuthorSweepCursor(options.cursor, nearCount, farCount, combined.completedAuthors)
  }

  return { attemptedRelays, succeededRelay, stats: combined }
}

export interface BackgroundGraphMeta {
  snapshotCompletedAt?: number
  snapshotEventId?: string
  lastSnapshotCheckAt?: number
  lastNegentropySyncAt?: number
}

export interface BackgroundGraphSyncControllerOptions {
  getGraph: () => SocialGraph | undefined
  getMeta: () => BackgroundGraphMeta
  getBundledCompletedAt: () => number
  onSnapshotMerged: (
    candidate: SocialGraph,
    info: { completedAt: number; eventId: string; checkedAt: number },
  ) => Promise<void>
  onSnapshotChecked: (info: { checkedAt: number; completedAt?: number; eventId?: string }) => void
  onNegentropyEvents: (events: readonly Event[], checkedAt: number) => Promise<void>
  relays?: readonly string[]
  snapshot?: GraphSnapshotOptions
  startupDelayMs?: number
  idleResumeDelayMs?: number
  snapshotTtlMs?: number
  negentropyIntervalMs?: number
  maxAuthors?: number
  maxBytes?: number
  webSocket?: typeof WebSocket
  now?: () => number
  isOnline?: () => boolean
  activity?: Pick<typeof p2pActivity, 'subscribe' | 'getState'>
}

export function isBackgroundGraphSyncAllowed(state: P2PActivityState, online = true): boolean {
  return online && !state.foregroundGame && !state.multiplayerActive && !state.streamActive && !state.pageHidden
}

/**
 * Lifecycle-aware background graph maintainer:
 * - Waits until initial startup settles before opening any background sockets.
 * - Immediately aborts any in-flight refresh or Negentropy pass when a game,
 *   multiplayer session, live stream, hidden tab, or offline state begins.
 * - Checks the signed Hashtree snapshot at most once per 24h (15m backoff on
 *   transient error) and runs one 256-author near-first NIP-77 pass every 5m.
 */
export function startBackgroundGraphSyncController(
  options: BackgroundGraphSyncControllerOptions,
): () => void {
  const nowFn = options.now ?? (() => Date.now())
  const isOnline =
    options.isOnline ?? (() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false))
  const activity = options.activity ?? p2pActivity
  const startupDelayMs = options.startupDelayMs ?? STARTUP_SETTLE_DELAY_MS
  const idleResumeDelayMs = options.idleResumeDelayMs ?? IDLE_RESUME_DELAY_MS
  const snapshotTtlMs = options.snapshotTtlMs ?? SNAPSHOT_CHECK_TTL_MS
  const negentropyIntervalMs = options.negentropyIntervalMs ?? NEGENTROPY_INTERVAL_MS

  const cursor: AuthorSweepCursor = { nearOffset: 0, farOffset: 0 }
  let stopped = false
  let running = false
  let hasRunOnce = false
  let snapshotRetryAt = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let inflight: AbortController | undefined

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const canRun = () => !stopped && isBackgroundGraphSyncAllowed(activity.getState(), isOnline())

  const nextDelayMs = (now: number): number => {
    const meta = options.getMeta()
    const snapshotDue = Math.max(
      (meta.lastSnapshotCheckAt ?? 0) + snapshotTtlMs,
      snapshotRetryAt,
    )
    const negDue = (meta.lastNegentropySyncAt ?? 0) + negentropyIntervalMs
    const earliest = Math.min(snapshotDue, negDue)
    const remaining = earliest - now
    if (remaining <= 0) return hasRunOnce ? idleResumeDelayMs : startupDelayMs
    return Math.max(hasRunOnce ? idleResumeDelayMs : startupDelayMs, remaining)
  }

  const schedule = (explicitDelay?: number) => {
    clearTimer()
    if (!canRun() || running) return
    const delay = explicitDelay ?? nextDelayMs(nowFn())
    timer = setTimeout(() => {
      timer = undefined
      void tick()
    }, delay)
  }

  const tick = async () => {
    if (!canRun() || running) return
    const graph = options.getGraph()
    if (!graph) {
      schedule(Math.max(idleResumeDelayMs, 5_000))
      return
    }
    running = true
    hasRunOnce = true
    const abort = new AbortController()
    inflight = abort

    try {
      const now = nowFn()
      const meta = options.getMeta()
      const snapshotDue = now >= Math.max((meta.lastSnapshotCheckAt ?? 0) + snapshotTtlMs, snapshotRetryAt)

      if (snapshotDue && !abort.signal.aborted) {
        try {
          const currentCompletedAt = Math.max(meta.snapshotCompletedAt ?? 0, options.getBundledCompletedAt())
          const res = await refreshSignedSnapshot({
            root: PUBLIC_SOCIAL_ROOT,
            currentCompletedAt,
            currentEventId: meta.snapshotEventId,
            signal: abort.signal,
            snapshot: options.snapshot,
          })
          if (!abort.signal.aborted && canRun()) {
            const checkedAt = nowFn()
            if (res.status === 'updated') {
              await options.onSnapshotMerged(res.graph, {
                completedAt: res.completedAt,
                eventId: res.eventId,
                checkedAt,
              })
            } else {
              options.onSnapshotChecked({
                checkedAt,
                completedAt: res.completedAt,
                eventId: res.eventId,
              })
            }
          }
        } catch {
          if (!abort.signal.aborted) {
            snapshotRetryAt = nowFn() + SNAPSHOT_FAILURE_BACKOFF_MS
          }
        }
      }

      const afterSnapshotNow = nowFn()
      const latestMeta = options.getMeta()
      const negDue = afterSnapshotNow >= (latestMeta.lastNegentropySyncAt ?? 0) + negentropyIntervalMs
      const activeGraph = options.getGraph()

      if (negDue && activeGraph && !abort.signal.aborted && canRun()) {
        const applied: Event[] = []
        try {
          const pass = await runNegentropySyncPass({
            graph: activeGraph,
            cursor,
            relays: options.relays,
            maxAuthors: options.maxAuthors,
            maxBytes: options.maxBytes,
            signal: abort.signal,
            onEvent: (ev) => {
              applied.push(ev)
            },
            webSocket: options.webSocket,
            now: nowFn,
          })
          if (!abort.signal.aborted) {
            await options.onNegentropyEvents(applied, nowFn())
          }
          void pass
        } catch {
          if (!abort.signal.aborted && applied.length > 0) {
            await options.onNegentropyEvents(applied, nowFn())
          }
        }
      }
    } finally {
      if (inflight === abort) inflight = undefined
      running = false
      if (canRun()) {
        schedule(Math.max(60_000, nextDelayMs(nowFn())))
      }
    }
  }

  const handleStateChange = () => {
    if (!canRun()) {
      clearTimer()
      inflight?.abort()
      inflight = undefined
    } else if (!running && timer === undefined) {
      schedule()
    }
  }

  const unsubActivity = activity.subscribe(() => handleStateChange())
  const onOnline = () => handleStateChange()
  const onOffline = () => handleStateChange()
  globalThis.addEventListener?.('online', onOnline)
  globalThis.addEventListener?.('offline', onOffline)

  handleStateChange()

  return () => {
    stopped = true
    clearTimer()
    inflight?.abort()
    inflight = undefined
    unsubActivity()
    globalThis.removeEventListener?.('online', onOnline)
    globalThis.removeEventListener?.('offline', onOffline)
  }
}
