import assert from 'node:assert/strict'
import { test } from 'node:test'
import { npubEncode } from 'nostr-tools/nip19'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { Directory } from '../src/live/directory.ts'
import {
  announcement,
  broadcastTreeName,
  GAMES_SITE_URL,
  invite,
  isHashtreeBroadcast,
  mediaId,
  parseWatch,
  profileUrl,
  videoReplayUrl,
} from '../src/live/links.ts'

const key = generateSecretKey()
const room = { host: getPublicKey(key), peer: '02' + getPublicKey(generateSecretKey()) }
const uuidRoom = { host: getPublicKey(key), peer: '6dfa2dee-1c45-44bc-9ae0-e4017c328cdf' }
const now = Math.floor(Date.now() / 1000)

test('a watch link uses bech32 npub, accepts legacy hex, and carries no server settings', () => {
  const secret = 'ac'.repeat(32)
  const privateRoom = { ...room, secret }
  assert.ok(invite(uuidRoom).startsWith(`#watch=${npubEncode(uuidRoom.host)}.`))
  assert.ok(invite(privateRoom).startsWith(`#watch=${npubEncode(privateRoom.host)}.`))
  assert.deepEqual(parseWatch(invite(privateRoom)), privateRoom)
  assert.deepEqual(parseWatch(invite(uuidRoom)), uuidRoom)
  // Legacy 64-hex watch links remain decodable
  assert.deepEqual(parseWatch(`#watch=${uuidRoom.host}.${uuidRoom.peer}`), uuidRoom)
  assert.deepEqual(parseWatch(`#watch=${privateRoom.host}.${privateRoom.peer}.${secret}`), privateRoom)
  assert.equal(isHashtreeBroadcast(uuidRoom), true)
  assert.equal(isHashtreeBroadcast(room), false)
  assert.equal(isHashtreeBroadcast(privateRoom), false)
  assert.equal(broadcastTreeName(uuidRoom), `videos/live-${uuidRoom.peer}`)
  assert.equal(broadcastTreeName(privateRoom), undefined)
  assert.equal(parseWatch(invite(uuidRoom) + '.' + secret), undefined)
  assert.equal(parseWatch(invite(room) + '?relay=wss://example.test/'), undefined)
  assert.equal(parseWatch(invite(room) + '.ab'), undefined)
  assert.notEqual(mediaId(privateRoom), mediaId(room))
  assert.notEqual(mediaId(privateRoom), mediaId({ ...privateRoom, secret: 'bf'.repeat(32) }))
  assert.throws(() => announcement(privateRoom, 'game', GAMES_SITE_URL, now, now, false))
})

test('public announcements use npub links, games.iris.to game URL, and video.iris.to replay URL when saving', () => {
  const hostNpub = npubEncode(uuidRoom.host)
  const expectedWatch = `${GAMES_SITE_URL}/#watch=${hostNpub}.${uuidRoom.peer}`
  const expectedProfile = `${GAMES_SITE_URL}/#/${hostNpub}`
  const expectedGameUrl = `${GAMES_SITE_URL}/${hostNpub}/pond-hop`
  const expectedVideoReplay = `https://video.iris.to/#/${hostNpub}/${encodeURIComponent(`videos/live-${uuidRoom.peer}`)}`
  assert.equal(profileUrl(uuidRoom.host, 'http://127.0.0.1:4173'), expectedProfile)
  assert.equal(videoReplayUrl(uuidRoom), expectedVideoReplay)

  // Live-only stream (no replay saved): stays independent of video.iris.to
  const liveDraft = announcement(uuidRoom, 'Pond Hop', 'http://127.0.0.1:4173', now, now, false, {
    gatewayOrigin: GAMES_SITE_URL,
    gameUrl: expectedGameUrl,
    saveReplay: false,
    relayHints: ['wss://temp.iris.to/'],
  })
  assert.deepEqual(
    liveDraft.tags.filter((t) => t[0] === 'r'),
    [
      ['r', expectedWatch],
      ['r', expectedProfile],
      ['r', expectedGameUrl],
    ],
  )
  const summary = liveDraft.tags.find((t) => t[0] === 'summary')?.[1]
  assert.equal(summary, `Play Pond Hop: ${expectedGameUrl}\nWatch live: ${expectedWatch}`)
  assert.equal(
    liveDraft.tags.find((t) => t[0] === 'streaming')?.[1],
    `${GAMES_SITE_URL}/live/${uuidRoom.host}/${uuidRoom.peer}/index.m3u8`,
  )
  assert.equal(liveDraft.tags.find((t) => t[0] === 'recording'), undefined)
  assert.ok(!JSON.stringify(liveDraft).includes('video.iris.to'))

  // Saved stream: description mentions games.iris.to game URL and permanent npub video.iris.to URL,
  // while HLS gateway stays on games.iris.to/live/*.
  const savedLive = announcement(uuidRoom, 'Pond Hop', GAMES_SITE_URL, now, now, false, {
    gatewayOrigin: GAMES_SITE_URL,
    gameUrl: expectedGameUrl,
    saveReplay: true,
  })
  assert.equal(
    savedLive.tags.find((t) => t[0] === 'summary')?.[1],
    `Play Pond Hop: ${expectedGameUrl}\nWatch: ${expectedVideoReplay}`,
  )
  assert.equal(
    savedLive.tags.find((t) => t[0] === 'streaming')?.[1],
    `${GAMES_SITE_URL}/live/${uuidRoom.host}/${uuidRoom.peer}/index.m3u8`,
  )

  const endedLiveOnly = announcement(uuidRoom, 'Pond Hop', GAMES_SITE_URL, now, now + 10, true, {
    gatewayOrigin: GAMES_SITE_URL,
    includeRecording: false,
  })
  assert.equal(endedLiveOnly.tags.find((t) => t[0] === 'streaming'), undefined)
  assert.equal(endedLiveOnly.tags.find((t) => t[0] === 'recording'), undefined)

  const endedWithReplay = announcement(uuidRoom, 'Pond Hop', GAMES_SITE_URL, now, now + 10, true, {
    gatewayOrigin: GAMES_SITE_URL,
    gameUrl: expectedGameUrl,
    saveReplay: true,
    includeRecording: true,
  })
  assert.equal(
    endedWithReplay.tags.find((t) => t[0] === 'recording')?.[1],
    `${GAMES_SITE_URL}/live/${uuidRoom.host}/${uuidRoom.peer}/recording.m3u8`,
  )
  assert.equal(
    endedWithReplay.tags.find((t) => t[0] === 'summary')?.[1],
    `Play Pond Hop: ${expectedGameUrl}\nWatch: ${expectedVideoReplay}`,
  )
})

test('directory accepts both UUID Hashtree and legacy peer-id streams, ignores forged events, and closes ended streams', () => {
  const directory = new Directory()
  function update(target: typeof room, time: number, ended = false) {
    return finalizeEvent(
      announcement(target, 'Pond Hop', 'https://unrelated.invalid', now, time, ended, {
        gatewayOrigin: GAMES_SITE_URL,
      }),
      key,
    )
  }
  directory.receive(JSON.parse(JSON.stringify({ ...update(room, now), sig: '0'.repeat(128) })))
  directory.receive(update(room, now - 3600))
  assert.deepEqual(directory.streams(), [])
  directory.receive(update(room, now))
  directory.receive(update(uuidRoom, now + 1))
  assert.deepEqual(
    directory.streams().map((row) => [row.title, row.link]),
    [
      ['Pond Hop', invite(uuidRoom)],
      ['Pond Hop', invite(room)],
    ],
  )
  directory.receive(update(room, now + 2, true))
  directory.receive(update(uuidRoom, now + 2, true))
  directory.receive(update(uuidRoom, now + 1))
  assert.deepEqual(directory.streams(), [])
})
