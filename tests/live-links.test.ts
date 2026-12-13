import assert from 'node:assert/strict'
import { test } from 'node:test'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { Directory } from '../src/live/directory.ts'
import { announcement, invite, mediaId, parseWatch } from '../src/live/links.ts'

const key = generateSecretKey()
const room = { host: getPublicKey(key), peer: '02' + getPublicKey(generateSecretKey()) }
const now = Math.floor(Date.now() / 1000)

test('a watch link identifies one peer and carries no server or executable settings', () => {
  const secret = 'ac'.repeat(32)
  const privateRoom = { ...room, secret }
  assert.deepEqual(parseWatch(invite(privateRoom)), privateRoom)
  assert.equal(parseWatch(invite(room) + '?relay=wss://example.test/'), undefined)
  assert.equal(parseWatch(invite(room) + '.ab'), undefined)
  assert.notEqual(mediaId(privateRoom), mediaId(room))
  assert.notEqual(mediaId(privateRoom), mediaId({ ...privateRoom, secret: 'bf'.repeat(32) }))
  assert.throws(() => announcement(privateRoom, 'game', 'https://games.iris.to', now, now, false))
})
test('directory builds same-site links, ignores forged announcements and keeps ended streams closed', () => {
  const directory = new Directory()
  function update(time: number, ended = false) {
    return finalizeEvent(announcement(room, 'Pond Hop', 'https://unrelated.invalid', now, time, ended), key)
  }
  directory.receive(JSON.parse(JSON.stringify({ ...update(now), sig: '0'.repeat(128) })))
  directory.receive(update(now - 3600))
  assert.deepEqual(directory.streams(), [])
  directory.receive(update(now))
  assert.deepEqual(
    directory.streams().map((row) => [row.title, row.link]),
    [['Pond Hop', invite(room)]],
  )
  directory.receive(update(now + 1, true))
  directory.receive(update(now))
  assert.deepEqual(directory.streams(), [])
})
