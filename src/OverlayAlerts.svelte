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

  export interface HudChatMessage {
    id: string
    name: string
    pubkey?: string
    text: string
    mine?: boolean
    undelivered?: boolean
  }

  export interface StreamHudMessage {
    id: string
    pubkey?: string
    text: string
    mine?: boolean
    isHost?: boolean
    tipSats?: number
    anonymous?: boolean
  }
</script>

<script lang="ts">
  import { onDestroy, onMount } from 'svelte'
  import CopyLabel from './CopyLabel.svelte'
  import Icon from './Icon.svelte'
  import StableLabel from './StableLabel.svelte'
  import { appAssetPath, usesPathRoutes } from './site-links'
  import { friendChatStore } from './friend-chat'
  import { gamePersonal } from './game-linear-store'
  import { profileHash, profilePath } from './haps-address'
  import { mediaIndicator, setPttHeld } from './media-devices'
  import Publisher from './Publisher.svelte'
  import { coolName, publisherLabel } from './profile-name'
  import {
    ensureGraph,
    fetchPublisherContext,
    publisherDirectory,
    relationshipFor,
    watchPublishers,
  } from './publisher-directory'
  import { userRelations } from './user-relations'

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
  export let showOverlayHint = true
  export let showFps = false
  export let inMultiplayer = false
  export let hudChat = true
  export let hudChatMessages: readonly HudChatMessage[] = []
  export let ready = true
  export let streaming = false
  export let streamPublic = false
  export let viewers = 0
  export let streamUnread = false
  export let streamChatOverlay = true
  export let streamChatMessages: readonly StreamHudMessage[] = []
  export let chatUnread = false
  export let pendingFriendRequests = 0
  export let notice = ''
  export let updateLabel = ''
  export let updatingVersion = false
  export let pointerLocked = false
  export let pointerUnlocked = false
  export let windowFocused = true
  export let voicePlaybackBlocked = false
  export let voicePttStandby = false
  export let voicePermissionPending = false
  export let onOpenOverlay: () => void = () => {}
  export let onOpenControls: (() => void) | undefined = undefined
  export let onOpenLive: () => void = () => {}
  export let onOpenLiveChat: () => void = () => {}
  export let onCloseStreamChat: () => void = () => {}
  export let onOpenProfile: ((pubkey: string, fallbackName?: string) => void) | undefined = undefined
  export let onOpenChat: () => void = () => {}
  export let onOpenFriends: (pubkey?: string) => void = () => {}
  export let onOpenFriendRequest: (pubkey?: string) => void = () => {}
  export let onMicClick: (() => void) | undefined = undefined
  export let onActivatePtt: (() => void) | undefined = undefined
  export let onAllowMic: (() => void) | undefined = undefined
  export let onUnlockVoice: (() => void) | undefined = undefined
  export let onApplyUpdate: (() => void) | undefined = undefined
  export let onDismissUpdate: (() => void) | undefined = undefined

  let toasts: ToastItem[] = []
  let nextToastId = 1
  let hudChatQuiet = true
  let hudChatQuietTimer: ReturnType<typeof setTimeout> | undefined
  let lastHudChatKey = ''
  let streamChatQuiet = true
  let streamChatQuietTimer: ReturnType<typeof setTimeout> | undefined
  let lastStreamChatKey = ''
  let lastSeenDmId = $friendChatStore.lastIncoming?.id ?? ''

  $: visibleHudChat = hudChatMessages.slice(-3)
  $: hudChatKey =
    visibleHudChat.length > 0
      ? `${hudChatMessages.length}:${visibleHudChat[visibleHudChat.length - 1].id}`
      : ''
  $: if (hudChatKey !== lastHudChatKey) {
    lastHudChatKey = hudChatKey
    clearTimeout(hudChatQuietTimer)
    if (hudChatKey) {
      hudChatQuiet = false
      hudChatQuietTimer = setTimeout(() => {
        hudChatQuiet = true
      }, 10_000)
    } else {
      hudChatQuiet = true
    }
  }

  $: visibleStreamChat = streamChatMessages.slice(-4)
  $: streamChatKey =
    visibleStreamChat.length > 0
      ? `${streamChatMessages.length}:${visibleStreamChat[visibleStreamChat.length - 1].id}`
      : ''
  $: if (streamChatKey !== lastStreamChatKey) {
    lastStreamChatKey = streamChatKey
    clearTimeout(streamChatQuietTimer)
    if (streamChatKey) {
      streamChatQuiet = false
      streamChatQuietTimer = setTimeout(() => {
        streamChatQuiet = true
      }, 10_000)
    } else {
      streamChatQuiet = true
    }
  }

  let lastStreamAuthorKey = ''
  $: if (streamPublic) {
    const authors = [
      ...new Set(visibleStreamChat.map((line) => (line.anonymous ? '' : line.pubkey || '')).filter(Boolean)),
    ]
    const key = authors.join(',')
    if (key !== lastStreamAuthorKey) {
      lastStreamAuthorKey = key
      if (authors.length) {
        watchPublishers(authors)
        void ensureGraph()
        void fetchPublisherContext(authors, AbortSignal.timeout(4500), { includeViewerLists: false }).catch(
          () => {},
        )
      }
    }
  } else {
    lastStreamAuthorKey = ''
  }

  function streamProfileHref(pubkey: string): string {
    return usesPathRoutes() ? profilePath({ author: pubkey }) : profileHash({ author: pubkey })
  }

  function handleStreamAuthorClick(event: MouseEvent, line: StreamHudMessage) {
    if (pointerLocked || !line.pubkey || line.anonymous) return
    if (!onOpenProfile) return
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
    event.preventDefault()
    const profile = $publisherDirectory.profiles.get(line.pubkey) ?? null
    onOpenProfile(line.pubkey, publisherLabel(line.pubkey, profile))
  }

  function streamSenderName(line: StreamHudMessage): string {
    if (line.anonymous || !line.pubkey) return 'Anonymous'
    if (line.mine) return 'You'
    if (line.isHost) return 'Host'
    const profile = $publisherDirectory.profiles.get(line.pubkey) ?? null
    return profile?.display_name || profile?.name || coolName(line.pubkey)
  }

  $: {
    const incoming = $friendChatStore.lastIncoming
    if (incoming && incoming.id !== lastSeenDmId) {
      lastSeenDmId = incoming.id
      if (!overlayOpen && !modalOpen) {
        watchPublishers([incoming.from])
        void fetchPublisherContext([incoming.from], AbortSignal.timeout(4500), { includeViewerLists: false }).catch(
          () => {},
        )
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
    if (input.pubkey) {
      watchPublishers([input.pubkey])
      void fetchPublisherContext([input.pubkey], AbortSignal.timeout(4500), { includeViewerLists: false }).catch(
        () => {},
      )
    }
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
    clearTimeout(hudChatQuietTimer)
    clearTimeout(streamChatQuietTimer)
    for (const t of toasts) clearTimeout(t.timer)
  })

  $: hudChatActive = inMultiplayer && ready && hudChat
  $: streamChatActive = streaming && ready && streamChatOverlay
  $: visibleStreamUnread = streamUnread && !streamChatActive
  $: visibleChatUnread = chatUnread && !hudChatActive
  $: totalUnread = $friendChatStore.totalUnread + pendingFriendRequests + (visibleChatUnread ? 1 : 0)
  $: onlyChatUnread = pendingFriendRequests === 0 && $friendChatStore.totalUnread === 0 && visibleChatUnread
  $: hasActionableToast = toasts.some((t) => t.kind !== 'info')
  $: showAmbient = !overlayOpen && !modalOpen
  $: hintUrgent = pointerUnlocked || !windowFocused
  $: micMode = $gamePersonal.settings.micMode

  function handlePttDown(e: PointerEvent) {
    if (micMode !== 'ptt') return
    e.preventDefault()
    try {
      ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    } catch {
      /* ignore */
    }
    onActivatePtt?.()
    setPttHeld(true)
  }

  function handlePttUp() {
    if (micMode !== 'ptt') return
    setPttHeld(false)
  }
</script>

{#if showAmbient}
  {#if ready && !touchMode && showOverlayHint}
    <div
      class="top-left-hint"
      class:below-fps={showFps}
      class:urgent={hintUrgent}
      class:locked={pointerLocked}
      data-testid="overlay-hint"
    >
      <button
        type="button"
        tabindex="-1"
        disabled={pointerLocked}
        aria-label={hintUrgent ? 'Click game to play or press Shift+Tab for Iris overlay' : 'Press Shift+Tab for Iris overlay'}
        onclick={onOpenOverlay}
      >
        {#if hintUrgent}
          <span class="hint-lead">Click to play</span>
          <span class="hint-sep" aria-hidden="true">·</span>
        {/if}
        <kbd>Shift+Tab</kbd>
        <span>Overlay</span>
      </button>
      {#if onOpenControls}
        <button
          type="button"
          class="hint-controls"
          tabindex="-1"
          disabled={pointerLocked}
          aria-label="Press F1 for controls"
          onclick={onOpenControls}
        >
          <kbd>F1</kbd>
          <span>Controls</span>
        </button>
      {/if}
    </div>
  {/if}

  {#if hudChatActive}
    <button
      type="button"
      class="hud-chat"
      class:touch={touchMode}
      class:below-fps={touchMode && showFps}
      class:quiet={hudChatQuiet && !chatUnread}
      class:has-messages={visibleHudChat.length > 0}
      class:locked={pointerLocked}
      tabindex="-1"
      disabled={pointerLocked}
      data-testid="hud-chat"
      aria-label={touchMode ? 'Open game chat' : 'Open game chat (T)'}
      onclick={onOpenChat}
    >
      {#if visibleHudChat.length > 0}
        <div class="hud-chat-lines" aria-live="polite">
          {#each visibleHudChat as line (line.id)}
            <div class="hud-chat-line" class:mine={line.mine} class:failed={line.undelivered} data-testid="hud-chat-line">
              <strong dir="auto">{line.name}</strong>
              <span dir="auto">{line.text}</span>
              {#if line.undelivered}<em class="hud-chat-failed">not delivered</em>{/if}
            </div>
          {/each}
        </div>
      {/if}
      <span class="hud-chat-foot">
        {#if chatUnread}<span class="unread-dot" aria-hidden="true"></span>{/if}
        <Icon name="chat" size={14} />
        {#if !touchMode}<kbd>T</kbd>{/if}
        <span>Chat</span>
      </span>
    </button>
  {/if}

  <div class="ambient-corner" aria-live="polite" data-testid="iris-overlay-ambient">
    <div class="ambient-row roster-row">
      <slot />
      {#if touchMode && showTouchTrigger}
        <button
          type="button"
          class="touch-trigger"
          class:alert={totalUnread > 0 || streaming || visibleStreamUnread}
          aria-label="Iris overlay"
          data-testid="touch-overlay-trigger"
          onclick={onOpenOverlay}
        >
          <img alt="" src={appAssetPath('games.svg')} width="20" height="20" />
          {#if totalUnread > 0 || visibleStreamUnread}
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
            <StableLabel active={updatingVersion ? 'Updating…' : updateLabel} states={[updateLabel, 'Updating…']} />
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
          {#if visibleStreamUnread}<span class="unread-dot" aria-hidden="true"></span>{/if}
          {#if !touchMode}<kbd>Shift+Tab</kbd>{/if}
        </button>
      {/if}

      {#if $mediaIndicator.micActive}
        {#if micMode === 'ptt'}
          <button
            type="button"
            class="pill mic-pill"
            class:transmitting={$mediaIndicator.transmitting && !$mediaIndicator.micNoSignal}
            class:no-signal={$mediaIndicator.micNoSignal}
            tabindex="-1"
            data-testid="mic-indicator-pill"
            data-transmitting={$mediaIndicator.transmitting}
            data-no-signal={$mediaIndicator.micNoSignal}
            data-mic-level={Math.round($mediaIndicator.micLevel * 100)}
            aria-label={$mediaIndicator.micNoSignal
              ? 'No microphone signal detected'
              : $mediaIndicator.transmitting
                ? 'Microphone transmitting'
                : 'Hold to talk'}
            title={$mediaIndicator.micNoSignal
              ? 'Microphone input is silent — check selected mic or hardware mute'
              : undefined}
            onpointerdown={handlePttDown}
            onpointerup={handlePttUp}
            onpointercancel={handlePttUp}
            onlostpointercapture={handlePttUp}
          >
            <span
              class="mic-dot"
              class:hot={$mediaIndicator.transmitting && !$mediaIndicator.micNoSignal}
              class:warn={$mediaIndicator.micNoSignal}
              aria-hidden="true"
            ></span>
            <Icon name={$mediaIndicator.transmitting && !$mediaIndicator.micNoSignal ? 'mic' : 'micOff'} size={15} />
            {#if $mediaIndicator.micNoSignal}
              <span>No mic signal</span>
            {:else}
              <CopyLabel
                copied={$mediaIndicator.transmitting}
                label={touchMode ? 'Hold to talk' : 'Mic ready'}
                copiedLabel="TALKING"
              />
              <span
                class="mic-bars"
                class:hot={$mediaIndicator.transmitting}
                class:active={$mediaIndicator.micLevel > 0.02}
                data-testid="hud-mic-bars"
                aria-hidden="true"
              >
                <i style:transform={`scaleY(${(0.22 + Math.min(1, $mediaIndicator.micLevel * 1.15) * 0.78).toFixed(2)})`}></i>
                <i style:transform={`scaleY(${(0.22 + Math.min(1, $mediaIndicator.micLevel * 1.45) * 0.78).toFixed(2)})`}></i>
                <i style:transform={`scaleY(${(0.22 + Math.min(1, $mediaIndicator.micLevel * 0.95) * 0.78).toFixed(2)})`}></i>
              </span>
            {/if}
            {#if !touchMode}<kbd>V</kbd>{/if}
          </button>
        {:else}
          <button
            type="button"
            class="pill mic-pill"
            class:transmitting={$mediaIndicator.transmitting && !$mediaIndicator.micNoSignal}
            class:no-signal={$mediaIndicator.micNoSignal}
            tabindex="-1"
            data-testid="mic-indicator-pill"
            data-transmitting={$mediaIndicator.transmitting}
            data-no-signal={$mediaIndicator.micNoSignal}
            data-mic-level={Math.round($mediaIndicator.micLevel * 100)}
            aria-label={$mediaIndicator.micNoSignal
              ? 'No microphone signal detected'
              : $mediaIndicator.transmitting
                ? 'Microphone transmitting'
                : 'Microphone on'}
            title={$mediaIndicator.micNoSignal
              ? 'Microphone input is silent — check selected mic or hardware mute'
              : undefined}
            onclick={() => (onMicClick ? onMicClick() : onOpenOverlay())}
          >
            <span
              class="mic-dot"
              class:hot={$mediaIndicator.transmitting && !$mediaIndicator.micNoSignal}
              class:warn={$mediaIndicator.micNoSignal}
              aria-hidden="true"
            ></span>
            <Icon name={$mediaIndicator.micNoSignal ? 'micOff' : 'mic'} size={15} />
            {#if $mediaIndicator.micNoSignal}
              <span>No mic signal</span>
            {:else}
              <CopyLabel copied={$mediaIndicator.transmitting} label="Mic on" copiedLabel="TALKING" />
              <span
                class="mic-bars"
                class:hot={$mediaIndicator.transmitting}
                class:active={$mediaIndicator.micLevel > 0.02}
                data-testid="hud-mic-bars"
                aria-hidden="true"
              >
                <i style:transform={`scaleY(${(0.22 + Math.min(1, $mediaIndicator.micLevel * 1.15) * 0.78).toFixed(2)})`}></i>
                <i style:transform={`scaleY(${(0.22 + Math.min(1, $mediaIndicator.micLevel * 1.45) * 0.78).toFixed(2)})`}></i>
                <i style:transform={`scaleY(${(0.22 + Math.min(1, $mediaIndicator.micLevel * 0.95) * 0.78).toFixed(2)})`}></i>
              </span>
            {/if}
          </button>
        {/if}
      {:else if voicePermissionPending && onAllowMic}
        <button
          type="button"
          class="pill mic-pill"
          tabindex="-1"
          data-testid="mic-allow-pill"
          aria-label="Allow microphone access"
          onclick={onAllowMic}
        >
          <Icon name="micOff" size={15} />
          <span>Allow mic</span>
        </button>
      {:else if voicePttStandby}
        <button
          type="button"
          class="pill mic-pill"
          tabindex="-1"
          data-testid="mic-standby-pill"
          aria-label="Hold to talk"
          onpointerdown={handlePttDown}
          onpointerup={handlePttUp}
          onpointercancel={handlePttUp}
          onlostpointercapture={handlePttUp}
        >
          <Icon name="micOff" size={15} />
          <span>{touchMode ? 'Hold to talk' : 'Hold V'}</span>
          {#if !touchMode}<kbd>V</kbd>{/if}
        </button>
      {/if}

      {#if voicePlaybackBlocked && onUnlockVoice}
        <button
          type="button"
          class="pill voice-unlock-pill"
          tabindex="-1"
          data-testid="voice-unlock-pill"
          aria-label="Enable incoming voice audio"
          onclick={onUnlockVoice}
        >
          <Icon name="headphones" size={15} />
          <span>{touchMode ? 'Tap to hear voice' : 'Click to hear voice'}</span>
        </button>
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
          {#if !touchMode}<kbd>{onlyChatUnread ? 'T' : 'Shift+Tab'}</kbd>{/if}
        </button>
      {/if}
    </div>

    {#if streamChatActive}
      <div
        class="stream-hud-chat"
        class:touch={touchMode}
        class:quiet={streamChatQuiet && !streamUnread}
        class:locked={pointerLocked}
        data-testid="stream-hud-chat"
        aria-label="Stream chat overlay"
      >
        <div class="stream-hud-head">
          <button
            type="button"
            class="stream-hud-open"
            tabindex="-1"
            disabled={pointerLocked}
            aria-label={touchMode ? 'Open stream chat' : 'Open stream chat (Shift+T)'}
            onclick={onOpenLiveChat}
          >
            <Icon name="chat" size={14} />
            <span>Stream chat</span>
            {#if !touchMode}<kbd>Shift+T</kbd>{/if}
          </button>
          <button
            type="button"
            class="stream-hud-close"
            tabindex="-1"
            disabled={pointerLocked}
            data-testid="stream-hud-chat-close"
            aria-label="Close stream chat overlay"
            title="Hide stream chat"
            onclick={onCloseStreamChat}
          >
            <Icon name="close" size={13} />
          </button>
        </div>
        {#if visibleStreamChat.length > 0}
          <div class="stream-hud-body" aria-live="polite">
            <div class="hud-chat-lines">
              {#each visibleStreamChat as line (line.id)}
                {#if line.pubkey && !line.anonymous}
                  <a
                    class="stream-hud-line-row"
                    class:mine={line.mine}
                    class:tip={Boolean(line.tipSats)}
                    href={streamProfileHref(line.pubkey)}
                    tabindex="-1"
                    data-testid="stream-hud-chat-line"
                    onclick={(e) => handleStreamAuthorClick(e, line)}
                  >
                    <Publisher
                      pubkey={line.pubkey}
                      profile={$publisherDirectory.profiles.get(line.pubkey)}
                      relationship={relationshipFor($publisherDirectory, line.pubkey)}
                      own={Boolean(line.mine)}
                      favorite={$userRelations.favorites.has(line.pubkey)}
                      suffix={line.isHost && !line.mine ? 'Host' : ''}
                      size={18}
                    />
                    <span class="stream-hud-line-msg">
                      {#if line.tipSats}
                        <span class="stream-hud-tip">⚡ {line.tipSats.toLocaleString()}</span>
                      {/if}
                      {#if line.text}<span dir="auto">{line.text}</span>{/if}
                    </span>
                  </a>
                {:else}
                  <button
                    type="button"
                    class="stream-hud-line-row"
                    class:tip={Boolean(line.tipSats)}
                    tabindex="-1"
                    disabled={pointerLocked}
                    data-testid="stream-hud-chat-line"
                    onclick={onOpenLiveChat}
                  >
                    <strong dir="auto">{streamSenderName(line)}</strong>
                    <span class="stream-hud-line-msg">
                      {#if line.tipSats}
                        <span class="stream-hud-tip">⚡ {line.tipSats.toLocaleString()}</span>
                      {/if}
                      {#if line.text}<span dir="auto">{line.text}</span>{/if}
                    </span>
                  </button>
                {/if}
              {/each}
            </div>
          </div>
        {/if}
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
          <kbd>{item.kind === 'stream' ? 'Shift+T' : item.kind === 'chat' ? 'T' : 'Shift+Tab'}</kbd>
        {/if}
      </button>
    {/each}
  </div>
{/if}

<style>
  .top-left-hint {
    position: fixed;
    top: max(env(safe-area-inset-top), 12px);
    left: max(env(safe-area-inset-left), 14px);
    z-index: 7;
    display: inline-flex;
    align-items: center;
    gap: 12px;
    padding: 5px 10px;
    border-radius: 999px;
    background: #10152ad6;
    border: 1px solid #ffffff1c;
    color: #d6dcf5;
    font: 550 12.5px/1.2 var(--font-ui, 'Outfit Variable', 'Outfit Fallback', sans-serif);
    white-space: nowrap;
    opacity: 0.72;
    pointer-events: auto;
    transition: opacity 160ms ease, border-color 160ms ease, background 160ms ease;
  }
  .top-left-hint button {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: auto;
    min-height: 0;
    padding: 0;
    border: 0;
    border-radius: 0;
    background: none;
    box-shadow: none;
    color: inherit;
    font: inherit;
    opacity: 1;
    transform: none;
    cursor: pointer;
  }
  @media (max-width: 560px) {
    .top-left-hint .hint-controls {
      display: none;
    }
  }
  .top-left-hint.below-fps {
    top: calc(max(env(safe-area-inset-top), 12px) + 32px);
  }
  .top-left-hint:hover:not(.locked),
  .top-left-hint.urgent {
    opacity: 0.96;
    background: #10152ae0;
    border-color: #d5ff7866;
    color: white;
  }
  .top-left-hint.locked,
  .top-left-hint.locked button {
    pointer-events: none;
    cursor: default;
  }
  .hint-lead {
    color: #d5ff78;
    font-weight: 620;
  }
  .hint-sep {
    color: #8f96b8;
  }
  .hud-chat {
    position: fixed;
    left: max(env(safe-area-inset-left), 14px);
    bottom: max(env(safe-area-inset-bottom), 14px);
    z-index: 7;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    height: auto;
    min-height: 0;
    max-width: min(300px, calc(100vw - 28px));
    padding: 6px 12px;
    border-radius: 999px;
    border: 1px solid #ffffff1c;
    background: #10152ae0;
    color: #e6ebff;
    box-shadow: 0 8px 24px #0000003d;
    font: 500 13px/1.35 var(--font-ui, 'Outfit Variable', 'Outfit Fallback', sans-serif);
    white-space: normal;
    text-align: left;
    cursor: pointer;
    pointer-events: auto;
    transition: opacity 220ms ease, border-color 160ms ease, background 160ms ease;
  }
  .hud-chat.has-messages {
    padding: 10px 14px 8px;
    border-radius: 20px;
    min-width: 170px;
  }
  .hud-chat.quiet {
    opacity: 0.72;
  }
  .hud-chat:hover:not(:disabled) {
    opacity: 1;
    background: #10152ae6;
    border-color: #d5ff7866;
  }
  .hud-chat.locked {
    pointer-events: none;
    cursor: default;
  }
  .hud-chat.touch {
    bottom: auto;
    top: max(env(safe-area-inset-top), 12px);
    left: max(env(safe-area-inset-left), 12px);
    max-width: min(200px, calc(100vw - 224px));
  }
  .hud-chat.touch.has-messages {
    min-width: 0;
    padding: 8px 10px 6px;
  }
  .hud-chat.touch.below-fps {
    top: calc(max(env(safe-area-inset-top), 12px) + 32px);
  }
  .hud-chat-lines {
    display: flex;
    flex-direction: column;
    gap: 3px;
    width: 100%;
    min-width: 0;
  }
  .hud-chat-line {
    font-size: 12.5px;
    line-height: 1.35;
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .hud-chat-line strong {
    color: #d5ff78;
    font-weight: 640;
    margin-right: 5px;
  }
  .hud-chat-line.mine strong {
    color: #ffffff;
  }
  .hud-chat-line span {
    color: #dce2f8;
  }
  .hud-chat-line.failed span {
    opacity: 0.68;
  }
  .hud-chat-failed {
    margin-left: 5px;
    font-style: normal;
    font-size: 11px;
    color: #ffb8c5;
  }
  .hud-chat-foot {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    font-weight: 560;
    color: #c8cff0;
  }
  .voice-unlock-pill {
    border-color: #d5ff7878;
    background: #152126eb;
    color: #eef8dc;
  }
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
    background: #10152aeb;
    color: white;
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
  .mic-pill.no-signal {
    border-color: #fbbf2488;
    background: #2b2112f0;
    color: #fde68a;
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
  .mic-dot.warn {
    background: #fbbf24;
    box-shadow: 0 0 0 3px #fbbf2440;
  }
  .mic-bars {
    display: inline-flex;
    align-items: flex-end;
    gap: 2px;
    height: 13px;
    flex: none;
    opacity: 0.48;
    transition: opacity 90ms ease;
  }
  .mic-bars.active,
  .mic-bars.hot {
    opacity: 1;
  }
  .mic-bars i {
    display: block;
    width: 2.5px;
    height: 100%;
    border-radius: 999px;
    background: #d5ff78;
    transform-origin: bottom;
    transition: transform 70ms linear, background-color 90ms ease;
  }
  .mic-bars.hot i {
    background: #ff7a86;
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
    padding: 2px 7px;
    border-radius: 999px;
    background: #ffffff14;
    border: 1px solid #ffffff26;
    color: #e4e8fa;
    font-size: 11px;
    font-weight: 600;
    font-family: inherit;
    line-height: 1.3;
  }
  .stream-hud-chat {
    pointer-events: auto;
    display: flex;
    flex-direction: column;
    gap: 6px;
    width: min(280px, calc(100vw - 28px));
    padding: 8px 10px;
    border-radius: 16px;
    border: 1px solid #ff4f5e42;
    background: #10152ade;
    color: #e6ebff;
    box-shadow: 0 8px 24px #0000004d;
    transition: opacity 220ms ease, border-color 160ms ease, background 160ms ease;
  }
  .stream-hud-chat.touch {
    width: min(230px, calc(100vw - 28px));
    padding: 7px 9px;
  }
  .stream-hud-chat.quiet {
    opacity: 0.78;
  }
  .stream-hud-chat:hover:not(.locked) {
    opacity: 1;
    background: #10152aeb;
    border-color: #ff4f5e78;
  }
  .stream-hud-chat.locked {
    pointer-events: none;
  }
  .stream-hud-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .stream-hud-open,
  .stream-hud-close,
  .stream-hud-body {
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    padding: 0;
    margin: 0;
    cursor: pointer;
    box-shadow: none;
    height: auto;
    min-height: 0;
  }
  .stream-hud-open {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    font-weight: 600;
    color: #eef3ff;
    min-width: 0;
  }
  .stream-hud-close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    border-radius: 999px;
    color: #b7c0e3;
    flex: none;
    transition: background 140ms ease, color 140ms ease;
  }
  .stream-hud-close:hover:not(:disabled) {
    background: #ffffff1a;
    color: white;
  }
  .stream-hud-body {
    width: 100%;
    text-align: left;
  }
  .stream-hud-line-row {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    width: 100%;
    padding: 4px 6px;
    margin: 0 -6px;
    border: 0;
    border-radius: 10px;
    background: transparent;
    color: #e6ebff;
    font: inherit;
    font-size: 12.5px;
    line-height: 1.35;
    text-align: left;
    text-decoration: none;
    cursor: pointer;
    box-shadow: none;
    height: auto;
    min-height: 0;
    transition: background 140ms ease;
  }
  .stream-hud-line-row:hover {
    background: #ffffff14;
  }
  .stream-hud-line-row :global(.publisher) {
    font-size: 12px;
    font-weight: 620;
    color: #d5ff78;
    --pub-ring: #10152a;
  }
  .stream-hud-line-row.mine :global(.publisher) {
    color: #ffffff;
  }
  .stream-hud-line-row.tip :global(.publisher) {
    color: #fbbf24;
  }
  .stream-hud-line-msg {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    overflow-wrap: anywhere;
    padding-left: 25px;
    color: #dce2f8;
  }
  .stream-hud-tip {
    display: inline-flex;
    align-items: center;
    margin-right: 5px;
    padding: 0 6px;
    border-radius: 999px;
    background: #f59e0b38;
    color: #fbbf24;
    font-size: 11px;
    font-weight: 700;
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
