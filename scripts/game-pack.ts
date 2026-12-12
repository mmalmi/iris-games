import { HashTree, LinkType, MemoryStore, nhashEncode, toHex, type DirEntry } from '@hashtree/core'
import { execFile } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gameLimits, parseGame } from '../src/game-spec.ts'
import { checkModule } from '../src/wasm-policy.ts'
import { parseWorld } from '../src/world.ts'

const physicsLimit = gameLimits['physics.wasm']
const rulesLimit = gameLimits['rules.wasm']

function validate<T>(file: string, read: () => T): T {
  try {
    return read()
  } catch (error) {
    throw Error(`${file}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}

function input(path: string, limit: number, optional = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat && optional) return undefined
  if (!stat?.isFile()) throw Error(`Expected a regular file at ${path}`)
  if (stat.size > limit) throw Error(`File exceeds ${limit} bytes at ${path}`)
  return readFileSync(path)
}

// Compile a trusted local source file with a fixed toolchain invocation. Never
// load project configuration, run a Cargo build script, or execute the result.
async function compile(source: Uint8Array) {
  const cwd = await mkdtemp(join(tmpdir(), 'iris-worlds-'))
  try {
    await writeFile(join(cwd, 'rules.rs'), source)
    await promisify(execFile)(
      'rustc',
      [
        'rules.rs',
        '--crate-type=cdylib',
        '--target',
        'wasm32-unknown-unknown',
        '--edition=2024',
        '-C',
        'opt-level=z',
        '-C',
        'panic=abort',
        '-C',
        'strip=symbols',
        '-C',
        'link-arg=--max-memory=4194304',
        '-o',
        'rules.wasm',
      ],
      { cwd, timeout: 30000 },
    )
    return input(join(cwd, 'rules.wasm'), rulesLimit)!
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

// A fixed, flat set of public files. Only canonical data and checked modules
// enter the tree. Each file fits in one Hashtree block.
export async function buildGame(dir: string, defaultPhysics = 'public/physics.wasm') {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  function json(file: 'world.json' | 'game.json') {
    return decoder.decode(input(join(dir, file), gameLimits[file]))
  }
  const world = validate('world.json', () => parseWorld(json('world.json')))
  const game = validate('game.json', () => parseGame(json('game.json')))
  const physics =
    input(join(dir, 'physics.wasm'), physicsLimit, true) ?? input(defaultPhysics, physicsLimit, true)
  if (!physics)
    throw Error('Missing physics.wasm. Run pnpm physics or supply physics.wasm in the game directory.')
  validate('physics.wasm', () => checkModule(physics, 'physics'))
  const source = input(join(dir, 'rules.rs'), 1024 * 1024, true)
  const rules = source ? await compile(source) : input(join(dir, 'rules.wasm'), rulesLimit)!
  validate('rules.wasm', () => checkModule(rules, 'rules'))

  const store = new MemoryStore()
  const tree = new HashTree({ store })
  const entries: DirEntry[] = []
  const options = { unencrypted: true }
  for (const [name, bytes] of [
    ['game.json', Buffer.from(JSON.stringify(game))],
    ['physics.wasm', physics],
    ['rules.wasm', rules],
    ['world.json', Buffer.from(JSON.stringify(world))],
  ] as const) {
    // Compact numeric literals may expand when written in canonical form.
    if (bytes.length > gameLimits[name]) throw Error(name + ' exceeds its size limit after encoding.')
    entries.push({ name, type: LinkType.File, ...(await tree.putFile(bytes, options)) })
  }
  const root = await tree.putDirectory(entries, options)
  const outputs = new Map<string, Uint8Array>()
  for (const hash of store.keys()) outputs.set('blocks/' + toHex(hash), (await store.get(hash))!)
  return { nhash: nhashEncode(root.cid), outputs, title: world.name, objective: game.objective }
}
