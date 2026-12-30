import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import test from 'node:test'
import { WebSocketServer } from 'ws'
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type Event } from 'nostr-tools/pure'
import { nsecEncode } from 'nostr-tools/nip19'
import { fromHex } from '@hashtree/core'
import { getSharedBlockCache, resetSharedBlockCacheForTests, BoundedBlockStore } from '../src/block-cache.ts'
import { getHashtreeInstance } from '../src/hashtree.ts'
import { setBlossomServersOverride } from '../src/pack.ts'
import {
  BLOSSOM_AUTH_KIND,
  buildSimpleProfileDraft,
  createBlossomUploadAuthEvent,
  normalizeUploadedPictureUrl,
  parseSimpleProfileFields,
  saveProfile,
  uploadProfilePicture,
} from '../src/profile-editor.ts'

test('parseSimpleProfileFields extracts display_name/name, about, picture and fails closed on malformed JSON', () => {
  assert.deepEqual(parseSimpleProfileFields(null), { name: '', about: '', picture: '' })
  assert.deepEqual(
    parseSimpleProfileFields({
      content: JSON.stringify({
        name: 'alice_handle',
        display_name: 'Alice',
        about: 'Arcade builder',
        picture: 'https://cdn.iris.to/avatar.png',
        website: 'https://alice.example',
      }),
    }),
    { name: 'Alice', about: 'Arcade builder', picture: 'https://cdn.iris.to/avatar.png' },
  )
  assert.deepEqual(
    parseSimpleProfileFields({ content: JSON.stringify({ name: 'Iris Games' }) }),
    { name: 'Iris Games', about: '', picture: '' },
  )
  assert.equal(parseSimpleProfileFields({ content: 'not json' }), null)
  assert.equal(parseSimpleProfileFields({ content: '["array"]' }), null)
  assert.equal(parseSimpleProfileFields({ content: '{"name":"a","name":"b"}' }), null)
})

test('buildSimpleProfileDraft preserves untouched fields, raw big numbers, and event tags', () => {
  const base = {
    created_at: 1700000100,
    content:
      '{"name":"alice_handle","display_name":"Alice","website":"https://alice.example","nip05":"alice@example.com","lud16":"alice@npub.cash","big_id":90071992547409931234,"nested":{"a":[1,2]},"picture":"https://cdn.iris.to/old.png","banner":"https://cdn.iris.to/banner.png"}',
    tags: [
      ['i', 'github:alice', 'proof123'],
      ['imeta', 'url https://cdn.iris.to/old.png', 'm image/png'],
      ['imeta', 'url https://cdn.iris.to/banner.png', 'm image/jpeg'],
    ],
  }

  const draft = buildSimpleProfileDraft(
    base,
    {
      name: 'Alice Wonder',
      about: 'Makes tiny WASM games.',
      picture: 'https://cdn.iris.to/new.png',
    },
    1700000000, // older local clock should still produce monotonic created_at
  )

  assert.equal(draft.kind, 0)
  assert.equal(draft.created_at, 1700000101)
  // Exact raw integer outside IEEE-754 safe range is preserved verbatim.
  assert.match(draft.content, /"big_id":90071992547409931234/)

  const parsed = JSON.parse(draft.content) as Record<string, unknown>
  assert.equal(parsed.name, 'alice_handle', 'distinct handle preserved')
  assert.equal(parsed.display_name, 'Alice Wonder')
  assert.equal(parsed.about, 'Makes tiny WASM games.')
  assert.equal(parsed.picture, 'https://cdn.iris.to/new.png')
  assert.equal(parsed.website, 'https://alice.example')
  assert.equal(parsed.nip05, 'alice@example.com')
  assert.equal(parsed.lud16, 'alice@npub.cash')
  assert.equal(parsed.banner, 'https://cdn.iris.to/banner.png')
  assert.deepEqual(parsed.nested, { a: [1, 2] })

  // Old picture imeta dropped, banner imeta & identity tag preserved.
  assert.deepEqual(draft.tags, [
    ['i', 'github:alice', 'proof123'],
    ['imeta', 'url https://cdn.iris.to/banner.png', 'm image/jpeg'],
  ])
})

test('buildSimpleProfileDraft keeps imeta when picture URL is shared with banner', () => {
  const shared = 'https://cdn.iris.to/shared.png'
  const base = {
    created_at: 100,
    content: JSON.stringify({ picture: shared, banner: shared }),
    tags: [['imeta', `url ${shared}`, 'm image/png']],
  }
  const draft = buildSimpleProfileDraft(base, { picture: '' }, 200)
  assert.deepEqual(draft.tags, [['imeta', `url ${shared}`, 'm image/png']])
  assert.deepEqual(JSON.parse(draft.content), { banner: shared })
})

test('buildSimpleProfileDraft handles fresh, name-only, and identical name/display_name profiles cleanly', () => {
  // Fresh profile sets both name & display_name.
  const fresh = buildSimpleProfileDraft(null, { name: 'Player One', about: 'Hi' }, 500)
  assert.deepEqual(JSON.parse(fresh.content), {
    name: 'Player One',
    display_name: 'Player One',
    about: 'Hi',
  })

  // Name-only profile updates `name` without leaving stale old name behind.
  const nameOnly = buildSimpleProfileDraft(
    { created_at: 10, content: JSON.stringify({ name: 'OldName' }), tags: [] },
    { name: 'NewName' },
    500,
  )
  assert.deepEqual(JSON.parse(nameOnly.content), { name: 'NewName' })

  // Identical name + display_name updates both in sync.
  const identical = buildSimpleProfileDraft(
    { created_at: 10, content: JSON.stringify({ name: 'Iris', display_name: 'Iris' }), tags: [] },
    { name: 'Iris Games' },
    500,
  )
  assert.deepEqual(JSON.parse(identical.content), { name: 'Iris Games', display_name: 'Iris Games' })
})

test('buildSimpleProfileDraft rejects secret keys, invalid picture URLs, and malformed base JSON', () => {
  const secret = nsecEncode(generateSecretKey())
  assert.throws(
    () => buildSimpleProfileDraft(null, { about: `oops ${secret}` }, 500),
    /secret key/i,
  )
  assert.throws(
    () => buildSimpleProfileDraft(null, { picture: 'javascript:alert(1)' }, 500),
    /picture URL/i,
  )
  assert.throws(
    () => buildSimpleProfileDraft(null, { picture: 'https://user:pass@cdn.iris.to/a.png' }, 500),
    /picture URL/i,
  )
  assert.throws(
    () => buildSimpleProfileDraft({ created_at: 1, content: '{broken', tags: [] }, { name: 'Alice' }, 500),
    /unreadable JSON/i,
  )
})

test('normalizeUploadedPictureUrl rewrites upload.iris.to and blossom.iris.to to cdn.iris.to', () => {
  const hash = 'a'.repeat(64)
  assert.equal(
    normalizeUploadedPictureUrl(`https://upload.iris.to/${hash}.png`, hash, 'image/png', 'pic.png'),
    `https://cdn.iris.to/${hash}.png`,
  )
  assert.equal(
    normalizeUploadedPictureUrl(`https://blossom.iris.to/${hash}.webp`, hash, 'image/webp', 'pic.webp'),
    `https://cdn.iris.to/${hash}.webp`,
  )
  assert.equal(
    normalizeUploadedPictureUrl(undefined, hash, 'image/jpeg', 'pic.jpg'),
    `https://cdn.iris.to/${hash}.jpg`,
  )
})

test('uploadProfilePicture CHK-encrypts into local Hashtree, mirrors ciphertext via BUD-02, and returns htree://<nhash>/<filename>', async () => {
  resetSharedBlockCacheForTests(new BoundedBlockStore({ useIndexedDb: false }))
  const sk = generateSecretKey()
  const pubkey = getPublicKey(sk)
  const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
  const file = Object.assign(new Blob([payload], { type: 'image/png' }), { name: 'avatar.png' })

  let seenUrl = ''
  const seenAuthEvents: Event[] = []
  let seenShaHeader = ''
  let seenContentType = ''
  let seenBody: Uint8Array | undefined

  const result = await uploadProfilePicture(file, {
    pubkey,
    signer: { pubkey, signEvent: (draft) => finalizeEvent(draft, sk) },
    fetchImpl: async (input, init) => {
      seenUrl = String(input)
      assert.equal(init?.method, 'PUT')
      const headers = new Headers(init?.headers)
      seenShaHeader = headers.get('x-sha-256') ?? ''
      seenContentType = headers.get('content-type') ?? ''
      const bodyBytes = init?.body instanceof Uint8Array ? init.body : new Uint8Array()
      seenBody = bodyBytes
      const cipherHash = createHash('sha256').update(bodyBytes).digest('hex')
      assert.equal(seenShaHeader, cipherHash)
      // Must upload CHK-encrypted ciphertext (never raw PNG bytes) so upload.iris.to accepts it.
      assert.notDeepEqual(bodyBytes, payload)
      const auth = headers.get('authorization') ?? ''
      assert.ok(auth.startsWith('Nostr '))
      seenAuthEvents.push(JSON.parse(Buffer.from(auth.slice(6), 'base64').toString('utf8')) as Event)
      return new Response(
        JSON.stringify({
          url: `https://upload.iris.to/${cipherHash}`,
          sha256: cipherHash,
          type: 'application/octet-stream',
          size: bodyBytes.byteLength,
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      )
    },
  })

  assert.equal(seenUrl, 'https://upload.iris.to/upload')
  assert.ok(seenBody && seenBody.byteLength > 0)
  assert.equal(seenShaHeader, result.hashHex)
  assert.equal(seenContentType, 'application/octet-stream')
  assert.equal(seenAuthEvents.length, 1)
  const seenAuthEvent = seenAuthEvents[0]
  assert.ok(verifyEvent(seenAuthEvent))
  assert.equal(seenAuthEvent.kind, BLOSSOM_AUTH_KIND)
  assert.equal(seenAuthEvent.pubkey, pubkey)
  assert.ok(seenAuthEvent.tags.some((t) => t[0] === 't' && t[1] === 'upload'))
  assert.ok(seenAuthEvent.tags.some((t) => t[0] === 'x' && t[1] === result.hashHex))
  assert.ok(result.nhash && result.nhash.startsWith('nhash1'))
  assert.equal(result.url, `htree://${result.nhash}/avatar.png`)
  assert.equal(result.size, payload.byteLength)
  assert.equal(result.storedLocal, true)
  const cachedCipherBlock = await getSharedBlockCache().get(fromHex(result.hashHex))
  assert.deepEqual(
    cachedCipherBlock,
    seenBody,
    'uploaded encrypted profile pic block must be saved in local Hashtree for P2P seeding',
  )
  // Reading back via Hashtree instance decrypts the exact original image bytes.
  const decrypted = await getHashtreeInstance().readHtreeFile(
    (await import('../src/hashtree.ts')).parseHtreePictureUrl(result.url)!.cid,
  )
  assert.deepEqual(decrypted, payload)

  // Blossom-free mode: Hashtree instance decides zero Blossom writes, persists locally, and returns htree://<nhash>/<filename>.
  resetSharedBlockCacheForTests(new BoundedBlockStore({ useIndexedDb: false }))
  setBlossomServersOverride([])
  try {
    let blossomCalls = 0
    const localOnly = await uploadProfilePicture(file, {
      pubkey,
      signer: { pubkey, signEvent: (draft) => finalizeEvent(draft, sk) },
      fetchImpl: async () => {
        blossomCalls += 1
        throw new Error('Blossom must not be called in Blossom-free mode')
      },
    })
    assert.equal(blossomCalls, 0)
    assert.equal(localOnly.storedLocal, true)
    assert.deepEqual(localOnly.servers, [])
    assert.equal(localOnly.url, `htree://${localOnly.nhash}/avatar.png`)
    assert.deepEqual(await getSharedBlockCache().get(fromHex(localOnly.hashHex)), seenBody)
    const draft = buildSimpleProfileDraft(null, { name: 'LAN Player', picture: localOnly.url }, 1000)
    assert.equal(JSON.parse(draft.content).picture, localOnly.url)

    const writeStore = await getHashtreeInstance().createWriteStore({
      pubkey,
      signEvent: (draft) => finalizeEvent(draft, sk),
    })
    assert.equal(writeStore, getHashtreeInstance().localStore)
  } finally {
    setBlossomServersOverride(undefined)
  }

  // Rejects non-image & SVG files and surfaces server errors cleanly.
  const textFile = Object.assign(new Blob(['hello'], { type: 'text/plain' }), { name: 'note.txt' })
  await assert.rejects(
    () =>
      uploadProfilePicture(textFile, {
        pubkey,
        signer: { pubkey, signEvent: (draft) => finalizeEvent(draft, sk) },
      }),
    /Select a PNG, JPEG, WebP/,
  )
  const svgFile = Object.assign(new Blob(['<svg/>'], { type: 'image/svg+xml' }), { name: 'evil.svg' })
  await assert.rejects(
    () =>
      uploadProfilePicture(svgFile, {
        pubkey,
        signer: { pubkey, signEvent: (draft) => finalizeEvent(draft, sk) },
      }),
    /Select a PNG, JPEG, WebP/,
  )

  await assert.rejects(
    () =>
      uploadProfilePicture(file, {
        pubkey,
        signer: { pubkey, signEvent: (draft) => finalizeEvent(draft, sk) },
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: 'Raw media uploads require write access' }), {
            status: 403,
            headers: { 'x-reason': 'Raw media uploads require write access' },
          }),
      }),
    /Raw media uploads require write access/,
  )

  const authDraft = createBlossomUploadAuthEvent('dir/my-pic.webp', result.hashHex, 1000)
  assert.equal(authDraft.content, 'Upload my-pic.webp')
})

test('saveProfile merges onto latest relay kind 0, fails closed when relays are unreachable, and publishes signed kind 0', async () => {
  const sk = generateSecretKey()
  const pubkey = getPublicKey(sk)
  const now = Math.floor(Date.now() / 1000)
  const existing = finalizeEvent(
    {
      kind: 0,
      created_at: now - 60,
      tags: [['i', 'github:player', 'ok']],
      content: JSON.stringify({
        name: 'player_handle',
        display_name: 'Old Name',
        website: 'https://games.iris.to',
      }),
    },
    sk,
  )

  const published: Event[] = []
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(wss, 'listening')
  const address = wss.address()
  assert.ok(address && typeof address !== 'string')
  const relayUrl = `ws://127.0.0.1:${address.port}`

  wss.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as unknown[]
      if (msg[0] === 'REQ') {
        const subId = msg[1] as string
        const filter = msg[2] as { kinds?: number[]; authors?: string[] }
        if (filter.kinds?.includes(0) && filter.authors?.includes(pubkey)) {
          socket.send(JSON.stringify(['EVENT', subId, existing]))
        }
        socket.send(JSON.stringify(['EOSE', subId]))
      } else if (msg[0] === 'EVENT') {
        const ev = msg[1] as Event
        published.push(ev)
        socket.send(JSON.stringify(['OK', ev.id, true, '']))
      }
    })
  })

  try {
    const ingested: Event[] = []
    const saved = await saveProfile(
      pubkey,
      { name: 'New Name', about: 'Hi from Iris Games', picture: 'https://cdn.iris.to/pic.png' },
      {
        relays: [relayUrl],
        signer: { pubkey, signEvent: (draft) => finalizeEvent(draft, sk) },
        ingest: (ev) => {
          ingested.push(ev)
        },
      },
    )

    assert.equal(published.length, 1)
    assert.equal(saved.id, published[0].id)
    assert.equal(ingested[0]?.id, saved.id)
    assert.ok(verifyEvent(saved))
    assert.deepEqual(JSON.parse(saved.content), {
      name: 'player_handle',
      display_name: 'New Name',
      website: 'https://games.iris.to',
      about: 'Hi from Iris Games',
      picture: 'https://cdn.iris.to/pic.png',
    })
    assert.deepEqual(saved.tags, [['i', 'github:player', 'ok']])

    // Unreachable relay with no cached base must fail closed instead of fabricating a blank profile.
    await assert.rejects(
      () =>
        saveProfile(
          pubkey,
          { name: 'Offline Edit' },
          {
            relays: ['ws://127.0.0.1:1'],
            readTimeoutMs: 300,
            signer: { pubkey, signEvent: (draft) => finalizeEvent(draft, sk) },
            ingest: () => {},
          },
        ),
      /Couldn’t load your current profile/,
    )
  } finally {
    for (const client of wss.clients) client.terminate()
    await new Promise<void>((resolve) => wss.close(() => resolve()))
  }
})
