import { toHex } from '@hashtree/core'
import { gameDirectory } from '../src/game-directory.ts'
import { execFile } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { parseWorlds } from '../src/worlds-spec.ts'
import { parsePond } from '../src/pond/spec.ts'
import { parseSandbox, sandboxLimits } from '../src/sandbox/spec.ts'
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

  const files = {
    'game.json': Buffer.from(JSON.stringify(game)),
    'physics.wasm': physics,
    'rules.wasm': rules,
    'world.json': Buffer.from(JSON.stringify(world)),
  }
  const { nhash, store } = await gameDirectory((name) => files[name])
  const outputs = new Map<string, Uint8Array>()
  for (const hash of store.keys()) outputs.set('blocks/' + toHex(hash), (await store.get(hash))!)
  return { nhash, files, outputs, title: world.name, objective: game.objective }
}

// Single-file games select a fixed host engine and contain data only.
export function dataProject(dir: string) {
  const raw = input(join(dir, 'game.json'), sandboxLimits['game.json'])!
  const text = new TextDecoder('utf-8', { fatal: true }).decode(raw)
  const engine = validate('game.json', () => JSON.parse(text))?.engine
  if (engine === undefined || engine === 'wasm-v1') return
  const spec = validate('game.json', () => (engine === 'worlds-v1' ? parseWorlds(text) : parsePond(text)))
  const bytes = Buffer.from(JSON.stringify(spec))
  if (bytes.length > 2048) throw Error('Game exceeds 2048 bytes after encoding.')
  return { spec, files: { 'game.json': bytes } }
}

// Generic zero-import wasm-v1 sandbox project: game.json + game.wasm + optional assets/*.
export function sandboxProject(dir: string) {
  const raw = input(join(dir, 'game.json'), sandboxLimits['game.json'])!
  const text = new TextDecoder('utf-8', { fatal: true }).decode(raw)
  const parsed = validate('game.json', () => JSON.parse(text))
  if (parsed?.engine !== 'wasm-v1') return
  const spec = validate('game.json', () => parseSandbox(text))
  const wasm = input(join(dir, 'game.wasm'), sandboxLimits['game.wasm'])!
  validate('game.wasm', () => checkModule(wasm, 'game'))
  const manifestBytes = Buffer.from(JSON.stringify(spec))
  const files: Record<string, Uint8Array> = {
    'game.json': manifestBytes,
    'game.wasm': wasm,
  }
  let total = manifestBytes.byteLength + wasm.byteLength
  for (const rel of spec.assets) {
    const asset = input(join(dir, rel), sandboxLimits.asset)!
    total += asset.byteLength
    if (total > sandboxLimits.total) throw Error('Sandbox package exceeds 32 MiB limit.')
    files[rel] = asset
  }
  return { spec, files }
}
