<script lang="ts">
  import { onMount } from 'svelte'
  import type { Account } from '../accounts'
  import { gamesOrigin } from '../entries'
  import Publisher from '../Publisher.svelte'
  import { publisherDirectory, readSavedSelection } from '../publisher-directory'
  import Icon from '../Icon.svelte'
  export let account: Account | undefined = undefined
  export let sessionViewer: string | null = null
  export let pause: (value: boolean) => void = () => {}
  export let onOpenChange: ((open: boolean) => void) | undefined = undefined
  const request = new AbortController()
  const allowShared = location.origin === gamesOrigin
  let pendingSelection = allowShared ? readSavedSelection() : null
  let modal: HTMLDialogElement
  let open = false
  $: if (account) pendingSelection = null
  $: viewer = account?.pubkey ?? sessionViewer
  onMount(() => {
    try {
      if (localStorage.getItem('iris:shared-login:selection')) {
        void import('../accounts')
          .then((m) => m.restore(request.signal))
          .then((profile) => {
            if (!request.signal.aborted) account = profile
          })
          .catch(() => {})
          .finally(() => {
            if (!request.signal.aborted) pendingSelection = null
          })
      } else {
        pendingSelection = null
      }
    } catch {
      pendingSelection = null
      /* Local storage may be disabled. */
    }
    return () => request.abort()
  })
  export function openModal() {
    request.abort()
    open = true
    onOpenChange?.(true)
    pause(true)
    modal.showModal()
  }
  export function close() {
    if (!open && !modal?.open) return
    modal?.close()
    open = false
    onOpenChange?.(false)
    pause(false)
  }
  export function isOpen() {
    return open
  }
  async function logout() {
    const { iris } = await import('../accounts')
    await iris.signOut({ localOnly: true })
    iris.destroy()
    account = undefined
    close()
  }
</script>

<button
  class="glass profile"
  title={viewer && !account ? 'Playing with your session profile. Sign in to Iris Games' : undefined}
  onclick={openModal}
>
  {#if viewer}
    <Publisher
      own
      pubkey={viewer}
      profile={$publisherDirectory.profiles.get(viewer)}
      fallback={account?.name}
      size={23}
    />
  {:else}
    {pendingSelection ? 'Profile' : 'Sign in'}
  {/if}
</button>
<dialog
  bind:this={modal}
  oncancel={(e) => {
    e.preventDefault()
    close()
  }}
>
  <div class="row title">
    <h2>{account ? 'Profile' : 'Sign in'}</h2>
    <button class="bare" aria-label="Close" onclick={close}><Icon name="close" /></button>
  </div>
  {#if open}
    {#await import('../SignIn.svelte')}
      <div class="signin-loading" role="status">Loading sign-in…</div>
    {:then SignIn}
      <svelte:component
        this={SignIn.default}
        current={account}
        select={(next: Account) => {
          account = next
          close()
        }}
        onSignOut={() => {
          account = undefined
        }}
        back={close}
        allowGuestEdit={false}
      />
      {#if account}<button class="secondary wide" onclick={logout}>Sign out</button>{/if}
    {/await}
  {/if}
</dialog>

<style>
  .signin-loading {
    display: grid;
    place-items: center;
    min-height: 210px;
    color: var(--muted);
    font-size: 14px;
  }
  .profile {
    max-width: 162px;
    display: inline-flex;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  @media (max-width: 500px) {
    .profile {
      padding: 0 13px;
      height: 38px;
      max-width: 95px;
    }
  }
</style>
