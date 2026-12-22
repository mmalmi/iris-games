import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseSandbox, sandboxFileLimit, sandboxLimits } from '../src/sandbox/spec.ts'
import { checkModule } from '../src/wasm-policy.ts'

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

// Generic zero-import wasm-v1 sandbox project: game.json + game.wasm + optional assets/*.
export function sandboxProject(dir: string) {
  const raw = input(join(dir, 'game.json'), sandboxLimits['game.json'])!
  const text = new TextDecoder('utf-8', { fatal: true }).decode(raw)
  const parsed = validate('game.json', () => JSON.parse(text))
  if (parsed?.engine !== 'wasm-v1') return
  const spec = validate('game.json', () => parseSandbox(text))
  const wasm = input(join(dir, 'game.wasm'), sandboxLimits['game.wasm'])!
  validate('game.wasm', () => checkModule(wasm, 'game', spec.memoryMiB))
  // Preserve the published bytes of projects that omit optional fields.
  const memoryMiB = parsed.memoryMiB === undefined ? undefined : spec.memoryMiB
  const lazyAssets = parsed.lazyAssets === undefined ? undefined : spec.lazyAssets
  const manifestBytes = Buffer.from(JSON.stringify({ ...spec, memoryMiB, lazyAssets }))
  if (manifestBytes.length > sandboxLimits['game.json']) throw Error('Game manifest too large after encoding.')
  const files: Record<string, Uint8Array> = {
    'game.json': manifestBytes,
    'game.wasm': wasm,
  }
  let total = manifestBytes.byteLength + wasm.byteLength
  for (const rel of spec.assets) {
    const asset = input(join(dir, rel), Math.min(sandboxFileLimit(rel, spec.memoryMiB, false), sandboxLimits.total - total))!
    if (!asset.byteLength) throw Error('Empty asset: ' + rel)
    total += asset.byteLength
    files[rel] = asset
  }
  for (const rel of spec.lazyAssets) {
    const asset = input(join(dir, rel), Math.min(sandboxFileLimit(rel, spec.memoryMiB, true), sandboxLimits.total - total))!
    if (!asset.byteLength) throw Error('Empty asset: ' + rel)
    total += asset.byteLength
    files[rel] = asset
  }
  return { spec, files }
}
