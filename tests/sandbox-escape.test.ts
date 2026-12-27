import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DEFAULT_ESCAPE_ALIAS,
  escapeAliasStorageKey,
  formatKeyLabel,
  fullscreenHint,
  isAllowedEscapeAlias,
  pointerUnlockHint,
  readEscapeAlias,
  resolvePhysicalKey,
  shouldLockEscape,
  supportsFullscreen,
  supportsKeyboardLock,
  syncEscapeKeyboardLock,
  followShift,
  isModifierRemapped,
} from '../src/sandbox/escape.ts'

describe('sandbox escape & fullscreen keyboard lock helpers', () => {
  it('validates allowed and forbidden Escape alias keys', () => {
    assert.equal(isAllowedEscapeAlias('Backslash'), true)
    assert.equal(isAllowedEscapeAlias('Backquote'), true)
    assert.equal(isAllowedEscapeAlias('F10'), true)
    assert.equal(isAllowedEscapeAlias('KeyM'), true)
    assert.equal(isAllowedEscapeAlias('Escape'), false)
    assert.equal(isAllowedEscapeAlias('Tab'), false)
    assert.equal(isAllowedEscapeAlias('ShiftLeft'), false)
    assert.equal(isAllowedEscapeAlias('Backspace'), false)
    assert.equal(isAllowedEscapeAlias(''), false)
  })

  it('reads stored per-game Escape alias with safe defaults and explicit clear', () => {
    const map = new Map<string, string>()
    const storage = { getItem: (k: string) => map.get(k) ?? null }
    assert.equal(readEscapeAlias(storage, 'dosbox-doom'), DEFAULT_ESCAPE_ALIAS)

    map.set(escapeAliasStorageKey('dosbox-doom'), 'F10')
    assert.equal(readEscapeAlias(storage, 'dosbox-doom'), 'F10')

    map.set(escapeAliasStorageKey('dosbox-doom'), '')
    assert.equal(readEscapeAlias(storage, 'dosbox-doom'), '')

    map.set(escapeAliasStorageKey('dosbox-doom'), 'Tab')
    assert.equal(readEscapeAlias(storage, 'dosbox-doom'), DEFAULT_ESCAPE_ALIAS)

    map.set(escapeAliasStorageKey('legacy-hash'), 'F10')
    assert.equal(readEscapeAlias(storage, 'pkg:npub1test/doom', 'legacy-hash'), 'F10')
    map.set(escapeAliasStorageKey('pkg:npub1test/doom'), '')
    assert.equal(readEscapeAlias(storage, 'pkg:npub1test/doom', 'legacy-hash'), '')
  })

  it('maps physical alias to Escape while preserving game control overrides', () => {
    const overrides = { KeyI: 'KeyE', KeyE: '' }
    assert.equal(resolvePhysicalKey('Backslash', overrides, 'Backslash'), 'Escape')
    assert.equal(resolvePhysicalKey('KeyI', overrides, 'Backslash'), 'KeyE')
    assert.equal(resolvePhysicalKey('KeyE', overrides, 'Backslash'), '')
    assert.equal(resolvePhysicalKey('Escape', overrides, 'Backslash'), 'Escape')
    assert.equal(resolvePhysicalKey('Backslash', overrides, ''), 'Backslash')
  })

  it('formats key codes concisely for UI badges', () => {
    assert.equal(formatKeyLabel(''), 'None')
    assert.equal(formatKeyLabel('Backslash'), '\\')
    assert.equal(formatKeyLabel('Backquote'), '`')
    assert.equal(formatKeyLabel('Escape'), 'Esc')
    assert.equal(formatKeyLabel('KeyM'), 'M')
    assert.equal(formatKeyLabel('Digit4'), '4')
    assert.equal(formatKeyLabel('F10'), 'F10')
  })

  it('locks Escape only while active in fullscreen without pause or open modals', () => {
    assert.equal(shouldLockEscape({ fullscreen: true, paused: false, modalOpen: false }), true)
    assert.equal(shouldLockEscape({ fullscreen: false, paused: false, modalOpen: false }), false)
    assert.equal(shouldLockEscape({ fullscreen: true, paused: true, modalOpen: false }), false)
    assert.equal(shouldLockEscape({ fullscreen: true, paused: false, modalOpen: true }), false)
  })

  it('calls Chromium keyboard.lock(["Escape"]) and keyboard.unlock() safely', async () => {
    const calls: string[] = []
    const nav = {
      keyboard: {
        async lock(keys?: readonly string[]) {
          calls.push('lock:' + (keys ?? []).join(','))
        },
        unlock() {
          calls.push('unlock')
        },
      },
    }
    assert.equal(supportsKeyboardLock(nav), true)
    assert.equal(await syncEscapeKeyboardLock(true, nav), true)
    assert.equal(await syncEscapeKeyboardLock(false, nav), false)
    assert.deepEqual(calls, ['lock:Escape', 'unlock'])

    const rejectingNav = {
      keyboard: {
        async lock() {
          throw Error('Not in fullscreen')
        },
        unlock() {},
      },
    }
    assert.equal(await syncEscapeKeyboardLock(true, rejectingNav), false)
    assert.equal(supportsKeyboardLock({}), false)
    assert.equal(await syncEscapeKeyboardLock(true, {}), false)
  })

  it('detects fullscreen capability and formats concise hints', () => {
    assert.equal(supportsFullscreen({ fullscreenEnabled: false }), false)
    assert.equal(
      supportsFullscreen({ fullscreenEnabled: true, documentElement: { requestFullscreen: async () => {} } }),
      true,
    )
    assert.match(fullscreenHint({ keyboardLocked: true, escapeAlias: 'Backslash' }), /Tap Esc.*hold Esc/)
    assert.match(fullscreenHint({ keyboardLocked: false, escapeAlias: 'F10' }), /Press F10/)
    assert.match(pointerUnlockHint({ escapeAlias: 'Backslash', keyboardLockSupported: true }), /\\.*Fullscreen/)
    assert.match(pointerUnlockHint({ escapeAlias: '', keyboardLockSupported: false }), /Controls/)
  })
})

it('a held Shift survives lost events, coalesced mouse moves, and default game bindings', () => {
  const key = (code: string, shiftKey: boolean, timeStamp?: number) => ({ code, shiftKey, timeStamp })
  const mouse = (shiftKey: boolean, timeStamp?: number) => ({ shiftKey, timeStamp })
  // The focus was gone for a moment. The next repeat of W, or a mouse that tells, brings Shift back.
  assert.equal(followShift(false, false, key('KeyW', true)).held, true)
  assert.deepEqual(followShift(false, false, mouse(true)), { held: true, mouseTells: true })
  // A mouse that never told about Shift does not stop a runner who turns.
  assert.equal(followShift(true, false, mouse(false)).held, true)
  // A coalesced mouse event stamped before Shift went down cannot clear the fresh press.
  assert.equal(followShift(true, true, mouse(false, 95), 100).held, true)
  // One stamped after Shift went down does, and so does any other key: the release was lost.
  assert.equal(followShift(true, true, mouse(false, 105), 100).held, false)
  assert.equal(followShift(true, true, mouse(false)).held, false)
  assert.equal(followShift(true, false, key('KeyW', false)).held, false)
  // Letting go of one Shift says whether the other is still down. A press counts by itself.
  assert.equal(followShift(true, true, { ...key('ShiftRight', true), type: 'keyup' }).held, true)
  assert.equal(followShift(true, true, { ...key('ShiftLeft', false), type: 'keyup' }).held, false)
  assert.equal(followShift(false, true, { ...key('ShiftLeft', true), type: 'keydown' }).held, false)
  // Default identity controls (as in Planet B's game.json) are not remaps; actual rebinds are.
  assert.equal(isModifierRemapped({}, 'ShiftLeft', 'ShiftRight'), false)
  assert.equal(isModifierRemapped({ KeyW: 'KeyW', ShiftLeft: 'ShiftLeft' }, 'ShiftLeft', 'ShiftRight'), false)
  assert.equal(isModifierRemapped({ ShiftLeft: '', KeyQ: 'ShiftLeft' }, 'ShiftLeft', 'ShiftRight'), true)
  assert.equal(isModifierRemapped({ ShiftLeft: 'Space', Space: 'ShiftLeft' }, 'ShiftLeft', 'ShiftRight'), true)
  assert.equal(isModifierRemapped({ ShiftLeft: '', ShiftRight: 'ShiftLeft' }, 'ShiftLeft', 'ShiftRight'), true)
})
