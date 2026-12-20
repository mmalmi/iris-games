import test from 'node:test'
import assert from 'node:assert/strict'
import { finalizeEvent, generateSecretKey, type Event } from 'nostr-tools/pure'
import { playerDirectory, playerDraft, playerFilter, mergePlayer, readPlayer, type Player } from '../src/game-players.ts'

const key = generateSecretKey()
const game = playerDirectory('a'.repeat(64), 'test-game')
const post = (name: string | null, time: number) => finalizeEvent(playerDraft(game, name, time), key)

test('public player listings are scoped to one game and contain only volunteered details', () => {
  const event = post('   Beacon Hill  ', 99)
  assert.equal(event.kind, 30078)
  assert.equal(event.content, 'Beacon Hill')
  assert.deepEqual(event.tags.map(t => t[0]), ['d','a','t','status'])
  assert.deepEqual(playerFilter(game)['#a'], ['32267:' + 'a'.repeat(64) + ':test-game'])
  assert.equal(readPlayer(game, event)?.creation, 'Beacon Hill')
  assert.equal(readPlayer(game, post('', 99))?.creation, '')
  assert.equal(readPlayer(playerDirectory('b'.repeat(64), 'test-game'), event), null)
  assert.equal(readPlayer(playerDirectory('a'.repeat(64), 'another'), event), null)
  assert.equal(readPlayer(game, {...event, content:'forged'}), null)
  assert.equal(readPlayer(game, {...event, tags:null} as unknown as Event), null)
  assert.equal(readPlayer(game, post('', 222), 100), null)
  assert.throws(() => post('x'.repeat(73), 99))
  assert.throws(() => post('Hello\u202eworld', 99))
  const extra = playerDraft(game, '', 100)
  extra.tags.push(['secret','ignored'])
  assert.equal(readPlayer(game, finalizeEvent(extra,key)), null)
})

test('public unlisting beats delayed replays and a later deliberate relist is allowed', () => {
  const players = new Map<string, Player>()
  const listed = readPlayer(game, post('First',100))!
  const changed = readPlayer(game, post('Second',100))!
  const unlisted = readPlayer(game, post(null,101))!
  for (const p of [changed, listed]) mergePlayer(players, p, null)
  assert.equal(players.get(listed.pubkey)?.id, [listed.id, changed.id].sort()[0])
  for (const p of [unlisted, changed, listed]) mergePlayer(players, p, null)
  assert.equal(players.size, 1)
  assert.equal(players.get(listed.pubkey)?.creation, null)
  mergePlayer(players, readPlayer(game, post('New',102))!,null)
  assert.equal(players.get(listed.pubkey)?.creation, 'New')
})
