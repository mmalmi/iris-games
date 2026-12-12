import { readdirSync, readFileSync, writeFileSync } from 'node:fs'

// Only files present in this build can be immutable. A request for a future
// bundle during deployment must never cache a fallback under its hashed URL.
const headers = readFileSync('public/_headers', 'utf8').trimEnd()
const rules = readdirSync('dist/assets')
  .sort()
  .map((file) => {
    if (!/^[\w.-]+-[\w-]{8}\.\w+$/.test(file)) throw Error('Expected hashed asset: ' + file)
    return '/assets/' + file + '\n  Cache-Control: public, max-age=31536000, immutable'
  })
for (const hash of readdirSync('dist/blocks').sort()) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw Error('Expected Hashtree hash')
  rules.push('/blocks/' + hash + '\n  Cache-Control: public, max-age=31536000, immutable')
}
writeFileSync('dist/_headers', [headers, ...rules, ''].join('\n'))
