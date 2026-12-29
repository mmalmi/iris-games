import { once } from 'node:events'
import { expect, test, type WebSocketRoute } from '@playwright/test'
import { MemoryStore, fromHex, sha256, toHex } from '@hashtree/core'
import { TcpBlobTransport } from '@hashtree/fips-transport'
import {
  FipsNostrPubsubClient,
  FipsNostrPubsubEventSource,
  openPublicPeerFeedSource,
  type NostrEvent,
} from 'nostr-pubsub'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { WebSocket } from 'ws'
import { startLocalFipsWebSocketSeed } from './fixtures/localFipsWebSocketSeed.ts'
import { seedPublicGraphAuthors } from './fixtures/socialGraph.ts'
import { gameQuery } from '../src/haps-address.ts'
import { PUBLIC_P2P_NOSTR_KINDS } from '../src/p2p-policy.ts'
import { buildSessionEvent } from '../src/sandbox/lobby.ts'
import { catalog, json, upload } from '../tests/haps-fixture.ts'
import { makeWasmFiles } from '../tests/wasm-fixture.ts'

test.use({
  serviceWorkers: 'block',
  launchOptions: {
    args: ['--enable-unsafe-swiftshader', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
  },
})
test.setTimeout(50000)

async function bridgeFips(socket: WebSocketRoute, seedUrl: string) {
  const local = new WebSocket(seedUrl, { perMessageDeflate: false })
  local.on('error', () => void socket.close())
  local.on('close', () => void socket.close())
  local.on('message', (data) =>
    socket.send(Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)),
  )
  socket.onMessage((data) => {
    if (local.readyState === WebSocket.OPEN) local.send(data)
  })
  socket.onClose(() => local.terminate())
  await once(local, 'open')
}

test('P2P nostr-pubsub discovery & live subscribe, direct hash block sharing, and slower sharing during a game work with all relays and CDNs blocked', async ({
  page,
  baseURL,
}) => {
  const failures: string[] = []
  page.on('pageerror', (err) => failures.push(err.message))

  const seed = await startLocalFipsWebSocketSeed()
  const blobStore = new MemoryStore()
  const seedBlobTransport = new TcpBlobTransport({
    endpoint: seed.node,
    localStore: blobStore,
    timeoutMs: 4500,
  })
  const seedPubsub = new FipsNostrPubsubClient({
    node: seed.node,
    localPeerId: seed.localPeerId,
    peers: () => seed.connectedPeers(),
    allowedKinds: [...PUBLIC_P2P_NOSTR_KINDS, 37195],
    limits: { maxFiltersPerSubscription: 32, maxReplayEvents: 16, maxCachedEvents: 64, maxHops: 3 },
  }).start()
  const seedFeed = await openPublicPeerFeedSource(new FipsNostrPubsubEventSource(seedPubsub), {
    type: 'latest',
    kinds: [...PUBLIC_P2P_NOSTR_KINDS],
  })

  try {
    // Build a real wasm-v1 Haps package ("Mesh Orbit") and load every Hashtree block ONLY into the FIPS peer's store.
    const authorSk = generateSecretKey()
    const authorPk = getPublicKey(authorSk)
    await seedPublicGraphAuthors(page, [authorPk])
    const nowSec = Math.floor(Date.now() / 1000)
    const { blocks, release, put } = await catalog(
      makeWasmFiles({ title: 'Mesh Orbit', objective: 'Discovered over P2P.' }),
    )
    const releaseEvent = finalizeEvent(
      {
        kind: 30078,
        created_at: nowSec,
        tags: [['d', `haps/release/${release.package.name}/1.0.0/iris-game-v1`]],
        content: JSON.stringify(release),
      },
      authorSk,
    )
    const cid = await put(json(releaseEvent))
    const { payload, store: catalogStore } = await upload(blocks)
    // Copy every outer catalog block into the peer's TcpBlobTransport store and remember one hash for reverse serving checks.
    let sampleHashHex = ''
    let sampleBytes: Uint8Array | undefined
    for (const [hex, bytes] of (catalogStore as unknown as { data: Map<string, Uint8Array> }).data) {
      await blobStore.put(fromHex(hex), bytes)
      if (!sampleHashHex) {
        sampleHashHex = hex
        sampleBytes = bytes
      }
    }
    expect(sampleHashHex).toMatch(/^[a-f0-9]{64}$/)
    expect(sampleBytes).toBeDefined()

    const listingEvent = finalizeEvent(
      {
        kind: 32267,
        created_at: nowSec,
        tags: [
          ['d', release.package.name],
          ['name', 'Mesh Orbit'],
          ['t', 'haps'],
          ['t', 'iris-game'],
          ['haps_head', '1'],
        ],
        content: JSON.stringify({
          schema: 'haps.package-head.v1',
          payload,
          description: 'Discovered and downloaded purely over P2P.',
          card: cid,
          releases: [{ id: releaseEvent.id, cid, target: release.package.target, version: release.package.version }],
        }),
      },
      authorSk,
    )

    // Block ALL external HTTP (including cdn.iris.to and blossom.primal.net) and ALL Nostr relays.
    // ONLY bridge wss://fips1.iris.to/fips to our loopback FIPS peer!
    const httpExternal: string[] = []
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url())
      if (url.origin === baseURL) return route.continue()
      httpExternal.push(url.href)
      return route.abort()
    })
    await page.routeWebSocket('**/*', (ws) => {
      const href = new URL(ws.url()).href
      if (href === 'wss://fips1.iris.to/fips') return void bridgeFips(ws, seed.url)
      return ws.close()
    })

    // 1. Open store with all relays & Blossom CDNs down -> browser connects to FIPS peer.
    await page.goto('/?games')
    await expect.poll(() => seed.connectedPeers().length, { timeout: 15000 }).toBe(1)
    const browserPeerId = seed.connectedPeers()[0]!

    // 2. Peer publishes signed game listing (32267) + live open session (30078) over P2P nostr-pubsub.
    const sessionEvent = finalizeEvent(
      buildSessionEvent({
        gameKey: `${authorPk}/${release.package.name}`,
        gameQuery: gameQuery({ author: authorPk, name: release.package.name }),
        title: 'Mesh Orbit Live Room',
        access: 'open',
        players: 1,
        peer: seed.localPeerId,
        secret: 'd'.repeat(48),
        startedAt: nowSec,
        nowSec,
      }),
      authorSk,
    )

    // Wait briefly for browser's public feed subscription to land, then publish over P2P.
    await expect
      .poll(async () => {
        await seedFeed.publish!(listingEvent as NostrEvent, { id: 'seed', kind: 'local-index' }).catch(() => {})
        await seedFeed.publish!(sessionEvent as NostrEvent, { id: 'seed', kind: 'local-index' }).catch(() => {})
        return await page.getByRole('link', { name: 'Mesh Orbit', exact: true }).isVisible()
      }, { timeout: 15000, intervals: [250, 500, 750] })
      .toBe(true)

    // Live open session count badge updates purely over P2P nostr-pubsub!
    await expect(page.getByRole('button', { name: /Open sessions/i })).toContainText('1', { timeout: 8000 })

    // 3. Open Mesh Orbit listing and Play -> downloads every Hashtree block purely over P2P (zero Blossom CDNs).
    await page.getByRole('link', { name: 'Mesh Orbit', exact: true }).click()
    await page.getByRole('button', { name: 'Play Mesh Orbit' }).click()
    const sandbox = page.locator('canvas[data-sandbox]')
    await expect(sandbox).toHaveAttribute('data-state', 'ready', { timeout: 15000 })
    await expect(page).toHaveTitle('Mesh Orbit · Iris Games')

    // 4. Delete the sample block from the seed's store so any subsequent fetch MUST come from the browser!
    await blobStore.delete(fromHex(sampleHashHex))

    // While Mesh Orbit is in foreground, the browser still serves cached blocks, only slower.
    const duringGame = await seedBlobTransport.get(fromHex(sampleHashHex), [browserPeerId], 0, AbortSignal.timeout(5000))
    expect(duringGame && toHex(await sha256(duringGame))).toBe(sampleHashHex)
    await blobStore.delete(fromHex(sampleHashHex))

    // 5. Return to Store via SPA navigation (same live FIPS peer connection!) and close mini-player ->
    // browser is idle browsing -> serves the exact cached block by hash!
    await page.goBack()
    await expect(page.getByTestId('mini-player')).toBeVisible()
    await page.getByRole('button', { name: 'Close Mesh Orbit' }).click()
    await expect(page.getByTestId('mini-player')).toHaveCount(0)

    const afterGame = await seedBlobTransport.get(fromHex(sampleHashHex), [browserPeerId], 0, AbortSignal.timeout(5000))
    expect(afterGame).not.toBeNull()
    expect(toHex(await sha256(afterGame!))).toBe(sampleHashHex)
    expect(Buffer.from(afterGame!)).toEqual(Buffer.from(sampleBytes!))
    // Delete again from seed's store (TcpBlobTransport caches fetched blocks into localStore).
    await blobStore.delete(fromHex(sampleHashHex))

    // 6. Inspect Settings UI on desktop & mobile touch viewports: shows peer status, clears block cache, toggles P2P off cleanly.
    await page.getByRole('link', { name: 'Settings' }).first().click()
    await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible()
    const p2pSwitch = page.getByRole('switch', { name: 'P2P discovery and block sharing' })
    await expect(p2pSwitch).toBeChecked()
    await expect(page.locator('main')).toContainText(/1 peer connected/i)
    await expect(page.locator('main')).toContainText(/2 blocks shared/i)

    await expect(page.locator('main')).toContainText('of 1 GiB used')
    const sourceLink = page.getByTestId('settings-source-link')
    await expect(sourceLink).toBeVisible()
    await expect(sourceLink).toHaveAttribute(
      'href',
      'https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games',
    )
    const noticesLink = page.getByTestId('settings-notices-link')
    await expect(noticesLink).toBeVisible()
    await expect(noticesLink).toHaveAttribute('href', '/THIRD_PARTY.txt')

    // Verify narrow mobile viewport has zero horizontal overflow in Settings.
    await page.setViewportSize({ width: 375, height: 740 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)

    // Clear cache -> subsequent peer request returns null.
    await page.getByRole('button', { name: 'Clear cache' }).click()
    await expect(page.getByRole('button', { name: 'Cache cleared' })).toBeVisible()
    const afterClear = await seedBlobTransport.get(fromHex(sampleHashHex), [browserPeerId], 0, AbortSignal.timeout(3000))
    expect(afterClear).toBeNull()

    // Turn P2P off -> disconnects from FIPS peer cleanly.
    await p2pSwitch.click()
    await expect(p2pSwitch).not.toBeChecked()
    await expect(page.locator('main')).toContainText(/game servers only/i)
    await expect.poll(() => seed.connectedPeers().length, { timeout: 5000 }).toBe(0)

    // Verify no Blossom HTTP request ever succeeded (all were aborted) and zero uncaught page errors.
    expect(failures).toEqual([])
  } finally {
    seedFeed.close()
    await seedPubsub.stop()
    await seedBlobTransport.close()
    await seed.close()
  }
})
