import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { nsecEncode } from 'nostr-tools/nip19'
import { generateSecretKey } from 'nostr-tools/pure'
import { iris, normalizeSecretKeyInput } from '../src/accounts.ts'

function memoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value)
    },
    removeItem: (key: string) => {
      map.delete(key)
    },
  }
}

test('normalizeSecretKeyInput accepts nsec1 and 64-char hex keys and rejects invalid formats', () => {
  const sk = generateSecretKey()
  const nsec = nsecEncode(sk)
  const hex = Buffer.from(sk).toString('hex')

  assert.equal(normalizeSecretKeyInput(`  ${nsec}  `), nsec)
  assert.equal(normalizeSecretKeyInput(` ${hex.toUpperCase()} `), hex)
  assert.equal(normalizeSecretKeyInput(hex), hex)

  assert.equal(normalizeSecretKeyInput(''), null)
  assert.equal(normalizeSecretKeyInput('   '), null)
  assert.equal(normalizeSecretKeyInput('not-a-key'), null)
  assert.equal(normalizeSecretKeyInput('npub1' + 'a'.repeat(58)), null)
  assert.equal(normalizeSecretKeyInput(hex.slice(0, 63)), null)
  assert.equal(normalizeSecretKeyInput(hex + 'a'), null)
  assert.equal(normalizeSecretKeyInput('g'.repeat(64)), null)
})

test('iris.initFlag honors ?irisLogin query flag and persists preference', () => {
  const storage = memoryStorage()
  let replaced: string | null = null
  const disabled = iris.initFlag({
    href: 'https://games.iris.to/?irisLogin=0',
    storage,
    replaceUrl: (next) => {
      replaced = next
    },
  })
  assert.equal(disabled, false)
  assert.equal(replaced, '/')
  assert.equal(iris.isEnabled(storage), false)

  const enabled = iris.initFlag({
    href: 'https://preview.example/?irisLogin=1',
    storage,
    replaceUrl: (next) => {
      replaced = next
    },
  })
  assert.equal(enabled, true)
  assert.equal(iris.isEnabled(storage), true)
  iris.resetForTests()
})

test('accounts and SignIn wire initFlag, remote signer permissions, backup links, and confirmed removal', () => {
  const accountsSrc = readFileSync(new URL('../src/accounts.ts', import.meta.url), 'utf8')
  const signInSrc = readFileSync(new URL('../src/SignIn.svelte', import.meta.url), 'utf8')

  assert.match(accountsSrc, /iris\.initFlag\(\)/)
  assert.match(signInSrc, /SHARED_LOGIN_REMOTE_SIGNER_PERMISSIONS/)
  assert.match(signInSrc, /requestBrowserSigner\(\{[\s\S]*?permissions:\s*SHARED_LOGIN_REMOTE_SIGNER_PERMISSIONS/)
  assert.match(signInSrc, /confirmRemove=\{true\}/)
  assert.match(signInSrc, /removable:\s*true/)
  assert.match(signInSrc, /iris\.removeAccount\(/)
  assert.match(signInSrc, /manageHref:\s*iris\.getBackupUrl\(/)
  assert.doesNotMatch(signInSrc, /async function importKey[\s\S]*?key = ''[\s\S]*?normalizeSecretKeyInput/)
})
