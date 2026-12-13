<script lang="ts">
  import { onMount } from 'svelte'
  import { shelf } from './shelf'
  import type { Launch } from './game-import'
  import { gameQuery, parseAddress, type GameAddress } from './haps-address'
  import { discoverGames, downloadGame, downloadPin, type Listing, type LoadProgress } from './haps'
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
  let dialog: HTMLDialogElement
  let address: GameAddress | undefined
  let results: Listing[] = []
  let search = ''
  $: matches = results.filter((item) =>
    [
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
      progressLabel = 'Opening ' + game.name + '…'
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

<dialog bind:this={dialog} onclose={close} aria-label={linked || selected ? 'Open game' : 'Haps games'}>
  <header>
    <h2>{address?.name ?? (linked || selected ? 'Open game' : 'Haps games')}</h2>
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
          suffix={selected ? 'v' + selected.version : address.version ? 'Archived release' : 'Latest release'}
        />
      </div>
    {/if}
    {#if selected?.description}<p>{selected.description}</p>{/if}
    <p>
      {location.hash.startsWith('#join=')
        ? 'Load this game from Haps and connect directly to the host browser.'
        : 'Load this community game from Haps and play in your browser.'}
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
    <button class="result" disabled={busy} onclick={() => launch(game)}>
      <span class="info"
        ><strong>{game.name}</strong>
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
</dialog>

<style>
  dialog {
    background: #14162d;
    border: 1px solid #ffffff24;
    border-radius: 22px;
    color: white;
    width: min(385px, 81vw);
    padding: 22px;
    max-height: 75dvh;
    font:
      450 16px/1.45 'Outfit Variable',
      sans-serif;
    overflow-wrap: anywhere;
  }
  dialog::backdrop {
    background: #03041ab8;
    backdrop-filter: blur(8px);
  }
  header,
  button {
    display: flex;
    align-items: center;
    gap: 10px;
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
