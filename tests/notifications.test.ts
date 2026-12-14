import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import {
  DEFAULT_GAMES_SETTINGS,
  isDesktopNotificationsEnabled,
  readGamesSettings,
  writeGamesSettings,
  type HistoryStorage,
} from '../src/playtime.ts'
import {
  NOTIFICATION_PROMPTED_KEY,
  closeNotificationsByTag,
  focusRegisteredDm,
  getNotificationPermission,
  isAppInForeground,
  maybeRequestNotificationPermission,
  notifyBackgroundMessage,
  registerDmFocusHandler,
  requestNotificationPermission,
  resetNotificationStateForTests,
  type NotificationConstructorLike,
  type NotificationInstanceLike,
} from '../src/notifications.ts'

function makeStorage(): HistoryStorage {
  const map = new Map<string, string>()
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v)
    },
    removeItem: (k) => {
      map.delete(k)
    },
  }
}

function makeMockNotification(initialPermission: NotificationPermission = 'default') {
  const created: Array<{
    title: string
    options?: NotificationOptions
    closed: boolean
    instance: NotificationInstanceLike
  }> = []
  let permission: NotificationPermission = initialPermission
  let permissionRequests = 0
  let nextPermission: NotificationPermission = 'granted'

  class FakeNotification implements NotificationInstanceLike {
    static get permission(): NotificationPermission {
      return permission
    }
    static async requestPermission(): Promise<NotificationPermission> {
      permissionRequests++
      permission = nextPermission
      return permission
    }
    onclick: ((ev: Event) => unknown) | null = null
    onclose: ((ev: Event) => unknown) | null = null
    closed = false
    constructor(title: string, options?: NotificationOptions) {
      created.push({ title, options, closed: false, instance: this })
    }
    close() {
      this.closed = true
      const entry = created.find((c) => c.instance === this)
      if (entry) entry.closed = true
      this.onclose?.(new Event('close'))
    }
  }

  return {
    Ctor: FakeNotification as unknown as NotificationConstructorLike,
    created,
    get requests() {
      return permissionRequests
    },
    setPermission(p: NotificationPermission) {
      permission = p
    },
    setNextPermission(p: NotificationPermission) {
      nextPermission = p
    },
  }
}

beforeEach(() => {
  resetNotificationStateForTests()
})

test('desktopNotifications defaults to true and persists toggle updates', () => {
  const storage = makeStorage()
  assert.equal(DEFAULT_GAMES_SETTINGS.desktopNotifications, true)
  assert.equal(readGamesSettings(storage).desktopNotifications, true)
  assert.equal(isDesktopNotificationsEnabled(storage), true)

  writeGamesSettings({ desktopNotifications: false }, storage)
  assert.equal(isDesktopNotificationsEnabled(storage), false)

  writeGamesSettings({ desktopNotifications: true }, storage)
  assert.equal(isDesktopNotificationsEnabled(storage), true)
})

test('isAppInForeground checks both visibilityState and document.hasFocus', () => {
  assert.equal(isAppInForeground({ document: { visibilityState: 'visible', hasFocus: () => true } }), true)
  assert.equal(isAppInForeground({ document: { visibilityState: 'hidden', hasFocus: () => true } }), false)
  assert.equal(isAppInForeground({ document: { visibilityState: 'visible', hasFocus: () => false } }), false)
})

test('maybeRequestNotificationPermission prompts once per browser when enabled and permission is default', async () => {
  const storage = makeStorage()
  const mock = makeMockNotification('default')
  mock.setNextPermission('default')

  assert.equal(getNotificationPermission({ Notification: mock.Ctor }), 'default')
  await maybeRequestNotificationPermission({ Notification: mock.Ctor, storage })
  assert.equal(mock.requests, 1)
  assert.equal(storage.getItem(NOTIFICATION_PROMPTED_KEY), '1')

  // Second call does not nag again once prompted.
  await maybeRequestNotificationPermission({ Notification: mock.Ctor, storage })
  assert.equal(mock.requests, 1)

  // Explicit request from Settings still works when user clicks Allow now.
  mock.setNextPermission('granted')
  const res = await requestNotificationPermission({ Notification: mock.Ctor, storage })
  assert.equal(res, 'granted')
  assert.equal(mock.requests, 2)

  // Disabled setting never prompts.
  const storage2 = makeStorage()
  writeGamesSettings({ desktopNotifications: false }, storage2)
  const mock2 = makeMockNotification('default')
  const skipped = maybeRequestNotificationPermission({ Notification: mock2.Ctor, storage: storage2 })
  assert.equal(skipped, null)
  assert.equal(mock2.requests, 0)
})

test('notifyBackgroundMessage fires only in background when granted & enabled, deduplicates, and focuses on click', () => {
  const storage = makeStorage()
  const mock = makeMockNotification('granted')
  let windowFocused = 0
  let clicked = 0

  const runtime = (visible: boolean, focused: boolean) => ({
    Notification: mock.Ctor,
    storage,
    document: { visibilityState: (visible ? 'visible' : 'hidden') as DocumentVisibilityState, hasFocus: () => focused },
    window: {
      focus: () => {
        windowFocused++
      },
    },
  })

  // Foreground -> suppressed.
  assert.equal(
    notifyBackgroundMessage(
      { id: 'm1', title: 'Alice', body: 'hi', tag: 'dm:a', onClick: () => clicked++ },
      runtime(true, true),
    ),
    null,
  )
  assert.equal(mock.created.length, 0)

  // Unfocused window (even if visible) -> fires and sanitizes control chars.
  const n1 = notifyBackgroundMessage(
    {
      id: 'm1',
      title: 'Alice\u202e',
      body: 'Ready\nfor\tPond Hop?',
      tag: 'dm:a',
      onClick: () => clicked++,
    },
    runtime(true, false),
  )
  assert.ok(n1)
  assert.equal(mock.created.length, 1)
  assert.equal(mock.created[0].title, 'Alice')
  assert.equal(mock.created[0].options?.body, 'Ready for Pond Hop?')

  // Duplicate ID -> suppressed.
  assert.equal(
    notifyBackgroundMessage(
      { id: 'm1', title: 'Alice', body: 'Ready for Pond Hop?', tag: 'dm:a', onClick: () => clicked++ },
      runtime(false, false),
    ),
    null,
  )
  assert.equal(mock.created.length, 1)

  // Clicking focuses window, closes notification, and invokes onClick.
  n1!.onclick?.(new Event('click'))
  assert.equal(windowFocused, 1)
  assert.equal(clicked, 1)
  assert.equal(mock.created[0].closed, true)

  // Tag close helper dismisses active notifications cleanly.
  const n2 = notifyBackgroundMessage(
    { id: 'm2', title: 'Bob', body: 'ping', tag: 'dm:b', onClick: () => {} },
    runtime(false, false),
  )
  assert.ok(n2)
  closeNotificationsByTag('dm:b')
  assert.equal(mock.created[1].closed, true)

  // Turning setting off suppresses background notifications.
  writeGamesSettings({ desktopNotifications: false }, storage)
  assert.equal(
    notifyBackgroundMessage(
      { id: 'm3', title: 'Bob', body: 'muted', tag: 'dm:b', onClick: () => {} },
      runtime(false, false),
    ),
    null,
  )
  assert.equal(mock.created.length, 2)
})

test('registerDmFocusHandler routes to the active top handler and restores previous on unregister', () => {
  const calls: string[] = []
  const offStore = registerDmFocusHandler((pk) => calls.push('store:' + pk))
  const offGame = registerDmFocusHandler((pk) => calls.push('game:' + pk))

  assert.equal(focusRegisteredDm('abc'), true)
  offGame()
  assert.equal(focusRegisteredDm('def'), true)
  offStore()
  assert.equal(focusRegisteredDm('ghi'), false)
  assert.deepEqual(calls, ['game:abc', 'store:def'])
})
