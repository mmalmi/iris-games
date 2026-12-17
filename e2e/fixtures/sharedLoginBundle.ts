import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

export const SHARED_LOGIN_BUNDLE_ENV = 'IRIS_E2E_SHARED_LOGIN_BUNDLE'

let cachedBundle: Promise<string> | undefined

export async function buildSharedLoginBundle(): Promise<string> {
  const result = await build({
    configFile: false,
    publicDir: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: { entry: fileURLToPath(import.meta.resolve('@iris/identity/sharedLogin')), formats: ['es'] },
    },
  })
  if (!Array.isArray(result)) throw new Error('Expected an in-memory Kit bundle')
  return result[0].output[0].code
}

export async function writeSharedLoginBundle(targetPath: string): Promise<void> {
  const code = await buildSharedLoginBundle()
  await writeFile(targetPath, code, 'utf8')
}

export function loadSharedLoginBundle(): Promise<string> {
  if (!cachedBundle) {
    const prebuiltPath = process.env[SHARED_LOGIN_BUNDLE_ENV]
    cachedBundle = prebuiltPath ? readFile(prebuiltPath, 'utf8') : buildSharedLoginBundle()
  }
  return cachedBundle
}
