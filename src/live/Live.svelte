<script lang="ts">
  import { canShortcut } from '../shortcuts'
  import { onDestroy, tick } from 'svelte'
  import { get } from 'svelte/store'
  import type { Account } from '../accounts'
  import {
    closeNotificationsByTag,
    isAppInForeground,
    maybeRequestNotificationPermission,
    notifyBackgroundMessage,
  } from '../notifications'
  import { publisherLabel } from '../profile-name'
  import { publisherDirectory } from '../publisher-directory'
  import CopyLabel from '../CopyLabel.svelte'
  import Icon from '../Icon.svelte'
  import Chat from './Chat.svelte'
  import Profile from './Profile.svelte'
  import { gameLibrary } from '../entries'
  import type { Session, Row } from './session'
  import type { Broadcast } from './links'
  export let game = ''
  export let watch: Broadcast | undefined = undefined
  export let getCanvas: () => HTMLCanvasElement = () => screen
  export let pause: (value: boolean) => void = () => {}
  export let account: Account | undefined = undefined
  export let audio: MediaStream | undefined = undefined
  export let streaming = false
  export let viewers = 0
  export let unread = false
  export let disabled = false
  export let showLabel = false
  export let onChat: ((msg: { pubkey: string; text: string }) => void) | undefined = undefined
  export let onOpenChange: ((open: boolean) => void) | undefined = undefined
  export let onFocusStream: (() => void) | undefined = undefined
  let screen: HTMLCanvasElement, modal: HTMLDialogElement
  let session: Session | undefined
  let controller: AbortController | undefined
  let rows: Row[] = []
  let listed = false,
    identify = false,
    busy = false,
    playing = false,
    muted = true,
    copied = false,
    opened = false
  let issue = '',
    note = '',
    lastNotifiedRowId = ''
  $: streaming = !!session || busy
  $: session?.setAudio(audio)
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
  function hide() {
    if (!opened && !modal?.open) return
    opened = false
    modal?.close()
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
    issue = message
    busy = playing = false
    rows = []
    note = ''
    muted = true
    unread = false
    viewers = 0
    identify = false
    listed = false
  }
  onDestroy(() => stop())
  async function start() {
    if (streaming) return
    void maybeRequestNotificationPermission()
    note = issue = ''
    busy = true
    controller = new AbortController()
    const { signal } = controller
    try {
      const { startSession } = await import('./session')
      signal.throwIfAborted()
      const current = await startSession({
        canvas: getCanvas(),
        game,
        watch,
        signal,
        audio,
        publicStream: listed,
        profile: identify ? account?.pubkey : undefined,
        update(value) {
          const last = value.at(-1)
          if (last && last.pubkey !== session?.me && last.id !== lastNotifiedRowId) {
            lastNotifiedRowId = last.id
            if (!isAppInForeground()) {
              const profile = get(publisherDirectory).profiles.get(last.pubkey) ?? null
              const senderName = publisherLabel(last.pubkey, profile)
              notifyBackgroundMessage({
                id: 'stream:' + last.id,
                title: `${senderName} · Stream chat`,
                body: last.text,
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
      {#if playing}<div class="badge">Live</div>{/if}
      {#if !streaming}<Profile bind:account />
      {:else}<button class="secondary" onclick={() => stop()}>Leave</button>{/if}
    </div>
    <div class="stage">
      <canvas bind:this={screen} data-playing={playing} aria-label="Game stream"></canvas>
      {#if !playing}
        <div class="welcome">
          <div class="air"><Icon name="live" size={35} /></div>
          <h1>
            {issue ||
              (streaming ? 'Waiting for the player…' : watch.secret ? 'Link-only stream' : 'Public stream')}
          </h1>
          {#if !streaming}
            <p>
              Connect directly to the player. {watch.secret
                ? 'Anyone with this link can watch and read the encrypted chat.'
                : 'Stream chat is public and can be saved.'} Peers may see your IP address.
            </p>
            {#if account}<label class="choice"
                ><input type="checkbox" bind:checked={identify} /> Chat as {account.name ||
                  'my Iris profile'}</label
              >{/if}
            <button class="accent" onclick={start}><Icon name="live" /> Watch stream</button>
          {/if}
        </div>
      {:else}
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
    {#if session}<aside><Chat bind:this={chat} {rows} {session} /></aside>{/if}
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
    {#if showLabel}<span class="stream-label">{streaming ? 'Live' : 'Stream'}</span>{/if}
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
        {#if session}<span class="badge">Live</span> {viewers} watching{:else}Stream game{/if}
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
      <p>{session.room.secret ? 'Link only' : 'Public'} · Close this panel to play.</p>
      {#if note}<p role="status">{note}</p>{/if}
      <div class="thread"><Chat bind:this={chat} {session} {rows} /></div>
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
            >Public<small>Publish a live announcement. Anyone can watch and save stream chat.</small></span
          ></label
        >
      </div>
      {#if account}
        <label class="choice"
          ><input type="checkbox" bind:checked={identify} disabled={busy} />Use {account.name ||
            'my Iris profile'} for {listed ? 'the listing and chat' : 'stream chat'}</label
        >
      {/if}
      <p>
        Share gameplay and game sound with up to six viewers. Your mic, camera, menus and other tabs stay
        private. Direct connections may reveal your IP address.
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
  canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    z-index: 0;
    object-fit: contain;
    cursor: default;
  }
  canvas[data-playing='false'] {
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
