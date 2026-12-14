import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { toHex } from '@hashtree/core'
import { featuredPacks } from '../scripts/featured.ts'
import { dataProject } from '../scripts/game-pack.ts'
import { readHapsManifest } from '../src/haps-files.ts'
import { parseAddress, manifestCid } from '../src/haps-address.ts'

test('pinned Pond Hop link reproduces its locked Haps manifest, version and complete payload', async () => {
  const outputs = new Map<string, Uint8Array>()
  const shelf = await featuredPacks(outputs)
  assert.equal(outputs.size, 2)
  const entry = shelf.pond
  const { name, version, nhash } = parseAddress(entry.query)
  assert.equal(version, undefined)
  assert.equal(manifestCid(nhash!), entry.manifest)
  const project = 'examples/' + name
  const toml = readFileSync(project + '/haps.toml', 'utf8')
  assert(toml.includes('version = "' + entry.version + '"'))
  assert(toml.includes('name = "' + name + '"'))
  const fetched: string[] = []
  const files = await readHapsManifest(
    entry.manifest,
    async (hash) => {
      fetched.push(toHex(hash))
      return outputs.get('blocks/' + toHex(hash))!
    },
    new AbortController().signal,
  )
  assert.equal(fetched.length, 2)
  assert.equal(files.size, 1)
  assert(dataProject(project)!.files['game.json'].equals(files.get('game.json')!))
})
