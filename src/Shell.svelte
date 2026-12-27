<script lang="ts">
  import { onMount, tick, untrack, type Component } from 'svelte'
  import Icon from './Icon.svelte'
  import P2PBandwidthPill from './P2PBandwidthPill.svelte'
  import {
    initNavScroll,
    pushHistoryEntry,
    replaceHistoryEntry,
    restorePoppedScroll,
  } from './nav-scroll'
  import {
    ACTIVE_SESSION_STORAGE_KEY,
    activeSessionLabel,
    clearActiveSession,
    readActiveSession,
    saveActiveSession,
    type ActiveSessionRecord,
  } from './active-session'
  import {
    HOST_SESSION_STORAGE_PREFIX,
    clearStoredHostSession,
    readStoredHostSession,
  } from './sandbox/host-session'
  import { gameLibrary } from './entries'
  import type { GameInput, LaunchMeta, PreparedSandbox } from './game-import'
  import {
    GAME_DOWNLOAD_MS,
    cacheDiscoveredListings,
    downloadGame,
    isNewerListing,
    isNewerPlayableRelease,
    listingReleaseKey,
    removeCachedListing,
    subscribeGameListing,
    type Listing,
  } from './haps'
  import { setActivePlayerRunning, type PlayerSessionState, type PlayerStatePatch } from './player-host'
  import {
    classifyRoute,
    isCreatePath,
    isDockableMenuRoute,
    isSameOriginUrl,
    packageIdentity,
    playerMatchesGameAddress,
    playerMatchesRoute,
    shouldReplaceHistoryForLaunch,
    type ClassifiedRoute,
  } from './router'
  import { extractHashParam, extractSessionHash, parsePathRoute, withHashParam } from './haps-address'
  import { p2pActivity } from './p2p-policy'
  import { isStoreAuthorAllowed } from './publisher-directory'
  import { friendChatStore } from './friend-chat'

  type PlayerSpec = {
    id: number
    kind: 'sandbox' | 'watch'
    key: string
    url: string
    returnUrl?: string
    local: boolean
    author?: string
    packageName?: string
    nhash?: string
    hash: string
    title: string
    listing?: Listing
    pinnedVersion?: boolean
    dockable: boolean
    muted: boolean
    toggleMute: (() => void) | null
    sessionState: PlayerSessionState
    hosting?: boolean
    gameId?: string
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    component: Component<any>
    props: Record<string, unknown>
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type InitialSubView = { view: 'create' | 'settings' | 'listing' | 'profile'; component: Component<any> }
  let {
    initialStore = null,
    initialSubView = null,
  }: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    initialStore?: Component<any> | null
    initialSubView?: InitialSubView | null
  } = $props()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let storeComponent = $state.raw<Component<any> | null>(untrack(() => initialStore))
  let showStore = $state(untrack(() => Boolean(initialStore)))
  let routeTick = $state(0)
  let currentRoute = $state.raw<ClassifiedRoute>(classifyRoute(location))
  let activePlayer = $state.raw<PlayerSpec | null>(null)
  let playerMinimized = $state(false)
  let availableUpdate = $state.raw<Listing | null>(null)
  let dismissedUpdateKey = $state('')
  let updatingPlayer = $state(false)
  let updateError = $state('')
  let latestListing = $state.raw<Listing | null>(null)
  let updateAbort: AbortController | null = null

  function readVerifiedActiveSession(): ActiveSessionRecord | null {
    const session = readActiveSession()
    if (session?.kind === 'host' && session.gameId && !readStoredHostSession(session.gameId)) {
      clearActiveSession()
      return null
    }
    return session
  }

  let savedSession = $state.raw<ActiveSessionRecord | null>(readVerifiedActiveSession())
  const showResumeDock = $derived(
    Boolean(!activePlayer && savedSession && isDockableMenuRoute(currentRoute)),
  )
  const updateWatchKey = $derived(
    activePlayer &&
      !activePlayer.local &&
      !activePlayer.pinnedVersion &&
      activePlayer.kind === 'sandbox' &&
      activePlayer.listing
      ? `${activePlayer.id}:${activePlayer.listing.author}/${activePlayer.listing.name}`
      : '',
  )
  const updateLabel = $derived.by(() => {
    if (!availableUpdate) return ''
    const currentVersion = activePlayer?.listing?.version
    if (availableUpdate.version && availableUpdate.version !== currentVersion) {
      return `Update v${availableUpdate.version}`
    }
    return 'New update'
  })
  const showFloatingUpdate = $derived(
    Boolean(availableUpdate && listingReleaseKey(availableUpdate) !== dismissedUpdateKey),
  )
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let callDockComponent = $state.raw<Component<any> | null>(null)

  function persistActivePlayer(player: PlayerSpec | null) {
    if (!player || player.local || player.kind !== 'sandbox' || player.sessionState !== 'active') return
    const saved = saveActiveSession({
      url: player.url,
      title: player.title,
      kind: player.hosting ? 'host' : undefined,
      gameId: player.gameId,
    })
    if (saved) savedSession = saved
  }

  function clearSavedSession() {
    clearActiveSession()
    savedSession = null
  }

  function resumeSavedSession() {
    const session = readVerifiedActiveSession()
    if (!session) {
      savedSession = null
      return
    }
    navigate(session.url)
  }

  function dismissSavedSession() {
    if (savedSession?.kind === 'host' && savedSession.gameId) {
      clearStoredHostSession(savedSession.gameId)
    }
    clearSavedSession()
  }

  $effect(() => {
    const player = activePlayer
    if (!player || player.local || player.kind !== 'sandbox' || player.sessionState !== 'active') return
    const timer = setInterval(() => {
      persistActivePlayer(activePlayer)
    }, 60_000)
    return () => clearInterval(timer)
  })

  $effect(() => {
    const session = savedSession
    if (!session || activePlayer) return
    const remaining = session.expiresAt - Date.now()
    if (remaining <= 0) {
      clearSavedSession()
      return
    }
    const timer = setTimeout(() => {
      savedSession = readVerifiedActiveSession()
    }, Math.min(remaining, 2_147_483_647))
    return () => clearTimeout(timer)
  })

  $effect(() => {
    if ($friendChatStore.active && !callDockComponent) {
      void import('./FriendCallDock.svelte')
        .then((m) => {
          callDockComponent = m.default
        })
        .catch(() => {})
    }
  })

  $effect(() => {
    setActivePlayerRunning(Boolean(activePlayer))
    return () => setActivePlayerRunning(false)
  })

  $effect(() => {
    p2pActivity.setForegroundGame(Boolean(activePlayer && !playerMinimized))
    return () => p2pActivity.setForegroundGame(false)
  })

  $effect(() => {
    const watchKey = updateWatchKey
    updateAbort?.abort()
    updateAbort = null
    availableUpdate = null
    dismissedUpdateKey = ''
    updatingPlayer = false
    updateError = ''
    if (!watchKey) return
    const currentListing = untrack(() => activePlayer?.listing)
    const playerId = untrack(() => activePlayer?.id)
    if (!currentListing || playerId === undefined) return
    let closed = false
    let sub: { close: () => void } | undefined
    const stopSub = () => {
      sub?.close()
      sub = undefined
    }
    const startSub = () => {
      stopSub()
      if (closed || document.hidden) return
      sub = subscribeGameListing(
        { author: currentListing.author, name: currentListing.name },
        {
          onListing(found) {
            if (closed || untrack(() => activePlayer?.id) !== playerId) return
            if (isStoreAuthorAllowed(found.author)) {
              cacheDiscoveredListings([found])
              latestListing = found
            }
            if (isNewerPlayableRelease(found, currentListing)) {
              const existing = untrack(() => availableUpdate)
              if (!existing || isNewerListing(found, existing)) {
                availableUpdate = found
                updateError = ''
                if (untrack(() => dismissedUpdateKey) && dismissedUpdateKey !== listingReleaseKey(found)) {
                  dismissedUpdateKey = ''
                }
              }
            }
          },
          onRemoved(info) {
            if (closed || untrack(() => activePlayer?.id) !== playerId) return
            if (info.updatedAt >= currentListing.updatedAt) {
              availableUpdate = null
              removeCachedListing(currentListing.author, currentListing.name)
            }
          },
        },
        {
          includeIndex: false,
          cache: 'network-only',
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
      closed = true
      stopSub()
      updateAbort?.abort()
      updateAbort = null
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('online', onOnline)
    }
  })

  async function applyPlayerUpdate() {
    const current = activePlayer
    const nextListing = availableUpdate
    if (!current || !nextListing || updatingPlayer) return
    const playerId = current.id
    const controller = new AbortController()
    updateAbort?.abort()
    updateAbort = controller
    updatingPlayer = true
    updateError = ''
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(GAME_DOWNLOAD_MS)])
      const { files } = await downloadGame(nextListing, signal)
      signal.throwIfAborted()
      const prepared = await (await import('./game-import')).prepare(files)
      signal.throwIfAborted()
      if (activePlayer?.id !== playerId) return
      const nextId = nextPlayerId++
      const returnUrl = current.returnUrl ?? gameLibrary
      const nextUrl =
        current.local || playerMinimized ? current.url : location.pathname + location.search + location.hash
      const nextHash = playerMinimized ? current.hash : extractSessionHash(location.hash)
      const nextSpec: PlayerSpec = {
        ...current,
        id: nextId,
        url: nextUrl,
        returnUrl,
        hash: nextHash,
        title: prepared.sandbox.spec.title,
        listing: nextListing,
        dockable: false,
        muted: false,
        toggleMute: null,
        sessionState: 'loading',
        props: {
          bundle: prepared.sandbox,
          gameAddress: { author: nextListing.author, name: nextListing.name },
          onQuit: () => quitPlayer(nextId, returnUrl),
        },
      }
      availableUpdate = null
      dismissedUpdateKey = ''
      updatingPlayer = false
      updateError = ''
      activePlayer = nextSpec
      playerMinimized = false
      showStore = false
    } catch {
      if (updateAbort === controller && !controller.signal.aborted && activePlayer?.id === playerId) {
        updateError = 'Couldn’t load update. Try again.'
      }
    } finally {
      if (updateAbort === controller) {
        updateAbort = null
        updatingPlayer = false
      }
    }
  }

  function dismissPlayerUpdate() {
    if (availableUpdate) {
      dismissedUpdateKey = listingReleaseKey(availableUpdate)
    }
  }

  let generation = 0
  let nextPlayerId = 1
  let lastPopKey = ''

  function currentHistoryKey(): string {
    const localId =
      history.state && typeof history.state === 'object' && 'irisLocalPlayer' in history.state
        ? String((history.state as { irisLocalPlayer?: unknown }).irisLocalPlayer ?? '')
        : ''
    return location.pathname + location.search + location.hash + '|' + localId
  }

  async function ensureStoreLoaded() {
    if (!storeComponent) {
      const { default: Games } = await import('./Games.svelte')
      storeComponent = Games
    }
  }

  async function loadDevSandboxBundle(): Promise<PreparedSandbox> {
    const res = await fetch('./sandbox/game.json', { credentials: 'omit', cache: 'no-store' })
    if (!res.ok) throw Error('No local wasm-v1 sandbox project served.')
    const manifestBytes = new Uint8Array(await res.arrayBuffer())
    const { parseSandbox } = await import('./sandbox/spec')
    const spec = parseSandbox(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes))
    const files = new Map<string, Uint8Array>([['game.json', manifestBytes]])
    const wasmRes = await fetch('./sandbox/game.wasm', { credentials: 'omit', cache: 'no-store' })
    if (!wasmRes.ok) throw Error('Missing game.wasm.')
    files.set('game.wasm', new Uint8Array(await wasmRes.arrayBuffer()))
    const isHtmlFallback = (response: Response) =>
      (response.headers.get('content-type') || '').toLowerCase().includes('text/html')
    for (const path of spec.assets) {
      const aRes = await fetch('./sandbox/' + path, { credentials: 'omit', cache: 'no-store' })
      if (aRes.ok && !isHtmlFallback(aRes)) {
        files.set(path, new Uint8Array(await aRes.arrayBuffer()))
      } else if (!spec.assetSources?.[path]) {
        throw Error('Missing asset: ' + path)
      }
    }
    if (spec.lazyAssets.length > 0) {
      const { attachLazyAssets, createExternalAssetSource } = await import('./haps-files')
      const { remoteBlock } = await import('./pack')
      const lazy = new Map<string, import('./haps-files').LazyAssetSource>()
      for (const path of spec.lazyAssets) {
        const head = await fetch('./sandbox/' + path, { method: 'HEAD', credentials: 'omit' })
        let size = !isHtmlFallback(head) ? Number(head.headers.get('content-length') || '0') : 0
        let cached: Uint8Array | undefined
        if (!head.ok || !size) {
          const ref = spec.assetSources?.[path]
          if (ref) {
            lazy.set(path, createExternalAssetSource(ref, remoteBlock))
            continue
          }
          const full = await fetch('./sandbox/' + path, { credentials: 'omit' })
          if (!full.ok || isHtmlFallback(full)) throw Error('Missing lazy asset: ' + path)
          cached = new Uint8Array(await full.arrayBuffer())
          size = cached.byteLength
        }
        lazy.set(path, {
          size,
          digest: `dev:${path}:${size}`,
          async read(offset?: number, length?: number, signal?: AbortSignal) {
            if (!cached) {
              const r = await fetch('./sandbox/' + path, { credentials: 'omit', signal })
              if (!r.ok) throw Error('Missing lazy asset: ' + path)
              cached = new Uint8Array(await r.arrayBuffer())
            }
            if (offset === undefined && length === undefined) return cached
            const start = offset ?? 0
            const len = length ?? cached.byteLength - start
            if (start < 0 || len < 0 || start + len > cached.byteLength) throw Error('Out-of-bounds package read.')
            return cached.slice(start, start + len)
          },
        })
      }
      attachLazyAssets(files, lazy)
    }
    const prepared = await (await import('./game-import')).prepare(files)
    if (!prepared.sandbox) throw Error('Invalid sandbox project.')
    return prepared.sandbox
  }

  async function mountRoutePlayer(
    route: Extract<ClassifiedRoute, { kind: 'sandbox-dev' | 'watch' }>,
    id: number,
  ) {
    const playerId = nextPlayerId++
    let spec: PlayerSpec

    if (route.kind === 'sandbox-dev') {
      const [bundle, { default: Sandbox }] = await Promise.all([
        loadDevSandboxBundle(),
        import('./sandbox/Sandbox.svelte'),
      ])
      if (id !== generation) return
      spec = {
        id: playerId,
        kind: 'sandbox',
        key: route.key,
        url: route.url,
        local: false,
        hash: route.hash,
        title: bundle.spec.title,
        dockable: false,
        muted: false,
        toggleMute: null,
        sessionState: 'loading',
        component: Sandbox,
        props: { bundle, gameAddress: null, onQuit: () => quitPlayer(playerId, gameLibrary) },
      }
    } else {
      const { default: Watch } = await import('./Watch.svelte')
      if (id !== generation) return
      spec = {
        id: playerId,
        kind: 'watch',
        key: route.key,
        url: route.url,
        local: false,
        author: route.author,
        packageName: route.packageName,
        nhash: route.nhash,
        hash: route.hash,
        title: 'Watch live',
        dockable: false,
        muted: false,
        toggleMute: null,
        sessionState: 'loading',
        component: Watch,
        props: {},
      }
    }

    activePlayer = spec
    playerMinimized = false
    showStore = false
  }

  function isInPageAnchorHash(hash: string): boolean {
    return Boolean(hash && hash.startsWith('#') && !hash.startsWith('#/') && !extractSessionHash(hash))
  }

  async function syncLocation(fromPop = false) {
    const id = ++generation
    const route = classifyRoute(location)
    currentRoute = route
    const state = history.state

    if (
      activePlayer &&
      playerMatchesRoute(
        {
          kind: activePlayer.kind,
          key: activePlayer.key,
          url: activePlayer.url,
          local: activePlayer.local,
          localId: activePlayer.id,
          author: activePlayer.author,
          packageName: activePlayer.packageName,
          nhash: activePlayer.nhash,
          hash: activePlayer.hash,
        },
        route,
        state,
      )
    ) {
      if (!activePlayer.local) {
        const nextUrl = location.pathname + location.search + location.hash
        const nextHash = extractSessionHash(location.hash)
        if (activePlayer.url !== nextUrl || activePlayer.hash !== nextHash) {
          activePlayer = { ...activePlayer, url: nextUrl, hash: nextHash }
          persistActivePlayer(activePlayer)
        }
      }
      playerMinimized = false
      showStore = false
      return
    }

    if (route.kind === 'library') {
      if (isDockableMenuRoute(route)) {
        if (activePlayer) {
          if (activePlayer.dockable && activePlayer.kind !== 'watch') {
            playerMinimized = true
          } else {
            activePlayer = null
            playerMinimized = false
          }
        }
      } else {
        activePlayer = null
        playerMinimized = false
      }
      await ensureStoreLoaded()
      if (id !== generation) return
      showStore = true
      routeTick++
      if (!isInPageAnchorHash(location.hash)) {
        if (fromPop) {
          await tick()
          if (id === generation && showStore) restorePoppedScroll()
        } else {
          await tick()
          if (id === generation && showStore) window.scrollTo(0, 0)
        }
      }
      return
    }

    await mountRoutePlayer(route, id)
  }

  async function openPlayer(input: GameInput, query?: string, meta?: LaunchMeta) {
    const id = ++generation
    const prepared = await (await import('./game-import')).prepare(input)
    if (id !== generation) return

    const sessionKey = extractSessionHash(location.hash)
    const joinVal = extractHashParam(location.hash, 'join')
    const worldVal = extractHashParam(location.hash, 'world')
    const saveVal = extractHashParam(location.hash, 'save')
    const isLocal = !query
    const playerId = nextPlayerId++

    const mod = await import('./sandbox/Sandbox.svelte')
    if (id !== generation) return
    const component: Component<any> = mod.default
    const kind: PlayerSpec['kind'] = 'sandbox'
    const title = prepared.sandbox.spec.title
    const returnUrl = isDockableMenuRoute(classifyRoute(new URL(location.href))) ? location.href : gameLibrary
    const parsed = query ? packageIdentity(query, sessionKey) : { key: `local:${playerId}` }
    const gameAddress =
      parsed.author && parsed.packageName ? { author: parsed.author, name: parsed.packageName } : null
    const props: Record<string, unknown> = {
      bundle: prepared.sandbox,
      gameAddress,
      onQuit: () => quitPlayer(playerId, returnUrl),
    }

    let playerUrl = location.pathname + location.search + (sessionKey || '')
    if (query) {
      const replace = shouldReplaceHistoryForLaunch(location.search, location.hash, location.pathname)
      let nextHref: string
      if (query.startsWith('#/')) {
        let nextHash = query
        if (joinVal) nextHash = withHashParam(nextHash, 'join', joinVal)
        else if (worldVal) nextHash = withHashParam(nextHash, 'world', worldVal)
        else if (saveVal) nextHash = withHashParam(nextHash, 'save', saveVal)
        const basePath =
          isCreatePath(location.pathname) || parsePathRoute(location.pathname) !== null ? '/' : location.pathname
        nextHref = basePath + nextHash
      } else if (query.startsWith('/')) {
        nextHref = query + sessionKey
      } else {
        nextHref = './' + query + sessionKey
      }
      if (replace) replaceHistoryEntry(nextHref)
      else pushHistoryEntry(nextHref, undefined, showStore)
      playerUrl = location.pathname + location.search + location.hash
    } else {
      const cleanUrl = sessionKey
        ? location.pathname + location.search + sessionKey
        : location.pathname + location.search
      pushHistoryEntry(cleanUrl, { irisLocalPlayer: playerId }, showStore)
      playerUrl = cleanUrl
    }

    if (isLocal) clearSavedSession()
    lastPopKey = currentHistoryKey()
    currentRoute = classifyRoute(location)
    activePlayer = {
      id: playerId,
      kind,
      key: parsed.key,
      url: playerUrl,
      returnUrl,
      local: isLocal,
      author: parsed.author,
      packageName: parsed.packageName,
      nhash: parsed.nhash,
      hash: sessionKey,
      title,
      listing: meta?.listing,
      pinnedVersion: meta?.pinnedVersion,
      dockable: false,
      muted: false,
      toggleMute: null,
      sessionState: 'loading',
      component,
      props,
    }
    playerMinimized = false
    showStore = false
  }

  function navigate(href: string, options?: { replace?: boolean }) {
    const resolved = isSameOriginUrl(href, location.origin, location.href)
    if (!resolved) {
      try {
        const parsed = new URL(href, location.href)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return
      } catch {
        return
      }
      if (options?.replace) location.replace(href)
      else location.assign(href)
      return
    }
    let nextPath = resolved.pathname
    let nextSearch = resolved.search
    const nextHash = resolved.hash
    if (nextHash.startsWith('#/')) {
      if (isCreatePath(nextPath) || parsePathRoute(nextPath) !== null) nextPath = '/'
      nextSearch = ''
    }
    const nextRel = nextPath + nextSearch + nextHash
    const currentRel = location.pathname + location.search + location.hash
    const hasLocalState = Boolean(
      history.state && typeof history.state === 'object' && 'irisLocalPlayer' in history.state,
    )
    if (options?.replace) {
      replaceHistoryEntry(nextRel)
    } else if (nextRel !== currentRel || hasLocalState) {
      pushHistoryEntry(nextRel, undefined, showStore)
    }
    lastPopKey = currentHistoryKey()
    void syncLocation().catch(() => location.reload())
  }

  function expandPlayer() {
    if (!activePlayer) return
    if (activePlayer.local) {
      pushHistoryEntry(location.pathname + location.search, { irisLocalPlayer: activePlayer.id }, showStore)
    } else {
      const currentRel = location.pathname + location.search + location.hash
      if (currentRel !== activePlayer.url) {
        pushHistoryEntry(activePlayer.url, undefined, showStore)
      }
    }
    lastPopKey = currentHistoryKey()
    currentRoute = classifyRoute(location)
    playerMinimized = false
    showStore = false
  }

  function resumeGame(match: {
    author: string
    packageName: string
    nhash?: string
    hash?: string
    releaseId?: string
    payload?: string
  }): boolean {
    if (!activePlayer || !playerMinimized || !activePlayer.dockable) return false
    const matched = playerMatchesGameAddress(
      {
        kind: activePlayer.kind,
        key: activePlayer.key,
        url: activePlayer.url,
        local: activePlayer.local,
        localId: activePlayer.id,
        author: activePlayer.author,
        packageName: activePlayer.packageName,
        nhash: activePlayer.nhash,
        hash: activePlayer.hash,
        releaseId: activePlayer.listing?.release.id,
        payload: activePlayer.listing?.payload,
      },
      match,
    )
    if (!matched) return false
    expandPlayer()
    return true
  }

  function returnToStore() {
    const resolved = isSameOriginUrl(gameLibrary, location.origin, location.href)
    if (!resolved) {
      location.assign(gameLibrary)
      return
    }
    if (activePlayer && !activePlayer.local && !playerMinimized) {
      const nextUrl = location.pathname + location.search + location.hash
      const nextHash = extractSessionHash(location.hash)
      if (activePlayer.url !== nextUrl || activePlayer.hash !== nextHash) {
        activePlayer = { ...activePlayer, url: nextUrl, hash: nextHash }
        persistActivePlayer(activePlayer)
      }
    }
    navigate(gameLibrary)
  }

  function quitPlayer(playerId: number, returnUrl: string) {
    if (activePlayer?.id !== playerId || playerMinimized) return
    closePlayer()
    navigate(returnUrl, { replace: true })
  }

  function closePlayer() {
    activePlayer = null
    playerMinimized = false
    clearSavedSession()
  }

  function handlePlayerState(playerId: number, patch: PlayerStatePatch) {
    if (!activePlayer || activePlayer.id !== playerId) return
    let next = activePlayer
    let sessionChanged = false
    const update = (fields: Partial<PlayerSpec>) => {
      next = next === activePlayer ? { ...activePlayer, ...fields } : { ...next, ...fields }
    }
    if (patch.title !== undefined && patch.title !== next.title) {
      update({ title: patch.title })
      sessionChanged = true
    }
    if (patch.dockable !== undefined && patch.dockable !== next.dockable) update({ dockable: patch.dockable })
    if (patch.muted !== undefined && patch.muted !== next.muted) update({ muted: patch.muted })
    if (patch.toggleMute !== undefined && patch.toggleMute !== next.toggleMute) update({ toggleMute: patch.toggleMute })
    if (patch.sessionState !== undefined && patch.sessionState !== next.sessionState) {
      update({ sessionState: patch.sessionState })
      sessionChanged = true
    }
    if (patch.hosting !== undefined && patch.hosting !== Boolean(next.hosting)) {
      update({ hosting: patch.hosting })
      sessionChanged = true
    }
    if (patch.gameId !== undefined && patch.gameId !== next.gameId) {
      update({ gameId: patch.gameId })
    }
    if (patch.url !== undefined && !next.local) {
      const resolved = isSameOriginUrl(patch.url, location.origin, location.href)
      if (resolved) {
        const nextUrl = resolved.pathname + resolved.search + resolved.hash
        const nextHash = extractSessionHash(resolved.hash)
        const classified = classifyRoute(resolved)
        const patchUrl: Partial<PlayerSpec> = {}
        if (nextUrl !== next.url) patchUrl.url = nextUrl
        if (nextHash !== next.hash) patchUrl.hash = nextHash
        if (classified.kind === 'library' && classified.view === 'package' && classified.packageKey) {
          if (classified.packageKey !== next.key) patchUrl.key = classified.packageKey
          if (classified.author !== next.author) patchUrl.author = classified.author
          if (classified.packageName !== next.packageName) patchUrl.packageName = classified.packageName
          if (classified.nhash !== next.nhash) patchUrl.nhash = classified.nhash
        }
        if (Object.keys(patchUrl).length) {
          update(patchUrl)
          sessionChanged = true
        }
      }
    }
    if (next !== activePlayer) {
      activePlayer = next
      if (next.sessionState === 'ended') {
        clearSavedSession()
      } else if (sessionChanged && next.sessionState === 'active') {
        persistActivePlayer(next)
      }
    }
  }

  function onPopstate() {
    lastPopKey = currentHistoryKey()
    void syncLocation(true).catch(() => location.reload())
  }

  function onHashchange() {
    const key = currentHistoryKey()
    if (key === lastPopKey) return
    lastPopKey = key
    if (isInPageAnchorHash(location.hash) && currentRoute.kind === 'library') return
    void syncLocation(true).catch(() => location.reload())
  }

  function isSpaPath(pathname: string): boolean {
    return (
      pathname === '/' ||
      pathname === '/create' ||
      pathname === '/create/' ||
      pathname === '/create.html' ||
      parsePathRoute(pathname) !== null
    )
  }

  function onDocumentClick(e: MouseEvent) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    const link = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null
    if (!link || link.target || link.hasAttribute('download')) return
    const rawHref = link.getAttribute('href')
    if (!rawHref) return
    if (rawHref.startsWith('#') && !rawHref.startsWith('#/')) return
    if (rawHref.startsWith('#/')) {
      e.preventDefault()
      const basePath =
        isCreatePath(location.pathname) || parsePathRoute(location.pathname) !== null ? '/' : location.pathname
      navigate(basePath + rawHref)
      return
    }
    const resolved = isSameOriginUrl(rawHref, location.origin, location.href)
    if (!resolved || (!isSpaPath(resolved.pathname) && resolved.pathname !== location.pathname)) return
    if (
      resolved.pathname === location.pathname &&
      resolved.search === location.search &&
      resolved.hash &&
      !resolved.hash.startsWith('#/')
    )
      return
    e.preventDefault()
    navigate(resolved.pathname + resolved.search + resolved.hash)
  }

  onMount(() => {
    const stopNavScroll = initNavScroll(() => showStore)
    lastPopKey = currentHistoryKey()
    currentRoute = classifyRoute(location)
    if (!showStore || currentRoute.kind !== 'library') {
      void syncLocation().catch(() => {})
    }
    const onPageHide = () => {
      persistActivePlayer(activePlayer)
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        persistActivePlayer(activePlayer)
      } else if (!activePlayer) {
        savedSession = readVerifiedActiveSession()
      }
    }
    const onStorage = (e: StorageEvent) => {
      if (
        e.key === null ||
        e.key === ACTIVE_SESSION_STORAGE_KEY ||
        e.key.startsWith(HOST_SESSION_STORAGE_PREFIX)
      ) {
        savedSession = readVerifiedActiveSession()
      }
    }
    const onDevReload = () => {
      if (currentRoute.kind !== 'sandbox-dev') return
      const id = ++generation
      void mountRoutePlayer(currentRoute, id).catch(() => {})
    }
    import.meta.hot?.on('iris:game-reload', onDevReload)
    window.addEventListener('popstate', onPopstate)
    window.addEventListener('hashchange', onHashchange)
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('storage', onStorage)
    document.addEventListener('visibilitychange', onVisibilityChange)
    document.addEventListener('click', onDocumentClick)
    return () => {
      stopNavScroll()
      import.meta.hot?.off('iris:game-reload', onDevReload)
      window.removeEventListener('popstate', onPopstate)
      window.removeEventListener('hashchange', onHashchange)
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('storage', onStorage)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      document.removeEventListener('click', onDocumentClick)
    }
  })
</script>

{#if storeComponent}
  {@const GamesView = storeComponent}
  <div
    class="iris-store-host"
    class:has-mini={Boolean(activePlayer && playerMinimized)}
    class:has-resume={showResumeDock}
    hidden={!showStore}
    inert={!showStore ? true : undefined}
    aria-hidden={!showStore ? 'true' : undefined}
  >
    <GamesView
      openRoute={navigate}
      playLocal={openPlayer}
      {resumeGame}
      {routeTick}
      {initialSubView}
      {latestListing}
      hidden={!showStore}
      hasBackgroundGame={Boolean(activePlayer)}
    />
  </div>
{/if}

{#if activePlayer}
  {@const PlayerComponent = activePlayer.component}
  {@const currentId = activePlayer.id}
  <div
    class="iris-player-host"
    class:is-fullscreen={!playerMinimized}
    class:is-minimized={playerMinimized}
    data-testid={playerMinimized ? 'mini-player' : 'game-player'}
    role={playerMinimized ? 'region' : undefined}
    aria-label={playerMinimized ? `${activePlayer.title} mini player` : undefined}
  >
    <div
      class="iris-player-scope"
      class:is-fullscreen={!playerMinimized}
      class:is-minimized={playerMinimized}
      inert={playerMinimized ? true : undefined}
      aria-hidden={playerMinimized ? 'true' : undefined}
    >
      {#key currentId}
        <PlayerComponent
          {...activePlayer.props}
          {...(activePlayer.kind === 'sandbox'
            ? {
                updateLabel,
                showFloatingUpdate,
                updatingVersion: updatingPlayer,
                updateError,
                onApplyUpdate: applyPlayerUpdate,
                onDismissUpdate: dismissPlayerUpdate,
              }
            : {})}
          minimized={playerMinimized}
          onReturnToStore={returnToStore}
          onExpandPlayer={expandPlayer}
          onPlayerState={(patch: PlayerStatePatch) => handlePlayerState(currentId, patch)}
        />
      {/key}
    </div>

    {#if playerMinimized}
      <button
        type="button"
        class="mini-restore-hit"
        aria-label={`Return to ${activePlayer.title}`}
        title={`Return to ${activePlayer.title}`}
        onclick={expandPlayer}
      ></button>
      <div class="mini-top-bar">
        <div class="mini-actions">
          {#if activePlayer.toggleMute}
            <button
              type="button"
              class="mini-icon-btn"
              aria-label={activePlayer.muted ? `Unmute ${activePlayer.title}` : `Mute ${activePlayer.title}`}
              title={activePlayer.muted ? 'Unmute' : 'Mute'}
              onclick={(e) => {
                e.stopPropagation()
                activePlayer?.toggleMute?.()
              }}
            >
              <Icon name={activePlayer.muted ? 'muted' : 'sound'} size={15} />
            </button>
          {/if}
          <button
            type="button"
            class="mini-icon-btn"
            aria-label={`Expand ${activePlayer.title}`}
            title="Expand"
            onclick={(e) => {
              e.stopPropagation()
              expandPlayer()
            }}
          >
            <Icon name="expand" size={14} />
          </button>
          <button
            type="button"
            class="mini-icon-btn mini-close-btn"
            aria-label={`Close ${activePlayer.title}`}
            title="Close game"
            onclick={(e) => {
              e.stopPropagation()
              closePlayer()
            }}
          >
            <Icon name="close" size={15} />
          </button>
        </div>
      </div>
      <div class="mini-bottom-bar" aria-hidden="true">
        <span class="mini-live-dot"></span>
        <span class="mini-title">{activePlayer.title}</span>
      </div>
    {/if}
  </div>
{/if}

{#if showResumeDock && savedSession}
  <div
    class="resume-dock"
    role="region"
    aria-label="Resume session"
    data-testid="resume-session-dock"
    data-session-kind={savedSession.kind}
  >
    <button
      type="button"
      class="resume-main"
      aria-label={`Resume ${savedSession.title}`}
      onclick={resumeSavedSession}
    >
      <span class="resume-play" aria-hidden="true">
        <Icon name="play" size={14} />
      </span>
      <span class="resume-copy">
        <strong dir="auto">{savedSession.title}</strong>
        <span>{activeSessionLabel(savedSession.kind)}</span>
      </span>
    </button>
    <button
      type="button"
      class="resume-dismiss"
      aria-label={`Dismiss ${savedSession.title}`}
      title="Dismiss"
      onclick={dismissSavedSession}
    >
      <Icon name="close" size={14} />
    </button>
  </div>
{/if}

<P2PBandwidthPill />

{#if callDockComponent}
  {@const CallDock = callDockComponent}
  <CallDock />
{/if}

<style>
  .iris-store-host {
    min-height: 100svh;
  }
  .iris-store-host[hidden] {
    display: none;
  }
  .iris-store-host.has-mini :global(main.store-root) {
    padding-bottom: 196px;
  }
  .iris-store-host.has-resume :global(main.store-root) {
    padding-bottom: 92px;
  }

  .resume-dock {
    position: fixed;
    right: max(16px, env(safe-area-inset-right));
    bottom: max(16px, env(safe-area-inset-bottom));
    z-index: 45;
    display: flex;
    align-items: center;
    gap: 4px;
    max-width: min(304px, calc(100vw - 24px));
    padding: 6px 8px 6px 6px;
    border-radius: 16px;
    background: #12162cf2;
    box-shadow:
      0 18px 46px #0000009e,
      0 0 0 1px #ffffff24;
    backdrop-filter: blur(14px);
    color: #f8f9ff;
    font-family: var(--font-ui, 'Outfit Variable', 'Outfit Fallback', sans-serif);
    transition:
      transform 160ms ease,
      box-shadow 160ms ease;
  }
  .resume-dock:hover,
  .resume-dock:focus-within {
    transform: translateY(-2px);
    box-shadow:
      0 22px 54px #000000b8,
      0 0 0 1.5px #d5ff7878;
  }
  .resume-main {
    appearance: none;
    display: flex;
    align-items: center;
    gap: 11px;
    min-width: 0;
    flex: 1;
    padding: 4px 6px;
    border: 0;
    border-radius: 11px;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .resume-main:focus-visible,
  .resume-dismiss:focus-visible {
    outline: 2px solid #d5ff78;
    outline-offset: 2px;
  }
  .resume-play {
    width: 34px;
    height: 34px;
    flex: none;
    border-radius: 50%;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: #d5ff7822;
    color: #d5ff78;
    transition:
      background 140ms ease,
      color 140ms ease;
  }
  .resume-main:hover .resume-play {
    background: #d5ff78;
    color: #141629;
  }
  .resume-copy {
    display: grid;
    min-width: 0;
    gap: 1px;
  }
  .resume-copy strong {
    font-size: 14.5px;
    font-weight: 600;
    letter-spacing: -0.01em;
    line-height: 1.25;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .resume-copy span {
    font-size: 12.5px;
    color: #adb0c8;
    line-height: 1.25;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .resume-dismiss {
    appearance: none;
    width: 30px;
    height: 30px;
    flex: none;
    padding: 0;
    border: 0;
    border-radius: 50%;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: #ffffff10;
    color: #cfd3eb;
    cursor: pointer;
    transition:
      background 140ms ease,
      color 140ms ease,
      transform 120ms ease;
  }
  .resume-dismiss:hover {
    background: #ff5b77d9;
    color: #fff;
  }
  .resume-dismiss:active {
    transform: scale(0.94);
  }

  .iris-player-host.is-fullscreen {
    position: fixed;
    inset: 0;
    z-index: 40;
  }

  .iris-player-host.is-minimized {
    --mini-scale: 0.3125;
    position: fixed;
    right: max(16px, env(safe-area-inset-right));
    bottom: max(16px, env(safe-area-inset-bottom));
    width: calc(960px * var(--mini-scale));
    height: calc(540px * var(--mini-scale));
    border-radius: 16px;
    overflow: hidden;
    z-index: 45;
    background: #0a0c18;
    box-shadow:
      0 18px 46px #0000009e,
      0 0 0 1px #ffffff26;
    transition:
      transform 160ms ease,
      box-shadow 160ms ease;
    font-family: var(--font-ui, 'Outfit Variable', 'Outfit Fallback', sans-serif);
  }
  .iris-player-host.is-minimized:hover,
  .iris-player-host.is-minimized:focus-within {
    transform: translateY(-2px);
    box-shadow:
      0 22px 54px #000000b8,
      0 0 0 1.5px #d5ff7878;
  }

  .iris-player-scope.is-fullscreen {
    position: relative;
    width: 100%;
    height: 100%;
  }
  .iris-player-scope.is-minimized {
    position: absolute;
    top: 0;
    left: 0;
    width: 960px;
    height: 540px;
    transform: scale(var(--mini-scale));
    transform-origin: top left;
    pointer-events: none;
  }

  .mini-restore-hit {
    position: absolute;
    inset: 0;
    z-index: 2;
    border: 0;
    padding: 0;
    background: transparent;
    cursor: pointer;
  }
  .mini-restore-hit:focus-visible {
    outline: 2px solid #d5ff78;
    outline-offset: -3px;
    border-radius: 16px;
  }

  .mini-top-bar {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    z-index: 3;
    display: flex;
    justify-content: flex-end;
    padding: 8px 8px 18px;
    background: linear-gradient(180deg, #060816c8, transparent);
    pointer-events: none;
  }
  .mini-actions {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    pointer-events: auto;
  }
  .mini-icon-btn {
    appearance: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: #0d1024c9;
    color: #f4f6ff;
    box-shadow: inset 0 0 0 1px #ffffff26;
    backdrop-filter: blur(10px);
    cursor: pointer;
    transition:
      background 140ms ease,
      color 140ms ease,
      transform 120ms ease;
  }
  .mini-icon-btn:hover {
    background: #1c2142eb;
    color: #fff;
  }
  .mini-icon-btn:active {
    transform: scale(0.94);
  }
  .mini-icon-btn:focus-visible {
    outline: 2px solid #d5ff78;
    outline-offset: 2px;
  }
  .mini-close-btn:hover {
    background: #ff5b77d9;
    color: #fff;
  }

  .mini-bottom-bar {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 3;
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 20px 11px 9px;
    background: linear-gradient(0deg, #060816e0 15%, transparent);
    pointer-events: none;
    color: #f8f9ff;
    font-size: 13px;
    font-weight: 600;
    letter-spacing: -0.01em;
    min-width: 0;
  }
  .mini-live-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #d5ff78;
    box-shadow: 0 0 8px #d5ff78cc;
    flex: none;
  }
  .mini-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    text-shadow: 0 1px 4px #000c;
  }

  @media (max-width: 900px) {
    .iris-player-host.is-minimized {
      --mini-scale: 0.27;
    }
  }
  @media (max-width: 560px) {
    .iris-player-host.is-minimized {
      --mini-scale: 0.21;
      right: max(12px, env(safe-area-inset-right));
      bottom: max(12px, env(safe-area-inset-bottom));
      border-radius: 14px;
    }
    .iris-store-host.has-mini :global(main.store-root) {
      padding-bottom: 148px;
    }
    .resume-dock {
      right: max(12px, env(safe-area-inset-right));
      bottom: max(12px, env(safe-area-inset-bottom));
      border-radius: 14px;
    }
    .mini-top-bar {
      padding: 6px 6px 14px;
    }
    .mini-icon-btn {
      width: 26px;
      height: 26px;
    }
    .mini-bottom-bar {
      padding: 14px 9px 7px;
      font-size: 12px;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .iris-player-host.is-minimized,
    .mini-icon-btn,
    .resume-dock,
    .resume-play,
    .resume-dismiss {
      transition: none;
    }
  }
</style>
