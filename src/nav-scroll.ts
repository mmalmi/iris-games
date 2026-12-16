const MAX_SCROLL_ENTRIES = 100

let navSeq = 0
let activeNavId = 0
let restoring = false
let restoreFrame1 = 0
let restoreFrame2 = 0
const scrollByNavId = new Map<number, number>()

function stateObject(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' ? { ...(raw as Record<string, unknown>) } : {}
}

export function currentHistoryState(): Record<string, unknown> {
  return stateObject(history.state)
}

function recordScroll(navId: number, y: number) {
  if (!navId) return
  scrollByNavId.delete(navId)
  scrollByNavId.set(navId, Math.max(0, y))
  if (scrollByNavId.size > MAX_SCROLL_ENTRIES) {
    const oldest = scrollByNavId.keys().next().value
    if (oldest !== undefined) scrollByNavId.delete(oldest)
  }
}

export function ensureNavId(): number {
  const existing =
    history.state && typeof history.state === 'object'
      ? (history.state as { irisNavId?: unknown }).irisNavId
      : undefined
  if (typeof existing === 'number' && Number.isFinite(existing) && existing > 0) {
    activeNavId = existing
    if (existing > navSeq) navSeq = existing
    return existing
  }
  const next = ++navSeq
  activeNavId = next
  try {
    history.replaceState({ ...stateObject(history.state), irisNavId: next }, '')
  } catch {
    /* ignore state serialization failures */
  }
  return next
}

export function initNavScroll(isScrollActive: () => boolean): () => void {
  if ('scrollRestoration' in history) {
    try {
      history.scrollRestoration = 'manual'
    } catch {
      /* ignore readonly scrollRestoration */
    }
  }
  ensureNavId()
  const onScroll = () => {
    if (restoring || !isScrollActive()) return
    recordScroll(activeNavId, window.scrollY)
  }
  window.addEventListener('scroll', onScroll, { passive: true })
  return () => {
    window.removeEventListener('scroll', onScroll)
    cancelAnimationFrame(restoreFrame1)
    cancelAnimationFrame(restoreFrame2)
    restoring = false
  }
}

export function saveCurrentScroll(isScrollActive = true) {
  if (!isScrollActive) return
  const id = ensureNavId()
  recordScroll(id, window.scrollY)
}

export function pushHistoryEntry(
  url: string,
  extraState?: Record<string, unknown>,
  isScrollActive = true,
) {
  saveCurrentScroll(isScrollActive)
  const next = ++navSeq
  activeNavId = next
  recordScroll(next, 0)
  history.pushState({ ...(extraState ?? {}), irisNavId: next }, '', url)
}

export function replaceHistoryEntry(url: string, extraState?: Record<string, unknown>) {
  const id = ensureNavId()
  history.replaceState({ ...(extraState ?? {}), irisNavId: id }, '', url)
}

export function restorePoppedScroll(targetFallback = 0) {
  const existing =
    history.state && typeof history.state === 'object'
      ? (history.state as { irisNavId?: unknown }).irisNavId
      : undefined
  let targetY = targetFallback
  if (typeof existing === 'number' && Number.isFinite(existing) && existing > 0) {
    activeNavId = existing
    if (existing > navSeq) navSeq = existing
    targetY = scrollByNavId.get(existing) ?? targetFallback
  } else {
    ensureNavId()
    targetY = targetFallback
  }
  cancelAnimationFrame(restoreFrame1)
  cancelAnimationFrame(restoreFrame2)
  restoring = true
  restoreFrame1 = requestAnimationFrame(() => {
    window.scrollTo(0, targetY)
    restoreFrame2 = requestAnimationFrame(() => {
      if (Math.abs(window.scrollY - targetY) > 1) {
        window.scrollTo(0, targetY)
      }
      restoring = false
    })
  })
}

export function resetNavScrollForTests() {
  navSeq = 0
  activeNavId = 0
  restoring = false
  scrollByNavId.clear()
}
