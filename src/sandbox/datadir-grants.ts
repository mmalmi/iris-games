/**
 * Explicit user-approved cross-fork save-folder ("datadir") grants.
 *
 * By default every game origin (`pkg:<npub>/<name>` or `id:<hash>`) stays
 * strictly isolated in its own save slot so a third-party fork can never touch
 * another game's worlds without consent. When a fork declares a matching
 * advisory `saveFormat` (or the player explicitly picks another local save),
 * the host offers:
 * - Separate saves (default)
 * - Copy saves here (zero-copy Hashtree branch — safe for mods)
 * - Share live saves (explicit Allow grant with automatic rollback pin)
 */
import type { PermissionStorage } from './permissions.ts'
import type { LocalSave } from './storage.ts'

export const DATADIR_GRANTS_STORAGE_KEY = 'iris-games.datadir-grants.v1'

const VALID_PKG_SLOT = /^pkg:(?:npub1[a-z0-9]{1,90}\/[a-z0-9][a-z0-9._-]{0,63}|nhash1[a-z0-9]{1,180}|[a-z0-9][a-z0-9._/-]{0,127})$/i
const VALID_ID_SLOT = /^id:[0-9a-f]{16,64}$/i
const SAVE_FORMAT_RE = /^[a-z0-9][a-z0-9._/-]{0,63}$/

export interface DatadirGrant {
  gameScopeId: string
  gameTitle: string
  targetSlot: string
  targetTitle: string
  saveFormat?: string
  rollbackPinKey?: string
  rollbackNhash?: string
  grantedAt: number
}

export interface CompatibleSaveSource {
  slot: string
  title: string
  updatedAt: number
  size: number
  nhash: string
  saveFormat?: string
  formatMatch: boolean
}

interface StoredGrantState {
  grants: DatadirGrant[]
  dismissed: Record<string, string[]>
}

const listeners = new Set<() => void>()

function defaultStorage(): PermissionStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function keyFor(viewer: string | null): string {
  return `${DATADIR_GRANTS_STORAGE_KEY}.${viewer || 'guest'}`
}

export function isValidSaveFormat(value: unknown): value is string {
  if (typeof value !== 'string' || !SAVE_FORMAT_RE.test(value)) return false
  if (value.endsWith('/') || value.endsWith('.') || value.includes('//') || value.includes('..')) {
    return false
  }
  return true
}

export function isValidSoloDatadirSlot(slot: string): boolean {
  if (!slot || slot.includes(':pin:') || slot.includes(':world:') || slot.endsWith(':host')) return false
  return VALID_PKG_SLOT.test(slot) || VALID_ID_SLOT.test(slot)
}

function readState(storage: PermissionStorage | null, viewer: string | null): StoredGrantState {
  const empty: StoredGrantState = { grants: [], dismissed: {} }
  if (!storage) return empty
  try {
    const raw = storage.getItem(keyFor(viewer))
    if (!raw) return empty
    const parsed = JSON.parse(raw) as Partial<StoredGrantState>
    const grants: DatadirGrant[] = []
    if (Array.isArray(parsed.grants)) {
      for (const row of parsed.grants) {
        if (
          !row ||
          typeof row.gameScopeId !== 'string' ||
          !row.gameScopeId ||
          typeof row.targetSlot !== 'string' ||
          !isValidSoloDatadirSlot(row.targetSlot)
        ) {
          continue
        }
        grants.push({
          gameScopeId: row.gameScopeId,
          gameTitle: typeof row.gameTitle === 'string' && row.gameTitle.trim() ? row.gameTitle.trim().slice(0, 64) : 'Game',
          targetSlot: row.targetSlot,
          targetTitle:
            typeof row.targetTitle === 'string' && row.targetTitle.trim() ? row.targetTitle.trim().slice(0, 64) : 'Game',
          ...(isValidSaveFormat(row.saveFormat) ? { saveFormat: row.saveFormat } : {}),
          ...(typeof row.rollbackPinKey === 'string' && row.rollbackPinKey ? { rollbackPinKey: row.rollbackPinKey } : {}),
          ...(typeof row.rollbackNhash === 'string' && row.rollbackNhash ? { rollbackNhash: row.rollbackNhash } : {}),
          grantedAt: typeof row.grantedAt === 'number' && Number.isFinite(row.grantedAt) ? row.grantedAt : 0,
        })
      }
    }
    const dismissed: Record<string, string[]> = {}
    if (parsed.dismissed && typeof parsed.dismissed === 'object' && !Array.isArray(parsed.dismissed)) {
      for (const [scope, slots] of Object.entries(parsed.dismissed)) {
        if (typeof scope !== 'string' || !scope || !Array.isArray(slots)) continue
        const clean = slots.filter((s): s is string => typeof s === 'string' && isValidSoloDatadirSlot(s)).slice(0, 32)
        if (clean.length) dismissed[scope] = clean
      }
    }
    return { grants, dismissed }
  } catch {
    return empty
  }
}

function writeState(state: StoredGrantState, storage: PermissionStorage | null, viewer: string | null): void {
  if (!storage) return
  try {
    if (state.grants.length || Object.keys(state.dismissed).length) {
      storage.setItem(keyFor(viewer), JSON.stringify(state))
    } else {
      storage.removeItem(keyFor(viewer))
    }
  } catch {
    return
  }
  for (const fn of listeners) fn()
}

export function subscribeDatadirGrants(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getDatadirGrant(
  gameScopeId: string,
  storage = defaultStorage(),
  viewer: string | null = null,
): DatadirGrant | null {
  if (!gameScopeId) return null
  return readState(storage, viewer).grants.find((g) => g.gameScopeId === gameScopeId) ?? null
}

export function listDatadirGrants(
  storage = defaultStorage(),
  viewer: string | null = null,
): DatadirGrant[] {
  return readState(storage, viewer).grants.sort((a, b) => b.grantedAt - a.grantedAt)
}

/**
 * Resolve the effective base save slot for a game origin. Returns an explicitly
 * granted shared datadir target when authorized by the player, or the game's
 * own isolated `defaultBaseSlot` otherwise.
 */
export function resolveEffectiveSaveBaseSlot(
  gameScopeId: string,
  defaultBaseSlot: string,
  storage = defaultStorage(),
  viewer: string | null = null,
): string {
  const grant = getDatadirGrant(gameScopeId, storage, viewer)
  if (!grant || !isValidSoloDatadirSlot(grant.targetSlot) || grant.targetSlot === defaultBaseSlot) {
    return defaultBaseSlot
  }
  return grant.targetSlot
}

export function setDatadirGrant(
  grant: Omit<DatadirGrant, 'grantedAt'> & { grantedAt?: number },
  storage = defaultStorage(),
  viewer: string | null = null,
): DatadirGrant {
  if (!grant.gameScopeId || !isValidSoloDatadirSlot(grant.targetSlot)) {
    throw Error('Invalid shared save folder target.')
  }
  const state = readState(storage, viewer)
  const record: DatadirGrant = {
    gameScopeId: grant.gameScopeId,
    gameTitle: grant.gameTitle.trim().slice(0, 64) || 'Game',
    targetSlot: grant.targetSlot,
    targetTitle: grant.targetTitle.trim().slice(0, 64) || 'Game',
    ...(isValidSaveFormat(grant.saveFormat) ? { saveFormat: grant.saveFormat } : {}),
    ...(grant.rollbackPinKey ? { rollbackPinKey: grant.rollbackPinKey } : {}),
    ...(grant.rollbackNhash ? { rollbackNhash: grant.rollbackNhash } : {}),
    grantedAt: grant.grantedAt ?? Date.now(),
  }
  state.grants = [record, ...state.grants.filter((g) => g.gameScopeId !== record.gameScopeId)]
  delete state.dismissed[record.gameScopeId]
  writeState(state, storage, viewer)
  return record
}

export function revokeDatadirGrant(
  gameScopeId: string,
  storage = defaultStorage(),
  viewer: string | null = null,
): boolean {
  if (!gameScopeId) return false
  const state = readState(storage, viewer)
  const before = state.grants.length
  state.grants = state.grants.filter((g) => g.gameScopeId !== gameScopeId)
  if (state.grants.length === before) return false
  writeState(state, storage, viewer)
  return true
}

export function dismissDatadirSuggestion(
  gameScopeId: string,
  targetSlot: string,
  storage = defaultStorage(),
  viewer: string | null = null,
): void {
  if (!gameScopeId || !isValidSoloDatadirSlot(targetSlot)) return
  const state = readState(storage, viewer)
  const prev = state.dismissed[gameScopeId] ?? []
  if (prev.includes(targetSlot)) return
  state.dismissed[gameScopeId] = [...prev.slice(-31), targetSlot]
  writeState(state, storage, viewer)
}

export function isDatadirSuggestionDismissed(
  gameScopeId: string,
  targetSlot: string,
  storage = defaultStorage(),
  viewer: string | null = null,
): boolean {
  if (!gameScopeId || !targetSlot) return false
  return (readState(storage, viewer).dismissed[gameScopeId] ?? []).includes(targetSlot)
}

/**
 * Find other local solo game save slots that can be copied or shared into this
 * game. Matching `saveFormat` entries are prioritized first.
 */
export function findCompatibleSaveSources(
  localSaves: readonly LocalSave[],
  currentBaseSlot: string,
  saveFormat?: string,
): CompatibleSaveSource[] {
  const out: CompatibleSaveSource[] = []
  const seen = new Set<string>()
  for (const entry of localSaves) {
    if (entry.root.pinOf) continue
    if (!isValidSoloDatadirSlot(entry.slot) || entry.slot === currentBaseSlot || seen.has(entry.slot)) {
      continue
    }
    seen.add(entry.slot)
    const fallbackTitle = entry.slot.match(/^pkg:[^/]+\/([^:]+)/)?.[1] ?? 'Local game'
    const formatMatch = Boolean(saveFormat && entry.root.saveFormat && entry.root.saveFormat === saveFormat)
    out.push({
      slot: entry.slot,
      title: entry.root.title?.trim() || fallbackTitle,
      updatedAt: entry.root.updatedAt,
      size: entry.root.size ?? 0,
      nhash: entry.root.nhash,
      ...(entry.root.saveFormat ? { saveFormat: entry.root.saveFormat } : {}),
      formatMatch,
    })
  }
  out.sort((a, b) => Number(b.formatMatch) - Number(a.formatMatch) || b.updatedAt - a.updatedAt)
  return out
}
