<script lang="ts">
  import { onDestroy, onMount } from 'svelte'
  import { SHARED_LOGIN_REMOTE_SIGNER_PERMISSIONS } from '@iris/identity/sharedLogin'
  import AccountSwitcher, { type AccountSwitcherAccount } from '@iris/svelte-ui/AccountSwitcher.svelte'
  import Avatar from '@iris/svelte-ui/Avatar.svelte'
  import Name from '@iris/svelte-ui/Name.svelte'
  import { DEFAULT_IMGPROXY_SETTINGS } from '@iris/svelte-ui/imgproxy'
  import { getProfileDisplayName, getProfileName } from '@iris/svelte-ui/profile'
  import { iris, normalizeSecretKeyInput, supported, type Account } from './accounts'
  import { gamesOrigin } from './entries'
  import { fetchPublisherContext, publisherDirectory, watchPublishers } from './publisher-directory'

  interface Props {
    current?: Account
    select: (account: Account) => void
    onSignOut?: () => void | Promise<void>
    back: () => void
    allowGuestEdit?: boolean
  }

  let { current, select, onSignOut, back, allowGuestEdit = true }: Props = $props()

  // Route external profile pictures through Iris imgproxy only (matches CSP img-src).
  const imgProxy = { ...DEFAULT_IMGPROXY_SETTINGS, enabled: true, fallbackToOriginal: false }

  let profiles = $state<Account[]>([])
  let loading = $state(supported)
  let failed = $state(false)
  let busy = $state(false)
  let creating = $state(false)
  let name = $state('')
  let key = $state('')
  let error = $state('')
  let keyError = $state('')
  let extensionAvailable = $state(false)
  const controller = new AbortController()
  const { signal } = controller
  let signupRequestId = ''
  onDestroy(() => controller.abort())
  onMount(() => {
    if (supported) void refresh()
  })

  function accountBadge(method: Account['method']): string | undefined {
    if (method === 'extension') return 'Extension'
    if (method === 'nip46') return 'Remote'
    return undefined
  }

  function removeConfirmMessage(account: Account): string {
    if (!account.method || account.method === 'nsec') {
      return 'Remove this profile from Iris Login in this browser? Make sure your secret key is backed up first.'
    }
    return 'Remove this profile from Iris Login in this browser?'
  }

  const switcherAccounts = $derived<AccountSwitcherAccount[]>(
    profiles.map((p) => {
      const profile = $publisherDirectory.profiles.get(p.pubkey) ?? null
      return {
        id: p.pubkey,
        name: getProfileDisplayName(profile, p.pubkey, undefined, p.name),
        badge: accountBadge(p.method),
        avatarKey: p.pubkey,
        current: p.pubkey === current?.pubkey,
        removable: true,
        removeConfirmMessage: removeConfirmMessage(p),
        manageHref: iris.getBackupUrl(p.npub),
        manageLabel: !p.method || p.method === 'nsec' ? 'Backup' : 'Manage',
      }
    }),
  )

  async function refresh() {
    loading = true
    failed = false
    try {
      profiles = (await iris.getSession({ signal, timeoutMs: 5000 })).accounts
      const extension = (window as Window & { nostr?: { getPublicKey?: unknown; signEvent?: unknown } }).nostr
      extensionAvailable =
        typeof extension?.getPublicKey === 'function' && typeof extension.signEvent === 'function'
      const pubkeys = profiles.map((p) => p.pubkey)
      if (pubkeys.length && !signal.aborted) {
        watchPublishers(pubkeys)
        void fetchPublisherContext(pubkeys, signal, { includeViewerLists: false }).catch(() => {})
      }
    } catch {
      failed = true
    } finally {
      loading = false
    }
  }

  async function run(action: () => Promise<Account | null | undefined>): Promise<boolean> {
    if (busy) return false
    busy = true
    error = keyError = ''
    try {
      const account = await action()
      if (account === null) throw new Error()
      if (account && !signal.aborted) {
        select(account)
        return true
      }
      return false
    } catch {
      error = 'Could not sign in. Please try again.'
      return false
    } finally {
      busy = false
    }
  }

  function choose(id: string) {
    const profile = profiles.find((p) => p.pubkey === id)
    if (!profile) return
    void run(async () => {
      if (profile.method === 'extension') {
        const actual = await iris.getClient().getPublicKey(id, { signal })
        if (actual !== id) throw new Error()
      }
      const nextName = getProfileName($publisherDirectory.profiles.get(id)) || profile.name
      await iris.selectSharedAccount(id, { name: nextName, signal })
      return nextName ? { ...profile, name: nextName } : profile
    })
  }
  async function remote() {
    const { requestBrowserSigner } = await import('@iris/identity/browserSigner')
    const session = await requestBrowserSigner({
      name: 'Iris Games',
      permissions: SHARED_LOGIN_REMOTE_SIGNER_PERMISSIONS,
      signal,
    })
    if (session) return iris.importRemoteSigner(session, { signal })
  }
  async function importKey(value: string): Promise<boolean> {
    if (busy) return false
    error = ''
    keyError = ''
    const normalized = normalizeSecretKeyInput(value)
    if (!normalized) {
      keyError = 'Enter a secret key (nsec1… or 64-character hex).'
      return false
    }
    const ok = await run(() => iris.importNsec(normalized, { signal }))
    if (ok) {
      key = ''
      return true
    }
    if (error) {
      keyError = 'Check your secret key and try again.'
      error = ''
    }
    return false
  }
  async function handleRemove(item: AccountSwitcherAccount) {
    if (busy) return
    error = ''
    const wasActive = item.id === current?.pubkey
    let removed = false
    try {
      removed = await iris.removeAccount(item.id, { signal })
    } catch {
      removed = false
    }
    if (!removed) {
      if (!signal.aborted) error = 'Could not remove this profile. Please try again.'
      return
    }
    if (wasActive) {
      await iris.signOut({ localOnly: true }).catch(() => {})
      if (!signal.aborted) await onSignOut?.()
    }
    if (!signal.aborted) {
      await refresh()
    }
  }
</script>

<div class="account" class:supported>
  {#if !supported}
    <p>Shared profiles are available on <a href={gamesOrigin}>games.iris.to</a>.</p>
  {:else if loading}
    <div class="account-loading">
      <p role="status">Looking for Iris profiles…</p>
    </div>
  {:else if failed}
    <p role="alert">Couldn’t reach Iris Login. You can still play as a guest.</p>
    <button class="secondary wide" onclick={refresh}>Try again</button>
  {:else if creating}
    <form
      onsubmit={(e) => {
        e.preventDefault()
        const requestId = signupRequestId || (signupRequestId = crypto.randomUUID())
        void run(async () => {
          const created = await iris.createAccount({ name: name.trim(), signupRequestId: requestId, signal })
          if (created) {
            signupRequestId = ''
            creating = false
            name = ''
          }
          return created
        })
      }}
    >
      <label
        >What’s your name?<input
          autocomplete="nickname"
          maxlength="32"
          bind:value={name}
          placeholder="Optional"
        /></label
      >
      <p>This creates an Iris profile you can use in other Iris apps.</p>
      {#if error}<p role="alert">{error}</p>{/if}
      <button class="accent wide" disabled={busy}>{busy ? 'Creating…' : 'Create profile'}</button>
      <button
        class="wide"
        type="button"
        disabled={busy}
        onclick={() => {
          creating = false
          error = ''
        }}>Back</button
      >
    </form>
  {:else}
    <fieldset disabled={busy}>
      <AccountSwitcher
        accounts={switcherAccounts}
        confirmRemove={true}
        onSelect={(p) => choose(p.id)}
        onRemove={handleRemove}
        onCreateProfile={() => {
          creating = true
          signupRequestId = crypto.randomUUID()
          name = ''
          error = keyError = key = ''
        }}
        {extensionAvailable}
        onExtensionLogin={() => {
          void run(() => iris.registerExtension(undefined, { signal }))
        }}
        onRemoteSignerLogin={() => {
          void run(remote)
        }}
        actionError={error}
        addFormCollapsible
        addToggleLabel="Sign in with a key"
        inputLabel="Secret key"
        inputType="password"
        inputHelp="Iris Login saves this profile for use across Iris apps."
        addLabel="Sign in"
        inputValue={key}
        onInput={(v) => {
          key = v
          keyError = ''
        }}
        onAdd={importKey}
        onCancelAdd={() => {
          key = keyError = ''
        }}
        error={keyError}
        addBusy={busy}
      >
        {#snippet accountAvatar(item)}
          {@const pubProfile = $publisherDirectory.profiles.get(item.id) ?? null}
          <Avatar
            pubkey={item.avatarKey ?? item.id}
            profile={pubProfile}
            name={item.name}
            fallbackName={item.name}
            size={32}
            saturation={62}
            lightness={58}
            {imgProxy}
            loadOriginalIfProxyFails={false}
            class="account-row-avatar"
          />
        {/snippet}
        {#snippet accountName(item)}
          {@const saved = profiles.find((p) => p.pubkey === item.id)}
          {@const pubProfile = $publisherDirectory.profiles.get(item.id) ?? null}
          <Name
            pubkey={item.id}
            profile={pubProfile}
            name={getProfileName(pubProfile) || saved?.name || undefined}
          />
        {/snippet}
      </AccountSwitcher>
    </fieldset>
    {#if busy}<p role="status">Connecting…</p>{/if}
  {/if}
  {#if !creating && allowGuestEdit}
    <button class="wide guest" onclick={back}>{current ? 'Back to explorer' : 'Customize guest'}</button>
  {/if}
</div>

<style>
  .account {
    --text: white;
    --text-muted: var(--muted);
    --surface: #12152c;
    --surface-raised: #070a1f;
    --control-bg: #ffffff10;
    --control-hover: #ffffff1e;
    --control-selected-bg: #d5ff7814;
    --control-border: #ffffff16;
    --accent: var(--green);
    --accent-contrast: #15200a;
    --danger-text: #ffbcb8;
  }
  .account.supported {
    min-height: 210px;
  }
  .account-loading {
    min-height: 180px;
    display: grid;
    place-items: center;
  }
  .account form {
    display: block;
  }
  .account fieldset {
    border: 0;
    margin: 0;
    padding: 0;
    min-width: 0;
  }
  .account :global(.account-action-button) {
    border-radius: 24px;
    font-weight: 580;
  }
  .account :global(.account-row-text small),
  .account :global(input) {
    margin: 0;
  }
  .account :global(.account-row-text small) {
    font-size: 12px;
  }
  .account :global(.account-list:empty),
  .account :global(.account-row-actions:empty) {
    display: none;
  }
  .account :global(.account-row-avatar) {
    width: 32px;
    height: 32px;
    border-radius: 999px;
    overflow: hidden;
    background: #1c203a;
  }
  .account :global(.account-select-button) {
    height: auto;
  }
  .guest {
    color: var(--muted);
    margin-top: 12px;
    border-top: 1px solid var(--line);
    border-radius: 0;
    padding: 16px 0 0;
  }
  .guest:hover {
    color: white;
    background: none;
  }
  a {
    color: var(--green);
  }
</style>
