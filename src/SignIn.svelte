<script lang="ts">
  import { onDestroy, onMount } from 'svelte'
  import AccountSwitcher from '@iris/svelte-ui/AccountSwitcher.svelte'
  import { coolName } from '@iris/svelte-ui/profile'
  import { iris, supported, type Account } from './accounts'
  import { gamesOrigin, onGames } from './entries'

  export let current: Account | undefined
  export let select: (account: Account) => void
  export let back: () => void
  export let allowGuestEdit = true

  let profiles: Account[] = []
  let loading = supported,
    failed = false,
    busy = false,
    creating = false
  let name = '',
    key = '',
    error = '',
    keyError = ''
  let extensionAvailable = false
  const controller = new AbortController()
  const { signal } = controller
  const signupRequestId = crypto.randomUUID()
  onDestroy(() => controller.abort())
  onMount(() => {
    if (supported) void refresh()
  })

  async function refresh() {
    loading = true
    failed = false
    try {
      profiles = (await iris.getSession({ signal, timeoutMs: 5000 })).accounts
      const extension = (window as Window & { nostr?: { getPublicKey?: unknown; signEvent?: unknown } }).nostr
      extensionAvailable =
        typeof extension?.getPublicKey === 'function' && typeof extension.signEvent === 'function'
    } catch {
      failed = true
    } finally {
      loading = false
    }
  }

  async function run(action: () => Promise<Account | null | undefined>) {
    if (busy) return
    busy = true
    error = keyError = ''
    try {
      const account = await action()
      if (account === null) throw new Error()
      if (account && !signal.aborted) select(account)
    } catch {
      error = 'Could not sign in. Please try again.'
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
      await iris.selectSharedAccount(id, { name: profile.name, signal })
      return profile
    })
  }
  async function remote() {
    const { requestBrowserSigner } = await import('@iris/identity/browserSigner')
    const session = await requestBrowserSigner({ name: onGames ? 'Iris Games' : 'Iris Worlds', signal })
    if (session) return iris.importRemoteSigner(session, { signal })
  }
  async function importKey(value: string) {
    if (busy) return
    error = ''
    key = ''
    if (!value.trim().startsWith('nsec1')) {
      keyError = 'Enter a secret key starting with nsec1.'
      return
    }
    await run(() => iris.importNsec(value.trim(), { signal }))
    if (error) {
      keyError = 'Check your secret key and try again.'
      error = ''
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
        void run(() => iris.createAccount({ name: name.trim(), signupRequestId, signal }))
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
        accounts={profiles.map((p) => ({
          id: p.pubkey,
          name: p.name || coolName(p.pubkey),
          avatarKey: p.pubkey,
          current: p.pubkey === current?.pubkey,
          removable: false,
        }))}
        onSelect={(p) => choose(p.id)}
        onCreateProfile={() => {
          creating = true
          error = keyError = key = ''
        }}
        {extensionAvailable}
        onExtensionLogin={() => run(() => iris.registerExtension(undefined, { signal }))}
        onRemoteSignerLogin={() => run(remote)}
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
      />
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
  .account :global(.account-row) {
    grid-template-columns: minmax(0, 1fr);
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
