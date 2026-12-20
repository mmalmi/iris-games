import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { MODEL_LIMIT, prepareGlb } from '../src/items/glb.ts'

test('workshop starters retain human scale and ordered attachment points in the game', () => {
  const cases: [string, number, number][] = [
    ['Log bench', 0.46, 1],
    ['Oak door', 2.1, 2],
    ['Timber doorway', 2.42, 1],
    ['Silver mirror', 2.19, 4],
  ]
  for (const [title, height, pins] of cases) {
    const slug = title.toLowerCase().replaceAll(' ', '-')
    const model = prepareGlb(readFileSync('src/items/' + slug + '.glb'), title)
    assert.ok(Math.abs(model.initial - height) < 0.01)
    assert.equal(model.initial, model.source)
    const bytes = Buffer.from(model.encode())
    assert.ok(bytes.length <= MODEL_LIMIT)
    assert.equal(bytes.toString('ascii', 0, 4), 'IMD2')
    assert.equal(bytes.toString('utf8', 15, 15 + bytes[14]), title)
    const offset = 15 + bytes[14] + bytes.readUInt16LE(8) * 18 + bytes.readUInt32LE(10) * 2
    assert.equal(bytes[offset], pins)
    const coord = (i: number, k: number) => bytes.readFloatLE(offset + 1 + 12 * i + 4 * k)
    if (title === 'Oak door') {
      assert.ok(coord(0, 0) < -0.64 && coord(0, 1) < coord(1, 1))
      assert.equal(coord(0, 0), coord(1, 0))
      assert.equal(coord(0, 2), coord(1, 2))
    } else if (title === 'Silver mirror') {
      assert.ok(Math.abs(coord(1, 0) - coord(0, 0) - 0.96) < 0.001)
      assert.ok(Math.abs(coord(2, 1) - coord(1, 1) - 1.76) < 0.001)
      assert.equal(coord(0, 0), coord(3, 0))
      assert.equal(coord(2, 1), coord(3, 1))
    }
  }
})
