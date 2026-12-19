import assert from 'node:assert/strict'
import { test } from 'node:test'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { npubEncode } from 'nostr-tools/nip19'
import {
  buildRemixPrompt,
  parseHapsSource,
  parseSourceRepoUrl,
  sourceLinks,
} from '../src/game-source.ts'
import { selectGames } from '../src/haps-listing.ts'

test('parseSourceRepoUrl validates htree, Iris Git, and HTTPS repo URLs while rejecting unsafe inputs', () => {
  const pk = getPublicKey(generateSecretKey())
  const npub = npubEncode(pk)

  assert.equal(parseSourceRepoUrl(`htree://${npub}/star-catch`), `htree://${npub}/star-catch`)
  assert.equal(parseSourceRepoUrl(`htree://${npub}/star-catch/`), `htree://${npub}/star-catch`)
  assert.equal(parseSourceRepoUrl(`https://git.iris.to/#/${npub}/star-catch`), `htree://${npub}/star-catch`)
  assert.equal(parseSourceRepoUrl('https://codeberg.org/alice/star-catch'), 'https://codeberg.org/alice/star-catch')

  for (const bad of [
    '',
    'htree://self/star-catch',
    `htree://${npub}`,
    `htree://${npub}/../escape`,
    `htree://${npub}/star-catch?x=1`,
    'file:///tmp/repo',
    'http://example.com/alice/repo',
    'javascript:alert(1)',
    'https://user:pass@example.com/alice/repo',
    'https://example.com/alice/repo?foo=1',
    'https://example.com/alice/repo#frag',
    'https://git.iris.to/#/self/star-catch',
    'https://example.com/',
  ]) {
    assert.equal(parseSourceRepoUrl(bad), undefined, `expected reject for ${bad}`)
  }
})

test('parseHapsSource and sourceLinks handle htree and standard Git commits', () => {
  const pk = getPublicKey(generateSecretKey())
  const npub = npubEncode(pk)
  const rev = 'a'.repeat(40)

  const htreeSrc = parseHapsSource({ git: `htree://${npub}/star-catch`, rev })
  assert.deepEqual(htreeSrc, { git: `htree://${npub}/star-catch`, rev })
  assert.deepEqual(sourceLinks(htreeSrc!), {
    repo: `https://git.iris.to/#/${npub}/star-catch`,
    commit: `https://git.iris.to/#/${npub}/star-catch?commit=${rev}`,
  })

  const codebergSrc = parseHapsSource({ git: 'https://codeberg.org/alice/star-catch.git', rev })
  assert.deepEqual(sourceLinks(codebergSrc!), {
    repo: 'https://codeberg.org/alice/star-catch.git',
    commit: `https://codeberg.org/alice/star-catch/commit/${rev}`,
  })

  // Haps release source.git forbids fragments and invalid commit hashes.
  assert.equal(parseHapsSource({ git: `https://git.iris.to/#/${npub}/star-catch`, rev }), undefined)
  assert.equal(parseHapsSource({ git: `htree://${npub}/star-catch`, rev: 'deadbeef' }), undefined)
  assert.equal(parseHapsSource({ git: 'file:///tmp/repo', rev }), undefined)
})

test('buildRemixPrompt includes direct Git source when available and never links appstore.iris.to', () => {
  const pk = getPublicKey(generateSecretKey())
  const npub = npubEncode(pk)

  const withoutSource = buildRemixPrompt({
    title: 'Star Catch',
    listingUrl: `https://games.iris.to/${npub}/star-catch`,
  })
  assert.ok(withoutSource.includes('https://games.iris.to/create.md'))
  assert.ok(withoutSource.includes(`https://games.iris.to/${npub}/star-catch`))
  assert.equal(withoutSource.includes('appstore.iris.to'), false)
  assert.ok(withoutSource.includes('only if I ask'))
  assert.ok(withoutSource.endsWith('Changes I want: '))

  const rev = 'b'.repeat(40)
  const withSource = buildRemixPrompt({
    title: 'Star "Catch"',
    listingUrl: `https://games.iris.to/${npub}/star-catch`,
    source: { git: `htree://${npub}/star-catch`, rev },
  })
  assert.ok(withSource.includes(`"Star 'Catch'"`))
  assert.ok(withSource.includes(`https://git.iris.to/#/${npub}/star-catch`))
  assert.ok(withSource.includes(`htree://${npub}/star-catch`))
  assert.ok(withSource.includes(`commit ${rev.slice(0, 12)}`))
  for (const prompt of [withSource, withoutSource]) {
    assert.ok(prompt.includes('https://games.iris.to/<npub>/<name>'))
    assert.match(prompt, /fresh browser profile.*press Play.*input/i)
    assert.match(prompt, /report the blocker/i)
    assert.match(prompt, /#\/nhash.*when requested.*debugging/i)
    assert.match(prompt, /never use it as a fallback or as proof of publication/i)
  }
  assert.equal(withSource.includes('appstore.iris.to'), false)
})

test('selectGames reads validated repository tags and ignores unsafe ones', () => {
  const sk = generateSecretKey()
  const pk = getPublicKey(sk)
  const npub = npubEncode(pk)
  const make = (repoTag?: string) =>
    finalizeEvent(
      {
        kind: 32267,
        created_at: 1_750_000_000,
        tags: [
          ['d', 'star-catch'],
          ['name', 'Star Catch'],
          ...(repoTag ? [['repository', repoTag]] : []),
          ['t', 'haps'],
          ['t', 'iris-game'],
          ['haps_head', '1'],
        ],
        content: JSON.stringify({
          schema: 'haps.package-head.v1',
          payload: 'htree://nhash1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq',
          description: 'Catch stars.',
          releases: [{ version: '1.0.0', id: 'a'.repeat(64), cid: 'b'.repeat(64), target: 'iris-game-v1' }],
        }),
      },
      sk,
    )

  const withValid = selectGames([make(`https://git.iris.to/#/${npub}/star-catch`)])[0]
  assert.equal(withValid?.repository, `htree://${npub}/star-catch`)

  const withUnsafe = selectGames([make('javascript:alert(1)')])[0]
  assert.equal(withUnsafe?.repository, undefined)
})
