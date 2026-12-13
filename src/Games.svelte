<script lang="ts">
  import '@fontsource-variable/outfit'
  import { onMount } from 'svelte'
  import Avatar from '@iris/svelte-ui/Avatar.svelte'
  import GameArt from './GameArt.svelte'
  import GameShowcase from './GameShowcase.svelte'
  import { DEFAULT_IMGPROXY_SETTINGS } from '@iris/svelte-ui/imgproxy'
  import Icon from './Icon.svelte'
  import Community from './Community.svelte'
  import Publisher from './Publisher.svelte'
  import type { Account } from './accounts'
  import { publisherLabel } from './publisher-trust'
  import {
    ensureGraph,
    fetchPublisherContext,
    hydrateCached,
    publisherDirectory,
    relationshipFor,
    setViewer,
    watchPublishers,
  } from './publisher-directory'
  import { discoverGames, type Listing } from './haps'
  import { listingQuery, parseListingAddress, type ListingAddress } from './haps-address'
  import {
    STORE_SORT_OPTIONS,
    mergeStoreGames,
    parseStoreSort,
    sortStoreGames,
    type StoreGame,
    type StoreSort,
  } from './store-catalog'
  import { formatPlaytime } from './playtime'
  import type { PresenceController } from './presence'
  import {
    clearPersonalTaste,
    gamePersonal,
    noteGameAction,
    noteGameSearch,
    syncGamePersonal,
  } from './game-linear-store'
  import { canShortcut } from './shortcuts'
  import worldHero from './covers/worlds-wide.webp'
  import pondHero from './covers/pond-wide.webp'
  import type { Launch } from './game-import'
  import { shelf, previousPin } from './shelf'
  import {
    collectionRoute,
    gameLibrary,
    hasCollectionLink,
    hasListingLink,
    hasPackageLink,
    hasSettingsLink,
    settingsRoute,
  } from './entries'
  import mossfall from './covers/worlds-mossfall.webp'
  import saffron from './covers/worlds-saffron.webp'
  import pondJump from './covers/pond-jump.webp'
  import pondLog from './covers/pond-log.webp'
  import { featured, featuredName, featuredObjective } from './games'

  export let playLocal: Launch
  type StoreView = 'store' | 'library' | 'listing' | 'settings'
  function currentView(): StoreView {
    if (hasSettingsLink()) return 'settings'
    if (hasListingLink()) return 'listing'
    return hasCollectionLink() ? 'library' : 'store'
  }
  function tryParseListing(search: string): ListingAddress | null {
    try {
      return parseListingAddress(search)
    } catch {
      return null
    }
  }
  let linked = hasPackageLink()
  let haps = linked
  let view: StoreView = currentView()
  let listingAddress: ListingAddress | null = view === 'listing' ? tryParseListing(location.search) : null
  let inviteOverride: { name: string; link: string } | undefined = undefined

  function syncRouteFromLocation() {
    inviteOverride = undefined
    linked = hasPackageLink()
    haps = linked
    view = currentView()
    listingAddress = view === 'listing' ? tryParseListing(location.search) : null
    if (view === 'store' || view === 'library') ensureCatalogStarted()
  }

  function closeHaps() {
    haps = false
    if (linked) history.replaceState(null, '', gameLibrary)
    linked = false
    ensureCatalogStarted()
  }
  function openStore() {
    openCatalog('store')
  }
  function openCatalog(next: 'store' | 'library') {
    inviteOverride = undefined
    if (view !== next || linked) history.pushState(null, '', next === 'library' ? collectionRoute : gameLibrary)
    view = next
    linked = false
    listingAddress = null
    query = ''
    category = ''
    savedOnly = false
    collectionTab = 'All games'
    ensureCatalogStarted()
    window.scrollTo(0, 0)
  }
  function openSettings() {
    inviteOverride = undefined
    view = 'settings'
    listingAddress = null
    if (!hasSettingsLink()) history.pushState(null, '', settingsRoute)
    window.scrollTo(0, 0)
  }
  function openListingByAddress(author: string, packageName: string) {
    inviteOverride = undefined
    const target: ListingAddress = { author, name: packageName }
    let nextQuery = ''
    try {
      nextQuery = listingQuery(target)
    } catch {
      return
    }
    listingAddress = target
    view = 'listing'
    if (location.search !== nextQuery) history.pushState(null, '', './' + nextQuery)
    window.scrollTo(0, 0)
  }
  function openListingGame(game: StoreGame) {
    noteGameAction(activeViewer, game, 'open')
    openListingByAddress(game.author, game.packageName)
  }
  function handleCatalogLink(e: MouseEvent, next: 'store' | 'library') {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
    e.preventDefault()
    openCatalog(next)
  }
  function handleListingLink(e: MouseEvent, game: StoreGame) {
    if (query.trim().length >= 2) noteGameSearch(activeViewer, query)
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
      noteGameAction(activeViewer, game, 'open')
      return
    }
    e.preventDefault()
    openListingGame(game)
  }
  function handleSettingsLink(e: MouseEvent) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
    e.preventDefault()
    openSettings()
  }
  function inviteForGame(game: StoreGame) {
    inviteOverride = { name: game.name, link: new URL(game.url, location.href).href }
    queueMicrotask(() => social.show('invite'))
  }
  const imgProxy = { ...DEFAULT_IMGPROXY_SETTINGS, enabled: true, fallbackToOriginal: false }
  const bundledGames: StoreGame[] = [
    {
      key: `${shelf.author}/iris-worlds`,
      packageName: 'iris-worlds',
      name: shelf.worlds.title,
      url: './' + shelf.worlds.query,
      author: shelf.author,
      publisher: 'Iris Games',
      cover: worldHero,
      hero: worldHero,
      images: [worldHero, mossfall, saffron],
      genre: 'Sandbox',
      mode: 'Multiplayer',
      description: shelf.worlds.objective,
    },
    {
      key: `${shelf.author}/pond-hop`,
      packageName: 'pond-hop',
      name: featuredName,
      url: featured,
      author: shelf.author,
      publisher: 'Iris Games',
      cover: pondHero,
      hero: pondHero,
      images: [pondHero, pondJump, pondLog],
      genre: featuredName === 'Pond Hop' ? 'Arcade' : 'Challenge',
      mode: 'Single player',
      description: featuredObjective,
    },
  ]
  let discovered: Listing[] = []
  let discovering = false
  let social: Community,
    search: HTMLInputElement,
    unread = false,
    account: Account | undefined = undefined,
    hadAccount = false
  $: if (account) {
    hadAccount = true
    setViewer(account.pubkey)
    watchPublishers([account.pubkey])
  } else if (hadAccount) {
    hadAccount = false
    setViewer(null)
  }
  const discoveryCacheKey = 'iris-games.discovered.v2'
  function loadCachedListings() {
    try {
      const raw = JSON.parse(sessionStorage.getItem(discoveryCacheKey) || 'null')
      if (Array.isArray(raw) && raw.length) {
        discovered = raw.filter(
          (item): item is Listing =>
            !!item &&
            typeof item.author === 'string' &&
            typeof item.name === 'string' &&
            typeof item.version === 'string' &&
            typeof item.payload === 'string' &&
            Array.isArray(item.images),
        )
      }
    } catch {
      /* Cache optional. */
    }
  }
  async function refreshCatalog(signal: AbortSignal) {
    discovering = true
    try {
      const found = await discoverGames(signal)
      if (signal.aborted) return
      if (found.length) {
        discovered = found
        try {
          sessionStorage.setItem(discoveryCacheKey, JSON.stringify(found))
        } catch {
          /* Cache optional. */
        }
        const authors = [...new Set(found.map((item) => item.author))]
        watchPublishers(authors)
        void ensureGraph()
        const extra = authors.filter((a) => a !== shelf.author)
        if (extra.length) void fetchPublisherContext(extra, signal).catch(() => {})
      }
    } catch {
      /* Offline or relays unavailable; keep featured and cached listings. */
    } finally {
      if (!signal.aborted) discovering = false
    }
  }
  let catalogAbort: AbortController | undefined
  let catalogStarted = false
  function ensureCatalogStarted() {
    if (catalogStarted || linked) return
    catalogStarted = true
    catalogAbort = new AbortController()
    void refreshCatalog(catalogAbort.signal)
  }
  let storePresence: PresenceController | undefined
  let presenceStarting = false
  function syncStorePresence(enabled: boolean, currentAccount: Account | undefined) {
    if (!enabled || !currentAccount) {
      if (storePresence) {
        void storePresence.sync()
        if (!currentAccount) {
          storePresence.stop()
          storePresence = undefined
        }
      }
      return
    }
    if (storePresence) {
      void storePresence.sync()
      return
    }
    if (presenceStarting) return
    presenceStarting = true
    void import('./presence')
      .then(({ createPresenceController, resolveBrowserPresenceSigner }) => {
        presenceStarting = false
        if (!$gamePersonal.settings.showPresence || !account) return
        storePresence = createPresenceController({
          resolveSigner: () => resolveBrowserPresenceSigner(account?.pubkey),
          game: () => null,
        })
        void storePresence.sync()
      })
      .catch(() => {
        presenceStarting = false
      })
  }
  $: syncStorePresence($gamePersonal.settings.showPresence, account)
  onMount(() => {
    const mountAbort = new AbortController()
    loadCachedListings()
    const initialAuthors = [...new Set([...bundledGames.map((g) => g.author), ...discovered.map((g) => g.author)])]
    watchPublishers(initialAuthors)
    void hydrateCached()
    try {
      if (localStorage.getItem('iris:shared-login:selection')) {
        void import('./accounts')
          .then(({ restore }) => restore(mountAbort.signal))
          .then((profile) => {
            if (profile && !mountAbort.signal.aborted) {
              account = profile
              watchPublishers([profile.pubkey])
              void fetchPublisherContext([profile.pubkey], mountAbort.signal).catch(() => {})
            }
          })
          .catch(() => {})
      }
    } catch {
      /* Guest browsing stays available. */
    }
    if (!linked && (view === 'store' || view === 'library')) {
      ensureCatalogStarted()
    }
    const onReturn = () => {
      syncGamePersonal(activeViewer, allGames, (author) => relationshipFor($publisherDirectory, author))
    }
    window.addEventListener('focus', onReturn)
    window.addEventListener('pageshow', onReturn)
    window.addEventListener('popstate', syncRouteFromLocation)
    return () => {
      mountAbort.abort()
      catalogAbort?.abort()
      storePresence?.stop()
      storePresence = undefined
      window.removeEventListener('focus', onReturn)
      window.removeEventListener('pageshow', onReturn)
      window.removeEventListener('popstate', syncRouteFromLocation)
    }
  })
  let index = 0
  let query = ''
  let savedOnly = false
  let category = ''
  const collectionTabs = ['All games', 'Recently played', 'Saved'] as const
  let collectionTab: typeof collectionTabs[number] = 'All games'
  let storeGrid = false
  let libraryGrid = true
  let communityMenu: HTMLDetailsElement
  function closeMenu(e: Event) {
    if (communityMenu && !communityMenu.contains(e.target as Node)) communityMenu.open = false
  }
  function communityAction(action: 'friends' | 'chat' | 'invite' | 'sessions') {
    communityMenu.open = false
    if (action === 'sessions') openSessions = true
    else social.show(action)
  }
  function stepHero(step: number) {
    index = (index + step + heroGames.length) % heroGames.length
  }
  const sortKey = 'iris-games.sort.v1'
  let sort: StoreSort = 'for-you'
  try {
    sort = parseStoreSort(localStorage.getItem(sortKey))
  } catch {
    /* Optional preference. */
  }
  function setSort(next: StoreSort) {
    sort = next
    try {
      localStorage.setItem(sortKey, next)
    } catch {
      /* Optional preference. */
    }
  }
  const savedKey = 'iris-games.saved'
  let saved: string[] = []
  try {
    const list: unknown = JSON.parse(localStorage.getItem(savedKey) || '[]')
    if (Array.isArray(list)) {
      saved = [
        ...new Set(
          list
            .filter((v): v is string => typeof v === 'string' && v.startsWith('./?game='))
            .map((v) => './' + previousPin(v.slice(2))),
        ),
      ]
    }
  } catch {
    /* Saving is optional. */
  }
  function toggle(game: StoreGame) {
    const adding = !saved.includes(game.url)
    saved = adding ? [...saved, game.url] : saved.filter((v) => v !== game.url)
    noteGameAction(activeViewer, game, adding ? 'save' : 'unsave')
    try {
      localStorage.setItem(savedKey, JSON.stringify(saved))
    } catch {
      message = 'Your changes will last until you leave this page.'
    }
  }
  $: activeViewer = account?.pubkey ?? $publisherDirectory.viewer
  $: allGames = mergeStoreGames(bundledGames, discovered, shelf.author, (author) =>
    relationshipFor($publisherDirectory, author),
  )
  $: syncGamePersonal(activeViewer, allGames, (author) => relationshipFor($publisherDirectory, author))
  $: activeListingGame = listingAddress
    ? allGames.find((g) => g.author === listingAddress!.author && g.packageName === listingAddress!.name)
    : undefined
  $: baseChoices = allGames.map((g) => ({ name: g.name, link: new URL(g.url, location.href).href }))
  $: choices =
    inviteOverride && !baseChoices.some((c) => c.link === inviteOverride!.link)
      ? [inviteOverride, ...baseChoices]
      : baseChoices
  $: heroGames = allGames.filter((g) => Boolean(g.hero))
  $: hero = heroGames[index % heroGames.length] ?? allGames[0]
  $: heroLink = new URL(hero.url, location.href).href
  $: activeSocialTarget =
    inviteOverride ??
    (view === 'listing' && activeListingGame
      ? { name: activeListingGame.name, link: new URL(activeListingGame.url, location.href).href }
      : { name: hero.name, link: heroLink })
  $: sortedGames = sortStoreGames(allGames, {
    sort,
    shelfAuthor: shelf.author,
    relationship: (author) => relationshipFor($publisherDirectory, author),
    playtimeFor: (key) => $gamePersonal.history[key],
    personalScoreFor: (key) => $gamePersonal.scores.get(key),
    query,
  })
  $: library = view === 'library'
  $: gridView = library ? libraryGrid : storeGrid
  $: categories = [...new Set(allGames.flatMap((g) => [g.genre, g.mode]))]
    .filter((name) => name !== 'Game' && !/^v\d/.test(name))
    .sort()
  $: collection = allGames
    .filter((g) => {
      const played = !!$gamePersonal.history[g.key]?.lastPlayedAt
      const favorite = saved.includes(g.url)
      if (collectionTab === 'Saved') return favorite
      if (collectionTab === 'Recently played') return played
      return favorite || played
    })
    .sort((a, b) =>
      ($gamePersonal.history[b.key]?.lastPlayedAt ?? 0) - ($gamePersonal.history[a.key]?.lastPlayedAt ?? 0) ||
      a.name.localeCompare(b.name),
    )
  $: filtered = (library ? collection : sortedGames).filter(
    (g) =>
      (library || !savedOnly || saved.includes(g.url)) &&
      (library || !category || g.genre === category || g.mode === category) &&
      [
        g.name,
        g.packageName,
        g.genre,
        g.mode,
        publisherLabel(g.author, $publisherDirectory.profiles.get(g.author), g.publisher),
        g.publisher,
        g.description,
      ].some((s) => s.toLowerCase().includes(query.trim().toLowerCase())),
  )
  function shortcut(e: KeyboardEvent) {
    if (e.key === 'Escape' && communityMenu.open) {
      communityMenu.open = false
      communityMenu.querySelector('summary')?.focus()
    }
    if (!search || !canShortcut(e)) return
    if (e.key === '/') {
      e.preventDefault()
      search.focus()
    } else if (e.target instanceof Element && e.target.closest('.flip, .arrow')) {
      if (e.key === 'ArrowLeft') stepHero(-1)
      if (e.key === 'ArrowRight') stepHero(1)
    }
  }
  let picker: HTMLInputElement
  let message = ''
  let opening = false
  let live = false
  let openSessions = false
  let socialOpen = false
  async function select() {
    const files = picker.files
    if (!files?.length || opening) return
    if (files.length > 128) {
      message = 'Choose a single exported game folder.'
      picker.value = ''
      return
    }
    opening = true
    message = ''
    try {
      await playLocal(Array.from(files))
    } catch {
      opening = false
      picker.value = ''
      message = 'Choose a game export or a Haps catalog with one game release.'
    }
  }
</script>

<svelte:head>
  <title>{library ? 'Library · Iris Games' : 'Iris Games'}</title>
  <link rel="icon" href="./games.svg" />
</svelte:head>

<svelte:window onkeydown={shortcut} onpointerdown={closeMenu} onfocusin={closeMenu} />
<div class="games" inert={socialOpen} aria-hidden={socialOpen ? 'true' : undefined}>
  <header>
    <div class="rail">
      <h1>
        <a class="brand-link" href={gameLibrary} onclick={(e) => handleCatalogLink(e, 'store')}
          ><img alt="" src="./games.svg" width="38" height="38" />Iris Games</a
        >
      </h1>
      <nav aria-label="Main">
        <a
          aria-current={view === 'store' ? 'page' : view === 'listing' ? 'true' : undefined}
          href={gameLibrary}
          onclick={(e) => handleCatalogLink(e, 'store')}>Store</a
        >
        <a
          aria-current={library ? 'page' : undefined}
          href={collectionRoute}
          onclick={(e) => handleCatalogLink(e, 'library')}>Library</a
        >
        <details bind:this={communityMenu}>
          <summary>Community <Icon name="down" size={14} /></summary>
          <div class="menu">
            <button onclick={() => communityAction('chat')}><Icon name="chat" />Store chat</button>
            <button onclick={() => communityAction('friends')}><Icon name="friends" />Friends list</button>
            <button onclick={() => communityAction('invite')}><Icon name="share" />Invite a friend</button>
            <button onclick={() => communityAction('sessions')}><Icon name="grid" />Multiplayer sessions</button>
          </div>
        </details>
        <button aria-label="Live streams" onclick={() => (live = true)}
          ><Icon name="live" size={18} />Live</button
        >
      </nav>
      <div class="tools">
        <button
          class="icon-btn"
          class:unread
          title="Chat (T)"
          aria-label="Chat"
          aria-keyshortcuts="T"
          onclick={() => social.show('chat')}><Icon name="chat" /></button
        >
        <button
          title="Friends (P)"
          aria-label="Friends"
          aria-keyshortcuts="P"
          onclick={() => social.show('friends')}><Icon name="friends" /><span>Friends</span></button
        >
        <a
          class="icon-btn"
          class:active={view === 'settings'}
          title="Settings"
          aria-label="Settings"
          aria-current={view === 'settings' ? 'page' : undefined}
          href={settingsRoute}
          onclick={handleSettingsLink}><Icon name="settings" size={19} /></a
        >
        {#if account}
          {@const myProfile = $publisherDirectory.profiles.get(account.pubkey) ?? null}
          {@const myName = publisherLabel(account.pubkey, myProfile, account.name || 'Your profile')}
          <button
            class="profile-btn"
            title={`${myName} · switch profiles`}
            aria-label="Your profile"
            onclick={() => social.show('login')}
          >
            <Avatar
              pubkey={account.pubkey}
              profile={myProfile}
              name={myName}
              fallbackName={myName}
              size={36}
              saturation={62}
              lightness={58}
              {imgProxy}
              loadOriginalIfProxyFails={false}
              class="header-avatar"
            />
          </button>
        {:else}
          <button
            class="sign-in-btn"
            title="Sign in"
            aria-label="Sign in"
            onclick={() => social.show('login')}><Icon name="user" size={16} /><span>Sign in</span></button
          >
        {/if}
      </div>
    </div>
  </header>
  <main class="rail page">
    {#if view === 'settings'}
      {#await import('./Settings.svelte') then Settings}
        <svelte:component
          this={Settings.default}
          viewer={activeViewer}
          {sort}
          catalogGames={allGames}
          onSortChange={setSort}
          onOpenStore={openStore}
          onOpenListing={openListingByAddress}
          onSignIn={() => social.show('login')}
        />
      {:catch}
        <p role="alert">Couldn’t load Settings. Refresh to try again.</p>
      {/await}
    {:else if view === 'listing'}
      {#await import('./GameListing.svelte') then GameListing}
        <svelte:component
          this={GameListing.default}
          address={listingAddress}
          game={activeListingGame}
          viewer={activeViewer}
          {saved}
          play={playLocal}
          onOpenStore={openStore}
          onOpenSettings={openSettings}
          onToggleSave={toggle}
          onInvite={inviteForGame}
        />
      {:catch}
        <p role="alert">Couldn’t load this game listing. Refresh to try again.</p>
      {/await}
    {:else}
      <div class="store-bar" class:library>
        {#if library}
          <h2>Library</h2>
        {:else}
          <button
            aria-pressed={!savedOnly && !category}
            onclick={() => { category = ''; savedOnly = false; query = '' }}>All games</button
          >
          <label class="category" class:active={category}>
            {category || 'Categories'}<Icon name="down" size={14} />
            <select
              aria-label="Categories"
              bind:value={category}
              onchange={() => (savedOnly = false)}
            >
              <option value="">All categories</option>
              {#each categories as name}
                <option value={name}>{name}</option>
              {/each}
            </select>
          </label>
          <button aria-pressed={savedOnly} onclick={() => { savedOnly = !savedOnly; category = '' }}>
            <Icon name="saved" size={15} />Saved
          </button>
        {/if}
        <button aria-label="Browse Haps" onclick={() => (haps = true)}
          ><Icon name="grid" size={14} />Browse Haps</button
        >
        <label class="search">
          <input
            aria-label="Search games"
            type="search"
            aria-keyshortcuts="/"
            bind:this={search}
            bind:value={query}
            placeholder={library ? 'Search library' : 'Search the store'}
            onkeydown={(e) => {
              if (e.key === 'Escape') {
                query = ''
                search.blur()
              } else if (e.key === 'Enter' && query.trim().length >= 2) {
                noteGameSearch(activeViewer, query)
              }
            }}
          />
          {#if !query}<kbd>/</kbd>{/if}
          <Icon name="search" size={19} />
        </label>
      </div>

      {#snippet featuredGames()}
        <section class="feature" aria-label="Featured games" aria-roledescription="carousel">
          <div class="section-title">Featured &amp; Recommended</div>
          <div class="carousel">
            {#key hero.key}
              <GameShowcase game={hero} onDetails={(e) => handleListingLink(e, hero)}>
                <div class="actions">
                  <a
                    class="primary"
                    aria-label={hero.listing ? 'View featured game' : 'Play featured game'}
                    href={hero.listing ? './' + listingQuery({ author: hero.author, name: hero.packageName }) : hero.url}
                    onclick={(e) => {
                      if (hero.listing) handleListingLink(e, hero)
                      else noteGameAction(activeViewer, hero, 'open')
                    }}>
                    <Icon name={hero.listing ? 'grid' : 'play'} size={16} /> {hero.listing ? 'View game' : 'Play now'}
                  </a>
                  <button
                    class="secondary"
                    title="Invite to play (J)"
                    aria-label="Invite to play"
                    aria-keyshortcuts="J"
                    onclick={() => {
                      noteGameAction(activeViewer, hero, 'invite')
                      social.show('invite')
                    }}><Icon name="friends" size={18} /> Invite</button
                  >
                </div>
              </GameShowcase>
            {/key}
            <button class="arrow prev" aria-label="Previous featured game" onclick={() => stepHero(-1)}
              ><Icon name="left" size={32} /></button
            >
            <button class="arrow next" aria-label="Next featured game" onclick={() => stepHero(1)}
              ><Icon name="right" size={32} /></button
            >
          </div>
          <div class="flip">
            {#each heroGames as g, i (g.key)}
              <button
                class="dot"
                aria-pressed={index % heroGames.length === i}
                aria-label={'Feature ' + g.name}
                onclick={() => (index = i)}
              ></button>
            {/each}
          </div>
        </section>
      {/snippet}
      {@const showFeature = !library && !query.trim() && !category}
      {#if showFeature && !savedOnly}{@render featuredGames()}{/if}
      <section class="catalog" aria-label="Game library">
        <div class="filter">
          <div class="tabs" role="group" aria-label={library ? 'Library filters' : 'Sort games'}>
            {#if library}
              {#each collectionTabs as tab}
                <button aria-pressed={collectionTab === tab} onclick={() => (collectionTab = tab)}>{tab}</button>
              {/each}
            {:else}
              {#each STORE_SORT_OPTIONS as option (option.id)}
                <button
                  aria-pressed={sort === option.id}
                  onclick={() => setSort(option.id)}>{option.label}</button
                >
              {/each}
            {/if}
          </div>
          <span class="count" aria-live="polite">
            {discovering ? 'Discovering…' : filtered.length + (filtered.length === 1 ? ' game' : ' games')}
          </span>
          <div class="layout" role="group" aria-label="Game layout">
            {#each ['list', 'grid'] as mode}
              <button
                aria-label={mode === 'list' ? 'List view' : 'Grid view'}
                aria-pressed={gridView === (mode === 'grid')}
                onclick={() => {
                  if (library) libraryGrid = mode === 'grid'
                  else storeGrid = mode === 'grid'
                }}><Icon name={mode} size={16} /></button
              >
            {/each}
          </div>
        </div>
        {#if !library && sort === 'for-you' && $gamePersonal.summary.hasData && !query.trim()}
          {@const summary = $gamePersonal.summary}
          {@const totalLabel = formatPlaytime(summary.totalPlaySeconds).replace(/ played$/, '')}
          <div class="taste-note">
            <span>
              {#if summary.playedGames > 0}
                Tuned locally from {summary.playedGames} played {summary.playedGames === 1 ? 'game' : 'games'}{#if totalLabel}
                  {' '}({totalLabel}){/if}
              {:else}
                Tuned locally from your activity
              {/if}
            </span>
            <button type="button" onclick={() => clearPersonalTaste(activeViewer)}>Reset taste</button>
          </div>
        {/if}
        <div class="grid" class:cards={gridView}>
          {#each filtered as game (game.key)}
            {@const playedLabel = formatPlaytime($gamePersonal.history[game.key]?.playSeconds ?? 0)}
            {@const listingHref = './' + listingQuery({ author: game.author, name: game.packageName })}
            <article class:in-library={library}>
              <a
                class="tile"
                href={listingHref}
                aria-label={game.name}
                onclick={(e) => handleListingLink(e, game)}
              >
                <span class="cover" class:banner={!game.listing}>
                  <GameArt
                    src={game.hero || game.cover}
                    gameKey={game.key}
                    width={gridView ? 540 : 320}
                    height={gridView ? 300 : 160}
                  />
                </span>
                <div class="info">
                  <h3>{game.name}</h3>
                  <div class="meta">
                    <span>{game.genre}</span>
                    <span>{game.mode}</span>
                    {#if playedLabel}<span class="played">{playedLabel}</span>{/if}
                  </div>
                  {#if game.description}
                    <p>{game.description}</p>
                  {/if}
                </div>
                <span class="by">
                  <Publisher
                    pubkey={game.author}
                    profile={$publisherDirectory.profiles.get(game.author)}
                    relationship={relationshipFor($publisherDirectory, game.author)}
                    fallback={game.publisher}
                    size={20}
                  />
                </span>
              </a>
              {#if library}
                <a
                  class="launch"
                  aria-label={'Play ' + game.name}
                  href={game.url}
                  onclick={() => noteGameAction(activeViewer, game, 'open')}
                ><Icon name="play" size={14} /><span>Play</span></a>
              {/if}
              <button
                class="save"
                aria-pressed={saved.includes(game.url)}
                aria-label={(saved.includes(game.url) ? 'Unsave ' : 'Save ') + game.name}
                onclick={() => toggle(game)}
                ><Icon name={saved.includes(game.url) ? 'saved' : 'heart'} /></button
              >
            </article>
          {:else}
            <div class="empty" role="status">
              {#if query.trim() || (!library && category)}
                <p>No matching games.</p>
                <button onclick={() => { query = ''; category = '' }}>Clear filters</button>
              {:else if library && collectionTab !== 'Saved'}
                <Icon name="library" size={36} />
                {#if collectionTab === 'Recently played'}
                  <p>No recently played games.</p>
                {:else}
                  <p>Save a game in the store to add it to your library.</p>
                {/if}
                <a href={gameLibrary} onclick={(e) => handleCatalogLink(e, 'store')}>Browse the store</a>
              {:else}
                <p>Tap a heart to save a game on this device.</p>
              {/if}
            </div>
          {/each}
        </div>
      </section>
      {#if showFeature && savedOnly}{@render featuredGames()}{/if}
      <footer>
        <button aria-label="Open sessions" onclick={() => (openSessions = true)}
          ><Icon name="friends" size={16} />Open sessions</button
        >
        <input type="file" hidden webkitdirectory bind:this={picker} onchange={select} />
        <button
          aria-label={opening ? 'Opening…' : 'Open game folder'}
          onclick={() => picker.click()}
          disabled={opening}><Icon name="folder" size={17} />{opening ? 'Opening…' : 'Open folder'}</button
        >
        <a
          class="build"
          href="https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games/docs/games.md"
          >Create a game <Icon name="external" size={15} /></a
        >
      </footer>
      {#if message}<p role="alert">{message}</p>{/if}
    {/if}
  </main>
</div>
<div class="store-dialogs">
  <Community
    bind:this={social}
    bind:unread
    bind:account
    game={activeSocialTarget.name}
    link={activeSocialTarget.link}
    {choices}
    pause={(active) => (socialOpen = active)}
    store
  />
  {#if haps}
    {#await import('./Haps.svelte') then Haps}
      <svelte:component this={Haps.default} play={playLocal} close={closeHaps} {linked} />
    {:catch}
      <p role="alert">Couldn’t load Haps. Refresh to try again.</p>
    {/await}
  {/if}
  {#if live}
    {#await import('./live/Directory.svelte') then Directory}
      <svelte:component this={Directory.default} close={() => (live = false)} />
    {:catch}
      <p role="alert">Couldn’t load live streams. Refresh to try again.</p>
    {/await}
  {/if}
  {#if openSessions}
    {#await import('./sandbox/OpenSessions.svelte') then OpenSessions}
      <svelte:component this={OpenSessions.default} close={() => (openSessions = false)} />
    {:catch}
      <p role="alert">Couldn’t load open sessions. Refresh to try again.</p>
    {/await}
  {/if}
</div>

<style>
  .games {
    --accent: #66c0f4;
    --green: #94ce3e;
    --play: linear-gradient(110deg, #76a927, #477f15);
    --soft: #a7bfd2;
    --panel: #152535;
    --control: #2a475e;
    min-height: 100svh;
    background:
      radial-gradient(ellipse 75% 570px at 48% 70px, #2d5776, transparent),
      linear-gradient(#1b354c, #1a2b3d 660px, #152333);
    color: #f3f7fb;
    font: 400 16px/1.35 -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif;
    color-scheme: dark;
    -webkit-font-smoothing: antialiased;
  }
  .games :global(*) {
    box-sizing: border-box;
  }
  .rail {
    width: min(1072px, calc(100% - 112px));
    margin: auto;
  }
  h1, h2, h3, p {
    margin: 0;
  }
  button, a, summary, .category, .search, .tools, nav, header .rail, .store-bar,
  .filter, .layout, .tabs, .flip, .meta, .taste-note, footer {
    display: flex;
    align-items: center;
  }
  button, a, summary {
    color: inherit;
    background: none;
    text-decoration: none;
    font: inherit;
    border: 0;
    padding: 0;
    gap: 8px;
    justify-content: center;
    cursor: pointer;
    transition: color 0.15s, background-color 0.15s;
  }
  .games :global(:is(button, a, summary):focus-visible), .category:focus-within {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  header {
    background: #171d25;
    box-shadow: 0 2px 6px #0002;
  }
  header .rail {
    min-height: 76px;
    gap: clamp(24px, 4vw, 56px);
  }
  h1 {
    font: 660 25px 'Outfit Variable', sans-serif;
    letter-spacing: -0.035em;
    white-space: nowrap;
  }
  .brand-link {
    gap: 10px;
  }
  nav {
    gap: clamp(18px, 2.2vw, 30px);
  }
  nav > :is(a, button), summary {
    position: relative;
    text-transform: uppercase;
    color: #d7dce2;
    font-size: 15px;
    font-weight: 650;
    letter-spacing: 0.025em;
    min-height: 44px;
    gap: 5px;
  }
  summary {
    list-style: none;
  }
  summary::-webkit-details-marker {
    display: none;
  }
  nav > button :global(svg) {
    color: #ff6d79;
  }
  nav > a[aria-current] {
    color: #4ab6ff;
  }
  nav > a[aria-current]::after {
    content: '';
    position: absolute;
    inset: auto 0 3px;
    height: 3px;
    background: currentColor;
  }
  nav :is(a, button, summary):hover, details[open] summary, footer > :hover {
    color: white;
  }
  details {
    position: relative;
  }
  .menu {
    position: absolute;
    z-index: 4;
    top: 100%;
    left: -12px;
    padding: 5px;
    background: #243444;
    box-shadow: 0 6px 20px #0008;
    width: max-content;
  }
  .menu button {
    justify-content: start;
    color: #d9e3eb;
    font-size: 15px;
    width: 100%;
    padding: 11px 16px;
    gap: 12px;
  }
  .menu button:hover, .tools > :hover, .tools .active {
    background: #3a566e;
    color: white;
  }
  .tools {
    margin-left: auto;
    gap: 5px;
    color: #c3ceda;
  }
  .tools > * {
    height: 35px;
    border-radius: 2px;
    background: #2a3440;
    padding: 0 12px;
    font-size: 14px;
    white-space: nowrap;
  }
  .tools .icon-btn, .tools .profile-btn {
    width: 36px;
    padding: 0;
    overflow: hidden;
  }
  .tools .sign-in-btn, .tools .profile-btn {
    margin-left: 8px;
  }
  .tools .sign-in-btn {
    background: #28465e;
    color: #b7dff8;
  }
  .tools .unread, .tools .profile-btn {
    box-shadow: 0 0 0 1px var(--accent);
  }
  .page {
    padding: 24px 0 36px;
  }
  .store-bar {
    background: linear-gradient(105deg, #387eab, #34649c 44%, #244781 78%, #1c3e78);
    box-shadow: 0 2px 6px #0005;
    min-height: 44px;
    padding: 0 5px 0 0;
    margin-bottom: 28px;
  }
  .store-bar > button, .category {
    position: relative;
    font-size: 14px;
    font-weight: 600;
    align-self: stretch;
    padding: 0 clamp(14px, 2vw, 24px);
    gap: 7px;
    white-space: nowrap;
  }
  .store-bar button[aria-pressed='true'], .category.active {
    background: #b2e3ff26;
    box-shadow: inset 0 -3px #8cd8ff;
  }
  .store-bar button:hover, .category:hover {
    background: #80cbff36;
  }
  .category select {
    position: absolute;
    inset: 0;
    width: 100%;
    opacity: 0;
    cursor: pointer;
    font: inherit;
  }
  .store-bar.library {
    background: none;
    box-shadow: none;
    padding: 0;
    gap: 15px;
  }
  .library h2 {
    font-size: 30px;
    font-weight: 500;
    margin-right: auto;
  }
  .library button {
    background: var(--control);
  }
  .search {
    margin-left: auto;
    padding: 0 10px 0 12px;
    width: clamp(210px, 25vw, 300px);
    height: 34px;
    border-radius: 2px;
    gap: 10px;
    background: #122940dc;
    color: #8ed4ff;
    box-shadow: 0 0 0 1px #0f233e80, inset 0 1px 3px #08162673;
  }
  .library .search {
    margin-left: 0;
    height: 42px;
  }
  .search:focus-within {
    outline: 1px solid var(--accent);
  }
  input[type='search'] {
    flex: 1;
    min-width: 0;
    border: none;
    background: none;
    outline: none;
    color: white;
    padding: 0;
    font: inherit;
    font-size: 14px;
  }
  input::placeholder {
    color: #b0c9df;
    font-style: italic;
  }
  kbd {
    color: var(--soft);
    font-size: 12px;
    border-radius: 2px;
    padding: 0 5px;
    border: 1px solid #ffffff36;
  }
  .catalog + .feature {
    margin-top: 30px;
  }
  .section-title {
    text-transform: uppercase;
    font-size: 14px;
    font-weight: 500;
    letter-spacing: 0.1em;
    margin-bottom: 10px;
  }
  .carousel {
    position: relative;
  }
  .arrow {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    height: 104px;
    width: 46px;
    background: linear-gradient(var(--direction), #06132397, transparent);
    color: #d5e7f2;
  }
  .prev {
    right: 100%;
    --direction: 90deg;
  }
  .next {
    left: 100%;
    --direction: -90deg;
  }
  .arrow:hover {
    background: linear-gradient(var(--direction), #70b1de77, transparent);
    color: white;
  }
  .flip {
    justify-content: center;
    margin: 1px auto 15px;
    flex-wrap: wrap;
  }
  .dot {
    height: 36px;
    padding: 0 3px;
  }
  .dot::after {
    content: '';
    width: 19px;
    height: 8px;
    border-radius: 2px;
    background: #a4c4db52;
  }
  .dot:hover::after, .dot[aria-pressed='true']::after {
    background: #c3e1f4;
  }
  .filter {
    gap: 16px;
    border-bottom: 1px solid #4a718c;
    margin-bottom: 10px;
  }
  .tabs {
    margin-right: auto;
  }
  .tabs button {
    color: #a7cbe4;
    height: 40px;
    padding: 0 18px;
    font-size: 15px;
    font-weight: 500;
    white-space: nowrap;
  }
  .tabs button:hover, .layout button:hover {
    background: #a2dcff16;
    color: white;
  }
  .tabs button[aria-pressed='true'] {
    color: white;
    background: #355873;
    box-shadow: inset 0 3px var(--accent);
  }
  .count {
    color: var(--soft);
    font-size: 13px;
  }
  .layout {
    gap: 2px;
  }
  .layout button {
    color: #91aac1;
    width: 34px;
    height: 32px;
    border-radius: 2px;
  }
  .layout button[aria-pressed='true'] {
    background: #41647f;
    color: white;
  }
  .taste-note {
    justify-content: space-between;
    font-size: 13px;
    color: var(--soft);
    margin-bottom: 10px;
    gap: 10px;
  }
  .taste-note button, .empty :is(a, button) {
    color: var(--accent);
    white-space: nowrap;
    padding: 6px 10px;
    background: #64bef315;
  }
  .grid {
    display: grid;
    gap: 6px;
    grid-template-columns: minmax(0, 1fr);
  }
  article {
    position: relative;
    --pub-ring: #132231;
    background: var(--pub-ring);
    transition: background-color 0.14s;
  }
  article:hover, article:focus-within {
    --pub-ring: #2b475e;
  }
  .tile {
    justify-content: start;
    gap: 20px;
    height: 100%;
    padding-right: 84px;
  }
  .cover {
    width: 188px;
    height: 92px;
    background: #101721;
    flex: none;
    overflow: hidden;
  }
  .cover.banner {
    --art-position: 100% center;
  }
  .info {
    min-width: 0;
    flex: 1;
  }
  h3, .info p {
    white-space: nowrap;
    text-overflow: ellipsis;
    overflow: hidden;
  }
  h3 {
    font-size: 19px;
    line-height: 1.25;
    font-weight: 550;
    color: #ecf5ff;
    margin-bottom: 4px;
  }
  .meta {
    font-size: 13px;
    color: #89c8ef;
    gap: 7px;
    flex-wrap: wrap;
  }
  .meta > span + span::before {
    content: '·';
    margin-right: 7px;
    color: #7799b6;
  }
  .meta .played {
    color: #a7d96f;
  }
  .info p {
    font-size: 14px;
    margin-top: 6px;
    color: var(--soft);
  }
  .by {
    display: flex;
    width: 14%;
    color: #c0cede;
    font-size: 14px;
  }
  .save {
    position: absolute;
    right: 14px;
    top: calc(50% - 22px);
    height: 44px;
    width: 44px;
    color: #9ab6cd;
    border-radius: 2px;
  }
  .save:hover {
    color: white;
    background: #ffffff10;
  }
  .save[aria-pressed='true'] {
    color: #ff829b;
  }
  .launch {
    position: absolute;
    top: calc(50% - 18px);
    right: 76px;
    height: 36px;
    padding: 0 18px;
    border-radius: 2px;
    color: white;
    background: var(--play);
    font-size: 15px;
    font-weight: 600;
    text-shadow: 0 1px 3px #1c390d99;
  }
  .launch:hover {
    filter: brightness(1.15);
  }
  .grid:not(.cards) .in-library .tile {
    padding-right: 196px;
  }
  .cards .in-library .by {
    width: calc(100% - 172px);
    min-height: 34px;
  }
  .cards .in-library .save {
    bottom: 10px;
  }
  .cards .launch {
    top: auto;
    bottom: 14px;
    right: 54px;
  }
  .grid.cards {
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 295px), 1fr));
    gap: 16px;
  }
  .cards .tile {
    flex-direction: column;
    gap: 10px;
    align-items: stretch;
    padding: 0 0 15px;
  }
  .cards .cover {
    width: 100%;
    height: auto;
    aspect-ratio: 1.94;
  }
  .cards .info {
    margin: 2px 15px 0;
  }
  .cards .by {
    margin-left: 15px;
    width: calc(100% - 80px);
  }
  .cards .save {
    top: auto;
    right: 4px;
    bottom: 4px;
  }
  .empty {
    grid-column: 1/-1;
    display: grid;
    justify-items: center;
    text-align: center;
    gap: 16px;
    padding: 64px 14px;
    color: var(--soft);
    background: #101e2b99;
  }
  footer {
    gap: 26px;
    margin-top: 24px;
    border-top: 1px solid #ffffff1f;
    color: var(--soft);
    font-size: 14px;
  }
  footer > * {
    min-height: 54px;
  }
  .build {
    margin-left: auto;
  }
  @media (max-width: 1050px) {
    .grid:not(.cards) .in-library .tile {
      padding-right: 160px;
    }
    .grid:not(.cards) .launch {
      right: 58px;
    }
    .rail {
      width: 92%;
    }
    .arrow {
      width: 4vw;
    }
    header .rail {
      gap: 24px;
    }
    nav {
      gap: 16px;
    }
    .tools button:not(.sign-in-btn) span {
      display: none;
    }
    .tools button:not(.sign-in-btn) {
      width: 36px;
      padding: 0;
    }
    .store-bar > button, .category {
      padding: 0 16px;
    }
    .tile {
      gap: 14px;
      padding-right: 60px;
    }
    .save {
      right: 7px;
    }
    .by {
      width: 17%;
    }
  }
  @media (max-width: 895px) {
    header .rail {
      gap: 18px;
    }
    h1 {
      font-size: 21px;
    }
    h1 img {
      width: 32px;
      height: 32px;
    }
    nav > :is(a, button), summary {
      font-size: 14px;
    }
    .tools .sign-in-btn span, .count, kbd {
      display: none;
    }
    .tools .sign-in-btn {
      margin: 0;
      width: 36px;
      padding: 0;
    }
    .cover {
      width: 148px;
      height: 84px;
    }
    .store-bar > button, .category {
      padding: 0 12px;
      font-size: 13px;
    }
    .tabs button {
      padding: 0 13px;
    }
    .meta, .info p, .by {
      font-size: 13px;
    }
  }
  @media (max-width: 740px) {
    .grid:not(.cards) .in-library .tile {
      padding-right: 60px;
    }
    .grid:not(.cards) .in-library .save {
      right: 8px;
      top: 0;
    }
    .grid:not(.cards) .launch {
      right: 8px;
      bottom: 8px;
      width: 44px;
      padding: 0;
      top: auto;
    }
    .grid:not(.cards) .launch span {
      display: none;
    }
    .page {
      padding-top: 16px;
    }
    header .rail {
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 0;
      padding-top: 8px;
    }
    nav {
      order: 3;
      width: 100%;
      justify-content: space-between;
      gap: 4px;
    }
    nav > :is(a, button), summary {
      min-height: 46px;
      font-size: 13px;
    }
    .menu {
      left: auto;
      right: 0;
    }
    .tools {
      gap: 4px;
    }
    .tools .icon-btn, .tools button:not(.sign-in-btn), .tools .sign-in-btn {
      width: 38px;
      height: 38px;
    }
    .store-bar {
      padding: 0;
      flex-wrap: wrap;
      margin-bottom: 20px;
    }
    .store-bar > button, .category {
      flex: 1;
      justify-content: center;
      padding: 0 6px;
      min-height: 40px;
      gap: 4px;
    }
    .store-bar.library {
      gap: 8px;
    }
    .library button {
      flex: none;
      padding: 0 12px;
    }
    .search, .library .search {
      width: 100%;
      height: 40px;
      margin: 0;
      background: #122335;
    }
    input[type='search'] {
      font-size: 16px;
    }
    .catalog + .feature {
    margin-top: 30px;
  }
  .section-title {
      font-size: 12px;
    }
    .arrow {
      width: 40px;
      height: 64px;
      top: 23vw;
    }
    .prev {
      left: 0;
    }
    .next {
      left: auto;
      right: 0;
    }
    .flip {
      margin-bottom: 6px;
    }
    .dot {
      padding: 0 5px;
    }
    .filter {
      gap: 4px;
    }
    .layout button {
      width: 32px;
      height: 36px;
    }
    .tabs button {
      padding: 0 9px;
      font-size: 14px;
    }
    .tile {
      padding-right: 50px;
      gap: 12px;
      display: grid;
      grid-template-columns: 30% minmax(0, 1fr);
      grid-template-rows: 1fr auto;
      row-gap: 6px;
    }
    .cover {
      width: 100%;
      height: 100%;
      min-height: 92px;
      grid-row: span 2;
      position: relative;
      overflow: hidden;
    }
    .cover.banner {
      --art-position: 84% center;
    }
    .grid:not(.cards) .cover :global(img) {
      position: absolute;
      inset: 0;
    }
    .by {
      width: 100%;
      padding-bottom: 9px;
    }
    .save {
      right: 2px;
    }
    h3 {
      font-size: 17px;
      margin: 9px 0 3px;
    }
    .meta {
      font-size: 12px;
      gap: 4px;
    }
    .meta > span + span::before {
      margin-right: 4px;
    }
    .info p {
      display: none;
    }
    .cards .tile {
      display: flex;
    }
    .cards .by {
      padding-bottom: 0;
    }
    footer {
      font-size: 13px;
      justify-content: space-between;
      gap: 4px;
      flex-wrap: wrap;
    }
    footer > * {
      gap: 4px;
    }
    .build {
      margin-left: 0;
    }
  }
  @media (max-width: 480px) {
    .cards .launch {
      padding: 0 12px;
    }
    .cards .in-library .by {
      width: calc(100% - 150px);
    }
    .rail {
      width: 94%;
    }
    .brand-link {
      gap: 6px;
    }
    .tabs button {
      padding: 0 7px;
      font-size: 13px;
    }
    .store-bar > button :global(svg), footer :global(svg) {
      display: none;
    }
    .store-bar > button, .category {
      padding: 0 5px;
      font-size: 12px;
    }
    .store-bar.library button {
      padding: 0 12px;
    }
    .tile {
      gap: 5px 10px;
      padding-right: 44px;
    }
  }
  @media (max-width: 383px) {
    h1 {
      font-size: 18px;
    }
    .tools .icon-btn, .tools button:not(.sign-in-btn), .tools .sign-in-btn {
      width: 33px;
      height: 34px;
    }
    nav > :is(a, button), summary {
      font-size: 12px;
    }
    .tabs button {
      padding: 0 5px;
      font-size: 12px;
    }
    .layout button {
      width: 29px;
    }
    .store-bar > button, .category, footer {
      font-size: 11px;
      padding: 0 3px;
    }
    .store-bar:not(.library) > button, .category {
      flex: auto;
    }
    .meta {
      font-size: 11px;
    }
  }
  .store-dialogs :global(dialog) {
    --green: #66c0f4;
    --muted: #acc3d7;
    box-sizing: border-box;
    background: linear-gradient(140deg, #21384c, #142433);
    border: 1px solid #496780;
    border-top: 3px solid #66c0f4;
    border-radius: 3px;
    box-shadow: 0 8px 36px #0009;
    font: 400 16px/1.4 -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif;
  }
  .store-dialogs :global(dialog :is(button, input, select, .row, .log, .result, .account-action-button)) {
    border-radius: 3px;
  }
  .store-dialogs :global(dialog button[aria-pressed='true']) {
    background: #66c0f41a;
    color: #85d0ff;
  }
  .store-dialogs :global(dialog select) {
    background: #152535;
    max-width: 55%;
  }
  @media (max-height: 800px) and (min-width: 741px) {
    header .rail {
      min-height: 66px;
    }
    .page {
      padding-top: 16px;
    }
    .store-bar {
      margin-bottom: 20px;
    }
    .flip {
      margin-bottom: 6px;
    }
  }
</style>
