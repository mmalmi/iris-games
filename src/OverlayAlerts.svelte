<script module lang="ts">
  export type OverlayToastKind = 'dm' | 'invite' | 'friend_req' | 'chat' | 'stream' | 'info'

  export interface OverlayToastInput {
    kind: OverlayToastKind
    title?: string
    body: string
    pubkey?: string
    durationMs?: number
  }

  export interface OverlayPendingAction {
    kind: 'dm' | 'invite' | 'friend_req' | 'chat' | 'stream'
    pubkey?: string
  }
</script>

<script lang="ts">
  import { onDestroy, onMount } from 'svelte'
  import CopyLabel from './CopyLabel.svelte'
  import Icon from './Icon.svelte'
  import { appAssetPath } from './site-links'
  import { friendChatStore } from './friend-chat'
  import { gamePersonal } from './game-linear-store'
  import { mediaIndicator, setPttHeld } from './media-devices'
  import Publisher from './Publisher.svelte'
  import { publisherDirectory, watchPublishers } from './publisher-directory'

  interface ToastItem {
    id: number
    kind: OverlayToastKind
    title: string
    body: string
    pubkey?: string
    timer: ReturnType<typeof setTimeout>
  }

  export let overlayOpen = false
  export let modalOpen = false
  export let touchMode = false
  export let showTouchTrigger = true
  export let showStartupHint = true
  export let ready = true
  export let streaming = false
  export let viewers = 0
  export let streamUnread = false
  export let chatUnread = false
  export let pendingFriendRequests = 0
  export let notice = ''
  export let updateLabel = ''
  export let updatingVersion = false
  export let pointerLocked = false
  export let onOpenOverlay: () => void = () => {}
  export let onOpenLive: () => void = () => {}
  export let onOpenChat: () => void = () => {}
  export let onOpenFriends: (pubkey?: string) => void = () => {}
  export let onOpenFriendRequest: (pubkey?: string) => void = () => {}
  export let onMicClick: (() => void) | undefined = undefined
  export let onApplyUpdate: (() => void) | undefined = undefined
  export let onDismissUpdate: (() => void) | undefined = undefined

  let toasts: ToastItem[] = []
  let nextToastId = 1
  let startupHintVisible = false
  let startupHintShown = false
  let startupHintTimer: ReturnType<typeof setTimeout> | undefined
  let lastSeenDmId = $friendChatStore.lastIncoming?.id ?? ''

  $: if (ready && showStartupHint && !touchMode && !startupHintShown && !overlayOpen && !modalOpen) {
    startupHintShown = true
    startupHintVisible = true
    clearTimeout(startupHintTimer)
    startupHintTimer = setTimeout(() => {
      startupHintVisible = false
    }, 3600)
  }

  $: if (overlayOpen || modalOpen) {
    if (startupHintVisible) {
      startupHintVisible = false
      clearTimeout(startupHintTimer)
    }
  }

  $: {
    const incoming = $friendChatStore.lastIncoming
    if (incoming && incoming.id !== lastSeenDmId) {
      lastSeenDmId = incoming.id
      if (!overlayOpen && !modalOpen) {
        watchPublishers([incoming.from])
        if (incoming.invite) {
          pushToast({
            kind: 'invite',
            body: incoming.text
              ? `Invited you to ${incoming.invite.game}: ${incoming.text}`
              : `Invited you to ${incoming.invite.game}`,
            pubkey: incoming.from,
            durationMs: 8000,
          })
        } else if (incoming.text) {
          pushToast({
            kind: 'dm',
            body: incoming.text,
            pubkey: incoming.from,
            durationMs: 6000,
          })
        }
      }
    }
  }

  function removeToast(id: number) {
    const idx = toasts.findIndex((t) => t.id === id)
    if (idx === -1) return
    clearTimeout(toasts[idx].timer)
    toasts = [...toasts.slice(0, idx), ...toasts.slice(idx + 1)]
  }

  export function pushToast(input: OverlayToastInput) {
    const body = input.body.trim()
    if (!body) return
    const id = nextToastId++
    const duration =
      input.durationMs ?? (input.kind === 'invite' || input.kind === 'friend_req' ? 8000 : input.kind === 'info' ? 3500 : 5500)
    const timer = setTimeout(() => removeToast(id), duration)
    const item: ToastItem = {
      id,
      kind: input.kind,
      title: input.title?.trim() ?? '',
      body,
      pubkey: input.pubkey,
      timer,
    }
    const next = [...toasts, item]
    while (next.length > 3) {
      const dropped = next.shift()
      if (dropped) clearTimeout(dropped.timer)
    }
    toasts = next
  }

  export function consumePendingAction(): OverlayPendingAction | null {
    for (let i = toasts.length - 1; i >= 0; i--) {
      const item = toasts[i]
      if (item.kind !== 'info') {
        const action: OverlayPendingAction = { kind: item.kind, pubkey: item.pubkey }
        removeToast(item.id)
        return action
      }
    }
    return null
  }

  function activateToast(item: ToastItem) {
    removeToast(item.id)
    if (item.kind === 'dm' || item.kind === 'invite') onOpenFriends(item.pubkey)
    else if (item.kind === 'friend_req') onOpenFriendRequest(item.pubkey)
    else if (item.kind === 'chat') onOpenChat()
    else if (item.kind === 'stream') onOpenLive()
    else onOpenOverlay()
  }

  function activateUnread() {
    if (pendingFriendRequests > 0) onOpenFriendRequest()
    else if ($friendChatStore.totalUnread > 0) onOpenFriends()
    else if (chatUnread) onOpenChat()
    else onOpenOverlay()
  }

  onMount(() => {
    lastSeenDmId = $friendChatStore.lastIncoming?.id ?? ''
  })

  onDestroy(() => {
    clearTimeout(startupHintTimer)
    for (const t of toasts) clearTimeout(t.timer)
  })

  $: totalUnread = $friendChatStore.totalUnread + pendingFriendRequests + (chatUnread ? 1 : 0)
  $: hasActionableToast = toasts.some((t) => t.kind !== 'info')
  $: showAmbient = !overlayOpen && !modalOpen
  $: micMode = $gamePersonal.settings.micMode

  function handlePttDown(e: PointerEvent) {
    if (micMode !== 'ptt') return
    e.preventDefault()
    try {
      ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    } catch {
      /* ignore */
    }
    setPttHeld(true)
  }

  function handlePttUp() {
    if (micMode !== 'ptt') return
    setPttHeld(false)
  }
</script>

{#if showAmbient}
  <div class="ambient-corner" aria-live="polite" data-testid="iris-overlay-ambient">
    <div class="ambient-row roster-row">
      <slot />
      {#if touchMode && showTouchTrigger}
        <button
          type="button"
          class="touch-trigger"
          class:alert={totalUnread > 0 || streaming || streamUnread}
          aria-label="Iris overlay"
          data-testid="touch-overlay-trigger"
          onclick={onOpenOverlay}
        >
          <img alt="" src={appAssetPath('games.svg')} width="20" height="20" />
          {#if totalUnread > 0 || streamUnread}
            <span class="trigger-dot" aria-hidden="true"></span>
          {:else if streaming}
            <span class="trigger-dot live" aria-hidden="true"></span>
          {/if}
        </button>
      {/if}
    </div>
    <div class="ambient-row">
      {#if updateLabel && onApplyUpdate}
        <div class="update-pill-group" data-testid="overlay-update-pill">
          <button
            type="button"
            class="pill update-pill"
            class:has-dismiss={Boolean(onDismissUpdate && !updatingVersion)}
            tabindex="-1"
            disabled={updatingVersion}
            aria-label={updatingVersion ? 'Updating game' : updateLabel}
            onclick={onApplyUpdate}
          >
            <Icon name="reset" size={14} />
            <span>{updatingVersion ? 'Updating…' : updateLabel}</span>
            {#if pointerLocked && !touchMode && !updatingVersion}<kbd>Shift+Tab</kbd>{/if}
          </button>
          {#if onDismissUpdate && !updatingVersion}
            <button
              type="button"
              class="pill update-dismiss"
              tabindex="-1"
              aria-label="Dismiss update"
              title="Dismiss"
              onclick={onDismissUpdate}
            >
              <Icon name="close" size={13} />
            </button>
          {/if}
        </div>
      {/if}

      {#if streaming}
        <button
          type="button"
          class="pill live-pill"
          tabindex="-1"
          data-testid="overlay-live-pill"
          aria-label="Live stream active"
          onclick={onOpenLive}
        >
          <span class="live-dot" aria-hidden="true"></span>
          <span>LIVE</span>
          {#if viewers > 0}<span class="meta">· {viewers}</span>{/if}
          {#if streamUnread}<span class="unread-dot" aria-hidden="true"></span>{/if}
          {#if !touchMode}<kbd>Shift+Tab</kbd>{/if}
        </button>
      {/if}

      {#if $mediaIndicator.micActive}
        {#if micMode === 'ptt'}
          <button
            type="button"
            class="pill mic-pill"
            class:transmitting={$mediaIndicator.transmitting}
            tabindex="-1"
            data-testid="mic-indicator-pill"
            data-transmitting={$mediaIndicator.transmitting}
            aria-label={$mediaIndicator.transmitting ? 'Microphone transmitting' : 'Hold to talk'}
            onpointerdown={handlePttDown}
            onpointerup={handlePttUp}
            onpointercancel={handlePttUp}
            onlostpointercapture={handlePttUp}
          >
            <span class="mic-dot" class:hot={$mediaIndicator.transmitting} aria-hidden="true"></span>
            <Icon name={$mediaIndicator.transmitting ? 'mic' : 'micOff'} size={15} />
            <CopyLabel
              copied={$mediaIndicator.transmitting}
              label={touchMode ? 'Hold to talk' : 'Mic ready'}
              copiedLabel="TALKING"
            />
            {#if !touchMode}<kbd>V</kbd>{/if}
          </button>
        {:else}
          <button
            type="button"
            class="pill mic-pill transmitting"
            tabindex="-1"
            data-testid="mic-indicator-pill"
            data-transmitting={$mediaIndicator.transmitting}
            aria-label="Microphone is on"
            onclick={() => (onMicClick ? onMicClick() : onOpenOverlay())}
          >
            <span class="mic-dot hot" aria-hidden="true"></span>
            <Icon name="mic" size={15} />
            <span>MIC ON</span>
          </button>
        {/if}
      {/if}

      {#if $mediaIndicator.camActive}
        <button
          type="button"
          class="pill cam-pill"
          tabindex="-1"
          data-testid="cam-indicator-pill"
          aria-label="Camera is on"
          onclick={() => (streaming ? onOpenLive() : onOpenOverlay())}
        >
          <span class="live-dot" aria-hidden="true"></span>
          <Icon name="camera" size={15} />
          <span>CAM</span>
        </button>
      {/if}

      {#if totalUnread > 0 && !hasActionableToast}
        <button
          type="button"
          class="pill unread-pill"
          tabindex="-1"
          data-testid="overlay-unread-pill"
          aria-label={pendingFriendRequests > 0
            ? `${pendingFriendRequests} friend request`
            : `${totalUnread} unread`}
          onclick={activateUnread}
        >
          <span class="unread-dot" aria-hidden="true"></span>
          <Icon name={pendingFriendRequests > 0 || $friendChatStore.totalUnread > 0 ? 'friends' : 'chat'} size={15} />
          <span>{totalUnread}</span>
          {#if !touchMode}<kbd>Shift+Tab</kbd>{/if}
        </button>
      {/if}
    </div>

    {#if startupHintVisible && !streaming && totalUnread === 0 && toasts.length === 0 && !notice && !updateLabel}
      <div class="hint-pill" role="status" data-testid="overlay-hint">
        <kbd>Shift+Tab</kbd>
        <span>Iris overlay</span>
      </div>
    {/if}

    {#if notice}
      <div class="overlay-toast info-toast" role="status" data-testid="overlay-notice">
        <span>{notice}</span>
      </div>
    {/if}

    {#each toasts as item (item.id)}
      <button
        type="button"
        class="overlay-toast"
        class:accent={item.kind === 'invite' || item.kind === 'friend_req'}
        class:stream={item.kind === 'stream'}
        tabindex="-1"
        data-testid={`overlay-toast-${item.kind}`}
        onclick={() => activateToast(item)}
      >
        {#if !item.pubkey}
          <span class="toast-icon" aria-hidden="true">
            {#if item.kind === 'stream'}
              <Icon name="live" size={16} />
            {:else if item.kind === 'chat'}
              <Icon name="chat" size={16} />
            {:else if item.kind === 'info'}
              <Icon name="star" size={16} />
            {:else}
              <Icon name="friends" size={16} />
            {/if}
          </span>
        {/if}
        <span class="toast-copy">
          {#if item.pubkey}
            <strong><Publisher pubkey={item.pubkey} profile={$publisherDirectory.profiles.get(item.pubkey)} fallback={item.title} size={22} /></strong>
          {:else if item.title}
            <strong dir="auto">{item.title}</strong>
          {/if}
          <span class="toast-body" dir="auto">{item.body}</span>
        </span>
        {#if !touchMode && item.kind !== 'info'}
          <kbd>{item.kind === 'stream' ? 'Shift+T' : 'Shift+Tab'}</kbd>
        {/if}
      </button>
    {/each}
  </div>
{/if}

<style>
  .ambient-corner {
    position: fixed;
    top: max(env(safe-area-inset-top), 12px);
    right: max(env(safe-area-inset-right), 14px);
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 8px;
    pointer-events: none;
    z-index: 8;
    max-width: min(320px, calc(100vw - 28px));
    font-family: var(--font-ui, 'Outfit Variable', 'Outfit Fallback', sans-serif);
  }
  .ambient-row {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    align-items: center;
    gap: 8px;
  }
  .ambient-row:empty {
    display: none;
  }
  .roster-row {
    align-items: flex-start;
  }
  .pill,
  .touch-trigger,
  .overlay-toast {
    pointer-events: auto;
    border: 1px solid #ffffff26;
    background: #10152ae0;
    color: white;
    backdrop-filter: blur(12px);
    box-shadow: 0 8px 24px #0000004d;
    font: inherit;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    height: 34px;
    padding: 0 11px;
    border-radius: 999px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }
  .live-pill {
    border-color: #ff4f5e70;
    background: #24101de6;
  }
  .live-pill .meta {
    color: #d6dcf5;
    font-weight: 500;
  }
  .live-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #ff4f5e;
    box-shadow: 0 0 0 3px #ff4f5e38;
  }
  .mic-pill {
    border-color: #d5ff7866;
    background: #131a29eb;
    user-select: none;
    touch-action: none;
  }
  .mic-pill.transmitting {
    border-color: #ff5c6c;
    background: #31111ef0;
    color: #fff;
  }
  .mic-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #d5ff78;
    flex: none;
  }
  .mic-dot.hot {
    background: #ff4f5e;
    box-shadow: 0 0 0 3px #ff4f5e52;
    animation: mic-pulse 1.2s ease-in-out infinite;
  }
  .cam-pill {
    border-color: #ff4f5e70;
    background: #24101de6;
  }
  @keyframes mic-pulse {
    0%,
    100% {
      box-shadow: 0 0 0 2px #ff4f5e40;
    }
    50% {
      box-shadow: 0 0 0 6px #ff4f5e24;
    }
  }
  .unread-pill {
    border-color: #d5ff7866;
  }
  .update-pill-group {
    display: inline-flex;
    align-items: center;
    pointer-events: auto;
    animation: fade-in 160ms ease-out;
  }
  .update-pill {
    border-color: #d5ff7878;
    background: #121c22eb;
    color: #eef8dc;
  }
  .update-pill :global(svg) {
    color: #d5ff78;
    flex: none;
  }
  .update-pill.has-dismiss {
    border-radius: 999px 0 0 999px;
    border-right: 0;
    padding-right: 10px;
  }
  .update-pill:hover:not(:disabled) {
    background: #1a2925f2;
    border-color: #d5ff78b3;
  }
  .update-pill:disabled {
    opacity: 0.78;
    cursor: wait;
  }
  .update-dismiss {
    border-color: #d5ff7878;
    border-left: 1px solid #ffffff1a;
    border-radius: 0 999px 999px 0;
    background: #121c22eb;
    color: #c7d1dc;
    padding: 0 9px 0 7px;
  }
  .update-dismiss:hover {
    background: #1c282cf2;
    color: white;
  }
  .unread-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #d5ff78;
    flex: none;
  }
  .touch-trigger {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 40px;
    height: 40px;
    padding: 0;
    border-radius: 999px;
    opacity: 0.78;
    cursor: pointer;
  }
  .touch-trigger.alert {
    opacity: 0.96;
    border-color: #d5ff7866;
  }
  .trigger-dot {
    position: absolute;
    top: 5px;
    right: 5px;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #d5ff78;
    box-shadow: 0 0 0 2px #10152a;
  }
  .trigger-dot.live {
    background: #ff4f5e;
  }
  .hint-pill {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 6px 11px;
    border-radius: 999px;
    background: #10152ac4;
    border: 1px solid #ffffff20;
    color: #d6dcf5;
    font-size: 12.5px;
    backdrop-filter: blur(10px);
    pointer-events: none;
    animation: fade-in 180ms ease-out;
  }
  .overlay-toast {
    display: flex;
    height: auto;
    white-space: normal;
    overflow-wrap: anywhere;
    align-items: center;
    gap: 10px;
    width: 100%;
    max-width: 320px;
    padding: 10px 12px;
    border-radius: 16px;
    text-align: left;
    cursor: pointer;
    animation: fade-in 160ms ease-out;
  }
  .overlay-toast.info-toast {
    width: auto;
    padding: 8px 13px;
    border-radius: 999px;
    font-size: 13px;
    color: #eef3ff;
    pointer-events: none;
    cursor: default;
  }
  .overlay-toast.accent {
    border-color: #d5ff7866;
    background: #141c24ea;
  }
  .overlay-toast.stream {
    border-color: #ff4f5e55;
  }
  .toast-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    border-radius: 50%;
    background: #ffffff14;
    color: #d5ff78;
    flex: none;
  }
  .overlay-toast.stream .toast-icon {
    color: #ff7a85;
  }
  .toast-copy {
    display: grid;
    gap: 1px;
    min-width: 0;
    flex: 1;
    font-size: 13px;
    line-height: 1.3;
  }
  .toast-copy strong {
    font-size: 13px;
    font-weight: 650;
    color: white;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .toast-body {
    color: #cfd5ec;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  kbd {
    flex: none;
    padding: 2px 6px;
    border-radius: 6px;
    background: #ffffff14;
    border: 1px solid #ffffff26;
    color: #e4e8fa;
    font-size: 11px;
    font-weight: 600;
    font-family: inherit;
    line-height: 1.3;
  }
  @keyframes fade-in {
    from {
      opacity: 0;
      transform: translateY(-4px);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }
</style>
