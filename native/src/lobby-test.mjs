// Exercise the actual web Room against the native lobby on loopback.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { nhashEncode, sha256 } from '@hashtree/core'
import { WebSocketServer } from 'ws'
import { Room } from '../../src/social.ts'

const digest = await sha256(new TextEncoder().encode('iris-games/chat/v1/store'))
const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 })
await once(relay, 'listening')
const url = 'ws://127.0.0.1:' + relay.address().port
relay.on('connection', socket => {
  socket.on('message', data => {
    const [type, arg] = JSON.parse(data.toString())
    if (type === 'REQ') {
      socket.sub = arg
      if (relay.clients.size === 1) console.log(url)
    } else {
      assert.equal(type, 'EVENT')
      assert.equal(arg.kind, 21184)
      for (const other of relay.clients) {
        if (other !== socket && other.sub) other.send(JSON.stringify(['EVENT', other.sub, arg]))
      }
    }
  })
})
const room = new Room(
  nhashEncode({ hash: digest }),
  {
    peer() {},
    chat(id, name, text) {
      if (id === room.id) return
      assert.equal(name, 'Sunny Finch')
      assert.equal(text, 'Hello from native')
      assert.ok(room.say('Hello from web'))
    },
  },
  url,
)
room.update({ name: 'Player 1234', color: '#d5ff78', position: [0, 0, 0] })
