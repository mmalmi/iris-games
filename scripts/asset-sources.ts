import { execFile } from 'node:child_process'
import { lstat, readdir, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { fromHex, HashTree, MemoryStore, nhashEncode, objectKeyFromHex } from '@hashtree/core'
import {
  parseAssetSourceUrl,
  parseSandbox,
  sandboxFileLimit,
  sandboxLimits,
  type AssetSource,
} from '../src/sandbox/spec.ts'

const execFileAsync = promisify(execFile)
const CHUNK_SIZE = 2 * 1024 * 1024

export interface UploadAssetsOptions {
  local?: boolean
  legacyKeys?: boolean
  compress?: boolean
  prune?: boolean
  dryRun?: boolean
  uploadFile?: (absPath: string, bytes: Uint8Array) => Promise<string>
}

export interface UploadedAssetRecord {
  path: string
  url: string
  size: number
}

export interface UploadAssetsResult {
  uploaded: UploadedAssetRecord[]
  pruned: string[]
  skipped: string[]
}

/**
 * Parse `htree add` stdout (`hash:` and `key:` lines) into a canonical CHK
 * `htree://nhash1…` reference without filename suffixes or server hints.
 */
export function parseHtreeAddOutput(stdout: string): { url: string; rawCid: string } {
  const hashMatch = /^\s*hash:\s*([0-9a-f]{64})\s*$/im.exec(stdout)
  const keyMatch = /^\s*key:\s*([0-9a-f]{64}(?:[0-9a-f]{2})?)\s*$/im.exec(stdout)
  if (!hashMatch || !keyMatch) {
    throw Error('Could not parse CHK hash/key from htree add output.')
  }
  const hashHex = hashMatch[1].toLowerCase()
  const keyHex = keyMatch[1].toLowerCase()
  const cid = { hash: fromHex(hashHex), key: objectKeyFromHex(keyHex) }
  const url = 'htree://' + nhashEncode(cid)
  const parsed = parseAssetSourceUrl(url)
  if (!parsed) throw Error('htree add did not produce a valid CHK asset URL.')
  return { url: parsed.url, rawCid: parsed.rawCid }
}

export async function computeLocalAssetSource(bytes: Uint8Array): Promise<AssetSource> {
  const tree = new HashTree({ store: new MemoryStore(), chunkSize: CHUNK_SIZE })
  const { cid } = await tree.putFile(bytes)
  const url = 'htree://' + nhashEncode(cid)
  const parsed = parseAssetSourceUrl(url)
  if (!parsed) throw Error('Failed to encode CHK asset URL.')
  return { url: parsed.url, size: bytes.byteLength }
}

async function uploadWithHtreeCli(
  absPath: string,
  options: { local?: boolean; legacyKeys?: boolean; compress?: boolean },
): Promise<string> {
  const args = ['add', '--chunk-size', String(CHUNK_SIZE)]
  if (options.local) args.push('--local')
  if (options.legacyKeys) {
    args.push('--legacy-keys')
  } else if (options.compress !== false) {
    args.push('--compress')
  }
  args.push(absPath)
  const { stdout } = await execFileAsync('htree', args, { timeout: 10 * 60 * 1000 })
  return parseHtreeAddOutput(stdout).url
}

async function pruneEmptyAssetDirs(rootDir: string, relPath: string): Promise<void> {
  const assetsRoot = resolve(rootDir, 'assets')
  let current = dirname(resolve(rootDir, relPath))
  while (current.startsWith(assetsRoot)) {
    const entries = await readdir(current).catch(() => null)
    if (!entries || entries.length > 0) break
    await rmdir(current).catch(() => {})
    if (current === assetsRoot) break
    current = dirname(current)
  }
}

/**
 * Upload local assets declared in `<dir>/game.json` to Hashtree (`htree add`)
 * and record their verified CHK `htree://nhash1…` references in `assetSources`.
 */
export async function uploadProjectAssets(
  dir: string,
  options: UploadAssetsOptions = {},
): Promise<UploadAssetsResult> {
  const manifestPath = join(dir, 'game.json')
  const rawBytes = await readFile(manifestPath)
  if (rawBytes.byteLength > sandboxLimits['game.json']) {
    throw Error('game.json exceeds size limit.')
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes)
  const spec = parseSandbox(text)
  const rawJson = JSON.parse(text) as Record<string, unknown>

  const declared: Array<{ path: string; lazy: boolean }> = [
    ...spec.assets.map((path) => ({ path, lazy: false })),
    ...spec.lazyAssets.map((path) => ({ path, lazy: true })),
  ]
  if (declared.length === 0) {
    return { uploaded: [], pruned: [], skipped: [] }
  }

  const nextSources: Record<string, AssetSource> = { ...(spec.assetSources ?? {}) }
  const uploaded: UploadedAssetRecord[] = []
  const skipped: string[] = []
  const pruned: string[] = []

  for (const { path, lazy } of declared) {
    const absPath = join(dir, path)
    const stat = await lstat(absPath).catch(() => null)
    if (!stat) {
      if (nextSources[path]) {
        skipped.push(path)
        continue
      }
      throw Error(`Missing local asset with no existing assetSources entry: ${path}`)
    }
    if (!stat.isFile()) throw Error(`Expected a regular file at ${absPath}`)
    const limit = sandboxFileLimit(path, spec.memoryMiB, lazy)
    if (stat.size < 1 || stat.size > limit) {
      throw Error(`Asset size out of bounds (${stat.size} B > ${limit} B): ${path}`)
    }
    let url: string
    if (options.uploadFile) {
      const bytes = await readFile(absPath)
      url = await options.uploadFile(absPath, bytes)
    } else if (options.dryRun) {
      const bytes = await readFile(absPath)
      url = (await computeLocalAssetSource(bytes)).url
    } else {
      url = await uploadWithHtreeCli(absPath, {
        local: options.local,
        legacyKeys: options.legacyKeys,
        compress: options.compress,
      })
    }
    const parsed = parseAssetSourceUrl(url)
    if (!parsed) throw Error(`Invalid CHK asset URL returned for ${path}: ${url}`)
    nextSources[path] = { url: parsed.url, size: stat.size }
    uploaded.push({ path, url: parsed.url, size: stat.size })
  }

  const sortedSources: Record<string, AssetSource> = {}
  for (const key of Object.keys(nextSources).sort()) {
    sortedSources[key] = nextSources[key]
  }
  const updatedJson = {
    ...rawJson,
    ...(Object.keys(sortedSources).length > 0 ? { assetSources: sortedSources } : {}),
  }
  const encoded = JSON.stringify(updatedJson, null, 2) + '\n'
  // Validate the updated manifest before writing to disk.
  parseSandbox(encoded)

  if (!options.dryRun && uploaded.length > 0) {
    const tmpPath = `${manifestPath}.${process.pid}.tmp`
    await writeFile(tmpPath, encoded, 'utf8')
    await rename(tmpPath, manifestPath)
    if (options.prune) {
      for (const item of uploaded) {
        await unlink(join(dir, item.path))
        await pruneEmptyAssetDirs(dir, item.path)
        pruned.push(item.path)
      }
    }
  }

  return { uploaded, pruned, skipped }
}
