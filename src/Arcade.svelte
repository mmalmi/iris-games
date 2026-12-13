<script lang="ts">
  import './styles.css'
  import Community from './Community.svelte'
  import Icon from './Icon.svelte'
  import ProgressBar from './ProgressBar.svelte'
  import { onMount } from 'svelte'
  import { shelf } from './shelf'
  import { arcade, gameLibrary, usePublicBlocks } from './entries'
  import { parseWatch } from './live/links'
  import type { Account } from './accounts'
  import Live from './live/Live.svelte'
  import Profile from './live/Profile.svelte'
  import { parsePond, type PondSpec } from './pond/spec'
  import { resolveGameMetaFromSearch, startPlaySession, type PlaySessionController } from './playtime'
  import { readSavedViewer } from './publisher-directory'
  import { friendChatStore } from './friend-chat'
  export let pond: { spec: PondSpec; scoreId: string } | undefined = undefined
  let spec = pond?.spec
  let failed = false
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
    unread = false
  const link = playing
    ? new URL(shelf.pond.query, location.href).href
    : new URLSearchParams(location.search).has('game')
      ? location.href
      : ''
  let paused = false,
    streaming = false
  let audio: MediaStream | undefined
  let account: Account | undefined
  let playSession: PlaySessionController | undefined
  $: if (spec && !playSession) {
    const meta = resolveGameMetaFromSearch(location.search, {
      key: `${shelf.author}/pond-hop`,
      author: shelf.author,
      name: spec.title,
      genre: 'Arcade',
      mode: 'Single player',
      description: spec.objective,
    })
    if (meta) {
      playSession = startPlaySession(meta, {
        viewer: () => account?.pubkey ?? readSavedViewer(),
        paused,
      })
    }
  }
  $: playSession?.setPaused(paused || !spec)
  onMount(() => () => {
    playSession?.stop()
    playSession = undefined
  })
  function pause(active: boolean) {
    paused = active
    if (!active) canvas()?.focus({ preventScroll: true })
  }
  function canvas() {
    return document.querySelector<HTMLCanvasElement>('canvas[data-pond]')!
  }
</script>

<svelte:head>
  <title>{spec?.title ?? (playing ? shelf.pond.title : 'Watch live')} · Iris Games</title>
  <link rel="icon" href="./games.svg" />
</svelte:head>
<svelte:window onhashchange={() => location.reload()} />
{#if spec}
  {#await import('./pond/Pond.svelte')}
    <section role="status">
      <p>Opening game…</p>
      <ProgressBar label="Loading Pond Hop…" />
    </section>
  {:then Game}
    <svelte:component
      this={Game.default}
      {spec}
      scoreId={pond?.scoreId ?? ''}
      {paused}
      audioTap={(track: MediaStream | undefined) => (audio = track)}
    />
    <div class="bar">
      <a class="glass" href={gameLibrary}><Icon name="back" size={18} />Games</a>
      <button
        class="glass square"
        class:unread
        aria-label="Chat"
        aria-keyshortcuts="T"
        title="Chat (T)"
        onclick={() => social.show('chat')}><Icon name="chat" /></button
      >
      <button
        class="glass square"
        class:unread={$friendChatStore.totalUnread > 0}
        aria-label="Friends"
        aria-keyshortcuts="P Shift+Tab"
        title="Friends (P)"
        onclick={() => social.show('friends')}><Icon name="friends" /></button
      >
      <Live game={spec.title} getCanvas={canvas} {account} {audio} {pause} bind:streaming />
      {#if !streaming}<Profile bind:account {pause} />{/if}
    </div>
    <Community
      bind:this={social}
      bind:account
      {pause}
      bind:unread
      game={spec.title}
      {link}
      channel={pond?.scoreId ?? shelf.pond.query}
    />
  {/await}
{:else if playing}
  <section role="status">
    <p>{failed ? 'Couldn’t load the game.' : 'Opening game…'}</p>
    {#if !failed}<ProgressBar label="Loading Pond Hop…" />{/if}
    {#if failed}<a class="glass" href={gameLibrary}>Back to Games</a>{/if}
  </section>
{:else if watch}
  <Live {watch} />
{:else}
  <section>
    <h1>Invalid stream link</h1>
    <a class="glass" href={gameLibrary}>Back to Games</a>
  </section>
{/if}

<style>
  .bar {
    position: absolute;
    top: max(env(safe-area-inset-top), 12px);
    left: 3%;
    right: 3%;
    display: flex;
    align-items: center;
    gap: 8px;
    pointer-events: none;
  }
  .bar :global(button),
  .bar :global(dialog),
  .bar a {
    pointer-events: auto;
  }
  .bar :global(.glass) {
    background: #052e35c9;
    height: 40px;
  }
  .bar :global(.glass:hover) {
    background: #05323a;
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
      padding: 0 10px;
      max-width: 80px;
    }
    .bar a {
      padding: 0 9px;
    }
  }
  section {
    text-align: center;
    margin: 15vh auto;
  }
</style>
