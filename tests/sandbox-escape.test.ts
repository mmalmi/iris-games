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
