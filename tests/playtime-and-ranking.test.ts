import assert from 'node:assert/strict'
import test from 'node:test'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import {
  IDLE_TIMEOUT_MS,
  SESSION_GAP_SECONDS,
  clearAllPlaytime,
  clearGamePlaytime,
  createActiveClock,
  formatDuration,
  formatLastPlayed,
  formatMouseSensitivity,
  formatPlaytime,
  isPersonalizationEnabled,
  isPlaytimeTrackingEnabled,
  isPresenceEnabled,
  isShowPlayingEnabled,
  listPlayedGames,
  readGamesSettings,
  readViewerHistory,
  recordGameAction,
  recordGamePlaytime,
  recordGameSearch,
  resetTasteHistory,
  sanitizeMouseSensitivity,
  summarizePlaytime,
  writeGamesSettings,
  type HistoryStorage,
} from '../src/playtime.ts'
import { listingPath, listingQuery, parseListingAddress } from '../src/haps-address.ts'
import { GAMES_ORIGIN, PRESENCE_KIND, buildPresenceEvent, parsePresenceEvents } from '../src/presence.ts'
import {
  GAME_LINEAR_FEATURE_COUNT,
  scoreGameLinear,
  trainGameLinearModel,
  type RankableGame,
} from '../src/game-linear.ts'
import { sortStoreGames, type StoreGame } from '../src/store-catalog.ts'
import type { PublisherRelationship } from '../src/publisher-trust.ts'

function memoryStorage(): HistoryStorage {
  const data = new Map<string, string>()
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value)
    },
    removeItem: (key) => {
      data.delete(key)
    },
  }
}

function makeRel(overrides: Partial<PublisherRelationship> = {}): PublisherRelationship {
  return {
    self: false,
    isRoot: false,
    follows: false,
    muted: false,
    distance: null,
    friendsCount: 0,
    overmuted: false,
    publicGraph: false,
    ...overrides,
  }
}

function makePubkey(): string {
  return getPublicKey(generateSecretKey())
}

test('active playtime clock ignores AFK idle time, hidden tabs, blur and paused menus', () => {
  let clockMs = 10_000
  const clock = createActiveClock({ nowMs: () => clockMs, idleTimeoutMs: IDLE_TIMEOUT_MS })

  // Active play for 25s with periodic input.
  clockMs += 15_000
  clock.recordInput()
  clockMs += 10_000
  assert.equal(clock.drainActiveMs(), 25_000)

  // Player walks away for 3 hours with tab left open: only the remaining 50s of the 60s grace tail counts.
  clockMs += 3 * 3_600_000
  assert.equal(clock.isActive(), false)
  assert.equal(clock.drainActiveMs(), IDLE_TIMEOUT_MS - 10_000)
  // Staying idle adds 0 more ms.
  clockMs += 600_000
  assert.equal(clock.drainActiveMs(), 0)

  // Player returns and presses a key, plays 20s, then pauses for 5 minutes.
  clock.recordInput()
  clockMs += 20_000
  clock.setPaused(true)
  clockMs += 300_000
  assert.equal(clock.drainActiveMs(), 20_000)

  // Unpause, play 10s, hide tab for 10 minutes, then blur.
  clock.setPaused(false)
  clockMs += 10_000
  clock.setVisible(false)
  clockMs += 600_000
  assert.equal(clock.drainActiveMs(), 10_000)

  clock.setVisible(true)
  clockMs += 12_000
  clock.setFocused(false)
  clockMs += 120_000
  assert.equal(clock.drainActiveMs(), 12_000)
})

test('local history tracks playtime, sessions, actions, formatting and taste reset without losing hours', () => {
  const storage = memoryStorage()
  const author = makePubkey()
  const viewer = makePubkey()
  const meta = {
    key: `${author}/voxel-craft`,
    author,
    name: 'Voxel Craft',
    genre: 'Sandbox',
    mode: 'Multiplayer',
    description: 'Build floating islands with friends.',
  }

  const t0 = 1_750_000_000
  recordGamePlaytime(viewer, meta, 420, true, t0, storage)
  // Another flush 30s later is the same session.
  recordGamePlaytime(viewer, meta, 180, true, t0 + 30, storage)
  // Returning after SESSION_GAP_SECONDS increments sessions.
  recordGamePlaytime(viewer, meta, 3000, true, t0 + SESSION_GAP_SECONDS + 100, storage)

  const bucket = readViewerHistory(viewer, storage)
  assert.equal(bucket.games[meta.key].playSeconds, 3600)
  assert.equal(bucket.games[meta.key].sessions, 2)

  // Guest bucket remains cleanly isolated.
  assert.deepEqual(readViewerHistory(null, storage).games, {})

  recordGameAction(viewer, meta, 'save', t0 + 500, storage)
  assert.equal(readViewerHistory(viewer, storage).games[meta.key].savedAt, t0 + 500)
  recordGameAction(viewer, meta, 'unsave', t0 + 510, storage)
  assert.equal(readViewerHistory(viewer, storage).games[meta.key].savedAt, undefined)

  recordGameSearch(viewer, 'voxel sandbox', t0 + 520, storage)
  assert.equal(readViewerHistory(viewer, storage).searches.length, 1)

  // Resetting taste clears searches and sets tasteResetAt while preserving tracked playtime hours.
  resetTasteHistory(viewer, t0 + 600, storage)
  const afterReset = readViewerHistory(viewer, storage)
  assert.equal(afterReset.games[meta.key].playSeconds, 3600)
  assert.equal(afterReset.searches.length, 0)
  assert.equal(afterReset.tasteResetAt, t0 + 600)

  assert.equal(formatPlaytime(0), '')
  assert.equal(formatPlaytime(14), '')
  assert.equal(formatPlaytime(30), '<1m played')
  assert.equal(formatPlaytime(90), '1m played')
  assert.equal(formatPlaytime(3600), '1h played')
  assert.equal(formatPlaytime(5400), '1.5h played')
  assert.equal(formatPlaytime(360_000), '100h played')
})

test('Bayesian Ridge linear model trains on gaming history, lifts unseen matching games and respects taste reset', () => {
  const storage = memoryStorage()
  const viewer = makePubkey()
  const sandboxPub = makePubkey()
  const arcadePub = makePubkey()
  const now = 1_750_000_000

  const catalog: RankableGame[] = [
    {
      key: `${sandboxPub}/sky-blocks`,
      packageName: 'sky-blocks',
      name: 'Sky Blocks',
      author: sandboxPub,
      genre: 'Sandbox',
      mode: 'Multiplayer',
      description: 'Build floating voxel islands with friends.',
    },
    {
      key: `${sandboxPub}/terra-forge`,
      packageName: 'terra-forge',
      name: 'Terra Forge',
      author: sandboxPub,
      genre: 'Sandbox',
      mode: 'Multiplayer',
      description: 'Sculpt terrain and craft voxel worlds together.',
    },
    {
      key: `${sandboxPub}/island-craft`,
      packageName: 'island-craft',
      name: 'Island Craft',
      author: sandboxPub,
      genre: 'Sandbox',
      mode: 'Multiplayer',
      description: 'Cooperative island builder.',
    },
    {
      key: `${sandboxPub}/voxel-frontier`,
      packageName: 'voxel-frontier',
      name: 'Voxel Frontier',
      author: sandboxPub,
      genre: 'Sandbox',
      mode: 'Multiplayer',
      description: 'Explore and build massive voxel planets.',
    },
    {
      key: `${sandboxPub}/star-colony`,
      packageName: 'star-colony',
      name: 'Star Colony',
      author: sandboxPub,
      genre: 'Sandbox',
      mode: 'Multiplayer',
      description: 'Build orbital voxel settlements with friends.',
    },
    {
      key: `${arcadePub}/neon-pong`,
      packageName: 'neon-pong',
      name: 'Neon Pong',
      author: arcadePub,
      genre: 'Arcade',
      mode: 'Single player',
      description: 'Fast paddle bounces.',
    },
    {
      key: `${arcadePub}/laser-dash`,
      packageName: 'laser-dash',
      name: 'Laser Dash',
      author: arcadePub,
      genre: 'Arcade',
      mode: 'Single player',
      description: 'Dodge laser grids.',
    },
    {
      key: `${arcadePub}/retro-flap`,
      packageName: 'retro-flap',
      name: 'Retro Flap',
      author: arcadePub,
      genre: 'Arcade',
      mode: 'Single player',
      description: 'Tap through neon pipes.',
    },
    {
      key: `${arcadePub}/pixel-kart`,
      packageName: 'pixel-kart',
      name: 'Pixel Kart',
      author: arcadePub,
      genre: 'Arcade',
      mode: 'Single player',
      description: 'Time-trial sprint laps.',
    },
  ]

  // Empty history -> insufficient-data, zero scores.
  const emptyModel = trainGameLinearModel({
    viewer,
    history: readViewerHistory(viewer, storage),
    games: catalog,
    now,
  })
  assert.equal(emptyModel.stage, 'insufficient-data')
  assert.equal(scoreGameLinear(emptyModel, catalog).size, 0)

  // Playing 1 Sandbox/Multiplayer game for 45 minutes activates the calibrated prior stage.
  recordGamePlaytime(viewer, catalog[0], 2700, true, now - 3600, storage)
  const priorModel = trainGameLinearModel({
    viewer,
    history: readViewerHistory(viewer, storage),
    games: catalog,
    now,
  })
  assert.equal(priorModel.stage, 'prior')
  const priorScores = scoreGameLinear(priorModel, catalog)
  // Unseen Sandbox/Multiplayer game gets a strong positive lift; unrelated Arcade game does not.
  assert.ok((priorScores.get(catalog[1].key) ?? 0) > (priorScores.get(catalog[5].key) ?? 0) + 0.1)
  // LOO anti-echo: unseen matching game ranks ahead of the already-played single game.
  assert.ok((priorScores.get(catalog[1].key) ?? 0) > (priorScores.get(catalog[0].key) ?? 0))

  // Playing 4 Sandbox games triggers full Non-Negative Bayesian Ridge personalization.
  recordGamePlaytime(viewer, catalog[1], 5400, true, now - 1800, storage)
  recordGamePlaytime(viewer, catalog[2], 3600, true, now - 900, storage)
  recordGamePlaytime(viewer, catalog[3], 4200, true, now - 300, storage)
  const fitModel = trainGameLinearModel({
    viewer,
    history: readViewerHistory(viewer, storage),
    games: catalog,
    now,
  })
  assert.equal(fitModel.stage, 'personalized')
  assert.equal(fitModel.weights.length, GAME_LINEAR_FEATURE_COUNT)
  assert.ok(fitModel.weights.every((w) => w >= 0))

  const fitScores = scoreGameLinear(fitModel, catalog)
  // Held-out 5th Sandbox game (`star-colony`) scores much higher than unrelated Arcade games.
  assert.ok((fitScores.get(catalog[4].key) ?? 0) > (fitScores.get(catalog[5].key) ?? 0) + 0.15)

  // Resetting taste deactivates personalization without losing tracked hours.
  resetTasteHistory(viewer, now + 10, storage)
  const resetModel = trainGameLinearModel({
    viewer,
    history: readViewerHistory(viewer, storage),
    games: catalog,
    now: now + 20,
  })
  assert.equal(resetModel.stage, 'insufficient-data')
  assert.equal(scoreGameLinear(resetModel, catalog).size, 0)
  assert.equal(readViewerHistory(viewer, storage).games[catalog[1].key].playSeconds, 5400)
})

test('sortStoreGames cleanly separates For you, Hot, Latest and Most played while demoting muted publishers', () => {
  const shelfAuthor = makePubkey()
  const followedPub = makePubkey()
  const friendPub = makePubkey()
  const strangerPub = makePubkey()
  const mutedPub = makePubkey()
  const now = 1_750_000_000

  const games: StoreGame[] = [
    {
      key: `${strangerPub}/brand-new`,
      packageName: 'brand-new',
      name: 'Brand New',
      url: './?game=a',
      author: strangerPub,
      publisher: '',
      images: [],
      genre: 'Sandbox',
      mode: 'Multiplayer',
      description: 'Just released voxel sandbox.',
      updatedAt: now - 60,
    },
    {
      key: `${followedPub}/hot-hit`,
      packageName: 'hot-hit',
      name: 'Hot Hit',
      url: './?game=b',
      author: followedPub,
      publisher: '',
      cover: 'https://cdn.iris.to/' + '11'.repeat(32) + '.png',
      images: [],
      genre: 'Arcade',
      mode: 'Single player',
      description: 'Followed studio hit.',
      updatedAt: now - 3600,
    },
    {
      key: `${friendPub}/taste-match`,
      packageName: 'taste-match',
      name: 'Taste Match',
      url: './?game=c',
      author: friendPub,
      publisher: '',
      images: [],
      genre: 'Sandbox',
      mode: 'Multiplayer',
      description: 'Deep voxel builder.',
      updatedAt: now - 86_400 * 10,
    },
    {
      key: `${mutedPub}/spam-newest`,
      packageName: 'spam-newest',
      name: 'Spam Newest',
      url: './?game=d',
      author: mutedPub,
      publisher: '',
      images: [],
      genre: 'Game',
      mode: 'v1.0.0',
      description: 'Muted spam release.',
      updatedAt: now,
    },
  ]

  const rel = (author: string): PublisherRelationship => {
    if (author === followedPub) return makeRel({ follows: true, distance: 1 })
    if (author === friendPub) return makeRel({ distance: 2, friendsCount: 15 })
    if (author === mutedPub) return makeRel({ muted: true })
    return makeRel()
  }

  // Latest: newest non-muted first, muted pushed to end.
  const latest = sortStoreGames(games, { sort: 'latest', shelfAuthor, relationship: rel, now })
  assert.deepEqual(
    latest.map((g) => g.packageName),
    ['brand-new', 'hot-hit', 'taste-match', 'spam-newest'],
  )

  // Hot: followed fresh publisher leads over stranger brand-new; ignores personal linear lift.
  const hot = sortStoreGames(games, {
    sort: 'hot',
    shelfAuthor,
    relationship: rel,
    personalScoreFor: (key) => (key === games[2].key ? 0.99 : 0),
    now,
  })
  assert.equal(hot[0].packageName, 'hot-hit')
  assert.equal(hot.at(-1)?.packageName, 'spam-newest')

  // For you: strong personal taste lift elevates `taste-match` to #1 while muted stays last.
  const forYou = sortStoreGames(games, {
    sort: 'for-you',
    shelfAuthor,
    relationship: rel,
    personalScoreFor: (key) => (key === games[2].key ? 0.95 : 0),
    now,
  })
  assert.equal(forYou[0].packageName, 'taste-match')
  assert.equal(forYou.at(-1)?.packageName, 'spam-newest')

  // Most played: orders strictly by tracked active playtime seconds.
  const played = sortStoreGames(games, {
    sort: 'played',
    shelfAuthor,
    relationship: rel,
    playtimeFor: (key) =>
      key === games[2].key
        ? { playSeconds: 7200, sessions: 5, lastPlayedAt: now - 100 }
        : key === games[0].key
          ? { playSeconds: 900, sessions: 2, lastPlayedAt: now - 50 }
          : undefined,
    now,
  })
  assert.deepEqual(
    played.slice(0, 2).map((g) => g.packageName),
    ['taste-match', 'brand-new'],
  )
})

test('sortStoreGames prevents a high-volume publisher or title clone from dominating Hot and For you', () => {
  const shelfAuthor = makePubkey()
  const spammer = makePubkey()
  const indieA = makePubkey()
  const indieB = makePubkey()
  const indieC = makePubkey()
  const now = 1_750_000_000

  const makeGame = (author: string, slug: string, name: string, updatedAt: number): StoreGame => ({
    key: `${author}/${slug}`,
    packageName: slug,
    name,
    url: './' + slug,
    author,
    publisher: '',
    cover: 'https://cdn.iris.to/' + '11'.repeat(32) + '.png',
    images: [],
    genre: 'Arcade',
    mode: 'Single player',
    description: 'Game description.',
    updatedAt,
  })

  const games: StoreGame[] = []
  for (let i = 0; i < 20; i++) {
    games.push(makeGame(spammer, `flood-${i}`, `Flood Game ${i}`, now - i * 10))
  }
  games.push(
    makeGame(indieA, 'indie-a', 'Indie A', now - 86_400),
    makeGame(indieB, 'indie-b', 'Indie B', now - 86_400 * 2),
    makeGame(indieC, 'indie-c', 'Indie C', now - 86_400 * 3),
    makeGame(indieB, 'flood-clone', 'Flood Game 0!', now - 5),
  )

  const rel = (author: string): PublisherRelationship => {
    if (author === spammer) return makeRel({ follows: true, distance: 1 })
    if (author === indieA) return makeRel({ distance: 2, friendsCount: 4 })
    if (author === indieB) return makeRel({ distance: 2, friendsCount: 2 })
    if (author === indieC) return makeRel({ distance: 3 })
    return makeRel()
  }

  for (const sort of ['hot', 'for-you'] as const) {
    const ordered = sortStoreGames(games, { sort, shelfAuthor, relationship: rel, now })
    const top8 = ordered.slice(0, 8).map((g) => g.packageName)
    assert.ok(top8.includes('indie-a'), `${sort}: expected indie-a in top 8 (${top8.join(', ')})`)
    assert.ok(top8.includes('indie-b'), `${sort}: expected indie-b in top 8 (${top8.join(', ')})`)
    assert.ok(top8.includes('indie-c'), `${sort}: expected indie-c in top 8 (${top8.join(', ')})`)
    assert.ok(
      ordered.findIndex((g) => g.packageName === 'flood-clone') >
        ordered.findIndex((g) => g.packageName === 'indie-b'),
      `${sort}: duplicate title clone should sink behind original distinct games`,
    )
  }
})

test('local settings toggle playtime tracking, personalization, presence and clearing played times cleanly', () => {
  const storage = memoryStorage()
  const author = makePubkey()
  const viewer = makePubkey()
  const metaA = {
    key: `${author}/pond-hop`,
    author,
    name: 'Pond Hop',
    genre: 'Arcade',
    mode: 'Single player',
  }
  const metaB = {
    key: `${author}/iris-worlds`,
    author,
    name: 'Iris Worlds',
    genre: 'Sandbox',
    mode: 'Multiplayer',
  }
  const now = 1_750_000_000

  // Safe defaults: tracking, local personalization, background message notifications, P2P sharing, HUD chat, overlay hint & voice listening ON; presence, playing & mic speaking strictly OFF, micMode PTT.
  assert.deepEqual(readGamesSettings(storage), {
    playtimeTracking: true,
    personalizeForYou: true,
    showPresence: false,
    showPlaying: false,
    messagePolicy: 'recent',
    desktopNotifications: true,
    p2pSharing: true,
    voiceListen: true,
    autoMuteOvermuted: true,
    voiceSpeak: false,
    voiceCompressor: true,
    micMode: 'ptt',
    micDeviceId: '',
    hudChat: true,
    showOverlayHint: true,
    showActivity: false,
    mouseSensitivity: 1,
  })
  writeGamesSettings(
    {
      voiceListen: false,
      autoMuteOvermuted: false,
      voiceSpeak: true,
      voiceCompressor: false,
      micMode: 'open',
      micDeviceId: 'usb-mic-1',
      hudChat: false,
      showOverlayHint: false,
      mouseSensitivity: 0.65,
    },
    storage,
  )
  assert.equal(readGamesSettings(storage).voiceListen, false)
  assert.equal(readGamesSettings(storage).autoMuteOvermuted, false)
  assert.equal(readGamesSettings(storage).voiceSpeak, true)
  assert.equal(readGamesSettings(storage).voiceCompressor, false)
  assert.equal(readGamesSettings(storage).micMode, 'open')
  assert.equal(readGamesSettings(storage).micDeviceId, 'usb-mic-1')
  assert.equal(readGamesSettings(storage).hudChat, false)
  assert.equal(readGamesSettings(storage).showOverlayHint, false)
  assert.equal(readGamesSettings(storage).mouseSensitivity, 0.65)
  assert.equal(formatMouseSensitivity(0.65), '0.65×')
  assert.equal(sanitizeMouseSensitivity(0.01), 0.1)
  assert.equal(sanitizeMouseSensitivity(99), 3)
  assert.equal(sanitizeMouseSensitivity(Number.NaN), 1)
  writeGamesSettings(
    {
      voiceListen: true,
      autoMuteOvermuted: true,
      voiceSpeak: false,
      voiceCompressor: true,
      micMode: 'ptt',
      micDeviceId: '',
      hudChat: true,
      showOverlayHint: true,
      mouseSensitivity: 1,
    },
    storage,
  )
  assert.equal(isPlaytimeTrackingEnabled(storage), true)
  assert.equal(isPersonalizationEnabled(storage), true)
  assert.equal(isPresenceEnabled(storage), false)
  assert.equal(isShowPlayingEnabled(storage), false)

  // Record playtime while enabled, then turn tracking OFF and verify no new time or sessions record.
  recordGamePlaytime(viewer, metaA, 1200, true, now - 600, storage)
  recordGamePlaytime(viewer, metaB, 9000, true, now - 120, storage)
  recordGameAction(viewer, metaA, 'save', now - 500, storage)

  writeGamesSettings({ playtimeTracking: false }, storage)
  assert.equal(isPlaytimeTrackingEnabled(storage), false)
  assert.equal(recordGamePlaytime(viewer, metaA, 600, true, now, storage), null)
  assert.equal(readViewerHistory(viewer, storage).games[metaA.key].playSeconds, 1200)
  assert.equal(readViewerHistory(viewer, storage).games[metaA.key].sessions, 1)

  // Re-enabling resumes tracking cleanly.
  writeGamesSettings({ playtimeTracking: true }, storage)
  recordGamePlaytime(viewer, metaA, 60, false, now + 10, storage)
  assert.equal(readViewerHistory(viewer, storage).games[metaA.key].playSeconds, 1260)

  // Listed played games sort by active time desc and summarize cleanly.
  const listed = listPlayedGames(viewer, storage)
  assert.deepEqual(
    listed.map((g) => g.packageName),
    ['iris-worlds', 'pond-hop'],
  )
  assert.deepEqual(summarizePlaytime(listed), {
    totalSeconds: 10260,
    totalSessions: 2,
    gamesCount: 2,
  })
  assert.equal(formatDuration(0), '0m')
  assert.equal(formatDuration(42), '42s')
  assert.equal(formatDuration(1260), '21m')
  assert.equal(formatDuration(9000), '2h 30m')
  assert.equal(formatDuration(3600), '1h')
  assert.equal(formatDuration(360_000), '100h')
  assert.equal(formatLastPlayed(now - 30, now), 'Just now')
  assert.equal(formatLastPlayed(now - 300, now), '5m ago')
  assert.equal(formatLastPlayed(now - 7200, now), '2h ago')
  assert.equal(formatLastPlayed(now - 86_400 * 3, now), '3d ago')

  // Clearing one game removes its playtime while keeping its savedAt flag intact.
  assert.equal(clearGamePlaytime(viewer, metaA.key, now + 20, storage), true)
  const afterClearOne = readViewerHistory(viewer, storage)
  assert.equal(afterClearOne.games[metaA.key].playSeconds, 0)
  assert.equal(afterClearOne.games[metaA.key].savedAt, now - 500)
  assert.equal(listPlayedGames(viewer, storage).length, 1)

  // Clearing all removes remaining playtimes and drops unsaved entries.
  assert.equal(clearAllPlaytime(viewer, now + 30, storage), true)
  assert.equal(listPlayedGames(viewer, storage).length, 0)
  assert.equal(readViewerHistory(viewer, storage).games[metaB.key], undefined)
  assert.equal(readViewerHistory(viewer, storage).games[metaA.key]?.savedAt, now - 500)

  // showPlaying is gated on showPresence being true.
  writeGamesSettings({ showPlaying: true, showPresence: false }, storage)
  assert.equal(isPresenceEnabled(storage), false)
  assert.equal(isShowPlayingEnabled(storage), false)
  writeGamesSettings({ showPresence: true }, storage)
  assert.equal(isPresenceEnabled(storage), true)
  assert.equal(isShowPlayingEnabled(storage), true)
})

test('listingQuery and parseListingAddress round trip strictly without host or extra parameters', () => {
  const author = makePubkey()
  const q = listingQuery({ author, name: 'pond-hop' })
  assert.ok(q.startsWith('?listing=npub1'))
  assert.deepEqual(parseListingAddress(q), { author, name: 'pond-hop' })
  assert.throws(() => parseListingAddress(q + '&relay=wss://evil.example'))
  assert.throws(() => parseListingAddress('?listing=not-an-npub/pond-hop'))
  assert.throws(() => parseListingAddress('?listing='))
  assert.throws(() => parseListingAddress('?game=npub1invalid/pond-hop'))
})

test('NIP-38 presence builds and verifies online, playing and clear events safely', () => {
  const skA = generateSecretKey()
  const pkA = getPublicKey(skA)
  const skB = generateSecretKey()
  const pkB = getPublicKey(skB)
  const author = makePubkey()
  const now = 1_750_000_000

  const onlineEv = finalizeEvent(buildPresenceEvent({ mode: 'online', nowSec: now }), skA)
  assert.equal(onlineEv.kind, PRESENCE_KIND)

  const playingEv = finalizeEvent(
    buildPresenceEvent({
      mode: 'playing',
      game: { author, packageName: 'pond-hop', name: 'Pond Hop' },
      nowSec: now,
    }),
    skB,
  )
  const parsed = parsePresenceEvents([onlineEv, playingEv], now + 10)
  assert.equal(parsed.get(pkA)?.status, 'online')
  assert.equal(parsed.get(pkB)?.status, 'playing')
  assert.equal(parsed.get(pkB)?.gameName, 'Pond Hop')
  assert.equal(parsed.get(pkB)?.gameKey, `${author}/pond-hop`)
  assert.equal(parsed.get(pkB)?.listingPath, listingPath({ author, name: 'pond-hop' }))

  // Legacy ?listing= presence references still parse cleanly into canonical paths.
  const legacyEv = finalizeEvent(
    {
      kind: PRESENCE_KIND,
      created_at: now + 1,
      tags: [
        ['d', 'iris-games'],
        ['r', 'https://games.iris.to/' + listingQuery({ author, name: 'pond-hop' })],
        ['expiration', String(now + 180)],
      ],
      content: 'Pond Hop',
    },
    skB,
  )
  assert.equal(
    parsePresenceEvents([legacyEv], now + 10).get(pkB)?.listingPath,
    listingPath({ author, name: 'pond-hop' }),
  )

  // Clearing presence removes the user from active presence map.
  const clearEv = finalizeEvent(buildPresenceEvent({ mode: 'clear', nowSec: now + 5 }), skB)
  const afterClear = parsePresenceEvents([playingEv, clearEv], now + 10)
  assert.equal(afterClear.has(pkB), false)

  // Expired presence is ignored.
  assert.equal(parsePresenceEvents([onlineEv], now + 400).has(pkA), false)

  // Untrusted external `r` URL is never turned into a listing link.
  const untrustedRef = finalizeEvent(
    {
      kind: PRESENCE_KIND,
      created_at: now,
      tags: [
        ['d', 'iris-games'],
        ['r', 'https://evil.example/?listing=bad'],
        ['expiration', String(now + 180)],
      ],
      content: 'Pond Hop',
    },
    skB,
  )
  const parsedUntrusted = parsePresenceEvents([untrustedRef], now + 10)
  assert.equal(parsedUntrusted.get(pkB)?.status, 'playing')
  assert.equal(parsedUntrusted.get(pkB)?.listingPath, undefined)
  assert.ok(GAMES_ORIGIN === 'https://games.iris.to')
})
