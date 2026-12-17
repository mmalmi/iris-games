<script lang="ts">
  import { onDestroy, onMount } from 'svelte'
  import type { Account } from '../accounts'
  import { gamesOrigin } from '../entries'
  import Publisher from '../Publisher.svelte'
  import {
    fetchPublisherContext,
    publisherDirectory,
    readSavedSelection,
    watchPublishers,
  } from '../publisher-directory'
  import Icon from '../Icon.svelte'
  export let account: Account | undefined = undefined
  export let sessionViewer: string | null = null
  export let pause: (value: boolean) => void = () => {}
  export let onOpenChange: ((open: boolean) => void) | undefined = undefined
  export let onViewProfile: ((pubkey: string) => void) | undefined = undefined
  const request = new AbortController()
  const allowShared = location.origin === gamesOrigin
  let pendingSelection = allowShared ? readSavedSelection() : null
  let modal: HTMLDialogElement
  let open = false
  let editingProfile = false
  let actionNotice = ''
  let profileFetch: AbortController | undefined
  $: if (account) pendingSelection = null
  $: viewer = account?.pubkey ?? sessionViewer
  $: showSignInHighlight = !viewer && !pendingSelection
  $: if (!viewer) {
    editingProfile = false
    actionNotice = ''
  }
  $: loadViewerProfile(viewer)
  function loadViewerProfile(pubkey: string | null) {
    profileFetch?.abort()
    profileFetch = undefined
    if (!pubkey) return
    watchPublishers([pubkey])
    const controller = new AbortController()
    profileFetch = controller
    void fetchPublisherContext([pubkey], AbortSignal.any([controller.signal, AbortSignal.timeout(4500)]), {
      includeViewerLists: false,
      force: true,
      cache: 'network-only',
    }).catch(() => {})
  }
  onDestroy(() => profileFetch?.abort())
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
    editingProfile = false
    actionNotice = ''
    open = true
    onOpenChange?.(true)
    pause(true)
    modal.showModal()
  }
  export function close() {
    if (!open && !modal?.open) return
    modal?.close()
    open = false
    editingProfile = false
    actionNotice = ''
    onOpenChange?.(false)
    pause(false)
  }
  export function isOpen() {
    return open
  }
  function onDialogClick(e: MouseEvent) {
    if (e.target !== modal) return
    const r = modal.getBoundingClientRect()
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
      close()
    }
  }
  async function logout() {
    const { iris } = await import('../accounts')
    await iris.signOut({ localOnly: true })
    iris.destroy()
    account = undefined
    editingProfile = false
    close()
  }
</script>

<button
  class="glass profile"
  class:signin={showSignInHighlight}
  title={viewer
    ? account
      ? 'Your profile — edit or switch account'
      : 'Playing with your session profile. Edit or sign in to Iris Games'
    : undefined}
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
  {:else if pendingSelection}
    Profile
  {:else}
    <Icon name="user" size={16} /><span>Sign in</span>
  {/if}
</button>
<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_noninteractive_element_interactions -->
<dialog
  bind:this={modal}
  aria-label={editingProfile && viewer ? 'Edit profile' : viewer ? 'Your profile' : 'Sign in'}
  onclick={onDialogClick}
  oncancel={(e) => {
    e.preventDefault()
    close()
  }}
>
  <div class="row title">
    <h2>{editingProfile && viewer ? 'Edit profile' : viewer ? 'Your profile' : 'Sign in'}</h2>
    <button class="bare" aria-label="Close" onclick={close}><Icon name="close" /></button>
  </div>
  {#if open}
    {#if editingProfile && viewer}
      <div class="edit-profile-wrap">
        {#await import('../ProfileEditor.svelte')}
          <div class="signin-loading" role="status">Loading profile editor…</div>
        {:then { default: ProfileEditor }}
          <ProfileEditor
            pubkey={viewer}
            compact
            onCancel={() => (editingProfile = false)}
            onSaved={(_ev, fields) => {
              if (account && fields.name) account = { ...account, name: fields.name }
              actionNotice = 'Profile saved.'
              editingProfile = false
            }}
          />
        {:catch}
          <p role="alert">Couldn’t load profile editor.</p>
        {/await}
      </div>
    {:else}
      {#if viewer}
        <div class="profile-actions" class:single={!onViewProfile}>
          {#if onViewProfile}
            <button
              type="button"
              class="view-profile-btn"
              data-testid="account-view-profile"
              onclick={() => {
                const pk = viewer
                if (!pk) return
                close()
                onViewProfile(pk)
              }}
            >
              <Icon name="user" size={16} />
              View profile
            </button>
          {/if}
          <button
            type="button"
            class="edit-profile-btn"
            data-testid="account-edit-profile"
            onclick={() => {
              actionNotice = ''
              editingProfile = true
            }}
          >
            <Icon name="pen" size={16} />
            Edit profile
          </button>
        </div>
        {#if actionNotice}
          <p class="profile-notice" data-testid="overlay-profile-notice" role="status">{actionNotice}</p>
        {/if}
      {/if}
      {#await import('../SignIn.svelte')}
        <div class="signin-loading" role="status">Loading sign-in…</div>
      {:then SignIn}
        <svelte:component
          this={SignIn.default}
          current={account}
          select={(next: Account) => {
            account = next
            editingProfile = false
            close()
          }}
          onSignOut={() => {
            account = undefined
            editingProfile = false
          }}
          back={close}
          allowGuestEdit={false}
        />
        {#if account}<button class="secondary wide signout" onclick={logout}>Sign out</button>{/if}
      {:catch}
        <p role="alert">Couldn’t load sign-in. Reload after your game if Iris Games updated.</p>
      {/await}
    {/if}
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
  .profile.signin {
    max-width: none;
    background: var(--green);
    color: #101709;
    font-weight: 650;
    box-shadow: none;
  }
  .profile.signin:hover {
    background: #e2ffa3;
    color: #101709;
  }
  .profile-actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
    margin-bottom: 14px;
  }
  .profile-actions.single {
    grid-template-columns: minmax(0, 1fr);
  }
  .view-profile-btn,
  .edit-profile-btn {
    width: 100%;
    min-width: 0;
    height: 42px;
    padding: 0 14px;
    gap: 8px;
    font-size: 15px;
    border-radius: 999px;
  }
  .view-profile-btn {
    font-weight: 600;
    color: white;
    background: #ffffff14;
    border: 1px solid #ffffff1c;
  }
  .view-profile-btn:hover {
    background: #ffffff24;
  }
  .edit-profile-btn {
    font-weight: 640;
    color: #101709;
    background: var(--green);
  }
  .edit-profile-btn:hover {
    background: #e2ffa3;
  }
  .signout {
    margin-top: 12px;
  }
  .profile-notice {
    margin: -4px 0 12px;
    font-size: 13.5px;
    color: var(--green);
  }
  @media (max-width: 500px) {
    .profile {
      padding: 0 13px;
      height: 38px;
      max-width: 95px;
    }
    .profile.signin {
      max-width: none;
    }
  }
  @media (max-width: 380px) {
    .view-profile-btn,
    .edit-profile-btn {
      padding: 0 10px;
      font-size: 14px;
      gap: 6px;
    }
  }
</style>
