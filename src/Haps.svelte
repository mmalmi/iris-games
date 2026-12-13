<script lang="ts">
  import { onMount } from 'svelte'
  import { shelf } from './shelf'
  import type { Launch } from './game-import'
  import { gameQuery, parseAddress, type GameAddress } from './haps-address'
  import { discoverGames, downloadGame, downloadPin, type LoadProgress } from './haps'
  import { formatGameTitle } from './store-catalog'
  import { formatPlaytime, readViewerHistory, recordGameAction } from './playtime'
  import Icon from './Icon.svelte'
  import ProgressBar from './ProgressBar.svelte'
  import Publisher from './Publisher.svelte'
  import {
    ensureGraph,
    hydrateCached,
    publisherDirectory,
    relationshipFor,
    watchPublishers,
  } from './publisher-directory'
  export let play: Launch
  export let close: () => void
  let dialog: HTMLDialogElement
  let address: GameAddress | undefined
  let message = ''
  try {
    address = parseAddress(location.search)
    if (!address.nhash) watchPublishers([address.author])
  } catch {
    message = 'This game link is invalid.'
  }
  $: dialogTitle = address ? formatGameTitle(address.name) : 'Open game'
  $: activePlayedLabel =
    address && !address.nhash
      ? formatPlaytime(
          readViewerHistory($publisherDirectory.viewer).games[`${address.author}/${address.name}`]?.playSeconds ?? 0,
        )
      : ''
  let busy = false
  let progressLabel = ''
  let progressValue: number | undefined = undefined
  let progressDetail = ''

  function formatBytes(n: number) {
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB'
    if (n >= 1024) return Math.round(n / 1024) + ' KB'
    return n + ' B'
  }

  function handleProgress(p: LoadProgress) {
    if (p.phase === 'discover') {
      progressLabel = 'Finding game files…'
      progressValue = undefined
      progressDetail = ''
    } else if (p.phase === 'download' && p.total && p.total > 0) {
      const loaded = p.loaded ?? 0
      progressLabel = 'Downloading…'
      progressValue = (loaded / p.total) * 100
      progressDetail = `${formatBytes(loaded)} / ${formatBytes(p.total)}`
    } else if (p.phase === 'verify') {
      progressLabel = 'Starting game…'
      progressValue = 100
      progressDetail = p.total ? formatBytes(p.total) : ''
    }
  }
  const stop = new AbortController()
  function fallbackPublisher(author: string) {
    return author === shelf.author ? 'Iris Games' : ''
  }
  function onKeydown(e: KeyboardEvent) {
    if (e.key !== 'Escape' || e.defaultPrevented || !dialog?.open) return
    e.preventDefault()
    dialog.close()
  }
  function onDialogClick(e: MouseEvent) {
    if (e.target !== dialog) return
    const r = dialog.getBoundingClientRect()
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
      dialog.close()
    }
  }
  onMount(() => {
    dialog.showModal()
    void hydrateCached()
    if (address && !address.nhash) {
      void ensureGraph()
    }
    return () => stop.abort()
  })
  async function launch() {
    if (busy || !address) return
    busy = true
    message = ''
    progressLabel = 'Finding game…'
    progressValue = undefined
    progressDetail = ''
    const request = new AbortController()
    try {
      const signal = AbortSignal.any([request.signal, stop.signal, AbortSignal.timeout(30000)])
      if (address.nhash) {
        const files = await downloadPin(address, signal, handleProgress)
        signal.throwIfAborted()
        return await play(files, gameQuery(address))
      }
      const game = (await discoverGames(signal, address))[0]
      if (!game) {
        message = address.version
          ? 'This version couldn’t be found on Haps.'
          : 'This game couldn’t be found on Haps.'
        return
      }
      progressLabel = 'Opening ' + (game.title || formatGameTitle(game.name)) + '…'
      recordGameAction(
        $publisherDirectory.viewer,
        {
          key: `${game.author}/${game.name}`,
          author: game.author,
          name: game.title || formatGameTitle(game.name),
          description: game.description,
        },
        'open',
      )
      const latest = gameQuery(game)
      const pinned = [shelf.pond, shelf.worlds].find(
        (item) => item.query.startsWith(latest + '&nhash=') && item.version === game.version,
      )
      if (pinned) {
        location.replace(pinned.query)
        return
      }
      const { files, nhash } = await downloadGame(game, signal, handleProgress)
      signal.throwIfAborted()
      await play(files, gameQuery({ ...game, nhash }))
    } catch {
      message = 'Couldn’t open this game. Check the link or try again.'
    } finally {
      request.abort()
      busy = false
      progressLabel = ''
    }
  }
</script>

<svelte:window onkeydown={onKeydown} />
<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_noninteractive_element_interactions -->
<dialog bind:this={dialog} onclick={onDialogClick} onclose={close} aria-label="Open game">
  <header>
    <div class="title-row">
      <h2>{dialogTitle}</h2>
    </div>
    <button aria-label="Close" onclick={() => dialog.close()}><Icon name="close" /></button>
  </header>
  {#if address}
    {#if address.nhash}
      <small>Content link · {address.nhash.slice(0, 12)}…{address.nhash.slice(-6)}</small>
      <p>The hash checks the game files. This link alone doesn’t verify the publisher.</p>
    {:else}
      <div class="meta">
        <Publisher
          pubkey={address.author}
          profile={$publisherDirectory.profiles.get(address.author)}
          relationship={relationshipFor($publisherDirectory, address.author)}
          fallback={fallbackPublisher(address.author)}
          size={22}
          suffix={
            (address.version ? 'Archived release' : 'Latest release') +
            (activePlayedLabel ? ' · ' + activePlayedLabel : '')
          }
        />
      </div>
    {/if}
    <p>
      {location.hash.startsWith('#join=')
        ? 'Load this game from Haps and connect directly to the host browser.'
        : location.hash.startsWith('#world=')
          ? 'Load this game from Haps and join this shared P2P world.'
          : 'Load this game from Haps and play in your browser.'}
    </p>
    <button class="primary" disabled={busy} onclick={launch}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"
        ><path d="M5 4c0-1.6 1.6-2.5 3-1.7L21 10.4c1.2.7 1.2 2.5 0 3.2L8 21.7c-1.4.8-3-.1-3-1.7Z" /></svg
      >
      Play
    </button>
  {/if}
  {#if busy && progressLabel}
    <ProgressBar label={progressLabel} value={progressValue} detail={progressDetail} />
  {/if}
  {#if message}<p role="status">{message}</p>{/if}
</dialog>

<style>
  dialog {
    box-sizing: border-box;
    background: #14162d;
    border: 1px solid #ffffff24;
    border-radius: 22px;
    color: white;
    width: min(385px, 90vw);
    margin: clamp(16px, 10dvh, 84px) auto auto;
    padding: 22px;
    max-height: calc(100dvh - 2 * clamp(16px, 10dvh, 84px));
    font:
      450 16px/1.45 var(--font-ui, 'Outfit Variable', 'Outfit Fallback', sans-serif);
    overflow-wrap: anywhere;
  }
  dialog:focus {
    outline: none;
  }
  dialog::backdrop {
    background: #03041ab8;
    backdrop-filter: blur(8px);
  }
  header,
  .title-row,
  button {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .title-row {
    min-width: 0;
  }
  header {
    justify-content: space-between;
  }
  h2 {
    line-height: 1.15;
    font-size: 25px;
    letter-spacing: -0.03em;
    margin: 0;
  }
  button {
    background: #ffffff0b;
    cursor: pointer;
    font: inherit;
    color: inherit;
    padding: 9px;
    border: 0;
    border-radius: 32px;
    flex-shrink: 0;
  }
  .primary {
    justify-content: center;
    width: 100%;
    background: #d5ff78;
    color: #191322;
    font-weight: 650;
    padding: 12px;
  }
  .meta {
    display: flex;
    align-items: center;
    min-width: 0;
    color: #b5bbd9;
    font-size: 14px;
    margin-top: 8px;
    --pub-ring: #14162d;
  }
  small {
    display: block;
    color: #b5bbd9;
    font-size: 14px;
    margin-top: 3px;
  }
  p {
    color: #d7d9ee;
    margin: 18px 0;
  }
  button:hover {
    background: #ffffff1a;
  }
  .primary:hover {
    background: white;
  }
  button:disabled {
    opacity: 0.55;
    cursor: wait;
  }
</style>
