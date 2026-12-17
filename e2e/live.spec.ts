import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type BrowserContext, type Page, type WebSocketRoute } from '@playwright/test'
import { matchFilters, type Filter } from 'nostr-tools/filter'
import { verifyEvent, type Event } from 'nostr-tools/pure'
import { WebSocket } from 'ws'
import { startLocalFipsWebSocketSeed } from './fixtures/localFipsWebSocketSeed.ts'
import { makeWasmFiles } from '../tests/wasm-fixture.ts'
import { GAMES_SITE_URL } from '../src/live/links.ts'

// Disable LAN candidates so the loopback FIPS route carries the media.
test.use({
  serviceWorkers: 'block',
  launchOptions: {
    args: ['--enable-unsafe-swiftshader', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
  },
})
test.setTimeout(50000)

// A single isolated NIP-01 store for both intercepted relay URLs. Keep the
// raw requests too, to check that no link credentials escape via a filter.
class Relay {
  readonly wire: string[] = []
  readonly events = new Map<string, Event>()
  private readonly clients = new Map<WebSocketRoute, Map<string, Filter[]>>()
  accept(socket: WebSocketRoute) {
    const subscriptions = new Map<string, Filter[]>()
    this.clients.set(socket, subscriptions)
    socket.onClose(() => this.clients.delete(socket))
    socket.onMessage((raw) => {
      this.wire.push(raw.toString())
      const [op, data, ...filters] = JSON.parse(raw.toString())
      if (op === 'CLOSE') subscriptions.delete(data)
      if (op === 'REQ') {
        subscriptions.set(data, filters)
        for (const e of this.events.values())
          if (matchFilters(filters, e)) socket.send(JSON.stringify(['EVENT', data, e]))
        socket.send(JSON.stringify(['EOSE', data]))
      }
      if (op === 'EVENT') {
        const event: Event = data
        const valid = verifyEvent(event)
        socket.send(JSON.stringify(['OK', event.id, valid, valid ? '' : 'bad signature']))
        if (!valid || this.events.has(event.id)) return
        this.events.set(event.id, event)
        for (const [client, requests] of this.clients)
          for (const [id, filters] of requests)
            if (matchFilters(filters, event)) client.send(JSON.stringify(['EVENT', id, event]))
      }
    })
  }
}

// Never use connectToServer. The only network socket opened by this bridge
// targets a freshly allocated loopback port, independent of the requested URL.
async function bridge(socket: WebSocketRoute, seed: string) {
  const local = new WebSocket(seed, { perMessageDeflate: false })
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

async function isolate(context: BrowserContext, base: string, seed: string, relay: Relay) {
  expect(new URL(base).hostname).toBe('127.0.0.1')
  expect(new URL(seed).hostname).toBe('127.0.0.1')
  const sockets: string[] = []
  const blocked: string[] = []
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin === base) return route.continue()
    blocked.push(url.origin)
    return route.abort()
  })
  await context.routeWebSocket('**/*', (socket) => {
    const url = new URL(socket.url()).href
    sockets.push(url)
    if (url === 'wss://fips1.iris.to/fips') return bridge(socket, seed)
    if (url === 'wss://temp.iris.to/' || url === 'wss://relay.damus.io/') return relay.accept(socket)
    if (
      url !== 'wss://fips2.iris.to/fips' &&
      url !== 'wss://vault.iris.to/' &&
      url !== 'wss://relay.primal.net/'
    )
      blocked.push(url)
    return socket.close()
  })
  return { sockets, blocked }
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
async function expectPlayback(page: Page) {
  const canvas = page.locator('canvas[data-playing=true]')
  await expect(canvas).toBeVisible({ timeout: 20000 })
  const sample = () =>
    canvas.evaluate((element: HTMLCanvasElement) => {
      const ctx = element.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, element.width, element.height)
      const pixels = new Uint32Array(data.buffer)
      const values: number[] = []
      for (let i = 0; i < pixels.length; i += 79) values.push(pixels[i])
      return values
    })
  const initial = await sample()
  expect(new Set(initial).size).toBeGreaterThan(16)
  await expect
    .poll(async () => (await sample()).filter((value, i) => value !== initial[i]).length)
    .toBeGreaterThan(8)
}

for (const [visibility, game] of [
  ['Link only', 'Star Catch'],
  ['Public', 'Star Catch'],
]) {
  test(
    visibility + ' ' + game + ' broadcast carries gameplay, chat and reactions across two isolated contexts',
    async ({ browser, page, baseURL }) => {
      const privateStream = visibility === 'Link only'
      const failures: string[] = []
      page.on('pageerror', (error) => failures.push(error.message))
      const relay = new Relay()
      const guest = await browser.newContext({ serviceWorkers: 'block' })
      const seed = await startLocalFipsWebSocketSeed()
      const dir = mkdtempSync(join(tmpdir(), 'iris-live-wasm-'))
      try {
        const files = makeWasmFiles({ title: game, objective: 'Catch stars live.' })
        writeFileSync(join(dir, 'game.json'), files['game.json'])
        writeFileSync(join(dir, 'game.wasm'), files['game.wasm'])
        const hostNetwork = await isolate(page.context(), baseURL!, seed.url, relay)
        const viewerNetwork = await isolate(guest, baseURL!, seed.url, relay)
        // Load the local picker without starting the store's relay discovery.
        // Its background reconnects would mask sockets from the stream dialog.
        await page.goto('/#/settings')
        await expect(page.getByRole('link', { name: 'Settings' })).toHaveAttribute('aria-current', 'page')
        await page.locator('input[webkitdirectory]').setInputFiles(dir)
        await expect(page.locator('canvas[data-sandbox]')).toHaveAttribute('data-state', 'ready')
        hostNetwork.sockets.length = 0
        relay.events.clear()
        relay.wire.length = 0
        await page.keyboard.press('Shift+Tab')
        await button(page, 'Stream game').click()
        const mode = page.getByRole('radio', { name: visibility })
        if (!privateStream) await mode.check({ timeout: 4000 })
        await expect(mode).toBeChecked()
        expect(hostNetwork.sockets).toEqual([])
        await button(page, 'Go live').click()
        const field = page.getByLabel('Watch link')
        await expect(field).toHaveValue(/^http:.*#watch=/)
        const link = await field.inputValue()
        const url = new URL(link)
        expect(url.origin).toBe(baseURL)
        const [host, peer, secret] = url.hash.slice('#watch='.length).split('.')
        expect(!!secret).toBe(privateStream)
        await button(page, 'Close').click()
        await expect(page.getByTestId('overlay-live-pill')).toBeVisible()
        const viewer = await guest.newPage()
        viewer.on('pageerror', (error) => failures.push(error.message))
        if (!privateStream) {
          await viewer.goto('/?games')
          await button(viewer, 'Live streams').click()
          const entry = viewer.getByRole('link', { name: /Star Catch.*Player/ })
          await expect(entry).toHaveAttribute('href', './' + url.hash)
          await entry.click()
          await expect(viewer).toHaveURL(link)
        } else await viewer.goto(link)
        await expect(button(viewer, 'Watch stream')).toBeVisible()
        const fipsBeforeWatch = viewerNetwork.sockets.filter((u) => u.includes('/fips')).length
        const seedPeersBeforeWatch = seed.connectedPeers().length
        if (privateStream) {
          expect(viewerNetwork.sockets).toEqual([])
          expect(fipsBeforeWatch).toBe(0)
        }
        await button(viewer, 'Watch stream').click()
        await page.bringToFront()
        await expectPlayback(viewer)
        expect(viewerNetwork.sockets.filter((u) => u.includes('/fips')).length).toBeGreaterThan(fipsBeforeWatch)
        expect(seed.connectedPeers().length).toBeGreaterThanOrEqual(Math.max(2, seedPeersBeforeWatch + 1))
        await page.keyboard.press('Shift+t')
        const message = 'Greetings from Star Catch'
        const input = page.getByLabel('Stream message')
        await expect(input).toBeFocused()
        await input.fill(message)
        await input.press('Enter')
        await expect(viewer.getByText(message, { exact: true })).toBeVisible()
        const streamTime = viewer.getByRole('log', { name: 'Stream chat' }).locator('time.msg-time').first()
        await expect(streamTime).toBeVisible()
        await expect(streamTime).toHaveAttribute('datetime', /^\d{4}-\d{2}-\d{2}T/)
        await expect(streamTime).toHaveAttribute('title', /\d/)
        await expect(viewer.getByRole('log', { name: 'Stream chat' }).locator('.message').first()).toHaveAttribute(
          'title',
          /\d/,
        )
        if (process.env.CAPTURE_SHOTS && !privateStream) {
          await viewer.screenshot({ path: `${process.env.CAPTURE_SHOTS}/stream-chat-desktop.png` })
        }
        await button(viewer, 'React ❤️').click()
        await expect(button(page, 'React ❤️')).toContainText('1')
        await button(page, 'End stream').click()
        await expect(viewer.getByText('Stream ended', { exact: true })).toBeVisible()
        const events = () => [...relay.events.values()]
        if (privateStream) {
          expect(events().map((e) => e.kind)).toEqual([1059, 1059])
          const capture = relay.wire.join('\n')
          for (const hidden of [message, host, peer, secret, '❤️']) expect(capture).not.toContain(hidden)
        } else {
          const status = (state: string) =>
            events().find((e) => e.kind === 30311 && e.tags.some((t) => t[0] === 'status' && t[1] === state))
          await expect.poll(() => !!status('ended')).toBe(true)
          const live = status('live')!
          expect(live.pubkey).toBe(host)
          expect(live.tags).toContainEqual(['d', peer])
          expect(live.tags).toContainEqual(['r', `${GAMES_SITE_URL}/${new URL(link).hash}`])
          expect(status('ended')!.created_at).toBeGreaterThan(live.created_at)
          const post = events().find((e) => e.kind === 1311)!
          expect(post.content).toBe(message)
          expect(post.tags).toContainEqual(['a', '30311:' + host + ':' + peer])
          const reaction = events().find((e) => e.kind === 7)!
          expect(reaction.content).toBe('+')
          expect(reaction.tags).toContainEqual(['e', post.id])
        }
        expect([...hostNetwork.blocked, ...viewerNetwork.blocked]).toEqual([])
        expect(failures).toEqual([])
      } finally {
        rmSync(dir, { recursive: true, force: true })
        await Promise.all([guest.close(), page.close()])
        await seed.close()
      }
    },
  )
}
