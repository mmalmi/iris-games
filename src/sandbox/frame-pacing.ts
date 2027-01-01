export const DEFAULT_RAF_PERIOD_MS = 1000 / 60
export const GPU_BUSY_AUDIO_CADENCE_MS = 42
export const OVERLAP_STEP_MIN_MS = 6

const MIN_VALID_RAF_MS = 3
const MAX_VALID_RAF_MS = 35
const MIN_KICK_HEADROOM_MS = 4.5
const MIN_KICK_HEADROOM_FRAC = 0.55

/**
 * Smooth observed display refresh intervals so mid-vsync GPU wake-ups respect the
 * active panel rate (60/120/144/165/240 Hz and VRR) without chasing single-frame hitches.
 */
export function updateRafPeriod(currentMs: number, deltaMs: number): number {
  const fallback = currentMs > 0 && Number.isFinite(currentMs) ? currentMs : DEFAULT_RAF_PERIOD_MS
  if (!Number.isFinite(deltaMs) || deltaMs < MIN_VALID_RAF_MS || deltaMs > MAX_VALID_RAF_MS) {
    return fallback
  }
  if (!(currentMs > 0 && Number.isFinite(currentMs))) return deltaMs
  return currentMs * 0.8 + deltaMs * 0.2
}

/**
 * Decide whether a GPU queue-space wakeup (`onSubmittedWorkDone`) should launch a
 * deferred visual step before the next `requestAnimationFrame`.
 *
 * Early in a 60 Hz vsync (`sinceRafMs` small, ample headroom left), waking early avoids
 * dropping from 60 to 30 fps. Late in a vsync — or on fast high-refresh displays where the
 * next rAF is only a few milliseconds away — waiting for rAF keeps frame intervals and
 * mouse sampling uniform instead of emitting a tiny stub-dt frame immediately after.
 */
export function canKickGpuStep(sinceRafMs: number, rafPeriodMs: number): boolean {
  if (!Number.isFinite(sinceRafMs) || sinceRafMs < 0) return false
  const period = rafPeriodMs > 0 && Number.isFinite(rafPeriodMs) ? rafPeriodMs : DEFAULT_RAF_PERIOD_MS
  const minHeadroom = Math.max(MIN_KICK_HEADROOM_MS, period * MIN_KICK_HEADROOM_FRAC)
  return period - sinceRafMs >= minHeadroom
}

export type RawPointerSample = {
  movementX?: number
  movementY?: number
}

export type RawPointerLike = RawPointerSample & {
  getCoalescedEvents?: () => ReadonlyArray<RawPointerSample>
}

function finiteDelta(n: number | undefined): number {
  return typeof n === 'number' && Number.isFinite(n) ? n : 0
}

/**
 * Read uncoalesced mouse deltas from a `pointerrawupdate` event, preserving fallback to
 * the parent event when a browser leaves coalesced `movementX/Y` zeroed during pointer lock.
 */
export function extractRawPointerDelta(event: RawPointerLike): { dx: number; dy: number } {
  const coalesced = typeof event.getCoalescedEvents === 'function' ? event.getCoalescedEvents() : null
  if (coalesced && coalesced.length > 0) {
    let dx = 0
    let dy = 0
    for (let i = 0; i < coalesced.length; i++) {
      dx += finiteDelta(coalesced[i]?.movementX)
      dy += finiteDelta(coalesced[i]?.movementY)
    }
    if (dx !== 0 || dy !== 0) return { dx, dy }
  }
  return { dx: finiteDelta(event.movementX), dy: finiteDelta(event.movementY) }
}

export type PointerLockTarget = {
  requestPointerLock?: (opts?: { unadjustedMovement?: boolean }) => Promise<void> | void
}

/**
 * Request pointer lock with raw unadjusted hardware movement (`unadjustedMovement: true`)
 * to avoid OS pointer-acceleration and rounding jitter, falling back cleanly on platforms
 * or browsers that reject the option (e.g. macOS or Safari).
 */
export function requestRawPointerLock(target: PointerLockTarget | null | undefined): void {
  if (!target || typeof target.requestPointerLock !== 'function') return
  const fallback = () => {
    try {
      const retry = target.requestPointerLock?.()
      if (retry && typeof retry.catch === 'function') void retry.catch(() => {})
    } catch {
      /* Ignore pointer lock fallback rejection when capture is canceled. */
    }
  }
  try {
    const req = target.requestPointerLock({ unadjustedMovement: true })
    if (req && typeof req.catch === 'function') {
      void req.catch(fallback)
    }
  } catch {
    fallback()
  }
}
