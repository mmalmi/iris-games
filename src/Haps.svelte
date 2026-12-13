<script lang="ts">
  import { onMount } from 'svelte'
  import ProxyImg from '@iris/svelte-ui/ProxyImg.svelte'
  import { DEFAULT_IMGPROXY_SETTINGS } from '@iris/svelte-ui/imgproxy'
  import { shelf } from './shelf'
  import type { Launch } from './game-import'
  import { gameQuery, parseAddress, type GameAddress } from './haps-address'
  import { discoverGames, downloadGame, downloadPin, type Listing, type LoadProgress } from './haps'
  import { formatGameTitle } from './store-catalog'
  import { formatPlaytime, readViewerHistory, recordGameAction } from './playtime'
  import Icon from './Icon.svelte'
  import ProgressBar from './ProgressBar.svelte'
  import Publisher from './Publisher.svelte'
  import { publisherLabel } from './publisher-trust'
  import {
    ensureGraph,
    fetchPublisherContext,
    hydrateCached,
    publisherDirectory,
    relationshipFor,
    watchPublishers,
  } from './publisher-directory'
  export let play: Launch
  export let close: () => void
  export let linked: boolean
  export let selected: Listing | undefined = undefined
  const imgProxy = { ...DEFAULT_IMGPROXY_SETTINGS, enabled: true, fallbackToOriginal: false }
  let dialog: HTMLDialogElement
  let address: GameAddress | undefined
  let results: Listing[] = []
  let search = ''
  let previewIndex: number | null = null
  $: dialogTitle =
    selected?.title || (address ? formatGameTitle(address.name) : linked || selected ? 'Open game' : 'Haps games')
  $: screenshots = selected?.images ?? []
  $: activePlayedLabel =
    address && !address.nhash
      ? formatPlaytime(
          readViewerHistory($publisherDirectory.viewer).games[`${address.author}/${address.name}`]?.playSeconds ?? 0,
        )
      : ''
  $: matches = results.filter((item) =>
    [
      item.title ?? '',
      item.name.replaceAll('-', ' '),
      item.name,
      publisherLabel(item.author, $publisherDirectory.profiles.get(item.author), fallbackPublisher(item.author)),
      fallbackPublisher(item.author),
      item.description,
    ].some((s) => s.toLowerCase().includes(search.trim().toLowerCase())),
  )
  let message = ''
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
  function onCancel(e: Event) {
    if (previewIndex !== null) {
      e.preventDefault()
      previewIndex = null
    }
  }
  function onKeydown(e: KeyboardEvent) {
    if (e.key !== 'Escape' || e.defaultPrevented || !dialog?.open) return
    e.preventDefault()
    if (previewIndex !== null) previewIndex = null
    else dialog.close()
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
    if (selected) {
      address = { author: selected.author, name: selected.name, version: selected.version }
      watchPublishers([selected.author])
      void ensureGraph()
    } else if (linked) {
      try {
        address = parseAddress(location.search)
        if (!address.nhash) {
          watchPublishers([address.author])
          void ensureGraph()
        }
      } catch {
        message = 'This game link is invalid.'
      }
    } else {
      void ensureGraph()
      void browse()
    }
    return () => stop.abort()
  })
  async function browse() {
    busy = true
    message = ''
    progressLabel = 'Looking for games…'
    progressValue = undefined
    progressDetail = ''
    try {
      results = await discoverGames(stop.signal)
      const authors = [...new Set(results.map((item) => item.author))]
      if (authors.length) {
        watchPublishers(authors)
        void fetchPublisherContext(authors, stop.signal).catch(() => {})
      }
      message = results.length ? '' : 'No games found on Haps yet.'
    } catch {
      message = 'Couldn’t load the game directory.'
    } finally {
      busy = false
      progressLabel = ''
    }
  }
  async function launch(row?: Listing) {
    if (busy) return
    busy = true
    message = ''
    progressLabel = 'Finding game…'
    progressValue = undefined
    progressDetail = ''
    const request = new AbortController()
    try {
      const signal = AbortSignal.any([request.signal, stop.signal, AbortSignal.timeout(30000)])
      if (address?.nhash) {
        const files = await downloadPin(address, signal, handleProgress)
        signal.throwIfAborted()
        return await play(files, gameQuery(address))
      }
      const game = row ?? selected ?? (await discoverGames(signal, address))[0]
      if (!game) {
        message = address?.version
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
        if (linked) location.replace(pinned.query)
        else location.assign(pinned.query)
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
<dialog
  bind:this={dialog}
  class:wide={screenshots.length > 0}
  onclick={onDialogClick}
  onclose={close}
  oncancel={onCancel}
  aria-label={linked || selected ? 'Open game' : 'Haps games'}
>
  <header>
    <div class="title-row">
      {#if selected?.icon}
        <span class="title-icon">
          <ProxyImg
            src={selected.icon}
            alt=""
            ariaHidden={true}
            width={46}
            height={46}
            square={true}
            {imgProxy}
            loadOriginalIfProxyFails={false}
            class="icon-img"
          />
        </span>
      {/if}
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
            (selected ? 'v' + selected.version : address.version ? 'Archived release' : 'Latest release') +
            (activePlayedLabel ? ' · ' + activePlayedLabel : '')
          }
        />
      </div>
    {/if}
    {#if screenshots.length}
      <div class="shots" role="region" aria-label="Screenshots">
        {#each screenshots as shot, i (shot)}
          <button
            type="button"
            class="shot"
            aria-label={`View ${dialogTitle} screenshot ${i + 1}`}
            onclick={() => (previewIndex = i)}
          >
            <ProxyImg
              src={shot}
              alt={`${dialogTitle} screenshot ${i + 1}`}
              width={480}
              height={270}
              {imgProxy}
              loadOriginalIfProxyFails={false}
              class="shot-img"
            />
          </button>
        {/each}
      </div>
    {/if}
    {#if selected?.description}<p>{selected.description}</p>{/if}
    <p>
      {location.hash.startsWith('#join=')
        ? 'Load this game from Haps and connect directly to the host browser.'
        : location.hash.startsWith('#world=')
          ? 'Load this game from Haps and join this shared P2P world.'
          : 'Load this game from Haps and play in your browser.'}
    </p>
    <button class="primary" disabled={busy} onclick={() => launch()}>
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
  {#if results.length}
    <input type="search" aria-label="Search Haps games" placeholder="Search Haps games" bind:value={search} />
    {#if !matches.length}<p role="status">No matching games.</p>{/if}
  {/if}
  {#each matches as game}
    {@const thumb = game.icon ?? game.images[0]}
    <button class="result" disabled={busy} onclick={() => launch(game)}>
      {#if thumb}
        <span class="thumb">
          <ProxyImg
            src={thumb}
            alt=""
            ariaHidden={true}
            width={44}
            height={44}
            square={true}
            {imgProxy}
            loadOriginalIfProxyFails={false}
            class="icon-img"
          />
        </span>
      {/if}
      <span class="info"
        ><strong>{game.title || formatGameTitle(game.name)}</strong>
        <span class="meta">
          <Publisher
            pubkey={game.author}
            profile={$publisherDirectory.profiles.get(game.author)}
            relationship={relationshipFor($publisherDirectory, game.author)}
            fallback={fallbackPublisher(game.author)}
            size={20}
            suffix={'v' + game.version}
          />
        </span>
        {#if game.description}<bdi>{game.description}</bdi>{/if}
      </span><Icon name="right" />
    </button>
  {/each}
  {#if !linked && !selected && !results.length && !busy}<button class="refresh" onclick={browse}>Try again</button>{/if}
  {#if previewIndex !== null && screenshots[previewIndex]}
    <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
    <div class="lightbox" onclick={() => (previewIndex = null)}>
      <div class="lightbox-frame" onclick={(e) => e.stopPropagation()}>
        <ProxyImg
          src={screenshots[previewIndex]}
          alt={`${dialogTitle} screenshot ${previewIndex + 1}`}
          width={1280}
          height={720}
          {imgProxy}
          loadOriginalIfProxyFails={false}
          loading="eager"
          class="lightbox-img"
        />
        <div class="lightbox-bar">
          {#if screenshots.length > 1}
            <button
              type="button"
              aria-label="Previous screenshot"
              onclick={() => (previewIndex = (previewIndex! + screenshots.length - 1) % screenshots.length)}
              ><Icon name="left" size={16} /></button
            >
            <span>{previewIndex + 1} / {screenshots.length}</span>
            <button
              type="button"
              aria-label="Next screenshot"
              onclick={() => (previewIndex = (previewIndex! + 1) % screenshots.length)}
              ><Icon name="right" size={16} /></button
            >
          {/if}
          <button type="button" aria-label="Close preview" onclick={() => (previewIndex = null)}
            ><Icon name="close" size={16} /></button
          >
        </div>
      </div>
    </div>
  {/if}
</dialog>

<style>
  dialog {
    background: #14162d;
    border: 1px solid #ffffff24;
    border-radius: 22px;
    color: white;
    width: min(385px, 81vw);
    padding: 22px;
    max-height: 82dvh;
    font:
      450 16px/1.45 'Outfit Variable',
      sans-serif;
    overflow-wrap: anywhere;
  }
  dialog:focus {
    outline: none;
  }
  dialog.wide {
    width: min(560px, 90vw);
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
  .title-icon,
  .thumb {
    width: 44px;
    height: 44px;
    border-radius: 10px;
    overflow: hidden;
    flex: none;
    background: #0c0e1f;
    box-shadow: inset 0 0 0 1px #ffffff1c;
    display: block;
  }
  .title-icon :global(.icon-img),
  .thumb :global(.icon-img) {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  header,
  .result {
    justify-content: space-between;
  }
  h2 {
    line-height: 1.15;
    font-size: 25px;
    letter-spacing: -0.03em;
    margin: 0;
  }
  .shots {
    display: flex;
    gap: 10px;
    overflow-x: auto;
    margin: 14px 0 4px;
    padding-bottom: 4px;
    scroll-snap-type: x proximity;
  }
  .shot {
    padding: 0;
    border-radius: 12px;
    overflow: hidden;
    background: #0a0c1b;
    box-shadow: inset 0 0 0 1px #ffffff1f;
    flex: none;
    scroll-snap-align: start;
    height: 138px;
    width: 245px;
  }
  .shot :global(.shot-img) {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .shot:hover {
    box-shadow: inset 0 0 0 1.5px #d5ff78;
  }
  .lightbox {
    position: fixed;
    inset: 0;
    background: #03041ad9;
    backdrop-filter: blur(8px);
    display: grid;
    place-items: center;
    padding: 18px;
    z-index: 20;
  }
  .lightbox-frame {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    max-width: min(92vw, 1080px);
    max-height: 90dvh;
  }
  .lightbox-frame :global(.lightbox-img) {
    max-width: 100%;
    max-height: calc(90dvh - 56px);
    width: auto;
    height: auto;
    border-radius: 14px;
    box-shadow: 0 20px 60px #00000099;
    display: block;
  }
  .lightbox-bar {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 14px;
    color: #d7d9ee;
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
  input {
    width: 100%;
    margin-top: 16px;
    background: #06081377;
    color: white;
    border: 1px solid #ffffff25;
    border-radius: 20px;
    font: inherit;
    box-sizing: border-box;
    padding: 9px 16px;
  }
  .primary {
    justify-content: center;
    width: 100%;
    background: #d5ff78;
    color: #191322;
    font-weight: 650;
    padding: 12px;
  }
  .refresh {
    padding: 9px 16px;
  }
  .result {
    padding: 14px 16px;
    border-radius: 15px;
    text-align: left;
    width: 100%;
    margin-top: 12px;
    --pub-ring: #202237;
  }
  .result:hover {
    --pub-ring: #2d2f44;
  }
  .info {
    min-width: 0;
    flex: 1;
  }
  .meta {
    display: flex;
    align-items: center;
    min-width: 0;
    color: #b5bbd9;
    font-size: 14px;
    margin-top: 5px;
  }
  dialog > .meta {
    --pub-ring: #14162d;
    margin-top: 8px;
  }
  .result strong {
    display: block;
    font-size: 18px;
  }
  .result :global(svg) {
    flex: none;
  }
  small,
  bdi {
    display: block;
    color: #b5bbd9;
    font-size: 14px;
    margin-top: 3px;
  }
  bdi {
    margin-top: 8px;
    color: #ebecfa;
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
