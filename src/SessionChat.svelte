<script module lang="ts">
  import type { NetSessionStatus } from './sandbox/net'

  export interface SessionChatLine {
    id: string
    name: string
    pubkey?: string
    text: string
    mine: boolean
    createdAt?: number
    undelivered?: boolean
  }

  export interface SessionChatBinding {
    messages: SessionChatLine[]
    status: NetSessionStatus
    peers: number
    send: (text: string) => boolean
    onClearUnread?: () => void
    hudChat?: boolean
    onToggleHudChat?: () => void
    voiceListen?: boolean
    voiceSpeak?: boolean
    voicePermissionPending?: boolean
    micMode?: 'ptt' | 'open'
    micDeviceId?: string
    onSelectMicDevice?: (deviceId: string) => void
    onToggleVoiceListen?: () => void
    onToggleVoiceSpeak?: () => void
    onToggleMicMode?: () => void
    voiceError?: string
  }
</script>

<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte'
  import Icon from './Icon.svelte'
  import Publisher from './Publisher.svelte'
  import StableLabel from './StableLabel.svelte'
  import { formatChatIso, formatChatTime, formatChatTooltip } from './chat-time'
  import {
    listAudioInputDevices,
    mediaIndicator,
    type AudioInputDevice,
  } from './media-devices'
  import { gamePersonal } from './game-linear-store'
  import {
    getNotificationPermission,
    requestNotificationPermission,
    subscribeNotificationPermission,
    type BrowserNotificationPermission,
  } from './notifications'
  import { publisherDirectory } from './publisher-directory'

  export let messages: SessionChatLine[] = []
  export let status: NetSessionStatus = 'idle'
  export let peers = 0
  export let active = false
  export let onSend: (text: string) => boolean
  export let onSetupMultiplayer: (() => void) | undefined = undefined
  export let onInvite: (() => void) | undefined = undefined
  export let onOpenProfile: ((pubkey: string, fallbackName?: string) => void) | undefined = undefined
  export let onClearUnread: (() => void) | undefined = undefined
  export let hudChat = true
  export let onToggleHudChat: (() => void) | undefined = undefined
  export let voiceListen = true
  export let voiceSpeak = false
  export let voicePermissionPending = false
  export let micMode: 'ptt' | 'open' = 'ptt'
  export let micDeviceId = ''
  export let onSelectMicDevice: ((deviceId: string) => void) | undefined = undefined
  export let onToggleVoiceListen: (() => void) | undefined = undefined
  export let onToggleVoiceSpeak: (() => void) | undefined = undefined
  export let onToggleMicMode: (() => void) | undefined = undefined
  export let voiceError = ''

  let input: HTMLInputElement | undefined
  let log: HTMLDivElement | undefined
  let draft = ''
  let error = ''
  let lastCount = 0
  let micDevices: AudioInputDevice[] = []
  let notifPermission: BrowserNotificationPermission = getNotificationPermission()
  $: notificationsEnabled = $gamePersonal.settings.desktopNotifications
  $: if (active) notifPermission = getNotificationPermission()

  async function enableNotifications() {
    notifPermission = await requestNotificationPermission()
  }

  async function refreshMicDevices() {
    const res = await listAudioInputDevices()
    micDevices = res.devices
  }

  onMount(() => {
    void refreshMicDevices()
    notifPermission = getNotificationPermission()
    const unsubNotif = subscribeNotificationPermission((perm) => {
      notifPermission = perm
    })
    const onDeviceChange = () => {
      void refreshMicDevices()
    }
    navigator.mediaDevices?.addEventListener?.('devicechange', onDeviceChange)
    return () => {
      unsubNotif()
      navigator.mediaDevices?.removeEventListener?.('devicechange', onDeviceChange)
    }
  })

  onDestroy(() => {})

  $: if (active && voiceSpeak) {
    void refreshMicDevices()
  }

  $: inSession = status === 'hosting' || status === 'connected'
  $: canSend = inSession && peers > 0
  $: if (canSend && error) error = ''

  $: if (messages.length !== lastCount) {
    lastCount = messages.length
    if (active) void tick().then(scroll)
  }

  function send() {
    if (!inSession) {
      error = 'Host or join a multiplayer session to chat.'
      return
    }
    if (peers <= 0) {
      error = 'Waiting for another player to join this session.'
      return
    }
    if (!draft.trim()) return
    if (!onSend(draft)) {
      error = 'Couldn’t send. Check your session connection.'
      return
    }
    error = ''
    draft = ''
    input?.focus()
    void tick().then(scroll)
  }

  function scroll() {
    if (log) log.scrollTop = log.scrollHeight
  }

  export function focusInput() {
    onClearUnread?.()
    input?.focus({ preventScroll: true })
    void tick().then(scroll)
  }

  $: if (active && input) {
    focusInput()
  }
</script>

<div class="room">
  <span class="status">
    {#if canSend}<i aria-hidden="true"></i>{/if}
    <b>
      {canSend
        ? 'Connected'
        : inSession
          ? 'Waiting for players'
          : status === 'connecting'
            ? 'Connecting…'
            : 'Offline'}
    </b>
  </span>
  <span class="meta">
    {#if inSession}
      {peers + 1} {peers === 0 ? 'player' : 'players'}
    {:else if status === 'connecting'}
      Joining session
    {:else}
      Not in a session
    {/if}
  </span>
</div>

{#if inSession && (onToggleVoiceSpeak || onToggleVoiceListen)}
  <div class="voice-strip" role="group" aria-label="Session voice">
    {#if onToggleVoiceSpeak}
      {@const micActive = voiceSpeak && !voicePermissionPending}
      <button
        type="button"
        class="voice-btn"
        class:on={micActive}
        aria-pressed={micActive}
        onclick={onToggleVoiceSpeak}
      >
        <Icon name={micActive ? 'mic' : 'micOff'} size={15} />
        <StableLabel
          active={voicePermissionPending ? 'Allow mic' : voiceSpeak ? (micMode === 'ptt' ? 'Mic (hold V)' : 'Mic on') : 'Mic off'}
          states={['Mic off', 'Allow mic', 'Mic (hold V)', 'Mic on']}
        />
      </button>
    {/if}
    {#if onToggleVoiceListen}
      <button
        type="button"
        class="voice-btn"
        class:on={voiceListen}
        aria-pressed={voiceListen}
        onclick={onToggleVoiceListen}
      >
        <Icon name={voiceListen ? 'headphones' : 'headphonesOff'} size={15} />
        <StableLabel active={voiceListen ? 'Listening' : 'Voice muted'} states={['Listening', 'Voice muted']} />
      </button>
    {/if}
    {#if onToggleMicMode}
      <button
        type="button"
        class="voice-btn"
        class:on={micMode === 'open'}
        data-testid="session-chat-mic-mode"
        aria-pressed={micMode === 'open'}
        title={micMode === 'ptt'
          ? 'Push to talk (hold V) — click for continuous Voice activity'
          : 'Continuous Voice activity — click for Push to talk (hold V)'}
        onclick={onToggleMicMode}
      >
        <StableLabel active={micMode === 'ptt' ? 'Push to talk' : 'Voice auto'} states={['Push to talk', 'Voice auto']} />
      </button>
    {/if}
  </div>
  {#if voiceSpeak && !voicePermissionPending && onSelectMicDevice}
    <label class="mic-picker">
      <span>Mic</span>
      <select
        aria-label="Microphone"
        data-testid="session-mic-select"
        value={micDeviceId}
        onchange={(e) => onSelectMicDevice?.((e.currentTarget as HTMLSelectElement).value)}
      >
        <option value="">System default</option>
        {#if micDeviceId && !micDevices.some((d) => d.deviceId === micDeviceId)}
          <option value={micDeviceId}>Saved microphone</option>
        {/if}
        {#each micDevices as dev (dev.deviceId)}
          <option value={dev.deviceId}>{dev.label}</option>
        {/each}
      </select>
    </label>
    <div class="mic-meter-row" data-testid="session-mic-meter">
      <div class="mic-meter-track" role="meter" aria-label="Microphone level" aria-valuemin="0" aria-valuemax="100" aria-valuenow={Math.round($mediaIndicator.micLevel * 100)}>
        <div
          class="mic-meter-fill"
          class:hot={$mediaIndicator.transmitting}
          style:width={`${Math.round($mediaIndicator.micLevel * 100)}%`}
        ></div>
      </div>
      {#if $mediaIndicator.micNoSignal}
        <span class="mic-warn" role="status">No mic signal — check input or mute</span>
      {/if}
    </div>
  {/if}
  {#if voiceError}
    <p class="err voice-err" role="alert" data-testid="session-voice-error">{voiceError}</p>
  {/if}
{/if}

{#if onToggleHudChat || (notificationsEnabled && notifPermission === 'default')}
  <div class="chat-opts">
    {#if onToggleHudChat}
      <label class="hud-toggle">
        <input
          type="checkbox"
          checked={hudChat}
          data-testid="toggle-hud-chat"
          onchange={() => onToggleHudChat?.()}
        />
        <span>Show latest messages in game HUD</span>
      </label>
    {/if}
    {#if notificationsEnabled && notifPermission === 'default'}
      <button
        type="button"
        class="notif-btn"
        data-testid="enable-notifications-btn"
        onclick={enableNotifications}
      >
        <Icon name="bell" size={14} />
        <span>Enable notifications</span>
      </button>
    {/if}
  </div>
{/if}

<div class="log" role="log" bind:this={log}>
  {#each messages as line (line.id)}
    {@const timeLabel = formatChatTime(line.createdAt)}
    {@const timeTitle = formatChatTooltip(line.createdAt)}
    <div class="line" class:mine={line.mine} class:failed={line.undelivered} title={timeTitle || undefined}>
      <div class="line-body">
        {#if line.pubkey && onOpenProfile && !line.mine}
          <button
            type="button"
            class="sender-link"
            onclick={() => onOpenProfile?.(line.pubkey!, line.name)}
          >
            <Publisher pubkey={line.pubkey} profile={$publisherDirectory.profiles.get(line.pubkey)} fallback={line.name} />
          </button>
        {:else if line.mine && line.pubkey}
          <b><Publisher own pubkey={line.pubkey} profile={$publisherDirectory.profiles.get(line.pubkey)} fallback={line.name} /></b>
        {:else}
          <b>{line.name}</b>
        {/if}
        <span dir="auto">{line.text}</span>
        {#if line.undelivered}
          <em class="undelivered" data-testid="chat-undelivered">Not delivered</em>
        {/if}
      </div>
      {#if timeLabel}
        <time class="time" datetime={formatChatIso(line.createdAt)} title={timeTitle || undefined}>{timeLabel}</time>
      {/if}
    </div>
  {:else}
    <p>
      {#if canSend}
        Say hello to players in this session.
      {:else if inSession}
        Waiting for other players to join this game.
      {:else if status === 'connecting'}
        Connecting…
      {:else}
        Host or join a multiplayer session to chat with players in this game.
      {/if}
    </p>
  {/each}
</div>

<form
  onsubmit={(e) => {
    e.preventDefault()
    send()
  }}
>
  <input
    aria-label="Chat message"
    placeholder={canSend ? 'Send a message' : inSession ? 'Waiting for players…' : 'Join a multiplayer session to chat'}
    maxlength="240"
    autocomplete="off"
    bind:this={input}
    bind:value={draft}
  />
  <button type="submit" aria-label="Send" disabled={!draft.trim() || !canSend}>
    <Icon name="send" />
  </button>
</form>

{#if error}<p class="err" role="alert">{error}</p>{:else if messages.at(-1)?.undelivered}<p class="err" role="status" data-testid="chat-delivery-hint">Message wasn’t acknowledged — the host or other players may be on an older version.</p>{/if}

<p class="note">
  Private to current players in this game. Clears when the session ends.
</p>

{#if !inSession && status !== 'connecting' && onSetupMultiplayer}
  <button type="button" class="action" onclick={onSetupMultiplayer}>Set up multiplayer</button>
{:else if inSession && peers === 0 && onInvite}
  <button type="button" class="action" onclick={onInvite}>Invite players</button>
{/if}

<style>
  .room,
  form {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 15px;
    gap: 10px;
  }
  .status {
    display: inline-flex;
    align-items: center;
    gap: 7px;
  }
  .status i {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--green);
    flex: none;
  }
  .meta {
    color: var(--muted);
    font-size: 14px;
  }
  .voice-strip {
    display: flex;
    gap: 8px;
    margin-top: 10px;
  }
  .voice-btn {
    flex: 1 1 0;
    min-width: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    height: 36px;
    padding: 0 14px;
    border-radius: 999px;
    border: 1px solid #ffffff20;
    background: #ffffff0e;
    color: #d6dcf5;
    font: inherit;
    font-size: 13.5px;
    font-weight: 560;
    cursor: pointer;
  }
  .voice-btn:hover {
    background: #ffffff18;
  }
  .voice-btn.on {
    border-color: #d5ff7878;
    background: #d5ff7816;
    color: var(--green);
  }
  .mic-picker {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 8px;
    font-size: 13px;
    color: var(--muted);
  }
  .mic-picker select {
    flex: 1;
    min-width: 0;
    height: 34px;
    padding: 0 16px;
    border-radius: 999px;
    border: 1px solid #ffffff22;
    background: #0004;
    color: white;
    font: inherit;
    font-size: 13px;
    cursor: pointer;
  }
  .mic-meter-row {
    display: flex;
    flex-direction: column;
    gap: 5px;
    margin-top: 7px;
  }
  .mic-meter-track {
    height: 6px;
    border-radius: 999px;
    background: #ffffff16;
    overflow: hidden;
  }
  .mic-meter-fill {
    height: 100%;
    border-radius: 999px;
    background: var(--green);
    transition: width 70ms linear;
  }
  .mic-meter-fill.hot {
    background: #ff5c6c;
  }
  .mic-warn {
    font-size: 12px;
    color: #fde68a;
  }
  .chat-opts {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-top: 10px;
  }
  .hud-toggle {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    color: #cfd5ec;
    cursor: pointer;
    user-select: none;
  }
  .notif-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 30px;
    padding: 0 11px;
    border: 1px solid #ffffff1c;
    border-radius: 999px;
    background: #ffffff10;
    color: #e4e9ff;
    font: 600 12.5px/1 inherit;
    cursor: pointer;
    white-space: nowrap;
  }
  .notif-btn:hover {
    background: #ffffff1d;
    border-color: #d5ff7848;
  }
  .hud-toggle input {
    flex: none;
    width: 15px;
    height: 15px;
    margin: 0;
    padding: 0;
    accent-color: var(--green);
    cursor: pointer;
  }
  .log {
    height: clamp(110px, 26dvh, 230px);
    background: #0003;
    overflow: auto;
    overflow-wrap: anywhere;
    border-radius: 13px;
    margin: 12px 0;
    padding: 12px;
    line-height: 1.55;
  }
  .log > div {
    margin-bottom: 4px;
  }
  .log > div.line {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
  }
  .log .line-body {
    min-width: 0;
    flex: 1;
  }
  .log .time {
    flex: none;
    font-size: 11.5px;
    color: var(--muted);
    opacity: 0.72;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .log > div.line:hover .time {
    opacity: 1;
  }
  .log > div:last-child {
    margin-bottom: 0;
  }
  .log b,
  .sender-link {
    color: var(--green);
    font-weight: 620;
    margin-right: 6px;
  }
  .log .mine b {
    color: #eef3ff;
  }
  .log .failed .line-body > span {
    opacity: 0.65;
  }
  .undelivered {
    margin-left: 6px;
    font-style: normal;
    font-size: 12px;
    color: #ffb8c5;
  }
  .sender-link {
    max-width: 100%;
    display: inline-flex;
    vertical-align: middle;
    background: none;
    border: none;
    padding: 0;
    height: auto;
    width: auto;
    font: inherit;
    font-weight: 620;
    cursor: pointer;
    border-radius: 0;
  }
  .sender-link:hover {
    text-decoration: underline;
    background: none;
  }
  p {
    font-size: 14px;
    color: var(--muted);
    line-height: 1.45;
    margin: 10px 0 0;
  }
  .log p {
    margin: 0;
  }
  .err {
    color: #ffb8c5;
  }
  .note {
    font-size: 13px;
    color: var(--muted);
    line-height: 1.45;
  }
  input {
    font: inherit;
    background: #0003;
    color: white;
    border: 1px solid #ffffff30;
    border-radius: 999px;
    flex: 1;
    min-width: 0;
    height: 42px;
    padding: 0 16px;
    box-sizing: border-box;
  }
  button[type='submit'] {
    display: flex;
    justify-content: center;
    align-items: center;
    cursor: pointer;
    border: none;
    background: var(--green);
    color: #101123;
    border-radius: 999px;
    width: 42px;
    padding: 0;
    height: 42px;
    font: inherit;
    font-weight: 550;
    flex: none;
  }
  button[type='submit']:disabled {
    opacity: 0.55;
    cursor: default;
  }
  .action {
    display: flex;
    justify-content: center;
    align-items: center;
    width: 100%;
    height: 42px;
    margin-top: 12px;
    border: none;
    border-radius: 999px;
    background: #ffffff15;
    color: white;
    font: inherit;
    font-weight: 550;
    cursor: pointer;
  }
  .action:hover {
    background: #ffffff22;
  }
</style>
