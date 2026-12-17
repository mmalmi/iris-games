import assert from 'node:assert/strict'
import test from 'node:test'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { bytesToHex } from '@noble/hashes/utils.js'
import { ROLE_CLIENT, ROLE_HOST } from '../src/sandbox/abi.ts'
import {
  HOST_SESSION_STORAGE_PREFIX,
  HOST_SESSION_TTL_MS,
  MAX_STORED_HOST_SESSIONS,
  clearStoredHostSession,
  hostSessionStorageKey,
  readStoredHostSession,
  saveStoredHostSession,
} from '../src/sandbox/host-session.ts'
import { SessionPublisher } from '../src/sandbox/lobby.ts'
import { SandboxNet, TYPE_PING, wrapPacket, roomTag } from '../src/sandbox/net.ts'

function memoryStorage() {
  const data = new Map<string, string>()
  return {
    data,
    get length() {
      return data.size
    },
    key(index: number) {
      return [...data.keys()][index] ?? null
    },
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

test('host session storage validates, clamps TTL, prunes corrupt/expired/excess records, and clears cleanly', () => {
  const storage = memoryStorage()
  const t0 = 1_700_000_000_000
  const fipsSecretKey = '11'.repeat(32)
  const roomSecret = '22'.repeat(24)
  const anonPublisherSecret = bytesToHex(generateSecretKey())

  const saved = saveStoredHostSession(
    'game-1',
    {
      fipsSecretKey,
      roomSecret,
      access: 'open',
      maxPlayers: 12,
      seed: 4242,
      anonPublisherSecret,
      startedAt: 1_700_000_000,
    },
    storage,
    t0,
  )
  assert.ok(saved)
  assert.equal(saved.fipsSecretKey, fipsSecretKey)
  assert.equal(saved.roomSecret, roomSecret)
  assert.equal(saved.access, 'open')
  assert.equal(saved.maxPlayers, 12)
  assert.equal(saved.seed, 4242)
  assert.equal(saved.anonPublisherSecret, anonPublisherSecret)
  assert.equal(saved.expiresAt, t0 + HOST_SESSION_TTL_MS)
  assert.deepEqual(readStoredHostSession('game-1', storage, t0 + 1000), saved)

  // Tampered far-future expiry is clamped to HOST_SESSION_TTL_MS and pruned on expiry.
  const key = hostSessionStorageKey('game-1')!
  storage.setItem(key, JSON.stringify({ ...saved, expiresAt: t0 + 365 * 24 * 60 * 60 * 1000 }))
  const clamped = readStoredHostSession('game-1', storage, t0 + 1000)
  assert.ok(clamped)
  assert.equal(clamped.expiresAt, t0 + HOST_SESSION_TTL_MS)
  assert.equal(readStoredHostSession('game-1', storage, t0 + HOST_SESSION_TTL_MS), null)
  assert.equal(storage.data.has(key), false)

  // Rejects invalid keys, zero secret keys, malformed gameIds, and corrupt JSON.
  assert.equal(
    saveStoredHostSession(
      'bad\u0000id',
      { fipsSecretKey, roomSecret, access: 'link', maxPlayers: 4, seed: 1, startedAt: 10 },
      storage,
      t0,
    ),
    null,
  )
  assert.equal(
    saveStoredHostSession(
      'game-zero',
      { fipsSecretKey: '00'.repeat(32), roomSecret, access: 'link', maxPlayers: 4, seed: 1, startedAt: 10 },
      storage,
      t0,
    ),
    null,
  )
  storage.setItem(HOST_SESSION_STORAGE_PREFIX + 'corrupt', '{bad')
  assert.equal(readStoredHostSession('corrupt', storage, t0), null)
  assert.equal(storage.data.has(HOST_SESSION_STORAGE_PREFIX + 'corrupt'), false)

  // Bounds total stored sessions by evicting oldest records.
  for (let i = 0; i < MAX_STORED_HOST_SESSIONS + 4; i++) {
    saveStoredHostSession(
      `game-${i}`,
      { fipsSecretKey, roomSecret, access: 'link', maxPlayers: 8, seed: i, startedAt: 100 + i },
      storage,
      t0 + i * 1000,
    )
  }
  assert.equal(storage.data.size, MAX_STORED_HOST_SESSIONS)
  assert.equal(readStoredHostSession('game-0', storage, t0 + 30_000), null)
  assert.ok(readStoredHostSession(`game-${MAX_STORED_HOST_SESSIONS + 3}`, storage, t0 + 30_000))

  clearStoredHostSession(`game-${MAX_STORED_HOST_SESSIONS + 3}`, storage)
  assert.equal(readStoredHostSession(`game-${MAX_STORED_HOST_SESSIONS + 3}`, storage, t0 + 30_000), null)
})

test('SandboxNet reuses host credentials, preserves guests on soft close, and triggers onHostRestarted auto-rejoin', async () => {
  const hostAddr = 'aa'.repeat(32)
  const hostPeerFull = '02' + hostAddr
  const clientAddr = 'bb'.repeat(32)
  const fipsSecretKey = '33'.repeat(32)
  const roomSecret = '44'.repeat(24)

  const hub = new Map<string, (from: string, data: Uint8Array) => void>()
  const makeLink = (localAddr: string, peerFull?: string) => (onPacket: (from: string, data: Uint8Array) => void) => {
    hub.set(localAddr, onPacket)
    return {
      localAddr,
      peerFull: peerFull ?? '02' + localAddr,
      send(dstAddr: string, data: Uint8Array) {
        const copy = data.slice()
        queueMicrotask(() => hub.get(dstAddr)?.(localAddr, copy))
      },
      close() {
        if (hub.get(localAddr) === onPacket) hub.delete(localAddr)
      },
    }
  }

  let clientClosedReason = ''
  let hostRestartedCount = 0
  const host1 = new SandboxNet(ROLE_HOST, { onStatus() {} })
  const client1 = new SandboxNet(ROLE_CLIENT, {
    onStatus(status, detail) {
      if (status === 'closed') clientClosedReason = detail ?? ''
    },
    onHostRestarted() {
      hostRestartedCount += 1
    },
  })

  try {
    const target1 = await host1.host(9001, {
      fipsSecretKey,
      roomSecret,
      createLink: makeLink(hostAddr, hostPeerFull),
    })
    assert.deepEqual(host1.getHostCredentials(), { fipsSecretKey, roomSecret })
    assert.equal(target1.peer, hostPeerFull)
    assert.equal(target1.secret, roomSecret)

    const joined1 = await client1.join(target1, {
      createLink: makeLink(clientAddr),
    })
    assert.equal(joined1.seed, 9001)
    assert.equal(client1.isConnected, true)

    // Soft close (simulating host page reload): guest must NOT receive TYPE_LEAVE.
    host1.close({ sendLeave: false })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(client1.isConnected, true)
    assert.equal(clientClosedReason, '')

    // Host restarts with the exact same credentials and empty peer table.
    const host2 = new SandboxNet(ROLE_HOST, { onStatus() {} })
    try {
      const target2 = await host2.host(9001, {
        fipsSecretKey,
        roomSecret,
        createLink: makeLink(hostAddr, hostPeerFull),
      })
      assert.deepEqual(target2, target1)

      // Existing guest sends a ping (or game packet) to the restarted host -> receives TYPE_REJOIN.
      hub.get(hostAddr)?.(clientAddr, wrapPacket(roomTag(roomSecret), TYPE_PING))
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(hostRestartedCount, 1)
      assert.equal(client1.isConnected, false)
      assert.equal(clientClosedReason, '')

      // Guest auto-rejoins with the exact same invite target.
      let explicitClosedReason = ''
      const client2 = new SandboxNet(ROLE_CLIENT, {
        onStatus(status, detail) {
          if (status === 'closed') explicitClosedReason = detail ?? ''
        },
      })
      try {
        const joined2 = await client2.join(target1, {
          createLink: makeLink(clientAddr),
        })
        assert.equal(joined2.seed, 9001)
        assert.equal(client2.isConnected, true)

        // Explicit Stop hosting (default close) DOES send TYPE_LEAVE to guests.
        host2.close()
        await new Promise((r) => setTimeout(r, 30))
        assert.equal(client2.isConnected, false)
        assert.equal(explicitClosedReason, 'Host ended the session.')
      } finally {
        client2.close()
      }
    } finally {
      host2.close()
    }
  } finally {
    host1.close()
    client1.close()
  }
})

test('SessionPublisher preserves anonymous host pubkey when anonSecretKey is supplied and detaches cleanly', () => {
  const sk = generateSecretKey()
  const skHex = bytesToHex(sk)
  const expectedPubkey = getPublicKey(sk)
  const author = 'a'.repeat(64)
  const gameKey = `${author}/star-catch`
  const base = {
    gameKey,
    gameQuery: '?game=npub1444444444444444444444444444444444444444444444444444qw6j2v/star-catch',
    title: 'Star Catch',
    access: 'open' as const,
    maxPlayers: 8,
    peer: '02' + '1'.repeat(64),
    secret: '2'.repeat(48),
    startedAt: 1_700_000_000,
  }

  const p1 = new SessionPublisher(base, undefined, { anonSecretKey: skHex })
  const p2 = new SessionPublisher(base, undefined, { anonSecretKey: skHex })
  assert.equal(p1.hostPubkey, expectedPubkey)
  assert.equal(p2.hostPubkey, expectedPubkey)
  assert.equal(p1.anonSecretKeyHex, skHex)
  // Detaching is idempotent and does not throw or publish.
  p1.detach()
  p1.detach()
  p2.detach()
})
