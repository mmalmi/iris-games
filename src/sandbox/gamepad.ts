import { KEY_LO } from './abi.ts'

export const GAMEPAD_DEADZONE = 0.18
export const GAMEPAD_TRIGGER_THRESHOLD = 0.25
export const GAMEPAD_LOOK_SCALE = 0.8

// W3C Standard Gamepad button index -> wasm-v1 KEY_LO bitmask (0 = trigger/host button).
// Precomputed once so polling allocates nothing and avoids per-frame map lookups.
export const PAD_BUTTON_KEY_LO = new Uint32Array([
  1 << KEY_LO.Space, // 0: South (A / Cross)
  1 << KEY_LO.Escape, // 1: East (B / Circle)
  1 << KEY_LO.KeyE, // 2: West (X / Square)
  1 << KEY_LO.KeyF, // 3: North (Y / Triangle)
  1 << KEY_LO.ShiftLeft, // 4: Left Shoulder (L1 / LB)
  1 << KEY_LO.Enter, // 5: Right Shoulder (R1 / RB)
  0, // 6: Left Trigger (L2 / LT -> mouse right)
  0, // 7: Right Trigger (R2 / RT -> mouse left)
  1 << KEY_LO.Tab, // 8: Select / Back / View
  0, // 9: Start / Menu (Iris overlay toggle)
  1 << KEY_LO.ControlLeft, // 10: Left Stick Click (L3)
  1 << KEY_LO.KeyR, // 11: Right Stick Click (R3)
  1 << KEY_LO.ArrowUp, // 12: D-pad Up
  1 << KEY_LO.ArrowDown, // 13: D-pad Down
  1 << KEY_LO.ArrowLeft, // 14: D-pad Left
  1 << KEY_LO.ArrowRight, // 15: D-pad Right
])

export interface GamepadButtonLike {
  readonly pressed: boolean
  readonly value: number
}

export interface GamepadLike {
  readonly connected: boolean
  readonly index?: number
  readonly mapping?: string
  readonly axes: ArrayLike<number>
  readonly buttons: ArrayLike<GamepadButtonLike | null | undefined>
}

export type GamepadReader = () => ArrayLike<GamepadLike | null | undefined> | null | undefined

export function applyDeadzone(raw: number, deadzone = GAMEPAD_DEADZONE): number {
  if (!Number.isFinite(raw)) return 0
  const clamped = raw < -1 ? -1 : raw > 1 ? 1 : raw
  const abs = clamped < 0 ? -clamped : clamped
  if (abs <= deadzone) return 0
  const scaled = (abs - deadzone) / (1 - deadzone)
  return clamped < 0 ? -scaled : scaled
}

function defaultReader(): ArrayLike<Gamepad | null> | null {
  if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return null
  return navigator.getGamepads()
}

function isButtonDown(btn: GamepadButtonLike | null | undefined, threshold: number): boolean {
  if (!btn) return false
  return btn.pressed || (Number.isFinite(btn.value) && btn.value > threshold)
}

function hasPadActivity(pad: GamepadLike): boolean {
  const buttons = pad.buttons
  if (buttons) {
    const len = buttons.length < 16 ? buttons.length : 16
    for (let i = 0; i < len; i++) {
      if (isButtonDown(buttons[i], i === 6 || i === 7 ? GAMEPAD_TRIGGER_THRESHOLD : 0.5)) {
        return true
      }
    }
  }
  const axes = pad.axes
  if (axes) {
    const len = axes.length < 4 ? axes.length : 4
    for (let i = 0; i < len; i++) {
      const v = axes[i]
      if (Number.isFinite(v) && (v > GAMEPAD_DEADZONE || v < -GAMEPAD_DEADZONE)) return true
    }
  }
  return false
}

/**
 * Zero-allocation, event-gated gamepad poller for the wasm-v1 player.
 *
 * When no gamepad is connected (`active === false`), callers skip `poll()` completely
 * so keyboard/mouse/touch sessions incur zero `navigator.getGamepads()` calls and
 * zero timers. When a gamepad connects (`gamepadconnected` or `probe()`), all fields
 * are updated in place with no per-frame heap allocations.
 */
export class GamepadPoller {
  active = false
  keysLo = 0
  keysPressedLo = 0
  mouseHeld = 0
  mousePressed = 0
  moveX = 0
  moveY = 0
  lookDx = 0
  lookDy = 0
  menuDown = false
  menuPressed = false
  overlayPressedLo = 0

  private readonly readPads: GamepadReader
  private unsupported = false
  private selectedSlot = -1
  private prevKeysLo = 0
  private prevMouse = 0
  private prevMenuDown = false
  private prevOverlayKeysLo = 0
  private blockedKeysLo = 0
  private blockedMouse = 0
  private suppressPending = false
  private scratchKeysLo = 0
  private scratchMouse = 0
  private scratchMenu = false

  constructor(reader: GamepadReader = defaultReader) {
    this.readPads = reader
  }

  private safeRead(): ArrayLike<GamepadLike | null | undefined> | null {
    if (this.unsupported) return null
    try {
      return this.readPads() ?? null
    } catch {
      this.unsupported = true
      this.disconnect()
      return null
    }
  }

  private selectPad(pads: ArrayLike<GamepadLike | null | undefined>): GamepadLike | null {
    const len = pads.length
    if (!len) {
      this.selectedSlot = -1
      return null
    }
    const current =
      this.selectedSlot >= 0 && this.selectedSlot < len ? pads[this.selectedSlot] : null
    if (current && current.connected && hasPadActivity(current)) {
      return current
    }

    let firstStandard: GamepadLike | null = null
    let firstStandardSlot = -1
    let firstConnected: GamepadLike | null = null
    let firstConnectedSlot = -1

    for (let i = 0; i < len; i++) {
      const pad = pads[i]
      if (!pad || !pad.connected) continue
      if (pad !== current && hasPadActivity(pad)) {
        this.selectedSlot = i
        return pad
      }
      if (firstConnected === null) {
        firstConnected = pad
        firstConnectedSlot = i
      }
      if (firstStandard === null && pad.mapping === 'standard') {
        firstStandard = pad
        firstStandardSlot = i
      }
    }

    if (current && current.connected) return current
    if (firstStandard !== null) {
      this.selectedSlot = firstStandardSlot
      return firstStandard
    }
    if (firstConnected !== null) {
      this.selectedSlot = firstConnectedSlot
      return firstConnected
    }
    this.selectedSlot = -1
    return null
  }

  private sampleButtons(pad: GamepadLike): void {
    let keysLo = 0
    let mouse = 0
    let menu = false
    const buttons = pad.buttons
    if (buttons) {
      const len = buttons.length < 16 ? buttons.length : 16
      for (let i = 0; i < len; i++) {
        const mask = PAD_BUTTON_KEY_LO[i]
        if (mask !== 0) {
          if (isButtonDown(buttons[i], 0.5)) keysLo |= mask
        } else if (i === 6) {
          if (isButtonDown(buttons[i], GAMEPAD_TRIGGER_THRESHOLD)) mouse |= 2
        } else if (i === 7) {
          if (isButtonDown(buttons[i], GAMEPAD_TRIGGER_THRESHOLD)) mouse |= 1
        } else if (i === 9) {
          menu = isButtonDown(buttons[i], 0.5)
        }
      }
    }
    this.scratchKeysLo = keysLo >>> 0
    this.scratchMouse = mouse
    this.scratchMenu = menu
  }

  /** Called on `gamepadconnected` so polling starts on the next frame with zero delay. */
  markConnected(): void {
    if (!this.unsupported) this.active = true
  }

  /**
   * One-shot probe called at mount, on `gamepaddisconnected`, and on focus/visibility
   * restore. Returns true when at least one connected gamepad is present.
   */
  probe(): boolean {
    const pads = this.safeRead()
    if (!pads) {
      this.disconnect()
      return false
    }
    const pad = this.selectPad(pads)
    if (pad) {
      this.active = true
      return true
    }
    this.disconnect()
    return false
  }

  /** Zero output state on pause/blur without tearing down connection tracking. */
  clear(): void {
    this.keysLo = 0
    this.keysPressedLo = 0
    this.mouseHeld = 0
    this.mousePressed = 0
    this.moveX = 0
    this.moveY = 0
    this.lookDx = 0
    this.lookDy = 0
    this.menuDown = false
    this.menuPressed = false
    this.overlayPressedLo = 0
    this.prevKeysLo = 0
    this.prevMouse = 0
    this.prevMenuDown = false
    this.prevOverlayKeysLo = 0
    this.suppressPending = true
  }

  /** Ignore buttons already held when dismissing an overlay until released. */
  suppressUntilRelease(): void {
    this.suppressPending = true
    this.keysPressedLo = 0
    this.mousePressed = 0
    this.menuPressed = false
    this.overlayPressedLo = 0
  }

  /** Fully deactivate polling when no gamepads remain connected. */
  disconnect(): void {
    this.active = false
    this.selectedSlot = -1
    this.blockedKeysLo = 0
    this.blockedMouse = 0
    this.clear()
    this.suppressPending = false
  }

  /**
   * Poll active gamepad for one gameplay step. Call only when `this.active` is true.
   * Returns true if a connected gamepad was sampled.
   */
  poll(dtMs: number): boolean {
    if (!this.active) return false
    const pads = this.safeRead()
    const pad = pads ? this.selectPad(pads) : null
    if (!pad) {
      this.disconnect()
      return false
    }

    this.sampleButtons(pad)
    const keysLo = this.scratchKeysLo
    const mouse = this.scratchMouse
    const menuDown = this.scratchMenu

    if (this.suppressPending) {
      this.blockedKeysLo = keysLo
      this.blockedMouse = mouse
      this.prevMenuDown = menuDown
      this.suppressPending = false
    }
    this.blockedKeysLo &= keysLo
    this.blockedMouse &= mouse
    const effectiveKeysLo = (keysLo & ~this.blockedKeysLo) >>> 0
    const effectiveMouse = (mouse & ~this.blockedMouse) >>> 0

    this.keysPressedLo = (effectiveKeysLo & ~this.prevKeysLo) >>> 0
    this.mousePressed = ((effectiveMouse & ~this.prevMouse) << 8) >>> 0
    this.menuPressed = menuDown && !this.prevMenuDown
    this.keysLo = effectiveKeysLo
    this.mouseHeld = effectiveMouse
    this.menuDown = menuDown
    this.prevKeysLo = effectiveKeysLo
    this.prevMouse = effectiveMouse
    this.prevMenuDown = menuDown

    const axes = pad.axes
    const alen = axes ? axes.length : 0
    let lx = alen > 0 ? applyDeadzone(axes[0]) : 0
    // W3C Gamepad axes[1] is -1 up / +1 down; wasm-v1 touchMoveY is +1 up / -1 down.
    let ly = alen > 1 ? -applyDeadzone(axes[1]) : 0
    if (ly === 0) ly = 0 // avoid -0
    const sq = lx * lx + ly * ly
    if (sq > 1) {
      const inv = 1 / Math.sqrt(sq)
      lx *= inv
      ly *= inv
    }
    this.moveX = lx
    this.moveY = ly

    const rx = alen > 2 ? applyDeadzone(axes[2]) : 0
    const ry = alen > 3 ? applyDeadzone(axes[3]) : 0
    const scale = dtMs * GAMEPAD_LOOK_SCALE
    this.lookDx = rx * scale
    this.lookDy = ry * scale
    return true
  }

  /**
   * Snapshot currently held overlay buttons when opening the pause overlay so
   * the Start press (or any held face button) does not immediately re-trigger.
   */
  seedOverlay(): void {
    this.overlayPressedLo = 0
    this.menuPressed = false
    if (!this.active) return
    const pads = this.safeRead()
    const pad = pads ? this.selectPad(pads) : null
    if (!pad) {
      this.disconnect()
      return
    }
    this.sampleButtons(pad)
    this.prevOverlayKeysLo = this.scratchKeysLo
    this.prevMenuDown = this.scratchMenu
    this.menuDown = this.scratchMenu
  }

  /** Poll rising button edges for overlay navigation while the game is paused. */
  pollOverlay(): boolean {
    this.overlayPressedLo = 0
    this.menuPressed = false
    if (!this.active) return false
    const pads = this.safeRead()
    const pad = pads ? this.selectPad(pads) : null
    if (!pad) {
      this.disconnect()
      return false
    }
    this.sampleButtons(pad)
    this.overlayPressedLo = (this.scratchKeysLo & ~this.prevOverlayKeysLo) >>> 0
    this.menuPressed = this.scratchMenu && !this.prevMenuDown
    this.menuDown = this.scratchMenu
    this.prevOverlayKeysLo = this.scratchKeysLo
    this.prevMenuDown = this.scratchMenu
    return true
  }
}
