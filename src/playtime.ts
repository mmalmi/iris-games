import { parseAddress } from './haps-address.ts'
import { isHexPubkey } from './publisher-trust.ts'

export const PLAYTIME_STORAGE_KEY = 'iris-games.history.v1'
export const IDLE_TIMEOUT_MS = 60_000
export const FLUSH_INTERVAL_MS = 15_000
export const SESSION_GAP_SECONDS = 300

const MAX_VIEWERS = 3
const MAX_GAMES_PER_VIEWER = 128
const MAX_SEARCHES_PER_VIEWER = 24
const STORAGE_VERSION = 1

export interface GameMeta {
  key: string
  author: string
  name: string
  genre?: string
  mode?: string
  description?: string
}

export interface GameHistoryEntry {
  key: string
  author: string
  name: string
  genre: string
  mode: string
  description: string
  /** Strictly active, non-idle, non-paused gameplay seconds accumulated on this device. */
  playSeconds: number
  /** Number of distinct play sessions. */
  sessions: number
  /** Unix timestamp (seconds) of the last active gameplay flush. */
  lastPlayedAt: number
  /** Unix timestamp (seconds) of the last explicit game open/preview. */
  openedAt?: number
  /** Unix timestamp (seconds) when explicitly saved (removed on unsave). */
  savedAt?: number
  /** Unix timestamp (seconds) when an invite was opened for this game. */
  invitedAt?: number
}

export interface SearchHistoryEntry {
  query: string
  at: number
}

export interface ViewerHistoryBucket {
  games: Record<string, GameHistoryEntry>
  searches: SearchHistoryEntry[]
  /** Optional unix timestamp (seconds) after which signals count toward linear taste. */
  tasteResetAt?: number
  updatedAt: number
}

interface StoredHistoryEnvelope {
  v: number
  buckets: Record<string, ViewerHistoryBucket>
}

export type HistoryStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export function viewerKey(pubkey: string | null | undefined): string {
  return pubkey && isHexPubkey(pubkey) ? pubkey : 'guest'
}

function cleanField(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

function finiteNonNeg(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function sanitizeEntry(raw: unknown): GameHistoryEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const key = cleanField(r.key, 160)
  const author = typeof r.author === 'string' && isHexPubkey(r.author) ? r.author : ''
  if (!key || !author) return null
  const name = cleanField(r.name, 120)
  const entry: GameHistoryEntry = {
    key,
    author,
    name: name || key.split('/').pop() || 'Game',
    genre: cleanField(r.genre, 40),
    mode: cleanField(r.mode, 40),
    description: cleanField(r.description, 200),
    playSeconds: Math.round(finiteNonNeg(r.playSeconds)),
    sessions: Math.min(100_000, Math.floor(finiteNonNeg(r.sessions))),
    lastPlayedAt: Math.floor(finiteNonNeg(r.lastPlayedAt)),
  }
  const openedAt = Math.floor(finiteNonNeg(r.openedAt))
  const savedAt = Math.floor(finiteNonNeg(r.savedAt))
  const invitedAt = Math.floor(finiteNonNeg(r.invitedAt))
  if (openedAt > 0) entry.openedAt = openedAt
  if (savedAt > 0) entry.savedAt = savedAt
  if (invitedAt > 0) entry.invitedAt = invitedAt
  return entry
}

function defaultStorage(): HistoryStorage | undefined {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

function readEnvelope(storage = defaultStorage()): StoredHistoryEnvelope {
  const empty: StoredHistoryEnvelope = { v: STORAGE_VERSION, buckets: {} }
  if (!storage) return empty
  try {
    const raw = storage.getItem(PLAYTIME_STORAGE_KEY)
    if (!raw || raw.length > 256 * 1024) return empty
    const parsed = JSON.parse(raw) as Partial<StoredHistoryEnvelope>
    if (!parsed || parsed.v !== STORAGE_VERSION || !parsed.buckets || typeof parsed.buckets !== 'object')
      return empty
    const buckets: Record<string, ViewerHistoryBucket> = {}
    for (const [vk, bucket] of Object.entries(parsed.buckets)) {
      if (vk !== 'guest' && !isHexPubkey(vk)) continue
      if (!bucket || typeof bucket !== 'object') continue
      const b = bucket as Partial<ViewerHistoryBucket>
      const games: Record<string, GameHistoryEntry> = {}
      if (b.games && typeof b.games === 'object') {
        for (const [gk, rawEntry] of Object.entries(b.games)) {
          const entry = sanitizeEntry(rawEntry)
          if (entry && entry.key === gk) games[gk] = entry
        }
      }
      const searches: SearchHistoryEntry[] = Array.isArray(b.searches)
        ? b.searches
            .map((s) => {
              if (!s || typeof s !== 'object') return null
              const rec = s as unknown as Record<string, unknown>
              const query = cleanField(rec.query, 80)
              const at = Math.floor(finiteNonNeg(rec.at))
              return query && at > 0 ? { query, at } : null
            })
            .filter((s): s is SearchHistoryEntry => s !== null)
            .slice(-MAX_SEARCHES_PER_VIEWER)
        : []
      const tasteResetAt = Math.floor(finiteNonNeg(b.tasteResetAt))
      buckets[vk] = {
        games,
        searches,
        ...(tasteResetAt > 0 ? { tasteResetAt } : {}),
        updatedAt: Math.floor(finiteNonNeg(b.updatedAt)),
      }
    }
    return { v: STORAGE_VERSION, buckets }
  } catch {
    return empty
  }
}

function trimGames(games: Record<string, GameHistoryEntry>): Record<string, GameHistoryEntry> {
  const entries = Object.values(games)
  if (entries.length <= MAX_GAMES_PER_VIEWER) return games
  entries.sort(
    (a, b) =>
      Math.max(b.lastPlayedAt, b.savedAt ?? 0, b.invitedAt ?? 0, b.openedAt ?? 0) -
        Math.max(a.lastPlayedAt, a.savedAt ?? 0, a.invitedAt ?? 0, a.openedAt ?? 0) ||
      b.playSeconds - a.playSeconds,
  )
  const out: Record<string, GameHistoryEntry> = {}
  for (const entry of entries.slice(0, MAX_GAMES_PER_VIEWER)) out[entry.key] = entry
  return out
}

function writeEnvelope(envelope: StoredHistoryEnvelope, storage = defaultStorage()): void {
  if (!storage) return
  try {
    const keys = Object.keys(envelope.buckets)
    if (keys.length > MAX_VIEWERS) {
      keys.sort((a, b) => (envelope.buckets[b]?.updatedAt ?? 0) - (envelope.buckets[a]?.updatedAt ?? 0))
      const trimmed: Record<string, ViewerHistoryBucket> = {}
      for (const k of keys.slice(0, MAX_VIEWERS)) trimmed[k] = envelope.buckets[k]
      envelope = { v: STORAGE_VERSION, buckets: trimmed }
    }
    storage.setItem(PLAYTIME_STORAGE_KEY, JSON.stringify(envelope))
  } catch {
    /* Local history persistence is optional. */
  }
}

function getOrCreateBucket(envelope: StoredHistoryEnvelope, vk: string, nowSec: number): ViewerHistoryBucket {
  let bucket = envelope.buckets[vk]
  if (!bucket) {
    bucket = { games: {}, searches: [], updatedAt: nowSec }
    envelope.buckets[vk] = bucket
  }
  return bucket
}

function upsertGame(bucket: ViewerHistoryBucket, meta: GameMeta): GameHistoryEntry | null {
  const key = cleanField(meta.key, 160)
  if (!key || !isHexPubkey(meta.author)) return null
  const prev = bucket.games[key]
  const entry: GameHistoryEntry = prev
    ? {
        ...prev,
        name: cleanField(meta.name, 120) || prev.name,
        genre: cleanField(meta.genre, 40) || prev.genre,
        mode: cleanField(meta.mode, 40) || prev.mode,
        description: cleanField(meta.description, 200) || prev.description,
      }
    : {
        key,
        author: meta.author,
        name: cleanField(meta.name, 120) || key.split('/').pop() || 'Game',
        genre: cleanField(meta.genre, 40),
        mode: cleanField(meta.mode, 40),
        description: cleanField(meta.description, 200),
        playSeconds: 0,
        sessions: 0,
        lastPlayedAt: 0,
      }
  bucket.games[key] = entry
  return entry
}

export function readViewerHistory(
  viewer: string | null | undefined,
  storage = defaultStorage(),
): ViewerHistoryBucket {
  const vk = viewerKey(viewer)
  const envelope = readEnvelope(storage)
  return envelope.buckets[vk] ?? { games: {}, searches: [], updatedAt: 0 }
}

export function hasStoredViewerHistory(
  viewer: string | null | undefined,
  storage = defaultStorage(),
): boolean {
  const bucket = readViewerHistory(viewer, storage)
  return Object.keys(bucket.games).length > 0 || bucket.searches.length > 0
}

export function recordGamePlaytime(
  viewer: string | null | undefined,
  meta: GameMeta,
  activeSeconds: number,
  countSession = false,
  nowSec = Math.floor(Date.now() / 1000),
  storage = defaultStorage(),
): GameHistoryEntry | null {
  const delta = Math.max(0, Math.round(activeSeconds))
  if (delta <= 0 && !countSession) return null
  const vk = viewerKey(viewer)
  const envelope = readEnvelope(storage)
  const bucket = getOrCreateBucket(envelope, vk, nowSec)
  const entry = upsertGame(bucket, meta)
  if (!entry) return null
  if (countSession && (entry.sessions === 0 || nowSec - entry.lastPlayedAt >= SESSION_GAP_SECONDS)) {
    entry.sessions += 1
  }
  if (delta > 0) {
    entry.playSeconds += delta
    if (entry.sessions === 0) entry.sessions = 1
  }
  if (delta > 0 || countSession) entry.lastPlayedAt = Math.max(entry.lastPlayedAt, nowSec)
  bucket.games = trimGames(bucket.games)
  bucket.updatedAt = nowSec
  writeEnvelope(envelope, storage)
  return entry
}

export function recordGameAction(
  viewer: string | null | undefined,
  meta: GameMeta,
  kind: 'open' | 'save' | 'unsave' | 'invite',
  nowSec = Math.floor(Date.now() / 1000),
  storage = defaultStorage(),
): GameHistoryEntry | null {
  const vk = viewerKey(viewer)
  const envelope = readEnvelope(storage)
  const bucket = getOrCreateBucket(envelope, vk, nowSec)
  if (kind === 'unsave') {
    const existing = bucket.games[meta.key]
    if (!existing || !existing.savedAt) return existing ?? null
    delete existing.savedAt
    if (existing.playSeconds === 0 && existing.sessions === 0 && !existing.openedAt && !existing.invitedAt) {
      delete bucket.games[meta.key]
    }
    bucket.updatedAt = nowSec
    writeEnvelope(envelope, storage)
    return bucket.games[meta.key] ?? null
  }
  const entry = upsertGame(bucket, meta)
  if (!entry) return null
  if (kind === 'open') entry.openedAt = Math.max(entry.openedAt ?? 0, nowSec)
  else if (kind === 'save') entry.savedAt = Math.max(entry.savedAt ?? 0, nowSec)
  else if (kind === 'invite') entry.invitedAt = Math.max(entry.invitedAt ?? 0, nowSec)
  bucket.games = trimGames(bucket.games)
  bucket.updatedAt = nowSec
  writeEnvelope(envelope, storage)
  return entry
}

export function recordGameSearch(
  viewer: string | null | undefined,
  query: string,
  nowSec = Math.floor(Date.now() / 1000),
  storage = defaultStorage(),
): boolean {
  const cleaned = cleanField(query, 80)
  if (cleaned.length < 2) return false
  const vk = viewerKey(viewer)
  const envelope = readEnvelope(storage)
  const bucket = getOrCreateBucket(envelope, vk, nowSec)
  const lower = cleaned.toLowerCase()
  const filtered = bucket.searches.filter((item) => item.query.toLowerCase() !== lower)
  filtered.push({ query: cleaned, at: nowSec })
  bucket.searches = filtered.slice(-MAX_SEARCHES_PER_VIEWER)
  bucket.updatedAt = nowSec
  writeEnvelope(envelope, storage)
  return true
}

/**
 * Reset personalized For-You taste without erasing tracked playtime hours.
 */
export function resetTasteHistory(
  viewer: string | null | undefined,
  nowSec = Math.floor(Date.now() / 1000),
  storage = defaultStorage(),
): void {
  const vk = viewerKey(viewer)
  const envelope = readEnvelope(storage)
  const bucket = envelope.buckets[vk]
  if (!bucket) return
  bucket.tasteResetAt = nowSec
  bucket.searches = []
  bucket.updatedAt = nowSec
  writeEnvelope(envelope, storage)
}

/**
 * Concise, human-readable playtime label for game cards and previews.
 * Hides tiny accidental bounces (< 15s) while tracking every active second.
 */
export function formatPlaytime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 15) return ''
  if (seconds < 60) return '<1m played'
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m played`
  const hours = seconds / 3600
  if (hours >= 100) return `${Math.round(hours)}h played`
  const rounded = Math.round(hours * 10) / 10
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}h played`
}

/** Resolve canonical `<authorHex>/<packageName>` metadata from a `?game=` query string. */
export function resolveGameMetaFromSearch(
  search: string,
  fallback?: { key?: string; author?: string; name?: string; genre?: string; mode?: string; description?: string },
): GameMeta | null {
  try {
    const address = parseAddress(search)
    return {
      key: `${address.author}/${address.name}`,
      author: address.author,
      name: fallback?.name || address.name,
      genre: fallback?.genre,
      mode: fallback?.mode,
      description: fallback?.description,
    }
  } catch {
    if (fallback?.key && fallback.author && isHexPubkey(fallback.author)) {
      return {
        key: fallback.key,
        author: fallback.author,
        name: fallback.name || fallback.key.split('/').pop() || 'Game',
        genre: fallback.genre,
        mode: fallback.mode,
        description: fallback.description,
      }
    }
    return null
  }
}

export interface ActiveClockOptions {
  nowMs?: () => number
  idleTimeoutMs?: number
  visible?: boolean
  focused?: boolean
  paused?: boolean
}

/**
 * Pure monotonic active-playtime clock with AFK/idle cap.
 *
 * Counts ONLY while visible, focused, unpaused, and within `idleTimeoutMs`
 * of the latest user input. If the player walks away with the tab open, the
 * active segment caps at `lastInputAt + idleTimeoutMs` and resumes cleanly on
 * the next interaction — zero idle hours are ever credited.
 */
export function createActiveClock(options: ActiveClockOptions = {}) {
  const nowMs = options.nowMs ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()))
  const idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS

  let visible = options.visible ?? true
  let focused = options.focused ?? true
  let paused = options.paused ?? false
  let lastInputAt = nowMs()
  let segmentStart = visible && focused && !paused ? lastInputAt : 0
  let pendingMs = 0

  function isEligible(): boolean {
    return visible && focused && !paused
  }

  function settle(t: number): void {
    if (segmentStart > 0) {
      const activeEnd = Math.min(t, lastInputAt + idleTimeoutMs)
      if (activeEnd > segmentStart) pendingMs += activeEnd - segmentStart
      segmentStart = isEligible() && t < lastInputAt + idleTimeoutMs ? t : 0
    }
  }

  return {
    recordInput(at = nowMs()): void {
      settle(at)
      lastInputAt = Math.max(lastInputAt, at)
      if (isEligible() && segmentStart === 0) segmentStart = at
    },
    setPaused(next: boolean, at = nowMs()): void {
      if (next === paused) return
      settle(at)
      paused = next
      if (isEligible()) {
        lastInputAt = Math.max(lastInputAt, at)
        segmentStart = at
      } else {
        segmentStart = 0
      }
    },
    setVisible(next: boolean, at = nowMs()): void {
      if (next === visible) return
      settle(at)
      visible = next
      if (isEligible()) {
        lastInputAt = Math.max(lastInputAt, at)
        segmentStart = at
      } else {
        segmentStart = 0
      }
    },
    setFocused(next: boolean, at = nowMs()): void {
      if (next === focused) return
      settle(at)
      focused = next
      if (isEligible()) {
        lastInputAt = Math.max(lastInputAt, at)
        segmentStart = at
      } else {
        segmentStart = 0
      }
    },
    isActive(at = nowMs()): boolean {
      return isEligible() && at < lastInputAt + idleTimeoutMs
    },
    drainActiveMs(at = nowMs()): number {
      settle(at)
      const out = pendingMs
      pendingMs = 0
      return out
    },
  }
}

export interface PlaySessionController {
  setPaused: (paused: boolean) => void
  flush: () => void
  stop: () => void
}

const INPUT_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'keyup', 'touchstart', 'touchmove', 'wheel'] as const

function gamepadSnapshot(): string {
  if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return ''
  try {
    const pads = navigator.getGamepads()
    let out = ''
    for (let i = 0; i < pads.length; i++) {
      const pad = pads[i]
      if (!pad || !pad.connected) continue
      out += i + ':'
      for (let b = 0; b < pad.buttons.length; b++) if (pad.buttons[b]?.pressed) out += 'b' + b
      for (let a = 0; a < pad.axes.length; a++) {
        const v = pad.axes[a]
        if (Math.abs(v) > 0.2) out += 'a' + a + '=' + Math.round(v * 5)
      }
    }
    return out
  } catch {
    return ''
  }
}

/**
 * Start a browser active-playtime session for a launched game.
 * Flushes periodically only while actively playing (zero timers when idle/hidden/paused)
 * and persists strictly locally to localStorage.
 */
export function startPlaySession(
  meta: GameMeta,
  options: { viewer?: () => string | null | undefined; paused?: boolean; storage?: HistoryStorage } = {},
): PlaySessionController {
  const getViewer = options.viewer ?? (() => null)
  const storage = options.storage ?? defaultStorage()
  const clock = createActiveClock({
    visible: typeof document === 'undefined' ? true : !document.hidden,
    focused: typeof document === 'undefined' ? true : document.hasFocus?.() !== false,
    paused: options.paused ?? false,
  })

  let stopped = false
  let sessionCounted = false
  let remainderMs = 0
  let lastGamepad = ''
  let flushTimer: ReturnType<typeof setTimeout> | undefined

  function clearTimer() {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer)
      flushTimer = undefined
    }
  }

  function scheduleFlush() {
    clearTimer()
    if (stopped || !clock.isActive()) return
    flushTimer = setTimeout(() => {
      flushTimer = undefined
      const pad = gamepadSnapshot()
      if (pad && pad !== lastGamepad) {
        lastGamepad = pad
        clock.recordInput()
      }
      flush()
      scheduleFlush()
    }, FLUSH_INTERVAL_MS)
  }

  function flush() {
    const ms = clock.drainActiveMs()
    remainderMs += ms
    const wholeSeconds = Math.floor(remainderMs / 1000)
    if (wholeSeconds > 0 || (!sessionCounted && clock.isActive())) {
      remainderMs -= wholeSeconds * 1000
      recordGamePlaytime(getViewer(), meta, wholeSeconds, !sessionCounted, undefined, storage)
      sessionCounted = true
    }
  }

  // Record the launch session immediately when unpaused and visible.
  if (!options.paused && (typeof document === 'undefined' || !document.hidden)) {
    recordGamePlaytime(getViewer(), meta, 0, true, undefined, storage)
    sessionCounted = true
    scheduleFlush()
  }

  let lastMoveMark = 0
  const onInput = (event: Event) => {
    if (stopped) return
    // Throttle high-frequency pointermove/touchmove markings to at most once per 1s.
    if (event.type === 'pointermove' || event.type === 'touchmove') {
      const now = performance.now()
      if (now - lastMoveMark < 1000) return
      lastMoveMark = now
    }
    clock.recordInput()
    if (flushTimer === undefined) scheduleFlush()
  }

  const onVisibility = () => {
    if (stopped) return
    const isVisible = !document.hidden
    clock.setVisible(isVisible)
    if (!isVisible) {
      clearTimer()
      flush()
    } else {
      scheduleFlush()
    }
  }

  const onBlur = () => {
    if (stopped) return
    clock.setFocused(false)
    clearTimer()
    flush()
  }

  const onFocus = () => {
    if (stopped) return
    clock.setFocused(true)
    scheduleFlush()
  }

  const onPageHide = () => {
    if (stopped) return
    clock.setVisible(false)
    clearTimer()
    flush()
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility)
    for (const type of INPUT_EVENTS) {
      document.addEventListener(type, onInput, { capture: true, passive: true })
    }
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('blur', onBlur)
    window.addEventListener('focus', onFocus)
    window.addEventListener('pagehide', onPageHide)
  }

  return {
    setPaused(paused: boolean) {
      if (stopped) return
      clock.setPaused(paused)
      if (paused) {
        clearTimer()
        flush()
      } else {
        scheduleFlush()
      }
    },
    flush,
    stop() {
      if (stopped) return
      stopped = true
      clearTimer()
      flush()
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility)
        for (const type of INPUT_EVENTS) {
          document.removeEventListener(type, onInput, { capture: true })
        }
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('blur', onBlur)
        window.removeEventListener('focus', onFocus)
        window.removeEventListener('pagehide', onPageHide)
      }
    },
  }
}
