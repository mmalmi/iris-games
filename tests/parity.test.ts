import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { HashTree, MemoryStore, toHex } from '@hashtree/core'
import { isListingImage } from '../src/haps-listing.ts'
import { readHapsManifest } from '../src/haps-files.ts'
import { prepare } from '../src/game-import.ts'
import { MAX_GRAPH_KEYS, MAX_GRAPH_LINKS } from '../src/sandbox/social-snapshot.ts'
import { readNetOutSlab } from '../src/sandbox/abi.ts'
import test from 'node:test'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import * as nip44 from 'nostr-tools/nip44'
import {
  PRESENCE_TTL_SEC,
  decryptPresenceEvent,
  hexToBytes,
  openFriendWrap,
} from '../src/presence.ts'
import { gameQuery, withHashParam, type SessionParamKey } from '../src/haps-address.ts'
import {
  emptyRelationship,
  LIKE_WEIGHT_DIRECT,
  LIKE_WEIGHT_DISTANT,
  LIKE_WEIGHT_FOF,
  LIKE_WEIGHT_HOP3,
  MAX_VISIBLE_FOLLOW_DISTANCE,
  MAX_DISCOVERY_LIKE_DISTANCE,
  OVERMUTE_THRESHOLD,
  PUBLIC_SOCIAL_ROOT,
} from '../src/publisher-trust.ts'
import { buildSessionEvent, rankOpenSessions, selectSessions } from '../src/sandbox/lobby.ts'
import { HOST_SESSION_TTL_MS } from '../src/sandbox/host-session.ts'
import { HOST_SILENCE_RECONNECT_MS, TYPE_REJOIN, wrapPacket } from '../src/sandbox/net.ts'
import {
  TYPE_BLOCK_REQ,
  TYPE_BLOCK_RES,
  TYPE_SYNC_HEAD,
  decodeBlockReq,
  decodeSyncHead,
  encodeBlockMiss,
  encodeBlockReq,
  encodeSyncHead,
} from '../src/sandbox/world-sync.ts'
import { decodeTreeContainer, encodeTreeContainer } from '../src/sandbox/world-tree.ts'
import {
  TYPE_CHAT,
  TYPE_CHAT_ACK,
  decodeChatAck,
  decodeChatPacket,
  encodeChatAck,
  encodeChatPacket,
} from '../src/sandbox/session-chat.ts'
import { computeRoomTag } from '@iris/calls/protocolV4'
import {
  SESSION_VOICE_PORT,
  TYPE_PEER_DIRECTORY,
  TYPE_VOICE,
  decodePeerDirectory,
  decodeVoicePacket,
  encodePeerDirectory,
  encodeVoicePacket,
} from '../src/sandbox/session-voice.ts'
import { searchAddress } from '../src/search-address.ts'
import { OFFICIAL_PUBLISHER, shelf } from '../src/shelf.ts'
import {
  DUPLICATE_TITLE_FACTOR,
  LIKE_SCORE_CAP,
  LIKE_SCORE_WEIGHT,
  PUBLISHER_DIVERSITY_DECAY,
  diversifyRankedItems,
  popularityLift,
  selectFeaturedGames,
} from '../src/store-catalog.ts'

interface ParityVectors {
  listingImages: { url: string; valid: boolean }[]
  networkOutbox: { hex: string; valid: boolean }[]
  lazyPackage: {
    manifest: string
    wasmHex: string
    assets: Record<string, string>
    deferred: { slot: number; path: string; bytes: string }[]
    gameId: string
  }
  externalAssetPackage: {
    manifest: string
    wasmHex: string
    eager: { path: string; bytes: string; url: string; rawCid: string; size: number }[]
    deferred: { slot: number; path: string; bytes: string; url: string; rawCid: string; size: number }[]
    gameId: string
  }
  constants: {
    publicSocialRoot: string
    officialPublisher: string
    officialNpub: string
    maxGraphKeys: number
    maxGraphLinks: number
    overmuteThreshold: number
    maxVisibleFollowDistance: number
    maxDiscoveryLikeDistance: number
    publisherDiversityDecay: number
    duplicateTitleFactor: number
    likeScoreWeight: number
    likeScoreCap: number
    likeWeightDirect: number
    likeWeightFof: number
    likeWeightHop3: number
    likeWeightDistant: number
  }
  validLinks: {
    input: string
    canonicalWeb: string
    path: string
    play: boolean
    pin?: string
    session?: string
  }[]
  invalidLinks: string[]
  shareInvites: {
    base: string
    key: SessionParamKey
    value: string
    expected: string
  }[]
  sessionOrder: { title: string; startedAgo: number; updatedAgo: number; inGraph: boolean; anonymous?: boolean }[]
  sessionWire: {
    gameLink: string
    gameKey: string
    gameQuery: string
    title: string
    peer: string
    secret: string
    expectedJoinUrl: string
  }
  diversity: {
    items: { id: string; author: string; title: string; score: number; endorsement?: number; updatedAt: number }[]
    expectedOrder: string[]
  }
  endorsedDiversity: {
    items: { id: string; author: string; title: string; score: number; endorsement?: number; updatedAt: number }[]
    expectedOrder: string[]
  }
  featured: {
    hot: { name: string; hero?: string }[]
    cases: { now: number; expected: string[] }[]
  }
  popularityLift: { likes: number; expected: number }[]
  sessionChat: {
    tagHex: string
    id: string
    peerId: number
    rawName: string
    expectedName: string
    rawText: string
    expectedText: string
    expectedType: number
    expectedAckType: number
  }
  sessionVoice: {
    tagHex: string
    peerId: number
    seq: number
    timestampMs: number
    opusHex: string
    expectedPacketHex: string
  }
  voiceMesh: {
    port: number
    peerDirectoryType: number
    tagHex: string
    peerId: number
    addrHex: string
    expectedPeerDirectoryHex: string
    expectedRoomTag8Hex: string
  }
  hostResume: {
    rejoinType: number
    sessionTtlMs: number
    silenceReconnectMs: number
    tagHex: string
    expectedRejoinPacketHex: string
  }
  worldSync: {
    blockReqType: number
    blockResType: number
    syncHeadType: number
    tagHex: string
    reqId: number
    hashHex: string
    expectedBlockReqHex: string
    expectedBlockMissHex: string
    rev: number
    nhash: string
    expectedSyncHeadHex: string
    expectedTreeHex: string
  }
  friendPresence: {
    aliceSk: string
    alicePk: string
    bobSk: string
    bobPk: string
    channelSk: string
    channelPk: string
    readSk: string
    epoch: number
    nowSec: number
    fipsPeer: string
    gameAuthor: string
    packageName: string
    gameName: string
    playingEvent: Event
    clearEvent: Event
    requestWrap: Event
    grantWrap: Event
  }
}

const vectors: ParityVectors = JSON.parse(
  readFileSync(new URL('./parity-vectors.json', import.meta.url), 'utf8'),
)

test('listing screenshots only accept pinned artwork', () => {
  for (const { url, valid } of vectors.listingImages) assert.equal(isListingImage(url), valid, url)
})

test('network outboxes can omit final padding but must include the complete payload', () => {
  for (const { hex, valid } of vectors.networkOutbox) {
    const bytes = Uint8Array.from(Buffer.from(hex, 'hex'))
    const decode = () => readNetOutSlab(new DataView(bytes.buffer), bytes, 0, bytes.length, bytes.length)
    if (valid) assert.doesNotThrow(decode)
    else assert.throws(decode)
  }
})

test('signed lazy game has the native ID and slot order without fetching later chapters', async () => {
  const v = vectors.lazyPackage
  const blocks = new Map<string, Uint8Array>()
  const put = (bytes: Uint8Array) => {
    const cid = createHash('sha256').update(bytes).digest('hex')
    blocks.set(cid, bytes)
    return cid
  }
  const files = new Map<string, Uint8Array>([
    ['game.json', Buffer.from(v.manifest)],
    ['game.wasm', Buffer.from(v.wasmHex, 'hex')],
  ])
  for (const [path, text] of Object.entries(v.assets)) files.set(path, Buffer.from(text))
  for (const { path, bytes } of v.deferred) files.set(path, Buffer.from(bytes))
  const entries = Array.from(files, ([path, data]) => ({
    path, size: data.length, cid: put(data), executable: false,
  }))
  const root = put(Buffer.from(JSON.stringify({ schema: 'haps.files.v1', files: entries })))
  const fetched = new Set<string>()
  const pkg = await readHapsManifest(root, async hash => {
    const key = Buffer.from(hash).toString('hex')
    fetched.add(key)
    return blocks.get(key)!
  }, new AbortController().signal)
  const { sandbox } = await prepare(pkg)
  assert.equal(sandbox.gameId, v.gameId)
  for (const { slot, path } of v.deferred) {
    assert.equal(fetched.has(entries.find(e => e.path === path)!.cid), false)
    assert.equal(sandbox.spec.lazyAssets[slot - sandbox.spec.assets.length - 1], path)
  }
  for (const { path, bytes } of v.deferred)
    assert.equal(new TextDecoder().decode(await sandbox.lazyAssets!.get(path)!.read()), bytes)
})

test('external assetSources package matches native ID, slot order, and direct Hashtree reads', async () => {
  const v = vectors.externalAssetPackage
  const catalogBlocks = new Map<string, Uint8Array>()
  const putCatalog = (bytes: Uint8Array) => {
    const cid = createHash('sha256').update(bytes).digest('hex')
    catalogBlocks.set(cid, bytes)
    return cid
  }
  const extStore = new MemoryStore()
  const extTree = new HashTree({ store: extStore, chunkSize: 2 * 1024 * 1024 })
  for (const item of [...v.eager, ...v.deferred]) {
    const { cid } = await extTree.putFile(Buffer.from(item.bytes))
    assert.equal(`${toHex(cid.hash)}:${toHex(cid.key!)}`, item.rawCid)
  }
  const manifestBytes = Buffer.from(v.manifest)
  const wasmBytes = Buffer.from(v.wasmHex, 'hex')
  const entries = [
    { path: 'game.json', size: manifestBytes.length, cid: putCatalog(manifestBytes), executable: false },
    { path: 'game.wasm', size: wasmBytes.length, cid: putCatalog(wasmBytes), executable: false },
  ]
  const root = putCatalog(Buffer.from(JSON.stringify({ schema: 'haps.files.v1', files: entries })))
  const extFetched = new Set<string>()
  const pkg = await readHapsManifest(
    root,
    async (hash) => {
      const key = toHex(hash)
      const bytes = catalogBlocks.get(key)
      assert.ok(bytes, 'catalog reader must only serve game.json and game.wasm')
      return bytes
    },
    new AbortController().signal,
    undefined,
    undefined,
    async (hash) => {
      extFetched.add(toHex(hash))
      const bytes = await extStore.get(hash)
      assert.ok(bytes, 'missing external asset block')
      return bytes
    },
  )
  const { sandbox } = await prepare(pkg)
  assert.equal(sandbox.gameId, v.gameId)
  assert.equal(extFetched.size, v.eager.length)
  for (const { path, bytes } of v.eager) {
    const blob = sandbox.assets.get(path) as Blob
    assert.equal(await blob.text(), bytes)
  }
  for (const { slot, path, rawCid, bytes } of v.deferred) {
    assert.equal(extFetched.has(rawCid.split(':')[0]), false)
    assert.equal(sandbox.spec.lazyAssets[slot - sandbox.spec.assets.length - 1], path)
    assert.equal(sandbox.lazyAssets!.get(path)!.digest, rawCid)
    assert.equal(new TextDecoder().decode(await sandbox.lazyAssets!.get(path)!.read()), bytes)
    assert.equal(new TextDecoder().decode(await sandbox.lazyAssets!.get(path)!.read(1, 4)), bytes.slice(1, 5))
  }
})

test('web constants match shared web/native parity vectors', () => {
  assert.equal(PUBLIC_SOCIAL_ROOT, vectors.constants.publicSocialRoot)
  assert.equal(shelf.author, vectors.constants.officialPublisher)
  assert.equal(OFFICIAL_PUBLISHER, vectors.constants.officialNpub)
  assert.equal(OVERMUTE_THRESHOLD, vectors.constants.overmuteThreshold)
  assert.equal(MAX_VISIBLE_FOLLOW_DISTANCE, vectors.constants.maxVisibleFollowDistance)
  assert.equal(MAX_GRAPH_KEYS, vectors.constants.maxGraphKeys)
  assert.equal(MAX_GRAPH_LINKS, vectors.constants.maxGraphLinks)
  assert.equal(MAX_DISCOVERY_LIKE_DISTANCE, vectors.constants.maxDiscoveryLikeDistance)
  assert.equal(PUBLISHER_DIVERSITY_DECAY, vectors.constants.publisherDiversityDecay)
  assert.equal(DUPLICATE_TITLE_FACTOR, vectors.constants.duplicateTitleFactor)
  assert.equal(LIKE_SCORE_WEIGHT, vectors.constants.likeScoreWeight)
  assert.equal(LIKE_SCORE_CAP, vectors.constants.likeScoreCap)
  assert.equal(LIKE_WEIGHT_DIRECT, vectors.constants.likeWeightDirect)
  assert.equal(LIKE_WEIGHT_FOF, vectors.constants.likeWeightFof)
  assert.equal(LIKE_WEIGHT_HOP3, vectors.constants.likeWeightHop3)
  assert.equal(LIKE_WEIGHT_DISTANT, vectors.constants.likeWeightDistant)
  for (const row of vectors.popularityLift) {
    assert.ok(Math.abs(popularityLift(row.likes) - row.expected) < 1e-9, `likes=${row.likes}`)
  }
})

test('web link parser and share-invite formatter match shared web/native parity vectors', () => {
  for (const row of vectors.validLinks) {
    assert.equal(searchAddress(row.input, true), row.canonicalWeb, row.input)
  }
  for (const bad of vectors.invalidLinks) {
    assert.equal(searchAddress(bad, true), undefined, bad)
  }
  for (const row of vectors.shareInvites) {
    assert.equal(withHashParam(row.base, row.key, row.value), row.expected, row.base)
  }
})

test('web open-session wire format matches shared web/native parity vectors', () => {
  const s = vectors.sessionWire
  const now = Math.floor(Date.now() / 1000)
  const sk = generateSecretKey()
  const ev = finalizeEvent(
    buildSessionEvent({
      gameKey: s.gameKey,
      gameQuery: s.gameQuery,
      title: s.title,
      access: 'open',
      players: 1,
      maxPlayers: 16,
      peer: s.peer,
      secret: s.secret,
      startedAt: now,
      nowSec: now,
    }),
    sk,
  )
  const gameTag = ev.tags.find((t) => t[0] === 'game')?.[1]
  assert.equal(gameTag, s.gameQuery)
  const parsed = selectSessions([ev], now + 1, s.gameKey)
  assert.equal(parsed.length, 1)
  assert.equal('https://games.iris.to' + parsed[0].joinUrl, s.expectedJoinUrl)
})

test('in-graph games rank first, then hosts and room start times', () => {
  const now = Math.floor(Date.now() / 1000)
  const { peer, secret } = vectors.sessionWire
  const followed = getPublicKey(generateSecretKey())
  const outside = getPublicKey(generateSecretKey())
  const events = vectors.sessionOrder.map(({ title, startedAgo, updatedAgo, inGraph, anonymous }) => {
    const author = inGraph ? followed : outside
    return finalizeEvent(
      buildSessionEvent({
        gameKey: `${author}/game`,
        gameQuery: gameQuery({ author, name: 'game' }),
        peer,
        secret,
        title,
        anonymous,
        access: 'open',
        players: 1,
        maxPlayers: 4,
        startedAt: now - startedAgo,
        nowSec: now - updatedAgo,
      }),
      generateSecretKey(),
    )
  })
  const ranked = rankOpenSessions(selectSessions(events, now), (pk) => ({
    ...emptyRelationship(pk, null, true),
    follows: pk === followed,
  }))
  assert.deepEqual(ranked.map((s) => s.title), vectors.sessionOrder.map((s) => s.title))
})

test('web publisher/title diversity ordering matches shared web/native parity vectors', () => {
  for (const vector of [vectors.diversity, vectors.endorsedDiversity]) {
    const ordered = diversifyRankedItems(
      vector.items.map((item) => ({
        item: item.id,
        author: item.author,
        title: item.title,
        score: item.score,
        endorsement: item.endorsement,
        updatedAt: item.updatedAt,
      })),
    )
    assert.deepEqual(ordered, vector.expectedOrder)
  }
})

test('featured picks keep distinct illustrated Hot titles and rotate the last slot each UTC day', () => {
  const { hot, cases } = vectors.featured
  for (const { now, expected } of cases) {
    assert.deepEqual(selectFeaturedGames(hot, now).map((g) => g.name), expected)
  }
})

test('featured fits small catalogs and caps large ones without changing the library', () => {
  const games = Array.from({ length: 40 }, (_, i) => ({ name: String(i), hero: 'art-' + i }))
  for (const n of [0, 1, 2]) {
    assert.deepEqual(selectFeaturedGames(games.slice(0, n), 86400), games.slice(0, n))
  }
  assert.deepEqual(selectFeaturedGames([{ name: 'No art' }]), [])
  assert.equal(selectFeaturedGames(games.slice(0, 14)).length, 4)
  assert.equal(selectFeaturedGames(games).length, 5)
  assert.equal(games.length, 40)
})

test('web session chat and voice wire formats match shared web/native parity vectors', () => {
  const c = vectors.sessionChat
  const chatTag = Uint8Array.from(Buffer.from(c.tagHex, 'hex'))
  const pkt = encodeChatPacket(chatTag, {
    id: c.id,
    peerId: c.peerId,
    name: c.rawName,
    text: c.rawText,
  })
  assert.ok(pkt)
  assert.equal(pkt[16], TYPE_CHAT)
  assert.equal(TYPE_CHAT, c.expectedType)
  const decoded = decodeChatPacket(pkt.subarray(17))
  assert.ok(decoded)
  assert.equal(decoded.id, c.id)
  assert.equal(decoded.peerId, c.peerId)
  assert.equal(decoded.name, c.expectedName)
  assert.equal(decoded.text, c.expectedText)
  const ack = encodeChatAck(chatTag, c.id)
  assert.ok(ack)
  assert.equal(ack[16], TYPE_CHAT_ACK)
  assert.equal(TYPE_CHAT_ACK, c.expectedAckType)
  assert.equal(decodeChatAck(ack.subarray(17)), c.id)

  const v = vectors.sessionVoice
  const voiceTag = Uint8Array.from(Buffer.from(v.tagHex, 'hex'))
  const opus = Uint8Array.from(Buffer.from(v.opusHex, 'hex'))
  const vpkt = encodeVoicePacket(voiceTag, v.peerId, v.seq, v.timestampMs, opus)
  assert.ok(vpkt)
  assert.equal(vpkt[16], TYPE_VOICE)
  assert.equal(Buffer.from(vpkt).toString('hex'), v.expectedPacketHex)
  const vdec = decodeVoicePacket(vpkt.subarray(17))
  assert.ok(vdec)
  assert.equal(vdec.peerId, v.peerId)
  assert.equal(vdec.seq, v.seq)
  assert.equal(vdec.timestampMs, v.timestampMs)
  assert.equal(Buffer.from(vdec.bytes).toString('hex'), v.opusHex)

  const m = vectors.voiceMesh
  assert.equal(SESSION_VOICE_PORT, m.port)
  assert.equal(TYPE_PEER_DIRECTORY, m.peerDirectoryType)
  const dirTag = Uint8Array.from(Buffer.from(m.tagHex, 'hex'))
  const dirPackets = encodePeerDirectory(dirTag, [{ peerId: m.peerId, addr: m.addrHex }], false)
  assert.equal(dirPackets.length, 1)
  assert.equal(Buffer.from(dirPackets[0]).toString('hex'), m.expectedPeerDirectoryHex)
  const dirDec = decodePeerDirectory(dirPackets[0].subarray(17))
  assert.ok(dirDec)
  assert.equal(dirDec.remove, false)
  assert.deepEqual(dirDec.entries, [{ peerId: m.peerId, addr: m.addrHex }])
  assert.equal(Buffer.from(computeRoomTag(m.tagHex)).toString('hex'), m.expectedRoomTag8Hex)

  const hr = vectors.hostResume
  assert.equal(TYPE_REJOIN, hr.rejoinType)
  assert.equal(HOST_SESSION_TTL_MS, hr.sessionTtlMs)
  assert.equal(HOST_SILENCE_RECONNECT_MS, hr.silenceReconnectMs)
  const hrTag = Uint8Array.from(Buffer.from(hr.tagHex, 'hex'))
  const hrPkt = wrapPacket(hrTag, TYPE_REJOIN)
  assert.equal(Buffer.from(hrPkt).toString('hex'), hr.expectedRejoinPacketHex)

  const ws = vectors.worldSync
  assert.equal(TYPE_BLOCK_REQ, ws.blockReqType)
  assert.equal(TYPE_BLOCK_RES, ws.blockResType)
  assert.equal(TYPE_SYNC_HEAD, ws.syncHeadType)
  const wsTag = Uint8Array.from(Buffer.from(ws.tagHex, 'hex'))
  const wsHash = Uint8Array.from(Buffer.from(ws.hashHex, 'hex'))
  const reqPkt = encodeBlockReq(wsTag, ws.reqId, wsHash)
  assert.equal(Buffer.from(reqPkt).toString('hex'), ws.expectedBlockReqHex)
  assert.deepEqual(decodeBlockReq(reqPkt.subarray(17)), { reqId: ws.reqId, hash: wsHash })
  const missPkt = encodeBlockMiss(wsTag, ws.reqId)
  assert.equal(Buffer.from(missPkt).toString('hex'), ws.expectedBlockMissHex)
  const headPkt = encodeSyncHead(wsTag, { rev: ws.rev, nhash: ws.nhash })
  assert.ok(headPkt)
  assert.equal(Buffer.from(headPkt).toString('hex'), ws.expectedSyncHeadHex)
  assert.deepEqual(decodeSyncHead(headPkt.subarray(17)), { rev: ws.rev, nhash: ws.nhash })
  const treeBytes = encodeTreeContainer([
    { path: 'dir/b', data: Buffer.from('xyz') },
    { path: 'a', data: Buffer.from('hi') },
  ])
  assert.equal(Buffer.from(treeBytes).toString('hex'), ws.expectedTreeHex)
  assert.equal(decodeTreeContainer(treeBytes).length, 2)
})

test('encrypted friends-only presence and NIP-59 handshake match native parity vectors', async () => {
  const fp = vectors.friendPresence
  const bobSkBytes = hexToBytes(fp.bobSk)
  const bobSigner = {
    pubkey: fp.bobPk,
    signEvent: async (draft: Parameters<typeof finalizeEvent>[0]) => finalizeEvent(draft, bobSkBytes),
    nip44: {
      encrypt: async (pk: string, pt: string) =>
        nip44.v2.encrypt(pt, nip44.v2.utils.getConversationKey(bobSkBytes, pk)),
      decrypt: async (pk: string, ct: string) =>
        nip44.v2.decrypt(ct, nip44.v2.utils.getConversationKey(bobSkBytes, pk)),
    },
  }

  const req = await openFriendWrap(bobSigner, fp.requestWrap, fp.nowSec)
  assert.ok(req)
  assert.equal(req.sender, fp.alicePk)
  assert.deepEqual(req.signal, { v: 1, app: 'iris-games', type: 'friend_request' })

  const grantWrap = await openFriendWrap(bobSigner, fp.grantWrap, fp.nowSec + 1)
  assert.ok(grantWrap)
  assert.equal(grantWrap.sender, fp.alicePk)
  assert.deepEqual(grantWrap.signal, {
    v: 1,
    app: 'iris-games',
    type: 'presence_grant',
    channelPk: fp.channelPk,
    readSk: fp.readSk,
    epoch: fp.epoch,
  })

  const grant = { pubkey: fp.alicePk, channelPk: fp.channelPk, readSk: fp.readSk, epoch: fp.epoch }
  const decoded = decryptPresenceEvent(grant, fp.playingEvent, fp.nowSec)
  assert.ok(decoded && decoded.kind === 'presence')
  assert.equal(decoded.presence.pubkey, fp.alicePk)
  assert.equal(decoded.presence.status, 'playing')
  assert.equal(decoded.presence.gameName, fp.gameName)
  assert.equal(decoded.presence.gameKey, `${fp.gameAuthor}/${fp.packageName}`)
  assert.equal(decoded.presence.fipsPeer, fp.fipsPeer)
  assert.equal(decoded.presence.expiresAt, fp.nowSec + PRESENCE_TTL_SEC)
  assert.equal(decryptPresenceEvent(grant, fp.playingEvent, fp.nowSec + PRESENCE_TTL_SEC), null)

  const cleared = decryptPresenceEvent(grant, fp.clearEvent, fp.nowSec + 10)
  assert.deepEqual(cleared, { kind: 'clear', pubkey: fp.alicePk, updatedAt: fp.nowSec + 10 })
})
