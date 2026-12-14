import { constants, copyFile, mkdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { packHaps } from './haps-pack.ts'
import { dataProject, sandboxProject } from './game-pack.ts'

const usage = `pnpm games new <projectDir>
pnpm games check <projectDir>
pnpm games export <projectDir> [outputDir]
pnpm games pack <projectDir> <catalogDir>
pnpm games dev <projectDir>
pnpm games mirror <outputDir>

Supports wasm-v1 sandbox packages (game.json + game.wasm + optional assets) and pond-v1 data games.
Pack uses the Haps CLI and your local publisher key. It never publishes.
The export destination defaults to <projectDir>/dist. Use a fresh directory for each export.`

async function fresh(path: string) {
  await mkdir(dirname(path), { recursive: true })
  await mkdir(path)
}

async function main() {
  const [command, project, dest, ...rest] = process.argv.slice(2)
  if (!command || command === '--help' || command === '-h') return console.log(usage)
  if (
    !['new', 'check', 'export', 'dev', 'pack', 'mirror'].includes(command) ||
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
  if (command === 'mirror') {
    const { featuredPacks } = await import('./featured.ts')
    const blocks = new Map<string, Uint8Array>()
    await featuredPacks(blocks)
    await fresh(dir)
    for (const [file, bytes] of blocks) await writeFile(join(dir, basename(file)), bytes, { flag: 'wx' })
    console.log('Prepared ' + blocks.size + ' pinned Hashtree blocks.')
    return
  }
  if (command === 'new') {
    await fresh(dir)
    await copyFile(join('examples/pond-hop', 'game.json'), join(dir, 'game.json'), constants.COPYFILE_EXCL)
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
    console.log('Created a starter game. Run pnpm games dev ' + JSON.stringify(project))
    return
  }

  if (command === 'dev') {
    process.env.IRIS_GAME_DIR = dir
    const { createServer } = await import('vite')
    const port = process.env.PORT ? Number(process.env.PORT) : undefined
    const server = await createServer({ server: { host: '127.0.0.1', port } })
    await server.listen()
    console.log(server.resolvedUrls!.local[0] + JSON.parse(server.config.define!.__DEV_GAME__))
    return
  }
  const data = dataProject(dir)
  const sandbox = data ? undefined : sandboxProject(dir)
  const resolved = data ?? sandbox
  if (!resolved) throw Error('Expected a valid wasm-v1 or pond-v1 game project.')
  if (command === 'pack') {
    await fresh(output)
    const link = await packHaps(dir, resolved.files, output)
    console.log('Packed locally. After publishing, play at ' + link)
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
  console.log(resolved.spec.title + ' · ' + resolved.spec.engine)
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
