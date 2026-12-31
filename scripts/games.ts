import { existsSync } from 'node:fs'
import { constants, copyFile, mkdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { PINNED_BUILD_GUIDANCE } from '../src/game-source.ts'
import { uploadProjectAssets } from './asset-sources.ts'
import { createGuideData, createPackageFormatMarkdown } from './create-page.ts'
import { packHaps } from './haps-pack.ts'
import { bundleSandboxProject, sandboxProject } from './game-pack.ts'

const usage = `pnpm games new <projectDir>
pnpm games check <projectDir>
pnpm games inspect <projectDir> [--wasm] [--frames=180] [--viewport=1280x720] [--out=<dir>] [--step <action>...] [--json]
pnpm games export <projectDir> [outputDir] [--bundle]
pnpm games pack <projectDir> <catalogDir> [--bundle]
pnpm games upload-assets <projectDir> [--local] [--legacy-keys] [--no-compress] [--prune] [--dry-run]
pnpm games dev <projectDir>
pnpm games model <input.glb> <output.pak> [metres] [--rich | --rig]
pnpm games item <item.json> <unsigned.json>
pnpm games format
pnpm games reference

Supports wasm-v1 sandbox packages (game.json + game.wasm + optional local or Hashtree assetSources).
Use upload-assets to upload local assets/* to Hashtree and record assetSources in game.json.
Pass --bundle to pack or export to materialize assetSources into stage/ for older native clients.
Use format for the package layout and store artwork rules, or reference for the full guide and wasm-v1 ABI.
Pack uses the Haps CLI and your local publisher key. It never publishes.
The export destination defaults to <projectDir>/dist. Use a fresh directory for each export.`

async function fresh(path: string) {
  await mkdir(dirname(path), { recursive: true })
  await mkdir(path)
}

async function main() {
  const [command, ...argv] = process.argv.slice(2)
  if (!command || command === '--help' || command === '-h') return console.log(usage)
  if (command === 'model' || command === 'item') {
    const kind = command !== 'model' ? 'plain' : argv.includes('--rig') ? 'rig' : argv.includes('--rich') ? 'rich' : 'plain'
    const posArgs = argv.filter((a) => !(command === 'model' && (a === '--rich' || a === '--rig')))
    const [project, dest, ...rest] = posArgs
    if (!project || !dest || rest.length > (command === 'model' ? 1 : 0)) throw Error(usage)
    const { convert, draft } = await import('./items.ts')
    return command === 'model'
      ? convert(project, dest, rest.length ? Number(rest[0]) : undefined, kind)
      : draft(project, dest)
  }
  if (command === 'format' || command === 'reference') {
    if (argv.length) throw Error(usage)
    process.chdir(resolve(import.meta.dirname, '..'))
    process.stdout.write(command === 'format' ? createPackageFormatMarkdown() : createGuideData().combinedMarkdown)
    return
  }
  if (command === 'inspect') {
    const { runInspectCli } = await import('./inspect.ts')
    return runInspectCli(argv)
  }
  if (command === 'upload-assets') {
    const flags = new Set<string>()
    const positional: string[] = []
    for (const arg of argv) {
      if (arg.startsWith('--')) flags.add(arg)
      else positional.push(arg)
    }
    const allowedFlags = new Set(['--local', '--legacy-keys', '--no-compress', '--prune', '--dry-run'])
    for (const f of flags) {
      if (!allowedFlags.has(f)) throw Error(usage)
    }
    if (positional.length !== 1) throw Error(usage)
    const dir = resolve(positional[0])
    process.chdir(resolve(import.meta.dirname, '..'))
    const result = await uploadProjectAssets(dir, {
      local: flags.has('--local'),
      legacyKeys: flags.has('--legacy-keys'),
      compress: !flags.has('--no-compress'),
      prune: flags.has('--prune'),
      dryRun: flags.has('--dry-run'),
    })
    for (const item of result.uploaded) {
      console.log(`${item.path} -> ${item.url} (${item.size} B)`)
    }
    if (result.skipped.length) {
      console.log(`Kept ${result.skipped.length} existing external asset source(s).`)
    }
    if (result.pruned.length) {
      console.log(`Pruned ${result.pruned.length} local asset file(s).`)
    }
    if (!result.uploaded.length && !result.skipped.length) {
      console.log('No declared assets in game.json.')
    }
    return
  }

  let bundle = false
  const positional: string[] = []
  for (const arg of argv) {
    if (arg === '--bundle' && (command === 'pack' || command === 'export')) {
      bundle = true
    } else if (arg.startsWith('--')) {
      throw Error(usage)
    } else {
      positional.push(arg)
    }
  }
  const [project, dest, ...rest] = positional
  if (
    !['new', 'check', 'export', 'dev', 'pack'].includes(command) ||
    !project ||
    (command === 'pack' && !dest) ||
    (dest !== undefined && (!['export', 'pack'].includes(command) || !dest)) ||
    rest.length
  )
    throw Error(usage)
  const dir = resolve(project)
  const output = dest ? resolve(dest) : join(dir, 'dist')
  // Resolve user paths before selecting the trusted Vite config and assets.
  process.chdir(resolve(import.meta.dirname, '..'))
  if (command === 'new') {
    await fresh(dir)
    await mkdir(join(dir, 'stage'))
    await copyFile(join('examples/star-catch', 'game.rs'), join(dir, 'game.rs'), constants.COPYFILE_EXCL)
    await copyFile(join('examples/star-catch', 'game.json'), join(dir, 'stage', 'game.json'), constants.COPYFILE_EXCL)
    await writeFile(
      join(dir, '.gitignore'),
      'game.wasm\nstage/game.wasm\ntarget/\ndist/\n.work/\n*.log\n.DS_Store\n',
      { flag: 'wx' },
    )
    const name = basename(dir)
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .slice(0, 100)
    await writeFile(
      join(dir, 'haps.toml'),
      'name = "' +
        name +
        '"\nversion = "0.1.0"\ntarget = "iris-game-v1"\ndescription = "A browser game for Iris Games."\n',
      { flag: 'wx' },
    )
    console.log('Created a Star Catch starter. Compile game.rs to stage/game.wasm, then run pnpm games dev ' + JSON.stringify(join(project, 'stage')))
    return
  }

  const stageDir =
    !existsSync(join(dir, 'game.json')) && existsSync(join(dir, 'stage', 'game.json'))
      ? join(dir, 'stage')
      : dir
  if (command === 'dev') {
    process.env.IRIS_GAME_DIR = stageDir
    const { createServer } = await import('vite')
    const port = process.env.PORT ? Number(process.env.PORT) : undefined
    const server = await createServer({ server: { host: '127.0.0.1', port } })
    await server.listen()
    console.log(server.resolvedUrls!.local[0] + JSON.parse(server.config.define!.__DEV_GAME__))
    return
  }
  const resolved = bundle
    ? await bundleSandboxProject(stageDir)
    : sandboxProject(stageDir, { preferExternal: command === 'pack' })
  if (!resolved) throw Error('Expected a valid wasm-v1 game project.')
  if (command === 'pack') {
    const manifestDir = existsSync(join(dir, 'haps.toml'))
      ? dir
      : existsSync(join(dirname(dir), 'haps.toml'))
        ? dirname(dir)
        : null
    if (!manifestDir) throw Error('Expected a small haps.toml file.')
    await fresh(output)
    const link = await packHaps(manifestDir, resolved.files, output)
    console.log('Packed locally. After publishing, open ' + link + ' in a fresh browser profile.')
    console.log('Check the version, press Play and verify a control works before sharing that page. If blocked, report the error and withhold the release link.')
    console.log(PINNED_BUILD_GUIDANCE)
    return
  }
  if (command !== 'check') {
    await fresh(output)
    for (const [name, bytes] of Object.entries(resolved.files)) {
      const fileDest = join(output, name)
      await mkdir(dirname(fileDest), { recursive: true })
      await writeFile(fileDest, bytes, { flag: 'wx' })
    }
  }
  const suffix = resolved.externalAssets.length ? ` · ${resolved.externalAssets.length} external asset(s)` : ''
  console.log(resolved.spec.title + ' · ' + resolved.spec.engine + suffix)
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
