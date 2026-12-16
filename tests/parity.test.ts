import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  MAX_VISIBLE_FOLLOW_DISTANCE,
  OVERMUTE_THRESHOLD,
  PUBLIC_SOCIAL_ROOT,
} from '../src/publisher-trust.ts'
import { searchAddress } from '../src/search-address.ts'
import { OFFICIAL_PUBLISHER, shelf } from '../src/shelf.ts'
import {
  DUPLICATE_TITLE_FACTOR,
  PUBLISHER_DIVERSITY_DECAY,
  diversifyRankedItems,
} from '../src/store-catalog.ts'

interface ParityVectors {
  constants: {
    publicSocialRoot: string
    officialPublisher: string
    officialNpub: string
    overmuteThreshold: number
    maxVisibleFollowDistance: number
    publisherDiversityDecay: number
    duplicateTitleFactor: number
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
  diversity: {
    items: { id: string; author: string; title: string; score: number; updatedAt: number }[]
    expectedOrder: string[]
  }
}

const vectors: ParityVectors = JSON.parse(
  readFileSync(new URL('./parity-vectors.json', import.meta.url), 'utf8'),
)

test('web constants match shared web/native parity vectors', () => {
  assert.equal(PUBLIC_SOCIAL_ROOT, vectors.constants.publicSocialRoot)
  assert.equal(shelf.author, vectors.constants.officialPublisher)
  assert.equal(OFFICIAL_PUBLISHER, vectors.constants.officialNpub)
  assert.equal(OVERMUTE_THRESHOLD, vectors.constants.overmuteThreshold)
  assert.equal(MAX_VISIBLE_FOLLOW_DISTANCE, vectors.constants.maxVisibleFollowDistance)
  assert.equal(PUBLISHER_DIVERSITY_DECAY, vectors.constants.publisherDiversityDecay)
  assert.equal(DUPLICATE_TITLE_FACTOR, vectors.constants.duplicateTitleFactor)
})

test('web link parser matches shared web/native parity vectors', () => {
  for (const row of vectors.validLinks) {
    assert.equal(searchAddress(row.input, true), row.canonicalWeb, row.input)
  }
  for (const bad of vectors.invalidLinks) {
    assert.equal(searchAddress(bad, true), undefined, bad)
  }
})

test('web publisher/title diversity ordering matches shared web/native parity vectors', () => {
  const ordered = diversifyRankedItems(
    vectors.diversity.items.map((item) => ({
      item: item.id,
      author: item.author,
      title: item.title,
      score: item.score,
      updatedAt: item.updatedAt,
    })),
  )
  assert.deepEqual(ordered, vectors.diversity.expectedOrder)
})
