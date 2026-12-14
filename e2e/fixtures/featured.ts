import { manifestHash } from '../../src/haps-address'
import { readFileSync } from 'node:fs'
import type { Route } from '@playwright/test'

const lock = JSON.parse(readFileSync('games.lock.json', 'utf8'))
export const playPath = (name: 'pond-hop') =>
  '/#/' + lock.publisher + '/' + name + '/play?nhash=' + manifestHash(lock.releases[name].manifest)
export const legacyPlayPath = (name: 'pond-hop') =>
  '/?game=' + lock.publisher + '/' + name + '&nhash=' + manifestHash(lock.releases[name].manifest)

// Serve the published Hashtree blocks with the same cross-origin policy,
// without networking to public mirrors during the test suite.
export async function featuredBlock(route: Route) {
  const hex = /^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/.exec(route.request().url())?.[1]
  if (!hex) return false
  const body = readFileSync('dist/blocks/' + hex)
  await route.fulfill({ body, headers: { 'access-control-allow-origin': '*' } })
  return true
}
