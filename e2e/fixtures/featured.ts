import { manifestHash } from '../../src/haps-address'
import { readFileSync } from 'node:fs'
import { HashTree, MemoryStore, toHex } from '@hashtree/core'
import type { Route } from '@playwright/test'

const lock = JSON.parse(readFileSync('games.lock.json', 'utf8'))
export const playPath = (name: 'iris-worlds' | 'pond-hop') =>
  '/?game=' + lock.publisher + '/' + name + '&nhash=' + manifestHash(lock.releases[name].manifest)

// Serve the published Hashtree blocks with the same cross-origin policy,
// without networking to public mirrors during the test suite.
export async function featuredBlock(route: Route) {
  const hex = /^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/.exec(route.request().url())?.[1]
  if (!hex) return false
  const engine = await fixtureEngine
  const body = hex === engine.hash ? engine.body : readFileSync('dist/blocks/' + hex)
  await route.fulfill({ body, headers: { 'access-control-allow-origin': '*' } })
  return true
}

const fixtureEngine = (async () => {
  const store = new MemoryStore()
  const { cid } = await new HashTree({ store }).putFile(readFileSync('dist/physics.wasm'))
  return { hash: toHex(cid.hash), body: Buffer.from((await store.get(cid.hash))!) }
})()
