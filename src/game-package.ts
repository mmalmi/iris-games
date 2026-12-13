import { decodeTreeNode, LinkType, nhashDecode, nhashEncode, hashEquals, sha256, toHex } from '@hashtree/core'
import type { GameInput } from './game-import'
import { originalGame } from './legacy-game'
import { block } from './pack'
import { parseWorld } from './world'
import { gameLimits as limits, parseGame } from './game-spec'
import { gameDirectory, gameFiles } from './game-directory'
import { WorkerPhysics, type Effects } from './worker-physics'

type FileName = keyof typeof limits
export type GamePackage = Awaited<ReturnType<typeof openGame>>

// This transport only accepts the public, flat game directory format. Neither
// the link nor the manifest gets to specify file paths or network destinations.
export async function openGame(
  fragment: string,
  signal: AbortSignal,
  effects: Effects,
  read: (...args: Parameters<typeof block>) => Promise<Uint8Array> = block,
) {
  const nhash = /^#game=(nhash1[a-z0-9]{1,90})$/.exec(fragment)?.[1]
  if (!nhash) throw Error('Invalid game link')
  const root = nhashDecode(nhash)
  if (root.key || nhashEncode(root) !== nhash) throw Error('Invalid game hash')
  const node = decodeTreeNode(await read(root.hash, 1024, signal))
  if (node.type !== LinkType.Dir || node.links.length !== 4) throw Error('Invalid game directory')
  const files = new Map<FileName, { hash: Uint8Array; size: number }>()
  for (const entry of node.links) {
    const name = entry.name as FileName
    if (
      !Object.hasOwn(limits, name) ||
      files.has(name) ||
      entry.type !== LinkType.File ||
      entry.key ||
      !(entry.hash instanceof Uint8Array) ||
      entry.hash.length !== 32 ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 1 ||
      entry.size > limits[name]
    )
      throw Error('Invalid game file')
    files.set(name, entry)
  }
  async function bytes(name: FileName, abort: AbortSignal) {
    const file = files.get(name)!
    const data =
      read === block && nhash === originalGame.nhash && name === 'physics.wasm'
        ? await (await import('./featured')).pinnedPhysics(originalGame.physics, abort)
        : await read(file.hash, file.size, abort)
    if (data.length !== file.size) throw Error('Incomplete game file')
    return data
  }
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const [recipe, description] = await Promise.all([bytes('world.json', signal), bytes('game.json', signal)])
  const world = parseWorld(decoder.decode(recipe))
  const spec = parseGame(decoder.decode(description))
  const physics = new WorkerPhysics(effects)
  return {
    nhash,
    world,
    spec,
    physics,
    async start(abort: AbortSignal) {
      const [engine, rules] = await Promise.all([bytes('physics.wasm', abort), bytes('rules.wasm', abort)])
      abort.throwIfAborted()
      await physics.start(engine, rules, world.seed)
    },
  }
}

// Both folder layouts stay in memory and use the same verified game loader.
export async function openFolder(files: GameInput, signal: AbortSignal, effects: Effects) {
  if (files instanceof Map) {
    if (files.size !== gameFiles.length) throw Error('Invalid game payload.')
    return openFlat(
      (name) => {
        const data = files.get(name)
        if (!data) throw Error('Missing game file.')
        return data
      },
      signal,
      effects,
    )
  }
  if (files.length > 16) throw Error('Select one built game folder.')
  const pointer = files.find((f) => /^[^/]+\/game\.json$/.test(f.webkitRelativePath))
  if (!pointer || pointer.size > limits['game.json']) throw Error('Missing game manifest.')
  if (files.length === gameFiles.length) {
    const base = pointer.webkitRelativePath.slice(0, -'game.json'.length)
    return openFlat(
      async (name) => {
        signal.throwIfAborted()
        const file = files.find((f) => f.webkitRelativePath === base + name)
        if (!file || file.size > limits[name]) throw Error('Missing or oversized game file.')
        return new Uint8Array(await file.arrayBuffer())
      },
      signal,
      effects,
    )
  }
  if (files.length < 6) throw Error('Select one built game folder.')
  const { nhash } = JSON.parse(await pointer.text())
  if (typeof nhash !== 'string') throw Error('Missing game hash.')
  const prefix = pointer.webkitRelativePath.slice(0, -'game.json'.length) + 'blocks/'
  return openGame('#game=' + nhash, signal, effects, async (hash, limit, abort) => {
    abort.throwIfAborted()
    const file = files.find((f) => f.webkitRelativePath === prefix + toHex(hash))
    if (!file || file.size > limit) throw Error('Invalid local block.')
    const bytes = new Uint8Array(await file.arrayBuffer())
    if (!hashEquals(await sha256(bytes), hash)) throw Error('Invalid local block.')
    return bytes
  })
}

async function openFlat(read: Parameters<typeof gameDirectory>[0], signal: AbortSignal, effects: Effects) {
  const { nhash, store } = await gameDirectory(read)
  return openGame('#game=' + nhash, signal, effects, async (hash, limit, abort) => {
    abort.throwIfAborted()
    const bytes = await store.get(hash)
    if (!bytes || bytes.length > limit) throw Error('Missing game block.')
    return bytes
  })
}
