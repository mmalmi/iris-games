<script lang="ts">
  import { onMount, type Component } from 'svelte'
  import Avatar from '@iris/svelte-ui/Avatar.svelte'
  import ProxyImg from '@iris/svelte-ui/ProxyImg.svelte'
  import { DEFAULT_IMGPROXY_SETTINGS } from '@iris/svelte-ui/imgproxy'
  import Icon from './Icon.svelte'
  import SwipeCarousel from './SwipeCarousel.svelte'
  import OpenSessions from './sandbox/OpenSessions.svelte'
  import SessionCount from './sandbox/SessionCount.svelte'
  import RecentlyPlayed from './RecentlyPlayed.svelte'
  import Community from './Community.svelte'
  import Publisher from './Publisher.svelte'
  import type { Account } from './accounts'
  import { friendChatStore } from './friend-chat'
  import { registerDmFocusHandler } from './notifications'
  import { setRelationsViewer, userRelations } from './user-relations'
  import { publisherLabel } from './profile-name'
  import {
    ensureBackgroundGraphSync,
    ensureGraph,
    fetchPublisherContext,
    hydrateCached,
    isStoreAuthorAllowed,
    canDiscoverByLike,
    isDiscoveryLiker,
    publisherDirectory,
    readSavedSelection,
    readSavedViewer,
    relationshipFor,
    setViewer,
    watchPublishers,
  } from './publisher-directory'
  import {
    discoverGames,
    discoverLikedGames,
    isListingImage,
    listingImageSource,
    mergeListings,
    readCachedListings,
    removeCachedListing,
    subscribePeerGames,
    writeCachedListings,
    type Listing,
  } from './haps'
  import { hapsFileLimit } from './haps-files'
  import { p2pActivity } from './p2p-policy'
  import {
    parseAddress,
    parseHashRoute,
    parseListingAddress,
    parsePathRoute,
    parseProfileAddress,
    settingsHash,
    type ListingAddress,
  } from './haps-address'
  import { searchAddress } from './search-address'
  import { NATIVE_ANDROID_APP_URL, NATIVE_DESKTOP_APP_URL } from './site-links'
  import { isCreatePath } from './router'
  import {
    STORE_SORT_OPTIONS,
    coverStyle,
    mergeStoreGames,
    parseStoreSort,
    selectFeaturedGames,
    sortStoreGames,
    type StoreGame,
    type StoreSort,
  } from './store-catalog'
  import { formatPlaytime } from './playtime'
  import {
    gamePersonal,
    noteGameAction,
    noteGameSearch,
    syncGamePersonal,
  } from './game-linear-store'
  import { discoverLikedTargets, gameLikes, watchGameLikes } from './game-likes'
  import { canShortcut } from './shortcuts'
  import { pushHistoryEntry } from './nav-scroll'
  import type { Launch } from './game-import'
  import { shelf } from './shelf'
  import {
    createRoute,
    gameLibrary,
    hasCreateLink,
    hasInvalidHashLink,
    hasListingLink,
    hasPackageLink,
    hasProfileLink,
    hasSettingsLink,
    listingHref,
    onGames,
    playHref,
    profileHref,
    settingsRoute,
  } from './entries'
  import {
    NOINDEX_ROBOTS,
    STORE_DESCRIPTION,
    STORE_META,
    STORE_TITLE,
    STORE_URL,
    applyPageMeta,
  } from './seo'

  export let playLocal: Launch
  export let openRoute: (href: string, options?: { replace?: boolean }) => void
  export let resumeGame:
    | ((match: {
        author: string
        packageName: string
        nhash?: string
        hash?: string
        releaseId?: string
        payload?: string
      }) => boolean)
    | undefined = undefined
  export let routeTick = 0
  export let hidden = false
  export let hasBackgroundGame = false
  export let latestListing: Listing | null = null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export let initialSubView: { view: 'create' | 'settings' | 'listing' | 'profile'; component: Component<any> } | null = null
  let lastRouteTick = routeTick
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let createComponent: Component<any> | null = initialSubView?.view === 'create' ? initialSubView.component : null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let settingsComponent: Component<any> | null = initialSubView?.view === 'settings' ? initialSubView.component : null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let listingComponent: Component<any> | null = initialSubView?.view === 'listing' ? initialSubView.component : null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let profileComponent: Component<any> | null = initialSubView?.view === 'profile' ? initialSubView.component : null
  let createLoadError = false
  let settingsLoadError = false
  let listingLoadError = false
  let profileLoadError = false

  function ensureSubViewLoaded(target: StoreView) {
    if (target === 'create' && !createComponent) {
      createLoadError = false
      void import('./CreateGame.svelte')
        .then((m) => (createComponent = m.default))
        .catch(() => (createLoadError = true))
    } else if (target === 'settings' && !settingsComponent) {
      settingsLoadError = false
      void import('./Settings.svelte')
        .then((m) => (settingsComponent = m.default))
        .catch(() => (settingsLoadError = true))
    } else if (target === 'listing' && !listingComponent) {
      listingLoadError = false
      void import('./GameListing.svelte')
        .then((m) => (listingComponent = m.default))
        .catch(() => (listingLoadError = true))
    } else if (target === 'profile' && !profileComponent) {
      profileLoadError = false
      void import('./ProfilePage.svelte')
        .then((m) => (profileComponent = m.default))
        .catch(() => (profileLoadError = true))
    }
  }
  type StoreView = 'store' | 'profile' | 'listing' | 'settings' | 'create' | 'invalid'
  function tryParseListing(search: string, hash: string, pathname = ''): ListingAddress | null {
    try {
      return parseListingAddress(search, hash, pathname)
    } catch {
      return null
    }
  }
  function tryParseProfile(hash: string, pathname = ''): string | null {
    try {
      return parseProfileAddress(hash, pathname).author
    } catch {
      return null
    }
  }
  function currentHashBasePath(): string {
    return isCreatePath(location.pathname) || parsePathRoute(location.pathname) !== null ? '/' : location.pathname
  }
  let linked = hasPackageLink()
  let linkedKey = linked ? location.pathname + location.search + location.hash : ''
  let pendingPlayListing: Listing | undefined = undefined
  let view: StoreView = hasSettingsLink()
    ? 'settings'
    : hasProfileLink()
      ? 'profile'
      : hasListingLink()
        ? 'listing'
        : hasCreateLink()
          ? 'create'
          : hasInvalidHashLink()
            ? 'invalid'
            : 'store'
  let listingAddress: ListingAddress | null =
    view === 'listing' ? tryParseListing(location.search, location.hash, location.pathname) : null
  let profileAuthor: string | null = view === 'profile' ? tryParseProfile(location.hash, location.pathname) : null
  let inviteOverride: { name: string; link: string } | undefined = undefined

  function syncRouteFromLocation() {
    social?.close()
    openSessions?.hide?.()
    live = false
    linked = hasPackageLink()
    linkedKey = linked ? location.pathname + location.search + location.hash : ''
    if (linked) {
      view = 'store'
      listingAddress = null
      profileAuthor = null
      return
    }
    pendingPlayListing = undefined
    if (hasSettingsLink()) {
      view = 'settings'
      listingAddress = null
      profileAuthor = null
    } else if (hasProfileLink()) {
      view = 'profile'
      listingAddress = null
      profileAuthor = tryParseProfile(location.hash, location.pathname)
    } else if (hasListingLink()) {
      view = 'listing'
      listingAddress = tryParseListing(location.search, location.hash, location.pathname)
      profileAuthor = null
    } else if (hasCreateLink()) {
      view = 'create'
      listingAddress = null
      profileAuthor = null
    } else if (hasInvalidHashLink()) {
      view = 'invalid'
      listingAddress = null
      profileAuthor = null
    } else {
      view = 'store'
      listingAddress = null
      profileAuthor = null
      ensureCatalogStarted()
    }
  }

  function pushNavHistory(url: string) {
    pushHistoryEntry(url, undefined, !hidden)
  }
  $: if (hidden) {
    social?.close()
  }
  $: if (!hidden && view === 'store') {
    applyPageMeta(STORE_META)
  } else if (!hidden && view === 'invalid') {
    applyPageMeta({
      canonical: STORE_URL,
      description: STORE_DESCRIPTION,
      robots: NOINDEX_ROBOTS,
      ogTitle: 'Page not found · Iris Games',
      ogDescription: STORE_DESCRIPTION,
      ogUrl: STORE_URL,
    })
  }
  $: ensureSubViewLoaded(view)
  $: if (routeTick !== lastRouteTick) {
    lastRouteTick = routeTick
    syncRouteFromLocation()
  }

  function closeHaps() {
    pendingPlayListing = undefined
    if (linked) {
      linked = false
      linkedKey = ''
      openRoute(gameLibrary, { replace: true })
      return
    }
    ensureCatalogStarted()
  }
  function openStore() {
    inviteOverride = undefined
    view = 'store'
    listingAddress = null
    profileAuthor = null
    if (
      hasListingLink() ||
      hasProfileLink() ||
      hasSettingsLink() ||
      hasCreateLink() ||
      hasInvalidHashLink() ||
      linked ||
      location.hash.startsWith('#/')
    ) {
      pushNavHistory(gameLibrary)
      linked = false
      linkedKey = ''
    }
    ensureCatalogStarted()
    window.scrollTo(0, 0)
  }
  function openCreate() {
    inviteOverride = undefined
    view = 'create'
    listingAddress = null
    profileAuthor = null
    if (!hasCreateLink() || location.search || location.hash) pushNavHistory(createRoute)
    window.scrollTo(0, 0)
  }
  function openSettings() {
    inviteOverride = undefined
    view = 'settings'
    listingAddress = null
    profileAuthor = null
    const nextUrl = currentHashBasePath() + settingsHash
    if (location.pathname + location.search + location.hash !== nextUrl) {
      pushNavHistory(nextUrl)
    }
    window.scrollTo(0, 0)
  }
  function openProfileByAddress(author: string) {
    inviteOverride = undefined
    let nextUrl = ''
    try {
      const target = profileHref({ author })
      nextUrl = target.startsWith('/') ? target : currentHashBasePath() + target.slice(2)
    } catch {
      return
    }
    profileAuthor = author
    listingAddress = null
    view = 'profile'
    if (location.pathname + location.search + location.hash !== nextUrl) {
      pushNavHistory(nextUrl)
    }
    window.scrollTo(0, 0)
  }
  function openListingByAddress(author: string, packageName: string) {
    inviteOverride = undefined
    const target: ListingAddress = { author, name: packageName }
    let nextUrl = ''
    try {
      const href = listingHref(target)
      nextUrl = href.startsWith('/') ? href : currentHashBasePath() + href.slice(2)
    } catch {
      return
    }
    listingAddress = target
    profileAuthor = null
    view = 'listing'
    if (location.pathname + location.search + location.hash !== nextUrl) {
      pushNavHistory(nextUrl)
    }
    window.scrollTo(0, 0)
  }
  function openListingGame(game: StoreGame) {
    noteGameAction(activeViewer, game, 'open')
    openListingByAddress(game.author, game.packageName)
  }
  function handleStoreLink(e: MouseEvent) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
    e.preventDefault()
    openStore()
  }
  function handleCreateLink(e: MouseEvent) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
    e.preventDefault()
    openCreate()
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
  let failedCovers = new Set<string>()
  function markCoverFailed(url: string) {
    if (failedCovers.has(url)) return
    failedCovers = new Set([...failedCovers, url])
  }
  const bundledGames: StoreGame[] = []
  let discovered: Listing[] = readCachedListings()
  // Keep recommendations out of the publisher-based session cache.
  let recommended: Listing[] = []
  const initialHadCache = discovered.length > 0
  let discovering = false
  let catalogSynced = false
  let social: Community,
    search: HTMLInputElement,
    account: Account | undefined = undefined,
    hadAccount = false
  const initialViewer = readSavedViewer()
  let pendingAccount: { pubkey: string; name?: string } | null = onGames ? readSavedSelection() : null
  if (initialViewer) {
    setViewer(initialViewer)
    setRelationsViewer(initialViewer)
  }
  let fetchedAccountPubkey = ''
  $: if (account) {
    pendingAccount = null
    hadAccount = true
    setViewer(account.pubkey)
    setRelationsViewer(account.pubkey)
    watchPublishers([account.pubkey])
    if (fetchedAccountPubkey !== account.pubkey) {
      fetchedAccountPubkey = account.pubkey
      void fetchPublisherContext([account.pubkey], AbortSignal.timeout(8000)).catch(() => {})
    }
  } else if (hadAccount) {
    hadAccount = false
    fetchedAccountPubkey = ''
    setViewer(null)
    setRelationsViewer(null)
  }
  watchPublishers([
    ...new Set([
      ...bundledGames.map((g) => g.author),
      ...discovered.map((g) => g.author),
      ...(initialViewer ? [initialViewer] : []),
    ]),
  ])
  const inFlightCatalogAuthors = new Set<string>()
  function requestCatalogProfiles(authors: readonly string[], signal?: AbortSignal) {
    if (!authors.length || !signal || signal.aborted) return
    const pending = authors.filter((author) => !inFlightCatalogAuthors.has(author))
    if (!pending.length) return
    for (const author of pending) inFlightCatalogAuthors.add(author)
    void fetchPublisherContext(pending, signal, { includeViewerLists: false })
      .catch(() => {})
      .finally(() => {
        for (const author of pending) inFlightCatalogAuthors.delete(author)
      })
  }
  function pruneDisallowedListings() {
    const allowed = discovered.filter((item) => isStoreAuthorAllowed(item.author))
    if (allowed.length !== discovered.length) {
      discovered = allowed
      writeCachedListings(allowed)
    }
  }
  function mergeDiscoveredListings(incoming: Listing[], signal?: AbortSignal) {
    const allowed = incoming.filter((item) => isStoreAuthorAllowed(item.author))
    if (!allowed.length) return
    const { listings: merged, changed } = mergeListings(discovered, allowed)
    if (changed) {
      discovered = merged
      writeCachedListings(merged)
    }
    const authors = [...new Set(discovered.map((item) => item.author))]
    watchPublishers(authors)
    void ensureGraph()
    if (changed) requestCatalogProfiles(authors, signal)
  }
  function removeDiscoveredListing(author: string, name: string) {
    const next = discovered.filter((item) => !(item.author === author && item.name === name))
    if (next.length !== discovered.length) {
      discovered = next
      writeCachedListings(next)
    }
    recommended = recommended.filter(item => item.author !== author || item.name !== name)
    removeCachedListing(author, name)
  }
  $: if (latestListing) {
    mergeDiscoveredListings([latestListing], catalogAbort?.signal)
  }
  async function refreshRecommendations(signal: AbortSignal) {
    const targets = await discoverLikedTargets(signal)
    const listings = await discoverLikedGames(signal, targets)
    if (signal.aborted) return
    recommended = listings
    const authors = [...new Set(listings.map(item => item.author))]
    if (authors.length) {
      watchPublishers(authors)
      requestCatalogProfiles(authors, signal)
    }
  }
  let refreshAbort: AbortController | undefined
  async function refreshCatalog(signal: AbortSignal, forceNetwork = false) {
    refreshAbort?.abort()
    const run = new AbortController()
    refreshAbort = run
    const combined = AbortSignal.any([signal, run.signal])
    discovering = true
    const recommendations = refreshRecommendations(combined).catch(() => {
      /* Likes are optional. Keep the ordinary catalog available. */
    })
    try {
      const found = await discoverGames(combined, undefined, {
        allowAuthor: isStoreAuthorAllowed,
        ...(forceNetwork ? { cache: 'network-only' as const } : {}),
      })
      if (combined.aborted) return
      catalogSynced = true
      if (found.length) {
        mergeDiscoveredListings(found, signal)
      }
    } catch {
      if (!combined.aborted) catalogSynced = true
      /* Offline or relays unavailable; keep featured and cached listings. */
    } finally {
      if (discovered.length && !combined.aborted) discovering = false
      await recommendations
      if (refreshAbort === run) {
        refreshAbort = undefined
        if (!signal.aborted) discovering = false
      }
    }
  }
  let catalogAbort: AbortController | undefined
  let peerGamesSub: { close: () => void } | undefined
  let catalogStarted = false
  let catalogGraphReady = false
  let lastCatalogGraphVersion = -1
  let lastCatalogViewer: string | null = null
  function ensureCatalogStarted() {
    if (catalogStarted || linked) return
    catalogStarted = true
    discovering = true
    catalogAbort = new AbortController()
    const signal = catalogAbort.signal
    void (async () => {
      await hydrateCached()
      if (signal.aborted) return
      await ensureGraph()
      if (signal.aborted) return
      pruneDisallowedListings()
      const cachedAuthors = [...new Set(discovered.map((item) => item.author))]
      if (cachedAuthors.length) {
        watchPublishers(cachedAuthors)
        requestCatalogProfiles(cachedAuthors, signal)
      }
      void fetchPublisherContext(initialViewer ? [initialViewer] : [], signal).catch(() => {})
      ensureBackgroundGraphSync()
      lastCatalogGraphVersion = $publisherDirectory.graphVersion
      lastCatalogViewer = $publisherDirectory.viewer
      catalogGraphReady = true
      void refreshCatalog(signal)
      peerGamesSub = subscribePeerGames(
        (incoming) => {
          if (catalogAbort && !catalogAbort.signal.aborted) {
            mergeDiscoveredListings(incoming, catalogAbort.signal)
          }
        },
        { allowAuthor: isStoreAuthorAllowed },
      )
    })()
    if ($gamePersonal.settings.p2pSharing) {
      void import('./p2p-mesh').then(({ ensureP2PMesh }) => ensureP2PMesh()).catch(() => {})
    }
  }
  let pendingCatalogGraphRefresh = false
  $: if (
    catalogGraphReady &&
    !linked &&
    catalogAbort &&
    !catalogAbort.signal.aborted &&
    ($publisherDirectory.graphVersion !== lastCatalogGraphVersion ||
      $publisherDirectory.viewer !== lastCatalogViewer)
  ) {
    lastCatalogGraphVersion = $publisherDirectory.graphVersion
    lastCatalogViewer = $publisherDirectory.viewer
    pruneDisallowedListings()
    if (hidden) {
      pendingCatalogGraphRefresh = true
    } else {
      pendingCatalogGraphRefresh = false
      void refreshCatalog(catalogAbort.signal, true)
    }
  }
  $: if (
    !hidden &&
    pendingCatalogGraphRefresh &&
    catalogGraphReady &&
    !linked &&
    catalogAbort &&
    !catalogAbort.signal.aborted
  ) {
    pendingCatalogGraphRefresh = false
    void refreshCatalog(catalogAbort.signal, true)
  }
  $: {
    p2pActivity.setEnabled($gamePersonal.settings.p2pSharing)
    if (catalogStarted && $gamePersonal.settings.p2pSharing) {
      void import('./p2p-mesh').then(({ ensureP2PMesh }) => ensureP2PMesh()).catch(() => {})
    }
  }
  let presenceActive = false
  function syncStorePresence(
    _status: 'online' | 'invisible',
    _showPlaying: boolean,
    currentAccount: Account | undefined,
    backgroundGame: boolean,
  ) {
    if (!currentAccount) {
      if (presenceActive) {
        presenceActive = false
        void import('./friend-chat').then(({ stopFriendChat }) => stopFriendChat()).catch(() => {})
      }
      return
    }
    if (backgroundGame) {
      void import('./friend-chat').then(({ syncFriendChatPresence }) => syncFriendChatPresence()).catch(() => {})
      return
    }
    presenceActive = true
    void import('./friend-chat')
      .then(({ startFriendChat, syncFriendChatPresence }) => {
        if (!account || hasBackgroundGame) return
        void startFriendChat(account.pubkey, () => null)
        syncFriendChatPresence()
      })
      .catch(() => {})
  }
  $: friendBadge = $friendChatStore.totalUnread + $friendChatStore.incomingRequests.length
  $: syncStorePresence(
    $gamePersonal.settings.presenceStatus,
    $gamePersonal.settings.showPlaying,
    account,
    hasBackgroundGame,
  )
  onMount(() => {
    const mountAbort = new AbortController()
    const unregisterDm = registerDmFocusHandler((pubkey) => {
      openSessions?.hide?.()
      live = false
      social?.openDirectMessage(pubkey, true)
    })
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
          .finally(() => {
            if (!mountAbort.signal.aborted) pendingAccount = null
          })
      } else {
        pendingAccount = null
      }
    } catch {
      pendingAccount = null
      /* Guest browsing stays available. */
    }
    if (!linked && view === 'store') {
      ensureCatalogStarted()
    }
    const onReturn = () => {
      if (hidden) return
      syncGamePersonal(activeViewer, allGames, (author) => relationshipFor($publisherDirectory, author))
    }
    window.addEventListener('focus', onReturn)
    window.addEventListener('pageshow', onReturn)
    return () => {
      mountAbort.abort()
      refreshAbort?.abort()
      catalogAbort?.abort()
      peerGamesSub?.close()
      peerGamesSub = undefined
      stopWatchingGameLikes?.()
      stopWatchingGameLikes = undefined
      watchedLikesKey = ''
      if (presenceActive && !hasBackgroundGame) {
        presenceActive = false
        void import('./friend-chat').then(({ stopFriendChat }) => stopFriendChat()).catch(() => {})
      }
      unregisterDm()
      window.removeEventListener('focus', onReturn)
      window.removeEventListener('pageshow', onReturn)
    }
  })
  let selectedHeroKey = ''
  let query = ''
  let savedOnly = false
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
  function normalizeSavedUrl(raw: unknown): string | null {
    if (typeof raw !== 'string') return null
    if (raw.startsWith('/npub1')) {
      const parsed = parsePathRoute(raw)
      if (parsed?.kind === 'play') return playHref(parsed)
      return null
    }
    if (raw.startsWith('./#/') || raw.startsWith('#/')) {
      const parsed = parseHashRoute(raw.startsWith('./') ? raw.slice(2) : raw)
      if (parsed?.kind === 'play') return playHref(parsed)
      return null
    }
    if (raw.startsWith('./?game=') || raw.startsWith('?game=')) {
      const q = raw.startsWith('./') ? raw.slice(2) : raw
      try {
        return playHref(parseAddress(q))
      } catch {
        return null
      }
    }
    return null
  }
  let saved: string[] = []
  try {
    const list: unknown = JSON.parse(localStorage.getItem(savedKey) || '[]')
    if (Array.isArray(list)) {
      saved = [...new Set(list.map(normalizeSavedUrl).filter((v): v is string => Boolean(v)))]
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
  $: visibleDiscovered = (
    void $publisherDirectory.graphVersion,
    void $publisherDirectory.viewer,
    discovered.filter((item) => isStoreAuthorAllowed(item.author)).concat(
      recommended.filter(item => canDiscoverByLike(item.author) &&
        $gameLikes.byKey.get(item.author + '/' + item.name)?.likers.some(isDiscoveryLiker)),
    )
  )
  $: allGames = mergeStoreGames(bundledGames, visibleDiscovered, shelf.author, (author) =>
    relationshipFor($publisherDirectory, author),
  )
  $: if (!hidden) {
    void hasBackgroundGame
    syncGamePersonal(activeViewer, allGames, (author) => relationshipFor($publisherDirectory, author))
  }
  $: activeListingGame = listingAddress
    ? allGames.find((g) => g.author === listingAddress!.author && g.packageName === listingAddress!.name)
    : undefined
  $: baseChoices = allGames.map((g) => ({ name: g.name, link: new URL(g.url, location.href).href }))
  $: choices =
    inviteOverride && !baseChoices.some((c) => c.link === inviteOverride!.link)
      ? [inviteOverride, ...baseChoices]
      : baseChoices
  $: ranking = {
    shelfAuthor: shelf.author,
    relationship: (author: string) => relationshipFor($publisherDirectory, author),
    likesFor: (key: string) => $gameLikes.byKey.get(key)?.weightedCount ?? 0,
  }
  $: hotGames = sortStoreGames(allGames, { ...ranking, sort: 'hot' })
  $: heroGames = selectFeaturedGames(hotGames)
  $: heroIndex = Math.max(0, heroGames.findIndex((g) => g.key === selectedHeroKey))
  $: hero = heroGames[heroIndex] ?? allGames[0]
  $: activeSocialTarget =
    inviteOverride ??
    (view === 'listing' && activeListingGame
      ? { name: activeListingGame.name, link: new URL(activeListingGame.url, location.href).href }
      : hero
        ? { name: hero.name, link: new URL(hero.url, location.href).href }
        : { name: 'Iris Games', link: new URL(gameLibrary, location.href).href })
  let stopWatchingGameLikes: (() => void) | undefined
  let watchedLikesKey = ''
  $: if (!hidden && allGames.length) {
    const nextKey = allGames
      .map((g) => g.key)
      .sort()
      .join(',')
    if (nextKey !== watchedLikesKey) {
      watchedLikesKey = nextKey
      stopWatchingGameLikes?.()
      stopWatchingGameLikes = watchGameLikes(allGames)
    }
  } else if (stopWatchingGameLikes) {
    stopWatchingGameLikes()
    stopWatchingGameLikes = undefined
    watchedLikesKey = ''
  }
  $: sortedGames = sort === 'hot' && !query.trim()
    ? hotGames
    : sortStoreGames(allGames, {
        ...ranking,
        sort,
        playtimeFor: (key) => $gamePersonal.history[key],
        personalScoreFor: (key) => $gamePersonal.scores.get(key),
        query,
      })
  $: filtered = sortedGames.filter(
    (g) =>
      (!savedOnly || saved.includes(g.url)) &&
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
    if (hidden || view !== 'store' || !search || !canShortcut(e) || e.key !== '/') return
    e.preventDefault()
    search.focus()
  }
  let picker: HTMLInputElement
  let message = ''
  let opening = false
  let live = false
  let openSessions: OpenSessions
  let sessionCount = 0
  $: browsing = view === 'store' && !linked
  let socialOpen = false
  async function select() {
    const files = picker.files
    if (!files?.length || opening) return
    if (files.length > hapsFileLimit) {
      message = 'Choose a single exported game folder.'
      picker.value = ''
      return
    }
    opening = true
    message = ''
    try {
      await playLocal(Array.from(files))
    } catch {
      message = 'Choose a game export or a Haps catalog with one game release.'
    } finally {
      opening = false
      picker.value = ''
    }
  }
</script>

{#snippet cover(game: StoreGame)}
  {#if game.cover && !failedCovers.has(game.cover)}
    {#if isListingImage(game.cover)}
      <span class="cover-slot">
        <ProxyImg
          src={listingImageSource(game.cover)}
          alt=""
          ariaHidden={true}
          width={120}
          height={140}
          square={true}
          {imgProxy}
          loadOriginalIfProxyFails={false}
          class="cover-img"
          onError={() => markCoverFailed(game.cover!)}
        />
      </span>
    {:else}
      <img alt="" src={game.cover} width="120" height="140" />
    {/if}
  {:else}
    {@const art = coverStyle(game.key)}
    <span
      class="cover-art"
      aria-hidden="true"
      style="background: linear-gradient(145deg, {art.from}, {art.to})"
    >
      <svg viewBox="0 0 64 64" width="44" height="44" fill="none">
        <path
          d="M32 8 54 20v24L32 56 10 44V20L32 8Z"
          stroke={art.accent}
          stroke-width="2.5"
          fill="rgba(255,255,255,0.06)"
        />
        <path d="M10 20 32 32l22-12M32 32v24" stroke={art.accent} stroke-width="2" opacity="0.65" />
      </svg>
      <span style="color: {art.accent}">{art.initials}</span>
    </span>
  {/if}
{/snippet}

<svelte:head>
  {#if !hidden}
    {#if view === 'store'}
      <title>{STORE_TITLE}</title>
    {:else if view === 'invalid'}
      <title>Page not found · Iris Games</title>
    {/if}
  {/if}
</svelte:head>

<svelte:window onkeydown={shortcut} />
<main class="store-root" inert={socialOpen} aria-hidden={socialOpen ? 'true' : undefined}>
  <header>
    <div class="rail">
      {#if view === 'store'}
        <h1 class="brand">
          <a class="brand-link" href={gameLibrary} onclick={handleStoreLink}
            ><img alt="" src="/games.svg" width="38" height="38" />Iris Games</a
          >
        </h1>
      {:else}
        <div class="brand" role="heading" aria-level="2">
          <a class="brand-link" href={gameLibrary} onclick={handleStoreLink}
            ><img alt="" src="/games.svg" width="38" height="38" />Iris Games</a
          >
        </div>
      {/if}
      <nav>
        <a aria-current={view === 'store' ? 'page' : undefined} href={gameLibrary} onclick={handleStoreLink}
          >Store</a
        >
        {#if !linked}
          <button
            class="sessions"
            aria-haspopup="dialog"
            onclick={() => openSessions.show()}
          >
            Open sessions
            <SessionCount count={sessionCount} floating />
          </button>
        {/if}
        <button class="live" aria-label="Live streams" onclick={() => (live = true)}
          ><Icon name="live" size={18} />Live</button
        >
        <a
          class="add"
          aria-current={view === 'create' ? 'page' : undefined}
          href={createRoute}
          onclick={handleCreateLink}><Icon name="plus" size={17} />Add game</a
        >
      </nav>
      <div class="tools">
        <button
          class="friends-btn"
          class:unread={friendBadge > 0}
          title="Friends (P)"
          aria-label="Friends"
          aria-keyshortcuts="P"
          onclick={() => social.show('friends')}
        >
          <Icon name="friends" /><span class="btn-label">Friends</span>
          {#if friendBadge > 0}
            <span class="unread-badge" aria-hidden="true">{friendBadge}</span>
          {/if}
        </button>
        <a
          class="icon-btn"
          class:active={view === 'settings'}
          title="Settings"
          aria-label="Settings"
          aria-current={view === 'settings' ? 'page' : undefined}
          href={settingsRoute}
          onclick={handleSettingsLink}><Icon name="settings" size={19} /></a
        >
        {#if account || pendingAccount}
          {@const headerAccount = account ?? pendingAccount!}
          {@const myProfile = $publisherDirectory.profiles.get(headerAccount.pubkey) ?? null}
          {@const myName = publisherLabel(headerAccount.pubkey, myProfile, headerAccount.name || 'Your profile')}
          <button
            class="profile-btn"
            title={`${myName} · switch profiles`}
            aria-label={account ? 'Your profile' : 'Profile'}
            onclick={() => social.show('login')}
          >
            <Avatar
              pubkey={headerAccount.pubkey}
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
  <div class="rail page">
    {#if !hidden && view === 'settings'}
      {#if settingsComponent}
        <svelte:component
          this={settingsComponent}
          viewer={activeViewer}
          {sort}
          catalogGames={allGames}
          onSortChange={setSort}
          onOpenStore={openStore}
          onOpenListing={openListingByAddress}
          onOpenProfile={openProfileByAddress}
          onSignIn={() => social.show('login')}
        />
      {:else if settingsLoadError}
        <p role="alert">Couldn’t load Settings. Refresh to try again.</p>
      {:else}
        <div class="view-loading" aria-busy="true"></div>
      {/if}
    {:else if !hidden && view === 'create'}
      {#if createComponent}
        <svelte:component
          this={createComponent}
          {account}
          {opening}
          error={message}
          onOpenFolder={() => picker.click()}
        />
      {:else if createLoadError}
        <p role="alert">Couldn’t load the Add game guide. Refresh to try again.</p>
      {:else}
        <div class="view-loading" aria-busy="true"></div>
      {/if}
    {:else if !hidden && view === 'profile'}
      {#if profileComponent}
        <svelte:component
          this={profileComponent}
          pubkey={profileAuthor}
          viewer={activeViewer}
          catalogGames={allGames}
          {saved}
          onOpenStore={openStore}
          onOpenListing={openListingByAddress}
          onToggleSave={toggle}
          onSignIn={() => social.show('login')}
          onMessage={(pk: string) => social.openDirectMessage(pk)}
        />
      {:else if profileLoadError}
        <p role="alert">Couldn’t load this profile. Refresh to try again.</p>
      {:else}
        <div class="view-loading" aria-busy="true"></div>
      {/if}
    {:else if !hidden && view === 'listing'}
      {#if listingComponent}
        <svelte:component
          this={listingComponent}
          address={listingAddress}
          game={activeListingGame}
          viewer={activeViewer}
          viewerName={account?.name ?? pendingAccount?.name ?? ''}
          {saved}
          play={playLocal}
          onResumeGame={resumeGame}
          onOpenStore={openStore}
          onOpenSettings={openSettings}
          onToggleSave={toggle}
          onInvite={inviteForGame}
          onOpenProfile={(pk: string) => openProfileByAddress(pk)}
          onSignIn={() => social.show('login')}
          onListingUpdate={(listing: Listing) => mergeDiscoveredListings([listing], catalogAbort?.signal)}
          onListingRemove={removeDiscoveredListing}
        />
      {:else if listingLoadError}
        <p role="alert">Couldn’t load this game listing. Refresh to try again.</p>
      {:else}
        <div class="view-loading" aria-busy="true"></div>
      {/if}
    {:else if !hidden && view === 'invalid'}
      <section class="invalid-card">
        <h1>Page not found</h1>
        <p role="status">This Iris Games link isn’t valid.</p>
        <a class="primary" href={gameLibrary} onclick={handleStoreLink}>Back to Store</a>
      </section>
    {/if}
    <div
      class="store-view"
      hidden={view !== 'store'}
      inert={view !== 'store' ? true : undefined}
      aria-hidden={view !== 'store' ? 'true' : undefined}
    >
    {#if heroGames.length}
    <section class="hero" aria-label="Featured games" aria-roledescription="carousel">
      <SwipeCarousel
        items={heroGames}
        index={heroIndex}
        keyOf={(g) => g.key}
        testId="featured-carousel"
        class="hero-carousel"
        slideClass="hero-slide"
        keyboardNav
        onIndexChange={(next) => (selectedHeroKey = heroGames[next].key)}
      >
        {#snippet slide(entry)}
          {@const item = entry.item}
          {@const itemListingHref = listingHref({ author: item.author, name: item.packageName })}
          {#if isListingImage(item.hero)}
            <ProxyImg
              src={listingImageSource(item.hero)}
              alt=""
              ariaHidden={true}
              width={1470}
              height={600}
              {imgProxy}
              loadOriginalIfProxyFails={false}
              loading="eager"
              class="hero-img"
            />
          {:else if item.hero}
            <img
              class="hero-img"
              alt=""
              src={item.hero}
              width="1470"
              height="600"
              draggable="false"
              fetchpriority={entry.position === 0 ? 'high' : undefined}
            />
          {/if}
          <a
            class="hero-link"
            href={itemListingHref}
            aria-label={'View ' + item.name}
            draggable="false"
            onclick={(e) => {
              if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0) {
                e.preventDefault()
                openListingGame(item)
              } else {
                noteGameAction(activeViewer, item, 'open')
              }
            }}
          ></a>
          <div class="copy" aria-live={entry.position === 0 ? 'polite' : undefined}>
            <span class="feature"><Icon name="star" size={15} />Featured game</span>
            <h2>{item.name}</h2>
            <p>{item.description}</p>
            <div class="cta">
              <a
                class="primary"
                aria-label="Play featured game"
                draggable="false"
                href={item.url}
                onclick={(e) => {
                  noteGameAction(activeViewer, item, 'open')
                  if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0) {
                    pendingPlayListing = catalogSynced ? item.listing : undefined
                  }
                }}><Icon name="play" size={16} /> Play now</a
              >
              <button
                class="round"
                title="Invite to play (J)"
                aria-label="Invite to play"
                aria-keyshortcuts="J"
                onclick={() => {
                  noteGameAction(activeViewer, item, 'invite')
                  social.show('invite')
                }}><Icon name="friends" /> Invite</button
              >
            </div>
          </div>
        {/snippet}
        {#snippet overlay({ index: activeIndex, navigate, goTo })}
          {#if heroGames.length > 1}
            <div class="flip" data-carousel-control>
              {#each heroGames as g, i (g.key)}
                <button
                  class="dot"
                  class:current={activeIndex === i}
                  aria-pressed={activeIndex === i}
                  aria-label={'Feature ' + g.name}
                  onclick={() => goTo(i)}
                ></button>
              {/each}
              <button
                class="arrow"
                aria-label="Previous featured game"
                onclick={() => navigate(-1)}
                ><Icon name="left" size={16} /></button
              >
              <button
                class="arrow"
                aria-label="Next featured game"
                onclick={() => navigate(1)}><Icon name="right" size={16} /></button
              >
            </div>
          {/if}
        {/snippet}
      </SwipeCarousel>
    </section>
    {:else if !catalogSynced && !initialHadCache}
      <div class="hero hero-placeholder" aria-hidden="true"></div>
    {/if}
    <section aria-label="Game library">
      <h2 class="sr-only">Game library</h2>
      <div class="filter">
        <div class="tabs">
          <button aria-pressed={!savedOnly} onclick={() => (savedOnly = false)}>All games</button>
          <button aria-pressed={savedOnly} onclick={() => (savedOnly = true)}
            ><Icon name="star" size={16} />Favorites</button
          >
          {#if discovering}
            <span class="discovering" aria-live="polite">Discovering…</span>
          {/if}
        </div>
        <div class="sort-pills" role="group" aria-label="Sort games">
          {#each STORE_SORT_OPTIONS as option (option.id)}
            <button
              type="button"
              aria-pressed={sort === option.id}
              onclick={() => setSort(option.id)}>{option.label}</button
            >
          {/each}
        </div>
        <label class="search"
          ><Icon name="search" size={18} /><input
            aria-label="Search games"
            type="search"
            aria-keyshortcuts="/"
            bind:this={search}
            bind:value={query}
            placeholder="Search games"
            title="Search games or paste a link"
            enterkeyhint="go"
            autocapitalize="off"
            spellcheck={false}
            onpaste={(e) => {
              const pasted = e.clipboardData?.getData('text')?.trim()
              if (!pasted) return
              const route = searchAddress(pasted)
              if (!route) return
              e.preventDefault()
              query = ''
              search.blur()
              openRoute(route.startsWith('/') ? route : currentHashBasePath() + route)
            }}
            onkeydown={(e) => {
              if (e.key === 'Escape') {
                query = ''
                search.blur()
              } else if (e.key === 'Enter' && !e.isComposing && query.trim().length >= 2) {
                const route = searchAddress(query)
                if (route) {
                  e.preventDefault()
                  query = ''
                  search.blur()
                  openRoute(route.startsWith('/') ? route : currentHashBasePath() + route)
                } else if (!/[#?]|:\/\//.test(query)) {
                  noteGameSearch(activeViewer, query)
                }
              }
            }}
          />{#if !query}<kbd>/</kbd>{/if}</label
        >
      </div>
      {#if browsing && !query.trim() && !savedOnly && $gamePersonal.settings.playtimeTracking}
        <RecentlyPlayed
          games={allGames}
          history={$gamePersonal.history}
          {cover}
          onPlay={(game) => noteGameAction(activeViewer, game, 'open')}
        />
      {/if}
      <div class="grid">
        {#each filtered as game (game.key)}
          {@const playedLabel = formatPlaytime($gamePersonal.history[game.key]?.playSeconds ?? 0)}
          {@const likeInfo = $gameLikes.byKey.get(game.key)}
          {@const likeCount = likeInfo?.count ?? 0}
          {@const isLiked = Boolean(likeInfo?.likedByViewer)}
          {@const isFavorited = saved.includes(game.url)}
          {@const gameListingHref = listingHref({ author: game.author, name: game.packageName })}
          {@const authorProfileHref = profileHref({ author: game.author })}
          <article class="game-card">
            <a
              class="tile"
              href={gameListingHref}
              aria-label={game.name}
              onclick={(e) => {
                if (query.trim().length >= 2 && !/[#?]|:\/\//.test(query)) noteGameSearch(activeViewer, query)
                if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0) {
                  e.preventDefault()
                  openListingGame(game)
                } else {
                  noteGameAction(activeViewer, game, 'open')
                }
              }}
            >
              {@render cover(game)}
            </a>
            <div class="info">
              <h3>{game.name}</h3>
              <span class="by">
                <a
                  class="by-link"
                  href={authorProfileHref}
                  onclick={(e) => {
                    if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0) {
                      e.preventDefault()
                      openProfileByAddress(game.author)
                    }
                  }}
                >
                  <Publisher
                    pubkey={game.author}
                    profile={$publisherDirectory.profiles.get(game.author)}
                    relationship={relationshipFor($publisherDirectory, game.author)}
                    fallback={game.publisher}
                    favorite={$userRelations.favorites.has(game.author)}
                    size={20}
                  />
                </a>
              </span>
              {#if game.description}
                <p class="blurb">{game.description}</p>
              {/if}
              <div class="tags">
                <span>{game.genre}</span>{#if game.mode}<span>{game.mode}</span>{/if}
                {#if likeCount > 0}<span class="likes" class:liked={isLiked} title={isLiked ? 'You liked this' : 'Public likes in your network'}><Icon name={isLiked ? 'saved' : 'heart'} size={12} />{likeCount}</span>{/if}
                {#if playedLabel}<span class="played">{playedLabel}</span>{/if}
              </div>
            </div>
            <button
              class="save"
              aria-pressed={isFavorited}
              aria-label={(isFavorited ? 'Unfavorite ' : 'Favorite ') + game.name}
              title={isFavorited ? 'Remove private favorite' : 'Favorite privately on this device'}
              onclick={() => toggle(game)}
              ><Icon name={isFavorited ? 'star' : 'starOutline'} /></button
            >
          </article>
        {:else}
          <p class="empty" role="status">
            {query.trim()
              ? 'No matching games.'
              : savedOnly
                ? 'Tap a star to favorite a game on this device.'
                : discovering || !catalogSynced
                  ? 'Discovering games…'
                  : 'No games found yet.'}
          </p>
        {/each}
      </div>
    </section>
    {#if browsing && !query.trim()}
      <section class="native-banner" aria-label="Native app" data-testid="store-native-banner">
        <div class="native-banner-copy">
          <span class="native-banner-icon" aria-hidden="true"><Icon name="bolt" size={18} /></span>
          <div>
            <strong>Play much faster with the native app</strong>
            <p>Higher frame rates, sharper graphics, instant repeat launches, background hosting, and offline LAN play.</p>
          </div>
        </div>
        <div class="native-banner-actions">
          <a class="primary" href={NATIVE_DESKTOP_APP_URL} target="_blank" rel="noreferrer">
            <Icon name="drop" size={15} />
            Get desktop app
          </a>
          <a class="native-secondary" href={NATIVE_ANDROID_APP_URL} target="_blank" rel="noreferrer">
            Android
          </a>
        </div>
      </section>
    {/if}
    {#if message}<p role="alert">{message}</p>{/if}
    </div>
    <input type="file" hidden webkitdirectory bind:this={picker} onchange={select} />
  </div>
</main>
<Community
  bind:this={social}
  bind:account
  disabled={hidden}
  game={activeSocialTarget.name}
  link={activeSocialTarget.link}
  {choices}
  pause={(active) => (socialOpen = active)}
  onOpenProfilePage={openProfileByAddress}
  store
/>
{#if linked && !hidden}
  {#await import('./Haps.svelte') then Haps}
    {#key linkedKey}
      <svelte:component
        this={Haps.default}
        play={playLocal}
        close={closeHaps}
        listing={pendingPlayListing}
        onListingUpdate={(listing: Listing) => mergeDiscoveredListings([listing], catalogAbort?.signal)}
      />
    {/key}
  {:catch}
    <p role="alert">Couldn’t load this game. Refresh to try again.</p>
  {/await}
{/if}
{#if live && !hidden}
  {#await import('./live/Directory.svelte') then Directory}
    <svelte:component this={Directory.default} close={() => (live = false)} />
  {:catch}
    <p role="alert">Couldn’t load live streams. Refresh to try again.</p>
  {/await}
{/if}
{#if !linked && !hidden}
  <OpenSessions
    bind:this={openSessions}
    bind:count={sessionCount}
    onOpenProfile={(pk) => {
      openSessions.hide()
      openProfileByAddress(pk)
    }}
  />
{/if}

<style>
  :global(html:has(.iris-store-host:not([hidden]) main.store-root)) {
    scrollbar-gutter: stable;
  }
  .store-view[hidden] {
    display: none;
  }
  main {
    background: radial-gradient(ellipse at 42% 14%, #181a34, transparent 65%), #0a0b15;
    min-height: 100svh;
    color: #f8f8ff;
    font:
      450 16px/1.35 var(--font-ui, 'Outfit Variable', 'Outfit Fallback', sans-serif);
    --lime: #d5ff78;
    --soft: #adb0c8;
    color-scheme: dark;
    -webkit-font-smoothing: antialiased;
  }
  .view-loading {
    min-height: 60svh;
  }
  .native-banner {
    margin: 28px 0 12px;
    padding: 18px 22px;
    border-radius: 20px;
    background: linear-gradient(135deg, #1b1f38 0%, #141628 100%);
    box-shadow: inset 0 0 0 1px #d5ff7830;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px 22px;
    flex-wrap: wrap;
  }
  .native-banner-copy {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    min-width: 0;
    flex: 1 1 320px;
  }
  .native-banner-icon {
    width: 36px;
    height: 36px;
    border-radius: 12px;
    display: grid;
    place-items: center;
    flex: none;
    background: #d5ff781c;
    color: var(--lime);
    box-shadow: inset 0 0 0 1px #d5ff783d;
  }
  .native-banner-copy strong {
    display: block;
    font-size: 16px;
    font-weight: 660;
    color: #fff;
    letter-spacing: -0.015em;
  }
  .native-banner-copy p {
    margin: 4px 0 0;
    font-size: 14px;
    color: var(--soft);
    line-height: 1.4;
  }
  .native-banner-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .native-banner-actions .primary {
    height: 40px;
    padding: 0 18px;
    font-size: 14px;
    text-decoration: none;
  }
  .native-secondary {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 40px;
    padding: 0 16px;
    border-radius: 999px;
    background: #ffffff0e;
    box-shadow: inset 0 0 0 1px #ffffff1c;
    color: #e4e6f7;
    font-size: 14px;
    font-weight: 560;
    text-decoration: none;
    transition: background 0.15s ease, color 0.15s ease;
  }
  .native-secondary:hover {
    background: #ffffff1a;
    color: #fff;
  }
  .invalid-card {
    max-width: 560px;
    margin: 24px auto;
    padding: 28px;
    border-radius: 22px;
    background: #15172a;
    box-shadow: inset 0 0 0 1px #ffffff12;
    display: grid;
    gap: 14px;
    justify-items: start;
  }
  .invalid-card h1 {
    font-size: clamp(32px, 4.5vw, 48px);
    font-weight: 710;
    line-height: 1.06;
    letter-spacing: -0.045em;
    margin: 0;
  }
  .invalid-card p {
    color: var(--soft);
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
    border: 0;
  }
  main * {
    box-sizing: border-box;
  }
  .rail {
    width: min(1150px, 92%);
    margin: auto;
  }
  header {
    border-bottom: 1px solid #ffffff0f;
    background: #0d0e1bee;
  }
  header .rail,
  .brand,
  nav,
  .tools,
  .cta,
  .flip,
  .filter,
  .tabs,
  .search,
  .tile,
  .tags,
  .feature,
  button,
  a {
    display: flex;
    align-items: center;
  }
  header .rail {
    height: 76px;
    gap: 50px;
  }
  .brand,
  h1,
  h2,
  h3,
  p {
    margin: 0;
  }
  .brand {
    font-size: 25px;
    letter-spacing: -0.045em;
    font-weight: 650;
    white-space: nowrap;
  }
  .brand-link {
    gap: 11px;
    font-weight: inherit;
  }
  a,
  button {
    gap: 8px;
    cursor: pointer;
    background: none;
    border: 0;
    text-decoration: none;
    color: inherit;
    padding: 0;
    justify-content: center;
    font: inherit;
    font-weight: 540;
    transition:
      background 0.15s,
      color 0.15s;
  }
  :is(button, a):focus-visible {
    outline: 2px solid var(--lime);
    outline-offset: -2px;
  }
  nav,
  .tabs {
    align-self: stretch;
    gap: 28px;
  }
  nav a,
  nav button,
  .tabs button,
  .tools button,
  .tools a {
    color: var(--soft);
  }
  nav {
    white-space: nowrap;
  }
  .sessions {
    position: relative;
  }
  .live :global(svg) {
    color: #ff7499;
  }
  nav a[aria-current='page'],
  .tabs button[aria-pressed='true'] {
    color: white;
    position: relative;
  }
  nav a[aria-current='page']:after,
  .tabs button[aria-pressed='true']:after {
    content: '';
    position: absolute;
    inset: auto 0 0;
    height: 3px;
    background: var(--lime);
    border-radius: 8px;
  }
  nav a:hover {
    color: white;
  }
  nav > *,
  .tabs button {
    height: 100%;
  }
  .tools {
    margin-left: auto;
    gap: 10px;
  }
  .tools button,
  .tools .icon-btn {
    background: #ffffff0b;
    height: 40px;
    padding: 0 16px;
    border: 1px solid #ffffff10;
    color: #e5e6f4;
    border-radius: 25px;
    font-size: 15px;
  }
  .tools .icon-btn {
    width: 40px;
    padding: 0;
  }
  .tools button.unread,
  .tools .icon-btn.active {
    border-color: var(--lime);
  }
  .tools .friends-btn {
    position: relative;
  }
  .tools .unread-badge {
    position: absolute;
    top: -4px;
    right: -4px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    padding: 0 5px;
    border-radius: 999px;
    background: var(--lime);
    color: #131c0a;
    font-size: 11px;
    font-weight: 700;
    line-height: 1;
    box-shadow: 0 0 0 2px #0d0e1b;
    pointer-events: none;
  }
  .by :global([data-publisher]:hover .pub-name) {
    color: #fff;
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .tools .icon-btn.active {
    color: var(--lime);
    background: #d5ff7816;
  }
  .tools button:hover,
  .tools .icon-btn:hover,
  .arrow:hover,
  .round:hover {
    background: #ffffff26;
  }
  .tools .sign-in-btn {
    background: #d5ff781c;
    border-color: #d5ff784d;
    color: var(--lime);
    font-weight: 600;
  }
  .tools .sign-in-btn:hover {
    background: #d5ff7830;
    color: #fff;
  }
  .tools .profile-btn {
    width: 40px;
    height: 40px;
    padding: 0;
    border-radius: 50%;
    overflow: hidden;
    background: #181a2e;
    border: 1.5px solid #ffffff26;
  }
  .tools .profile-btn:hover {
    border-color: var(--lime);
    background: #181a2e;
  }
  .tools .profile-btn :global(.header-avatar) {
    width: 100%;
    height: 100%;
    border-radius: 50%;
    display: block;
  }
  .page {
    padding: 28px 0;
  }
  .hero {
    isolation: isolate;
    overflow: hidden;
    border-radius: 24px;
    position: relative;
    height: clamp(340px, 34vw, 436px);
    background: #10132b;
  }
  .hero-placeholder {
    background:
      radial-gradient(ellipse at 72% 38%, #20254b, transparent 62%),
      #10132b;
  }
  .hero :global(.hero-carousel) {
    width: 100%;
    height: 100%;
  }
  .hero :global(.hero-slide) {
    display: flex;
    align-items: center;
    overflow: hidden;
    background: #10132b;
  }
  .hero :global(.hero-img),
  .hero :global(.hero-slide):before,
  .hero:after {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
  }
  .hero :global(.hero-img) {
    object-fit: cover;
    object-position: 70% 40%;
    z-index: 0;
  }
  .hero :global(.hero-slide):before {
    content: '';
    z-index: 1;
    pointer-events: none;
    background:
      linear-gradient(0deg, #07091b5c, transparent 25%),
      linear-gradient(90deg, #090b21f5, #0c1025c4 34%, transparent 65%);
  }
  .hero-link {
    position: absolute;
    inset: 0;
    z-index: 2;
    cursor: pointer;
    border-radius: inherit;
    -webkit-user-drag: none;
  }
  :global(.hero-carousel[data-dragging='true']) .hero-link {
    cursor: grabbing;
  }
  .hero-link:focus-visible {
    outline: 2px solid var(--lime);
    outline-offset: -3px;
  }
  .hero:after {
    content: '';
    z-index: 4;
    pointer-events: none;
    border-radius: inherit;
    box-shadow: inset 0 0 0 1px #ffffff18;
  }
  .copy {
    position: relative;
    z-index: 3;
    margin-left: 5.5%;
    width: 40%;
    pointer-events: none;
  }
  .cta > * {
    pointer-events: auto;
  }
  .feature {
    gap: 8px;
    color: var(--lime);
    text-transform: uppercase;
    font-size: 12px;
    letter-spacing: 0.14em;
    font-weight: 670;
  }
  .copy h2,
  .copy p {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    overflow: hidden;
    overflow-wrap: anywhere;
    text-wrap: balance;
  }
  .copy h2 {
    -webkit-line-clamp: 2;
    line-clamp: 2;
    font-size: clamp(52px, 5.6vw, 78px);
    font-weight: 710;
    line-height: 1.04;
    letter-spacing: -0.055em;
    margin: 15px 0 13px;
  }
  .copy p {
    -webkit-line-clamp: 3;
    line-clamp: 3;
    color: #e0e1ef;
    max-width: 400px;
    font-size: clamp(17px, 1.55vw, 20px);
    line-height: 1.4;
  }
  .cta {
    margin-top: 30px;
    gap: 12px;
  }
  .primary,
  .round {
    height: 49px;
    border-radius: 30px;
    padding: 0 25px;
    font-size: 17px;
    font-weight: 630;
    gap: 10px;
  }
  .primary {
    color: #101523;
    background: var(--lime);
  }
  .primary:hover {
    background: #e5ffa8;
  }
  .round,
  .arrow {
    color: white;
    background: #ffffff13;
    box-shadow: inset 0 0 0 1px #ffffff25;
    backdrop-filter: blur(14px);
  }
  .round {
    font-weight: 550;
    padding: 0 19px;
  }
  .flip {
    position: absolute;
    right: 24px;
    bottom: 22px;
    z-index: 5;
  }
  .arrow {
    border-radius: 50%;
    width: 37px;
    height: 37px;
    margin-left: 9px;
    background: #0d102977;
  }

  .dot {
    padding: 0 4px;
    height: 36px;
  }
  .dot:after {
    content: '';
    width: 8px;
    height: 8px;
    border-radius: 8px;
    background: #ffffff8a;
    box-shadow: 0 1px 5px #090a1b66;
  }
  .dot.current:after {
    width: 24px;
    background: white;
  }
  .filter {
    justify-content: space-between;
    margin: 16px 0 20px;
    min-height: 72px;
    border-bottom: 1px solid #ffffff1a;
    gap: 16px;
  }
  .sort-pills {
    display: flex;
    align-items: center;
    gap: 3px;
    margin-left: auto;
    padding: 3px;
    border-radius: 999px;
    background: #ffffff08;
    border: 1px solid #ffffff12;
  }
  .sort-pills button {
    height: 32px;
    padding: 0 12px;
    border-radius: 999px;
    font-size: 13px;
    font-weight: 560;
    color: var(--soft);
    white-space: nowrap;
  }
  .sort-pills button:hover {
    color: white;
    background: #ffffff10;
  }
  .sort-pills button[aria-pressed='true'] {
    color: var(--lime);
    background: #d5ff781c;
    box-shadow: inset 0 0 0 1px #d5ff7836;
  }
  .tabs button {
    font-size: 19px;
    font-weight: 570;
    letter-spacing: -0.02em;
  }
  .search {
    width: 260px;
    gap: 9px;
    background: #ffffff0a;
    border: 1px solid #ffffff14;
    border-radius: 25px;
    padding: 0 13px;
    height: 40px;
    color: var(--soft);
  }
  .search:focus-within {
    border-color: var(--lime);
  }
  .search input {
    color: white;
    background: none;
    border: 0;
    outline: 0;
    font: inherit;
    font-size: 15px;
    min-width: 0;
    flex: 1;
  }
  input::placeholder {
    color: var(--soft);
  }
  kbd {
    border: 1px solid #ffffff25;
    border-radius: 5px;
    width: 19px;
    text-align: center;
    font-size: 13px;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 20px;
  }
  article {
    position: relative;
    display: flex;
    align-items: center;
    padding: 12px 14px 12px 12px;
    gap: 22px;
    background: #181a2b;
    --pub-ring: #181a2b;
    border-radius: 17px;
    box-shadow: inset 0 0 0 1px #ffffff0f;
    transition: background 0.18s;
  }
  article:hover {
    background: #222439;
    --pub-ring: #222439;
  }
  .tile {
    display: flex;
    flex: none;
    border-radius: 10px;
  }
  .tile::after {
    content: '';
    position: absolute;
    inset: 0;
    z-index: 1;
    border-radius: 17px;
  }
  .game-card > .info {
    min-width: 0;
    flex: 1;
    position: relative;
    z-index: 2;
    pointer-events: none;
  }
  .tile > img,
  .cover-slot,
  .cover-art {
    object-fit: cover;
    border-radius: 10px;
    width: 116px;
    height: 134px;
    flex: none;
  }
  .cover-slot {
    overflow: hidden;
    background: #101325;
    box-shadow: inset 0 0 0 1px #ffffff14;
    display: block;
  }
  .cover-slot :global(.cover-img) {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .cover-art {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    box-shadow: inset 0 0 0 1px #ffffff1c;
  }
  .cover-art span {
    font-size: 13px;
    font-weight: 700;
    letter-spacing: 0.14em;
    opacity: 0.9;
  }
  .blurb {
    margin-top: 6px;
    color: #c2c5dc;
    font-size: 14px;
    line-height: 1.35;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .tabs {
    position: relative;
  }
  .discovering {
    position: absolute;
    left: calc(100% + 16px);
    top: 50%;
    transform: translateY(-50%);
    white-space: nowrap;
    pointer-events: none;
    font-size: 13px;
    color: var(--soft);
  }
  @media (max-width: 1080px) {
    .discovering {
      display: none;
    }
  }
  h3 {
    font-size: 25px;
    letter-spacing: -0.035em;
    font-weight: 620;
    margin-right: 42px;
  }
  .by {
    display: flex;
    align-items: center;
    min-width: 0;
    color: #b8bad2;
    font-size: 15px;
    margin-top: 6px;
  }
  .by-link {
    display: inline-flex;
    align-items: center;
    min-width: 0;
    max-width: 100%;
    position: relative;
    z-index: 2;
    pointer-events: auto;
    color: inherit;
    border-radius: 8px;
    transition: color 0.14s;
  }
  .by-link:hover {
    color: #ffffff;
  }
  .by-link:focus-visible {
    outline: 2px solid var(--lime);
    outline-offset: 2px;
  }
  .tags {
    gap: 7px;
    flex-wrap: wrap;
    margin-top: 14px;
  }
  .tags span {
    background: #ffffff0c;
    padding: 5px 11px;
    font-size: 13px;
    border-radius: 16px;
    color: #dadaee;
  }
  .tags span.played {
    background: #d5ff7816;
    color: var(--lime);
    box-shadow: inset 0 0 0 1px #d5ff782b;
  }
  .tags span.likes {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-variant-numeric: tabular-nums;
  }
  .tags span.likes.liked {
    background: #ff87a716;
    color: #ff9cb6;
    box-shadow: inset 0 0 0 1px #ff87a733;
  }
  .save {
    position: absolute;
    z-index: 2;
    right: 11px;
    top: 11px;
    color: #bbbfd8;
    width: 40px;
    height: 40px;
    border-radius: 50%;
  }
  .save:hover {
    background: #ffffff10;
  }
  .save[aria-pressed='true'] {
    color: #ffd45e;
  }
  .empty {
    grid-column: 1/-1;
    text-align: center;
    padding: 40px 0;
    color: var(--soft);
  }
  nav a:hover,
  nav button:hover,
  .tabs button:hover {
    color: white;
  }
  @media (min-width: 861px) and (max-width: 1100px) {
    header .rail {
      gap: 24px;
    }
    nav {
      gap: 18px;
    }
    .tools {
      gap: 6px;
    }
    .tools button:not(.sign-in-btn) .btn-label {
      display: none;
    }
    .tools button:not(.sign-in-btn) {
      width: 40px;
      padding: 0;
    }
  }
  @media (max-width: 960px) {
    .filter {
      flex-wrap: wrap;
      row-gap: 10px;
      padding: 10px 0 12px;
      min-height: 0;
    }
    .tabs {
      min-height: 44px;
    }
    .sort-pills {
      order: 3;
      margin-left: 0;
      width: 100%;
      overflow-x: auto;
      scrollbar-width: none;
    }
    .sort-pills button {
      flex: 1 0 auto;
      padding: 0 9px;
    }
    .sort-pills::-webkit-scrollbar {
      display: none;
    }
  }
  @media (max-width: 860px) {
    .hero {
      height: 325px;
    }
    .grid {
      grid-template-columns: 1fr;
      gap: 13px;
    }
    .tile > img,
    .cover-slot,
    .cover-art {
      width: 94px;
      height: 108px;
    }
    .tags {
      margin-top: 10px;
    }
    .copy {
      width: 47%;
      margin-left: 4%;
    }
    .cta {
      margin-top: 20px;
    }
    .filter {
      margin: 8px 0 15px;
    }
    header .rail {
      gap: 26px;
      height: 64px;
    }
    .tabs,
    nav {
      gap: 19px;
    }
    .page {
      padding: 17px 0;
    }
    .tools .btn-label {
      display: none;
    }
    .tools button,
    .tools .icon-btn,
    .tools .profile-btn {
      padding: 0;
      width: 40px;
    }
    .tools .sign-in-btn {
      width: auto;
      padding: 0 13px;
    }
    .search {
      width: 200px;
    }
  }
  @media (max-width: 920px) {
    header .rail:has(.add, .sessions) {
      flex-wrap: wrap;
      gap: 0;
      height: auto;
      padding-top: 12px;
    }
    nav:has(.add, .sessions) {
      width: 100%;
      height: 46px;
      order: 1;
      justify-content: space-between;
      gap: 4px;
    }
    header .rail:has(.add, .sessions) .tools {
      margin-left: auto;
    }
  }
  @media (max-width: 640px) {
    nav a:not(.add),
    kbd,
    .discovering {
      display: none;
    }
    header .rail {
      gap: 0;
    }
    .tools {
      margin-left: 10px;
      gap: 6px;
    }
    .tools .sign-in-btn {
      width: 38px;
      height: 38px;
      padding: 0;
    }
    .tools .sign-in-btn span {
      display: none;
    }
    nav {
      margin-left: auto;
    }
    nav button {
      font-size: 15px;
      gap: 5px;
    }
    .brand {
      font-size: 20px;
    }
    .brand-link {
      gap: 7px;
    }
    .brand img {
      width: 30px;
      height: 30px;
    }
    .hero {
      height: clamp(348px, 94vw, 410px);
      border-radius: 19px;
    }
    .hero :global(.hero-slide) {
      align-items: flex-end;
    }
    .hero :global(.hero-img) {
      height: 84%;
      object-position: 72% 29%;
    }
    .hero :global(.hero-slide):before {
      background:
        linear-gradient(0deg, #07091b5c, transparent 25%),
        linear-gradient(0deg, #0b0e22 16%, #0b0e22ce 42%, transparent 83%),
        linear-gradient(50deg, #0b0e22cc, transparent 80%);
    }
    .copy {
      margin: 0 0 22px 6%;
      width: 88%;
      pointer-events: none;
    }
    .cta > * {
      pointer-events: auto;
    }
    .flip {
      top: 11px;
      right: 11px;
      bottom: auto;
      background: #11142970;
      border-radius: 24px;
      backdrop-filter: blur(8px);
    }
    .arrow {
      background: transparent;
      box-shadow: none;
      margin: 0;
      width: 33px;
      height: 35px;
      backdrop-filter: none;
    }
    .arrow:nth-last-child(2) {
      order: -1;
    }
    .dot {
      padding: 0 3px;
    }
    .dot:after {
      width: 6px;
      height: 6px;
    }
    .dot.current:after {
      width: 13px;
    }
    .copy h2 {
      font-size: 44px;
      margin: 9px 0;
    }
    .feature {
      font-size: 10px;
    }
    .copy p {
      font-size: 16px;
      max-width: 295px;
    }
    .primary,
    .round {
      height: 44px;
      font-size: 16px;
      padding: 0 17px;
      white-space: nowrap;
    }
    .cta {
      margin-top: 16px;
    }
    .search {
      min-width: 0;
      flex: 1;
      max-width: 220px;
      padding: 0 9px;
      gap: 4px;
      height: 37px;
    }
    .search input {
      font-size: 16px;
    }
    .tabs {
      gap: 15px;
    }
    .tabs button {
      font-size: 16px;
      gap: 5px;
    }
    .tabs button :global(svg) {
      display: none;
    }
    .filter {
      gap: 6px;
    }
    .game-card {
      padding: 9px 10px 9px 9px;
      gap: 14px;
    }
    .tile > img,
    .cover-slot,
    .cover-art {
      width: 81px;
      height: 101px;
    }
    h3 {
      font-size: 20px;
    }
    .by {
      font-size: 14px;
    }
    .tags {
      gap: 5px;
    }
    .tags span {
      font-size: 12px;
      padding: 4px 8px;
    }
    .save {
      top: 6px;
      right: 6px;
    }
  }
  @media (max-width: 390px) {
    .rail {
      width: min(1150px, 94%);
    }
    .brand {
      font-size: 17px;
    }
    .brand-link {
      gap: 5px;
    }
    .brand img {
      width: 24px;
      height: 24px;
    }
    nav button {
      font-size: 13px;
      gap: 3px;
    }
    .tools {
      margin-left: 6px;
      gap: 4px;
    }
    .tools button,
    .tools .icon-btn,
    .tools .profile-btn,
    .tools .sign-in-btn {
      height: 32px;
      width: 32px;
    }
    .tile > img,
    .cover-slot,
    .cover-art {
      width: 72px;
      height: 94px;
    }
    .tags span {
      padding: 4px 6px;
    }
    .game-card {
      gap: 10px;
    }
    .tabs {
      gap: 10px;
    }
    .tabs button {
      font-size: 15px;
    }
    .search input::placeholder {
      font-size: 14px;
    }
  }
  @media (max-width: 350px) {
    .search :global(svg) {
      display: none;
    }
  }
</style>
