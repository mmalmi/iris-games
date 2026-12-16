// Isolated, real Chromium counterpart for tests::browser_interop.
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'
import { once } from 'node:events'
import { chromium } from '@playwright/test'
import { createServer } from 'vite'
import { startLocalFipsWebSocketSeed } from '../../../e2e/fixtures/localFipsWebSocketSeed.ts'

const mode = process.argv[2]
const host = mode !== 'guest'
// A single ephemeral relay forwards encrypted presence to live subscribers.
// Fail if a world key or raw FIPS address appears in the clear.
const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 })
await once(relay, 'listening')
const localRelay = 'ws://127.0.0.1:' + relay.address().port
relay.on('connection', socket => {
  socket.on('message', data => {
    const [type, arg] = JSON.parse(data.toString())
    if (type === 'REQ') socket.sub = arg
    if (type === 'EVENT') {
      if (arg.kind !== 20078 || arg.content.startsWith('{') || arg.content.includes('#world=')) {
        throw Error('Unexpected public world event')
      }
      socket.send(JSON.stringify(['OK', arg.id, true, '']))
      for (const other of relay.clients) {
        if (other.sub) other.send(JSON.stringify(['EVENT', other.sub, arg]))
      }
    }
  })
})
const seed = await startLocalFipsWebSocketSeed()
const root = fileURLToPath(new URL('../../../', import.meta.url))
const server = await createServer({
  // Only serve the networking modules. Unknown paths must not fall through
  // to the store's HTML and Svelte entry point in this isolated test server.
  appType: 'custom', configFile: false, root, logLevel: 'error', cacheDir: '.work/native-vite',
  optimizeDeps: { entries: ['src/sandbox/world-room.ts'] },
  server: { host: '127.0.0.1', port: 0, hmr: false },
})
let browser
try {
  await server.listen()
  const origin = server.resolvedUrls.local[0]
  browser = await chromium.launch({ channel: 'chromium', headless: true })
  const page = await browser.newPage()
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error))
  await page.route('**/*', route => {
    const url = route.request().url()
    if (url === origin) return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' })
    if (!url.startsWith(origin)) return route.abort()
    return route.continue()
  })
  await page.routeWebSocket('**/*', ws => {
    const url = new URL(ws.url())
    if (url.hostname !== 'fips1.iris.to' && url.hostname !== 'temp.iris.to') return ws.close()
    const upstream = new WebSocket(url.hostname === 'temp.iris.to' ? localRelay : seed.url)
    upstream.on('error', () => void ws.close())
    upstream.on('close', () => void ws.close())
    // Node ws exposes text as a Buffer too. Preserve relay text frames
    // and binary FIPS packets when forwarding them into Chromium.
    upstream.on('message', (data, binary) => ws.send(binary ? data : data.toString()))
    ws.onMessage(data => {
      if (upstream.readyState === WebSocket.OPEN) upstream.send(data)
      else upstream.once('open', () => upstream.send(data))
    })
    ws.onClose(() => upstream.terminate())
  })
  await page.goto(origin)
  console.log(seed.url)
  console.log(localRelay)
  const invite = host ? null : (await createInterface({ input: process.stdin })[Symbol.asyncIterator]().next()).value
  const created = await page.evaluate(async ({invite, mode}) => {
    window.chats = []
    window.voices = []
    const onChat = (msg) => window.chats.push(msg)
    const onVoice = (pkt) => window.voices.push(Array.from(pkt.bytes))
    if (mode === 'mesh' || mode === 'elected') {
      const { SandboxMeshNet, SandboxElectedNet, createWorldTarget, formatWorldHash } =
        await import('/src/sandbox/world-room.ts')
      const World = mode === 'mesh' ? SandboxMeshNet : SandboxElectedNet
      const target = createWorldTarget()
      const net = window.session = new World(target, { onStatus() {}, onRoleChanged() {}, onChat, onVoice })
      const { seed } = await net.start()
      return [formatWorldHash(target), String(seed >>> 0)].join(' ')
    }

    const { SandboxNet, parseJoin, formatJoin } = await import('/src/sandbox/net.ts')
    const net = window.session = new SandboxNet(invite ? 2 : 1, { onStatus() {}, onChat, onVoice })
    if (!invite) return formatJoin(await net.host(0xfabc1234))
    const { seed } = await net.join(parseJoin(invite))
    if ((seed >>> 0) !== 0xfabc1234) throw Error('Wrong seed')
  }, {invite, mode})
  if (host) console.log(created)
  await page.waitForFunction(() => window.session.drainInbox().some(m =>
    m.kind === 0 && m.flags === 37 && m.payload.length === 2601 && m.payload.every(v => v === 72)))
  await page.evaluate(() => window.session.sendOutbox([
    { target: 65535, reliable: false, channel: 37, payload: new Uint8Array(5).fill(41) },
  ]))
  await page.waitForFunction(() =>
    window.chats.some(c => c.text === 'native-chat-ping') &&
    window.voices.some(v => v.length === 4 && v[0] === 0xf8 && v[1] === 0xaa && v[2] === 0xbb && v[3] === 0xcc))
  await page.evaluate(() => {
    window.session.sendChat('web-chat-pong', 'Browser')
    window.session.sendVoice(new Uint8Array([0xf8, 0x11, 0x22, 0x33]), 1, 1020)
  })
  // Wait for the native side to confirm delivery before stopping the test seed.
  await page.waitForFunction(() => window.session.drainInbox().some(m => m.kind === 0 && m.flags === 37 && m.payload[0] === 42))
  await page.evaluate(() => window.session.close())
  if (pageErrors.length) throw pageErrors[0]
} finally {
  await browser?.close()
  await server.close()
  await seed.close()
  for (const client of relay.clients) client.terminate()
  relay.close()
}
