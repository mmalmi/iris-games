<script module lang="ts">
  import type { Listing } from './haps'

  const MAX_LISTING_CACHE = 60
  const listingCache = new Map<string, Listing>()

  function readCachedListing(key: string): Listing | undefined {
    const cached = listingCache.get(key)
    if (!cached) return undefined
    listingCache.delete(key)
    listingCache.set(key, cached)
    return cached
  }

  function writeCachedListing(key: string, listing: Listing) {
    listingCache.delete(key)
    listingCache.set(key, listing)
    if (listingCache.size > MAX_LISTING_CACHE) {
      const oldest = listingCache.keys().next().value
      if (oldest !== undefined) listingCache.delete(oldest)
    }
  }
</script>

<script lang="ts">
  import { onDestroy, untrack } from 'svelte'
  import ProxyImg from '@iris/svelte-ui/ProxyImg.svelte'
  import TipButton from '@iris/svelte-ui/TipButton.svelte'
  import TipModal from '@iris/svelte-ui/TipModal.svelte'
  import type { ExchangeRateSnapshot } from '@iris/svelte-ui/exchangeRates'
  import {
    DEFAULT_IMGPROXY_SETTINGS,
    getCachedImgProxyUrl,
    resolveImgProxyUrl,
  } from '@iris/svelte-ui/imgproxy'
  import { resolveLightningEndpoint, type TipSummary } from '@iris/svelte-ui/tips'
  import CopyLabel from './CopyLabel.svelte'
  import GameComments from './GameComments.svelte'
  import Icon from './Icon.svelte'
  import { directoryRelays } from './relays'
  import {
    GAME_LISTING_KIND,
    createGamesTipSigner,
    gameTipCoordinate,
    gamesSharedWallet,
    loadGamesExchangeRates,
    readCachedGamesExchangeRates,
    signAnonymousTip,
    watchGamesTipReceipt,
    watchTipSummary,
  } from './tips'
  import MarkdownContent from './MarkdownContent.svelte'
  import ProgressBar from './ProgressBar.svelte'
  import Publisher from './Publisher.svelte'
  import SwipeCarousel from './SwipeCarousel.svelte'
  import { gameLibrary, listingHref, playHref, profileHref, settingsRoute } from './entries'
  import { createGalleryPreloader } from './gallery-preload'
  import {
    horizontalDragScroll,
    scrollStripByPage,
    type HorizontalDragState,
  } from './swipe-carousel'
  import type { Launch } from './game-import'
  import {
    GAME_DOWNLOAD_MS,
    cacheDiscoveredListings,
    discoverGames,
    downloadGame,
    formatListingDateTime,
    formatListingUpdated,
    getCachedReleaseSource,
    isListingImage,
    isNewerListing,
    plainSummary,
    removeCachedListing,
    subscribeGameListing,
    type LoadProgress,
  } from './haps'
  import {
    appstorePackageUrl,
    buildRemixPrompt,
    sourceLinks,
  } from './game-source'
  import { guideLinks } from './site-links'
  import {
    listingPath,
    playHash,
    type ListingAddress,
  } from './haps-address'
  import {
    ensureGraph,
    fetchPublisherContext,
    hydrateCached,
    isStoreAuthorAllowed,
    publisherDirectory,
    relationshipFor,
    watchPublishers,
  } from './publisher-directory'
  import { isAuthorVisible } from './publisher-trust'
  import { shelf } from './shelf'
  import { coverStyle, formatGameTitle, mergeStoreGames, type StoreGame } from './store-catalog'
  import { formatDuration, formatLastPlayed } from './playtime'
  import {
    gameLikes,
    toggleGameLike,
    watchGameLikes,
  } from './game-likes'
  import { gamePersonal, noteGameAction } from './game-linear-store'
  import {
    accessLabel,
    getCachedOpenSessions,
    rankOpenSessions,
    subscribeOpenSessions,
    type OpenSession,
  } from './sandbox/lobby'
  import { userRelations } from './user-relations'
  import {
    GAMES_ORIGIN,
    INDEX_ROBOTS,
    NOINDEX_ROBOTS,
    STORE_DESCRIPTION,
    STORE_URL,
    applyPageMeta,
  } from './seo'

  interface Props {
    address: ListingAddress | null
    game: StoreGame | undefined
    viewer: string | null
    viewerName?: string
    saved: readonly string[]
    play: Launch
    onResumeGame?: (match: {
      author: string
      packageName: string
      nhash?: string
      releaseId?: string
      payload?: string
    }) => boolean
    onOpenStore: () => void
    onOpenSettings: () => void
    onToggleSave: (game: StoreGame) => void
    onInvite: (game: StoreGame) => void
    onOpenProfile?: (pubkey: string, fallbackName?: string) => void
    onSignIn?: () => void
    onListingUpdate?: (listing: Listing) => void
    onListingRemove?: (author: string, name: string) => void
  }

  let {
    address,
    game,
    viewer,
    viewerName = '',
    saved,
    play,
    onResumeGame,
    onOpenStore,
    onOpenSettings,
    onToggleSave,
    onInvite,
    onOpenProfile,
    onSignIn,
    onListingUpdate,
    onListingRemove,
  }: Props = $props()

  const imgProxy = { ...DEFAULT_IMGPROXY_SETTINGS, enabled: true, fallbackToOriginal: false }
  const LIGHTBOX_WIDTH = 1280
  const LIGHTBOX_HEIGHT = 720
  const LIGHTBOX_IMG_OPTIONS = { width: LIGHTBOX_WIDTH, height: LIGHTBOX_HEIGHT, square: false, dpr: 2 } as const

  const galleryPreloader = createGalleryPreloader({
    resolveUrl(src) {
      const trimmed = src.trim()
      if (!trimmed) return ''
      if (!isListingImage(trimmed)) return trimmed
      return (
        getCachedImgProxyUrl(trimmed, LIGHTBOX_IMG_OPTIONS, imgProxy) ??
        resolveImgProxyUrl(trimmed, LIGHTBOX_IMG_OPTIONS, imgProxy)
      )
    },
  })

  let fetchedListing = $state<Listing | undefined>(
    untrack(() => (address ? readCachedListing(`${address.author}/${address.name}`) : undefined)),
  )
  let loadingListing = $state(false)
  let removedListing = $state(false)
  let listingSynced = $state(false)
  let loadError = $state('')
  let busy = $state(false)
  let launchModalOpen = $state(false)
  let launchMessage = $state('')
  let progressLabel = $state('')
  let progressValue = $state<number | undefined>(undefined)
  let progressDetail = $state('')
  let launchDialog = $state<HTMLDialogElement | undefined>(undefined)
  let activeLaunch: AbortController | null = null
  let failedCover = $state(false)
  let previewIndex = $state<number | null>(null)
  let shotsStrip = $state<HTMLDivElement | null>(null)
  let shotsScroll = $state<HorizontalDragState>({
    scrollable: false,
    canScrollLeft: false,
    canScrollRight: false,
    dragging: false,
  })
  let lightboxCarousel = $state<SwipeCarousel<string> | undefined>(undefined)
  let copiedKind = $state<'' | 'listing' | 'play' | 'remix'>('')
  let copyTimer: ReturnType<typeof setTimeout> | undefined
  let releaseSourceVersion = $state(0)
  let openSessions = $state<OpenSession[]>(
    untrack(() => {
      const initialKey = address
        ? `${address.author}/${address.name}`
        : game
          ? `${game.author}/${game.packageName}`
          : ''
      return initialKey ? getCachedOpenSessions(initialKey).filter((s) => s.players < s.maxPlayers) : []
    }),
  )

  const resolvedGame = $derived.by((): StoreGame | undefined => {
    if (removedListing) return undefined
    const propListing = game?.listing
    const liveListing = fetchedListing
    if (liveListing && (!propListing || isNewerListing(liveListing, propListing))) {
      return mergeStoreGames([], [liveListing], shelf.author, (author) =>
        relationshipFor($publisherDirectory, author),
      )[0]
    }
    if (game) return game
    if (!liveListing) return undefined
    return mergeStoreGames([], [liveListing], shelf.author, (author) =>
      relationshipFor($publisherDirectory, author),
    )[0]
  })

  const playEntry = $derived(resolvedGame ? $gamePersonal.history[resolvedGame.key] : undefined)
  const trackingEnabled = $derived($gamePersonal.settings.playtimeTracking)
  const isSaved = $derived(resolvedGame ? saved.includes(resolvedGame.url) : false)
  const gameLikeInfo = $derived(resolvedGame ? $gameLikes.byKey.get(resolvedGame.key) : undefined)
  const gameLikeCount = $derived(gameLikeInfo?.count ?? 0)
  const isGameLiked = $derived(Boolean(gameLikeInfo?.likedByViewer))
  const gameLikeBusy = $derived(resolvedGame ? $gameLikes.busyKeys.has(resolvedGame.key) : false)
  let likeError = $state('')

  $effect(() => {
    const targetAuthor = publisherPubkey
    const targetName = resolvedGame?.packageName
    likeError = ''
    if (!targetAuthor || !targetName) return
    return watchGameLikes([{ author: targetAuthor, packageName: targetName }])
  })

  async function handleGameLikeClick() {
    if (!resolvedGame || !publisherPubkey || gameLikeBusy) return
    if (!viewer) {
      onSignIn?.()
      return
    }
    likeError = ''
    try {
      await toggleGameLike(
        {
          author: publisherPubkey,
          packageName: resolvedGame.packageName,
          eventId: resolvedGame.listing?.headId,
        },
        viewer,
      )
    } catch (e) {
      likeError = e instanceof Error ? e.message : 'Could not update like.'
    }
  }
  const sessionGameKey = $derived.by(() => {
    if (address) return `${address.author}/${address.name}`
    if (resolvedGame) return `${resolvedGame.author}/${resolvedGame.packageName}`
    return ''
  })
  const rankedSessions = $derived(
    rankOpenSessions(
      openSessions.filter((s) => s.players < s.maxPlayers),
      (pk) => relationshipFor($publisherDirectory, pk),
      { isFavorite: (pk) => $userRelations.favorites.has(pk) },
    ),
  )
  const gallery = $derived.by(() => {
    if (!resolvedGame) return []
    const unique: string[] = []
    for (const src of resolvedGame.images) {
      if (src && !unique.includes(src)) unique.push(src)
    }
    if (!unique.length && resolvedGame.hero) unique.push(resolvedGame.hero)
    return unique
  })

  const listingUrl = $derived.by(() => {
    if (!resolvedGame) return ''
    try {
      return new URL(listingHref({ author: resolvedGame.author, name: resolvedGame.packageName }), location.href).href
    } catch {
      return location.href
    }
  })

  const publisherHref = $derived.by(() => {
    if (!resolvedGame) return ''
    try {
      return profileHref({ author: resolvedGame.author })
    } catch {
      return ''
    }
  })

  let tipModalOpen = $state(false)
  let tipRates = $state<ExchangeRateSnapshot | null>(readCachedGamesExchangeRates())
  let tipSummary = $state<TipSummary>({ totalSats: 0, tipCount: 0, receipts: [] })
  let tipWatcher: { close: () => void; recordLocalTip: (amountSats: number) => void } | null = null

  const publisherPubkey = $derived(
    resolvedGame && /^[0-9a-f]{64}$/.test(resolvedGame.author) ? resolvedGame.author : null,
  )
  const publisherProfile = $derived(
    publisherPubkey ? ($publisherDirectory.profiles.get(publisherPubkey) ?? null) : null,
  )
  const gameCoordinate = $derived(
    publisherPubkey && resolvedGame?.packageName
      ? gameTipCoordinate(publisherPubkey, resolvedGame.packageName)
      : null,
  )
  const canTipCreator = $derived(
    Boolean(publisherPubkey && publisherPubkey !== viewer && resolveLightningEndpoint(publisherProfile)),
  )
  const tipSigner = $derived(createGamesTipSigner(viewer))

  $effect(() => {
    tipWatcher?.close()
    tipWatcher = null
    tipSummary = { totalSats: 0, tipCount: 0, receipts: [] }
    tipModalOpen = false
    if (!publisherPubkey || !gameCoordinate) return
    let active = true
    const watcher = watchTipSummary(
      { recipientPubkey: publisherPubkey, eventCoordinate: gameCoordinate },
      (next) => {
        if (active) tipSummary = next
      },
    )
    tipWatcher = watcher
    return () => {
      active = false
      watcher.close()
      if (tipWatcher === watcher) tipWatcher = null
    }
  })

  $effect(() => {
    if (!tipModalOpen && tipSummary.totalSats <= 0) return
    if (tipRates && !tipRates.stale) return
    let active = true
    void loadGamesExchangeRates().then((next) => {
      if (active && next) tipRates = next
    })
    return () => {
      active = false
    }
  })

  onDestroy(() => {
    tipWatcher?.close()
    tipWatcher = null
  })

  const nativePlayUrl = $derived.by(() => {
    if (!resolvedGame) return ''
    try {
      return 'iris-games://open/' + playHash({ author: resolvedGame.author, name: resolvedGame.packageName })
    } catch {
      return ''
    }
  })

  const directPlayUrl = $derived.by(() => {
    if (!resolvedGame) return ''
    return new URL(resolvedGame.url, location.href).href
  })

  const packageUrl = $derived.by(() => {
    if (!publisherPubkey || !resolvedGame?.packageName) return ''
    try {
      return appstorePackageUrl({ author: publisherPubkey, name: resolvedGame.packageName }, new URL(location.href))
    } catch {
      return appstorePackageUrl({ author: publisherPubkey, name: resolvedGame.packageName })
    }
  })

  const resolvedSource = $derived.by(() => {
    void releaseSourceVersion
    if (!resolvedGame) return undefined
    const releaseId = resolvedGame.listing?.release.id
    const cached =
      publisherPubkey && releaseId
        ? getCachedReleaseSource(publisherPubkey, resolvedGame.packageName, releaseId)
        : undefined
    if (cached) return cached
    const repo = resolvedGame.repository ?? resolvedGame.listing?.repository
    return repo ? { git: repo } : undefined
  })

  const sourceWebUrl = $derived(resolvedSource ? (sourceLinks(resolvedSource).repo ?? '') : '')

  const remixPrompt = $derived.by(() => {
    if (!resolvedGame || !listingUrl) return ''
    let createGuideUrl: string | undefined
    try {
      createGuideUrl = guideLinks(new URL(location.href)).markdown || undefined
    } catch {
      createGuideUrl = undefined
    }
    return buildRemixPrompt({
      title: resolvedGame.name,
      listingUrl,
      createGuideUrl,
      packageUrl: packageUrl || undefined,
      source: resolvedSource,
    })
  })

  const aboutText = $derived(
    resolvedGame?.about || resolvedGame?.description || 'Play directly in your browser on Iris Games.',
  )

  const versionLabel = $derived(resolvedGame?.version ? 'v' + resolvedGame.version : '')
  const updatedAt = $derived(resolvedGame?.updatedAt ?? resolvedGame?.listing?.updatedAt ?? 0)
  const updatedLabel = $derived(updatedAt > 0 ? formatListingUpdated(updatedAt) : '')
  const updatedIso = $derived(
    updatedAt > 0 && Number.isFinite(updatedAt) ? new Date(updatedAt * 1000).toISOString() : '',
  )
  const updatedTooltip = $derived.by(() => {
    const formatted = updatedAt > 0 ? formatListingDateTime(updatedAt) : ''
    return formatted ? `Last updated ${formatted}` : ''
  })

  const showSummaryLead = $derived.by(() => {
    const summary = resolvedGame?.description?.trim() ?? ''
    const about = resolvedGame?.about?.trim() ?? ''
    if (!summary || !about) return false
    const plainAbout = plainSummary(about, 200)
    return !plainAbout.startsWith(summary.slice(0, 60))
  })

  let retryTick = $state(0)
  $effect(() => {
    void retryTick
    const target = address
    failedCover = false
    previewIndex = null
    galleryPreloader.clear()
    closeLaunchModal()
    loadError = ''
    listingSynced = false
    if (!target) {
      fetchedListing = undefined
      loadingListing = false
      return
    }
    const cacheKey = `${target.author}/${target.name}`
    const cached = readCachedListing(cacheKey)
    removedListing = false
    fetchedListing = cached
    const hasInitial = Boolean(untrack(() => game) || cached)
    loadingListing = !hasInitial
    void hydrateCached()
    watchPublishers([target.author])
    const controller = new AbortController()
    void ensureGraph()
    void fetchPublisherContext([target.author], controller.signal).catch(() => {})

    let sub: { close: () => void } | undefined
    const stopSub = () => {
      sub?.close()
      sub = undefined
    }
    const startSub = () => {
      stopSub()
      if (controller.signal.aborted || document.hidden) return
      sub = subscribeGameListing(
        target,
        {
          onListing(found, info) {
            if (controller.signal.aborted) return
            if (info.live) listingSynced = true
            removedListing = false
            loadError = ''
            loadingListing = false
            const current = untrack(() => fetchedListing ?? game?.listing)
            if (!current || isNewerListing(found, current)) {
              fetchedListing = found
              writeCachedListing(cacheKey, found)
              if (isStoreAuthorAllowed(found.author)) {
                cacheDiscoveredListings([found])
                onListingUpdate?.(found)
              }
            }
          },
          onRemoved(info) {
            if (controller.signal.aborted) return
            const current = untrack(() => fetchedListing ?? game?.listing)
            if (!current || info.updatedAt >= current.updatedAt) {
              fetchedListing = undefined
              removedListing = true
              listingCache.delete(cacheKey)
              removeCachedListing(target.author, target.name)
              onListingRemove?.(target.author, target.name)
              listingSynced = true
              loadingListing = false
              loadError = 'This game couldn’t be found.'
            }
          },
          onEose() {
            if (controller.signal.aborted) return
            listingSynced = true
            loadingListing = false
            if (!untrack(() => fetchedListing || game)) {
              loadError = 'This game couldn’t be found.'
            }
          },
        },
        {
          includeIndex: true,
          cache: hasInitial ? 'network-only' : 'cache-first',
        },
      )
    }
    const onVisibility = () => {
      if (document.hidden) stopSub()
      else if (!sub) startSub()
    }
    const onOnline = () => {
      if (!document.hidden) startSub()
    }
    startSub()
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('online', onOnline)
    return () => {
      controller.abort()
      stopSub()
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('online', onOnline)
    }
  })

  let lastCoverUrl = ''
  $effect(() => {
    const key = sessionGameKey
    openSessions = key ? getCachedOpenSessions(key).filter((s) => s.players < s.maxPlayers) : []
    if (!key) return
    const controller = new AbortController()
    const requestedHosts = new Set<string>()
    let sub: { close: () => void } | undefined
    const stopSub = () => {
      sub?.close()
      sub = undefined
    }
    const startSub = () => {
      stopSub()
      if (controller.signal.aborted || document.hidden) return
      sub = subscribeOpenSessions((found) => {
        if (controller.signal.aborted) return
        const next = found.filter((s) => s.players < s.maxPlayers)
        openSessions = next
        const hosts: string[] = []
        const unseen: string[] = []
        for (const s of next) {
          if (s.anonymous) continue
          if (!hosts.includes(s.host)) hosts.push(s.host)
          if (!requestedHosts.has(s.host)) {
            requestedHosts.add(s.host)
            unseen.push(s.host)
          }
        }
        if (hosts.length) watchPublishers(hosts)
        if (unseen.length) void fetchPublisherContext(unseen, controller.signal).catch(() => {})
      }, key)
    }
    const onVisibility = () => {
      if (document.hidden) stopSub()
      else if (!sub) startSub()
    }
    const onOnline = () => {
      if (!document.hidden) startSub()
    }
    startSub()
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('online', onOnline)
    return () => {
      controller.abort()
      stopSub()
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('online', onOnline)
    }
  })

  $effect(() => {
    const nextCover = resolvedGame?.cover ?? ''
    if (nextCover !== lastCoverUrl) {
      lastCoverUrl = nextCover
      failedCover = false
    }
  })

  let lastGalleryKey = ''
  let activePreviewSrc = ''
  $effect(() => {
    const nextKey = gallery.join('\0')
    const idx = untrack(() => previewIndex)
    if (nextKey !== lastGalleryKey) {
      lastGalleryKey = nextKey
      if (idx !== null) {
        if (!gallery.length) {
          previewIndex = null
        } else {
          const relocated = activePreviewSrc ? gallery.indexOf(activePreviewSrc) : -1
          if (relocated >= 0) previewIndex = relocated
          else if (idx >= gallery.length) previewIndex = gallery.length - 1
        }
      }
    }
  })
  $effect(() => {
    activePreviewSrc = previewIndex !== null ? (gallery[previewIndex] ?? '') : ''
  })

  $effect(() => {
    if (previewIndex === null || !gallery[previewIndex]) return
    return galleryPreloader.preloadAdjacent(gallery, previewIndex)
  })

  $effect(() => {
    const dialog = launchDialog
    if (!dialog) return
    if (launchModalOpen) {
      if (!dialog.open) dialog.showModal()
    } else if (dialog.open) {
      dialog.close()
    }
  })

  $effect(() => {
    if (resolvedGame) {
      const desc = resolvedGame.description || 'Play directly in your browser on Iris Games.'
      const canonical =
        GAMES_ORIGIN + listingPath({ author: resolvedGame.author, name: resolvedGame.packageName })
      const authorVisible = $publisherDirectory.graphReady
        ? isAuthorVisible(relationshipFor($publisherDirectory, resolvedGame.author), resolvedGame.author === shelf.author)
        : resolvedGame.author === shelf.author
      applyPageMeta({
        canonical,
        description: desc,
        robots: authorVisible ? INDEX_ROBOTS : NOINDEX_ROBOTS,
        ogTitle: `${resolvedGame.name} · Iris Games`,
        ogDescription: desc,
        ogUrl: canonical,
      })
    } else if (!address || !loadingListing) {
      applyPageMeta({
        canonical: STORE_URL,
        description: STORE_DESCRIPTION,
        robots: NOINDEX_ROBOTS,
        ogTitle: 'Game listing · Iris Games',
        ogDescription: STORE_DESCRIPTION,
        ogUrl: STORE_URL,
      })
    }
  })

  onDestroy(() => {
    activeLaunch?.abort()
    activeLaunch = null
    clearTimeout(copyTimer)
    galleryPreloader.clear()
  })

  function closeLaunchModal() {
    activeLaunch?.abort()
    activeLaunch = null
    busy = false
    launchModalOpen = false
    launchMessage = ''
    progressLabel = ''
    progressValue = undefined
    progressDetail = ''
  }

  function onLaunchDialogClick(e: MouseEvent) {
    const dialog = launchDialog
    if (!dialog || e.target !== dialog) return
    const r = dialog.getBoundingClientRect()
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
      closeLaunchModal()
    }
  }

  function formatBytes(n: number) {
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB'
    if (n >= 1024) return Math.round(n / 1024) + ' KB'
    return n + ' B'
  }

  function handleProgress(request: AbortController, p: LoadProgress) {
    if (activeLaunch !== request || request.signal.aborted) return
    if (p.phase === 'discover') {
      progressLabel = 'Finding game files…'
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

  async function launchHaps() {
    const active = resolvedGame
    if (!active || busy) return
    if (
      listingSynced &&
      onResumeGame?.({
        author: active.author,
        packageName: active.packageName,
        releaseId: active.listing?.release.id,
        payload: active.listing?.payload,
      })
    ) {
      return
    }
    busy = true
    launchModalOpen = true
    launchMessage = ''
    progressLabel = 'Finding game…'
    progressValue = undefined
    progressDetail = ''
    const request = new AbortController()
    activeLaunch = request
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(GAME_DOWNLOAD_MS)])
      let targetListing = active.listing
      if (!listingSynced || !targetListing) {
        const found = await discoverGames(signal, { author: active.author, name: active.packageName }).catch(() => [])
        if (activeLaunch !== request || request.signal.aborted) return
        if (found[0] && (!targetListing || isNewerListing(found[0], targetListing))) {
          targetListing = found[0]
          fetchedListing = found[0]
          writeCachedListing(`${found[0].author}/${found[0].name}`, found[0])
          if (isStoreAuthorAllowed(found[0].author)) {
            cacheDiscoveredListings([found[0]])
            onListingUpdate?.(found[0])
          }
        }
        listingSynced = true
      }
      if (!targetListing) {
        launchMessage = 'This game couldn’t be found.'
        return
      }
      if (
        onResumeGame?.({
          author: targetListing.author,
          packageName: targetListing.name,
          releaseId: targetListing.release.id,
          payload: targetListing.payload,
        })
      ) {
        if (activeLaunch === request) launchModalOpen = false
        return
      }
      progressLabel = 'Opening ' + (targetListing.title || formatGameTitle(targetListing.name)) + '…'
      noteGameAction(viewer, active, 'open')
      const { files, source } = await downloadGame(targetListing, signal, (p) => handleProgress(request, p))
      if (source) releaseSourceVersion++
      signal.throwIfAborted()
      await play(files, playHref(targetListing), { listing: targetListing })
      if (activeLaunch === request) launchModalOpen = false
    } catch {
      if (activeLaunch === request && !request.signal.aborted) {
        launchMessage = 'Couldn’t open this game. Check the link or try again.'
      }
    } finally {
      request.abort()
      if (activeLaunch === request) {
        activeLaunch = null
        busy = false
        progressLabel = ''
        progressValue = undefined
        progressDetail = ''
      }
    }
  }

  async function copyUrl(kind: 'listing' | 'play' | 'remix', value: string) {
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
      if (lightboxCarousel) lightboxCarousel.navigate(-1)
      else previewIndex = (previewIndex + gallery.length - 1) % gallery.length
    } else if (e.key === 'ArrowRight' && gallery.length > 1) {
      e.preventDefault()
      if (lightboxCarousel) lightboxCarousel.navigate(1)
      else previewIndex = (previewIndex + 1) % gallery.length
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
      <h1>Game listing unavailable</h1>
      <p role="status">This game listing link is invalid.</p>
      <a class="secondary" href={gameLibrary} onclick={handleBackToStore}>Back to Store</a>
    </section>
  {:else if loadingListing && !resolvedGame}
    <section class="state-card">
      <h1>{formatGameTitle(address.name)}</h1>
      <ProgressBar label="Finding game listing…" />
    </section>
  {:else if !resolvedGame}
    <section class="state-card">
      <h1>{formatGameTitle(address.name)}</h1>
      <p role="status">{loadError || 'This game couldn’t be found.'}</p>
      <div class="state-actions">
        <button type="button" class="secondary" onclick={() => retryTick++}>Try again</button>
        <a class="secondary" href={gameLibrary} onclick={handleBackToStore}>Back to Store</a>
      </div>
    </section>
  {:else}
    {@const art = coverStyle(resolvedGame.key)}
    <section class="hero-card" aria-label="Game details">
      <div class="cover-wrap">
        {#if resolvedGame.cover && !failedCover}
          {#if isListingImage(resolvedGame.cover)}
            <span class="cover-slot">
              <ProxyImg
                src={resolvedGame.cover}
                alt=""
                ariaHidden={true}
                width={150}
                height={176}
                square={true}
                {imgProxy}
                loadOriginalIfProxyFails={false}
                class="cover-img"
                onError={() => (failedCover = true)}
              />
            </span>
          {:else}
            <img class="cover-img-local" alt="" src={resolvedGame.cover} width="150" height="176" />
          {/if}
        {:else}
          <span
            class="cover-art"
            aria-hidden="true"
            style="background: linear-gradient(145deg, {art.from}, {art.to})"
          >
            <svg viewBox="0 0 64 64" width="48" height="48" fill="none">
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
      </div>

      <div class="hero-body">
        <h1>{resolvedGame.name}</h1>
        <div class="pub-row">
          {#if publisherHref}
            <a
              class="pub-trigger"
              href={publisherHref}
              onclick={(e) => {
                if (onOpenProfile && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0) {
                  e.preventDefault()
                  onOpenProfile(resolvedGame.author, resolvedGame.publisher)
                }
              }}
            >
              <Publisher
                pubkey={resolvedGame.author}
                profile={$publisherDirectory.profiles.get(resolvedGame.author)}
                relationship={relationshipFor($publisherDirectory, resolvedGame.author)}
                fallback={resolvedGame.publisher}
                favorite={$userRelations.favorites.has(resolvedGame.author)}
                size={22}
              />
            </a>
          {:else}
            <Publisher
              pubkey={resolvedGame.author}
              profile={$publisherDirectory.profiles.get(resolvedGame.author)}
              relationship={relationshipFor($publisherDirectory, resolvedGame.author)}
              fallback={resolvedGame.publisher}
              favorite={$userRelations.favorites.has(resolvedGame.author)}
              size={22}
            />
          {/if}
          {#if canTipCreator}
            <TipButton
              totalSats={tipSummary.totalSats}
              tipCount={tipSummary.tipCount}
              rates={tipRates}
              label="Tip"
              size="sm"
              variant="subtle"
              onclick={() => { tipModalOpen = true }}
              testId="game-tip-button"
            />
          {:else if tipSummary.totalSats > 0}
            <TipButton
              totalSats={tipSummary.totalSats}
              tipCount={tipSummary.tipCount}
              rates={tipRates}
              size="sm"
              variant="subtle"
              disabled
              testId="game-tip-count"
            />
          {/if}
        </div>
        <div class="tags">
          <span class="tag-pill">{resolvedGame.genre}</span>
          {#if resolvedGame.mode && resolvedGame.mode !== versionLabel}
            <span class="tag-pill">{resolvedGame.mode}</span>
          {/if}
          {#if versionLabel || updatedLabel}
            <span class="release-meta" data-testid="game-release-meta">
              {#if versionLabel}
                <span class="version-label">{versionLabel}</span>
              {/if}
              {#if versionLabel && updatedLabel}
                <span class="meta-sep" aria-hidden="true">·</span>
              {/if}
              {#if updatedLabel && updatedIso}
                <time class="updated-date" datetime={updatedIso} title={updatedTooltip}>{updatedLabel}</time>
              {/if}
            </span>
          {/if}
        </div>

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
              Play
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

          {#if publisherPubkey && resolvedGame.packageName}
            <button
              type="button"
              class="secondary like-btn"
              class:liked={isGameLiked}
              aria-pressed={isGameLiked}
              aria-label={isGameLiked
                ? `Unlike ${resolvedGame.name}${gameLikeCount ? ` (${gameLikeCount})` : ''}`
                : `Like ${resolvedGame.name}${gameLikeCount ? ` (${gameLikeCount})` : ''}`}
              title={isGameLiked ? 'Remove public like' : 'Public like'}
              disabled={gameLikeBusy}
              data-testid="game-like-button"
              onclick={handleGameLikeClick}
            >
              <Icon name={isGameLiked ? 'saved' : 'heart'} size={17} />
              <span>{gameLikeCount > 0 ? gameLikeCount : 'Like'}</span>
            </button>
          {/if}

          <button
            type="button"
            class="secondary favorite-btn"
            class:favorited={isSaved}
            aria-pressed={isSaved}
            title={isSaved ? 'Remove private favorite' : 'Favorite privately on this device'}
            onclick={() => onToggleSave(resolvedGame)}
          >
            <CopyLabel
              copied={isSaved}
              icon="starOutline"
              copiedIcon="star"
              iconSize={17}
              label="Favorite"
              copiedLabel="Favorited"
            />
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
        {#if likeError}
          <p class="like-error" role="alert">{likeError}</p>
        {/if}
      </div>
    </section>

    <section class="playtime-card" aria-label="Your playtime">
      <div class="card-head">
        <h2><Icon name="clock" size={17} />Your playtime</h2>
        <a class="manage-link" href={settingsRoute} onclick={handleOpenSettings}>
          <Icon name="settings" size={15} />
          Settings
        </a>
      </div>
      <div class="playtime-stats">
        <div class="stat">
          <span class="stat-label">Active time</span>
          <strong class="stat-value" class:lime={(playEntry?.playSeconds ?? 0) > 0}>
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

    {#if gallery.length}
      <section class="panel" aria-label="Screenshots">
        <div class="shots-head">
          <h2>Screenshots</h2>
          {#if shotsScroll.scrollable}
            <div class="shots-nav">
              <button
                type="button"
                class="strip-btn"
                aria-label="Scroll screenshots left"
                disabled={!shotsScroll.canScrollLeft}
                onclick={() => scrollStripByPage(shotsStrip, -1)}
              >
                <Icon name="left" size={15} />
              </button>
              <button
                type="button"
                class="strip-btn"
                aria-label="Scroll screenshots right"
                disabled={!shotsScroll.canScrollRight}
                onclick={() => scrollStripByPage(shotsStrip, 1)}
              >
                <Icon name="right" size={15} />
              </button>
            </div>
          {/if}
        </div>
        <div
          class="shots"
          class:scrollable={shotsScroll.scrollable}
          class:dragging={shotsScroll.dragging}
          role="region"
          aria-label="Screenshots"
          data-testid="screenshots-strip"
          bind:this={shotsStrip}
          use:horizontalDragScroll={{
            key: gallery.length,
            onStateChange: (next) => {
              shotsScroll = next
            },
          }}
        >
          {#each gallery as shot, i (shot)}
            <button
              type="button"
              class="shot"
              aria-label={`View ${resolvedGame.name} screenshot ${i + 1}`}
              onclick={() => (previewIndex = i)}
            >
              {#if isListingImage(shot)}
                <ProxyImg
                  src={shot}
                  alt={`${resolvedGame.name} screenshot ${i + 1}`}
                  width={520}
                  height={292}
                  {imgProxy}
                  loadOriginalIfProxyFails={false}
                  class="shot-img"
                />
              {:else}
                <img
                  class="shot-img"
                  src={shot}
                  alt={`${resolvedGame.name} screenshot ${i + 1}`}
                  width="520"
                  height="292"
                  draggable="false"
                />
              {/if}
            </button>
          {/each}
        </div>
      </section>
    {/if}

    <section class="panel about-panel" aria-label="About this game">
      <h2>About</h2>
      {#if showSummaryLead && resolvedGame.description}
        <p class="desc-lead">{resolvedGame.description}</p>
      {/if}
      <MarkdownContent text={aboutText} {onOpenProfile} />
      <div class="links-row">
        <button type="button" class="link-chip" onclick={() => copyUrl('listing', listingUrl)}>
          <CopyLabel
            copied={copiedKind === 'listing'}
            icon="copy"
            iconSize={15}
            label="Copy listing link"
            copiedLabel="Listing link copied"
          />
        </button>
        <button type="button" class="link-chip" onclick={() => copyUrl('play', directPlayUrl)}>
          <CopyLabel
            copied={copiedKind === 'play'}
            icon="share"
            iconSize={15}
            label="Copy direct play URL"
            copiedLabel="Direct play URL copied"
          />
        </button>
        {#if nativePlayUrl}
          <a class="link-chip" href={nativePlayUrl} title="Requires the Iris Games app">Open in app</a>
        {/if}
        {#if remixPrompt}
          <button
            type="button"
            class="link-chip"
            title="Copy a prompt for your AI agent to remix this game"
            data-testid="game-remix-button"
            onclick={() => copyUrl('remix', remixPrompt)}
          >
            <CopyLabel
              copied={copiedKind === 'remix'}
              icon="spark"
              iconSize={15}
              label="Remix with AI"
              copiedLabel="Prompt copied"
            />
          </button>
        {/if}
        {#if sourceWebUrl}
          <a
            class="link-chip"
            href={sourceWebUrl}
            target="_blank"
            rel="noopener noreferrer"
            title="View source repository"
            data-testid="game-source-link"
          >
            Source
            <Icon name="external" size={14} />
          </a>
        {/if}
        {#if packageUrl}
          <a
            class="link-chip"
            href={packageUrl}
            target="_blank"
            rel="noopener noreferrer"
            title={sourceWebUrl ? 'View Haps package and releases' : 'View Haps package, releases, and source'}
            data-testid="game-package-link"
          >
            Package
            <Icon name="external" size={14} />
          </a>
        {/if}
      </div>
    </section>

    {#if rankedSessions.length}
      <section class="panel sessions-card" aria-label="Open sessions">
        <div class="card-head">
          <h2>
            <Icon name="friends" size={17} />
            Open sessions
            <span class="sessions-count">{rankedSessions.length}</span>
          </h2>
        </div>
        <div class="sessions-list">
          {#each rankedSessions as session (session.id)}
            <a
              class="session-row"
              href={session.joinUrl}
              onclick={(e) => {
                if (
                  onOpenProfile &&
                  !session.anonymous &&
                  e.target instanceof Element &&
                  e.target.closest('[data-publisher]')
                ) {
                  e.preventDefault()
                  onOpenProfile(session.host)
                  return
                }
                noteGameAction(viewer, resolvedGame, 'open')
              }}
            >
              <div class="session-info">
                <div class="session-top">
                  {#if session.anonymous}
                    <strong class="session-anon">Browser host</strong>
                  {:else}
                    <Publisher
                      pubkey={session.host}
                      profile={$publisherDirectory.profiles.get(session.host)}
                      relationship={relationshipFor($publisherDirectory, session.host)}
                      favorite={$userRelations.favorites.has(session.host)}
                      size={22}
                    />
                  {/if}
                  <span class="session-pill" class:social={session.access !== 'open'}>
                    {accessLabel(session.access)}
                  </span>
                </div>
                <span class="session-meta">{session.players} / {session.maxPlayers} players</span>
              </div>
              <span class="session-join">Join <Icon name="right" size={16} /></span>
            </a>
          {/each}
        </div>
      </section>
    {/if}

    {#if publisherPubkey && resolvedGame.packageName}
      <GameComments
        publisher={publisherPubkey}
        packageName={resolvedGame.packageName}
        version={resolvedGame.version}
        releaseId={resolvedGame.listing?.release.id ?? ''}
        {viewer}
        {viewerName}
        {onOpenProfile}
        {onSignIn}
      />
    {/if}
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
        if (e.target === e.currentTarget && !lightboxCarousel?.isClickSuppressed()) {
          previewIndex = null
        }
      }}
    >
      <div class="lightbox-frame">
        <div class="lightbox-stage">
          <SwipeCarousel
            bind:this={lightboxCarousel}
            items={gallery}
            index={previewIndex}
            keyOf={(shot) => shot}
            testId="screenshot-carousel"
            class="lightbox-carousel"
            slideClass="lightbox-slide"
            onIndexChange={(next) => (previewIndex = next)}
          >
            {#snippet slide(entry)}
              {#if isListingImage(entry.item)}
                <ProxyImg
                  src={entry.item}
                  alt={`${resolvedGame?.name ?? 'Game'} screenshot ${entry.index + 1}`}
                  width={LIGHTBOX_WIDTH}
                  height={LIGHTBOX_HEIGHT}
                  {imgProxy}
                  loadOriginalIfProxyFails={false}
                  loading="eager"
                  class={entry.position === 0 ? 'lightbox-img' : 'lightbox-img-preload'}
                />
              {:else}
                <img
                  class={entry.position === 0 ? 'lightbox-img' : 'lightbox-img-preload'}
                  src={entry.item}
                  alt={`${resolvedGame?.name ?? 'Game'} screenshot ${entry.index + 1}`}
                  draggable="false"
                />
              {/if}
            {/snippet}
          </SwipeCarousel>
        </div>
        <div class="lightbox-bar">
          {#if gallery.length > 1}
            <button
              type="button"
              class="lb-btn"
              aria-label="Previous screenshot"
              onclick={() => lightboxCarousel?.navigate(-1)}
              ><Icon name="left" size={16} /></button
            >
            <span>{previewIndex + 1} / {gallery.length}</span>
            <button
              type="button"
              class="lb-btn"
              aria-label="Next screenshot"
              onclick={() => lightboxCarousel?.navigate(1)}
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

  {#if launchModalOpen && resolvedGame}
    <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_noninteractive_element_interactions -->
    <dialog
      class="launch-dialog"
      bind:this={launchDialog}
      onclick={onLaunchDialogClick}
      oncancel={(e) => {
        e.preventDefault()
        closeLaunchModal()
      }}
      onclose={closeLaunchModal}
      aria-label={'Open ' + resolvedGame.name}
    >
      <header class="launch-head">
        <h2>{resolvedGame.name}</h2>
        <button type="button" class="launch-close" aria-label="Close" onclick={closeLaunchModal}>
          <Icon name="close" size={16} />
        </button>
      </header>
      {#if busy && progressLabel}
        <div class="launch-progress">
          <ProgressBar label={progressLabel} value={progressValue} detail={progressDetail} />
        </div>
      {/if}
      {#if launchMessage}
        <p class="launch-status" role="status">{launchMessage}</p>
      {/if}
      {#if !busy && launchMessage}
        <button type="button" class="primary launch-retry" onclick={launchHaps}>Try again</button>
      {/if}
    </dialog>
  {/if}
</div>

{#if publisherPubkey && resolvedGame && tipModalOpen}
  <TipModal
    open={tipModalOpen}
    recipientPubkey={publisherPubkey}
    profile={publisherProfile}
    recipientName={resolvedGame.publisher}
    targetLabel={resolvedGame.name}
    eventCoordinate={gameCoordinate}
    eventKind={GAME_LISTING_KIND}
    eventId={resolvedGame.listing?.headId ?? null}
    relays={directoryRelays}
    rates={tipRates}
    sharedWallet={gamesSharedWallet}
    signEvent={tipSigner}
    signAnonymousEvent={signAnonymousTip}
    {imgProxy}
    loadOriginalIfProxyFails={false}
    watchReceipt={(inv, onPaid) => watchGamesTipReceipt(publisherPubkey, gameCoordinate, inv, onPaid)}
    onSuccess={(res) => {
      if (res.visibility !== 'direct') tipWatcher?.recordLocalTip(res.amountSats)
    }}
    onClose={() => { tipModalOpen = false }}
  />
{/if}

<style>
  .listing-page {
    max-width: 900px;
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
    border-radius: 999px;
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

  .hero-card,
  .playtime-card,
  .panel,
  .state-card {
    background: #15172a;
    border-radius: 22px;
    box-shadow: inset 0 0 0 1px #ffffff12;
    padding: 22px;
    --pub-ring: #15172a;
  }

  .state-card {
    display: grid;
    gap: 14px;
    justify-items: start;
    align-content: center;
    min-height: 214px;
  }
  .state-actions {
    display: flex;
    gap: 10px;
    flex-wrap: wrap;
  }

  .hero-card {
    display: flex;
    align-items: flex-start;
    gap: 24px;
  }
  .cover-wrap {
    flex: 0 0 auto;
  }
  .cover-slot,
  .cover-img-local,
  .cover-art {
    width: 142px;
    height: 168px;
    border-radius: 14px;
    object-fit: cover;
    display: block;
    box-shadow: inset 0 0 0 1px #ffffff1a;
  }
  .cover-slot {
    overflow: hidden;
    background: #0e1021;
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
    gap: 8px;
  }
  .cover-art span {
    font-size: 14px;
    font-weight: 700;
    letter-spacing: 0.14em;
  }

  .hero-body {
    min-width: 0;
    flex: 1;
    display: grid;
    gap: 12px;
  }
  h1 {
    margin: 0;
    font-size: clamp(28px, 4.2vw, 40px);
    font-weight: 700;
    letter-spacing: -0.04em;
    line-height: 1.08;
    overflow-wrap: anywhere;
  }
  .pub-row {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: nowrap;
    min-height: 32px;
    color: #c2c5df;
    font-size: 15px;
    min-width: 0;
  }
  .pub-row :global(.iris-tip-btn) {
    flex: none;
  }
  .pub-trigger {
    display: inline-flex;
    align-items: center;
    padding: 3px 9px 3px 4px;
    margin-left: -4px;
    border: 0;
    border-radius: 999px;
    background: transparent;
    color: inherit;
    text-decoration: none;
    font: inherit;
    cursor: pointer;
    min-width: 0;
    overflow: hidden;
    max-width: 100%;
    transition: background 0.14s, color 0.14s;
  }
  .pub-trigger:hover {
    background: #ffffff12;
    color: #fff;
  }
  .pub-trigger:focus-visible {
    outline: 2px solid var(--lime);
    outline-offset: 2px;
  }
  .tags {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .tag-pill {
    background: #ffffff0c;
    padding: 5px 12px;
    font-size: 13px;
    border-radius: 999px;
    color: #dadaee;
  }
  .release-meta {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    column-gap: 6px;
    row-gap: 2px;
    padding-left: 2px;
    font-size: 13.5px;
    color: var(--soft);
    max-width: 100%;
    overflow-wrap: anywhere;
  }
  .version-label {
    color: #c8cbe4;
    font-weight: 520;
    font-variant-numeric: tabular-nums;
  }
  .meta-sep {
    opacity: 0.55;
  }
  .updated-date {
    color: var(--soft);
    font-variant-numeric: tabular-nums;
  }

  .actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    margin-top: 4px;
  }
  .primary,
  .secondary,
  .link-chip {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    border: 0;
    border-radius: 999px;
    text-decoration: none;
    cursor: pointer;
    font: inherit;
    transition: background 0.15s, color 0.15s;
  }
  .primary {
    height: 46px;
    padding: 0 26px;
    background: var(--lime);
    color: #101523;
    font-size: 16px;
    font-weight: 660;
  }
  .primary:hover:not(:disabled) {
    background: #e5ffa8;
  }
  .primary:disabled {
    opacity: 0.6;
    cursor: wait;
  }
  .secondary {
    height: 44px;
    padding: 0 18px;
    background: #ffffff10;
    color: #eef0fb;
    box-shadow: inset 0 0 0 1px #ffffff1a;
    font-size: 15px;
    font-weight: 560;
  }
  .secondary:hover {
    background: #ffffff1f;
  }
  .like-btn {
    min-width: 90px;
    font-variant-numeric: tabular-nums;
  }
  .like-btn:disabled {
    opacity: 0.6;
    cursor: wait;
  }
  .secondary.liked {
    color: #ff87a7;
    box-shadow: inset 0 0 0 1px #ff87a74d;
    background: #ff87a714;
  }
  .favorite-btn {
    min-width: 128px;
  }
  .secondary.favorited {
    color: #ffd45e;
    box-shadow: inset 0 0 0 1px #ffd45e4d;
    background: #ffd45e14;
  }
  .like-error {
    margin: 4px 0 0;
    font-size: 13.5px;
    color: #ff8c9e;
  }
  .launch-dialog {
    box-sizing: border-box;
    background: #14162d;
    border: 1px solid #ffffff24;
    border-radius: 22px;
    color: #fff;
    width: min(385px, 90vw);
    margin: clamp(16px, 10dvh, 84px) auto auto;
    padding: 22px;
    max-height: calc(100dvh - 2 * clamp(16px, 10dvh, 84px));
    font:
      450 16px/1.45 var(--font-ui, 'Outfit Variable', 'Outfit Fallback', sans-serif);
    overflow-wrap: anywhere;
  }
  .launch-dialog:focus {
    outline: none;
  }
  .launch-dialog::backdrop {
    background: #03041ab8;
    backdrop-filter: blur(8px);
  }
  .launch-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .launch-head h2 {
    margin: 0;
    font-size: 24px;
    line-height: 1.15;
    letter-spacing: -0.03em;
  }
  .launch-close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 34px;
    height: 34px;
    border-radius: 50%;
    border: 0;
    background: #ffffff0b;
    color: #fff;
    cursor: pointer;
    flex-shrink: 0;
  }
  .launch-close:hover {
    background: #ffffff1a;
  }
  .launch-progress {
    margin-top: 18px;
  }
  .launch-status {
    margin: 18px 0;
    color: #d7d9ee;
    font-size: 15px;
  }
  .launch-retry {
    width: 100%;
    justify-content: center;
  }

  .playtime-card {
    display: grid;
    gap: 14px;
    background: linear-gradient(135deg, #171a30, #131527);
  }
  .sessions-card {
    display: grid;
    gap: 14px;
  }
  .sessions-count {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 22px;
    height: 22px;
    padding: 0 7px;
    border-radius: 999px;
    background: #d5ff7824;
    color: var(--lime);
    font-size: 12.5px;
    font-weight: 680;
  }
  .sessions-list {
    display: grid;
    gap: 10px;
  }
  .session-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 14px;
    border-radius: 15px;
    background: #ffffff0a;
    box-shadow: inset 0 0 0 1px #ffffff12;
    color: inherit;
    text-decoration: none;
    --pub-ring: #202237;
    transition: background 0.15s, box-shadow 0.15s;
  }
  .session-row:hover {
    background: #ffffff16;
    box-shadow: inset 0 0 0 1px #d5ff7866;
    --pub-ring: #2b2e45;
  }
  .session-info {
    min-width: 0;
    flex: 1;
    display: grid;
    gap: 5px;
  }
  .session-top {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    min-width: 0;
  }
  .session-anon {
    font-size: 15px;
    font-weight: 600;
  }
  .session-pill {
    font-size: 12px;
    padding: 2px 8px;
    border-radius: 999px;
    background: #d5ff7822;
    color: var(--lime);
    font-weight: 600;
  }
  .session-pill.social {
    background: #3ec1ff22;
    color: #7cd5ff;
  }
  .session-meta {
    font-size: 13.5px;
    color: var(--soft);
  }
  .session-join {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--lime);
    font-size: 14px;
    font-weight: 650;
    white-space: nowrap;
    flex: none;
  }
  .card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .panel > h2,
  .shots-head h2,
  .card-head h2 {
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
    border-radius: 999px;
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
    background: #0d0f1f;
    border-radius: 14px;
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
  .stat-value.lime {
    color: var(--lime);
  }
  .playtime-note {
    margin: 0;
    font-size: 13px;
    color: var(--soft);
  }

  .panel {
    display: grid;
    gap: 14px;
  }
  .shots-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    min-height: 32px;
  }
  .shots-nav {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .strip-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    border-radius: 50%;
    border: 0;
    background: #ffffff10;
    color: inherit;
    flex: none;
    transition: background 0.15s;
  }
  .strip-btn:disabled {
    opacity: 0.35;
  }
  .strip-btn:enabled {
    cursor: pointer;
  }
  .strip-btn:enabled:hover {
    background: #ffffff24;
  }
  .strip-btn:focus-visible {
    outline: 2px solid var(--lime);
    outline-offset: -2px;
  }
  .shots {
    display: flex;
    gap: 12px;
    overflow-x: auto;
    scrollbar-width: none;
    overscroll-behavior-x: contain;
    scroll-snap-type: x proximity;
    -webkit-overflow-scrolling: touch;
  }
  .shots::-webkit-scrollbar {
    display: none;
  }
  .shots.scrollable {
    cursor: grab;
    user-select: none;
    -webkit-user-select: none;
  }
  .shots.scrollable .shot {
    cursor: grab;
  }
  .shots.dragging {
    scroll-snap-type: none;
    cursor: grabbing;
  }
  .shots.dragging .shot {
    cursor: grabbing;
  }
  .shot {
    padding: 0;
    border: 0;
    border-radius: 14px;
    overflow: hidden;
    background: #0a0c1b;
    box-shadow: inset 0 0 0 1px #ffffff1f;
    flex: 0 0 auto;
    scroll-snap-align: start;
    height: 170px;
    width: 302px;
    cursor: pointer;
  }
  .shot :global(.shot-img),
  .shot .shot-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    -webkit-user-drag: none;
    user-select: none;
  }
  .shot:hover {
    box-shadow: inset 0 0 0 1.5px var(--lime);
  }

  .desc-lead {
    margin: 0;
    color: #eef0fb;
    font-size: 15px;
    font-weight: 520;
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  .links-row {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    padding-top: 4px;
  }
  .link-chip {
    padding: 7px 13px;
    font-size: 13px;
    font-weight: 560;
    background: #ffffff0a;
    color: #d6d8ed;
    box-shadow: inset 0 0 0 1px #ffffff14;
  }
  .link-chip:hover {
    background: #ffffff18;
    color: #fff;
  }

  .lightbox {
    position: fixed;
    inset: 0;
    background: #03041ad9;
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
    width: min(92vw, 1080px);
    max-height: 90dvh;
  }
  .lightbox-stage {
    position: relative;
    width: 100%;
    aspect-ratio: 16 / 9;
    max-height: calc(90dvh - 56px);
  }
  .lightbox-stage :global(.lightbox-carousel) {
    width: 100%;
    height: 100%;
    border-radius: 14px;
  }
  .lightbox-stage :global(.lightbox-slide) {
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .lightbox-stage :global(.lightbox-img),
  .lightbox-stage :global(.lightbox-img-preload) {
    max-width: 100%;
    max-height: 100%;
    width: auto;
    height: auto;
    object-fit: contain;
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
    .hero-card,
    .playtime-card,
    .panel,
    .state-card {
      padding: 16px;
      border-radius: 18px;
    }
    .hero-card {
      gap: 14px;
    }
    .cover-slot,
    .cover-img-local,
    .cover-art {
      width: 92px;
      height: 112px;
      border-radius: 11px;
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
    .shot {
      width: min(260px, 76vw);
      height: 148px;
    }
    .primary {
      height: 42px;
      padding: 0 20px;
      font-size: 15px;
    }
    .secondary {
      height: 42px;
      padding: 0 14px;
      font-size: 14px;
    }
  }
  @media (max-width: 360px) {
    .release-meta {
      flex-direction: column;
      align-items: flex-start;
      gap: 2px;
    }
    .meta-sep {
      display: none;
    }
  }
</style>
