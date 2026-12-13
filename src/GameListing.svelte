<script lang="ts">
  import ProxyImg from '@iris/svelte-ui/ProxyImg.svelte'
  import { DEFAULT_IMGPROXY_SETTINGS } from '@iris/svelte-ui/imgproxy'
  import Icon from './Icon.svelte'
  import ProgressBar from './ProgressBar.svelte'
  import GameShowcase from './GameShowcase.svelte'
  import { gameLibrary, settingsRoute } from './entries'
  import type { Launch } from './game-import'
  import { discoverGames, downloadGame, isListingImage, type Listing, type LoadProgress } from './haps'
  import { gameQuery, listingQuery, type ListingAddress } from './haps-address'
  import {
    ensureGraph,
    fetchPublisherContext,
    hydrateCached,
    publisherDirectory,
    relationshipFor,
    watchPublishers,
  } from './publisher-directory'
  import { shelf } from './shelf'
  import { formatGameTitle, mergeStoreGames, type StoreGame } from './store-catalog'
  import { formatDuration, formatLastPlayed } from './playtime'
  import { gamePersonal, noteGameAction } from './game-linear-store'

  interface Props {
    address: ListingAddress | null
    game: StoreGame | undefined
    viewer: string | null
    saved: readonly string[]
    play: Launch
    onOpenStore: () => void
    onOpenSettings: () => void
    onToggleSave: (game: StoreGame) => void
    onInvite: (game: StoreGame) => void
  }

  let {
    address,
    game,
    viewer,
    saved,
    play,
    onOpenStore,
    onOpenSettings,
    onToggleSave,
    onInvite,
  }: Props = $props()

  const imgProxy = { ...DEFAULT_IMGPROXY_SETTINGS, enabled: true, fallbackToOriginal: false }

  let fetchedListing = $state<Listing | undefined>(undefined)
  let loadingListing = $state(false)
  let loadError = $state('')
  let busy = $state(false)
  let launchMessage = $state('')
  let progressLabel = $state('')
  let progressValue = $state<number | undefined>(undefined)
  let progressDetail = $state('')
  let previewIndex = $state<number | null>(null)
  let copiedKind = $state<'' | 'listing' | 'play'>('')
  let copyTimer: ReturnType<typeof setTimeout> | undefined

  const resolvedGame = $derived.by((): StoreGame | undefined => {
    if (game) return game
    if (!fetchedListing) return undefined
    return mergeStoreGames([], [fetchedListing], shelf.author, (author) =>
      relationshipFor($publisherDirectory, author),
    )[0]
  })

  const playEntry = $derived(resolvedGame ? $gamePersonal.history[resolvedGame.key] : undefined)
  const trackingEnabled = $derived($gamePersonal.settings.playtimeTracking)
  const isSaved = $derived(resolvedGame ? saved.includes(resolvedGame.url) : false)
  const gallery = $derived(resolvedGame?.images ?? [])

  const listingUrl = $derived.by(() => {
    if (!resolvedGame) return ''
    try {
      return new URL('./' + listingQuery({ author: resolvedGame.author, name: resolvedGame.packageName }), location.href).href
    } catch {
      return location.href
    }
  })

  const directPlayUrl = $derived.by(() => {
    if (!resolvedGame) return ''
    return new URL(resolvedGame.url, location.href).href
  })

  async function loadColdListing(target: ListingAddress, signal: AbortSignal) {
    loadingListing = true
    loadError = ''
    try {
      watchPublishers([target.author])
      void ensureGraph()
      if (target.author !== shelf.author) {
        void fetchPublisherContext([target.author], signal).catch(() => {})
      }
      const found = await discoverGames(signal, target)
      if (signal.aborted) return
      if (found[0]) {
        fetchedListing = found[0]
      } else {
        loadError = 'This game couldn’t be found on Haps.'
      }
    } catch {
      if (!signal.aborted) loadError = 'Couldn’t load this game listing.'
    } finally {
      if (!signal.aborted) loadingListing = false
    }
  }

  let retryTick = $state(0)
  $effect(() => {
    void retryTick
    const target = address
    previewIndex = null
    launchMessage = ''
    loadError = ''
    fetchedListing = undefined
    if (!target) return
    void hydrateCached()
    watchPublishers([target.author])
    if (game) {
      loadingListing = false
      return
    }
    const controller = new AbortController()
    void loadColdListing(target, controller.signal)
    return () => controller.abort()
  })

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

  async function launchHaps() {
    const active = resolvedGame
    if (!active || busy) return
    busy = true
    launchMessage = ''
    progressLabel = 'Finding game…'
    progressValue = undefined
    progressDetail = ''
    const request = new AbortController()
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30000)])
      const targetListing =
        active.listing ?? (await discoverGames(signal, { author: active.author, name: active.packageName }))[0]
      if (!targetListing) {
        launchMessage = 'This game couldn’t be found on Haps.'
        return
      }
      progressLabel = 'Opening ' + (targetListing.title || formatGameTitle(targetListing.name)) + '…'
      noteGameAction(viewer, active, 'open')
      const latest = gameQuery(targetListing)
      const pinned = [shelf.pond, shelf.worlds].find(
        (item) => item.query.startsWith(latest + '&nhash=') && item.version === targetListing.version,
      )
      if (pinned) {
        location.assign(pinned.query)
        return
      }
      const { files, nhash } = await downloadGame(targetListing, signal, handleProgress)
      signal.throwIfAborted()
      await play(files, gameQuery({ ...targetListing, nhash }))
    } catch {
      launchMessage = 'Couldn’t open this game. Check the link or try again.'
    } finally {
      request.abort()
      busy = false
      progressLabel = ''
    }
  }

  async function copyUrl(kind: 'listing' | 'play', value: string) {
    if (!value) return
    try {
      await navigator.clipboard.writeText(value)
      copiedKind = kind
      clearTimeout(copyTimer)
      copyTimer = setTimeout(() => {
        copiedKind = ''
      }, 1800)
    } catch {
      /* Clipboard unavailable. */
    }
  }

  function handleBackToStore(e: MouseEvent) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
    e.preventDefault()
    onOpenStore()
  }

  function handleOpenSettings(e: MouseEvent) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
    e.preventDefault()
    onOpenSettings()
  }

  function onKeydown(e: KeyboardEvent) {
    if (previewIndex === null) return
    if (e.key === 'Escape') {
      e.preventDefault()
      previewIndex = null
    } else if (e.key === 'ArrowLeft' && gallery.length > 1) {
      e.preventDefault()
      previewIndex = (previewIndex + gallery.length - 1) % gallery.length
    } else if (e.key === 'ArrowRight' && gallery.length > 1) {
      e.preventDefault()
      previewIndex = (previewIndex + 1) % gallery.length
    }
  }
</script>

<svelte:head>
  <title>{resolvedGame ? `${resolvedGame.name} · Iris Games` : 'Game listing · Iris Games'}</title>
</svelte:head>

<svelte:window onkeydown={onKeydown} />

<div class="listing-page">
  <nav class="crumbs" aria-label="Breadcrumb">
    <a href={gameLibrary} onclick={handleBackToStore}><Icon name="left" size={16} />Store</a>
    <span aria-hidden="true">/</span>
    <span aria-current="page">{resolvedGame?.name ?? (address ? formatGameTitle(address.name) : 'Listing')}</span>
  </nav>

  {#if !address}
    <section class="state-card">
      <h2>Game listing unavailable</h2>
      <p role="status">This game listing link is invalid.</p>
      <a class="secondary" href={gameLibrary} onclick={handleBackToStore}>Back to Store</a>
    </section>
  {:else if loadingListing && !resolvedGame}
    <section class="state-card">
      <h2>{formatGameTitle(address.name)}</h2>
      <ProgressBar label="Finding game listing…" />
    </section>
  {:else if !resolvedGame}
    <section class="state-card">
      <h2>{formatGameTitle(address.name)}</h2>
      <p role="status">{loadError || 'This game couldn’t be found on Haps.'}</p>
      <div class="state-actions">
        <button type="button" class="secondary" onclick={() => retryTick++}>Try again</button>
        <a class="secondary" href={gameLibrary} onclick={handleBackToStore}>Back to Store</a>
      </div>
    </section>
  {:else}
    <section aria-label="Game details">
      {#key resolvedGame.key}
        <GameShowcase game={resolvedGame} onPreview={(index) => (previewIndex = index)}>
          <div class="actions">
            {#if resolvedGame.listing}
              <button
                type="button"
                class="primary"
                disabled={busy}
                aria-label={'Play ' + resolvedGame.name}
                onclick={launchHaps}
              >
                <Icon name="play" size={16} />
                {busy ? 'Opening…' : 'Play'}
              </button>
            {:else}
              <a
                class="primary"
                href={resolvedGame.url}
                aria-label={'Play ' + resolvedGame.name}
                onclick={() => noteGameAction(viewer, resolvedGame, 'open')}
              >
                <Icon name="play" size={16} />
                Play
              </a>
            {/if}

            <button
              type="button"
              class="secondary"
              class:saved={isSaved}
              aria-pressed={isSaved}
              onclick={() => onToggleSave(resolvedGame)}
            >
              <Icon name={isSaved ? 'saved' : 'heart'} size={17} />
              {isSaved ? 'Saved' : 'Save'}
            </button>

            <button
              type="button"
              class="secondary"
              onclick={() => {
                noteGameAction(viewer, resolvedGame, 'invite')
                onInvite(resolvedGame)
              }}
            >
              <Icon name="friends" size={17} />
              Invite
            </button>
          </div>

          {#if busy && progressLabel}
            <div class="progress-wrap">
              <ProgressBar label={progressLabel} value={progressValue} detail={progressDetail} />
            </div>
          {/if}
          {#if launchMessage}
            <p class="status" role="status">{launchMessage}</p>
          {/if}
        </GameShowcase>
      {/key}
    </section>

    <section class="playtime-card" aria-label="Your playtime">
      <div class="card-head">
        <h3><Icon name="clock" size={17} />Your playtime</h3>
        <a class="manage-link" href={settingsRoute} onclick={handleOpenSettings}>
          <Icon name="settings" size={15} />
          Settings
        </a>
      </div>
      <div class="playtime-stats">
        <div class="stat">
          <span class="stat-label">Active time</span>
          <strong class="stat-value" class:highlight={(playEntry?.playSeconds ?? 0) > 0}>
            {(playEntry?.playSeconds ?? 0) > 0 ? formatDuration(playEntry!.playSeconds) : 'Not played yet'}
          </strong>
        </div>
        <div class="stat">
          <span class="stat-label">Sessions</span>
          <strong class="stat-value">{playEntry?.sessions ?? 0}</strong>
        </div>
        <div class="stat">
          <span class="stat-label">Last played</span>
          <strong class="stat-value">
            {playEntry?.lastPlayedAt ? formatLastPlayed(playEntry.lastPlayedAt) : '—'}
          </strong>
        </div>
      </div>
      <p class="playtime-note">
        {trackingEnabled
          ? 'Counts only active play on this device. Pauses automatically when idle or hidden.'
          : 'Playtime tracking is currently turned off in Settings.'}
      </p>
    </section>

    <section aria-label="Share game">
      <div class="links-row">
        <button type="button" class="link-chip" onclick={() => copyUrl('listing', listingUrl)}>
          <Icon name={copiedKind === 'listing' ? 'check' : 'copy'} size={15} />
          {copiedKind === 'listing' ? 'Listing link copied' : 'Copy listing link'}
        </button>
        <button type="button" class="link-chip" onclick={() => copyUrl('play', directPlayUrl)}>
          <Icon name={copiedKind === 'play' ? 'check' : 'share'} size={15} />
          {copiedKind === 'play' ? 'Direct play URL copied' : 'Copy direct play URL'}
        </button>
      </div>
    </section>
  {/if}

  {#if previewIndex !== null && gallery[previewIndex]}
    <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_noninteractive_element_interactions -->
    <div
      class="lightbox"
      role="dialog"
      tabindex="-1"
      aria-modal="true"
      aria-label="Screenshot preview"
      onclick={(e) => {
        if (e.target === e.currentTarget) previewIndex = null
      }}
    >
      <div class="lightbox-frame">
        {#if isListingImage(gallery[previewIndex])}
          <ProxyImg
            src={gallery[previewIndex]}
            alt={`${resolvedGame?.name ?? 'Game'} screenshot ${previewIndex + 1}`}
            width={1280}
            height={720}
            {imgProxy}
            loadOriginalIfProxyFails={false}
            loading="eager"
            class="lightbox-img"
          />
        {:else}
          <img
            class="lightbox-img"
            src={gallery[previewIndex]}
            alt={`${resolvedGame?.name ?? 'Game'} screenshot ${previewIndex + 1}`}
          />
        {/if}
        <div class="lightbox-bar">
          {#if gallery.length > 1}
            <button
              type="button"
              class="lb-btn"
              aria-label="Previous screenshot"
              onclick={() => (previewIndex = (previewIndex! + gallery.length - 1) % gallery.length)}
              ><Icon name="left" size={16} /></button
            >
            <span>{previewIndex + 1} / {gallery.length}</span>
            <button
              type="button"
              class="lb-btn"
              aria-label="Next screenshot"
              onclick={() => (previewIndex = (previewIndex! + 1) % gallery.length)}
              ><Icon name="right" size={16} /></button
            >
          {/if}
          <button type="button" class="lb-btn" aria-label="Close preview" onclick={() => (previewIndex = null)}
            ><Icon name="close" size={16} /></button
          >
        </div>
      </div>
    </div>
  {/if}
</div>

<style>
  .listing-page {
    grid-template-columns: minmax(0, 1fr);
    margin: 0 auto;
    display: grid;
    gap: 20px;
  }

  .crumbs {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 14px;
    color: var(--soft);
    min-width: 0;
  }
  .crumbs a {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--soft);
    text-decoration: none;
    padding: 4px 10px 4px 6px;
    border-radius: 2px;
    background: #ffffff0a;
    border: 1px solid #ffffff12;
    flex: none;
  }
  .crumbs a:hover {
    color: #fff;
    background: #ffffff16;
  }
  .crumbs [aria-current] {
    color: #fff;
    font-weight: 560;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .playtime-card,
  .state-card {
    background: var(--panel);
    border-radius: 2px;
    box-shadow: inset 0 0 0 1px #ffffff12;
    padding: 22px;
  }

  .state-card {
    display: grid;
    gap: 14px;
    justify-items: start;
  }
  .state-actions {
    display: flex;
    gap: 10px;
    flex-wrap: wrap;
  }

  .state-card h2 {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .state-card .secondary, .link-chip {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    background: var(--control);
    color: #c2e6ff;
    border: 0;
    border-radius: 2px;
    text-decoration: none;
    cursor: pointer;
    font: inherit;
    padding: 10px 14px;
  }
  .actions .primary:disabled {
    opacity: 0.6;
    cursor: wait;
  }
  .actions .secondary.saved {
    color: #ff9cb0;
  }
  .progress-wrap {
    margin-top: 4px;
  }
  .status {
    margin: 0;
    color: #d7d9ee;
    font-size: 14px;
  }

  .playtime-card {
    display: grid;
    gap: 14px;
  }
  .card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  h3 {
    margin: 0;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 16px;
    font-weight: 620;
    letter-spacing: -0.015em;
    color: #f4f5ff;
  }
  .manage-link {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 11px;
    border-radius: 2px;
    font-size: 13px;
    font-weight: 560;
    color: var(--soft);
    background: #ffffff0a;
    border: 1px solid #ffffff12;
    text-decoration: none;
  }
  .manage-link:hover {
    color: #fff;
    background: #ffffff16;
  }
  .playtime-stats {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 14px;
  }
  .stat {
    background: #0f1c29;
    border-radius: 2px;
    padding: 12px 14px;
    box-shadow: inset 0 0 0 1px #ffffff10;
    display: grid;
    gap: 3px;
  }
  .stat-label {
    font-size: 12px;
    color: var(--soft);
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
  .stat-value {
    font-size: 20px;
    font-weight: 670;
    letter-spacing: -0.02em;
    color: #fff;
  }
  .stat-value.highlight {
    color: var(--accent);
  }
  .playtime-note {
    margin: 0;
    font-size: 13px;
    color: var(--soft);
  }

  .links-row {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    padding-top: 4px;
  }
  .link-chip {
    font-size: 14px;
  }
  .link-chip:hover {
    background: #ffffff18;
    color: #fff;
  }

  .lightbox {
    position: fixed;
    inset: 0;
    background: #050d16e8;
    backdrop-filter: blur(8px);
    display: grid;
    place-items: center;
    padding: 18px;
    z-index: 30;
  }
  .lightbox-frame {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    max-width: min(92vw, 1080px);
    max-height: 90dvh;
  }
  .lightbox-frame :global(.lightbox-img),
  .lightbox-frame .lightbox-img {
    max-width: 100%;
    max-height: calc(90dvh - 56px);
    width: auto;
    height: auto;
    border-radius: 2px;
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
  .lb-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 36px;
    height: 36px;
    border-radius: 50%;
    border: 0;
    background: #ffffff16;
    color: #fff;
    cursor: pointer;
  }
  .lb-btn:hover {
    background: #ffffff2a;
  }

  @media (max-width: 640px) {
    .playtime-card, .state-card {
      padding: 16px;
    }
    .playtime-stats {
      grid-template-columns: 1fr;
      gap: 8px;
    }
    .stat {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 10px 12px;
    }
    .stat-value {
      font-size: 17px;
    }
  }
</style>
