/** A game's own settings (graphics, controls, sound) on this device: one small record for all its worlds and roles. */
export const MAX_GAME_SETTINGS = 4096

export interface GameSettings {
  read(gameId: string): Uint8Array | undefined
  /** False when the device has no room or keeps nothing. */
  write(gameId: string, bytes: Uint8Array): boolean
}

const key = (gameId: string) => 'iris-games.sandbox.settings.' + gameId

export function localGameSettings(
  storage: () => Pick<Storage, 'getItem' | 'setItem'> | undefined = () => globalThis.localStorage,
): GameSettings {
  return {
    read(gameId) {
      try {
        const raw = storage()?.getItem(key(gameId))
        if (!raw) return undefined
        const bytes = Uint8Array.from(atob(raw), c => c.charCodeAt(0))
        return bytes.length <= MAX_GAME_SETTINGS ? bytes : undefined
      } catch {
        return undefined
      }
    },
    write(gameId, bytes) {
      try {
        const store = storage()
        if (!store) return false
        store.setItem(key(gameId), btoa(String.fromCharCode(...bytes)))
        return true
      } catch {
        return false
      }
    },
  }
}
