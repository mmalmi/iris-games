import { createSharedLoginAppHelper, type SharedLoginAccount } from '@iris/identity/sharedLogin'

export type Account = SharedLoginAccount
export const home = 'https://worlds.iris.to'
// Preview domains and local development must never request the player's Iris accounts.
export const iris = createSharedLoginAppHelper({ allowedOrigins: [home], extensionWaitMs: 350 })
export const supported = location.origin === home && iris.isEnabled()

export async function restore(signal: AbortSignal) {
  const selected = iris.readSelection()
  if (!supported || selected?.kind !== 'shared' || signal.aborted) return
  const result = await iris.resolveStartupSession({ signal })
  if (result.action === 'activate' && result.account.pubkey === selected.pubkey) return result.account
  // If a profile disappears, don't silently switch to a different person.
  if (result.action === 'activate') await iris.signOut({ localOnly: true })
}
