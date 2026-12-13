import { constants, copyFile, mkdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { packHaps } from './haps-pack.ts'
import { buildGame, dataProject, sandboxProject } from './game-pack.ts'

const usage = `pnpm games new <projectDir>
pnpm games check <projectDir>
pnpm games export <projectDir> [outputDir]
pnpm games build <projectDir> [outputDir]
pnpm games pack <projectDir> <catalogDir>
pnpm games dev <projectDir>
pnpm games mirror <outputDir>

Export writes only runtime files. Build also packages Worlds as Hashtree blocks.
Pack uses the Haps CLI and your local publisher key. It never publishes.
Run pnpm physics once for the bundled engine. A project's own physics.wasm takes precedence.
Compile only trusted rules.rs sources. To check a binary, supply rules.wasm without rules.rs.
The build destination defaults to <projectDir>/dist. Use a fresh directory for each build.`

async function fresh(path: string) {
  await mkdir(dirname(path), { recursive: true })
  await mkdir(path)
}

async function main() {
  const [command, project, dest, ...rest] = process.argv.slice(2)
  if (!command || command === '--help' || command === '-h') return console.log(usage)
  if (
    !['new', 'check', 'build', 'export', 'dev', 'pack', 'mirror'].includes(command) ||
    !project ||
    (command === 'pack' && !dest) ||
    (dest !== undefined && (!['build', 'export', 'pack'].includes(command) || !dest)) ||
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
    for (const file of ['game.json', 'world.json', 'rules.rs']) {
      await copyFile(join('examples/star-run', file), join(dir, file), constants.COPYFILE_EXCL)
    }
    const name = basename(dir)
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .slice(0, 100)
    await writeFile(
      join(dir, 'haps.toml'),
      'name = "' +
        name +
        '"\nversion = "0.1.0"\ntarget = "iris-game-v1"\ndescription = "A planet challenge."\n',
      { flag: 'wx' },
    )
    console.log('Created a game. Run pnpm physics once, then pnpm games dev ' + JSON.stringify(project))
    return
  }

  if (command === 'dev') {
    process.env.IRIS_GAME_DIR = dir
    const { createServer } = await import('vite')
    const port = process.env.PORT ? Number(process.env.PORT) : undefined
    const server = await createServer({ server: { host: '127.0.0.1', port } })
    // The Vite plugin compiles the project. Print the exact root it serves.
    await server.listen()
    console.log(server.resolvedUrls!.local[0] + JSON.parse(server.config.define!.__DEV_GAME__))
    return
  }
  const data = dataProject(dir)
  const sandbox = data ? undefined : sandboxProject(dir)
  if (command === 'pack') {
    const { files } = data ?? sandbox ?? (await buildGame(dir))
    await fresh(output)
    const link = await packHaps(dir, files, output)
    console.log('Packed locally. After publishing, play at ' + link)
    return
  }
  if (data) {
    if (command !== 'check') {
      await fresh(output)
      await writeFile(join(output, 'game.json'), data.files['game.json'], { flag: 'wx' })
    }
    console.log(data.spec.title + ' · ' + data.spec.engine)
    return
  }
  if (sandbox) {
    if (command !== 'check') {
      await fresh(output)
      for (const [name, bytes] of Object.entries(sandbox.files)) {
        const fileDest = join(output, name)
        await mkdir(dirname(fileDest), { recursive: true })
        await writeFile(fileDest, bytes, { flag: 'wx' })
      }
    }
    console.log(sandbox.spec.title + ' · ' + sandbox.spec.engine)
    return
  }
  const { nhash, outputs, files } = await buildGame(dir)
  if (command === 'export') {
    await fresh(output)
    for (const [name, bytes] of Object.entries(files))
      await writeFile(join(output, name), bytes, { flag: 'wx' })
  } else if (command === 'build') {
    await fresh(output)
    await mkdir(join(output, 'blocks'))
    for (const [name, bytes] of outputs) await writeFile(join(output, name), bytes, { flag: 'wx' })
    const pointer = JSON.stringify({ nhash, blocks: './blocks/' }) + '\n'
    await writeFile(join(output, 'game.json'), pointer, { flag: 'wx' })
  }
  console.log('#game=' + nhash)
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
