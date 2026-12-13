import { execFile } from 'node:child_process'
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { gameQuery, gameTarget, manifestHash } from '../src/haps-address.ts'

// Haps owns TOML selection, versioning, signing and the catalog format. Only
// the checked runtime files enter its payload, never the source directory.
export async function packHaps(project: string, files: Record<string, Uint8Array>, out: string) {
  const manifest = join(project, 'haps.toml')
  const meta = await lstat(manifest)
  if (!meta.isFile() || meta.size > 16384) throw Error('Expected a small haps.toml file.')
  const options = { timeout: 60000, env: { ...process.env, HAPS_NON_INTERACTIVE: 'true' } }
  const parsed = await promisify(execFile)('haps', ['manifest', manifest, '--target', gameTarget], options)
  const { package: spec } = JSON.parse(parsed.stdout)
  if (
    spec.target !== gameTarget ||
    Object.keys(spec.commands ?? {}).length ||
    spec.dependencies?.length ||
    spec.desktop ||
    spec.app
  )
    throw Error('Use a self-contained iris-game-v1 package without native commands or dependencies.')
  const stage = await mkdtemp(join(tmpdir(), 'iris-games-'))
  try {
    for (const [name, bytes] of Object.entries(files)) {
      const dest = join(stage, name)
      await mkdir(dirname(dest), { recursive: true })
      await writeFile(dest, bytes, { flag: 'wx', mode: 0o644 })
    }
    const { stdout } = await promisify(execFile)(
      'haps',
      ['pack', manifest, '--target', gameTarget, '--payload', stage, '--out', out],
      options,
    )
    const event = JSON.parse(stdout)
    const data = JSON.parse(event.content)
    const pkg = data.package
    if (
      event.kind !== 30078 ||
      data.schema !== 'haps.release.v1' ||
      pkg.target !== gameTarget ||
      Object.keys(pkg.commands ?? {}).length ||
      pkg.dependencies?.length ||
      pkg.desktop ||
      pkg.app
    )
      throw Error('Use a self-contained iris-game-v1 package without native commands or dependencies.')
    return (
      'https://games.iris.to/' +
      gameQuery({ author: event.pubkey, name: pkg.name, nhash: manifestHash(data.manifest) })
    )
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
