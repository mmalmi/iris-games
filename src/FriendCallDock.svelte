<script lang="ts">
  import { onDestroy } from 'svelte'
  import Avatar from '@iris/svelte-ui/Avatar.svelte'
  import { DEFAULT_IMGPROXY_SETTINGS } from '@iris/svelte-ui/imgproxy'
  import Icon from './Icon.svelte'
  import StableLabel from './StableLabel.svelte'
  import {
    acceptFriendCall,
    attachFriendCallCanvas,
    endFriendCall,
    friendCallLocalVideo,
    friendCallStore,
    rejectFriendCall,
    setFriendCallMinimized,
    toggleFriendCallCamera,
    toggleFriendCallMute,
    toggleFriendCallSpeaker,
  } from './friend-call'
  import { gamePersonal, setMicMode } from './game-linear-store'
  import { mediaIndicator, setPttHeld, syncIndicatorMicMode } from './media-devices'
  import { publisherLabel } from './profile-name'
  import { fetchPublisherContext, publisherDirectory, watchPublishers } from './publisher-directory'

  const imgProxy = { ...DEFAULT_IMGPROXY_SETTINGS, enabled: true, fallbackToOriginal: false }

  let remoteCanvas: HTMLCanvasElement | null = null
  let localVideoEl: HTMLVideoElement | null = null
  let elapsedSec = 0
  let clockTimer: ReturnType<typeof setInterval> | undefined

  $: state = $friendCallStore
  $: micMode = $gamePersonal.settings.micMode
  $: syncIndicatorMicMode(micMode)
  $: peerPubkey = state.peerPubkey
  $: if (peerPubkey) {
    watchPublishers([peerPubkey])
    void fetchPublisherContext([peerPubkey], AbortSignal.timeout(4500), { includeViewerLists: false }).catch(() => {})
  }
  $: profile = peerPubkey ? ($publisherDirectory.profiles.get(peerPubkey) ?? null) : null
  $: peerName = peerPubkey ? publisherLabel(peerPubkey, profile) : 'Friend'
  $: hasVideoStage = state.phase === 'active' && !state.minimized && (state.remoteVideo || state.localVideo)
  $: micTransmitting =
    state.phase === 'active' && !state.localMuted && (micMode === 'open' || $mediaIndicator.pttHeld)
  $: micTalking =
    state.phase === 'active' &&
    !state.localMuted &&
    (micMode === 'ptt' ? $mediaIndicator.pttHeld : $mediaIndicator.transmitting || $mediaIndicator.micLevel > 0.02)

  $: attachFriendCallCanvas(hasVideoStage && state.remoteVideo ? remoteCanvas : null)

  $: if (localVideoEl) {
    if ($friendCallLocalVideo && localVideoEl.srcObject !== $friendCallLocalVideo) {
      localVideoEl.srcObject = $friendCallLocalVideo
      void localVideoEl.play().catch(() => {})
    } else if (!$friendCallLocalVideo && localVideoEl.srcObject) {
      localVideoEl.srcObject = null
    }
  }

  $: if (state.phase === 'active' && state.startedAt) {
    if (!clockTimer) {
      elapsedSec = Math.max(0, Math.floor((Date.now() - state.startedAt) / 1000))
      clockTimer = setInterval(() => {
        if ($friendCallStore.startedAt) {
          elapsedSec = Math.max(0, Math.floor((Date.now() - $friendCallStore.startedAt) / 1000))
        }
      }, 1000)
    }
  } else if (clockTimer) {
    clearInterval(clockTimer)
    clockTimer = undefined
    elapsedSec = 0
  }

  function formatClock(sec: number): string {
    const mins = Math.floor(sec / 60)
    const rem = sec % 60
    return `${mins}:${rem < 10 ? '0' : ''}${rem}`
  }

  function onKeyDown(e: KeyboardEvent) {
    if (
      state.phase !== 'active' ||
      state.localMuted ||
      micMode !== 'ptt' ||
      e.code !== 'KeyV' ||
      e.repeat ||
      e.ctrlKey ||
      e.altKey ||
      e.metaKey
    ) {
      return
    }
    if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable], [role="textbox"]')) {
      return
    }
    setPttHeld(true)
  }

  function onKeyUp(e: KeyboardEvent) {
    if (e.code === 'KeyV') setPttHeld(false)
  }

  function onPttDown(e: PointerEvent) {
    e.preventDefault()
    try {
      ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    } catch {
      /* ignore */
    }
    setPttHeld(true)
  }

  function onPttUp() {
    setPttHeld(false)
  }

  onDestroy(() => {
    clearInterval(clockTimer)
    attachFriendCallCanvas(null)
    setPttHeld(false)
  })
</script>

<svelte:window onkeydown={onKeyDown} onkeyup={onKeyUp} onblur={() => setPttHeld(false)} onpagehide={() => endFriendCall()} />

{#if state.phase !== 'idle'}
  <aside
    class="call-dock"
    class:video={hasVideoStage}
    class:minimized={state.minimized}
    aria-label="Friend call"
    data-testid="friend-call-dock"
    data-phase={state.phase}
  >
    <div class="call-head">
      <div class="peer">
        {#if peerPubkey}
          <span class="peer-avatar">
            <Avatar
              pubkey={peerPubkey}
              {profile}
              name={peerName}
              fallbackName={peerName}
              size={34}
              saturation={62}
              lightness={58}
              {imgProxy}
              loadOriginalIfProxyFails={false}
            />
          </span>
        {/if}
        <div class="peer-copy">
          <strong dir="auto">{peerName}</strong>
          <small>
            {#if state.phase === 'incoming'}
              {state.remoteVideo ? 'Incoming video call…' : 'Incoming voice call…'}
            {:else if state.phase === 'outgoing'}
              {state.localVideo ? 'Calling with video…' : 'Calling…'}
            {:else}
              <span class="live-dot" class:hot={micTalking} aria-hidden="true"></span>
              {formatClock(elapsedSec)}
              {#if state.localMuted}
                · Mic muted
              {:else if micTransmitting}
                · {micTalking ? 'Talking' : 'Mic live'}
                <span
                  class="call-mic-bars"
                  class:hot={micTalking}
                  class:active={$mediaIndicator.micLevel > 0.02}
                  data-testid="call-mic-bars"
                  data-mic-level={Math.round($mediaIndicator.micLevel * 100)}
                  aria-hidden="true"
                >
                  <i style:transform={`scaleY(${(0.22 + Math.min(1, $mediaIndicator.micLevel * 1.15) * 0.78).toFixed(2)})`}></i>
                  <i style:transform={`scaleY(${(0.22 + Math.min(1, $mediaIndicator.micLevel * 1.45) * 0.78).toFixed(2)})`}></i>
                  <i style:transform={`scaleY(${(0.22 + Math.min(1, $mediaIndicator.micLevel * 0.95) * 0.78).toFixed(2)})`}></i>
                </span>
              {:else}
                · Hold V to talk
              {/if}
            {/if}
          </small>
        </div>
      </div>
      {#if state.phase === 'active'}
        <button
          type="button"
          class="mini-btn"
          aria-label={state.minimized ? 'Expand call' : 'Minimize call'}
          onclick={() => setFriendCallMinimized(!state.minimized)}
        >
          <Icon name={state.minimized ? 'expand' : 'close'} size={15} />
        </button>
      {/if}
    </div>

    {#if hasVideoStage}
      <div class="video-stage">
        {#if state.remoteVideo}
          <canvas
            bind:this={remoteCanvas}
            class="remote-video"
            data-testid="call-remote-video"
            data-ready={state.remoteVideoReady}
            aria-label={`${peerName} video`}
          ></canvas>
          {#if !state.remoteVideoReady}
            <div class="video-wait">Connecting video…</div>
          {/if}
        {:else}
          <div class="video-wait">Audio only from {peerName}</div>
        {/if}
        {#if state.localVideo}
          <video
            bind:this={localVideoEl}
            muted
            playsinline
            class="local-pip"
            data-testid="call-local-video"
            aria-label="Your camera"
          ></video>
        {/if}
      </div>
    {/if}

    {#if state.error}
      <p class="call-err" role="alert">{state.error}</p>
    {/if}

    <div class="call-actions">
      {#if state.phase === 'incoming'}
        <button
          type="button"
          class="call-btn accept"
          data-testid="call-accept-audio"
          onclick={() => acceptFriendCall(false)}
        >
          <Icon name="phone" size={17} />
          <span>Accept</span>
        </button>
        {#if state.remoteVideo}
          <button
            type="button"
            class="call-btn accept-video"
            data-testid="call-accept-video"
            onclick={() => acceptFriendCall(true)}
          >
            <Icon name="camera" size={17} />
            <span>Video</span>
          </button>
        {/if}
        <button
          type="button"
          class="call-btn hangup"
          data-testid="call-decline"
          aria-label="Decline call"
          onclick={rejectFriendCall}
        >
          <Icon name="phoneOff" size={17} />
          <span>Decline</span>
        </button>
      {:else if state.phase === 'outgoing'}
        <button
          type="button"
          class="call-btn hangup wide"
          data-testid="call-cancel"
          onclick={endFriendCall}
        >
          <Icon name="phoneOff" size={17} />
          <span>Cancel</span>
        </button>
      {:else}
        <button
          type="button"
          class="call-icon-btn"
          class:muted={state.localMuted}
          class:hot={micTransmitting}
          data-testid="call-toggle-mic"
          aria-label={state.localMuted ? 'Unmute microphone' : 'Mute microphone'}
          aria-pressed={!state.localMuted}
          onclick={() => void toggleFriendCallMute()}
        >
          <Icon name={state.localMuted ? 'micOff' : 'mic'} size={17} />
        </button>
        {#if !state.localMuted && micMode === 'ptt'}
          <button
            type="button"
            class="call-ptt-btn"
            class:hot={$mediaIndicator.pttHeld}
            data-testid="call-ptt-btn"
            onpointerdown={onPttDown}
            onpointerup={onPttUp}
            onpointercancel={onPttUp}
            onlostpointercapture={onPttUp}
          >
            <StableLabel active={$mediaIndicator.pttHeld ? 'Talking' : 'Hold V'} states={['Hold V', 'Talking']} />
          </button>
        {/if}
        <button
          type="button"
          class="call-icon-btn"
          class:active={state.localVideo}
          data-testid="call-toggle-camera"
          aria-label={state.localVideo ? 'Turn off camera' : 'Turn on camera'}
          aria-pressed={state.localVideo}
          onclick={() => void toggleFriendCallCamera()}
        >
          <Icon name={state.localVideo ? 'camera' : 'cameraOff'} size={17} />
        </button>
        <button
          type="button"
          class="call-icon-btn"
          class:muted={state.speakerMuted}
          data-testid="call-toggle-speaker"
          aria-label={state.speakerMuted ? 'Unmute call audio' : 'Mute call audio'}
          aria-pressed={!state.speakerMuted}
          onclick={toggleFriendCallSpeaker}
        >
          <Icon name={state.speakerMuted ? 'headphonesOff' : 'headphones'} size={17} />
        </button>
        {#if !state.minimized}
          <button
            type="button"
            class="call-mode-btn"
            title={micMode === 'ptt' ? 'Switch to Voice activity mic' : 'Switch to Push to talk'}
            onclick={() => setMicMode(micMode === 'ptt' ? 'open' : 'ptt')}
          >
            <StableLabel active={micMode === 'ptt' ? 'Push to talk' : 'Voice auto'} states={['Push to talk', 'Voice auto']} />
          </button>
        {/if}
        <button
          type="button"
          class="call-icon-btn hangup"
          data-testid="call-hangup"
          aria-label="End call"
          onclick={endFriendCall}
        >
          <Icon name="phoneOff" size={17} />
        </button>
      {/if}
    </div>
  </aside>
{:else if state.notice || state.error}
  <div class="call-toast" role="status" data-testid="friend-call-notice">
    <Icon name="phone" size={15} />
    <span>{state.error || state.notice}</span>
  </div>
{/if}

<style>
  .call-dock {
    position: fixed;
    left: max(16px, env(safe-area-inset-left));
    bottom: max(16px, env(safe-area-inset-bottom));
    z-index: 70;
    width: min(328px, calc(100vw - 32px));
    padding: 12px;
    border-radius: 18px;
    background: #12162cf2;
    border: 1px solid #ffffff26;
    box-shadow: 0 18px 46px #00000099;
    backdrop-filter: blur(14px);
    color: white;
    display: grid;
    gap: 10px;
    font-family: var(--font-ui, 'Outfit Variable', 'Outfit Fallback', sans-serif);
  }
  .call-dock.minimized {
    width: min(260px, calc(100vw - 32px));
    padding: 10px 12px;
  }
  .call-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .peer {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }
  .peer-avatar {
    width: 34px;
    height: 34px;
    flex: none;
    border-radius: 50%;
    overflow: hidden;
    background: #1c203a;
    display: inline-grid;
    place-items: center;
  }
  .peer-copy {
    display: grid;
    min-width: 0;
  }
  .peer-copy strong {
    font-size: 14.5px;
    font-weight: 650;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .peer-copy small {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12.5px;
    font-variant-numeric: tabular-nums;
    color: #b7bed8;
  }
  .live-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #d5ff78;
    flex: none;
  }
  .live-dot.hot {
    background: #ff4f5e;
    box-shadow: 0 0 0 3px #ff4f5e42;
  }
  .call-mic-bars {
    display: inline-flex;
    align-items: flex-end;
    gap: 2px;
    height: 11px;
    flex: none;
    opacity: 0.48;
    transition: opacity 90ms ease;
  }
  .call-mic-bars.active,
  .call-mic-bars.hot {
    opacity: 1;
  }
  .call-mic-bars i {
    display: block;
    width: 2.5px;
    height: 100%;
    border-radius: 999px;
    background: #d5ff78;
    transform-origin: bottom;
    transition: transform 70ms linear, background-color 90ms ease;
  }
  .call-mic-bars.hot i {
    background: #ff7a86;
  }
  .mini-btn {
    border: 0;
    width: 28px;
    height: 28px;
    border-radius: 50%;
    background: #ffffff12;
    color: #d6dcf5;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    flex: none;
  }
  .mini-btn:hover {
    background: #ffffff22;
    color: white;
  }
  .video-stage {
    position: relative;
    aspect-ratio: 4 / 3;
    border-radius: 12px;
    overflow: hidden;
    background: #080a16;
    display: grid;
    place-items: center;
  }
  .remote-video {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .video-wait {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    font-size: 13px;
    color: #adb4d0;
    pointer-events: none;
  }
  .local-pip {
    position: absolute;
    right: 8px;
    bottom: 8px;
    width: 86px;
    height: 64px;
    border-radius: 9px;
    object-fit: cover;
    transform: scaleX(-1);
    border: 1.5px solid #ffffff55;
    background: #0d1022;
    box-shadow: 0 6px 16px #0008;
  }
  .call-err {
    margin: 0;
    font-size: 12.5px;
    color: #ffb8c5;
  }
  .call-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .call-btn {
    flex: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    height: 38px;
    padding: 0 12px;
    border: 0;
    border-radius: 999px;
    font: inherit;
    font-size: 13.5px;
    font-weight: 620;
    cursor: pointer;
  }
  .call-btn.accept {
    background: #d5ff78;
    color: #101123;
  }
  .call-btn.accept-video {
    background: #ffffff1a;
    color: white;
  }
  .call-btn.hangup,
  .call-icon-btn.hangup {
    background: #d82f4e;
    color: white;
  }
  .call-btn.wide {
    width: 100%;
  }
  .call-icon-btn {
    border: 1px solid #ffffff1c;
    width: 38px;
    height: 38px;
    border-radius: 50%;
    background: #ffffff12;
    color: white;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    flex: none;
  }
  .call-icon-btn:hover {
    background: #ffffff22;
  }
  .call-icon-btn.active {
    background: #d5ff7822;
    border-color: #d5ff7878;
    color: #d5ff78;
  }
  .call-icon-btn.hot {
    background: #ff4f5e2c;
    border-color: #ff4f5e99;
    color: #ffb8c2;
  }
  .call-icon-btn.muted {
    background: #ffffff0a;
    color: #ff9eb0;
    border-color: #ff4f5e44;
  }
  .call-ptt-btn {
    flex: 1;
    height: 36px;
    padding: 0 10px;
    border-radius: 999px;
    border: 1px solid #d5ff7866;
    background: #d5ff7816;
    color: #d5ff78;
    font: inherit;
    font-size: 12.5px;
    font-weight: 620;
    cursor: pointer;
    user-select: none;
    touch-action: none;
  }
  .call-ptt-btn.hot {
    background: #d82f4e;
    border-color: #ff6c85;
    color: white;
  }
  .call-mode-btn {
    margin-left: auto;
    min-width: 52px;
    height: 30px;
    padding: 0 10px;
    border-radius: 999px;
    border: 1px solid #ffffff20;
    background: #ffffff10;
    color: #d6dcf5;
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }
  .call-toast {
    position: fixed;
    left: max(16px, env(safe-area-inset-left));
    bottom: max(16px, env(safe-area-inset-bottom));
    z-index: 70;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 9px 14px;
    border-radius: 999px;
    background: #12162cf2;
    border: 1px solid #ffffff24;
    color: #eef2ff;
    font-size: 13.5px;
    box-shadow: 0 12px 30px #00000080;
    font-family: var(--font-ui, 'Outfit Variable', 'Outfit Fallback', sans-serif);
  }
</style>
