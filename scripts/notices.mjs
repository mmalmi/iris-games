import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'

// Produce runtime notices from the same package directories used in the build.
const groups = new Map()
function read(dir, pattern) {
  const name = readdirSync(dir)
    .sort()
    .find((name) => pattern.test(name))
  if (!name) throw Error('Missing license in ' + dir)
  return readFileSync(join(dir, name), 'utf8').trim()
}
function include(name, text) {
  const names = groups.get(text) ?? []
  groups.set(text, [...names, name])
}
const run = (bin, ...args) => JSON.parse(execFileSync(bin, args, { encoding: 'utf8' }))
const packages = Object.values(run('pnpm', 'licenses', 'list', '--prod', '--json')).flat()
for (const p of packages) {
  if (
    !/^(@fips\/|@noble\/|@scure\/|@hashtree\/|@iris\/|@msgpack\/|@fontsource-variable\/|nostr-social-graph$|minidenticons$|nostr-tools$|svelte$|clsx$|esm-env$)/.test(
      p.name,
    )
  )
    continue
  for (const path of p.paths) {
    const pkg = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'))
    // Iris Kit archives declare MIT in their manifests and omit a LICENSE file.
    const license =
      pkg.name.startsWith('@iris/') && pkg.license === 'MIT'
        ? 'Iris Kit (https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-kit) · MIT License\n\n' +
          read('node_modules/nostr-social-graph', /^LICENSE$/).replace(
            /^[\s\S]*?(?=Permission is hereby granted)/,
            '',
          )
        : read(path, /^license(\.md|\.txt)?$/i)
    include(pkg.name + ' ' + pkg.version, license)
  }
}
const crates = run(
  'cargo',
  'metadata',
  '--format-version',
  '1',
  '--manifest-path',
  'engine/Cargo.toml',
  '--locked',
  '--offline',
  '--filter-platform',
  'wasm32-unknown-unknown',
).packages
const apache = read(dirname(crates.find((p) => p.name === 'arrayvec').manifest_path), /^LICENSE-APACHE$/)
for (const crate of crates) {
  if (!crate.source) continue
  const root = dirname(crate.manifest_path),
    name = crate.name + ' ' + crate.version
  include(name, crate.license.includes('Apache-2.0') ? apache : read(root, /^license(-mit|\.txt)?$/i))
  if (crate.license.includes('Unicode-3.0')) include(name, read(root, /^LICENSE-UNICODE$/))
}
const art = JSON.parse(readFileSync('src/materials/sources.json', 'utf8'))
include(
  art.provider + ' · ' + art.license,
  [art.terms, ...new Set(art.files.map((file) => file.asset))].join('\n'),
)
const sections = [...groups].map(([text, names]) => names.sort().join(', ') + '\n\n' + text)
writeFileSync('dist/THIRD_PARTY.txt', sections.sort().join('\n\n' + '-'.repeat(60) + '\n\n') + '\n')
