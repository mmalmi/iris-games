<script lang="ts">
  import { launchError } from './launch-error'
  import { onMount } from 'svelte'
  import type { Launch } from './game-import'
  import {
    extractHashParam,
    nhashHash,
    parseAddress,
    parseNhashAddress,
    type GameAddress,
  } from './haps-address'
  import { gameLibrary, listingHref, playHref } from './entries'
  import {
    GAME_DOWNLOAD_MS,
    cacheDiscoveredListings,
    discoverGames,
    downloadGame,
    downloadNhash,
    readCachedListings,
    type Listing,
    type LoadProgress,
  } from './haps'
  import { formatGameTitle } from './store-catalog'
  import { recordGameAction } from './playtime'
  import Icon from './Icon.svelte'
  import ProgressBar from './ProgressBar.svelte'
  import { isStoreAuthorAllowed, publisherDirectory } from './publisher-directory'
  export let play: Launch
  export let close: () => void
  export let listing: Listing | undefined = undefined
  export let onListingUpdate: ((listing: Listing) => void) | undefined = undefined
  let dialog: HTMLDialogElement
  let address: GameAddress | undefined
  let nhashOnly: string | undefined
  let message = ''
  try {
    nhashOnly = parseNhashAddress(location.hash).nhash
  } catch {
    try {
      address = parseAddress(location.search, location.hash, location.pathname)
    } catch {
      message = 'This game link is invalid.'
    }
  }
  const presetListing =
    address &&
    !address.version &&
    listing &&
    listing.author === address.author &&
    listing.name === address.name
      ? listing
      : undefined
  const gamePageHref = address ? listingHref({ author: address.author, name: address.name }) : ''
  $: dialogTitle = presetListing?.title || (address ? formatGameTitle(address.name) : 'Open game')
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
      progressLabel = 'Finding game…'
      progressValue = undefined
      progressDetail = ''
    } else if (p.phase === 'download' && p.total && p.total > 0) {
      const loaded = p.loaded ?? 0
      progressLabel = 'Loading game files…'
      progressValue = (loaded / p.total) * 100
      progressDetail = `${formatBytes(loaded)} / ${formatBytes(p.total)}`
    } else if (p.phase === 'verify') {
      progressLabel = 'Starting game…'
      progressValue = 100
      progressDetail = p.total ? formatBytes(p.total) : ''
    }
  }
  const stop = new AbortController()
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
    if (address || nhashOnly) void launch()
    return () => stop.abort()
  })
  async function launch() {
    if (busy || (!address && !nhashOnly)) return
    busy = true
    message = ''
    progressLabel =
      extractHashParam(location.hash, 'join') || extractHashParam(location.hash, 'world')
        ? 'Connecting…'
        : 'Loading…'
    progressValue = undefined
    progressDetail = ''
    const request = new AbortController()
    try {
      const signal = AbortSignal.any([request.signal, stop.signal, AbortSignal.timeout(GAME_DOWNLOAD_MS)])
      if (nhashOnly) {
        const files = await downloadNhash(nhashOnly, signal, handleProgress)
        signal.throwIfAborted()
        return await play(files, nhashHash(nhashOnly))
      }
      if (!address) return
      const target = address
      let game: Listing | undefined = presetListing ?? (await discoverGames(signal, target))[0]
      if (!game && !target.version) {
        game = readCachedListings().find(
          (item) => item.author === target.author && item.name === target.name,
        )
      }
      if (!game) {
        message = address.version
          ? 'This version couldn’t be found.'
          : 'This game couldn’t be found.'
        return
      }
      if (!address.version && isStoreAuthorAllowed(game.author)) {
        cacheDiscoveredListings([game])
        onListingUpdate?.(game)
      }
      progressLabel = 'Opening ' + (game.title || formatGameTitle(game.name)) + '…'
      if (!presetListing) {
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
      }
      const { files } = await downloadGame(game, signal, handleProgress)
      signal.throwIfAborted()
      await play(files, playHref(game), { listing: game, pinnedVersion: Boolean(address.version) })
    } catch (error) {
      if (!stop.signal.aborted) {
        message = launchError(error)
      }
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
  {#if busy && progressLabel}
    <div class="progress-wrap">
      <ProgressBar label={progressLabel} value={progressValue} detail={progressDetail} />
    </div>
  {/if}
  {#if message}<p role="status">{message}</p>{/if}
  {#if (address || nhashOnly) && !busy && message}
    <button class="primary" onclick={launch}>Try again</button>
  {/if}
  {#if !busy && message}
    <div class="dialog-links">
      {#if gamePageHref}
        <a href={gamePageHref}>Game page</a>
      {/if}
      <a href={gameLibrary}>Iris Games</a>
    </div>
  {/if}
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
  .progress-wrap {
    margin-top: 18px;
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
  .dialog-links {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: center;
    gap: 8px 18px;
    margin-top: 16px;
    padding-top: 14px;
    border-top: 1px solid #ffffff16;
  }
  .dialog-links a {
    display: inline-flex;
    align-items: center;
    min-height: 36px;
    padding: 0 6px;
    color: #c5c9e4;
    font-size: 14px;
    font-weight: 550;
    text-decoration: none;
    border-radius: 10px;
  }
  .dialog-links a:hover,
  .dialog-links a:focus-visible {
    color: white;
    text-decoration: underline;
    text-underline-offset: 3px;
  }
</style>
