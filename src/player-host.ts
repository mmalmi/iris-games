export type PlayerSessionState = 'loading' | 'active' | 'ended'

export type PlayerStatePatch = {
  title?: string
  url?: string
  dockable?: boolean
  muted?: boolean
  toggleMute?: (() => void) | null
  sessionState?: PlayerSessionState
  hosting?: boolean
  gameId?: string
}

let activePlayerRunning = false

export function setActivePlayerRunning(active: boolean) {
  activePlayerRunning = active
}

export function isActivePlayerRunning(): boolean {
  return activePlayerRunning
}

/**
 * Recover once when a fresh deployment replaces hashed chunks while browsing the store.
 * Never force-reload while a game player is open — doing so would interrupt play or
 * disconnect a live multiplayer session mid-game.
 */
export function shouldReloadOnPreloadError(
  storage: Pick<Storage, 'getItem' | 'setItem'> | null | undefined,
  now = Date.now(),
): boolean {
  if (activePlayerRunning) return false
  try {
    const key = 'iris-games.chunk-reload'
    const last = Number(storage?.getItem(key) || '0')
    if (Number.isFinite(last) && now - last < 15_000) return false
    storage?.setItem(key, String(now))
    return true
  } catch {
    return false
  }
}
