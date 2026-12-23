import { npubEncode } from 'nostr-tools/nip19'
import { isGameName, parseAddress, parseHashRoute, parsePathRoute } from '../haps-address.ts'
import { IO_PERM_SOCIAL_GRAPH, IO_PERM_NETWORKING, IO_PERM_STORAGE_READ, IO_PERM_STORAGE_WRITE } from './abi.ts'

export const PERMISSIONS_STORAGE_KEY = 'iris-games.permissions.v2'
export const DEFAULT_GAME_STORAGE_QUOTA_BYTES = 32 * 1024 * 1024
const HEX_PUBKEY_RE = /^[0-9a-f]{64}$/

export interface GameScopeInput {
  bundleGameId: string
  author?: string
  packageName?: string
  pathname?: string
  search?: string
  hash?: string
}

/**
 * Stable per-game scope key for remembered permissions, extra storage and
 * input preferences. Published games resolve to `pkg:<npub>/<name>` so choices
 * survive version updates from the same publisher; direct content-hash links
 * and local/dev packages stay pinned to `bundleGameId`.
 */
export function resolveGameScopeId(input: GameScopeInput): string {
  const { bundleGameId, author, packageName, pathname = '', search = '', hash = '' } = input
  if (author && packageName && HEX_PUBKEY_RE.test(author) && isGameName(packageName)) {
    return `pkg:${npubEncode(author)}/${packageName}`
  }
  const route = parseHashRoute(hash) ?? parsePathRoute(pathname, search)
  if (route?.kind === 'play') {
    return `pkg:${npubEncode(route.author)}/${route.name}`
  }
  if (search) {
    try {
      const addr = parseAddress(search, hash, pathname)
      return `pkg:${npubEncode(addr.author)}/${addr.name}`
    } catch {
      /* Not a published package query; stay scoped to bundle content hash. */
    }
  }
  return bundleGameId
}

export type PermissionKind = 'networking' | 'storageRead' | 'storageWrite' | 'socialGraph'

export interface GamePermissions {
  networking: boolean
  storageRead: boolean
  storageWrite: boolean
  socialGraph: boolean
}

export interface GamePermissionEntry extends GamePermissions {
  gameId: string
  title: string
  decisions: Partial<GamePermissions>
  updatedAt: number
}

export const DEFAULT_GAME_PERMISSIONS: Readonly<GamePermissions> = Object.freeze({
  networking: false,
  storageRead: false,
  storageWrite: false,
  socialGraph: true,
})

export interface PermissionCopy {
  kind: PermissionKind
  label: string
  summary: string
  promptTitle: (gameTitle: string) => string
  promptBody: (gameTitle: string) => string
}

// Keep all player-facing copy simple and free of protocol jargon.
export const PERMISSION_COPY: Readonly<Record<PermissionKind, PermissionCopy>> = Object.freeze({
  networking: {
    kind: 'networking',
    label: 'Networking',
    summary: 'Connect to other players online.',
    promptTitle: (title) => `Allow ${title} to use networking?`,
    promptBody: (title) =>
      `Lets ${title} connect to other players for multiplayer. You can turn this off anytime in Permissions.`,
  },
  socialGraph: {
    kind: 'socialGraph',
    label: 'Social graph',
    summary: 'Share public keys, profile names and follow relationships.',
    promptTitle: (title) => `Share your social graph with ${title}?`,
    promptBody: () =>
      'Share public keys, including yours, and who follows whom. Iris can look up public profile names for the game. Signed out, you share the Iris public graph.',
  },
  storageRead: {
    kind: 'storageRead',
    label: 'Read external storage',
    summary: 'Read shared files outside this game.',
    promptTitle: (title) => `Allow ${title} to read external storage?`,
    promptBody: (title) =>
      `Lets ${title} load shared files outside its own game files. You can turn this off anytime in Permissions.`,
  },
  storageWrite: {
    kind: 'storageWrite',
    label: 'Write extra storage',
    summary: 'Save extra data on this device (up to 32 MB).',
    promptTitle: (title) => `Allow ${title} to write extra storage?`,
    promptBody: (title) =>
      `Lets ${title} save up to 32 MB of extra data on this device. You can clear or turn it off anytime in Permissions.`,
  },
})

export const PACKAGE_STORAGE_COPY = Object.freeze({
  label: 'Game files',
  summary: 'Load levels, audio, and assets included in this game.',
  status: 'Always on',
})

export type PermissionStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

const listeners = new Set<() => void>()

function defaultStorage(): PermissionStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function storageKey(viewer: string | null) {
  return PERMISSIONS_STORAGE_KEY + '.' + (viewer || 'guest')
}

// Only explicit choices are stored. Missing and denied both yield a zero
// capability bit, but only missing prompts on the next request.
function readEntries(storage: PermissionStorage | null, viewer: string | null) {
  const games = new Map<string, GamePermissionEntry>()
  if (!storage) return games
  try {
    const rows = JSON.parse(storage.getItem(storageKey(viewer)) || '[]')
    if (!Array.isArray(rows)) return games
    for (const row of rows) {
      if (!row || typeof row.gameId !== 'string' || !row.gameId || !row.decisions) continue
      const decisions: Partial<GamePermissions> = {}
      for (const kind of Object.keys(PERMISSION_COPY) as PermissionKind[]) {
        if (typeof row.decisions[kind] === 'boolean') decisions[kind] = row.decisions[kind]
      }
      games.set(row.gameId, {
        ...DEFAULT_GAME_PERMISSIONS, ...decisions, decisions, gameId: row.gameId,
        title: typeof row.title === 'string' && row.title.trim() ? row.title.trim().slice(0, 64) : 'Game',
        updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
      })
    }
  } catch { /* Treat unavailable or corrupt storage as undecided. */ }
  return games
}

function writeEntries(games: Map<string, GamePermissionEntry>, storage: PermissionStorage | null, viewer: string | null) {
  if (!storage) return
  try {
    const rows = [...games.values()].map(({ gameId, title, updatedAt, decisions }) => ({ gameId, title, updatedAt, decisions }))
    if (rows.length) storage.setItem(storageKey(viewer), JSON.stringify(rows))
    else storage.removeItem(storageKey(viewer))
  } catch {
    return
  }
  for (const fn of listeners) fn()
}

export function subscribePermissions(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function rememberedPermissions(gameId: string, storage = defaultStorage(), viewer: string | null = null): Partial<GamePermissions> {
  return readEntries(storage, viewer).get(gameId)?.decisions ?? {}
}

/**
 * Promote any remembered decisions previously stored under an exact package
 * content hash (`legacyGameId`) to the canonical per-game scope (`gameId`),
 * preserving any newer decisions already saved on `gameId`.
 */
export function migrateLegacyGamePermissions(
  legacyGameId: string,
  gameId: string,
  title?: string,
  storage = defaultStorage(),
  viewer: string | null = null,
): boolean {
  if (!legacyGameId || !gameId || legacyGameId === gameId) return false
  const games = readEntries(storage, viewer)
  const legacy = games.get(legacyGameId)
  if (!legacy) return false
  const existing = games.get(gameId)
  const decisions: Partial<GamePermissions> = { ...legacy.decisions, ...existing?.decisions }
  games.delete(legacyGameId)
  if (Object.keys(decisions).length) {
    games.set(gameId, {
      ...DEFAULT_GAME_PERMISSIONS,
      ...decisions,
      decisions,
      gameId,
      title: title?.trim() || existing?.title || legacy.title || 'Game',
      updatedAt: Math.max(existing?.updatedAt ?? 0, legacy.updatedAt),
    })
  }
  writeEntries(games, storage, viewer)
  return true
}

export function getGamePermissions(gameId: string, storage = defaultStorage(), viewer: string | null = null): GamePermissions {
  return { ...DEFAULT_GAME_PERMISSIONS, ...rememberedPermissions(gameId, storage, viewer) }
}

export function setGamePermission(
  gameId: string,
  kind: PermissionKind,
  allowed: boolean | undefined,
  title?: string,
  storage = defaultStorage(),
  viewer: string | null = null,
): GamePermissions {
  if (!gameId) return { ...DEFAULT_GAME_PERMISSIONS }
  const games = readEntries(storage, viewer)
  const prev = games.get(gameId)
  const decisions = { ...prev?.decisions }
  if (allowed === undefined) delete decisions[kind]
  else decisions[kind] = allowed
  const next = { ...DEFAULT_GAME_PERMISSIONS, ...decisions }
  if (Object.keys(decisions).length) {
    games.set(gameId, { ...next, decisions, gameId, title: title?.trim() || prev?.title || 'Game', updatedAt: Date.now() })
  } else games.delete(gameId)
  writeEntries(games, storage, viewer)
  return next
}

export function listGamePermissions(storage = defaultStorage(), viewer: string | null = null): GamePermissionEntry[] {
  return [...readEntries(storage, viewer).values()].sort((a, b) => b.updatedAt - a.updatedAt)
}

export function removeGamePermissions(gameId: string, storage = defaultStorage(), viewer: string | null = null): void {
  const games = readEntries(storage, viewer)
  if (games.delete(gameId)) writeEntries(games, storage, viewer)
}

export function permissionMask(perms: GamePermissions): number {
  return (
    (perms.networking ? IO_PERM_NETWORKING : 0) |
    (perms.storageRead ? IO_PERM_STORAGE_READ : 0) |
    (perms.storageWrite ? IO_PERM_STORAGE_WRITE : 0) |
    (perms.socialGraph ? IO_PERM_SOCIAL_GRAPH : 0)
  )
}
