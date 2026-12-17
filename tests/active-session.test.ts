import assert from 'node:assert/strict'
import test from 'node:test'
import { npubEncode } from 'nostr-tools/nip19'
import {
  ACTIVE_SESSION_STORAGE_KEY,
  ACTIVE_SESSION_TTL_MS,
  activeSessionLabel,
  clearActiveSession,
  normalizeActiveSessionTarget,
  readActiveSession,
  saveActiveSession,
  type StorageLike,
} from '../src/active-session.ts'
import { encodeJoinToken, listingHash, manifestHash, nhashHash, playHash } from '../src/haps-address.ts'
import {
  isActivePlayerRunning,
  setActivePlayerRunning,
  shouldReloadOnPreloadError,
} from '../src/player-host.ts'

function memoryStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null
    },
    setItem(key: string, value: string) {
      data.set(key, value)
    },
    removeItem(key: string) {
      data.delete(key)
    },
  }
}

const author = 'a'.repeat(64)
const npub = npubEncode(author)
const samplePlay = '/' + playHash({ author, name: 'star-catch' })
const sampleManifest =
  'a9a80b4ed851eca01c4e50cd7784ea6dbbb276894d5da716d1482622ffeac5c5:013425055bc8b6505a5ac4558a603a061ab2a7f2d979c7f1fdb15a66fcf1225385'
const sampleNhash = '/' + nhashHash(manifestHash(sampleManifest))
const sampleWorld = `${samplePlay}?world=${'b'.repeat(64)}`
const sampleJoin = `${samplePlay}?join=${encodeJoinToken('02' + '1'.repeat(64), 'c'.repeat(48))}`

test('normalizes valid solo, nhash, world, join, and legacy play URLs and rejects invalid targets', () => {
  assert.deepEqual(normalizeActiveSessionTarget(samplePlay), { url: samplePlay, kind: 'solo' })
  assert.deepEqual(normalizeActiveSessionTarget('/create' + playHash({ author, name: 'star-catch' })), {
    url: samplePlay,
    kind: 'solo',
  })
  assert.deepEqual(normalizeActiveSessionTarget(sampleNhash), { url: sampleNhash, kind: 'solo' })
  assert.deepEqual(normalizeActiveSessionTarget(sampleWorld), { url: sampleWorld, kind: 'world' })
  assert.deepEqual(normalizeActiveSessionTarget(sampleJoin), { url: sampleJoin, kind: 'join' })
  assert.deepEqual(normalizeActiveSessionTarget(`/?game=${npub}/star-catch`), {
    url: `/?game=${npub}/star-catch`,
    kind: 'solo',
  })

  // Reject non-play routes, external origins, watch/sandbox-dev, and malformed session params.
  assert.equal(normalizeActiveSessionTarget('/'), null)
  assert.equal(normalizeActiveSessionTarget('/#/settings'), null)
  assert.equal(normalizeActiveSessionTarget('/' + listingHash({ author, name: 'star-catch' })), null)
  assert.equal(normalizeActiveSessionTarget('/?sandbox'), null)
  assert.equal(normalizeActiveSessionTarget('/#watch=secret'), null)
  assert.equal(normalizeActiveSessionTarget('https://evil.example/#/foo'), null)
  assert.equal(normalizeActiveSessionTarget('//evil.example/#/foo'), null)
  assert.equal(normalizeActiveSessionTarget(`${samplePlay}?world=not-hex`), null)
  assert.equal(normalizeActiveSessionTarget(`${samplePlay}?join=bad-peer`), null)
})

test('persists active sessions with per-kind expiry and clears expired or corrupt entries on read', () => {
  const storage = memoryStorage()
  const t0 = 1_700_000_000_000

  const solo = saveActiveSession({ url: samplePlay, title: '  Star\u0000 Catch  ' }, storage, t0)
  assert.ok(solo)
  assert.equal(solo.kind, 'solo')
  assert.equal(solo.title, 'Star Catch')
  assert.equal(solo.expiresAt, t0 + ACTIVE_SESSION_TTL_MS.solo)
  assert.equal(activeSessionLabel(solo.kind), 'Resume game')
  assert.deepEqual(readActiveSession(storage, t0 + 1000), solo)

  // Still valid right before expiry; expires cleanly at/after expiresAt and removes storage key.
  assert.ok(readActiveSession(storage, solo.expiresAt - 1))
  assert.equal(readActiveSession(storage, solo.expiresAt), null)
  assert.equal(storage.data.has(ACTIVE_SESSION_STORAGE_KEY), false)

  // Joined multiplayer sessions use the shorter join TTL.
  const joined = saveActiveSession({ url: sampleJoin, title: 'Star Catch' }, storage, t0)
  assert.ok(joined)
  assert.equal(joined.kind, 'join')
  assert.equal(joined.expiresAt, t0 + ACTIVE_SESSION_TTL_MS.join)
  assert.equal(activeSessionLabel(joined.kind), 'Resume multiplayer')
  assert.equal(readActiveSession(storage, t0 + ACTIVE_SESSION_TTL_MS.join), null)

  // Shared worlds use the longer world TTL.
  const world = saveActiveSession({ url: sampleWorld, title: 'Voxel World' }, storage, t0)
  assert.ok(world)
  assert.equal(world.kind, 'world')
  assert.equal(world.expiresAt, t0 + ACTIVE_SESSION_TTL_MS.world)
  assert.equal(activeSessionLabel(world.kind), 'Resume shared world')
  assert.ok(readActiveSession(storage, t0 + ACTIVE_SESSION_TTL_MS.solo + 1))

  // Hosted sessions keep the 24h TTL, preserve gameId, and never masquerade as host on a #join= URL.
  const hosted = saveActiveSession(
    { url: samplePlay, title: 'Star Catch', kind: 'host', gameId: 'game-abc-123' },
    storage,
    t0,
  )
  assert.ok(hosted)
  assert.equal(hosted.kind, 'host')
  assert.equal(hosted.gameId, 'game-abc-123')
  assert.equal(hosted.expiresAt, t0 + ACTIVE_SESSION_TTL_MS.host)
  assert.equal(activeSessionLabel(hosted.kind), 'Resume hosting')
  assert.deepEqual(readActiveSession(storage, t0 + 1000), hosted)

  const joinNotHost = saveActiveSession(
    { url: sampleJoin, title: 'Star Catch', kind: 'host', gameId: 'game-abc-123' },
    storage,
    t0,
  )
  assert.ok(joinNotHost)
  assert.equal(joinNotHost.kind, 'join')

  // Tampered far-future expiresAt is clamped to the kind TTL.
  storage.setItem(
    ACTIVE_SESSION_STORAGE_KEY,
    JSON.stringify({ ...joined, expiresAt: t0 + 365 * 24 * 60 * 60 * 1000 }),
  )
  const clamped = readActiveSession(storage, t0 + 1000)
  assert.ok(clamped)
  assert.equal(clamped.expiresAt, t0 + ACTIVE_SESSION_TTL_MS.join)
  assert.equal(readActiveSession(storage, t0 + ACTIVE_SESSION_TTL_MS.join), null)

  // Corrupt JSON and explicit clears remove the key cleanly.
  storage.setItem(ACTIVE_SESSION_STORAGE_KEY, '{not-json')
  assert.equal(readActiveSession(storage, t0), null)
  assert.equal(storage.data.has(ACTIVE_SESSION_STORAGE_KEY), false)

  saveActiveSession({ url: samplePlay, title: 'Star Catch' }, storage, t0)
  clearActiveSession(storage)
  assert.equal(storage.data.has(ACTIVE_SESSION_STORAGE_KEY), false)
})

test('preloadError recovery never reloads while a game player is active', () => {
  const storage = memoryStorage()
  const t0 = 1_700_000_000_000

  setActivePlayerRunning(true)
  assert.equal(isActivePlayerRunning(), true)
  assert.equal(shouldReloadOnPreloadError(storage, t0), false)
  assert.equal(storage.data.size, 0)

  setActivePlayerRunning(false)
  assert.equal(isActivePlayerRunning(), false)
  assert.equal(shouldReloadOnPreloadError(storage, t0), true)
  assert.equal(shouldReloadOnPreloadError(storage, t0 + 5_000), false)
  assert.equal(shouldReloadOnPreloadError(storage, t0 + 15_001), true)
})
