<script lang="ts">
  import './styles.css'
  import Community from './Community.svelte'
  import Icon from './Icon.svelte'
  import OverlayAlerts from './OverlayAlerts.svelte'
  import ProgressBar from './ProgressBar.svelte'
  import { onMount, tick } from 'svelte'
  import { shelf } from './shelf'
  import { arcade, gameLibrary, usePublicBlocks } from './entries'
  import { parseWatch } from './live/links'
  import type { Account } from './accounts'
  import Live from './live/Live.svelte'
  import Profile from './live/Profile.svelte'
  import { parsePond, type PondSpec } from './pond/spec'
  import { resolveGameMetaFromSearch, startPlaySession, type PlaySessionController } from './playtime'
  import { parseHashRoute } from './haps-address'
  import { pondPlayHash } from './router'
  import { publisherLabel } from './profile-name'
  import { publisherDirectory, readSavedViewer, watchPublishers } from './publisher-directory'
  import { friendChatStore } from './friend-chat'
  import { registerDmFocusHandler } from './notifications'
  import { setRelationsViewer } from './user-relations'
  import type { PlayerStatePatch } from './player-host'
  export let pond: { spec: PondSpec; scoreId: string } | undefined = undefined
  export let minimized = false
  export let onReturnToStore: (() => void) | undefined = undefined
  export let onExpandPlayer: (() => void) | undefined = undefined
  export let onPlayerState: ((patch: PlayerStatePatch) => void) | undefined = undefined
  let spec = pond?.spec
  let failed = false
  let pondMuted = false
  let pondRef: { toggleMute?: () => void } | undefined
  let prevMinimized = minimized
  const playing = arcade() === 'pond'
  onMount(() => {
    if (spec || !playing) return
    const controller = new AbortController()
    void import('./featured')
      .then(async ({ readFeatured }) => {
        const text = await readFeatured(shelf.pond, usePublicBlocks('pond'), controller.signal)
        spec = parsePond(text)
      })
      .catch(() => (failed = true))
    return () => controller.abort()
  })
  const watch = parseWatch(location.hash)
  let social: Community,
    liveRef: Live,
    profileRef: Profile,
    alertsRef: OverlayAlerts,
    barEl: HTMLDivElement,
    unread = false
  const parsedHash = parseHashRoute(location.hash)
  const link = playing
    ? new URL('./' + pondPlayHash(), location.href).href
    : new URLSearchParams(location.search).has('game') ||
        parsedHash?.kind === 'play' ||
        parsedHash?.kind === 'nhash'
      ? location.href
      : ''
  let overlayFocused = false,
    modalPaused = false,
    streaming = false,
    streamViewers = 0,
    streamUnread = false
  let profileCardPubkey: string | null = null
  let profileCardFallback = ''
  let touchMode = typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches
  let audio: MediaStream | undefined
  let account: Account | undefined
  let playSession: PlaySessionController | undefined
  $: paused = overlayFocused || modalPaused || Boolean(profileCardPubkey)
  $: anyModalOpen = modalPaused || Boolean(profileCardPubkey)
  $: setRelationsViewer(account?.pubkey ?? null)
  $: if (spec && !playSession) {
    const meta = resolveGameMetaFromSearch(
      location.search,
      {
        key: `${shelf.author}/pond-hop`,
        author: shelf.author,
        name: spec.title,
        genre: 'Arcade',
        mode: 'Single player',
        description: spec.objective,
      },
      location.hash,
    )
    if (meta) {
      playSession = startPlaySession(meta, {
        viewer: () => account?.pubkey ?? readSavedViewer(),
        paused,
      })
    }
  }
  $: playSession?.setPaused(paused || minimized || !spec)
  $: onPlayerState?.({
    title: spec?.title ?? (playing ? shelf.pond.title : 'Watch live'),
    dockable: Boolean(spec && !failed),
    muted: pondMuted,
    toggleMute: spec ? () => pondRef?.toggleMute?.() : null,
  })
  $: if (minimized !== prevMinimized) {
    prevMinimized = minimized
    if (minimized) closeAllModals(false)
    else if (spec && !paused) canvas()?.focus({ preventScroll: true })
  }
  let unregisterDm: (() => void) | undefined
  function syncDmHandler(active: boolean) {
    unregisterDm?.()
    unregisterDm = undefined
    if (active) {
      unregisterDm = registerDmFocusHandler((pubkey) => {
        closeAllModals(false)
        social?.openDirectMessage(pubkey, true)
      })
    }
  }
  $: syncDmHandler(Boolean(spec) && !minimized)
  onMount(() => {
    const mq = typeof matchMedia !== 'undefined' ? matchMedia('(pointer: coarse)') : undefined
    const syncTouch = () => {
      if (mq) touchMode = mq.matches
    }
    mq?.addEventListener?.('change', syncTouch)
    return () => {
      unregisterDm?.()
      unregisterDm = undefined
      mq?.removeEventListener?.('change', syncTouch)
      playSession?.stop()
      playSession = undefined
    }
  })
  function pause(active: boolean) {
    if (active) overlayFocused = false
    modalPaused = active
    if (!active && !overlayFocused && !profileCardPubkey) canvas()?.focus({ preventScroll: true })
  }
  function canvas() {
    return document.querySelector<HTMLCanvasElement>('canvas[data-pond]')!
  }
  function openOverlay() {
    overlayFocused = true
    void tick().then(() => {
      const target = barEl?.querySelector<HTMLElement>('a, button')
      target?.focus({ preventScroll: true })
    })
  }
  function closeOverlay(refocus = true) {
    overlayFocused = false
    if (refocus && !modalPaused && !profileCardPubkey) canvas()?.focus({ preventScroll: true })
  }
  function closeAllModals(refocus = true) {
    social?.close()
    liveRef?.close()
    profileRef?.close()
    profileCardPubkey = null
    modalPaused = false
    overlayFocused = false
    if (refocus) canvas()?.focus({ preventScroll: true })
  }
  function handleBackToGames(e: MouseEvent) {
    if (!onReturnToStore || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
    try {
      if (new URL(gameLibrary, location.href).origin !== location.origin) return
    } catch {
      return
    }
    e.preventDefault()
    onReturnToStore()
  }
  function toggleOverlayFocus() {
    if (!spec) return
    if (anyModalOpen || social?.isOpen() || liveRef?.isOpen() || profileRef?.isOpen()) {
      closeAllModals()
      return
    }
    if (overlayFocused) {
      closeOverlay(true)
      return
    }
    const pending = alertsRef?.consumePendingAction()
    if (pending) {
      if (pending.kind === 'dm' || pending.kind === 'invite') {
        if (pending.pubkey) social?.openDirectMessage(pending.pubkey)
        else social?.show('friends')
      } else if (pending.kind === 'chat') {
        social?.show('chat')
      } else if (pending.kind === 'stream') {
        liveRef?.openChat()
      } else {
        openOverlay()
      }
      return
    }
    openOverlay()
  }
  function onKeydown(e: KeyboardEvent) {
    if (minimized || !spec) return
    if (e.shiftKey && e.code === 'Tab' && !e.repeat && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault()
      toggleOverlayFocus()
      return
    }
    if (e.key === 'Escape' && overlayFocused && !anyModalOpen && !e.defaultPrevented) {
      e.preventDefault()
      closeOverlay(true)
    }
  }
  function handleStreamChat({ pubkey, text }: { pubkey: string; text: string }) {
    watchPublishers([pubkey])
    const name = publisherLabel(pubkey, $publisherDirectory.profiles.get(pubkey) ?? null)
    alertsRef?.pushToast({ kind: 'stream', title: name, body: text })
  }
</script>

<svelte:head>
  {#if !minimized}
    <title>{spec?.title ?? (playing ? shelf.pond.title : 'Watch live')} · Iris Games</title>
    <link rel="icon" href="./games.svg" />
  {/if}
</svelte:head>
<svelte:window onkeydown={onKeydown} />
{#if spec}
  {#await import('./pond/Pond.svelte')}
    <section role="status">
      <p>Opening game…</p>
      <ProgressBar label="Loading Pond Hop…" />
    </section>
  {:then Game}
    <svelte:component
      this={Game.default}
      bind:this={pondRef}
      bind:muted={pondMuted}
      {spec}
      scoreId={pond?.scoreId ?? ''}
      {paused}
      {minimized}
      audioTap={(track: MediaStream | undefined) => (audio = track)}
    />
    {#if overlayFocused && !minimized}
      <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
      <div class="overlay-scrim" data-testid="iris-overlay-scrim" onclick={() => closeOverlay(true)}></div>
    {/if}
    <div
      class="bar"
      class:open={overlayFocused && !minimized}
      class:hidden={minimized}
      role="toolbar"
      aria-label="Iris overlay"
      data-testid="iris-overlay-bar"
      bind:this={barEl}
    >
      <a class="glass" href={gameLibrary} onclick={handleBackToGames}><Icon name="back" size={18} />Games</a>
      <button
        class="glass square"
        class:unread
        aria-label="Chat"
        aria-keyshortcuts="T"
        title="Chat (T)"
        onclick={() => {
          overlayFocused = false
          social.show('chat')
        }}><Icon name="chat" /></button
      >
      <button
        class="glass square"
        class:unread={$friendChatStore.totalUnread > 0}
        aria-label="Friends"
        aria-keyshortcuts="P"
        title="Friends (P)"
        onclick={() => {
          overlayFocused = false
          social.show('friends')
        }}><Icon name="friends" /></button
      >
      <Live
        bind:this={liveRef}
        game={spec.title}
        getCanvas={canvas}
        {account}
        {audio}
        {pause}
        bind:streaming
        bind:viewers={streamViewers}
        bind:unread={streamUnread}
        disabled={minimized}
        onChat={handleStreamChat}
        onFocusStream={() => {
          if (minimized) onExpandPlayer?.()
          closeAllModals(false)
        }}
      />
      {#if !streaming}<Profile bind:this={profileRef} bind:account {pause} />{/if}
      <button class="glass resume" aria-label="Resume game" onclick={() => closeOverlay(true)}>
        <span class="resume-label">Resume</span>{#if !touchMode}<kbd>Shift+Tab</kbd>{/if}<span
          class="resume-icon"
          aria-hidden="true"><Icon name="close" size={18} /></span
        >
      </button>
    </div>
    {#if !minimized}
      <OverlayAlerts
        bind:this={alertsRef}
        overlayOpen={overlayFocused}
        modalOpen={anyModalOpen}
        {touchMode}
        ready={Boolean(spec)}
        {streaming}
        viewers={streamViewers}
        {streamUnread}
        chatUnread={unread}
        onOpenOverlay={openOverlay}
        onOpenLive={() => liveRef?.open()}
        onOpenChat={() => social?.show('chat')}
        onOpenFriends={(pk) => (pk ? social?.openDirectMessage(pk) : social?.show('friends'))}
      />
    {/if}
    <Community
      bind:this={social}
      bind:account
      {pause}
      bind:unread
      manageOverlayKey={false}
      disabled={minimized}
      game={spec.title}
      {link}
      channel={pond?.scoreId ?? shelf.pond.query}
      onOpenProfile={(pk, fallbackName) => {
        profileCardPubkey = pk
        profileCardFallback = fallbackName ?? ''
      }}
      onChatMessage={({ name, text }) => alertsRef?.pushToast({ kind: 'chat', title: name, body: text })}
      onFocusChat={() => {
        if (minimized) onExpandPlayer?.()
        closeAllModals(false)
      }}
    />
    {#if profileCardPubkey}
      {#await import('./ProfileCard.svelte') then { default: ProfileCard }}
        <ProfileCard
          pubkey={profileCardPubkey}
          viewer={account?.pubkey ?? null}
          fallbackName={profileCardFallback}
          onClose={() => {
            profileCardPubkey = null
            if (!modalPaused && !overlayFocused) canvas()?.focus({ preventScroll: true })
          }}
          onSignIn={() => social?.show('login')}
          onMessage={(pk) => {
            profileCardPubkey = null
            social?.openDirectMessage(pk)
          }}
        />
      {/await}
    {/if}
  {/await}
{:else if playing}
  <section role="status">
    <p>{failed ? 'Couldn’t load the game.' : 'Opening game…'}</p>
    {#if !failed}<ProgressBar label="Loading Pond Hop…" />{/if}
    {#if failed}<a class="glass" href={gameLibrary} onclick={handleBackToGames}>Back to Games</a>{/if}
  </section>
{:else if watch}
  <Live {watch} />
{:else}
  <section>
    <h1>Invalid stream link</h1>
    <a class="glass" href={gameLibrary} onclick={handleBackToGames}>Back to Games</a>
  </section>
{/if}

<style>
  .overlay-scrim {
    position: fixed;
    inset: 0;
    background: #06091688;
    backdrop-filter: blur(4px);
    z-index: 4;
  }
  .bar {
    position: absolute;
    top: max(env(safe-area-inset-top), 12px);
    left: 3%;
    right: 3%;
    display: flex;
    align-items: center;
    gap: 8px;
    pointer-events: none;
    z-index: 6;
  }
  .bar.hidden {
    display: none;
  }
  .bar :global(button),
  .bar :global(dialog),
  .bar a {
    pointer-events: auto;
  }
  .bar > :global(:not(dialog)) {
    transition:
      opacity 140ms ease,
      transform 140ms ease;
  }
  .bar:not(.open) > :global(:not(dialog)) {
    opacity: 0;
    visibility: hidden;
    pointer-events: none;
    transform: translateY(-8px);
  }
  .bar :global(.glass) {
    background: #052e35c9;
    height: 40px;
  }
  .bar :global(.glass:hover) {
    background: #05323a;
  }
  .resume {
    gap: 7px;
    padding: 0 13px;
    font-size: 14px;
    font-weight: 600;
  }
  .resume kbd {
    padding: 2px 6px;
    border-radius: 6px;
    background: #ffffff18;
    border: 1px solid #ffffff28;
    font: 600 11px/1.25 inherit;
    color: #d6dcf5;
  }
  .resume-icon {
    display: none;
    align-items: center;
    justify-content: center;
  }
  a {
    color: white;
    text-decoration: none;
  }
  .bar a {
    margin-right: auto;
    gap: 6px;
    padding: 0 15px;
  }
  .unread {
    box-shadow: inset 0 0 0 2px var(--green);
  }
  @media (max-width: 458px) {
    .bar {
      gap: 4px;
    }
    .bar :global(.glass) {
      height: 36px;
      font-size: 14px;
    }
    .bar :global(.square) {
      width: 36px;
      padding: 0;
    }
    .bar :global(.profile) {
      padding: 0 11px;
      max-width: 96px;
    }
    .bar a {
      padding: 0 9px;
    }
    .resume {
      width: 36px;
      padding: 0;
    }
    .resume-label {
      display: none;
    }
    .resume-icon {
      display: inline-flex;
    }
  }
  section {
    text-align: center;
    margin: 15vh auto;
  }
</style>
