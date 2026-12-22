import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MemoryStore } from '@hashtree/core'
import { npubEncode } from 'nostr-tools/nip19'
import * as nip44 from 'nostr-tools/nip44'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event, type EventTemplate } from 'nostr-tools/pure'
import {
  APP_KEY_ADMIN_CAPABILITIES,
  appKeyFacet,
  buildNostrIdentityFacetAcceptanceEvent,
  projectNostrIdentityRoster,
  signNostrIdentityRosterOp,
} from 'nostr-social-graph'
import { parseSandbox } from '../src/sandbox/spec.ts'
import type { PermissionStorage } from '../src/sandbox/permissions.ts'
import {
  ensureDeviceKeySession,
  getDeviceKeySummary,
  loadDeviceKeySession,
  refreshDeviceKeyRoster,
  resetDeviceKeyMemoryForTest,
  revokeCurrentDeviceKey,
  type DeviceKeyRelayTransport,
  type IdentityDelegationSigner,
} from '../src/sandbox/device-key.ts'
import {
  dismissDatadirSuggestion,
  findCompatibleSaveSources,
  getDatadirGrant,
  isDatadirSuggestionDismissed,
  listDatadirGrants,
  resolveEffectiveSaveBaseSlot,
  revokeDatadirGrant,
  setDatadirGrant,
} from '../src/sandbox/datadir-grants.ts'
import { HashtreeSaveStorage } from '../src/sandbox/storage.ts'
import { decodeTreeContainer, encodeTreeContainer } from '../src/sandbox/world-tree.ts'
import { WorldTreeSession } from '../src/sandbox/world-tree-session.ts'

function memoryStorage(): PermissionStorage {
  const map = new Map<string, string>()
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  }
}

class MemoryRelayTransport implements DeviceKeyRelayTransport {
  readonly events = new Map<string, Event>()

  async publish(events: readonly Event[]): Promise<void> {
    for (const ev of events) this.events.set(ev.id, ev)
  }

  async query(filter: Record<string, unknown>): Promise<Event[]> {
    const kinds = Array.isArray(filter.kinds) ? new Set(filter.kinds as number[]) : undefined
    const authors = Array.isArray(filter.authors) ? new Set(filter.authors as string[]) : undefined
    const iTags = Array.isArray(filter['#i']) ? new Set(filter['#i'] as string[]) : undefined
    const dTags = Array.isArray(filter['#d']) ? new Set(filter['#d'] as string[]) : undefined
    const out: Event[] = []
    for (const ev of this.events.values()) {
      if (kinds && !kinds.has(ev.kind)) continue
      if (authors && !authors.has(ev.pubkey)) continue
      if (iTags && !ev.tags.some((t) => t[0] === 'i' && iTags.has(t[1] ?? ''))) continue
      if (dTags && !ev.tags.some((t) => t[0] === 'd' && dTags.has(t[1] ?? ''))) continue
      out.push(ev)
    }
    return out
  }
}

function createCountingIdentitySigner() {
  const sk = generateSecretKey()
  const pubkey = getPublicKey(sk)
  let signCount = 0
  let decryptCount = 0
  const signer: IdentityDelegationSigner = {
    pubkey,
    async signEvent(draft: EventTemplate): Promise<Event> {
      signCount++
      return finalizeEvent(draft, sk)
    },
    async nip44Encrypt(recipient: string, plaintext: string): Promise<string> {
      const conv = nip44.v2.utils.getConversationKey(sk, recipient)
      return nip44.v2.encrypt(plaintext, conv)
    },
    async nip44Decrypt(sender: string, ciphertext: string): Promise<string> {
      decryptCount++
      const conv = nip44.v2.utils.getConversationKey(sk, sender)
      return nip44.v2.decrypt(ciphertext, conv)
    },
  }
  return {
    sk,
    pubkey,
    signer,
    get signCount() {
      return signCount
    },
    get decryptCount() {
      return decryptCount
    },
  }
}

describe('browser-scoped Device Key delegation and multi-device causal sync', () => {
  it('asks the main Nostr identity to sign only once per browser across multiple games and skips unrelated Iris Drive social links', async () => {
    resetDeviceKeyMemoryForTest()
    const relay = new MemoryRelayTransport()
    const browserAStorage = memoryStorage()
    const owner = createCountingIdentitySigner()

    // Seed an unrelated Iris Drive zero-authority social_profile roster linked to owner.pubkey.
    const driveAppSk = generateSecretKey()
    const driveAppPk = getPublicKey(driveAppSk)
    const driveProfileId = crypto.randomUUID()
    const driveBoot = signNostrIdentityRosterOp({
      signerSecretKey: driveAppSk,
      profileId: driveProfileId,
      createdAt: 1000,
      clientNonce: 'drive-boot',
      op: {
        op: 'add_facet',
        facet: appKeyFacet(driveAppPk, { addedAt: 1000, capabilities: APP_KEY_ADMIN_CAPABILITIES }),
      },
    })
    const driveLink = signNostrIdentityRosterOp({
      signerSecretKey: driveAppSk,
      profileId: driveProfileId,
      parents: [driveBoot.op_id],
      createdAt: 1001,
      clientNonce: 'drive-social',
      op: {
        op: 'add_facet',
        facet: { pubkey: owner.pubkey, purposes: ['social_profile'], capabilities: {}, added_at: 1001 },
      },
    })
    const driveAcc = buildNostrIdentityFacetAcceptanceEvent({
      signerSecretKey: owner.sk,
      profileId: driveProfileId,
      purposes: ['social_profile'],
      rosterOpId: driveLink.op_id,
      acceptedAt: 1002,
      clientNonce: 'drive-social:accept',
    })
    await relay.publish([JSON.parse(driveBoot.event_json) as Event, JSON.parse(driveLink.event_json) as Event, driveAcc])

    // Concurrent calls on first browser (e.g. racing save + upload) must deduplicate to ONE signature.
    const [session1, session2] = await Promise.all([
      ensureDeviceKeySession(owner.signer, {
        storage: browserAStorage,
        transport: relay,
        label: 'Chrome on macOS',
        nowSeconds: () => 2000,
      }),
      ensureDeviceKeySession(owner.signer, {
        storage: browserAStorage,
        transport: relay,
        label: 'Chrome on macOS',
        nowSeconds: () => 2000,
      }),
    ])
    assert.equal(owner.signCount, 1)
    assert.equal(owner.decryptCount, 0)
    assert.equal(session1.appKeyPubkey, session2.appKeyPubkey)
    assert.notEqual(session1.profileId, driveProfileId, 'must never hijack zero-authority Iris Drive roster')

    // Subsequent calls across different games in the same browser reuse the local AppKey with 0 prompts.
    const reloaded = await ensureDeviceKeySession(owner.signer, {
      storage: browserAStorage,
      transport: relay,
      nowSeconds: () => 2050,
    })
    assert.equal(owner.signCount, 1)
    assert.equal(reloaded.appKeyPubkey, session1.appKeyPubkey)

    const proj = projectNostrIdentityRoster(session1.profileId, session1.rosterOps)
    assert.ok(proj.active_facets[session1.appKeyPubkey])
    assert.ok(proj.active_facets[owner.pubkey]?.capabilities?.can_admin_profile)
    assert.equal(getDeviceKeySummary(owner.pubkey, browserAStorage)?.deviceCount, 1)

    // Pushing saves for two different games uses 0 main-identity signatures.
    const blossom = new MemoryStore()
    const storageA = new HashtreeSaveStorage(new MemoryStore())
    await storageA.pushWithDeviceKey('pkg:game-a', Buffer.from('save-game-a'), reloaded, {
      remote: blossom,
      transport: relay,
      storage: browserAStorage,
      title: 'Game A',
    })
    await storageA.pushWithDeviceKey('pkg:game-b', Buffer.from('save-game-b'), reloaded, {
      remote: blossom,
      transport: relay,
      storage: browserAStorage,
      title: 'Game B',
    })
    assert.equal(owner.signCount, 1)
  })

  it('enrolls a second browser, merges concurrent offline IHT1 & World Tree edits, and rejects revoked devices', async () => {
    resetDeviceKeyMemoryForTest()
    const relay = new MemoryRelayTransport()
    const blossom = new MemoryStore()
    const browserAStorage = memoryStorage()
    const browserBStorage = memoryStorage()
    const owner = createCountingIdentitySigner()

    let clock = 3000
    const now = () => ++clock

    // Browser A creates its delegated AppKey (1 signature).
    const devA = await ensureDeviceKeySession(owner.signer, {
      storage: browserAStorage,
      transport: relay,
      label: 'Laptop',
      nowSeconds: now,
    })
    assert.equal(owner.signCount, 1)

    // Browser B discovers the same roster and attaches its own AppKey (1 signature + 1 syncKey unwrap).
    const devB = await ensureDeviceKeySession(owner.signer, {
      storage: browserBStorage,
      transport: relay,
      label: 'Phone',
      nowSeconds: now,
    })
    assert.equal(owner.signCount, 2)
    assert.equal(devB.profileId, devA.profileId)
    assert.notEqual(devB.appKeyPubkey, devA.appKeyPubkey)
    assert.equal(devB.syncKeyHex, devA.syncKeyHex)

    // --- Test 1: Concurrent offline IHT1 edits on Laptop & Phone merge without losing either planet ---
    const storeA = new HashtreeSaveStorage(new MemoryStore())
    const storeB = new HashtreeSaveStorage(new MemoryStore())
    const slotIht = 'pkg:npub1test/iris-worlds'

    const snapA = encodeTreeContainer([
      { path: 'planets/0/cabin', data: Buffer.from('laptop-cabin') },
      { path: 'shared/base', data: Buffer.from('same-base') },
    ])
    const snapB = encodeTreeContainer([
      { path: 'planets/1/lighthouse', data: Buffer.from('phone-lighthouse') },
      { path: 'shared/base', data: Buffer.from('same-base') },
    ])

    await storeA.pushWithDeviceKey(slotIht, snapA, devA, {
      remote: blossom,
      transport: relay,
      storage: browserAStorage,
    })
    await storeB.pushWithDeviceKey(slotIht, snapB, devB, {
      remote: blossom,
      transport: relay,
      storage: browserBStorage,
    })
    assert.equal(owner.signCount, 2, 'cloud pushes must never prompt main identity')

    const pulledIht = await storeB.pullWithDeviceKey(slotIht, devB, AbortSignal.timeout(5000), {
      remote: blossom,
      transport: relay,
      storage: browserBStorage,
    })
    assert.ok(pulledIht)
    assert.equal(pulledIht.mergedDevices, 2)
    const entries = decodeTreeContainer(pulledIht.bytes)
    assert.deepEqual(
      entries.map((e) => [e.path, Buffer.from(e.data).toString()]),
      [
        ['planets/0/cabin', 'laptop-cabin'],
        ['planets/1/lighthouse', 'phone-lighthouse'],
        ['shared/base', 'same-base'],
      ],
    )
    await pulledIht.commit()

    // --- Test 2: Concurrent offline scalable WorldTreeSession edits merge by path ---
    const slotWt = 'pkg:npub1test/iris-worlds-tree'
    const wtA = new WorldTreeSession(storeA.local)
    await wtA.writeChunk('systems/alpha/manifest.bin', 0, 10, Buffer.from('alpha-data'))
    await storeA.pushWorldTreeWithDeviceKey(slotWt, wtA, Buffer.from('core-a'), devA, {
      remote: blossom,
      transport: relay,
      storage: browserAStorage,
    })

    const wtB = new WorldTreeSession(storeB.local)
    await wtB.writeChunk('systems/beta/manifest.bin', 0, 9, Buffer.from('beta-data'))
    await storeB.pushWorldTreeWithDeviceKey(slotWt, wtB, Buffer.from('core-b'), devB, {
      remote: blossom,
      transport: relay,
      storage: browserBStorage,
    })

    const pulledWt = await storeA.pullWithDeviceKey(slotWt, devA, AbortSignal.timeout(5000), {
      remote: blossom,
      transport: relay,
      storage: browserAStorage,
    })
    assert.ok(pulledWt)
    assert.equal(pulledWt.worldTree, true)
    assert.equal(pulledWt.mergedDevices, 2)
    await pulledWt.commit()

    const mergedTree = new WorldTreeSession(storeA.local)
    await mergedTree.attachRoot(pulledWt.cid, blossom)
    const alpha = await mergedTree.read('systems/alpha/manifest.bin', 0, 100)
    const beta = await mergedTree.read('systems/beta/manifest.bin', 0, 100)
    assert.equal(Buffer.from(alpha!.data).toString(), 'alpha-data')
    assert.equal(Buffer.from(beta!.data).toString(), 'beta-data')

    // --- Test 3: Revoking Browser A requires 0 identity prompts and excludes its future writes ---
    const revoked = await revokeCurrentDeviceKey(owner.pubkey, {
      storage: browserAStorage,
      transport: relay,
      nowSeconds: now,
    })
    assert.equal(revoked, true)
    assert.equal(owner.signCount, 2, 'self-retiring a browser key requires 0 main-identity prompts')
    assert.equal(loadDeviceKeySession(owner.pubkey, browserAStorage), null)

    // Browser B refreshes its roster and confirms Browser A is no longer authorized.
    const refreshedB = await refreshDeviceKeyRoster(devB, {
      storage: browserBStorage,
      transport: relay,
    })
    assert.equal(refreshedB.revoked, false)
    assert.ok(!refreshedB.activeAppKeys.includes(devA.appKeyPubkey))
    assert.ok(refreshedB.activeAppKeys.includes(devB.appKeyPubkey))

    // Even if a stolen Browser A secret tries pushing a newer save, Browser B ignores it.
    const slotRevoke = 'pkg:npub1test/revoked-check'
    await storeB.pushWithDeviceKey(slotRevoke, Buffer.from('trusted-b'), devB, {
      remote: blossom,
      transport: relay,
      storage: browserBStorage,
    })
    await storeA.pushWithDeviceKey(slotRevoke, Buffer.from('rogue-a'), devA, {
      remote: blossom,
      transport: relay,
      storage: browserAStorage,
    })
    const pulledAfterRevoke = await storeB.pullWithDeviceKey(slotRevoke, devB, AbortSignal.timeout(5000), {
      remote: blossom,
      transport: relay,
      storage: browserBStorage,
    })
    assert.ok(pulledAfterRevoke)
    assert.equal(Buffer.from(pulledAfterRevoke.bytes).toString(), 'trusted-b')
  })
})

describe('cross-fork saveFormat validation, Allow grants, and zero-copy Hashtree branching', () => {
  it('validates optional advisory saveFormat identically to native manifest rules', () => {
    const ok = parseSandbox(
      JSON.stringify({
        engine: 'wasm-v1',
        title: 'Iris Worlds Fork',
        objective: 'Explore worlds.',
        saveFormat: 'iris-worlds/v1',
      }),
    )
    assert.equal(ok.saveFormat, 'iris-worlds/v1')

    for (const bad of ['', 'UPPER/v1', '../escape', 'iris-worlds//v1', 'iris-worlds/', 'iris-worlds.', 'a'.repeat(65)]) {
      assert.throws(
        () =>
          parseSandbox(
            JSON.stringify({
              engine: 'wasm-v1',
              title: 'Bad',
              objective: 'Bad format.',
              saveFormat: bad,
            }),
          ),
        `expected invalid saveFormat to fail: ${bad}`,
      )
    }
  })

  it('isolates forks by default, supports zero-copy Hashtree copy, and creates a rollback pin before sharing live saves', async () => {
    const prefs = memoryStorage()
    const blockStore = new MemoryStore()
    const saves = new HashtreeSaveStorage(blockStore)
    const viewer = '11'.repeat(32)
    const upstreamAuthor = npubEncode('aa'.repeat(32))
    const forkAuthor = npubEncode('bb'.repeat(32))
    const upstreamSlot = `pkg:${upstreamAuthor}/iris-worlds`
    const forkSlot = `pkg:${forkAuthor}/iris-worlds-hardcore`
    const otherSlot = `pkg:${upstreamAuthor}/star-catch`

    // Save an upstream world with saveFormat + an unrelated game save.
    const originalBytes = Buffer.from('upstream-planet-progress-v1')
    await saves.save(upstreamSlot, originalBytes, viewer, {
      title: 'Iris Worlds',
      saveFormat: 'iris-worlds/v1',
    })
    await saves.save(otherSlot, Buffer.from('star-catch-score'), viewer, {
      title: 'Star Catch',
      saveFormat: 'star-catch/v1',
    })

    // By default, fork stays strictly isolated in its own slot.
    assert.equal(resolveEffectiveSaveBaseSlot(forkSlot, forkSlot, prefs, viewer), forkSlot)
    assert.equal(getDatadirGrant(forkSlot, prefs, viewer), null)

    // Discovery prioritizes matching saveFormat and excludes self, pins, and non-solo slots.
    const localList = await saves.listLocal(viewer)
    const sources = findCompatibleSaveSources(localList, forkSlot, 'iris-worlds/v1')
    assert.equal(sources.length, 2)
    assert.equal(sources[0]!.slot, upstreamSlot)
    assert.equal(sources[0]!.formatMatch, true)
    assert.equal(sources[1]!.slot, otherSlot)
    assert.equal(sources[1]!.formatMatch, false)

    // Zero-copy Hashtree branch duplicates 0 content blocks and keeps both slots independent!
    const blocksBeforeClone = blockStore.keys().length
    const cloned = await saves.cloneLocalSlot(upstreamSlot, forkSlot, viewer, {
      title: 'Iris Worlds Hardcore',
      saveFormat: 'iris-worlds/v1',
    })
    assert.equal(blockStore.keys().length, blocksBeforeClone, 'cloneLocalSlot must reuse exact Hashtree blocks')
    const forkLoaded = await saves.loadLocal(forkSlot, viewer)
    assert.equal(Buffer.from(forkLoaded!.bytes).toString(), 'upstream-planet-progress-v1')
    assert.equal(forkLoaded!.nhash, cloned.nhash)

    // Overwriting fork's copy leaves upstream untouched and retains upstream blocks.
    await saves.save(forkSlot, Buffer.from('fork-modified-copy'), viewer, {
      title: 'Iris Worlds Hardcore',
      saveFormat: 'iris-worlds/v1',
    })
    const upstreamStillIntact = await saves.loadLocal(upstreamSlot, viewer)
    assert.equal(Buffer.from(upstreamStillIntact!.bytes).toString(), 'upstream-planet-progress-v1')

    // Explicit Allow grant: pin rollback backup first, then link fork -> upstream live saves.
    const backup = await saves.pinLocalSlot(upstreamSlot, viewer, { title: 'Iris Worlds' })
    assert.ok(backup)
    setDatadirGrant(
      {
        gameScopeId: forkSlot,
        gameTitle: 'Iris Worlds Hardcore',
        targetSlot: upstreamSlot,
        targetTitle: 'Iris Worlds',
        saveFormat: 'iris-worlds/v1',
        rollbackPinKey: backup.pinKey,
        rollbackNhash: backup.nhash,
      },
      prefs,
      viewer,
    )
    assert.equal(resolveEffectiveSaveBaseSlot(forkSlot, forkSlot, prefs, viewer), upstreamSlot)
    assert.equal(listDatadirGrants(prefs, viewer).length, 1)

    // Even if fork overwrites the shared slot, the automatic rollback pin still restores the original!
    const effective = resolveEffectiveSaveBaseSlot(forkSlot, forkSlot, prefs, viewer)
    await saves.save(effective, Buffer.from('fork-shared-write'), viewer, { title: 'Iris Worlds' })
    const pinnedAfterWrite = (await saves.listLocal(viewer)).find((s) => s.root.pinOf === upstreamSlot)
    assert.ok(pinnedAfterWrite)
    const pinData = await saves.loadLocal(pinnedAfterWrite.slot, viewer)
    assert.equal(Buffer.from(pinData!.bytes).toString(), 'upstream-planet-progress-v1')

    // Revoking immediately restores isolation; dismissing suppresses repeat suggestions.
    assert.equal(revokeDatadirGrant(forkSlot, prefs, viewer), true)
    assert.equal(resolveEffectiveSaveBaseSlot(forkSlot, forkSlot, prefs, viewer), forkSlot)
    dismissDatadirSuggestion(forkSlot, upstreamSlot, prefs, viewer)
    assert.equal(isDatadirSuggestionDismissed(forkSlot, upstreamSlot, prefs, viewer), true)
  })

  it('reconciles private World Tree saves across two browsers that enrolled offline independently', async () => {
    resetDeviceKeyMemoryForTest()
    const owner = createCountingIdentitySigner()
    const sharedRemote = new MemoryStore()
    const relayA = new MemoryRelayTransport()
    const relayB = new MemoryRelayTransport()
    const storageA = memoryStorage()
    const storageB = memoryStorage()

    // Browser A and Browser B enroll completely offline without seeing each other's rosters!
    const devA = await ensureDeviceKeySession(owner.signer, { storage: storageA, transport: relayA, label: 'Browser A' })
    resetDeviceKeyMemoryForTest()
    const devB = await ensureDeviceKeySession(owner.signer, { storage: storageB, transport: relayB, label: 'Browser B' })
    assert.notEqual(devA.profileId, devB.profileId)

    // Each browser writes a different private solar system file into the same slot.
    const slot = 'iris-worlds/slot-offline-reconcile'
    const savesA = new HashtreeSaveStorage(new MemoryStore())
    const treeA = new WorldTreeSession(savesA.local)
    const sysABytes = new TextEncoder().encode('PRIVATE_SYSTEM_FROM_BROWSER_A')
    await treeA.writeChunk('private/systems/sys-a.iwld', 0, sysABytes.byteLength, sysABytes)
    await savesA.pushWorldTreeWithDeviceKey(slot, treeA, new Uint8Array([1, 2, 3]), devA, {
      remote: sharedRemote,
      transport: relayA,
      storage: storageA,
    })

    const savesB = new HashtreeSaveStorage(new MemoryStore())
    const treeB = new WorldTreeSession(savesB.local)
    const sysBBytes = new TextEncoder().encode('PRIVATE_SYSTEM_FROM_BROWSER_B')
    await treeB.writeChunk('private/systems/sys-b.iwld', 0, sysBBytes.byteLength, sysBBytes)
    await savesB.pushWorldTreeWithDeviceKey(slot, treeB, new Uint8Array([4, 5, 6]), devB, {
      remote: sharedRemote,
      transport: relayB,
      storage: storageB,
    })

    // Later both relays / P2P gossip sync all events together.
    const unifiedRelay = new MemoryRelayTransport()
    await unifiedRelay.publish([...relayA.events.values(), ...relayB.events.values()])

    // Browser B pulls and merges BOTH private solar systems seamlessly!
    const pulled = await savesB.pullWithDeviceKey(slot, devB, AbortSignal.timeout(5000), {
      remote: sharedRemote,
      transport: unifiedRelay,
      storage: storageB,
      legacySigner: {
        pubkey: owner.pubkey,
        signEvent: owner.signer.signEvent,
        nip44Encrypt: owner.signer.nip44Encrypt!,
        nip44Decrypt: owner.signer.nip44Decrypt!,
      },
    })
    assert.ok(pulled)
    assert.equal(pulled.mergedDevices, 2)
    await pulled.commit()

    const mergedTree = new WorldTreeSession(savesB.local)
    await mergedTree.attachRoot(pulled.cid, sharedRemote)
    const list = await mergedTree.list('private/systems', 0, 10)
    assert.deepEqual(
      list.entries.map((e) => e.path),
      ['private/systems/sys-a.iwld', 'private/systems/sys-b.iwld'],
    )
    const readA = await mergedTree.read('private/systems/sys-a.iwld', 0, 1024)
    assert.equal(new TextDecoder().decode(readA!.data), 'PRIVATE_SYSTEM_FROM_BROWSER_A')
  })
})
