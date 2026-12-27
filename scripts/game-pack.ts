import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readExternalAssetBytes, type HapsBlockRead } from '../src/haps-files.ts'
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

export interface SandboxProjectOptions {
  /** Omit local copies of assets already listed in `assetSources` (used by `pack` to keep Haps catalogs lean). */
  preferExternal?: boolean
}

// Generic zero-import wasm-v1 sandbox project: game.json + game.wasm + optional assets/*
// (local files or content-addressed Hashtree assetSources).
export function sandboxProject(dir: string, options: SandboxProjectOptions = {}) {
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
  const assetSources = spec.assetSources
  const manifestBytes = Buffer.from(JSON.stringify({ ...spec, memoryMiB, lazyAssets, assetSources }))
  if (manifestBytes.length > sandboxLimits['game.json']) throw Error('Game manifest too large after encoding.')
  const files: Record<string, Uint8Array> = {
    'game.json': manifestBytes,
    'game.wasm': wasm,
  }
  const externalAssets: string[] = []
  let total = manifestBytes.byteLength + wasm.byteLength
  for (const [list, lazy] of [
    [spec.assets, false],
    [spec.lazyAssets, true],
  ] as const) {
    for (const rel of list) {
      const limit = Math.min(sandboxFileLimit(rel, spec.memoryMiB, lazy), sandboxLimits.total - total)
      const ref = spec.assetSources?.[rel]
      if (options.preferExternal && ref) {
        const localStat = lstatSync(join(dir, rel), { throwIfNoEntry: false })
        if (localStat) {
          if (!localStat.isFile()) throw Error(`Expected a regular file at ${join(dir, rel)}`)
          if (localStat.size !== ref.size) {
            throw Error(
              `Local asset ${rel} (${localStat.size} B) differs from assetSources (${ref.size} B). Re-run pnpm games upload-assets or pass --bundle.`,
            )
          }
        }
        if (ref.size > limit) throw Error(`External asset exceeds ${limit} bytes: ${rel}`)
        total += ref.size
        externalAssets.push(rel)
        continue
      }
      const asset = input(join(dir, rel), limit, Boolean(ref))
      if (asset) {
        if (!asset.byteLength) throw Error('Empty asset: ' + rel)
        total += asset.byteLength
        files[rel] = asset
      } else if (ref) {
        if (ref.size > limit) throw Error(`External asset exceeds ${limit} bytes: ${rel}`)
        total += ref.size
        externalAssets.push(rel)
      }
    }
  }
  return { spec, files, externalAssets }
}

/**
 * Resolve a wasm-v1 project with every external `assetSources` entry fetched and
 * verified into `files`, omitting `assetSources` from the staged `game.json` so
 * older native clients without `assetSources` support can still play the package.
 */
export async function bundleSandboxProject(
  dir: string,
  options?: { externalRead?: HapsBlockRead; signal?: AbortSignal },
) {
  const resolved = sandboxProject(dir)
  if (!resolved) return undefined
  const { spec, files, externalAssets } = resolved
  if (!spec.assetSources && externalAssets.length === 0) {
    return resolved
  }
  let extRead = options?.externalRead
  const signal = options?.signal ?? AbortSignal.timeout(10 * 60 * 1000)
  for (const rel of externalAssets) {
    const ref = spec.assetSources?.[rel]
    if (!ref) throw Error('Missing asset source: ' + rel)
    if (!extRead) {
      const { remoteBlock } = await import('../src/pack.ts')
      extRead = remoteBlock
    }
    const bytes = await readExternalAssetBytes(ref, extRead, signal)
    files[rel] = bytes
  }
  const stripped = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(files['game.json'])) as Record<
    string,
    unknown
  >
  delete stripped.assetSources
  const manifestBytes = Buffer.from(JSON.stringify(stripped))
  if (manifestBytes.length > sandboxLimits['game.json']) {
    throw Error('Game manifest too large after encoding.')
  }
  files['game.json'] = manifestBytes
  const bundledSpec = parseSandbox(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes))
  return { spec: bundledSpec, files, externalAssets: [] as string[] }
}
