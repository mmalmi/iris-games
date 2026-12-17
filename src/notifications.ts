import { isDesktopNotificationsEnabled, type HistoryStorage } from './playtime.ts'
import { appAssetPath } from './site-links.ts'

export const NOTIFICATION_PROMPTED_KEY = 'iris-games.notif-prompted.v1'
const MAX_SEEN_IDS = 128

export type BrowserNotificationPermission = NotificationPermission | 'unsupported'

export interface NotificationInstanceLike {
  onclick: ((ev: Event) => unknown) | null
  onclose?: ((ev: Event) => unknown) | null
  close(): void
}

export interface NotificationConstructorLike {
  readonly permission: NotificationPermission
  requestPermission(): Promise<NotificationPermission>
  new (title: string, options?: NotificationOptions): NotificationInstanceLike
}

export interface NotificationRuntime {
  Notification?: NotificationConstructorLike
  document?: Pick<Document, 'visibilityState' | 'hasFocus'>
  window?: Pick<Window, 'focus'>
  storage?: HistoryStorage
}

export interface BackgroundMessageInput {
  id?: string
  title: string
  body: string
  tag: string
  icon?: string
  onClick: () => void
}

function cleanNotificationText(value: string, max: number): string {
  return Array.from(
    String(value ?? '')
      .replace(/[\p{Cc}\p{Bidi_Control}\p{Cs}]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  )
    .slice(0, max)
    .join('')
}

function defaultStorage(): HistoryStorage | undefined {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined
  } catch {
    return undefined
  }
}

function resolveNotificationCtor(runtime?: NotificationRuntime): NotificationConstructorLike | undefined {
  if (runtime && 'Notification' in runtime) return runtime.Notification
  if (typeof globalThis !== 'undefined' && typeof globalThis.Notification === 'function') {
    return globalThis.Notification as unknown as NotificationConstructorLike
  }
  return undefined
}

export function isNotificationSupported(runtime?: NotificationRuntime): boolean {
  return typeof resolveNotificationCtor(runtime) === 'function'
}

export function getNotificationPermission(runtime?: NotificationRuntime): BrowserNotificationPermission {
  const Ctor = resolveNotificationCtor(runtime)
  if (!Ctor) return 'unsupported'
  return Ctor.permission
}

export function isAppInForeground(runtime?: NotificationRuntime): boolean {
  const doc =
    runtime && 'document' in runtime
      ? runtime.document
      : typeof document !== 'undefined'
        ? document
        : undefined
  if (!doc) return true
  if (doc.visibilityState !== 'visible') return false
  if (typeof doc.hasFocus === 'function' && !doc.hasFocus()) return false
  return true
}

let inFlightPermission: Promise<BrowserNotificationPermission> | null = null
const permissionListeners = new Set<(perm: BrowserNotificationPermission) => void>()

function emitNotificationPermission(perm: BrowserNotificationPermission) {
  for (const listener of permissionListeners) {
    try {
      listener(perm)
    } catch {
      /* Ignore subscriber errors. */
    }
  }
}

export function subscribeNotificationPermission(
  listener: (perm: BrowserNotificationPermission) => void,
): () => void {
  permissionListeners.add(listener)
  return () => {
    permissionListeners.delete(listener)
  }
}

export async function requestNotificationPermission(
  runtime?: NotificationRuntime,
): Promise<BrowserNotificationPermission> {
  const Ctor = resolveNotificationCtor(runtime)
  if (!Ctor) return 'unsupported'
  if (Ctor.permission !== 'default') {
    if (!runtime) emitNotificationPermission(Ctor.permission)
    return Ctor.permission
  }
  const storage = runtime && 'storage' in runtime ? runtime.storage : defaultStorage()
  try {
    storage?.setItem(NOTIFICATION_PROMPTED_KEY, '1')
  } catch {
    /* Storage optional. */
  }
  if (!runtime && inFlightPermission) return inFlightPermission
  const task = Promise.resolve()
    .then(() => Ctor.requestPermission())
    .catch(() => Ctor.permission)
    .then((perm) => {
      if (!runtime) emitNotificationPermission(perm)
      return perm
    })
  if (!runtime) {
    inFlightPermission = task
    task.finally(() => {
      if (inFlightPermission === task) inFlightPermission = null
    })
  }
  return task
}

/**
 * Prompt at most once per browser on the first intentional chat/messaging user gesture,
 * only when notifications are enabled and browser permission is still 'default'.
 */
export function maybeRequestNotificationPermission(
  runtime?: NotificationRuntime,
): Promise<BrowserNotificationPermission> | null {
  const storage = runtime && 'storage' in runtime ? runtime.storage : defaultStorage()
  if (!isDesktopNotificationsEnabled(storage)) return null
  const Ctor = resolveNotificationCtor(runtime)
  if (!Ctor || Ctor.permission !== 'default') return null
  try {
    if (storage?.getItem(NOTIFICATION_PROMPTED_KEY) === '1') return null
  } catch {
    /* Storage optional. */
  }
  return requestNotificationPermission(runtime)
}

const seenIds = new Set<string>()
const activeByTag = new Map<string, NotificationInstanceLike>()

export function resetNotificationStateForTests(): void {
  seenIds.clear()
  activeByTag.clear()
  inFlightPermission = null
}

export function closeNotificationsByTag(tag: string): void {
  const existing = activeByTag.get(tag)
  if (!existing) return
  activeByTag.delete(tag)
  try {
    existing.close()
  } catch {
    /* Ignore already-closed notification. */
  }
}

export function notifyBackgroundMessage(
  input: BackgroundMessageInput,
  runtime?: NotificationRuntime,
): NotificationInstanceLike | null {
  const storage = runtime && 'storage' in runtime ? runtime.storage : defaultStorage()
  if (!isDesktopNotificationsEnabled(storage)) return null
  const Ctor = resolveNotificationCtor(runtime)
  if (!Ctor || Ctor.permission !== 'granted') return null
  if (isAppInForeground(runtime)) return null

  if (input.id) {
    if (seenIds.has(input.id)) return null
    if (seenIds.size >= MAX_SEEN_IDS) {
      const oldest = seenIds.values().next().value
      if (oldest) seenIds.delete(oldest)
    }
    seenIds.add(input.id)
  }

  const title = cleanNotificationText(input.title, 80) || 'Iris Games'
  const body = cleanNotificationText(input.body, 180)
  if (!body) return null

  const win =
    runtime && 'window' in runtime
      ? runtime.window
      : typeof window !== 'undefined'
        ? window
        : undefined

  let notif: NotificationInstanceLike
  try {
    notif = new Ctor(title, {
      body,
      tag: input.tag,
      icon: input.icon ?? appAssetPath('games.svg'),
    })
  } catch {
    return null
  }

  activeByTag.set(input.tag, notif)
  notif.onclose = () => {
    if (activeByTag.get(input.tag) === notif) activeByTag.delete(input.tag)
  }
  notif.onclick = () => {
    try {
      win?.focus()
    } catch {
      /* Window focus is best-effort. */
    }
    try {
      notif.close()
    } catch {
      /* Already closed. */
    }
    if (activeByTag.get(input.tag) === notif) activeByTag.delete(input.tag)
    input.onClick()
  }
  return notif
}

// --- Active-view DM Focus Handler Registry ---

type DmHandler = (pubkey: string) => void
const dmHandlers: DmHandler[] = []

export function registerDmFocusHandler(handler: DmHandler): () => void {
  dmHandlers.push(handler)
  return () => {
    const idx = dmHandlers.lastIndexOf(handler)
    if (idx !== -1) dmHandlers.splice(idx, 1)
  }
}

export function focusRegisteredDm(pubkey: string): boolean {
  const active = dmHandlers[dmHandlers.length - 1]
  if (!active) return false
  active(pubkey)
  return true
}
