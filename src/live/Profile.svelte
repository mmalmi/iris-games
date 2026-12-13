<script lang="ts">
  import { onMount } from 'svelte'
  import type { Account } from '../accounts'
  import Icon from '../Icon.svelte'
  export let account: Account | undefined = undefined
  export let pause: (value: boolean) => void = () => {}
  const request = new AbortController()
  let modal: HTMLDialogElement
  let open = false
  onMount(() => {
    try {
      if (localStorage.getItem('iris:shared-login:selection')) {
        void import('../accounts')
          .then((m) => m.restore(request.signal))
          .then((profile) => {
            if (!request.signal.aborted) account = profile
          })
          .catch(() => {})
      }
    } catch {
      /* Local storage may be disabled. */
    }
    return () => request.abort()
  })
  function close() {
    modal.close()
    pause(false)
    open = false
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
  onclick={() => {
    request.abort()
    open = true
    pause(true)
    modal.showModal()
  }}>{account?.name || (account ? 'Profile' : 'Sign in')}</button
>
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
    {#await import('../SignIn.svelte') then SignIn}
      <svelte:component
        this={SignIn.default}
        current={account}
        select={(next: Account) => {
          account = next
          close()
        }}
        back={close}
        allowGuestEdit={false}
      />
    {/await}
    {#if account}<button class="secondary wide" onclick={logout}>Sign out</button>{/if}
  {/if}
</dialog>

<style>
  .profile {
    max-width: 125px;
    display: block;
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
