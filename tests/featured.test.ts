import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { toHex } from '@hashtree/core'
import { featuredPacks } from '../scripts/featured.ts'
import { dataProject } from '../scripts/game-pack.ts'
import { readHapsManifest } from '../src/haps-files.ts'
import { parseAddress, manifestCid } from '../src/haps-address.ts'
import { parseWorlds } from '../src/worlds-spec.ts'

test('both library links reproduce their locked Haps manifests, versions and complete payloads', async () => {
  const outputs = new Map<string, Uint8Array>()
  const shelf = await featuredPacks(outputs)
  assert.equal(outputs.size, 4)
  for (const entry of [shelf.pond, shelf.worlds]) {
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
  }
})

test('Worlds collections are bounded validated data with no extra capabilities', () => {
  const base = JSON.parse(readFileSync('examples/iris-worlds/game.json', 'utf8'))
  const check = (patch: object) => parseWorlds(JSON.stringify({ ...base, ...patch }))
  for (const worlds of [
    [],
    Array(7).fill(base.worlds[0]),
    [{ ...base.worlds[0], seed: -2 }],
    [{ ...base.worlds[0], url: 'https://example.invalid' }],
  ])
    assert.throws(() => check({ worlds }))
  assert.throws(() => check({ engine: 'other' }))
  assert.throws(() => check({ physics: 'https://example.invalid' }))
  assert.throws(() => check({ title: '\u202e' }))
  assert.equal(check({ worlds: base.worlds.slice(1, 2) }).worlds[0].name, 'Saffron')
})
