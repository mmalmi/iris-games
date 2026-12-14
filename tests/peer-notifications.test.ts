import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BackgroundMessageInput, NotificationInstanceLike } from '../src/notifications.ts'
import { createSessionPeerNotifier } from '../src/sandbox/peer-notifications.ts'

function createHarness(options?: {
  foreground?: boolean
  identityWaitMs?: number
  clientGraceMs?: number
  profiles?: Map<string, string>
}) {
  let foreground = options?.foreground ?? false
  let clock = 10_000
  let focusCalls = 0
  const profiles = options?.profiles ?? new Map<string, string>()
  const sent: Array<BackgroundMessageInput & { closed: boolean; instance: NotificationInstanceLike }> = []
  const closedTags: string[] = []

  const notifier = createSessionPeerNotifier({
    gameId: 'star-catch',
    gameTitle: () => 'Star Catch',
    resolveName: (pk) => profiles.get(pk) ?? null,
    fallbackName: (pk) => `npub_${pk.slice(0, 6)}`,
    onFocusGame: () => {
      focusCalls++
    },
    identityWaitMs: options?.identityWaitMs ?? 25,
    clientGraceMs: options?.clientGraceMs ?? 1500,
    now: () => clock,
    isForeground: () => foreground,
    notify: (input) => {
      if (foreground) return null
      const entry: BackgroundMessageInput & { closed: boolean; instance: NotificationInstanceLike } = {
        ...input,
        closed: false,
        instance: {
          onclick: null,
          onclose: null,
          close() {
            entry.closed = true
          },
        },
      }
      entry.instance.onclick = () => {
        entry.closed = true
        input.onClick()
      }
      sent.push(entry)
      return entry.instance
    },
    closeTag: (tag) => {
      closedTags.push(tag)
    },
  })

  return {
    notifier,
    sent,
    closedTags,
    profiles,
    get focusCalls() {
      return focusCalls
    },
    setForeground(v: boolean) {
      foreground = v
    },
    advance(ms: number) {
      clock += ms
    },
  }
}

test('host notifies immediately for known named peers on join and leave with shared per-peer tag', () => {
  const h = createHarness({
    foreground: false,
    profiles: new Map([['alicepk', 'Alice']]),
  })
  h.notifier.startSession('host')

  h.notifier.updatePeers([{ peerId: 1, pubkey: 'alicepk', isHost: false }])
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].title, 'Star Catch')
  assert.equal(h.sent[0].body, 'Alice joined')
  assert.equal(h.sent[0].tag, 'iris-games:mp:star-catch:peer:1')

  // Clicking focuses the game.
  h.sent[0].instance.onclick?.(new Event('click'))
  assert.equal(h.focusCalls, 1)

  // Leaving replaces under the same per-peer tag.
  h.notifier.updatePeers([])
  assert.equal(h.sent.length, 2)
  assert.equal(h.sent[1].body, 'Alice left')
  assert.equal(h.sent[1].tag, 'iris-games:mp:star-catch:peer:1')

  // Returning focus dismisses active multiplayer tags.
  h.notifier.dismissNotifications()
  assert.deepEqual(h.closedTags, ['iris-games:mp:star-catch:peer:1'])
})

test('host waits briefly for peer proof identity before falling back to anonymous player and drops quick flaps', async () => {
  const h = createHarness({
    foreground: false,
    identityWaitMs: 30,
    profiles: new Map([['bobpk', 'Bob']]),
  })
  h.notifier.startSession('host')

  // Peer 1 connects without pubkey yet, then TYPE_PEER_PROOF arrives within the grace window.
  h.notifier.updatePeers([{ peerId: 1, isHost: false }])
  assert.equal(h.sent.length, 0)
  h.notifier.updatePeers([{ peerId: 1, pubkey: 'bobpk', isHost: false }])
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].body, 'Bob joined')

  // Peer 2 connects and immediately drops within 30ms -> zero join or leave notifications.
  h.notifier.updatePeers([
    { peerId: 1, pubkey: 'bobpk', isHost: false },
    { peerId: 2, isHost: false },
  ])
  h.notifier.updatePeers([{ peerId: 1, pubkey: 'bobpk', isHost: false }])
  await new Promise((r) => setTimeout(r, 45))
  assert.equal(h.sent.length, 1)

  // Peer 3 stays anonymous past 30ms -> notifies generic join and leave.
  h.notifier.updatePeers([
    { peerId: 1, pubkey: 'bobpk', isHost: false },
    { peerId: 3, isHost: false },
  ])
  await new Promise((r) => setTimeout(r, 45))
  assert.equal(h.sent.length, 2)
  assert.equal(h.sent[1].body, 'A player joined')

  h.notifier.updatePeers([{ peerId: 1, pubkey: 'bobpk', isHost: false }])
  assert.equal(h.sent.length, 3)
  assert.equal(h.sent[2].body, 'A player left')
  h.notifier.stop()
})

test('foreground joins are suppressed and do not fire belatedly if window blurs right afterward', async () => {
  const h = createHarness({ foreground: true, identityWaitMs: 25 })
  h.notifier.startSession('host')

  h.notifier.updatePeers([{ peerId: 1, isHost: false }])
  h.setForeground(false)
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(h.sent.length, 0)

  // Leaving while unfocused still notifies because the peer is known in the session.
  h.notifier.updatePeers([])
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].body, 'A player left')
  h.notifier.stop()
})

test('client suppresses initial roster burst on connect, then notifies subsequent joins, leaves, and host disconnect', () => {
  const h = createHarness({
    foreground: false,
    identityWaitMs: 0,
    clientGraceMs: 1500,
    profiles: new Map([
      ['hostpk', 'Host'],
      ['carolpk', 'Carol'],
      ['davepk', 'Dave'],
    ]),
  })
  h.notifier.startSession('client')

  // Initial welcome + roster within grace window -> silent.
  h.notifier.updatePeers([
    { peerId: 0, pubkey: 'hostpk', isHost: true },
    { peerId: 2, pubkey: 'carolpk', isHost: false },
  ])
  assert.equal(h.sent.length, 0)

  // After initial grace settles, a new player joins -> notifies.
  h.advance(1600)
  h.notifier.updatePeers([
    { peerId: 0, pubkey: 'hostpk', isHost: true },
    { peerId: 2, pubkey: 'carolpk', isHost: false },
    { peerId: 3, pubkey: 'davepk', isHost: false },
  ])
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].body, 'Dave joined')

  // Existing player leaves -> notifies.
  h.notifier.updatePeers([
    { peerId: 0, pubkey: 'hostpk', isHost: true },
    { peerId: 3, pubkey: 'davepk', isHost: false },
  ])
  assert.equal(h.sent.length, 2)
  assert.equal(h.sent[1].body, 'Carol left')

  // Host ends the session -> single session notification.
  h.notifier.notifySessionEvent('Host ended the session.')
  assert.equal(h.sent.length, 3)
  assert.equal(h.sent[2].body, 'Host ended the session.')

  // Stop cancels further notifications cleanly.
  h.notifier.stop()
  h.notifier.updatePeers([])
  h.notifier.notifySessionEvent('Ignored after stop')
  assert.equal(h.sent.length, 3)
})

test('shared world mode suppresses pre-ready and host-migration counts, then notifies joins and leaves', () => {
  const h = createHarness({ foreground: false })
  h.notifier.startSession('world')

  // Pre-ready count updates during boot are ignored.
  h.notifier.updateWorldPeerCount(2, 'connecting')
  assert.equal(h.sent.length, 0)

  // Once ready with 2 peers, baseline is established silently.
  h.notifier.markWorldReady(2)
  assert.equal(h.sent.length, 0)

  // One player joins, then two leave.
  h.notifier.updateWorldPeerCount(3, 'connected')
  h.notifier.updateWorldPeerCount(1, 'connected')
  assert.deepEqual(
    h.sent.map((n) => n.body),
    ['A player joined', '2 players left'],
  )

  // During host migration ('connecting'), count drops/rebounds silently re-sync baseline.
  h.notifier.updateWorldPeerCount(0, 'connecting')
  h.notifier.updateWorldPeerCount(2, 'hosting')
  assert.equal(h.sent.length, 2)

  // After re-sync, next departure notifies cleanly.
  h.notifier.updateWorldPeerCount(1, 'hosting')
  assert.equal(h.sent.length, 3)
  assert.equal(h.sent[2].body, 'A player left')
  h.notifier.stop()
})
