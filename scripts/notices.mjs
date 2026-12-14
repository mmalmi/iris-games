import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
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
    !/^(@fips\/|@noble\/|@scure\/|@hashtree\/|@iris\/|@msgpack\/|@fontsource-variable\/|nostr-pubsub(-reconcile)?$|nostr-social-graph$|minidenticons$|nostr-tools$|svelte$|clsx$|esm-env$|markdown-it$|entities$|linkify-it$|mdurl$|punycode\.js$|uc\.micro$)/.test(
      p.name,
    )
  )
    continue
  for (const path of p.paths) {
    const pkg = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'))
    // Iris Kit and @fips/tcp archives declare their licenses in package.json and omit a LICENSE file.
    const license =
      pkg.name.startsWith('@iris/') && pkg.license === 'MIT'
        ? 'Iris Kit (https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-kit) · MIT License\n\n' +
          read('node_modules/nostr-social-graph', /^LICENSE$/).replace(
            /^[\s\S]*?(?=Permission is hereby granted)/,
            '',
          )
        : pkg.name === '@fips/tcp' && pkg.license === '0BSD'
          ? 'FIPS TCP (https://github.com/mmalmi/fips-tcp) · Zero-Clause BSD\n\n' +
            'Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted.\n\n' +
            'THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.'
          : read(path, /^license([.-]mit)?(\.md|\.txt)?$/i)
    include(pkg.name + ' ' + pkg.version, license)
  }
}
const sections = [...groups].map(([text, names]) => names.sort().join(', ') + '\n\n' + text)
writeFileSync('dist/THIRD_PARTY.txt', sections.sort().join('\n\n' + '-'.repeat(60) + '\n\n') + '\n')
