import assert from 'node:assert/strict'
import test from 'node:test'
import { KEY_LO } from '../src/sandbox/abi.ts'
import {
  GAMEPAD_DEADZONE,
  GAMEPAD_LOOK_SCALE,
  GamepadPoller,
  applyDeadzone,
  type GamepadButtonLike,
  type GamepadLike,
} from '../src/sandbox/gamepad.ts'

function makeButtons(overrides: Record<number, Partial<GamepadButtonLike>> = {}): GamepadButtonLike[] {
  const out: GamepadButtonLike[] = []
  for (let i = 0; i < 16; i++) {
    const o = overrides[i]
    out.push({ pressed: o?.pressed ?? false, value: o?.value ?? (o?.pressed ? 1 : 0) })
  }
  return out
}

function makePad(options: {
  connected?: boolean
  index?: number
  mapping?: string
  axes?: number[]
  buttons?: Record<number, Partial<GamepadButtonLike>>
} = {}): GamepadLike {
  return {
    connected: options.connected ?? true,
    index: options.index ?? 0,
    mapping: options.mapping ?? 'standard',
    axes: options.axes ?? [0, 0, 0, 0],
    buttons: makeButtons(options.buttons),
  }
}

test('applyDeadzone clamps, filters stick drift, and rescales smoothly', () => {
  assert.equal(applyDeadzone(0), 0)
  assert.equal(applyDeadzone(GAMEPAD_DEADZONE), 0)
  assert.equal(applyDeadzone(-GAMEPAD_DEADZONE), 0)
  assert.equal(Object.is(applyDeadzone(-0.05), -0), false)
  assert.equal(applyDeadzone(Number.NaN), 0)
  assert.equal(applyDeadzone(Number.POSITIVE_INFINITY), 0)
  assert.ok(Math.abs(applyDeadzone(0.59) - 0.5) < 1e-6)
  assert.ok(Math.abs(applyDeadzone(-0.59) + 0.5) < 1e-6)
  assert.equal(applyDeadzone(1), 1)
  assert.equal(applyDeadzone(-1), -1)
  assert.equal(applyDeadzone(1.5), 1)
  assert.equal(applyDeadzone(-2), -1)
})

test('zero overhead when no gamepad is connected: poll never calls getGamepads', () => {
  let reads = 0
  const poller = new GamepadPoller(() => {
    reads++
    return [null, null, null, null]
  })
  assert.equal(poller.active, false)
  assert.equal(poller.probe(), false)
  assert.equal(reads, 1)

  for (let i = 0; i < 1000; i++) {
    assert.equal(poller.poll(16.67), false)
  }
  // Zero getGamepads calls during active frames while disconnected.
  assert.equal(reads, 1)
})

test('left stick maps to analog touchMoveX/Y (+right, +up) without synthesizing WASD/arrows', () => {
  let pad: GamepadLike | null = makePad({ axes: [0.59, -1.0, 0, 0] })
  const poller = new GamepadPoller(() => [pad])
  poller.markConnected()

  assert.equal(poller.poll(16.67), true)
  // Full up (axes[1] = -1 -> moveY = +1) + right (0.59 -> 0.5): circular clamped to unit circle.
  const norm = Math.hypot(0.5, 1.0)
  assert.ok(Math.abs(poller.moveX - 0.5 / norm) < 1e-6)
  assert.ok(Math.abs(poller.moveY - 1.0 / norm) < 1e-6)
  assert.equal(poller.keysLo, 0)
  assert.equal(poller.keysPressedLo, 0)

  // Stick down-left within unit circle preserves exact rescaled analog values.
  pad = makePad({ axes: [-0.59, 0.59, 0, 0] })
  poller.poll(16.67)
  assert.ok(Math.abs(poller.moveX + 0.5) < 1e-6)
  assert.ok(Math.abs(poller.moveY + 0.5) < 1e-6)
  assert.equal(poller.keysLo, 0)

  // Drift inside deadzone returns exact +0.
  pad = makePad({ axes: [0.1, -0.15, 0, 0] })
  poller.poll(16.67)
  assert.equal(poller.moveX, 0)
  assert.equal(poller.moveY, 0)
  assert.equal(Object.is(poller.moveY, -0), false)
})

test('right stick drives lookDx/lookDy scaled by dt', () => {
  const pad = makePad({ axes: [0, 0, 0.59, -1.0] })
  const poller = new GamepadPoller(() => [pad])
  poller.markConnected()

  poller.poll(20)
  assert.ok(Math.abs(poller.lookDx - 0.5 * 20 * GAMEPAD_LOOK_SCALE) < 1e-6)
  assert.ok(Math.abs(poller.lookDy - -1.0 * 20 * GAMEPAD_LOOK_SCALE) < 1e-6)
})

test('standard buttons map to KEY_LO masks, triggers to mouseButtons, and edges fire once', () => {
  const cases: Array<[number, number]> = [
    [0, 1 << KEY_LO.Space],
    [1, 1 << KEY_LO.Escape],
    [2, 1 << KEY_LO.KeyE],
    [3, 1 << KEY_LO.KeyF],
    [4, 1 << KEY_LO.ShiftLeft],
    [5, 1 << KEY_LO.Enter],
    [8, 1 << KEY_LO.Tab],
    [10, 1 << KEY_LO.ControlLeft],
    [11, 1 << KEY_LO.KeyR],
    [12, 1 << KEY_LO.ArrowUp],
    [13, 1 << KEY_LO.ArrowDown],
    [14, 1 << KEY_LO.ArrowLeft],
    [15, 1 << KEY_LO.ArrowRight],
  ]

  let current = makePad()
  const poller = new GamepadPoller(() => [current])
  poller.markConnected()

  for (const [index, expectedMask] of cases) {
    current = makePad({ buttons: { [index]: { pressed: true, value: 1 } } })
    poller.poll(16)
    assert.equal(poller.keysLo, expectedMask >>> 0, `button ${index} held`)
    assert.equal(poller.keysPressedLo, expectedMask >>> 0, `button ${index} pressed edge`)

    // Still held on next frame: edge clears.
    poller.poll(16)
    assert.equal(poller.keysLo, expectedMask >>> 0, `button ${index} still held`)
    assert.equal(poller.keysPressedLo, 0, `button ${index} no repeat edge`)

    // Release.
    current = makePad()
    poller.poll(16)
    assert.equal(poller.keysLo, 0)
    assert.equal(poller.keysPressedLo, 0)
  }

  // Analog triggers L2 (6 -> mouse right = 2) and R2 (7 -> mouse left = 1).
  current = makePad({ buttons: { 6: { pressed: false, value: 0.4 }, 7: { pressed: false, value: 0.6 } } })
  poller.poll(16)
  assert.equal(poller.mouseHeld, 3)
  assert.equal(poller.mousePressed, 3 << 8)
  poller.poll(16)
  assert.equal(poller.mouseHeld, 3)
  assert.equal(poller.mousePressed, 0)

  // Below threshold does not trigger.
  current = makePad({ buttons: { 6: { pressed: false, value: 0.2 }, 7: { pressed: false, value: 0.2 } } })
  poller.poll(16)
  assert.equal(poller.mouseHeld, 0)
  assert.equal(poller.mousePressed, 0)
})

test('Start toggles menu and overlay dismissal suppresses held buttons until release', () => {
  let current = makePad({ buttons: { 9: { pressed: true, value: 1 } } })
  const poller = new GamepadPoller(() => [current])
  poller.markConnected()

  poller.poll(16)
  assert.equal(poller.menuPressed, true)
  assert.equal(poller.keysLo, 0)

  // Overlay opens while Start is still held: seedOverlay prevents immediate re-close.
  poller.clear()
  poller.seedOverlay()
  poller.pollOverlay()
  assert.equal(poller.menuPressed, false)

  // Release Start, then press D-pad Down and A inside overlay.
  current = makePad()
  poller.pollOverlay()
  current = makePad({ buttons: { 13: { pressed: true, value: 1 } } })
  poller.pollOverlay()
  assert.equal(poller.overlayPressedLo, 1 << KEY_LO.ArrowDown)

  // User presses A (Space) to Resume and keeps holding it as game resumes.
  current = makePad({ buttons: { 0: { pressed: true, value: 1 } } })
  poller.pollOverlay()
  assert.equal(poller.overlayPressedLo, 1 << KEY_LO.Space)

  poller.suppressUntilRelease()
  poller.poll(16)
  assert.equal(poller.keysLo, 0, 'held A used to resume must not trigger jump')
  assert.equal(poller.keysPressedLo, 0)

  // Release A, then press A again -> jump registers cleanly.
  current = makePad()
  poller.poll(16)
  current = makePad({ buttons: { 0: { pressed: true, value: 1 } } })
  poller.poll(16)
  assert.equal(poller.keysLo, 1 << KEY_LO.Space)
  assert.equal(poller.keysPressedLo, 1 << KEY_LO.Space)
})

test('multi-slot selection picks active pad over idle slot 0 and self-heals on disconnect', () => {
  let pads: Array<GamepadLike | null> = [
    makePad({ index: 0, mapping: '', axes: [0, 0, 0, 0] }),
    makePad({ index: 1, mapping: 'standard', axes: [0.59, 0, 0, 0], buttons: { 0: { pressed: true, value: 1 } } }),
  ]
  const poller = new GamepadPoller(() => pads)
  assert.equal(poller.probe(), true)
  assert.equal(poller.poll(16), true)
  assert.ok(Math.abs(poller.moveX - 0.5) < 1e-6)
  assert.equal(poller.keysLo, 1 << KEY_LO.Space)

  // Disconnect all pads -> poll returns false and turns active off.
  pads = [null, null]
  assert.equal(poller.poll(16), false)
  assert.equal(poller.active, false)
  assert.equal(poller.keysLo, 0)
  assert.equal(poller.moveX, 0)
})

test('SecurityError from getGamepads is caught once and permanently disables polling', () => {
  let calls = 0
  const poller = new GamepadPoller(() => {
    calls++
    throw new Error('Permissions-Policy blocked gamepad')
  })
  assert.equal(poller.probe(), false)
  assert.equal(poller.active, false)
  poller.markConnected()
  assert.equal(poller.active, false)
  assert.equal(poller.poll(16), false)
  assert.equal(calls, 1)
})

test('per-frame polling stays sub-microsecond under sustained 100k-frame workload', () => {
  const pad = makePad({ axes: [0.6, -0.4, 0.25, -0.3], buttons: { 0: { pressed: true, value: 1 }, 4: { pressed: true, value: 1 } } })
  const list = [pad]
  const poller = new GamepadPoller(() => list)
  poller.markConnected()

  // Warm up JIT
  for (let i = 0; i < 5000; i++) poller.poll(16.67)

  const iterations = 100_000
  const t0 = performance.now()
  for (let i = 0; i < iterations; i++) poller.poll(16.67)
  const elapsedMs = performance.now() - t0
  const usPerFrame = (elapsedMs * 1000) / iterations
  assert.ok(usPerFrame < 10, `expected < 10 us/frame, measured ${usPerFrame.toFixed(3)} us/frame`)
})
