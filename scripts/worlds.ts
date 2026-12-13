import { constants, copyFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { buildGame } from './game-pack.ts'

const usage = `pnpm games new <projectDir>
pnpm games check <projectDir>
pnpm games export <projectDir> [outputDir]
pnpm games build <projectDir> [outputDir]
pnpm games dev <projectDir>

Export writes the four game files. Build writes a pointer and a directory of Hashtree blocks.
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
    !['new', 'check', 'build', 'export', 'dev'].includes(command) ||
    !project ||
    (dest !== undefined && (!['build', 'export'].includes(command) || !dest)) ||
    rest.length
  )
    throw Error(usage)
  const dir = resolve(project)
  const output = dest ? resolve(dest) : join(dir, 'dist')
  // Resolve user paths before selecting the trusted Vite config and assets.
  process.chdir(resolve(import.meta.dirname, '..'))
  if (command === 'new') {
    await fresh(dir)
    for (const file of ['game.json', 'world.json', 'rules.rs']) {
      await copyFile(join('examples/star-run', file), join(dir, file), constants.COPYFILE_EXCL)
    }
    console.log('Created a game. Run pnpm physics once, then pnpm games dev ' + JSON.stringify(project))
    return
  }

  if (command === 'dev') {
    process.env.IRIS_GAME_DIR = dir
    const { createServer } = await import('vite')
    const port = process.env.PORT ? Number(process.env.PORT) : undefined
    const server = await createServer({ server: { host: '127.0.0.1', port } })
    // The Vite plugin compiles the project. Print the exact root it serves.
    const nhash = JSON.parse(server.config.define!.__GAME_NHASH__)
    await server.listen()
    console.log(server.resolvedUrls!.local[0] + '#game=' + nhash)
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
