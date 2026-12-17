import { parseAddress } from './haps-address.ts'
import { isHexPubkey } from './publisher-trust.ts'

export const PLAYTIME_STORAGE_KEY = 'iris-games.history.v1'
export const SETTINGS_STORAGE_KEY = 'iris-games.settings.v1'
export const IDLE_TIMEOUT_MS = 60_000
export const FLUSH_INTERVAL_MS = 15_000
export const SESSION_GAP_SECONDS = 300

export type MessagePolicy = 'friends' | 'recent' | 'everyone'

function messagePolicy(value: unknown, fallback: MessagePolicy): MessagePolicy {
  return value === 'friends' || value === 'recent' || value === 'everyone' ? value : fallback
}

export type MicMode = 'ptt' | 'open'

export const MOUSE_SENSITIVITY_MIN = 0.1
export const MOUSE_SENSITIVITY_MAX = 3.0
export const MOUSE_SENSITIVITY_STEP = 0.05
export const DEFAULT_MOUSE_SENSITIVITY = 1.0

export function sanitizeMouseSensitivity(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MOUSE_SENSITIVITY
  const clamped = Math.min(MOUSE_SENSITIVITY_MAX, Math.max(MOUSE_SENSITIVITY_MIN, value))
  return Math.round(clamped * 100) / 100
}

export function formatMouseSensitivity(value: number): string {
  return `${sanitizeMouseSensitivity(value).toFixed(2)}×`
}

export function sanitizeMicDeviceId(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= 256 ? trimmed : ''
}

export interface GamesSettings {
  /** Record strictly active, non-idle gameplay time locally in this browser. */
  playtimeTracking: boolean
  /** Use the on-device linear taste model to personalize the For you sort. */
  personalizeForYou: boolean
  /** Opt-in: share online presence when signed in on Iris Games. */
  showPresence: boolean
  /** Opt-in: include which game you are currently playing in your presence status. */
  showPlaying: boolean
  messagePolicy: MessagePolicy
  /** On by default: browser notifications for incoming messages when not in foreground. */
  desktopNotifications: boolean
  /** On by default: P2P Nostr pubsub & local-only Hashtree block sharing while browsing (paused during games). */
  p2pSharing: boolean
  /** On by default: hear other players' voice chat in multiplayer sessions. */
  voiceListen: boolean
  /** On by default: automatically mute in-game voice and chat from players overmuted in your social graph. */
  autoMuteOvermuted: boolean
  /** Opt-in: transmit your microphone in multiplayer voice chat sessions. */
  voiceSpeak: boolean
  /** On by default: automatic voice leveler/compressor (boosts quiet speech, softens loud peaks). */
  voiceCompressor: boolean
  /** Microphone activation mode across in-game voice, streams, and calls: push to talk or voice activity. */
  micMode: MicMode
  /** Preferred browser audioinput deviceId (empty string = system default). */
  micDeviceId: string
  /** On by default: show the latest 3 multiplayer chat messages & T hint in the game HUD. */
  hudChat: boolean
  /** On by default: keep the subtle Shift+Tab overlay hint visible in the top-left on desktop. */
  showOverlayHint: boolean
  /** Opt-in: show the compact CPU, memory, network, and storage activity monitor during play. */
  showActivity: boolean
  /** Host multiplier applied to relative mouse look deltas for pointer-lock games on this device. */
  mouseSensitivity: number
}

export const DEFAULT_GAMES_SETTINGS: Readonly<GamesSettings> = Object.freeze({
  playtimeTracking: true,
  personalizeForYou: true,
  showPresence: false,
  showPlaying: false,
  messagePolicy: 'recent',
  desktopNotifications: true,
  p2pSharing: true,
  voiceListen: true,
  autoMuteOvermuted: true,
  voiceSpeak: false,
  voiceCompressor: true,
  micMode: 'ptt',
  micDeviceId: '',
  hudChat: true,
  showOverlayHint: true,
  showActivity: false,
  mouseSensitivity: DEFAULT_MOUSE_SENSITIVITY,
})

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

export function readGamesSettings(storage = defaultStorage()): GamesSettings {
  if (!storage) return { ...DEFAULT_GAMES_SETTINGS }
  try {
    const raw = storage.getItem(SETTINGS_STORAGE_KEY)
    if (!raw || raw.length > 4096) return { ...DEFAULT_GAMES_SETTINGS }
    const parsed = JSON.parse(raw) as Partial<GamesSettings>
    return {
      playtimeTracking:
        typeof parsed?.playtimeTracking === 'boolean'
          ? parsed.playtimeTracking
          : DEFAULT_GAMES_SETTINGS.playtimeTracking,
      personalizeForYou:
        typeof parsed?.personalizeForYou === 'boolean'
          ? parsed.personalizeForYou
          : DEFAULT_GAMES_SETTINGS.personalizeForYou,
      showPresence:
        typeof parsed?.showPresence === 'boolean'
          ? parsed.showPresence
          : DEFAULT_GAMES_SETTINGS.showPresence,
      showPlaying:
        typeof parsed?.showPlaying === 'boolean'
          ? parsed.showPlaying
          : DEFAULT_GAMES_SETTINGS.showPlaying,
      messagePolicy: messagePolicy(parsed?.messagePolicy, DEFAULT_GAMES_SETTINGS.messagePolicy),
      desktopNotifications:
        typeof parsed?.desktopNotifications === 'boolean'
          ? parsed.desktopNotifications
          : DEFAULT_GAMES_SETTINGS.desktopNotifications,
      p2pSharing:
        typeof parsed?.p2pSharing === 'boolean'
          ? parsed.p2pSharing
          : DEFAULT_GAMES_SETTINGS.p2pSharing,
      voiceListen:
        typeof parsed?.voiceListen === 'boolean'
          ? parsed.voiceListen
          : DEFAULT_GAMES_SETTINGS.voiceListen,
      autoMuteOvermuted:
        typeof parsed?.autoMuteOvermuted === 'boolean'
          ? parsed.autoMuteOvermuted
          : DEFAULT_GAMES_SETTINGS.autoMuteOvermuted,
      voiceSpeak:
        typeof parsed?.voiceSpeak === 'boolean'
          ? parsed.voiceSpeak
          : DEFAULT_GAMES_SETTINGS.voiceSpeak,
      voiceCompressor:
        typeof parsed?.voiceCompressor === 'boolean'
          ? parsed.voiceCompressor
          : DEFAULT_GAMES_SETTINGS.voiceCompressor,
      micMode:
        parsed?.micMode === 'open' || parsed?.micMode === 'ptt'
          ? parsed.micMode
          : DEFAULT_GAMES_SETTINGS.micMode,
      micDeviceId: sanitizeMicDeviceId(parsed?.micDeviceId),
      hudChat:
        typeof parsed?.hudChat === 'boolean' ? parsed.hudChat : DEFAULT_GAMES_SETTINGS.hudChat,
      showOverlayHint:
        typeof parsed?.showOverlayHint === 'boolean'
          ? parsed.showOverlayHint
          : DEFAULT_GAMES_SETTINGS.showOverlayHint,
      showActivity:
        typeof parsed?.showActivity === 'boolean'
          ? parsed.showActivity
          : DEFAULT_GAMES_SETTINGS.showActivity,
      mouseSensitivity: sanitizeMouseSensitivity(parsed?.mouseSensitivity),
    }
  } catch {
    return { ...DEFAULT_GAMES_SETTINGS }
  }
}

export function writeGamesSettings(
  patch: Partial<GamesSettings>,
  storage = defaultStorage(),
): GamesSettings {
  const prev = readGamesSettings(storage)
  const next: GamesSettings = {
    playtimeTracking:
      typeof patch.playtimeTracking === 'boolean' ? patch.playtimeTracking : prev.playtimeTracking,
    personalizeForYou:
      typeof patch.personalizeForYou === 'boolean' ? patch.personalizeForYou : prev.personalizeForYou,
    showPresence:
      typeof patch.showPresence === 'boolean' ? patch.showPresence : prev.showPresence,
    showPlaying:
      typeof patch.showPlaying === 'boolean' ? patch.showPlaying : prev.showPlaying,
    messagePolicy: messagePolicy(patch.messagePolicy, prev.messagePolicy),
    desktopNotifications:
      typeof patch.desktopNotifications === 'boolean'
        ? patch.desktopNotifications
        : prev.desktopNotifications,
    p2pSharing:
      typeof patch.p2pSharing === 'boolean' ? patch.p2pSharing : prev.p2pSharing,
    voiceListen:
      typeof patch.voiceListen === 'boolean' ? patch.voiceListen : prev.voiceListen,
    autoMuteOvermuted:
      typeof patch.autoMuteOvermuted === 'boolean'
        ? patch.autoMuteOvermuted
        : prev.autoMuteOvermuted,
    voiceSpeak:
      typeof patch.voiceSpeak === 'boolean' ? patch.voiceSpeak : prev.voiceSpeak,
    voiceCompressor:
      typeof patch.voiceCompressor === 'boolean' ? patch.voiceCompressor : prev.voiceCompressor,
    micMode:
      patch.micMode === 'open' || patch.micMode === 'ptt' ? patch.micMode : prev.micMode,
    micDeviceId:
      patch.micDeviceId !== undefined ? sanitizeMicDeviceId(patch.micDeviceId) : prev.micDeviceId,
    hudChat: typeof patch.hudChat === 'boolean' ? patch.hudChat : prev.hudChat,
    showOverlayHint:
      typeof patch.showOverlayHint === 'boolean' ? patch.showOverlayHint : prev.showOverlayHint,
    showActivity:
      typeof patch.showActivity === 'boolean' ? patch.showActivity : prev.showActivity,
    mouseSensitivity:
      patch.mouseSensitivity !== undefined
        ? sanitizeMouseSensitivity(patch.mouseSensitivity)
        : prev.mouseSensitivity,
  }
  if (storage) {
    try {
      storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(next))
    } catch {
      /* Local settings persistence is optional. */
    }
  }
  return next
}

export function isPlaytimeTrackingEnabled(storage = defaultStorage()): boolean {
  return readGamesSettings(storage).playtimeTracking
}

export function isPersonalizationEnabled(storage = defaultStorage()): boolean {
  return readGamesSettings(storage).personalizeForYou
}

export function isPresenceEnabled(storage = defaultStorage()): boolean {
  return readGamesSettings(storage).showPresence
}

export function isShowPlayingEnabled(storage = defaultStorage()): boolean {
  const settings = readGamesSettings(storage)
  return settings.showPresence && settings.showPlaying
}

export function isDesktopNotificationsEnabled(storage = defaultStorage()): boolean {
  return readGamesSettings(storage).desktopNotifications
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
  if (!isPlaytimeTrackingEnabled(storage)) return null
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
 * Clear recorded playtime and sessions for one game while preserving any saved state.
 */
export function clearGamePlaytime(
  viewer: string | null | undefined,
  gameKey: string,
  nowSec = Math.floor(Date.now() / 1000),
  storage = defaultStorage(),
): boolean {
  const vk = viewerKey(viewer)
  const envelope = readEnvelope(storage)
  const bucket = envelope.buckets[vk]
  const entry = bucket?.games[gameKey]
  if (!bucket || !entry) return false
  if (entry.playSeconds === 0 && entry.sessions === 0 && entry.lastPlayedAt === 0) return false
  entry.playSeconds = 0
  entry.sessions = 0
  entry.lastPlayedAt = 0
  if (!entry.savedAt && !entry.openedAt && !entry.invitedAt) {
    delete bucket.games[gameKey]
  }
  bucket.updatedAt = nowSec
  writeEnvelope(envelope, storage)
  return true
}

/**
 * Clear recorded playtime and sessions for all games in this viewer's local history.
 */
export function clearAllPlaytime(
  viewer: string | null | undefined,
  nowSec = Math.floor(Date.now() / 1000),
  storage = defaultStorage(),
): boolean {
  const vk = viewerKey(viewer)
  const envelope = readEnvelope(storage)
  const bucket = envelope.buckets[vk]
  if (!bucket) return false
  let changed = false
  for (const [key, entry] of Object.entries(bucket.games)) {
    if (entry.playSeconds === 0 && entry.sessions === 0 && entry.lastPlayedAt === 0) continue
    changed = true
    entry.playSeconds = 0
    entry.sessions = 0
    entry.lastPlayedAt = 0
    if (!entry.savedAt && !entry.openedAt && !entry.invitedAt) {
      delete bucket.games[key]
    }
  }
  if (!changed) return false
  bucket.updatedAt = nowSec
  writeEnvelope(envelope, storage)
  return true
}

export interface PlayedGameSummary {
  key: string
  author: string
  packageName: string
  name: string
  genre: string
  mode: string
  playSeconds: number
  sessions: number
  lastPlayedAt: number
}

export function listPlayedGames(
  viewer: string | null | undefined,
  storage = defaultStorage(),
): PlayedGameSummary[] {
  const bucket = readViewerHistory(viewer, storage)
  return Object.values(bucket.games)
    .filter((entry) => entry.playSeconds > 0 || entry.sessions > 0)
    .map((entry) => ({
      key: entry.key,
      author: entry.author,
      packageName: entry.key.includes('/') ? entry.key.slice(entry.key.indexOf('/') + 1) : entry.key,
      name: entry.name,
      genre: entry.genre,
      mode: entry.mode,
      playSeconds: entry.playSeconds,
      sessions: entry.sessions,
      lastPlayedAt: entry.lastPlayedAt,
    }))
    .sort(
      (a, b) =>
        b.playSeconds - a.playSeconds ||
        b.sessions - a.sessions ||
        b.lastPlayedAt - a.lastPlayedAt ||
        a.name.localeCompare(b.name),
    )
}

export function summarizePlaytime(
  entries: readonly Pick<PlayedGameSummary, 'playSeconds' | 'sessions'>[],
): { totalSeconds: number; totalSessions: number; gamesCount: number } {
  let totalSeconds = 0
  let totalSessions = 0
  for (const entry of entries) {
    totalSeconds += Math.max(0, entry.playSeconds)
    totalSessions += Math.max(0, entry.sessions)
  }
  return { totalSeconds, totalSessions, gamesCount: entries.length }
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

/**
 * Detailed active playtime duration for Settings and Game Listing pages.
 * Shows exact seconds under 1m, minutes under 1h, and hours + minutes above 1h.
 */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0m'
  const whole = Math.floor(seconds)
  if (whole < 60) return `${whole}s`
  if (whole < 3600) return `${Math.floor(whole / 60)}m`
  const hours = Math.floor(whole / 3600)
  const minutes = Math.floor((whole % 3600) / 60)
  if (hours >= 100 || minutes === 0) return `${hours}h`
  return `${hours}h ${minutes}m`
}

export function formatLastPlayed(unixSec: number, nowSec = Math.floor(Date.now() / 1000)): string {
  if (!Number.isFinite(unixSec) || unixSec <= 0) return ''
  const diff = Math.max(0, nowSec - unixSec)
  if (diff < 60) return 'Just now'
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`
  if (diff < 86_400) return `${Math.floor(diff / 3600)}h ago`
  if (diff < 86_400 * 7) return `${Math.floor(diff / 86_400)}d ago`
  const date = new Date(unixSec * 1000)
  const nowDate = new Date(nowSec * 1000)
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(date.getFullYear() === nowDate.getFullYear() ? {} : { year: 'numeric' }),
  })
}

/** Resolve canonical `<authorHex>/<packageName>` metadata from a `?game=` query, `/npub/game/play` path, or `#/npub/game/play` hash. */
export function resolveGameMetaFromSearch(
  search: string,
  fallback?: { key?: string; author?: string; name?: string; genre?: string; mode?: string; description?: string },
  hash = '',
  pathname = '',
): GameMeta | null {
  try {
    const address = parseAddress(search, hash, pathname)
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
  let presenceStop: (() => void) | undefined

  // Opt-in online / currently-playing presence + live FIPS friend messaging (strictly off by default; lazy loaded only if opted in).
  if (isPresenceEnabled(storage) && typeof window !== 'undefined') {
    const slash = meta.key.indexOf('/')
    const packageName = slash > 0 ? meta.key.slice(slash + 1) : ''
    const game = packageName && isHexPubkey(meta.author)
      ? { author: meta.author, packageName, name: meta.name }
      : null
    const viewer = getViewer()
    if (viewer && isHexPubkey(viewer) && storage === defaultStorage()) {
      void import('./friend-chat.ts')
        .then(({ startFriendChat, stopFriendChat }) => {
          if (stopped) return
          void startFriendChat(viewer, () => game)
          presenceStop = () => stopFriendChat()
        })
        .catch(() => {})
    } else {
      void import('./presence.ts')
        .then(({ createPresenceController, resolveBrowserPresenceSigner }) => {
          if (stopped) return
          const ctrl = createPresenceController({
            resolveSigner: () => resolveBrowserPresenceSigner(getViewer()),
            game: () => game,
            storage,
          })
          presenceStop = () => ctrl.stop()
          void ctrl.sync()
        })
        .catch(() => {})
    }
  }

  function clearTimer() {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer)
      flushTimer = undefined
    }
  }

  function scheduleFlush() {
    clearTimer()
    if (stopped || !clock.isActive() || !isPlaytimeTrackingEnabled(storage)) return
    flushTimer = setTimeout(() => {
      flushTimer = undefined
      if (!isPlaytimeTrackingEnabled(storage)) {
        clock.drainActiveMs()
        remainderMs = 0
        return
      }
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
    if (!isPlaytimeTrackingEnabled(storage)) {
      remainderMs = 0
      return
    }
    remainderMs += ms
    const wholeSeconds = Math.floor(remainderMs / 1000)
    if (wholeSeconds > 0 || (!sessionCounted && clock.isActive())) {
      remainderMs -= wholeSeconds * 1000
      recordGamePlaytime(getViewer(), meta, wholeSeconds, !sessionCounted, undefined, storage)
      sessionCounted = true
    }
  }

  // Record the launch session immediately when tracking is enabled, unpaused and visible.
  if (isPlaytimeTrackingEnabled(storage) && !options.paused && (typeof document === 'undefined' || !document.hidden)) {
    recordGamePlaytime(getViewer(), meta, 0, true, undefined, storage)
    sessionCounted = true
    scheduleFlush()
  }

  let lastMoveMark = 0
  const onInput = (event: Event) => {
    if (stopped || !isPlaytimeTrackingEnabled(storage)) return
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
      presenceStop?.()
      presenceStop = undefined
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
