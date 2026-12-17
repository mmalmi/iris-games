import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SHARED_LOGIN_BUNDLE_ENV, writeSharedLoginBundle } from './fixtures/sharedLoginBundle'

export default async function globalSetup() {
  const dir = mkdtempSync(join(tmpdir(), 'iris-e2e-kit-'))
  const bundlePath = join(dir, 'shared-login.mjs')
  await writeSharedLoginBundle(bundlePath)
  process.env[SHARED_LOGIN_BUNDLE_ENV] = bundlePath
  return () => {
    rmSync(dir, { recursive: true, force: true })
  }
}
