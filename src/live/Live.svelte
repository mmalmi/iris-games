<script lang="ts">
  import { canShortcut } from '../shortcuts'
  import { onDestroy, tick } from 'svelte'
  import type { Account } from '../accounts'
  import {
    closeNotificationsByTag,
    isAppInForeground,
    notifyBackgroundMessage,
  } from '../notifications'
  import CopyLabel from '../CopyLabel.svelte'
  import Icon from '../Icon.svelte'
  import StableLabel from '../StableLabel.svelte'
  import Chat from './Chat.svelte'
  import Profile from './Profile.svelte'
  import { gameLibrary } from '../entries'
  import { gamePersonal, setMicMode } from '../game-linear-store'
  import {
    acquireCamera,
    acquireMic,
    formatMediaError,
    mediaIndicator,
    releaseMic,
    syncIndicatorMicMode,
  } from '../media-devices'
  import type { Session, Row } from './session'
  import type { StreamHudMessage } from '../OverlayAlerts.svelte'
  import { isHashtreeBroadcast, type Broadcast } from './links'
  export let game = ''
  export let gameUrl = ''
  export let watch: Broadcast | undefined = undefined
  export let getCanvas: () => HTMLCanvasElement = () => screen
  export let pause: (value: boolean) => void = () => {}
  export let account: Account | undefined = undefined
  export let audio: MediaStream | undefined = undefined
  export let streaming = false
  export let streamPublic = false
  export let viewers = 0
  export let unread = false
  export let showChatOverlay = true
  export let chatMessages: StreamHudMessage[] = []
  export let disabled = false
  export let showLabel = false
  export let onChat: ((msg: { pubkey: string; text: string }) => void) | undefined = undefined
  export let onOpenProfile: ((pubkey: string, fallbackName?: string) => void) | undefined = undefined
  export let onOpenChange: ((open: boolean) => void) | undefined = undefined
  export let onFocusStream: (() => void) | undefined = undefined
  let screen: HTMLCanvasElement, videoEl: HTMLVideoElement, modal: HTMLDialogElement
  let session: Session | undefined
  let controller: AbortController | undefined
  let rows: Row[] = []
  let listed = false,
    saveReplay = false,
    identify = false,
    busy = false,
    playing = false,
    muted = true,
    copied = false,
    opened = false
  let watchMode: 'live' | 'replay' = 'live'
  let issue = '',
    note = '',
    mediaIssue = '',
    lastNotifiedRowId = ''
  let micEnabled = false,
    camEnabled = false,
    micBusy = false,
    camBusy = false
  let micStream: MediaStream | undefined
  let camStream: MediaStream | undefined
  let stopCameraHandle: (() => void) | undefined
  let camPreviewEl: HTMLVideoElement | undefined
  $: isHashtreeWatch = Boolean(watch && isHashtreeBroadcast(watch))
  $: micMode = $gamePersonal.settings.micMode
  $: syncIndicatorMicMode(micMode)
  $: micLive = micEnabled && (micMode === 'open' || $mediaIndicator.pttHeld)
  $: streaming = !!session || busy
  $: streamPublic = Boolean(session?.isPublic)
  $: chatMessages = session
    ? rows.slice(-8).map((row) => ({
        id: row.id,
        pubkey: row.pubkey,
        text: row.text,
        mine: row.pubkey === session!.me,
        isHost: row.pubkey === session!.room.host,
        tipSats: row.tip?.amountSats,
        anonymous: row.tip?.anonymous,
      }))
    : []
  $: session?.setAudio(audio)
  $: session?.setMic(micStream, micLive)
  $: session?.setMicLive(micLive)
  $: session?.setCamera(camStream)
  $: if (camPreviewEl) {
    if (camStream && camPreviewEl.srcObject !== camStream) {
      camPreviewEl.srcObject = camStream
      void camPreviewEl.play().catch(() => {})
    } else if (!camStream && camPreviewEl.srcObject) {
      camPreviewEl.srcObject = null
    }
  }
  function shortcut(e: KeyboardEvent) {
    if (disabled || !session || e.code !== 'KeyT' || (!watch && !e.shiftKey) || !canShortcut(e)) return
    e.preventDefault()
    if (!watch) show()
    void tick().then(() => chat?.focus())
  }
  let chat: Chat
  function show() {
    opened = true
    unread = false
    copied = false
    closeNotificationsByTag('iris-games:stream')
    onOpenChange?.(true)
    pause(true)
    if (!modal.open) modal.showModal()
  }
  function disableMic() {
    micEnabled = false
    micStream = undefined
    releaseMic('stream')
    session?.setMic(undefined, false)
  }

  function disableCamera() {
    camEnabled = false
    camStream = undefined
    const stopCam = stopCameraHandle
    stopCameraHandle = undefined
    stopCam?.()
    session?.setCamera(undefined)
  }

  async function toggleMic() {
    if (micBusy) return
    mediaIssue = ''
    if (micEnabled) {
      disableMic()
      return
    }
    micBusy = true
    try {
      const stream = await acquireMic('stream', {
        onEnded: () => {
          micEnabled = false
          micStream = undefined
          session?.setMic(undefined, false)
        },
        onStreamChanged: (next) => {
          if (!micEnabled) return
          micStream = next
          session?.setMic(next, micMode === 'open' || $mediaIndicator.pttHeld)
        },
      })
      micStream = stream
      micEnabled = true
      session?.setMic(stream, micMode === 'open' || $mediaIndicator.pttHeld)
    } catch (error) {
      mediaIssue = formatMediaError(error, 'microphone')
      disableMic()
    } finally {
      micBusy = false
    }
  }

  async function toggleCamera() {
    if (camBusy) return
    mediaIssue = ''
    if (camEnabled) {
      disableCamera()
      return
    }
    camBusy = true
    try {
      const acquired = await acquireCamera('stream', 'pip', () => {
        camEnabled = false
        camStream = undefined
        stopCameraHandle = undefined
        session?.setCamera(undefined)
      })
      camStream = acquired.stream
      stopCameraHandle = acquired.stop
      camEnabled = true
      session?.setCamera(acquired.stream)
    } catch (error) {
      mediaIssue = formatMediaError(error, 'camera')
      disableCamera()
    } finally {
      camBusy = false
    }
  }

  function hide() {
    if (!opened && !modal?.open) return
    opened = false
    modal?.close()
    // Release previewed mic/camera immediately if the user closes before going live.
    if (!streaming) {
      disableMic()
      disableCamera()
      mediaIssue = ''
    }
    onOpenChange?.(false)
    pause(false)
  }
  export function open() {
    show()
  }
  export function openChat() {
    show()
    void tick().then(() => chat?.focus())
  }
  export function close() {
    hide()
  }
  export function isOpen() {
    return opened
  }
  function stop(message = '') {
    const active = controller
    controller = undefined
    active?.abort()
    session = undefined
    disableMic()
    disableCamera()
    issue = message
    mediaIssue = ''
    busy = playing = false
    rows = []
    note = ''
    muted = true
    unread = false
    viewers = 0
    identify = false
    listed = false
    saveReplay = false
    showChatOverlay = true
    chatMessages = []
    watchMode = 'live'
  }
  onDestroy(() => stop())
  async function start() {
    if (streaming) return
    note = issue = ''
    busy = true
    controller = new AbortController()
    const { signal } = controller
    try {
      const { startSession } = await import('./session')
      signal.throwIfAborted()
      const current = await startSession({
        canvas: getCanvas(),
        video: videoEl,
        game,
        gameUrl,
        watch,
        signal,
        audio,
        mic: micStream,
        micLive,
        camera: camStream,
        publicStream: listed,
        saveReplay: listed && saveReplay,
        profile: identify ? account?.pubkey : undefined,
        update(value) {
          const last = value.at(-1)
          if (last && last.pubkey !== session?.me && last.id !== lastNotifiedRowId) {
            lastNotifiedRowId = last.id
            if (!isAppInForeground()) {
              notifyBackgroundMessage({
                id: 'stream:' + last.id,
                title: 'Iris Games',
                body: 'New stream chat message',
                tag: 'iris-games:stream',
                onClick: () => {
                  onFocusStream?.()
                  if (!watch) openChat()
                  else void tick().then(() => chat?.focus())
                },
              })
            }
            if (!opened && !watch) {
              unread = true
              if (isAppInForeground()) onChat?.({ pubkey: last.pubkey, text: last.text })
            }
          }
          rows = value
        },
        viewers(n) {
          viewers = n
        },
        ended(message) {
          if (!signal.aborted) stop(message)
        },
        ready() {
          if (!signal.aborted) playing = true
        },
        notice(message) {
          if (!signal.aborted) note = message
        },
        onModeChange(mode) {
          if (!signal.aborted) watchMode = mode
        },
      })
      if (!signal.aborted) session = current
    } catch (error) {
      if (!signal.aborted)
        stop(
          error instanceof Error && error.message.includes('VP8')
            ? error.message
            : 'Couldn’t connect. Check your browser and try again.',
        )
    } finally {
      if (!signal.aborted) busy = false
    }
  }
  async function copy() {
    if (!session) return
    try {
      await navigator.clipboard.writeText(session.link)
      copied = true
    } catch {
      note = 'Select the watch link to copy it.'
    }
  }
</script>

<svelte:window onkeydown={shortcut} onpagehide={() => stop()} />
{#if watch}
  <section class="theater">
    <div class="top">
      <a href={gameLibrary}><Icon name="back" /> Games</a>
      {#if playing}<div class="badge" class:replay={watchMode === 'replay'}>{watchMode === 'replay' ? 'Replay' : 'Live'}</div>{/if}
      {#if !streaming}<Profile bind:account />
      {:else}<button class="secondary" onclick={() => stop()}>Leave</button>{/if}
    </div>
    <div class="stage">
      {#if isHashtreeWatch}
        <video
          bind:this={videoEl}
          data-playing={playing}
          controls={playing}
          playsinline
          muted={muted}
          aria-label="Game stream"
        ></video>
      {:else}
        <canvas bind:this={screen} data-playing={playing} aria-label="Game stream"></canvas>
      {/if}
      {#if !playing}
        <div class="welcome">
          <div class="air"><Icon name="live" size={35} /></div>
          <h1>
            {issue ||
              (streaming ? 'Waiting for the player…' : watch.secret ? 'Link-only stream' : 'Public stream')}
          </h1>
          {#if !streaming}
            <p>
              {#if isHashtreeWatch}
                Watch the live stream. Stream chat is public and can be saved.
              {:else}
                Connect directly to the player. {watch.secret
                  ? 'Anyone with this link can watch and read the encrypted chat.'
                  : 'Stream chat is public and can be saved.'} Peers may see your IP address.
              {/if}
            </p>
            {#if account}<label class="choice"
                ><input type="checkbox" bind:checked={identify} /> Chat as {account.name ||
                  'my Iris profile'}</label
              >{/if}
            <button class="accent" onclick={start}><Icon name="live" /> Watch stream</button>
          {/if}
        </div>
      {:else if !isHashtreeWatch}
        <button
          class="glass square listen"
          aria-label={muted ? 'Unmute stream' : 'Mute stream'}
          onclick={() => {
            muted = !muted
            session?.setMuted(muted)
          }}><Icon name={muted ? 'muted' : 'sound'} /></button
        >
      {/if}
    </div>
    {#if session}<aside><Chat bind:this={chat} {rows} {session} {onOpenProfile} /></aside>{/if}
  </section>
{:else}
  <button
    class="glass broadcast"
    class:square={!showLabel}
    class:active={streaming}
    title={streaming ? 'Stream chat and controls (Shift + T)' : 'Stream game'}
    aria-label="Stream game"
    onclick={show}
  >
    <Icon name="live" size={showLabel ? 18 : 21} />
    {#if showLabel}
      <span class="stream-label">
        <StableLabel active={streaming ? 'Live' : 'Stream'} states={['Stream', 'Live']} />
      </span>
    {/if}
    {#if unread || issue}<i></i>{/if}
  </button>
  <dialog
    class="studio"
    bind:this={modal}
    oncancel={(e) => {
      e.preventDefault()
      hide()
    }}
  >
    <div class="row title">
      <h2>
        {#if session}
          <span class="badge">Live</span>
          {#if session.mode === 'p2p'}{viewers} watching{:else}Public{/if}
        {:else}
          Stream game
        {/if}
      </h2>
      <button class="bare" aria-label="Close" onclick={hide}><Icon name="close" /></button>
    </div>
    {#if session}
      <div class="row copy">
        <input
          aria-label="Watch link"
          readonly
          value={session.link}
          onclick={(e) => e.currentTarget.select()}
        />
        <button class="secondary" onclick={copy}
          ><CopyLabel {copied} icon="copy" iconSize={17} label="Copy" /></button
        >
      </div>
      <p>
        {session.room.secret
          ? 'Link only'
          : session.saveReplay
            ? 'Public · Saving stream'
            : 'Public'} · Close this panel to play.
      </p>
      <label class="choice"
        ><input type="checkbox" bind:checked={showChatOverlay} />Show chat in overlay</label
      >
      <div class="media-bar" role="group" aria-label="Stream media">
        <button
          type="button"
          class="media-toggle"
          class:on={micEnabled}
          class:live={micLive}
          aria-pressed={micEnabled}
          disabled={micBusy}
          onclick={toggleMic}
        >
          <Icon name={micEnabled ? 'mic' : 'micOff'} size={17} />
          <StableLabel
            active={micEnabled ? (micLive ? 'Mic live' : 'Mic (hold V)') : 'Mic off'}
            states={['Mic off', 'Mic (hold V)', 'Mic live']}
          />
        </button>
        <button
          type="button"
          class="media-toggle"
          class:on={camEnabled}
          aria-pressed={camEnabled}
          disabled={camBusy}
          onclick={toggleCamera}
        >
          <Icon name={camEnabled ? 'camera' : 'cameraOff'} size={17} />
          <StableLabel active={camEnabled ? 'Cam on' : 'Cam off'} states={['Cam off', 'Cam on']} />
        </button>
      </div>
      {#if micEnabled}
        <div class="mic-mode-row" role="group" aria-label="Stream mic mode">
          <span>Mic mode</span>
          <div class="mode-pills">
            <button type="button" aria-pressed={micMode === 'ptt'} onclick={() => setMicMode('ptt')}
              >Push to talk (V)</button
            >
            <button type="button" aria-pressed={micMode === 'open'} onclick={() => setMicMode('open')}
              >Always on</button
            >
          </div>
        </div>
      {/if}
      {#if camEnabled}
        <div class="cam-preview-wrap">
          <video bind:this={camPreviewEl} muted playsinline class="cam-preview" aria-label="Camera preview"></video>
          <span>PiP camera active</span>
        </div>
      {/if}
      {#if mediaIssue}<p class="media-err" role="alert">{mediaIssue}</p>{/if}
      {#if note}<p role="status">{note}</p>{/if}
      <div class="thread"><Chat bind:this={chat} {session} {rows} {onOpenProfile} /></div>
      <button class="wide end" onclick={() => stop()}>End stream</button>
    {:else}
      <div class="options">
        <label
          ><input
            type="radio"
            name="visibility"
            aria-label="Link only"
            value={false}
            bind:group={listed}
            disabled={busy}
          /><span>Link only<small>Anyone with the link can watch and read the encrypted chat.</small></span
          ></label
        >
        <label
          ><input
            type="radio"
            name="visibility"
            aria-label="Public"
            value={true}
            bind:group={listed}
            disabled={busy}
          /><span
            >Public<small>Listed publicly. Anyone can watch and chat.</small></span
          ></label
        >
      </div>
      {#if listed}
        <label class="choice"
          ><input type="checkbox" bind:checked={saveReplay} disabled={busy} />Save stream</label
        >
      {/if}
      {#if account}
        <label class="choice"
          ><input type="checkbox" bind:checked={identify} disabled={busy} />Use {account.name ||
            'my Iris profile'} for {listed ? 'the listing and chat' : 'stream chat'}</label
        >
      {/if}
      <div class="media-bar" role="group" aria-label="Optional mic and camera">
        <button
          type="button"
          class="media-toggle"
          class:on={micEnabled}
          class:live={micLive}
          aria-pressed={micEnabled}
          disabled={busy || micBusy}
          onclick={toggleMic}
        >
          <Icon name={micEnabled ? 'mic' : 'micOff'} size={17} />
          <StableLabel
            active={micEnabled ? (micLive ? 'Mic live' : 'Mic (hold V)') : 'Add mic'}
            states={['Add mic', 'Mic (hold V)', 'Mic live']}
          />
        </button>
        <button
          type="button"
          class="media-toggle"
          class:on={camEnabled}
          aria-pressed={camEnabled}
          disabled={busy || camBusy}
          onclick={toggleCamera}
        >
          <Icon name={camEnabled ? 'camera' : 'cameraOff'} size={17} />
          <StableLabel active={camEnabled ? 'Cam on' : 'Add cam'} states={['Add cam', 'Cam on']} />
        </button>
      </div>
      {#if micEnabled}
        <div class="mic-mode-row" role="group" aria-label="Stream mic mode">
          <span>Mic mode</span>
          <div class="mode-pills">
            <button type="button" aria-pressed={micMode === 'ptt'} onclick={() => setMicMode('ptt')}
              >Push to talk (V)</button
            >
            <button type="button" aria-pressed={micMode === 'open'} onclick={() => setMicMode('open')}
              >Always on</button
            >
          </div>
        </div>
      {/if}
      {#if camEnabled}
        <div class="cam-preview-wrap">
          <video bind:this={camPreviewEl} muted playsinline class="cam-preview" aria-label="Camera preview"></video>
          <span>Shown in bottom-right corner</span>
        </div>
      {/if}
      {#if mediaIssue}<p class="media-err" role="alert">{mediaIssue}</p>{/if}
      <p>
        {#if listed}
          Share gameplay and game sound publicly. Mic and camera stay off unless you turn them on.
        {:else}
          Share gameplay and game sound directly with up to six viewers. Mic and camera stay off unless
          you turn them on. Direct connections may reveal your IP address.
        {/if}
      </p>
      {#if issue}<p role="alert">{issue}</p>{/if}
      {#if busy}<button class="wide secondary" onclick={() => stop()}>Cancel connection</button>
      {:else}<button class="wide accent" onclick={start}><Icon name="live" />Go live</button>{/if}
    {/if}
  </dialog>
{/if}

<style>
  .broadcast {
    position: relative;
  }
  .broadcast i {
    position: absolute;
    top: 0;
    right: 1px;
    width: 10px;
    height: 10px;
    border-radius: 100%;
    background: #ffdf72;
  }
  .broadcast.active,
  .badge {
    background: #c82749 !important;
    color: white;
  }
  .badge {
    font-size: 13px;
    font-weight: 720;
    letter-spacing: 0.07em;
    padding: 5px 10px;
    border-radius: 7px;
    display: inline-flex;
    vertical-align: middle;
    text-transform: uppercase;
  }
  .badge.replay {
    background: #2b3556 !important;
  }
  .studio h2 {
    display: flex;
    gap: 12px;
    align-items: center;
    font-size: 23px;
  }
  .options {
    display: grid;
    gap: 9px;
  }
  .options label,
  .choice {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    cursor: pointer;
  }
  .options label {
    padding: 15px;
    border: 1px solid var(--line);
    border-radius: 16px;
    font-size: 17px;
  }
  .options label:has(input:checked) {
    background: #d5ff780b;
    border-color: #cefb77b5;
    color: var(--green);
  }
  .options small {
    display: block;
    margin: 3px 0 0;
    font-weight: 420;
    font-size: 14px;
  }
  input[type='radio'],
  input[type='checkbox'] {
    width: 18px;
    height: 18px;
    flex: none;
    margin: 2px 0;
    padding: 0;
    accent-color: var(--green);
  }
  .choice {
    margin: 16px 0;
    align-items: center;
    overflow-wrap: anywhere;
  }
  .thread {
    height: clamp(180px, 36dvh, 350px);
    display: flex;
    flex-direction: column;
  }
  .copy input {
    margin: 0;
    min-width: 0;
    text-overflow: ellipsis;
  }
  .copy button {
    padding: 0 15px;
  }
  .end {
    color: #ff95ae;
    margin-top: 15px;
    background: #fa426319;
  }
  .end:hover {
    background: #fa426333;
  }
  .media-bar {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
    margin: 12px 0 8px;
  }
  .media-toggle {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    height: 40px;
    padding: 0 12px;
    border-radius: 12px;
    border: 1px solid var(--line);
    background: #ffffff0a;
    color: #e4e8fa;
    font: inherit;
    font-size: 14px;
    font-weight: 560;
    cursor: pointer;
  }
  .media-toggle:hover:not(:disabled) {
    background: #ffffff14;
  }
  .media-toggle.on {
    border-color: #d5ff7878;
    background: #d5ff7816;
    color: var(--green);
  }
  .media-toggle.live {
    border-color: #ff4f5e90;
    background: #ff4f5e24;
    color: #ffb8c2;
  }
  .mic-mode-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin: 4px 0 10px;
    font-size: 13px;
    color: var(--soft);
  }
  .mode-pills {
    display: inline-flex;
    gap: 4px;
    padding: 3px;
    border-radius: 999px;
    background: #0004;
    border: 1px solid var(--line);
  }
  .mode-pills button {
    border: 0;
    height: 28px;
    padding: 0 10px;
    border-radius: 999px;
    background: transparent;
    color: #cfd5ec;
    font: inherit;
    font-size: 12.5px;
    font-weight: 560;
    cursor: pointer;
  }
  .mode-pills button[aria-pressed='true'] {
    background: var(--green);
    color: #101123;
  }
  .cam-preview-wrap {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 6px 0 10px;
    padding: 6px 10px 6px 6px;
    border-radius: 12px;
    background: #0004;
    border: 1px solid var(--line);
    font-size: 13px;
    color: var(--soft);
  }
  .cam-preview {
    width: 72px;
    height: 54px;
    object-fit: cover;
    border-radius: 8px;
    transform: scaleX(-1);
    background: #080916;
  }
  .media-err {
    color: #ffb8c5;
    font-size: 13.5px;
    margin: 4px 0 8px;
  }
  .theater {
    height: 100dvh;
    background: #080916;
    display: grid;
    grid-template-columns: 1fr auto;
    grid-template-rows: auto minmax(0, 1fr);
    padding: 0 20px 20px;
    gap: 0 18px;
  }
  .top {
    display: flex;
    grid-column: 1/-1;
    align-items: center;
    justify-content: space-between;
    padding: 15px 0;
  }
  .top a {
    color: white;
    display: flex;
    gap: 9px;
    text-decoration: none;
    font-weight: 580;
    font-size: 19px;
  }
  .stage {
    position: relative;
    display: grid;
    place-items: center;
    background: radial-gradient(ellipse at 50% 30%, #222846, #0d0f21 70%);
    border-radius: 20px;
    overflow: hidden;
    min-width: 0;
  }
  canvas,
  .stage video {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    z-index: 0;
    object-fit: contain;
    cursor: default;
  }
  canvas[data-playing='false'],
  .stage video[data-playing='false'] {
    visibility: hidden;
  }
  .listen {
    position: absolute;
    bottom: 15px;
    left: 15px;
  }
  .welcome {
    text-align: center;
    width: min(90%, 375px);
    overflow: auto;
    max-height: 100%;
    padding: 12px;
  }
  .air {
    color: var(--green);
  }
  h1 {
    letter-spacing: -0.04em;
    font-size: 30px;
    margin: 12px 0;
  }
  .welcome p {
    margin-bottom: 20px;
  }
  aside {
    display: flex;
    flex-direction: column;
    width: min(33vw, 370px);
    min-height: 0;
    padding: 20px;
    background: #12142a;
    border-radius: 20px;
  }
  @media (max-width: 760px) and (orientation: portrait) {
    .theater {
      display: flex;
      flex-direction: column;
      padding: 0 10px 12px;
      gap: 10px;
    }
    .top {
      padding: 10px 5px 0;
    }
    .stage {
      flex: 1;
      min-height: 0;
    }
    aside {
      height: 36dvh;
      width: 100%;
      padding: 14px;
    }
  }
</style>
