import { extractHashParam, isValidJoinToken } from './haps-address.ts'
import { GAMES_ORIGIN, classifyRoute, isCreatePath } from './router.ts'

export const ACTIVE_SESSION_STORAGE_KEY = 'iris-games.activeSession.v1'

export type ActiveSessionKind = 'solo' | 'host' | 'join' | 'world'

export const ACTIVE_SESSION_TTL_MS: Record<ActiveSessionKind, number> = {
  join: 30 * 60 * 1000,
  solo: 2 * 60 * 60 * 1000,
  host: 24 * 60 * 60 * 1000,
  world: 24 * 60 * 60 * 1000,
}

export type ActiveSessionRecord = {
  url: string
  title: string
  kind: ActiveSessionKind
  gameId?: string
  updatedAt: number
  expiresAt: number
}

export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

const WORLD_SECRET_RE = /^[0-9a-f]{32,64}$/
const MAX_URL_LEN = 1024
const MAX_TITLE_LEN = 80
const MAX_GAME_ID_LEN = 200

function cleanGameId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed !== value || trimmed.length > MAX_GAME_ID_LEN) return undefined
  if (/[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(trimmed)) return undefined
  return trimmed
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function cleanTitle(value: unknown): string {
  if (typeof value !== 'string') return 'Game'
  const cleaned = value
    .replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TITLE_LEN)
  return cleaned || 'Game'
}

export function normalizeActiveSessionTarget(
  rawUrl: string,
): { url: string; kind: ActiveSessionKind } | null {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > MAX_URL_LEN) return null
  if (
    !trimmed.startsWith('/') &&
    !trimmed.startsWith('./') &&
    !trimmed.startsWith('#/') &&
    !trimmed.startsWith('?')
  ) {
    return null
  }
  if (trimmed.startsWith('//')) return null

  let parsed: URL
  try {
    parsed = new URL(trimmed, GAMES_ORIGIN)
  } catch {
    return null
  }
  if (parsed.origin !== GAMES_ORIGIN) return null

  let pathname = parsed.pathname || '/'
  let search = parsed.search || ''
  const hash = parsed.hash || ''
  if (hash.startsWith('#/')) {
    if (isCreatePath(pathname) || pathname !== '/') pathname = '/'
    search = ''
  }

  const route = classifyRoute({
    origin: parsed.origin,
    pathname,
    search,
    hash,
  })
  if (route.kind !== 'library' || route.view !== 'package') return null

  const worldParam = extractHashParam(hash, 'world')
  const joinParam = extractHashParam(hash, 'join')
  if (worldParam !== undefined && !WORLD_SECRET_RE.test(worldParam)) return null
  if (joinParam !== undefined && !isValidJoinToken(joinParam)) return null
  const kind: ActiveSessionKind = worldParam ? 'world' : joinParam ? 'join' : 'solo'

  return {
    url: pathname + search + hash,
    kind,
  }
}

export function activeSessionLabel(kind: ActiveSessionKind): string {
  if (kind === 'world') return 'Resume shared world'
  if (kind === 'host') return 'Resume hosting'
  if (kind === 'join') return 'Resume multiplayer'
  return 'Resume game'
}

export function saveActiveSession(
  input: { url: string; title: string; kind?: ActiveSessionKind; gameId?: string },
  storage: StorageLike | null = defaultStorage(),
  now = Date.now(),
): ActiveSessionRecord | null {
  if (!Number.isFinite(now) || now <= 0) return null
  const normalized = normalizeActiveSessionTarget(input.url)
  if (!normalized) return null
  const kind: ActiveSessionKind =
    normalized.kind === 'solo' && input.kind === 'host' ? 'host' : normalized.kind
  const gameId = cleanGameId(input.gameId)
  const record: ActiveSessionRecord = {
    url: normalized.url,
    title: cleanTitle(input.title),
    kind,
    ...(gameId ? { gameId } : {}),
    updatedAt: Math.floor(now),
    expiresAt: Math.floor(now) + ACTIVE_SESSION_TTL_MS[kind],
  }
  try {
    storage?.setItem(ACTIVE_SESSION_STORAGE_KEY, JSON.stringify(record))
  } catch {
    /* Storage optional. */
  }
  return record
}

export function clearActiveSession(storage: StorageLike | null = defaultStorage()): void {
  try {
    storage?.removeItem(ACTIVE_SESSION_STORAGE_KEY)
  } catch {
    /* Storage optional. */
  }
}

export function readActiveSession(
  storage: StorageLike | null = defaultStorage(),
  now = Date.now(),
): ActiveSessionRecord | null {
  if (!storage || !Number.isFinite(now)) return null
  let raw: string | null = null
  try {
    raw = storage.getItem(ACTIVE_SESSION_STORAGE_KEY)
  } catch {
    return null
  }
  if (!raw) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    clearActiveSession(storage)
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    clearActiveSession(storage)
    return null
  }

  const row = parsed as Record<string, unknown>
  if (
    typeof row.url !== 'string' ||
    typeof row.updatedAt !== 'number' ||
    typeof row.expiresAt !== 'number' ||
    !Number.isFinite(row.updatedAt) ||
    !Number.isFinite(row.expiresAt) ||
    row.updatedAt <= 0
  ) {
    clearActiveSession(storage)
    return null
  }

  const normalized = normalizeActiveSessionTarget(row.url)
  if (!normalized) {
    clearActiveSession(storage)
    return null
  }
  const kind: ActiveSessionKind =
    normalized.kind === 'solo' && row.kind === 'host' ? 'host' : normalized.kind
  const gameId = cleanGameId(row.gameId)

  const ttl = ACTIVE_SESSION_TTL_MS[kind]
  const maxExpiresAt = Math.min(row.updatedAt + ttl, now + ttl)
  const expiresAt = Math.min(row.expiresAt, maxExpiresAt)
  if (expiresAt <= now) {
    clearActiveSession(storage)
    return null
  }

  return {
    url: normalized.url,
    title: cleanTitle(row.title),
    kind,
    ...(gameId ? { gameId } : {}),
    updatedAt: Math.floor(row.updatedAt),
    expiresAt: Math.floor(expiresAt),
  }
}
