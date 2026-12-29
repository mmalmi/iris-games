import assert from 'node:assert/strict'
import test from 'node:test'
import { sha256, type Hash } from '@hashtree/core'
import type { FipsServiceContext } from '@fips/tcp'
import { BoundedBlockStore } from '../src/block-cache.ts'
import { VoicePriorityScheduler, type RawLink } from '../src/sandbox/net.ts'
import { SessionFiles, SharePace, attachSessionFiles } from '../src/sandbox/session-files.ts'
import { p2pActivity } from '../src/p2p-policy.ts'

const GAME_PORT = 39514
const never = new AbortController().signal

function block(size: number, seed = 1): Uint8Array {
  const out = new Uint8Array(size)
  let x = seed
  for (let i = 0; i < size; i++) out[i] = x = (x * 1103515245 + 12345) & 0x7f
  return out
}

interface Line {
  /** Bytes per second this player can send. */
  bytesPerSec?: number
  direct?: (addr: string) => boolean
}

/** Players on simulated lines: each packet waits behind all that its sender has sent before. */
class Network {
  readonly ports = new Map<string, (context: FipsServiceContext) => unknown>()
  readonly sent: Array<{ from: string; to: string; port: number; size: number }> = []
  /** How long each game packet waits for the packets before it, in ms. */
  readonly waits: number[] = []

  link(addr: string, line: Line = {}): RawLink & { sendGame(to: string): void } {
    let free = 0
    const scheduler = new VoicePriorityScheduler(async (dst, port, data) => {
      const to = dst.slice(-64)
      this.sent.push({ from: addr, to, port, size: data.byteLength })
      const now = performance.now()
      free = Math.max(free, now) + (line.bytesPerSec ? (data.byteLength / line.bytesPerSec) * 1000 : 0)
      // The wait in the line itself, so that a busy computer does not count.
      if (port === GAME_PORT) this.waits.push(free - now)
      const copy = data.slice()
      setTimeout(
        () => {
          void this.ports.get(`${to}:${port}`)?.({
            src: `02${addr}`,
            peerId: addr,
            srcPort: port,
            dstPort: port,
            payload: copy,
          } as unknown as FipsServiceContext)
        },
        free - now + 5,
      )
    })
    const register = (port: number, handler: (context: FipsServiceContext) => unknown) => {
      this.ports.set(`${addr}:${port}`, handler)
      return () => void this.ports.delete(`${addr}:${port}`)
    }
    return {
      localAddr: addr,
      isDirect: line.direct ?? (() => true),
      registerPort: (port, handler) => register(port, ({ peerId, payload }) => handler(peerId!, payload)),
      sendPort: (to, port, data) => scheduler.sendGame(`02${to}`, port, data),
      files: {
        endpoint: {
          registerService: (port, handler) => register(port, handler),
          sendDatagram: ({ dst, dstPort, payload }) => scheduler.sendFile(dst, dstPort, payload),
        },
        fullAddr: (to) => `02${to}`,
        pressure: () => scheduler.pressure(),
      },
      sendGame: (to) => void scheduler.sendGame(`02${to}`, GAME_PORT, new Uint8Array(200)),
      send() {},
      close() {},
    }
  }

  fileBytes(from: string, to: string): number {
    return this.sent
      .filter((p) => p.port === 39018 && p.from === from && p.to === to)
      .reduce((sum, p) => sum + p.size, 0)
  }
}

const cacheOf = () => new BoundedBlockStore({ useIndexedDb: false, maxRamBytes: 16 * 1024 * 1024, maxIdbBytes: 0 })
const [host, ann, bob, eve] = ['a', 'b', 'c', 'e'].map((c) => c.repeat(64))

test('players of one game get a file from each other without any server, also through the host', async () => {
  const net = new Network()
  const song = block(300_000)
  const hash = (await sha256(song)) as Hash
  const caches = { host: cacheOf(), ann: cacheOf(), bob: cacheOf(), eve: cacheOf() }
  await caches.ann.put(hash, song)

  const onlyHost = { direct: (addr: string) => addr === host }
  const players = [
    new SessionFiles(net.link(host), { members: () => [ann, bob], cache: caches.host }),
    new SessionFiles(net.link(ann, onlyHost), { members: () => [host, bob], hub: () => host, cache: caches.ann }),
    new SessionFiles(net.link(bob, onlyHost), { members: () => [host, ann], hub: () => host, cache: caches.bob }),
    // Knows the address, but is not in the game.
    new SessionFiles(net.link(eve), { members: () => [host, ann], cache: caches.eve }),
  ]
  try {
    await new Promise((r) => setTimeout(r, 300))
    // Bob is linked to the host only. The host gets the file from Ann and keeps it for the next player.
    assert.deepEqual(await players[2]!.fetch(hash, never), song)
    assert.ok(net.fileBytes(ann, host) >= song.length && net.fileBytes(host, bob) >= song.length)
    assert.equal(net.fileBytes(ann, bob), 0)
    assert.equal(await caches.host.has(hash), true)

    // Nobody has it: an answer, not a timeout.
    const missing = (await sha256(block(10, 9))) as Hash
    const started = performance.now()
    assert.equal(await players[2]!.fetch(missing, never), null)
    assert.ok(performance.now() - started < 2_000)

    // Outsiders get nothing.
    assert.equal(await players[3]!.fetch(hash, never), null)
    assert.ok(net.fileBytes(host, eve) < 2_000)

    // The setting stops both giving and getting.
    p2pActivity.setEnabled(false)
    assert.equal(await players[2]!.fetch(hash, never), null)
  } finally {
    p2pActivity.setEnabled(true)
    for (const p of players) p.close()
  }
})

test('files leave the line to the game: its packets stay quick on a slow connection', async () => {
  const net = new Network()
  const song = block(700_000)
  const hash = (await sha256(song)) as Hash
  const cache = cacheOf()
  await cache.put(hash, song)
  // 2 Mbit/s up, far less than the limit for players.
  const slow = net.link(ann, { bytesPerSec: 250_000 })
  const giving = new SessionFiles(slow, { members: () => [host], cache })
  const getting = new SessionFiles(net.link(host), { members: () => [ann], cache: cacheOf() })
  const game = setInterval(() => slow.sendGame(host), 33)
  try {
    await new Promise((r) => setTimeout(r, 300))
    net.waits.length = 0
    const started = performance.now()
    assert.deepEqual(await getting.fetch(hash, never), song)
    const seconds = (performance.now() - started) / 1000
    const sorted = [...net.waits].sort((a, b) => a - b)
    const typical = sorted[sorted.length >> 1]!
    const late = sorted[Math.floor(sorted.length * 0.95)]!
    console.log(`700 kB in ${seconds.toFixed(1)} s, game packets: half within ${typical.toFixed(0)} ms, 95 % within ${late.toFixed(0)} ms`)
    assert.ok(seconds < 20, `the file took ${seconds} s`)
    // Without holding back, half of them take about a second.
    assert.ok(typical < 150, `typical delay ${typical} ms`)
    assert.ok(late < 400, `late packets ${late} ms`)
  } finally {
    clearInterval(game)
    giving.close()
    getting.close()
  }
})

test('file packets wait for game and voice packets', async () => {
  const order: string[] = []
  const release: Array<() => void> = []
  const scheduler = new VoicePriorityScheduler(async (dst) => {
    order.push(dst)
    await new Promise<void>((r) => release.push(r))
  })
  const step = async () => {
    release.shift()?.()
    await new Promise((r) => setTimeout(r, 5))
  }
  void scheduler.sendGame('game', 1, new Uint8Array(1))
  void scheduler.sendFile('file', 3, new Uint8Array(1))
  void scheduler.sendVoice('voice', 2, new Uint8Array(1))
  await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(order, ['game'])
  await step()
  assert.deepEqual(order, ['game', 'voice'])
  await step()
  assert.deepEqual(order, ['game', 'voice', 'file'])
  // A game packet does not wait for a file.
  void scheduler.sendGame('game', 1, new Uint8Array(1))
  assert.equal(order.at(-1), 'game')
  scheduler.close()
})

test('the share of the limit falls when packets get slower and recovers after', () => {
  const pace = new SharePace()
  let now = 0
  const see = (ms: number) => pace.observe(ms, (now += 250))
  for (let i = 0; i < 4; i++) see(40)
  assert.equal(pace.share, 1)
  pace.begin()
  assert.equal(pace.share, 1 / 8)
  see(45)
  assert.ok(pace.share > 1 / 8)
  for (let i = 0; i < 8; i++) see(300)
  assert.equal(pace.share, 1 / 16)
  // Lost packets count as slow, and never as usual.
  see(Infinity)
  assert.equal(pace.share, 1 / 16)
  for (let i = 0; i < 20; i++) see(50)
  assert.equal(pace.share, 1)
})

test('links that carry only game packets share no files', () => {
  assert.equal(attachSessionFiles({ localAddr: host, send() {}, close() {} }, { members: () => [] }), undefined)
})
