import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  adjacentGalleryUrls,
  createGalleryPreloader,
  type PreloadImageLike,
} from '../src/gallery-preload.ts'

class FakeImage implements PreloadImageLike {
  src = ''
  referrerPolicy = ''
  decoding = ''
  complete = false
  naturalWidth = 0
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  referrerPolicyAtAssign = ''
  decodingAtAssign = ''
  decodeCalls = 0
  failDecode = false
  private _src = ''
  private onAssignSrc?: (img: FakeImage, src: string) => void

  constructor(onAssignSrc?: (img: FakeImage, src: string) => void) {
    this.onAssignSrc = onAssignSrc
    Object.defineProperty(this, 'src', {
      get: () => this._src,
      set: (value: string) => {
        this._src = value
        this.referrerPolicyAtAssign = this.referrerPolicy
        this.decodingAtAssign = this.decoding
        this.onAssignSrc?.(this, value)
      },
      enumerable: true,
      configurable: true,
    })
  }

  decode() {
    this.decodeCalls += 1
    return this.failDecode ? Promise.reject(new Error('decode failed')) : Promise.resolve()
  }
}

describe('gallery modal prev/next preloading', () => {
  it('selects deduplicated next and prev URLs with circular wrapping', () => {
    assert.deepEqual(adjacentGalleryUrls([], 0), [])
    assert.deepEqual(adjacentGalleryUrls(['a'], 0), [])
    assert.deepEqual(adjacentGalleryUrls(['a', 'b'], null), [])
    assert.deepEqual(adjacentGalleryUrls(['a', 'b'], -1), [])
    assert.deepEqual(adjacentGalleryUrls(['a', 'b'], 2), [])
    assert.deepEqual(adjacentGalleryUrls(['a', 'b'], 0.5), [])

    assert.deepEqual(adjacentGalleryUrls(['a', 'b'], 0), ['b'])
    assert.deepEqual(adjacentGalleryUrls(['a', 'b'], 1), ['a'])

    assert.deepEqual(adjacentGalleryUrls(['a', 'b', 'c', 'd', 'e'], 0), ['b', 'e'])
    assert.deepEqual(adjacentGalleryUrls(['a', 'b', 'c', 'd', 'e'], 2), ['d', 'b'])
    assert.deepEqual(adjacentGalleryUrls(['a', 'b', 'c', 'd', 'e'], 4), ['a', 'd'])
  })

  it('preloads only prev and next with no-referrer, async decoding, and deduplication', async () => {
    const created: FakeImage[] = []
    const preloader = createGalleryPreloader({
      resolveUrl: (src) => `https://imgproxy.iris.to/sig/${src}`,
      createImage: () => {
        const img = new FakeImage()
        created.push(img)
        return img
      },
    })

    const gallery = ['s0', 's1', 's2', 's3']
    preloader.preloadAdjacent(gallery, 0)
    assert.deepEqual(
      created.map((img) => img.src),
      ['https://imgproxy.iris.to/sig/s1', 'https://imgproxy.iris.to/sig/s3'],
    )
    for (const img of created) {
      assert.equal(img.referrerPolicyAtAssign, 'no-referrer')
      assert.equal(img.decodingAtAssign, 'async')
    }

    // Trigger load and confirm decode runs (and failed decode does not throw).
    created[0].failDecode = true
    created[0].onload?.()
    created[1].onload?.()
    assert.equal(created[0].decodeCalls, 1)
    assert.equal(created[1].decodeCalls, 1)

    // Navigating to 1 preloads s2 (next) and s0 (prev); returning to 0 reuses cached s1/s3.
    preloader.preloadAdjacent(gallery, 1)
    assert.deepEqual(
      created.map((img) => img.src),
      [
        'https://imgproxy.iris.to/sig/s1',
        'https://imgproxy.iris.to/sig/s3',
        'https://imgproxy.iris.to/sig/s2',
        'https://imgproxy.iris.to/sig/s0',
      ],
    )
    preloader.preloadAdjacent(gallery, 0)
    assert.equal(created.length, 4)

    // Failed loads are evicted so revisiting retries preload cleanly.
    created[0].onerror?.()
    assert.equal(created[0].onload, null)
    assert.equal(created[0].onerror, null)
    assert.equal(preloader.size(), 3)
    preloader.preloadAdjacent(gallery, 0)
    assert.equal(created.length, 5)
    assert.equal(created[4].src, 'https://imgproxy.iris.to/sig/s1')

    // clear() detaches handlers without resetting src (which would fetch the page URL).
    preloader.clear()
    assert.equal(preloader.size(), 0)
    assert.equal(created[4].src, 'https://imgproxy.iris.to/sig/s1')
    assert.equal(created[4].onload, null)
    assert.equal(created[4].onerror, null)
  })

  it('cancels stale async URL resolutions and shares in-flight promises across rapid navigation', async () => {
    const resolvers = new Map<string, (url: string) => void>()
    const resolveCalls: string[] = []
    const loadedSrcs: string[] = []

    const preloader = createGalleryPreloader({
      resolveUrl: (src) => {
        resolveCalls.push(src)
        return new Promise<string>((resolve) => {
          resolvers.set(src, resolve)
        })
      },
      createImage: () => new FakeImage((_img, src) => loadedSrcs.push(src)),
    })

    const gallery = ['s0', 's1', 's2', 's3']

    // Open at 0 -> starts resolving s1 and s3.
    const stop0 = preloader.preloadAdjacent(gallery, 0)
    assert.deepEqual(resolveCalls, ['s1', 's3'])

    // Quickly move to 2 before s1/s3 resolve -> cancels 0's run, starts resolving s3 (shared!) and s1 (shared!).
    stop0()
    const stop2 = preloader.preloadAdjacent(gallery, 2)
    // s3 and s1 are still in-flight, so resolveUrl is NOT called redundantly.
    assert.deepEqual(resolveCalls, ['s1', 's3'])

    // Move to 1 -> starts resolving s2 and s0; s1/s3 are now stale!
    stop2()
    preloader.preloadAdjacent(gallery, 1)
    assert.deepEqual(resolveCalls, ['s1', 's3', 's2', 's0'])

    // Stale resolutions for s1 and s3 must NOT trigger image loads.
    resolvers.get('s1')!('proxied:s1')
    resolvers.get('s3')!('proxied:s3')
    await Promise.resolve()
    await Promise.resolve()
    assert.deepEqual(loadedSrcs, [])

    // Active resolutions for s2 and s0 DO trigger image loads.
    resolvers.get('s2')!('proxied:s2')
    resolvers.get('s0')!('proxied:s0')
    await Promise.resolve()
    await Promise.resolve()
    assert.deepEqual(loadedSrcs, ['proxied:s2', 'proxied:s0'])
  })

  it('evicts oldest entries beyond maxEntries and handles sync errors or rejections gracefully', async () => {
    const created: FakeImage[] = []
    const preloader = createGalleryPreloader({
      maxEntries: 2,
      resolveUrl: (src) => {
        if (src === 'throw') throw new Error('boom')
        if (src === 'reject') return Promise.reject(new Error('nope'))
        return `url:${src}`
      },
      createImage: () => {
        const img = new FakeImage()
        created.push(img)
        return img
      },
    })

    preloader.preloadAdjacent(['a', 'throw', 'reject'], 0)
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(created.length, 0)

    preloader.preloadAdjacent(['s0', 's1', 's2', 's3'], 0)
    assert.equal(preloader.size(), 2)
    preloader.preloadAdjacent(['s0', 's1', 's2', 's3'], 1)
    assert.equal(preloader.size(), 2)
    // Oldest two entries had handlers cleared upon eviction.
    assert.equal(created[0].onload, null)
    assert.equal(created[1].onload, null)
  })
})
