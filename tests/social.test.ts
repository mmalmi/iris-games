import { strict as assert } from 'node:assert'
import { once } from 'node:events'
import { test } from 'node:test'
import { nhashEncode, sha256 } from '@hashtree/core'
import { finalizeEvent, generateSecretKey, verifyEvent } from 'nostr-tools/pure'
import { WebSocketServer } from 'ws'
import { Room, type Pose } from '../src/social.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function roomHash(channel: string) {
  return nhashEncode({ hash: await sha256(new TextEncoder().encode('iris-games/chat/v1/' + channel)) })
}

const pose: Pose = { name: 'Oak', position: [1, 23, 8], direction: [0, -1, 0], color: '#AABBCC' }
const quiet = { peer() {}, chat() {} }

test(
  'online guests on a relay see presence, chat and departure, scoped to one room',
  { timeout: 5000 },
  async (t) => {
    const nhash = await roomHash('store')
    const other = await roomHash('other')
    const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    const subs = new Map<import('ws').WebSocket, { id: string; tag: string }>()
    relay.on('connection', (ws) => {
      ws.on('message', (raw: Buffer) => {
        const frame = JSON.parse(raw.toString())
        if (frame[0] === 'REQ') {
          const [, id, filter] = frame
          subs.set(ws, { id, tag: filter?.['#x']?.[0] ?? '' })
        } else if (frame[0] === 'EVENT') {
          const ev = frame[1]
          const tag = ev?.tags?.find((x: string[]) => x[0] === 'x')?.[1] ?? ''
          for (const [client, sub] of subs) {
            if (client.readyState === client.OPEN && sub.tag === tag) {
              client.send(JSON.stringify(['EVENT', sub.id, ev]))
            }
          }
        }
      })
      ws.on('close', () => subs.delete(ws))
    })
    t.after(() => {
      for (const c of relay.clients) c.terminate()
      relay.close()
    })
    await once(relay, 'listening')
    const address = relay.address()
    assert.ok(address && typeof address !== 'string')
    const url = 'ws://127.0.0.1:' + address.port
    const seen: (Pose | null)[] = []
    const chat = deferred<string[]>()
    const gone = deferred<void>()
    const readyLocal = deferred<void>()
    const readyGuest = deferred<void>()
    const readyOutsider = deferred<void>()
    const local = new Room(
      nhash,
      {
        peer(id, p) {
          assert.equal(id, guest.id)
          seen.push(p)
          if (!p) gone.resolve()
        },
        chat: (...args) => chat.resolve(args),
        status(s) {
          if (s === 'connected') readyLocal.resolve()
        },
      },
      url,
    )
    const guest = new Room(
      nhash,
      {
        ...quiet,
        status(s) {
          if (s === 'connected') readyGuest.resolve()
        },
      },
      url,
    )
    const outsider = new Room(
      other,
      {
        ...quiet,
        status(s) {
          if (s === 'connected') readyOutsider.resolve()
        },
      },
      url,
    )
    t.after(() => {
      guest.close()
      local.close()
      outsider.close()
    })
    await Promise.all([readyLocal.promise, readyGuest.promise, readyOutsider.promise])
    outsider.update(pose)
    outsider.say('outside')
    const activePose: Pose = { ...pose, state: 'air' }
    guest.update({ ...activePose, privateField: 'do-not-leak' } as Pose)
    assert.equal(guest.say('\u202ehello'), false)
    assert.equal(guest.say('  hello  '), true)
    assert.deepEqual(await chat.promise, [guest.id, 'Oak', 'hello'])
    assert.deepEqual(seen[0], activePose)
    guest.close()
    await gone.promise
    assert.equal(seen.at(-1), null)
    assert.equal(guest.say('closed'), false)
  },
)

test('insecure external relays and embedded credentials are refused', async () => {
  const nhash = await roomHash('store')
  for (const address of ['', 'ws://relay.example', 'wss://u:p@relay.example', 'file:///']) {
    assert.throws(() => new Room(nhash, quiet, address))
  }
})

test(
  'opt-in relay publishes signed events and rejects malformed, forged and replayed packets',
  { timeout: 5000 },
  async (t) => {
    const nhash = await roomHash('store')
    const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    t.after(() => {
      for (const c of relay.clients) c.terminate()
      relay.close()
    })
    await once(relay, 'listening')
    const address = relay.address()
    assert.ok(address && typeof address !== 'string')
    const socket = once(relay, 'connection')
    const chats: string[] = []
    const arrived = deferred<void>()
    const room = new Room(
      nhash,
      {
        peer() {},
        chat(_, __, text) {
          chats.push(text)
          if (text === 'end') arrived.resolve()
        },
      },
      'ws://127.0.0.1:' + address.port,
    )
    t.after(() => room.close())
    const [server] = await socket
    const outbound = deferred<string>()
    let sub = ''
    server.on('message', (raw: Buffer) => {
      const [type, arg] = JSON.parse(raw.toString())
      if (type === 'REQ') sub = arg
      if (type === 'EVENT') outbound.resolve(raw.toString())
    })
    const wholeAvatar = { ...pose, privateSetting: 'do-not-share' }
    room.update(wholeAvatar)
    const raw = await outbound.promise
    assert.ok(sub && !raw.includes(nhash) && !raw.includes('do-not-share'))
    const [, event] = JSON.parse(raw)
    assert.ok(verifyEvent(event))
    assert.equal(event.pubkey, room.id)
    const key = generateSecretKey()
    function emit(seq: number, text: string, model = pose, fake = false) {
      const content = JSON.stringify({ seq, text, pose: model })
      const signed = finalizeEvent({ ...event, content }, key)
      if (fake) signed.content += ' '
      server.send(JSON.stringify(['EVENT', sub, signed]))
    }
    server.send('unexpected')
    emit(1, 'forged', pose, true)
    emit(2, 'invalid', { ...pose, position: [0, 0, 1e6] })
    emit(3, 'hello')
    emit(3, 'hello')
    emit(4, 'end')
    await arrived.promise
    assert.deepEqual(chats, ['hello', 'end'])
  },
)
