export const DEFAULT_ESCAPE_ALIAS = 'Backslash'
export const ESCAPE_ALIAS_ACTION = '__escape_alias__'

const FORBIDDEN_ALIAS_CODES = new Set([
  'Escape',
  'Tab',
  'Enter',
  'Space',
  'Backspace',
  'Delete',
  'ShiftLeft',
  'ShiftRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
  'OSLeft',
  'OSRight',
  'ContextMenu',
])

const ALLOWED_NAMED_ALIASES = new Set([
  'Backslash',
  'Backquote',
  'Pause',
  'Home',
  'End',
  'Insert',
  'PageUp',
  'PageDown',
  'BracketLeft',
  'BracketRight',
  'Minus',
  'Equal',
  'Semicolon',
  'Quote',
  'Comma',
  'Period',
  'Slash',
])

const ALLOWED_ALIAS_PATTERN = /^(?:F(?:[1-9]|1[0-2])|Key[A-Z]|Digit[0-9]|Numpad(?:[0-9]|Multiply|Add|Subtract|Decimal|Divide))$/

export type KeyboardLockApi = {
  lock: (keyCodes?: readonly string[]) => Promise<void>
  unlock: () => void
}

export type KeyboardNavigator = {
  keyboard?: Partial<KeyboardLockApi>
}

export type FullscreenDocument = {
  fullscreenEnabled?: boolean
  fullscreenElement?: Element | null
  documentElement?: { requestFullscreen?: () => Promise<void> } | null
  exitFullscreen?: () => Promise<void>
}

export function escapeAliasStorageKey(gameId: string): string {
  return 'iris-games:esc-alias:' + gameId
}

export function isAllowedEscapeAlias(code: string): boolean {
  if (!code || FORBIDDEN_ALIAS_CODES.has(code)) return false
  return ALLOWED_NAMED_ALIASES.has(code) || ALLOWED_ALIAS_PATTERN.test(code)
}

export function readEscapeAlias(
  storage: Pick<Storage, 'getItem'> | null | undefined,
  gameId: string,
  fallbackGameId?: string,
): string {
  try {
    let raw = storage?.getItem(escapeAliasStorageKey(gameId))
    if ((raw === null || raw === undefined) && fallbackGameId && fallbackGameId !== gameId) {
      raw = storage?.getItem(escapeAliasStorageKey(fallbackGameId))
    }
    if (raw === null || raw === undefined) return DEFAULT_ESCAPE_ALIAS
    if (raw === '') return ''
    return isAllowedEscapeAlias(raw) ? raw : DEFAULT_ESCAPE_ALIAS
  } catch {
    return DEFAULT_ESCAPE_ALIAS
  }
}

export function resolvePhysicalKey(
  code: string,
  keyOverrides: Readonly<Record<string, string>>,
  escapeAlias: string,
): string {
  if (escapeAlias && code === escapeAlias) return 'Escape'
  return keyOverrides[code] ?? code
}

/**
 * Whether either physical key for a modifier pair was rebound away from itself, or another key was bound onto it.
 * Identity entries (e.g. `ShiftLeft -> ShiftLeft` from default `game.json` controls) are not remaps.
 */
export function isModifierRemapped(
  keyOverrides: Readonly<Record<string, string>>,
  left: string,
  right: string,
): boolean {
  if (keyOverrides[left] !== undefined && keyOverrides[left] !== left) return true
  if (keyOverrides[right] !== undefined && keyOverrides[right] !== right) return true
  for (const [physical, target] of Object.entries(keyOverrides)) {
    if (physical !== left && physical !== right && (target === left || target === right)) return true
  }
  return false
}

/**
 * Whether Shift is held after an event, and whether this mouse channel tells about it here.
 *
 * Browsers lose key events when a window or a menu takes the focus, and a held modifier never repeats. So every other
 * event says how things stand, both ways. Some browsers leave the modifiers out of mouse events while the mouse is
 * captured: each mouse channel counts only once it has shown a held Shift, and a coalesced event stamped before the
 * Shift press cannot clear it.
 */
export function followShift(
  held: boolean,
  mouseTells: boolean,
  e: { shiftKey: boolean; code?: string; type?: string; timeStamp?: number },
  shiftDownAt = -Infinity,
): { held: boolean; mouseTells: boolean } {
  if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') {
    // Whoever lets go of one Shift may still hold the other.
    return { held: e.type === 'keyup' ? e.shiftKey : held, mouseTells }
  }
  const mouse = e.code === undefined
  if (e.shiftKey) return { held: true, mouseTells: mouseTells || mouse }
  if (held && typeof e.timeStamp === 'number' && e.timeStamp < shiftDownAt) {
    return { held: true, mouseTells }
  }
  return { held: held && mouse && !mouseTells, mouseTells }
}

const KEY_LABELS: Record<string, string> = {
  Escape: 'Esc',
  Backslash: '\\',
  Backquote: '`',
  BracketLeft: '[',
  BracketRight: ']',
  Minus: '-',
  Equal: '=',
  Semicolon: ';',
  Quote: "'",
  Slash: '/',
  Period: '.',
  Comma: ',',
  ShiftLeft: 'Shift',
  ShiftRight: 'Shift',
  ControlLeft: 'Ctrl',
  ControlRight: 'Ctrl',
}

export function formatKeyLabel(code: string): string {
  if (!code) return 'None'
  if (KEY_LABELS[code]) return KEY_LABELS[code]
  if (code.startsWith('Key')) return code.slice(3)
  if (code.startsWith('Digit')) return code.slice(5)
  if (code.startsWith('Arrow')) return code.slice(5)
  return code
}

export function supportsFullscreen(doc: FullscreenDocument | null | undefined = globalThis.document): boolean {
  return Boolean(doc?.fullscreenEnabled && typeof doc.documentElement?.requestFullscreen === 'function')
}

export function supportsKeyboardLock(
  nav: KeyboardNavigator | null | undefined = globalThis.navigator as KeyboardNavigator | undefined,
): boolean {
  const kb = nav?.keyboard
  return Boolean(kb && typeof kb.lock === 'function' && typeof kb.unlock === 'function')
}

export function shouldLockEscape(state: {
  fullscreen: boolean
  paused: boolean
  modalOpen: boolean
}): boolean {
  return state.fullscreen && !state.paused && !state.modalOpen
}

export async function syncEscapeKeyboardLock(
  active: boolean,
  nav: KeyboardNavigator | null | undefined = globalThis.navigator as KeyboardNavigator | undefined,
): Promise<boolean> {
  if (!supportsKeyboardLock(nav)) return false
  const kb = nav!.keyboard!
  if (active) {
    try {
      await kb.lock!(['Escape'])
      return true
    } catch {
      return false
    }
  }
  try {
    kb.unlock!()
  } catch {
    /* Best-effort unlock. */
  }
  return false
}

export function fullscreenHint(opts: { keyboardLocked: boolean; escapeAlias: string }): string {
  if (opts.keyboardLocked) return 'Fullscreen · Tap Esc for game, hold Esc to exit'
  if (opts.escapeAlias) return `Fullscreen · Press ${formatKeyLabel(opts.escapeAlias)} for game Esc`
  return 'Fullscreen · Shift+Tab opens Iris Games'
}

export function pointerUnlockHint(opts: {
  escapeAlias: string
  keyboardLockSupported: boolean
}): string {
  if (opts.escapeAlias && opts.keyboardLockSupported) {
    return `Mouse unlocked · Use ${formatKeyLabel(opts.escapeAlias)} or Fullscreen for game Esc`
  }
  if (opts.escapeAlias) {
    return `Mouse unlocked · Use ${formatKeyLabel(opts.escapeAlias)} or Controls for game Esc`
  }
  if (opts.keyboardLockSupported) {
    return 'Mouse unlocked · Use Fullscreen or Controls for game Esc'
  }
  return 'Mouse unlocked · Open Controls to send Esc'
}
