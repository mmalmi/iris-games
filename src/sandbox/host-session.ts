import type { SessionAccess } from '../publisher-trust.ts'
import type { StorageLike } from '../active-session.ts'

export const HOST_SESSION_STORAGE_PREFIX = 'iris-games.hostSession.v1.'
export const HOST_SESSION_TTL_MS = 24 * 60 * 60 * 1000
export const MAX_STORED_HOST_SESSIONS = 16

const HEX_32_RE = /^[0-9a-f]{64}$/
const ROOM_SECRET_RE = /^(?:[0-9a-f]{2}){16,32}$/
const ZERO_HEX_32 = '0'.repeat(64)
const MAX_GAME_ID_LEN = 200
const MAX_GAME_LINK_LEN = 512

export type StoredHostSession = {
  fipsSecretKey: string
  roomSecret: string
  access: SessionAccess
  maxPlayers: number
  seed: number
  anonPublisherSecret?: string
  gameLink?: string
  startedAt: number
  updatedAt: number
  expiresAt: number
}

export type SaveStoredHostSessionInput = {
  fipsSecretKey: string
  roomSecret: string
  access: SessionAccess
  maxPlayers: number
  seed: number
  anonPublisherSecret?: string
  gameLink?: string
  startedAt: number
}

export type HostSessionLease = {
  release(): void
}

type EnumerableStorage = StorageLike & Partial<Pick<Storage, 'length' | 'key'>>

function defaultStorage(): EnumerableStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

export function isValidHostGameId(gameId: unknown): gameId is string {
  if (typeof gameId !== 'string') return false
  const trimmed = gameId.trim()
  if (!trimmed || trimmed !== gameId || trimmed.length > MAX_GAME_ID_LEN) return false
  return !/[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(trimmed)
}

export function hostSessionStorageKey(gameId: string): string | null {
  return isValidHostGameId(gameId) ? HOST_SESSION_STORAGE_PREFIX + gameId : null
}

function isValidSecretKeyHex(value: unknown): value is string {
  return typeof value === 'string' && HEX_32_RE.test(value) && value !== ZERO_HEX_32
}

function isValidRoomSecretHex(value: unknown): value is string {
  return typeof value === 'string' && ROOM_SECRET_RE.test(value)
}

function isValidAccess(value: unknown): value is SessionAccess {
  return value === 'link' || value === 'open' || value === 'follows' || value === 'fof'
}

function cleanOptionalGameLink(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_GAME_LINK_LEN) return undefined
  if (/[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(trimmed)) return undefined
  return trimmed
}

function clampMaxPlayers(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : 64
  return Math.max(2, Math.min(64, n))
}

function parseRow(raw: string, now: number): StoredHostSession | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const row = parsed as Record<string, unknown>
  if (
    !isValidSecretKeyHex(row.fipsSecretKey) ||
    !isValidRoomSecretHex(row.roomSecret) ||
    !isValidAccess(row.access) ||
    typeof row.seed !== 'number' ||
    !Number.isFinite(row.seed) ||
    typeof row.startedAt !== 'number' ||
    !Number.isSafeInteger(row.startedAt) ||
    row.startedAt <= 0 ||
    typeof row.updatedAt !== 'number' ||
    !Number.isFinite(row.updatedAt) ||
    row.updatedAt <= 0 ||
    typeof row.expiresAt !== 'number' ||
    !Number.isFinite(row.expiresAt)
  ) {
    return null
  }
  if (row.anonPublisherSecret !== undefined && !isValidSecretKeyHex(row.anonPublisherSecret)) {
    return null
  }
  const updatedAt = Math.floor(row.updatedAt)
  const maxExpiresAt = Math.min(updatedAt + HOST_SESSION_TTL_MS, now + HOST_SESSION_TTL_MS)
  const expiresAt = Math.floor(Math.min(row.expiresAt, maxExpiresAt))
  if (expiresAt <= now) return null
  const gameLink = cleanOptionalGameLink(row.gameLink)
  return {
    fipsSecretKey: row.fipsSecretKey,
    roomSecret: row.roomSecret,
    access: row.access,
    maxPlayers: clampMaxPlayers(row.maxPlayers),
    seed: row.seed | 0,
    ...(row.anonPublisherSecret ? { anonPublisherSecret: row.anonPublisherSecret } : {}),
    ...(gameLink ? { gameLink } : {}),
    startedAt: row.startedAt,
    updatedAt,
    expiresAt,
  }
}

function pruneStoredHostSessions(storage: EnumerableStorage, keepKey: string, now: number): void {
  if (typeof storage.length !== 'number' || typeof storage.key !== 'function') return
  const valid: Array<{ key: string; updatedAt: number }> = []
  const toRemove: string[] = []
  for (let i = 0; i < storage.length; i++) {
    let key: string | null = null
    try {
      key = storage.key(i)
    } catch {
      continue
    }
    if (!key || !key.startsWith(HOST_SESSION_STORAGE_PREFIX)) continue
    let raw: string | null = null
    try {
      raw = storage.getItem(key)
    } catch {
      continue
    }
    const row = raw ? parseRow(raw, now) : null
    if (!row) {
      toRemove.push(key)
    } else if (key !== keepKey) {
      valid.push({ key, updatedAt: row.updatedAt })
    }
  }
  for (const key of toRemove) {
    try {
      storage.removeItem(key)
    } catch {
      /* Storage optional. */
    }
  }
  if (valid.length >= MAX_STORED_HOST_SESSIONS) {
    valid.sort((a, b) => a.updatedAt - b.updatedAt)
    const drop = valid.length - (MAX_STORED_HOST_SESSIONS - 1)
    for (let i = 0; i < drop; i++) {
      try {
        storage.removeItem(valid[i].key)
      } catch {
        /* Storage optional. */
      }
    }
  }
}

export function readStoredHostSession(
  gameId: string,
  storage: EnumerableStorage | null = defaultStorage(),
  now = Date.now(),
): StoredHostSession | null {
  if (!storage || !Number.isFinite(now)) return null
  const key = hostSessionStorageKey(gameId)
  if (!key) return null
  let raw: string | null = null
  try {
    raw = storage.getItem(key)
  } catch {
    return null
  }
  if (!raw) return null
  const parsed = parseRow(raw, now)
  if (!parsed) {
    try {
      storage.removeItem(key)
    } catch {
      /* Storage optional. */
    }
    return null
  }
  return parsed
}

export function saveStoredHostSession(
  gameId: string,
  input: SaveStoredHostSessionInput,
  storage: EnumerableStorage | null = defaultStorage(),
  now = Date.now(),
): StoredHostSession | null {
  if (!Number.isFinite(now) || now <= 0) return null
  const key = hostSessionStorageKey(gameId)
  if (!key) return null
  if (
    !isValidSecretKeyHex(input.fipsSecretKey) ||
    !isValidRoomSecretHex(input.roomSecret) ||
    !isValidAccess(input.access) ||
    !Number.isFinite(input.seed) ||
    !Number.isSafeInteger(input.startedAt) ||
    input.startedAt <= 0
  ) {
    return null
  }
  if (input.anonPublisherSecret !== undefined && !isValidSecretKeyHex(input.anonPublisherSecret)) {
    return null
  }
  const gameLink = cleanOptionalGameLink(input.gameLink)
  const updatedAt = Math.floor(now)
  const record: StoredHostSession = {
    fipsSecretKey: input.fipsSecretKey,
    roomSecret: input.roomSecret,
    access: input.access,
    maxPlayers: clampMaxPlayers(input.maxPlayers),
    seed: input.seed | 0,
    ...(input.anonPublisherSecret ? { anonPublisherSecret: input.anonPublisherSecret } : {}),
    ...(gameLink ? { gameLink } : {}),
    startedAt: input.startedAt,
    updatedAt,
    expiresAt: updatedAt + HOST_SESSION_TTL_MS,
  }
  if (storage) {
    pruneStoredHostSessions(storage, key, now)
    try {
      storage.setItem(key, JSON.stringify(record))
    } catch {
      /* Storage optional. */
    }
  }
  return record
}

export function clearStoredHostSession(
  gameId: string,
  storage: EnumerableStorage | null = defaultStorage(),
): void {
  const key = hostSessionStorageKey(gameId)
  if (!key || !storage) return
  try {
    storage.removeItem(key)
  } catch {
    /* Storage optional. */
  }
}

export async function acquireHostSessionLease(gameId: string): Promise<HostSessionLease | null> {
  const lockName = hostSessionStorageKey(gameId)
  if (!lockName) return null
  if (typeof navigator === 'undefined' || !navigator.locks?.request) {
    return { release() {} }
  }
  return new Promise<HostSessionLease | null>((resolve) => {
    let settled = false
    let releaseHold: (() => void) | undefined
    const hold = new Promise<void>((r) => {
      releaseHold = r
    })
    const done = (lease: HostSessionLease | null) => {
      if (settled) return
      settled = true
      resolve(lease)
    }
    void navigator.locks
      .request(lockName, { ifAvailable: true }, (lock) => {
        if (!lock) {
          done(null)
          return
        }
        let released = false
        done({
          release() {
            if (released) return
            released = true
            releaseHold?.()
          },
        })
        return hold
      })
      .catch(() => {
        done({ release() {} })
      })
  })
}
