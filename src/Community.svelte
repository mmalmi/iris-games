<script lang="ts">
  import { onDestroy, tick } from 'svelte'
  import type { Account } from './accounts'
  import { profileHref } from './entries'
  import { socialShortcut, type SocialTab } from './shortcuts'
  import type { SessionChatBinding } from './SessionChat.svelte'
  import Icon from './Icon.svelte'
  import Invite from './Invite.svelte'
  export let game: string, link: string
  export let sessionViewer: string | null = null
  export let inviteMode: 'session' | 'guest' | 'game' = 'game'
  export let setupMultiplayer: (() => void) | undefined = undefined
  export let sessionChat: SessionChatBinding | undefined = undefined
  export let choices: { name: string; link: string }[] = []
  let selection = ''
  $: target = choices.find((c) => c.link === selection) ?? { name: game, link }
  export let store = false,
    overlayOnly = false,
    manageOverlayKey = true,
    disabled = false
  export let account: Account | undefined = undefined
  export let pause: (active: boolean) => void = () => {}
  export let onOpenProfile: ((pubkey: string, fallbackName?: string) => void) | undefined = undefined
  export let onOpenProfilePage: ((pubkey: string) => void) | undefined = undefined
  $: tabs = sessionChat ? (['chat', 'friends', 'invite'] as const) : (['friends', 'invite'] as const)
  const names = { chat: 'Chat', friends: 'Friends', invite: 'Invite', login: 'Sign in' }
  const keys: Record<SocialTab, string> = { chat: 'T', friends: 'P', invite: 'J' }
  let panel: SocialTab | 'login' = 'friends',
    dialog: HTMLDialogElement
  let chatRef: { focusInput?: () => void } | undefined
  let chatPromise: Promise<typeof import('./SessionChat.svelte')> | undefined
  let signInPromise: Promise<typeof import('./SignIn.svelte')> | undefined
  let chatLoadFailed = false
  let signInLoadFailed = false
  function loadChat() {
    chatLoadFailed = false
    chatPromise = import('./SessionChat.svelte').catch((err) => {
      chatLoadFailed = true
      throw err
    })
  }
  function loadSignIn() {
    signInLoadFailed = false
    signInPromise = import('./SignIn.svelte').catch((err) => {
      signInLoadFailed = true
      throw err
    })
  }
  $: if (chatStarted && sessionChat && !chatPromise) loadChat()
  $: if (active && panel === 'login' && !signInPromise) loadSignIn()
  let active = false,
    chatStarted = false,
    standaloneLogin = false,
    editingProfile = false
  let dmPubkey: string | null = null
  let request: AbortController | undefined
  function restore() {
    if (!store || account || request) return
    try {
      if (!localStorage.getItem('iris:shared-login:selection')) return
      request = new AbortController()
      const { signal } = request
      void import('./accounts')
        .then((m) => m.restore(signal))
        .then((profile) => {
          if (!signal.aborted) account = profile
        })
        .catch(() => {})
    } catch {
      /* Guest play stays available. */
    }
  }
  onDestroy(() => request?.abort())
  function login() {
    request?.abort()
    standaloneLogin = false
    editingProfile = false
    panel = 'login'
  }
  async function logout() {
    const { iris } = await import('./accounts')
    await iris.signOut({ localOnly: true })
    iris.destroy()
    account = undefined
    editingProfile = false
    if (standaloneLogin) close()
  }
  export function close() {
    if (!active && !dialog?.open) return
    dialog?.close()
    active = false
    standaloneLogin = false
    editingProfile = false
    pause(false)
  }
  export function isOpen() {
    return active
  }
  export function isChatOpen() {
    return active && panel === 'chat'
  }
  export function show(tab: SocialTab | 'login', force = false) {
    if (tab === 'chat' && !sessionChat) return
    if (!active) {
      if (!force && document.querySelector('dialog[open]')) return
      selection = link
      standaloneLogin = tab === 'login'
      pause(true)
      active = true
      if (!dialog.open) dialog.showModal()
    } else if (tab !== 'login') {
      standaloneLogin = false
    }
    panel = tab
    editingProfile = false
    if (tab === 'friends') restore()
    if (tab === 'login' && signInLoadFailed) loadSignIn()
    if (tab === 'chat') {
      chatStarted = true
      if (chatLoadFailed) loadChat()
      sessionChat?.onClearUnread?.()
      void tick().then(() => chatRef?.focusInput?.())
    }
    dialog.scrollTop = 0
  }
  export function openDirectMessage(pubkey: string, force = false) {
    dmPubkey = pubkey
    show('friends', force)
  }
  function keyboard(e: KeyboardEvent) {
    if (disabled) return
    if (active && e.key === 'Escape' && !e.defaultPrevented) {
      const openDialogs = document.querySelectorAll('dialog[open]')
      if (openDialogs[openDialogs.length - 1] !== dialog) return
      e.preventDefault()
      close()
      return
    }
    if (!manageOverlayKey && e.shiftKey && e.code === 'Tab') return
    if (overlayOnly) {
      if (manageOverlayKey && e.shiftKey && e.code === 'Tab' && !e.repeat && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault()
        if (active) close()
        else show('friends')
      }
      return
    }
    const tab = socialShortcut(e)
    if (!tab || (tab === 'chat' && !sessionChat)) return
    e.preventDefault()
    show(tab)
  }
  function onDialogClick(e: MouseEvent) {
    if (e.target !== dialog) return
    const r = dialog.getBoundingClientRect()
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
      close()
    }
  }
</script>

<svelte:window onkeydown={keyboard} />
<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_noninteractive_element_interactions -->
<dialog
  class:game-sheet={overlayOnly}
  aria-label={panel === 'login' && account ? (editingProfile ? 'Edit profile' : 'Your profile') : names[panel]}
  bind:this={dialog}
  onclick={onDialogClick}
  oncancel={(e) => {
    e.preventDefault()
    close()
  }}
>
  <div class="head">
    <h2>
      {panel === 'invite'
        ? 'Invite to play'
        : panel === 'login' && account
          ? editingProfile
            ? 'Edit profile'
            : 'Your profile'
          : names[panel]}
    </h2>
    <button aria-label="Close" onclick={close}><Icon name="close" /></button>
  </div>
  {#if panel !== 'login'}
    <div class="switch">
      {#each tabs as tab}
        <button aria-pressed={tab === panel} onclick={() => show(tab)}
          >{names[tab]}<kbd>{keys[tab]}</kbd></button
        >
      {/each}
    </div>
  {/if}
  {#if chatStarted && sessionChat && chatPromise}
    <div hidden={panel !== 'chat'}>
      <p>{game}</p>
      {#await chatPromise}
        <div class="panel-loading chat-loading" role="status">Loading chat…</div>
      {:then SessionChat}
        <svelte:component
          this={SessionChat.default}
          bind:this={chatRef}
          messages={sessionChat.messages}
          status={sessionChat.status}
          peers={sessionChat.peers}
          active={active && panel === 'chat'}
          onSend={sessionChat.send}
          onSetupMultiplayer={setupMultiplayer
            ? () => {
                close()
                setupMultiplayer?.()
              }
            : undefined}
          onInvite={() => show('invite')}
          {onOpenProfile}
          onClearUnread={sessionChat.onClearUnread}
          hudChat={sessionChat.hudChat}
          onToggleHudChat={sessionChat.onToggleHudChat}
          voiceListen={sessionChat.voiceListen}
          voiceSpeak={sessionChat.voiceSpeak}
          voicePermissionPending={sessionChat.voicePermissionPending}
          micMode={sessionChat.micMode}
          micDeviceId={sessionChat.micDeviceId}
          onSelectMicDevice={sessionChat.onSelectMicDevice}
          onToggleVoiceListen={sessionChat.onToggleVoiceListen}
          onToggleVoiceSpeak={sessionChat.onToggleVoiceSpeak}
          onToggleMicMode={sessionChat.onToggleMicMode}
          voiceError={sessionChat.voiceError}
        />
      {:catch}<p role="alert">Chat unavailable. Reload after your game if Iris Games updated.</p>{/await}
    </div>
  {/if}
  {#if active}
    {#if panel === 'login' && editingProfile && account}
      <div class="edit-profile-wrap">
        {#await import('./ProfileEditor.svelte')}
          <div class="panel-loading login-loading" role="status">Loading profile editor…</div>
        {:then { default: ProfileEditor }}
          <ProfileEditor
            pubkey={account.pubkey}
            compact
            onCancel={() => (editingProfile = false)}
            onSaved={(_ev, fields) => {
              if (account && fields.name) account = { ...account, name: fields.name }
              editingProfile = false
            }}
          />
        {:catch}<p role="alert">Couldn’t load profile editor.</p>{/await}
      </div>
    {:else if panel === 'login' && signInPromise}
      {#if account}
        <div class="profile-actions">
          <a
            class="view-profile-btn"
            href={profileHref({ author: account.pubkey })}
            data-testid="account-view-profile"
            onclick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0 || !onOpenProfilePage || !account)
                return
              e.preventDefault()
              const pk = account.pubkey
              close()
              onOpenProfilePage(pk)
            }}
          >
            <Icon name="user" size={16} />
            View profile
          </a>
          <button
            class="edit-profile-btn"
            type="button"
            data-testid="account-edit-profile"
            onclick={() => (editingProfile = true)}
          >
            <Icon name="pen" size={16} />
            Edit profile
          </button>
        </div>
      {/if}
      {#await signInPromise}
        <div class="panel-loading login-loading" role="status">Loading sign-in…</div>
      {:then SignIn}
        <svelte:component
          this={SignIn.default}
          current={account}
          select={(next: Account) => {
            account = next
            if (standaloneLogin) close()
            else show('friends')
          }}
          onSignOut={() => {
            account = undefined
            editingProfile = false
          }}
          back={() => (standaloneLogin ? close() : show('friends'))}
          allowGuestEdit={false}
        />
        {#if account}
          <button class="signout" type="button" onclick={logout}>Sign out</button>
        {/if}
      {:catch}<p role="alert">Couldn’t load sign-in.</p>{/await}
    {:else if panel !== 'chat'}
      {#if choices.length}
        <label
          >Invite to play<select bind:value={selection}
            >{#each choices as item}<option value={item.link}>{item.name}</option>{/each}</select
          ></label
        >
      {:else if panel === 'invite'}
        {#if inviteMode === 'session'}
          <p>Anyone with access can use this link to join this <strong>{game}</strong> session.</p>
        {:else if inviteMode === 'guest'}
          <p>This link opens <strong>{game}</strong>. Ask the host for a link to this session.</p>
        {:else if setupMultiplayer}
          <p>Host a session to play together, or share the game link below for separate games.</p>
          <button class="pick" onclick={() => { close(); setupMultiplayer?.() }}>
            <Icon name="friends" />Set up multiplayer
          </button>
        {:else}
          <p>Share <strong>{game}</strong> with a friend.</p>
        {/if}
      {/if}
      <Invite
        link={target.link}
        game={target.name}
        viewer={account?.pubkey ?? sessionViewer}
        linkSummary={overlayOnly && panel === 'friends'
          ? inviteMode === 'session' ? 'Share session invite' : 'Share game link'
          : ''}
        {login}
        friends={panel === 'friends'}
        {dmPubkey}
        onClearDm={() => (dmPubkey = null)}
        {onOpenProfile}
      />
      {#if store && panel === 'friends' && account}
        <div class="head">
          <button onclick={login}>{account.name || 'Switch profile'}</button><button onclick={logout}
            >Sign out</button
          >
        </div>
      {/if}
      {#if panel === 'invite'}<button class="pick" onclick={() => show('friends')}
          ><Icon name="friends" />Choose a friend</button
        >{/if}
    {/if}
  {/if}
</dialog>

<style>
  dialog :global(.account) {
    margin-top: 16px;
  }
  dialog :global(.account .wide) {
    display: block;
    font: inherit;
    width: 100%;
    cursor: pointer;
    color: white;
    background: #ffffff12;
    border: 0;
    border-radius: 25px;
    padding: 11px;
    margin-top: 10px;
  }
  dialog :global(.account .wide.accent) {
    color: #101123;
    background: var(--green);
  }
  dialog :global(.account form input) {
    display: block;
    box-sizing: border-box;
    width: 100%;
    padding: 10px;
    border: 1px solid #ffffff1a;
    border-radius: 12px;
    color: white;
    background: #0002;
    font: inherit;
  }
  dialog {
    --green: #d5ff78;
    --line: #ffffff2e;
    --muted: #b9bdd4;
    box-sizing: border-box;
    width: min(420px, 94%);
    margin: clamp(12px, 5dvh, 56px) auto auto;
    max-height: calc(100dvh - 2 * clamp(12px, 5dvh, 56px));
    padding: 22px;
    border-radius: 22px;
    color: white;
    background: #181a30;
    border: 1px solid #ffffff20;
    font:
      450 16px/1.35 var(--font-ui, 'Outfit Variable', 'Outfit Fallback', sans-serif);
    color-scheme: dark;
    overflow-wrap: anywhere;
  }
  .panel-loading {
    display: grid;
    place-items: center;
    color: var(--muted);
    font-size: 14px;
  }
  .chat-loading {
    min-height: calc(clamp(110px, 26dvh, 230px) + 215px);
  }
  .login-loading {
    min-height: 210px;
  }
  dialog:focus {
    outline: none;
  }
  dialog::backdrop {
    background: #03041ab8;
    backdrop-filter: blur(8px);
  }
  label {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-size: 15px;
    color: var(--muted);
  }
  select {
    font: inherit;
    background: #262942;
    color: white;
    border: 1px solid #ffffff17;
    border-radius: 999px;
    padding: 7px 14px;
    min-width: 0;
    max-width: 62%;
    text-overflow: ellipsis;
  }
  .head,
  .switch,
  button {
    display: flex;
    align-items: center;
    gap: 7px;
  }
  .head {
    justify-content: space-between;
  }
  h2 {
    font-size: 25px;
    line-height: 1.1;
    letter-spacing: -0.03em;
    margin: 0;
    font-weight: 620;
  }
  button {
    height: 39px;
    border-radius: 28px;
    padding: 0 10px;
    border: none;
    background: #ffffff0b;
    cursor: pointer;
    color: inherit;
    font: inherit;
    justify-content: center;
  }
  button:hover {
    background: #ffffff18;
  }
  .switch {
    margin: 15px 0 18px;
    font-size: 15px;
  }
  .switch button {
    flex: 1;
    gap: 8px;
    padding: 0 5px;
  }
  button[aria-pressed='true'] {
    color: var(--green);
    background: #d5ff7815;
  }
  kbd {
    font-size: 12px;
    opacity: 0.72;
  }
  p {
    color: var(--muted);
    font-size: 15px;
    margin: 13px 0;
  }
  strong {
    color: white;
  }
  .pick {
    width: 100%;
    font-weight: 550;
  }
  .edit-profile-wrap {
    margin-top: 16px;
  }
  .profile-actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
    margin-top: 14px;
  }
  .view-profile-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    min-height: 44px;
    padding: 0 14px;
    border-radius: 36px;
    font: inherit;
    font-weight: 600;
    text-decoration: none;
    color: white;
    background: #ffffff14;
    border: 1px solid #ffffff1c;
    cursor: pointer;
  }
  .view-profile-btn:hover {
    background: #ffffff24;
  }
  .edit-profile-btn {
    width: 100%;
    font-weight: 640;
    color: #101125;
    background: var(--green);
  }
  .edit-profile-btn:hover {
    background: var(--green);
    filter: brightness(1.06);
  }
  .signout {
    width: 100%;
    margin-top: 12px;
    font-weight: 560;
    color: #ffb8c5;
    background: #ff5d781a;
  }
  .signout:hover {
    background: #ff5d7830;
    color: white;
  }
  @media (max-width: 380px) {
    kbd {
      display: none;
    }
    dialog {
      padding: 16px;
    }
  }
</style>
