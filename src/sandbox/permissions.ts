import { IO_PERM_SOCIAL_GRAPH, IO_PERM_NETWORKING, IO_PERM_STORAGE_READ, IO_PERM_STORAGE_WRITE } from './abi.ts'

export const PERMISSIONS_STORAGE_KEY = 'iris-games.permissions.v1'
export const DEFAULT_GAME_STORAGE_QUOTA_BYTES = 32 * 1024 * 1024

export type PermissionKind = 'networking' | 'storageRead' | 'storageWrite' | 'socialGraph'

export interface GamePermissions {
  networking: boolean
  storageRead: boolean
  storageWrite: boolean
  /** Only the active player can grant this. Never restored from storage. */
  socialGraph?: boolean
}

export interface GamePermissionEntry extends GamePermissions {
  gameId: string
  title: string
  updatedAt: number
}

export const DEFAULT_GAME_PERMISSIONS: Readonly<GamePermissions> = Object.freeze({
  networking: false,
  storageRead: false,
  storageWrite: false,
})

export interface PermissionCopy {
  kind: PermissionKind
  label: string
  summary: string
  promptTitle: (gameTitle: string) => string
  promptBody: (gameTitle: string) => string
  allowLabel: string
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
    allowLabel: 'Allow networking',
  },
  socialGraph: {
    kind: 'socialGraph',
    label: 'Social graph',
    summary: 'Share public keys, names and who follows whom for this session.',
    promptTitle: (title) => `Share your social graph with ${title}?`,
    promptBody: () =>
      'This game can see names, public keys (including yours) and who follows whom across your network. Signed out, you share the Iris public graph. Access ends when you close the game or turn it off in Permissions.',
    allowLabel: 'Allow this session',
  },
  storageRead: {
    kind: 'storageRead',
    label: 'Read external storage',
    summary: 'Read shared files outside this game.',
    promptTitle: (title) => `Allow ${title} to read external storage?`,
    promptBody: (title) =>
      `Lets ${title} load shared files outside its own game files. You can turn this off anytime in Permissions.`,
    allowLabel: 'Allow reading',
  },
  storageWrite: {
    kind: 'storageWrite',
    label: 'Write extra storage',
    summary: 'Save extra data on this device (up to 32 MB).',
    promptTitle: (title) => `Allow ${title} to write extra storage?`,
    promptBody: (title) =>
      `Lets ${title} save up to 32 MB of extra data on this device. You can clear or turn it off anytime in Permissions.`,
    allowLabel: 'Allow writing',
  },
})

export const PACKAGE_STORAGE_COPY = Object.freeze({
  label: 'Game files',
  summary: 'Load levels, audio, and assets included in this game.',
  status: 'Always on',
})

export type PermissionStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

type StoredEnvelope = {
  v: 1
  games: Record<string, GamePermissionEntry>
}

const listeners = new Set<() => void>()

function defaultStorage(): PermissionStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function readEnvelope(storage = defaultStorage()): StoredEnvelope {
  if (!storage) return { v: 1, games: {} }
  try {
    const raw = storage.getItem(PERMISSIONS_STORAGE_KEY)
    if (!raw) return { v: 1, games: {} }
    const parsed = JSON.parse(raw) as Partial<StoredEnvelope> | null
    if (!parsed || typeof parsed !== 'object' || !parsed.games || typeof parsed.games !== 'object') {
      return { v: 1, games: {} }
    }
    const games: Record<string, GamePermissionEntry> = {}
    for (const [id, entry] of Object.entries(parsed.games)) {
      if (!id || !entry || typeof entry !== 'object') continue
      const row = entry as Partial<GamePermissionEntry>
      games[id] = {
        gameId: id,
        title: typeof row.title === 'string' && row.title.trim() ? row.title.trim().slice(0, 64) : 'Game',
        networking: row.networking === true,
        storageRead: row.storageRead === true,
        storageWrite: row.storageWrite === true,
        updatedAt: typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
      }
    }
    return { v: 1, games }
  } catch {
    return { v: 1, games: {} }
  }
}

function writeEnvelope(env: StoredEnvelope, storage = defaultStorage()): void {
  if (!storage) return
  try {
    storage.setItem(PERMISSIONS_STORAGE_KEY, JSON.stringify(env))
  } catch {
    /* Storage may be full or disabled. */
  }
  for (const fn of listeners) fn()
}

export function subscribePermissions(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getGamePermissions(gameId: string, storage = defaultStorage()): GamePermissions {
  if (!gameId) return { ...DEFAULT_GAME_PERMISSIONS }
  const entry = readEnvelope(storage).games[gameId]
  if (!entry) return { ...DEFAULT_GAME_PERMISSIONS }
  return {
    networking: entry.networking,
    storageRead: entry.storageRead,
    storageWrite: entry.storageWrite,
  }
}

export function setGamePermission(
  gameId: string,
  kind: PermissionKind,
  allowed: boolean,
  title?: string,
  storage = defaultStorage(),
): GamePermissions {
  if (!gameId || kind === 'socialGraph') return getGamePermissions(gameId, storage)
  const env = readEnvelope(storage)
  const prev = env.games[gameId] ?? {
    gameId,
    title: title?.trim() || 'Game',
    ...DEFAULT_GAME_PERMISSIONS,
    updatedAt: 0,
  }
  const next: GamePermissionEntry = {
    ...prev,
    title: title?.trim() || prev.title || 'Game',
    [kind]: Boolean(allowed),
    updatedAt: Date.now(),
  }
  env.games[gameId] = next
  writeEnvelope(env, storage)
  return {
    networking: next.networking,
    storageRead: next.storageRead,
    storageWrite: next.storageWrite,
  }
}

export function setGamePermissions(
  gameId: string,
  patch: Partial<GamePermissions>,
  title?: string,
  storage = defaultStorage(),
): GamePermissions {
  if (!gameId) return { ...DEFAULT_GAME_PERMISSIONS }
  const env = readEnvelope(storage)
  const prev = env.games[gameId] ?? {
    gameId,
    title: title?.trim() || 'Game',
    ...DEFAULT_GAME_PERMISSIONS,
    updatedAt: 0,
  }
  const next: GamePermissionEntry = {
    ...prev,
    title: title?.trim() || prev.title || 'Game',
    networking: typeof patch.networking === 'boolean' ? patch.networking : prev.networking,
    storageRead: typeof patch.storageRead === 'boolean' ? patch.storageRead : prev.storageRead,
    storageWrite: typeof patch.storageWrite === 'boolean' ? patch.storageWrite : prev.storageWrite,
    updatedAt: Date.now(),
  }
  env.games[gameId] = next
  writeEnvelope(env, storage)
  return {
    networking: next.networking,
    storageRead: next.storageRead,
    storageWrite: next.storageWrite,
  }
}

export function listGamePermissions(storage = defaultStorage()): GamePermissionEntry[] {
  return Object.values(readEnvelope(storage).games).sort((a, b) => b.updatedAt - a.updatedAt)
}

export function removeGamePermissions(gameId: string, storage = defaultStorage()): void {
  if (!gameId) return
  const env = readEnvelope(storage)
  if (!(gameId in env.games)) return
  delete env.games[gameId]
  writeEnvelope(env, storage)
}

export function permissionMask(perms: GamePermissions): number {
  return (
    (perms.networking ? IO_PERM_NETWORKING : 0) |
    (perms.storageRead ? IO_PERM_STORAGE_READ : 0) |
    (perms.storageWrite ? IO_PERM_STORAGE_WRITE : 0) |
    (perms.socialGraph ? IO_PERM_SOCIAL_GRAPH : 0)
  )
}
