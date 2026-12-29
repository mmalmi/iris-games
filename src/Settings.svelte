<script lang="ts">
  import { onMount } from 'svelte'
  import SettingsGroup from '@iris/svelte-ui/SettingsGroup.svelte'
  import SettingsGroupItem from '@iris/svelte-ui/SettingsGroupItem.svelte'
  import CopyLabel from './CopyLabel.svelte'
  import Icon from './Icon.svelte'
  import ProfileEditor from './ProfileEditor.svelte'
  import Publisher from './Publisher.svelte'
  import StableLabel from './StableLabel.svelte'
  import { gameLibrary, listingHref as buildListingHref, profileHref } from './entries'
  import {
    IRIS_GAMES_REPO_URL,
    NATIVE_ANDROID_APP_URL,
    NATIVE_DESKTOP_APP_URL,
    appAssetPath,
  } from './site-links'
  import { publisherDirectory, relationshipFor } from './publisher-directory'
  import { STORE_SORT_OPTIONS, type StoreGame, type StoreSort } from './store-catalog'
  import {
    DEFAULT_MOUSE_SENSITIVITY,
    MOUSE_SENSITIVITY_MAX,
    MOUSE_SENSITIVITY_MIN,
    MOUSE_SENSITIVITY_STEP,
    formatDuration,
    formatLastPlayed,
    formatMouseSensitivity,
    listPlayedGames,
    summarizePlaytime,
  } from './playtime'
  import {
    clearAllViewerPlaytime,
    clearPersonalTaste,
    gamePersonal,
    removeGamePlaytime,
    setDesktopNotifications,
    setFriendRequestPolicy,
    setHudChat,
    setMicDeviceId,
    setMicMode,
    setMouseSensitivity,
    setP2PSharing,
    setPersonalizeForYou,
    setPlaytimeTracking,
    setPresenceStatus,
    setShowActivity,
    setShowOverlayHint,
    setShowPlaying,
    setAutoMuteOvermuted,
    setVoiceCompressor,
    setVoiceListen,
    setVoiceSpeak,
  } from './game-linear-store'
  import {
    DEFAULT_GAME_PERMISSIONS,
    listGamePermissions,
    removeGamePermissions,
    setGamePermission,
    subscribePermissions,
    type GamePermissionEntry,
    type PermissionKind,
  } from './sandbox/permissions'
  import {
    listDatadirGrants,
    revokeDatadirGrant,
    subscribeDatadirGrants,
    type DatadirGrant,
  } from './sandbox/datadir-grants'
  import {
    getDeviceKeySummary,
    revokeCurrentDeviceKey,
    subscribeDeviceKeyChanges,
    type DeviceKeySummary,
  } from './sandbox/device-key'
  import { getSharedGameExtraStorage, type GameStorageUsage } from './sandbox/game-storage'
  import type { LocalSave } from './sandbox/storage'
  import type { MicMode } from './playtime'
  import { syncFriendChatPresence, syncFriendRequestPolicy } from './friend-chat'
  import {
    formatMediaError,
    listAudioInputDevices,
    normalizeMicRms,
    queryMediaPermission,
    type AudioInputDevice,
    type MediaPermissionState,
  } from './media-devices'
  import {
    getNotificationPermission,
    requestNotificationPermission,
    subscribeNotificationPermission,
    type BrowserNotificationPermission,
  } from './notifications'
  import { getSharedBlockCache, type BlockCacheStats } from './block-cache'
  import { formatUploadRate, p2pActivity, p2pBandwidth } from './p2p-policy'
  import type { P2PMeshStatus } from './p2p-mesh'
  import { NOINDEX_ROBOTS, STORE_DESCRIPTION, STORE_URL, applyPageMeta } from './seo'

  interface Props {
    viewer: string | null
    sort: StoreSort
    catalogGames: readonly StoreGame[]
    onSortChange: (next: StoreSort) => void
    onOpenStore: () => void
    onOpenListing: (author: string, packageName: string) => void
    onOpenProfile?: (author: string) => void
    onSignIn: () => void
  }

  let { viewer, sort, catalogGames, onSortChange, onOpenStore, onOpenListing, onOpenProfile, onSignIn }: Props = $props()

  let confirmClearAll = $state(false)
  let tasteResetDone = $state(false)
  let resetTimer: ReturnType<typeof setTimeout> | undefined

  const catalogByKey = $derived(new Map(catalogGames.map((g) => [g.key, g])))

  // Recompute reactively whenever $gamePersonal.version or viewer changes.
  const playedGames = $derived.by(() => {
    void $gamePersonal.version
    return listPlayedGames(viewer)
  })
  const summary = $derived(summarizePlaytime(playedGames))
  const trackingEnabled = $derived($gamePersonal.settings.playtimeTracking)
  const personalizeEnabled = $derived($gamePersonal.settings.personalizeForYou)
  const presenceStatus = $derived($gamePersonal.settings.presenceStatus)
  const presenceOnline = $derived(presenceStatus === 'online')
  const playingEnabled = $derived($gamePersonal.settings.showPlaying)
  const friendRequestPolicy = $derived($gamePersonal.settings.friendRequestPolicy)
  const statusOptions = [
    { id: 'online', label: 'Online' },
    { id: 'invisible', label: 'Invisible' },
  ] as const
  const requestPolicies = [
    { id: 'everyone', label: 'Everyone' },
    { id: 'recent', label: 'Recent players' },
    { id: 'off', label: 'Off' },
  ] as const
  const notificationsEnabled = $derived($gamePersonal.settings.desktopNotifications)
  const p2pEnabled = $derived($gamePersonal.settings.p2pSharing)
  const voiceListenEnabled = $derived($gamePersonal.settings.voiceListen)
  const autoMuteOvermutedEnabled = $derived($gamePersonal.settings.autoMuteOvermuted)
  const voiceSpeakEnabled = $derived($gamePersonal.settings.voiceSpeak)
  const voiceCompressorEnabled = $derived($gamePersonal.settings.voiceCompressor)
  const micMode = $derived($gamePersonal.settings.micMode)
  const micDeviceId = $derived($gamePersonal.settings.micDeviceId)
  const hudChatEnabled = $derived($gamePersonal.settings.hudChat)
  const showOverlayHintEnabled = $derived($gamePersonal.settings.showOverlayHint)
  const showActivityEnabled = $derived($gamePersonal.settings.showActivity)
  const mouseSensitivity = $derived($gamePersonal.settings.mouseSensitivity)
  let permissionEntries = $state<GamePermissionEntry[]>([])
  let datadirGrants = $state<DatadirGrant[]>([])
  let deviceKeySummary = $state<DeviceKeySummary | null>(null)
  let confirmRevokeDevice = $state(false)
  let revokingDevice = $state(false)
  let deviceNotice = $state('')
  $effect(() => {
    permissionEntries = listGamePermissions(undefined, viewer)
    datadirGrants = listDatadirGrants(undefined, viewer)
    deviceKeySummary = getDeviceKeySummary(viewer)
    confirmRevokeDevice = false
    deviceNotice = ''
  })
  let extraStorageByGame = $state<Map<string, GameStorageUsage>>(new Map())

  async function refreshGamePermissions() {
    permissionEntries = listGamePermissions(undefined, viewer)
    datadirGrants = listDatadirGrants(undefined, viewer)
    deviceKeySummary = getDeviceKeySummary(viewer)
    try {
      extraStorageByGame = await getSharedGameExtraStorage().listUsage()
    } catch {
      extraStorageByGame = new Map()
    }
  }

  function handleDisconnectSharedDatadir(gameScopeId: string) {
    revokeDatadirGrant(gameScopeId, undefined, viewer)
    datadirGrants = listDatadirGrants(undefined, viewer)
  }

  async function handleRevokeDeviceKey() {
    if (!viewer || revokingDevice) return
    revokingDevice = true
    deviceNotice = ''
    try {
      await revokeCurrentDeviceKey(viewer)
      deviceKeySummary = null
      confirmRevokeDevice = false
      deviceNotice = 'Disconnected this browser. Cloud saves will ask once to reconnect next time you sync.'
    } catch {
      deviceNotice = 'Could not disconnect this browser.'
    } finally {
      revokingDevice = false
    }
  }

  const permissionRows = $derived.by(() => {
    const byId = new Map<string, GamePermissionEntry>()
    const grantsById = new Map<string, DatadirGrant>()
    for (const grant of datadirGrants) grantsById.set(grant.gameScopeId, grant)
    for (const entry of permissionEntries) byId.set(entry.gameId, entry)
    for (const [gameId, usage] of extraStorageByGame) {
      if (usage.usedBytes > 0 && !byId.has(gameId)) {
        byId.set(gameId, {
          ...DEFAULT_GAME_PERMISSIONS,
          gameId,
          title: gameId.match(/^pkg:[^/]+\/([^:]+)/)?.[1] ?? 'Game',
          decisions: {},
          updatedAt: 0,
        })
      }
    }
    for (const grant of datadirGrants) {
      if (!byId.has(grant.gameScopeId)) {
        byId.set(grant.gameScopeId, {
          ...DEFAULT_GAME_PERMISSIONS,
          gameId: grant.gameScopeId,
          title: grant.gameTitle,
          decisions: {},
          updatedAt: grant.grantedAt,
        })
      }
    }
    return [...byId.values()].map((entry) => ({
      ...entry,
      usage: extraStorageByGame.get(entry.gameId),
      datadirGrant: grantsById.get(entry.gameId),
    }))
  })
  let notifPermission = $state<BrowserNotificationPermission>(getNotificationPermission())
  let micPermission = $state<MediaPermissionState>('prompt')
  let micDevices = $state<AudioInputDevice[]>([])
  let micTesting = $state(false)
  let micTestLevel = $state(0)
  let micTestNoSignal = $state(false)
  let micTestError = $state('')
  let micTestStop: (() => void) | null = null
  let p2pStatus = $state<P2PMeshStatus | null>(null)
  let localSaves = $state<LocalSave[]>([])
  let removeKey = $state('')
  let saveNotice = $state('')
  let removing = $state(false)

  async function refreshSaves(owner: string | null) {
    try {
      const { hashtreeSaves } = await import('./sandbox/storage')
      const rows = await hashtreeSaves.listLocal(owner ?? undefined)
      if (owner === viewer) localSaves = rows
    } catch {
      if (owner === viewer) saveNotice = 'Local saves are unavailable.'
    }
  }

  $effect(() => {
    localSaves = []
    removeKey = ''
    saveNotice = ''
    void refreshSaves(viewer)
  })

  async function removeLocalSave(entry: LocalSave) {
    if (removing) return
    removing = true
    const owner = viewer
    try {
      const { hashtreeSaves } = await import('./sandbox/storage')
      if (owner !== viewer) return
      await hashtreeSaves.releaseLocal(entry, owner ?? undefined)
      saveNotice = 'Removed from this device.'
    } catch (error) {
      saveNotice = error instanceof Error ? error.message : 'Could not delete the save.'
    } finally {
      removing = false
      removeKey = ''
      await refreshSaves(viewer)
    }
  }

  function saveName(entry: LocalSave) {
    if (entry.root.title) return entry.root.title
    return entry.slot.match(/^pkg:[^/]+\/([^:]+)/)?.[1] ?? 'Local game'
  }

  let cacheStats = $state<BlockCacheStats | null>(null)
  let cacheCleared = $state(false)
  let cacheTimer: ReturnType<typeof setTimeout> | undefined

  function formatBytes(bytes: number): string {
    if (bytes >= 1024 ** 3) return `${bytes / 1024 ** 3} GiB`
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
  }

  async function refreshCacheStats() {
    try {
      cacheStats = await getSharedBlockCache().stats()
    } catch {
      cacheStats = null
    }
  }

  async function refreshMicDevices() {
    const res = await listAudioInputDevices()
    micDevices = res.devices
  }

  function stopMicTest() {
    micTestStop?.()
    micTestStop = null
    micTesting = false
    micTestLevel = 0
    micTestNoSignal = false
  }

  async function startMicTest(deviceId = micDeviceId) {
    stopMicTest()
    micTestError = ''
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      micTestError = formatMediaError(undefined, 'microphone')
      return
    }
    micTesting = true
    try {
      const base: MediaTrackConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: { ideal: 1 },
      }
      let stream: MediaStream
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: deviceId ? { ...base, deviceId: { exact: deviceId } } : base,
          video: false,
        })
      } catch (err) {
        const name = err instanceof Error ? err.name : ''
        if (deviceId && (name === 'OverconstrainedError' || name === 'NotFoundError')) {
          stream = await navigator.mediaDevices.getUserMedia({ audio: base, video: false })
        } else {
          throw err
        }
      }
      if (!micTesting) {
        for (const t of stream.getTracks()) t.stop()
        return
      }
      micPermission = 'granted'
      void refreshMicDevices()
      const ctx = new AudioContext()
      const src = ctx.createMediaStreamSource(stream)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 1024
      src.connect(analyser)
      const samples = new Float32Array(analyser.fftSize)
      const { VoiceCompressor } = await import('@iris/calls/audio')
      const testCompressor = new VoiceCompressor({
        sampleRate: ctx.sampleRate || 48_000,
        enabled: voiceCompressorEnabled,
      })
      const startedAt = performance.now()
      let heardSignal = false
      let smooth = 0
      const timer = setInterval(() => {
        analyser.getFloatTimeDomainData(samples)
        testCompressor.setEnabled(voiceCompressorEnabled)
        const stats = testCompressor.processInPlace(samples)
        const meterRms = voiceCompressorEnabled && stats.voiceActive ? stats.outputRms : stats.inputRms
        const level = normalizeMicRms(meterRms)
        smooth = level >= smooth ? level : smooth * 0.72 + level * 0.28
        if (stats.inputRms >= 0.001) {
          heardSignal = true
          micTestNoSignal = false
        } else if (!heardSignal && performance.now() - startedAt >= 2500) {
          micTestNoSignal = true
        }
        micTestLevel = smooth < 0.01 ? 0 : smooth
      }, 65)
      micTestStop = () => {
        clearInterval(timer)
        try {
          src.disconnect()
        } catch {}
        for (const t of stream.getTracks()) t.stop()
        void ctx.close().catch(() => {})
      }
    } catch (err) {
      micTesting = false
      micTestError = formatMediaError(err, 'microphone')
      micPermission = await queryMediaPermission('microphone')
    }
  }

  function toggleMicTest() {
    if (micTesting) stopMicTest()
    else void startMicTest()
  }

  onMount(() => {
    applyPageMeta({
      canonical: STORE_URL,
      description: STORE_DESCRIPTION,
      robots: NOINDEX_ROBOTS,
      ogTitle: 'Settings · Iris Games',
      ogDescription: STORE_DESCRIPTION,
      ogUrl: STORE_URL,
    })
    void refreshCacheStats()
    void queryMediaPermission('microphone').then((state) => {
      micPermission = state
    })
    void refreshMicDevices()
    const onDeviceChange = () => {
      void refreshMicDevices()
    }
    navigator.mediaDevices?.addEventListener?.('devicechange', onDeviceChange)
    const unsubNotif = subscribeNotificationPermission((perm) => {
      notifPermission = perm
    })
    const unsubPerms = subscribePermissions(() => {
      void refreshGamePermissions()
    })
    const unsubDatadir = subscribeDatadirGrants(() => {
      datadirGrants = listDatadirGrants(undefined, viewer)
    })
    const unsubDeviceKey = subscribeDeviceKeyChanges(() => {
      deviceKeySummary = getDeviceKeySummary(viewer)
    })
    void refreshGamePermissions()
    let unsub: (() => void) | undefined
    let active = true
    void import('./p2p-mesh')
      .then(({ p2pMeshStatus }) => {
        if (!active) return
        unsub = p2pMeshStatus.subscribe((value) => {
          p2pStatus = value
        })
      })
      .catch(() => {})
    return () => {
      active = false
      stopMicTest()
      navigator.mediaDevices?.removeEventListener?.('devicechange', onDeviceChange)
      unsubNotif()
      unsubPerms()
      unsubDatadir()
      unsubDeviceKey()
      unsub?.()
      clearTimeout(cacheTimer)
    }
  })

  function handleBackToStore(e: MouseEvent) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
    e.preventDefault()
    onOpenStore()
  }

  function handleOpenGame(e: MouseEvent, author: string, packageName: string) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
    e.preventDefault()
    onOpenListing(author, packageName)
  }

  function toggleTracking(e: Event) {
    const target = e.currentTarget as HTMLInputElement
    setPlaytimeTracking(target.checked)
  }

  function togglePersonalize(e: Event) {
    const target = e.currentTarget as HTMLInputElement
    setPersonalizeForYou(target.checked)
  }

  function selectPresenceStatus(next: 'online' | 'invisible') {
    setPresenceStatus(next)
    syncFriendChatPresence()
  }

  function togglePlaying(e: Event) {
    const target = e.currentTarget as HTMLInputElement
    setShowPlaying(target.checked)
    syncFriendChatPresence()
  }

  async function toggleNotifications(e: Event) {
    const target = e.currentTarget as HTMLInputElement
    setDesktopNotifications(target.checked)
    if (target.checked && notifPermission === 'default') {
      notifPermission = await requestNotificationPermission()
    }
  }

  async function allowNotificationsNow() {
    notifPermission = await requestNotificationPermission()
  }

  function toggleP2P(e: Event) {
    const target = e.currentTarget as HTMLInputElement
    const enabled = target.checked
    setP2PSharing(enabled)
    p2pActivity.setEnabled(enabled)
    void import('./p2p-mesh')
      .then(async ({ ensureP2PMesh, stopP2PMesh }) => {
        if (enabled) await ensureP2PMesh()
        else await stopP2PMesh()
      })
      .catch(() => {})
  }

  function toggleVoiceListen(e: Event) {
    const target = e.currentTarget as HTMLInputElement
    setVoiceListen(target.checked)
  }

  function toggleAutoMuteOvermuted(e: Event) {
    const target = e.currentTarget as HTMLInputElement
    setAutoMuteOvermuted(target.checked)
  }

  function toggleVoiceSpeak(e: Event) {
    const target = e.currentTarget as HTMLInputElement
    setVoiceSpeak(target.checked)
  }

  function toggleVoiceCompressor(e: Event) {
    const target = e.currentTarget as HTMLInputElement
    setVoiceCompressor(target.checked)
  }

  function changeMicMode(next: MicMode) {
    setMicMode(next)
  }

  function changeMicDevice(e: Event) {
    const target = e.currentTarget as HTMLSelectElement
    setMicDeviceId(target.value)
    if (micTesting) void startMicTest(target.value)
  }

  function toggleHudChat(e: Event) {
    const target = e.currentTarget as HTMLInputElement
    setHudChat(target.checked)
  }

  function toggleOverlayHint(e: Event) {
    const target = e.currentTarget as HTMLInputElement
    setShowOverlayHint(target.checked)
  }

  function toggleShowActivity(e: Event) {
    const target = e.currentTarget as HTMLInputElement
    setShowActivity(target.checked)
  }

  function handleToggleGamePermission(entry: GamePermissionEntry, kind: PermissionKind) {
    setGamePermission(entry.gameId, kind, !entry[kind], entry.title, undefined, viewer)
    void refreshGamePermissions()
  }

  async function handleClearGameExtraStorage(gameId: string) {
    await getSharedGameExtraStorage().clear(gameId)
    await refreshGamePermissions()
  }

  async function handleResetGamePermissions(gameId: string) {
    removeGamePermissions(gameId, undefined, viewer)
    revokeDatadirGrant(gameId, undefined, viewer)
    await refreshGamePermissions()
  }

  function changeMouseSensitivity(e: Event) {
    const target = e.currentTarget as HTMLInputElement
    setMouseSensitivity(Number(target.value))
  }

  function resetMouseSensitivity() {
    setMouseSensitivity(DEFAULT_MOUSE_SENSITIVITY)
  }

  async function handleClearBlockCache() {
    await getSharedBlockCache().clear()
    await refreshCacheStats()
    cacheCleared = true
    clearTimeout(cacheTimer)
    cacheTimer = setTimeout(() => {
      cacheCleared = false
    }, 2000)
  }

  function handleResetTaste() {
    clearPersonalTaste(viewer)
    tasteResetDone = true
    clearTimeout(resetTimer)
    resetTimer = setTimeout(() => {
      tasteResetDone = false
    }, 2000)
  }

  function handleClearOne(key: string) {
    removeGamePlaytime(viewer, key)
    if (playedGames.length <= 1) confirmClearAll = false
  }

  function handleConfirmClearAll() {
    clearAllViewerPlaytime(viewer)
    confirmClearAll = false
  }

  function listingHref(author: string, packageName: string): string {
    try {
      return buildListingHref({ author, name: packageName })
    } catch {
      return gameLibrary
    }
  }
</script>

<svelte:head>
  <title>Settings · Iris Games</title>
</svelte:head>

<div class="settings-page">
  <nav class="crumbs" aria-label="Breadcrumb">
    <a href={gameLibrary} onclick={handleBackToStore}><Icon name="left" size={16} />Store</a>
    <span aria-hidden="true">/</span>
    <span aria-current="page">Settings</span>
  </nav>

  <header class="page-head">
    <div>
      <h1>Settings</h1>
      <p class="lead">Stored only in this browser. Changes take effect immediately.</p>
    </div>
    <button
      type="button"
      class="viewer-pill"
      aria-label={viewer ? 'Switch profile or sign out' : 'Sign in with Iris'}
      onclick={onSignIn}
    >
      {#if viewer}
        <Publisher
          pubkey={viewer}
          profile={$publisherDirectory.profiles.get(viewer)}
          relationship={relationshipFor($publisherDirectory, viewer)}
          size={20}
        />
      {:else}
        <Icon name="user" size={15} />
        <span>Guest · Sign in</span>
      {/if}
    </button>
  </header>

  <div class="groups">
    {#if viewer}
      <SettingsGroup title="Profile">
        <SettingsGroupItem>
          <div class="row">
            <span class="row-copy">
              <strong>Public profile page</strong>
              <span class="sub">View your published games, bio, and social graph on Iris Games.</span>
            </span>
            <a
              class="ghost-btn"
              href={profileHref({ author: viewer })}
              onclick={(e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0 || !onOpenProfile) return
                e.preventDefault()
                onOpenProfile(viewer)
              }}>View profile</a
            >
          </div>
        </SettingsGroupItem>
        <SettingsGroupItem isLast={true}>
          <ProfileEditor pubkey={viewer} />
        </SettingsGroupItem>
      </SettingsGroup>
    {/if}

    <SettingsGroup title="Native app">
      <SettingsGroupItem isLast={true}>
        <div class="native-card native-featured" data-testid="settings-native-app">
          <div class="native-head">
            <span class="native-badge" aria-hidden="true"><Icon name="bolt" size={16} /></span>
            <div class="row-copy">
              <strong>Much faster with the native app</strong>
              <span class="sub">
                Higher frame rates, sharper graphics, instant repeat launches, smooth background hosting, direct multiplayer connections, and offline LAN play.
              </span>
            </div>
          </div>
          <div class="native-links">
            <a class="native-primary-btn" href={NATIVE_DESKTOP_APP_URL} target="_blank" rel="noreferrer">
              <Icon name="drop" size={15} />
              Desktop app on Iris App Store
            </a>
            <a class="ghost-btn" href={NATIVE_ANDROID_APP_URL} target="_blank" rel="noreferrer">Android app on Zapstore</a>
          </div>
        </div>
      </SettingsGroupItem>
    </SettingsGroup>

    <SettingsGroup title="Playtime">
      <SettingsGroupItem>
        <label class="row toggle-row">
          <span class="row-copy">
            <strong>Track active playtime</strong>
            <span class="sub">
              Counts only active gameplay on this device. Pauses when hidden, unfocused, paused, or idle for 60s.
            </span>
          </span>
          <span class="switch">
            <input
              type="checkbox"
              role="switch"
              aria-label="Track active playtime"
              checked={trackingEnabled}
              onchange={toggleTracking}
            />
            <span class="slider" aria-hidden="true"></span>
          </span>
        </label>
      </SettingsGroupItem>

      <SettingsGroupItem isLast={playedGames.length === 0}>
        <div class="stats-row">
          <div class="stats-grid">
            <div class="stat">
              <span class="stat-label">Total active</span>
              <strong class="stat-value" class:lime={summary.totalSeconds > 0}>
                {formatDuration(summary.totalSeconds)}
              </strong>
            </div>
            <div class="stat">
              <span class="stat-label">Games played</span>
              <strong class="stat-value">{summary.gamesCount}</strong>
            </div>
            <div class="stat">
              <span class="stat-label">Sessions</span>
              <strong class="stat-value">{summary.totalSessions}</strong>
            </div>
          </div>
          {#if playedGames.length > 0}
            <div class="clear-wrap">
              {#if confirmClearAll}
                <button type="button" class="danger-btn" onclick={handleConfirmClearAll}>Confirm clear</button>
                <button type="button" class="ghost-btn" onclick={() => (confirmClearAll = false)}>Cancel</button>
              {:else}
                <button type="button" class="ghost-btn" onclick={() => (confirmClearAll = true)}>Clear all</button>
              {/if}
            </div>
          {/if}
        </div>
        {#if playedGames.length === 0}
          <p class="empty-note">
            {trackingEnabled
              ? 'No playtime recorded yet. Play a game to see your active hours here.'
              : 'Playtime tracking is off. Turn it on above to track future sessions.'}
          </p>
        {/if}
      </SettingsGroupItem>

      {#each playedGames as entry, idx (entry.key)}
        {@const matched = catalogByKey.get(entry.key)}
        {@const displayName = matched?.name ?? entry.name}
        {@const last = formatLastPlayed(entry.lastPlayedAt)}
        {@const href = listingHref(entry.author, entry.packageName)}
        <SettingsGroupItem isLast={idx === playedGames.length - 1}>
          <div class="game-row">
            <a
              class="game-link"
              {href}
              onclick={(e) => handleOpenGame(e, entry.author, entry.packageName)}
            >
              <span class="game-title">{displayName}</span>
              <span class="game-meta">
                {entry.sessions} {entry.sessions === 1 ? 'session' : 'sessions'}{#if last} · {last}{/if}
              </span>
            </a>
            <div class="game-end">
              <span class="time-pill" aria-label={`Active playtime ${formatDuration(entry.playSeconds)}`}>
                <Icon name="clock" size={14} />
                {formatDuration(entry.playSeconds)}
              </span>
              <button
                type="button"
                class="icon-trash"
                title={`Clear playtime for ${displayName}`}
                aria-label={`Clear playtime for ${displayName}`}
                onclick={() => handleClearOne(entry.key)}
              >
                <Icon name="trash" size={16} />
              </button>
            </div>
          </div>
        </SettingsGroupItem>
      {/each}
    </SettingsGroup>

    <SettingsGroup title="Presence and messages">
      <SettingsGroupItem>
        <div class="row-copy">
          <strong>Online status</strong>
          <div class="sort-control message-policy" role="group" aria-label="Online status">
            {#each statusOptions as option (option.id)}
              <button
                type="button"
                aria-pressed={presenceStatus === option.id}
                onclick={() => selectPresenceStatus(option.id)}>{option.label}</button
              >
            {/each}
          </div>
          <span class="sub">
            Only accepted friends can see when you’re online. Your friends list stays private on this device.
          </span>
        </div>
      </SettingsGroupItem>

      <SettingsGroupItem>
        <label class="row toggle-row" class:dim={!presenceOnline}>
          <span class="row-copy">
            <strong>Show what you’re playing</strong>
            <span class="sub">
              Shares your current game title and link with accepted friends while you’re online.
            </span>
          </span>
          <span class="switch">
            <input
              type="checkbox"
              role="switch"
              aria-label="Show what you’re playing"
              checked={playingEnabled}
              disabled={!presenceOnline}
              onchange={togglePlaying}
            />
            <span class="slider" aria-hidden="true"></span>
          </span>
        </label>
        <p class="presence-status">
          {#if !presenceOnline}
            Invisible · You can still see online friends, while appearing offline to them.
          {:else if !viewer}
            Saved · Sign in to share your online status with accepted friends.
          {:else if playingEnabled}
            Friends only · Shares online status and current game with friends.
          {:else}
            Friends only · Shares online status only with friends.
          {/if}
        </p>
      </SettingsGroupItem>
      <SettingsGroupItem isLast={true}>
        <div class="row-copy">
          <strong>Who can send friend requests</strong>
          <div class="sort-control message-policy" role="group" aria-label="Who can send friend requests">
            {#each requestPolicies as option (option.id)}
              <button
                type="button"
                aria-pressed={friendRequestPolicy === option.id}
                onclick={() => {
                  setFriendRequestPolicy(option.id)
                  syncFriendRequestPolicy(option.id)
                }}>{option.label}</button
              >
            {/each}
          </div>
          <span class="sub">
            {#if friendRequestPolicy === 'off'}
              New incoming friend requests are ignored. Existing friends can still see you and message you.
            {:else if friendRequestPolicy === 'recent'}
              Only players you’ve played with online in the last 7 days can send a friend request.
            {:else}
              Anyone can send a private friend request. Up to 20 pending requests, one per sender per week.
            {/if}
          </span>
        </div>
      </SettingsGroupItem>
    </SettingsGroup>

    <SettingsGroup title="Controls">
      <SettingsGroupItem>
        <div class="row stack-mobile">
          <div class="row-copy">
            <label for="settings-mouse-sensitivity"><strong>Mouse sensitivity</strong></label>
            <span class="sub">
              Scales look speed for pointer-lock 3D games on this device. Also available in the in-game Controls menu.
            </span>
          </div>
          <div class="sens-control">
            <input
              id="settings-mouse-sensitivity"
              class="sens-range"
              type="range"
              aria-label="Mouse sensitivity"
              min={MOUSE_SENSITIVITY_MIN}
              max={MOUSE_SENSITIVITY_MAX}
              step={MOUSE_SENSITIVITY_STEP}
              value={mouseSensitivity}
              oninput={changeMouseSensitivity}
            />
            <span class="sens-value">{formatMouseSensitivity(mouseSensitivity)}</span>
            <button
              type="button"
              class="ghost-btn sens-reset-btn"
              disabled={mouseSensitivity === DEFAULT_MOUSE_SENSITIVITY}
              onclick={resetMouseSensitivity}>Reset</button
            >
          </div>
        </div>
      </SettingsGroupItem>

      <SettingsGroupItem>
        <label class="row toggle-row">
          <span class="row-copy">
            <strong>Show in-game chat HUD</strong>
            <span class="sub">
              Show the latest 3 multiplayer chat messages and the T shortcut in the corner during play.
            </span>
          </span>
          <span class="switch">
            <input
              type="checkbox"
              role="switch"
              aria-label="Show in-game chat HUD"
              checked={hudChatEnabled}
              onchange={toggleHudChat}
            />
            <span class="slider" aria-hidden="true"></span>
          </span>
        </label>
      </SettingsGroupItem>

      <SettingsGroupItem>
        <label class="row toggle-row">
          <span class="row-copy">
            <strong>Show Shift+Tab overlay hint</strong>
            <span class="sub">
              Keep a subtle Shift+Tab reminder in the top-left corner on desktop (also highlights when mouse is unlocked).
            </span>
          </span>
          <span class="switch">
            <input
              type="checkbox"
              role="switch"
              aria-label="Show Shift+Tab overlay hint"
              checked={showOverlayHintEnabled}
              onchange={toggleOverlayHint}
            />
            <span class="slider" aria-hidden="true"></span>
          </span>
        </label>
      </SettingsGroupItem>

      <SettingsGroupItem isLast={true}>
        <label class="row toggle-row">
          <span class="row-copy">
            <strong>Show activity monitor</strong>
            <span class="sub">
              Display live CPU, memory, network, and storage usage while playing.
            </span>
          </span>
          <span class="switch">
            <input
              type="checkbox"
              role="switch"
              aria-label="Show activity monitor"
              data-testid="settings-show-activity"
              checked={showActivityEnabled}
              onchange={toggleShowActivity}
            />
            <span class="slider" aria-hidden="true"></span>
          </span>
        </label>
      </SettingsGroupItem>
    </SettingsGroup>

    {#if deviceKeySummary || deviceNotice}
      <SettingsGroup title="Cloud save sync">
        <SettingsGroupItem isLast={true}>
          <div class="row local-save" data-testid="settings-device-sync">
            <div class="row-copy">
              <strong>{deviceKeySummary ? deviceKeySummary.label : 'This browser'}</strong>
              <span class="sub">
                {#if deviceKeySummary}
                  Active on this browser so saves sync across devices without asking to sign every time{#if deviceKeySummary.deviceCount > 1} · {deviceKeySummary.deviceCount} devices linked{/if}.
                {:else}
                  {deviceNotice}
                {/if}
              </span>
              {#if deviceKeySummary && deviceNotice}<span role="status">{deviceNotice}</span>{/if}
            </div>
            {#if deviceKeySummary}
              {#if confirmRevokeDevice}
                <button class="danger-btn" disabled={revokingDevice} onclick={handleRevokeDeviceKey}>Confirm disconnect</button>
                <button class="ghost-btn" disabled={revokingDevice} onclick={() => (confirmRevokeDevice = false)}>Cancel</button>
              {:else}
                <button class="ghost-btn" disabled={revokingDevice} onclick={() => (confirmRevokeDevice = true)}>Disconnect</button>
              {/if}
            {/if}
          </div>
        </SettingsGroupItem>
      </SettingsGroup>
    {/if}

    {#if localSaves.length || saveNotice}
      <SettingsGroup title="Local saves">
        <SettingsGroupItem isLast={!localSaves.length}>
          <div class="row-copy">
            <span class="sub">Deleting a local save leaves cloud copies intact. Close the game first to prevent another autosave.</span>
            {#if saveNotice}<span role="status">{saveNotice}</span>{/if}
          </div>
        </SettingsGroupItem>
        {#each localSaves as entry, idx (entry.key)}
          <SettingsGroupItem isLast={idx === localSaves.length - 1}>
            <div class="row local-save">
              <div class="row-copy">
                <strong dir="auto">{saveName(entry)}</strong>
                <span class="sub">
                  {entry.root.pinOf ? 'Pinned' : entry.slot.includes(':world:') ? 'Shared world' : entry.slot.endsWith(':host') ? 'Hosted game' : 'Solo'}
                  · {new Date(entry.root.updatedAt * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
                  {#if entry.root.size} · {formatBytes(entry.root.size)}{/if}
                </span>
              </div>
              {#if removeKey === entry.key}
                <button class="danger-btn" disabled={removing} onclick={() => removeLocalSave(entry)}>Confirm delete</button>
                <button class="ghost-btn" disabled={removing} onclick={() => removeKey = ''}>Cancel</button>
              {:else}
                <button class="ghost-btn" disabled={removing} onclick={() => removeKey = entry.key}>{entry.root.pinOf ? 'Unpin' : 'Delete'}</button>
              {/if}
            </div>
          </SettingsGroupItem>
        {/each}
      </SettingsGroup>
    {/if}

    <SettingsGroup title="Game permissions">
      <SettingsGroupItem isLast={permissionRows.length === 0}>
        <div class="row-copy">
          <strong>Remembered decisions</strong>
          <span class="sub">
            Change what each game can access on this device. Reset to ask again.
          </span>
        </div>
        {#if permissionRows.length === 0}
          <p class="presence-status" data-testid="settings-permissions-empty">
            No decisions saved yet.
          </p>
        {/if}
      </SettingsGroupItem>

      {#each permissionRows as entry, idx (entry.gameId)}
        <SettingsGroupItem isLast={idx === permissionRows.length - 1}>
          <div class="perm-game-row" data-testid={`settings-perm-game-${entry.gameId}`}>
            <div class="perm-game-head">
              <strong dir="auto">{entry.title}</strong>
              {#if entry.usage && entry.usage.usedBytes > 0}
                <span class="sub">
                  Extra storage: {formatBytes(entry.usage.usedBytes)} / {Math.round(entry.usage.quotaBytes / (1024 * 1024))} MB
                </span>
              {/if}
            </div>
            <div class="perm-game-controls">
              <div class="sort-control perm-pills" role="group" aria-label={`Permissions for ${entry.title}`}>
                <button
                  type="button"
                  aria-pressed={entry.networking}
                  onclick={() => handleToggleGamePermission(entry, 'networking')}
                >Networking</button>
                <button
                  type="button"
                  aria-pressed={!!entry.socialGraph}
                  onclick={() => handleToggleGamePermission(entry, 'socialGraph')}
                >Social graph</button>
                <button
                  type="button"
                  aria-pressed={entry.storageRead}
                  onclick={() => handleToggleGamePermission(entry, 'storageRead')}
                >Read storage</button>
                <button
                  type="button"
                  aria-pressed={entry.storageWrite}
                  onclick={() => handleToggleGamePermission(entry, 'storageWrite')}
                >Write storage</button>
              </div>
              <div class="perm-game-actions">
                {#if entry.usage && entry.usage.usedBytes > 0}
                  <button
                    type="button"
                    class="ghost-btn"
                    onclick={() => handleClearGameExtraStorage(entry.gameId)}
                  >Clear storage</button>
                {/if}
                {#if entry.datadirGrant}
                  <button
                    type="button"
                    class="ghost-btn"
                    data-testid={`settings-disconnect-datadir-${entry.gameId}`}
                    onclick={() => handleDisconnectSharedDatadir(entry.gameId)}
                  >Unshare saves ({entry.datadirGrant.targetTitle})</button>
                {/if}
                <button
                  type="button"
                  class="ghost-btn"
                  onclick={() => handleResetGamePermissions(entry.gameId)}
                >Reset</button>
              </div>
            </div>
          </div>
        </SettingsGroupItem>
      {/each}
    </SettingsGroup>

    <SettingsGroup title="Voice &amp; mic">
      <SettingsGroupItem>
        <label class="row toggle-row">
          <span class="row-copy">
            <strong>Listen to in-game voice</strong>
            <span class="sub">
              Hear other players talking in multiplayer games.
            </span>
          </span>
          <span class="switch">
            <input
              type="checkbox"
              role="switch"
              aria-label="Listen to in-game voice"
              checked={voiceListenEnabled}
              onchange={toggleVoiceListen}
            />
            <span class="slider" aria-hidden="true"></span>
          </span>
        </label>
      </SettingsGroupItem>

      <SettingsGroupItem>
        <label class="row toggle-row">
          <span class="row-copy">
            <strong>Auto-mute overmuted players</strong>
            <span class="sub">
              Automatically mute in-game voice and chat from players widely muted in your social graph. You can still unmute anyone per session.
            </span>
          </span>
          <span class="switch">
            <input
              type="checkbox"
              role="switch"
              aria-label="Auto-mute overmuted players"
              data-testid="settings-auto-mute-overmuted"
              checked={autoMuteOvermutedEnabled}
              onchange={toggleAutoMuteOvermuted}
            />
            <span class="slider" aria-hidden="true"></span>
          </span>
        </label>
      </SettingsGroupItem>

      <SettingsGroupItem>
        <label class="row toggle-row">
          <span class="row-copy">
            <strong>Speak in-game</strong>
            <span class="sub">
              Use your microphone to talk with players in multiplayer games. Requests mic permission only when active.
            </span>
          </span>
          <span class="switch">
            <input
              type="checkbox"
              role="switch"
              aria-label="Speak in-game"
              checked={voiceSpeakEnabled}
              onchange={toggleVoiceSpeak}
            />
            <span class="slider" aria-hidden="true"></span>
          </span>
        </label>
      </SettingsGroupItem>

      <SettingsGroupItem>
        <div class="row stack-mobile">
          <div class="row-copy">
            <strong>Microphone mode</strong>
            <span class="sub">
              {micMode === 'ptt'
                ? 'Hold V (or hold the on-screen mic pill on touch) to transmit. Applies to voice chat, streams, and calls.'
                : 'Continuous mic — transmits automatically when speech is detected (no push-to-talk needed). Applies to voice chat, streams, and calls.'}
            </span>
          </div>
          <div class="sort-control" role="group" aria-label="Microphone mode">
            <button
              type="button"
              aria-pressed={micMode === 'ptt'}
              onclick={() => changeMicMode('ptt')}>Push to talk</button
            >
            <button
              type="button"
              aria-pressed={micMode === 'open'}
              onclick={() => changeMicMode('open')}>Voice activity</button
            >
          </div>
        </div>
      </SettingsGroupItem>

      <SettingsGroupItem>
        <label class="row toggle-row">
          <span class="row-copy">
            <strong>Voice cleanup</strong>
            <span class="sub">
              Reduces background noise, boosts quiet speech, and softens loud peaks.
            </span>
          </span>
          <span class="switch">
            <input
              type="checkbox"
              role="switch"
              aria-label="Voice cleanup"
              data-testid="settings-voice-compressor"
              checked={voiceCompressorEnabled}
              onchange={toggleVoiceCompressor}
            />
            <span class="slider" aria-hidden="true"></span>
          </span>
        </label>
      </SettingsGroupItem>

      <SettingsGroupItem isLast={true}>
        <div class="row stack-mobile">
          <div class="row-copy">
            <label for="settings-mic-device"><strong>Microphone</strong></label>
            <span class="sub">
              Choose which microphone Iris Games uses for voice chat, streams, and calls.
            </span>
          </div>
          <div class="mic-select-wrap">
            <select
              id="settings-mic-device"
              class="mic-select"
              aria-label="Microphone"
              data-testid="settings-mic-select"
              value={micDeviceId}
              disabled={micPermission === 'unsupported'}
              onchange={changeMicDevice}
            >
              <option value="">System default</option>
              {#if micDeviceId && !micDevices.some((d) => d.deviceId === micDeviceId)}
                <option value={micDeviceId}>Saved microphone</option>
              {/if}
              {#each micDevices as dev (dev.deviceId)}
                <option value={dev.deviceId}>{dev.label}</option>
              {/each}
            </select>
            <button
              type="button"
              class="ghost-btn"
              data-testid="settings-mic-test"
              disabled={micPermission === 'unsupported'}
              onclick={toggleMicTest}
            >
              <StableLabel active={micTesting ? 'Stop test' : 'Test mic'} states={['Test mic', 'Stop test']} />
            </button>
          </div>
        </div>
        {#if micTesting}
          <div class="mic-test-wrap" data-testid="settings-mic-meter">
            <div
              class="mic-meter-track"
              role="meter"
              aria-label="Microphone level"
              aria-valuemin="0"
              aria-valuemax="100"
              aria-valuenow={Math.round(micTestLevel * 100)}
            >
              <div
                class="mic-meter-fill"
                class:warn={micTestNoSignal}
                style:width={`${Math.round(micTestLevel * 100)}%`}
              ></div>
            </div>
            <span class="mic-test-label" class:warn={micTestNoSignal}>
              {#if micTestNoSignal}
                No mic signal — check input or mute switch
              {:else if micTestLevel > 0.05}
                Signal detected
              {:else}
                Speak to test microphone…
              {/if}
            </span>
          </div>
        {:else if micTestError}
          <p class="presence-status mic-test-err" role="alert">{micTestError}</p>
        {/if}
        <p class="presence-status">
          {#if micPermission === 'unsupported'}
            Unavailable · This browser doesn’t support microphone capture.
          {:else if micPermission === 'denied'}
            Blocked · Allow microphone access for this site in your browser settings.
          {:else if !voiceListenEnabled && !voiceSpeakEnabled}
            Off · In-game listening and speaking are both disabled.
          {:else if voiceSpeakEnabled}
            {voiceListenEnabled ? 'Listen & speak on' : 'Speak only (listening off)'} · {micMode === 'ptt'
              ? 'Push to talk (hold V)'
              : 'Voice activity'}
          {:else}
            Listen only · Speaking is off until you turn it on.
          {/if}
        </p>
      </SettingsGroupItem>
    </SettingsGroup>

    <SettingsGroup title="Notifications">
      <SettingsGroupItem isLast={true}>
        <label class="row toggle-row">
          <span class="row-copy">
            <strong>Desktop notifications</strong>
            <span class="sub">
              Notify for incoming messages and multiplayer joins or leaves when Iris Games isn’t in the foreground.
            </span>
          </span>
          <span class="switch">
            <input
              type="checkbox"
              role="switch"
              aria-label="Desktop notifications"
              checked={notificationsEnabled}
              onchange={toggleNotifications}
            />
            <span class="slider" aria-hidden="true"></span>
          </span>
        </label>
        <div class="notif-status-row">
          <p class="presence-status">
            {#if !notificationsEnabled}
              Off · Background browser notifications are muted.
            {:else if notifPermission === 'unsupported'}
              Unavailable · This browser doesn’t support desktop notifications.
            {:else if notifPermission === 'granted'}
              Allowed · Active whenever Iris Games is in the background.
            {:else if notifPermission === 'denied'}
              Blocked · Enable notifications for this site in your browser settings.
            {:else}
              On · Click Enable notifications here or in chat to allow browser alerts.
            {/if}
          </p>
          {#if notificationsEnabled && notifPermission === 'default'}
            <button
              type="button"
              class="ghost-btn"
              data-testid="settings-enable-notifications"
              onclick={allowNotificationsNow}
            >Enable notifications</button>
          {/if}
        </div>
      </SettingsGroupItem>
    </SettingsGroup>

    <SettingsGroup title="Store & recommendations">
      <SettingsGroupItem>
        <div class="row stack-mobile">
          <div class="row-copy">
            <strong>Default store sort</strong>
            <span class="sub">Initial order when browsing the Store.</span>
          </div>
          <div class="sort-control" role="group" aria-label="Default store sort">
            {#each STORE_SORT_OPTIONS as option (option.id)}
              <button
                type="button"
                aria-pressed={sort === option.id}
                onclick={() => onSortChange(option.id)}>{option.label}</button
              >
            {/each}
          </div>
        </div>
      </SettingsGroupItem>

      <SettingsGroupItem>
        <label class="row toggle-row">
          <span class="row-copy">
            <strong>Personalize For you</strong>
            <span class="sub">
              Uses a local model trained on your playtime, saves, and searches. Never leaves this device.
            </span>
          </span>
          <span class="switch">
            <input
              type="checkbox"
              role="switch"
              aria-label="Personalize For you"
              checked={personalizeEnabled}
              onchange={togglePersonalize}
            />
            <span class="slider" aria-hidden="true"></span>
          </span>
        </label>
      </SettingsGroupItem>

      <SettingsGroupItem isLast={true}>
        <div class="row">
          <div class="row-copy">
            <strong>Reset taste model</strong>
            <span class="sub">Clears learned For you preferences without erasing tracked playtime.</span>
          </div>
          <button type="button" class="ghost-btn reset-taste-btn" onclick={handleResetTaste}>
            <CopyLabel copied={tasteResetDone} label="Reset taste" copiedLabel="Taste reset" />
          </button>
        </div>
      </SettingsGroupItem>
    </SettingsGroup>

    <SettingsGroup title="Peer-to-peer">
      <SettingsGroupItem>
        <label class="row toggle-row">
          <span class="row-copy">
            <strong>Direct peer sharing</strong>
            <span class="sub">
              Share cached game files directly with nearby devices and friends. Unlimited on local networks and for friends when idle, slower while you play. Players in the same game share files with each other.
            </span>
          </span>
          <span class="switch">
            <input
              type="checkbox"
              role="switch"
              aria-label="P2P discovery and block sharing"
              checked={p2pEnabled}
              onchange={toggleP2P}
            />
            <span class="slider" aria-hidden="true"></span>
          </span>
        </label>
        <div class="notif-status-row">
          <p class="presence-status" data-testid="settings-p2p-status">
            {#if !p2pEnabled}
              Off · Using game servers only.
            {:else if $p2pBandwidth.paused}
              Paused · Background sharing is paused until you resume.
            {:else if $p2pBandwidth.mode === 'multiplayer'}
              Slower during online play · Players in your game come first{#if $p2pBandwidth.totalBps > 0} · ↑ {formatUploadRate($p2pBandwidth.totalBps)}{/if}.
            {:else if $p2pBandwidth.mode === 'solo'}
              Throttled for active game · Reduced speeds while playing{#if $p2pBandwidth.totalBps > 0} · ↑ {formatUploadRate($p2pBandwidth.totalBps)}{/if}.
            {:else if p2pStatus?.state === 'active'}
              Active · {p2pStatus.connectedPeers} {p2pStatus.connectedPeers === 1 ? 'peer' : 'peers'} connected{#if p2pStatus.lanPeers > 0 || p2pStatus.friendPeers > 0} ({[p2pStatus.lanPeers > 0 ? `${p2pStatus.lanPeers} LAN` : '', p2pStatus.friendPeers > 0 ? `${p2pStatus.friendPeers} ${p2pStatus.friendPeers === 1 ? 'friend' : 'friends'}` : ''].filter(Boolean).join(', ')}){/if}{#if $p2pBandwidth.totalBps > 0} · ↑ {formatUploadRate($p2pBandwidth.totalBps)}{/if}{#if p2pStatus.servedBlocks > 0} · {p2pStatus.servedBlocks} {p2pStatus.servedBlocks === 1 ? 'block' : 'blocks'} shared{/if}.
            {:else if p2pStatus?.state === 'starting'}
              Connecting to peers…
            {:else if p2pStatus?.state === 'unsupported'}
              Unavailable in this browser · Using game servers only.
            {:else}
              Ready · Starts automatically while browsing the store.
            {/if}
          </p>
          {#if p2pEnabled && $p2pBandwidth.paused}
            <button
              type="button"
              class="ghost-btn"
              data-testid="settings-p2p-resume"
              onclick={() => p2pActivity.setManuallyPaused(false)}
            >Resume sharing</button>
          {:else if p2pEnabled && $p2pBandwidth.highBandwidth}
            <button
              type="button"
              class="ghost-btn"
              data-testid="settings-p2p-pause"
              onclick={() => p2pActivity.setManuallyPaused(true)}
            >Pause sharing</button>
          {/if}
        </div>
      </SettingsGroupItem>

      <SettingsGroupItem isLast={true}>
        <div class="row">
          <div class="row-copy">
            <strong>Verified block cache</strong>
            <span class="sub">
              {#if cacheStats}
                {formatBytes(Math.max(cacheStats.idbBytes, cacheStats.ramBytes))} of {formatBytes(cacheStats.maxIdbBytes)} used · Local cache for verified game and index blocks.
              {:else}
                Local cache for verified game and index blocks (up to 1 GiB).
              {/if}
            </span>
          </div>
          <button type="button" class="ghost-btn clear-cache-btn" onclick={handleClearBlockCache}>
            <CopyLabel copied={cacheCleared} label="Clear cache" copiedLabel="Cache cleared" />
          </button>
        </div>
      </SettingsGroupItem>
    </SettingsGroup>

    <SettingsGroup title="About">
      <SettingsGroupItem isLast={true}>
        <div class="row stack-mobile">
          <div class="row-copy">
            <strong>Iris Games</strong>
            <span class="sub">Open-source game store and browser sandbox.</span>
          </div>
          <div class="native-links">
            <a
              class="ghost-btn"
              href={IRIS_GAMES_REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="settings-source-link"
            >
              Source code
              <Icon name="external" size={14} />
            </a>
            <a
              class="ghost-btn"
              href={appAssetPath('THIRD_PARTY.txt')}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="settings-notices-link"
            >
              Third-party notices
            </a>
          </div>
        </div>
      </SettingsGroupItem>
    </SettingsGroup>
  </div>
</div>

<style>
  .native-card {
    display: grid;
    gap: 14px;
  }
  .native-head {
    display: flex;
    align-items: flex-start;
    gap: 12px;
  }
  .native-badge {
    width: 34px;
    height: 34px;
    border-radius: 11px;
    display: grid;
    place-items: center;
    flex: none;
    background: #d5ff781c;
    color: var(--lime);
    box-shadow: inset 0 0 0 1px #d5ff783d;
  }
  .native-links {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 10px;
  }
  .native-links a {
    text-decoration: none;
  }
  .native-primary-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    min-height: 36px;
    padding: 0 16px;
    border-radius: 999px;
    background: var(--lime);
    color: #0e1020;
    font: inherit;
    font-size: 13.5px;
    font-weight: 660;
    border: 0;
    cursor: pointer;
    transition: transform 0.14s ease, filter 0.14s ease;
  }
  .native-primary-btn:hover {
    filter: brightness(1.06);
    transform: translateY(-1px);
  }
  .native-primary-btn:focus-visible {
    outline: 2px solid #fff;
    outline-offset: 2px;
  }

  .perm-game-row {
    display: grid;
    gap: 10px;
  }
  .perm-game-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .perm-game-controls {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .perm-game-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .settings-page {
    max-width: 760px;
    margin: 0 auto;
    display: grid;
    gap: 22px;
    --iris-settings-surface: #15172a;
    --iris-settings-divider: #ffffff12;
    --iris-settings-muted: #adb0c8;
    --iris-settings-focus: #d5ff78;
    --iris-settings-row-hover: #ffffff0a;
    --iris-settings-shadow: inset 0 0 0 1px #ffffff12;
  }

  .crumbs {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 14px;
    color: var(--soft);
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
  }
  .crumbs a:hover {
    color: #fff;
    background: #ffffff16;
  }
  .crumbs [aria-current] {
    color: #fff;
    font-weight: 560;
  }

  .page-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
  }
  h1 {
    margin: 0;
    font-size: clamp(28px, 4vw, 36px);
    letter-spacing: -0.04em;
    font-weight: 680;
    line-height: 1.1;
  }
  .lead {
    margin: 6px 0 0;
    color: var(--soft);
    font-size: 15px;
  }
  .viewer-pill {
    display: inline-flex;
    align-items: center;
    min-height: 34px;
    gap: 7px;
    padding: 6px 12px;
    border-radius: 999px;
    background: #181a2e;
    border: 1px solid #ffffff16;
    color: #d9dbf0;
    font: inherit;
    font-size: 13px;
    font-weight: 560;
    cursor: pointer;
    --pub-ring: #181a2e;
    max-width: 100%;
    transition: background 0.15s, border-color 0.15s, color 0.15s;
  }
  .viewer-pill:hover {
    background: #232642;
    border-color: #d5ff7866;
    color: #fff;
  }

  .groups {
    display: grid;
    gap: 24px;
  }
  .settings-page :global(.iris-settings-group-surface) {
    border-radius: 18px;
  }
  .settings-page :global(.iris-settings-group-item-default) {
    padding: 15px 18px;
  }

  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
  }
  .toggle-row {
    cursor: pointer;
  }
  .toggle-row.dim {
    opacity: 0.52;
    cursor: default;
  }
  .presence-status {
    margin: 10px 0 0;
    font-size: 13px;
    color: var(--soft);
  }
  .notif-status-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    min-height: 32px;
    margin-top: 10px;
  }
  .notif-status-row .presence-status {
    margin-top: 0;
    flex: 1;
    min-width: 180px;
  }
  .mic-select-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: nowrap;
    justify-content: flex-end;
    flex: none;
  }
  .mic-select {
    min-width: 155px;
    max-width: 220px;
    height: 36px;
    padding: 0 16px;
    border-radius: 999px;
    border: 1px solid #ffffff22;
    background: #121426;
    color: #fff;
    font: inherit;
    font-size: 13.5px;
    cursor: pointer;
  }
  .mic-select:focus-visible {
    outline: 2px solid var(--green);
    outline-offset: 2px;
  }
  .mic-test-wrap {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 10px;
  }
  .mic-meter-track {
    height: 7px;
    border-radius: 999px;
    background: #ffffff14;
    overflow: hidden;
  }
  .mic-meter-fill {
    height: 100%;
    border-radius: 999px;
    background: var(--lime);
    transition: width 70ms linear;
  }
  .mic-meter-fill.warn {
    background: #fbbf24;
  }
  .mic-test-label {
    font-size: 12.5px;
    color: var(--soft);
  }
  .mic-test-label.warn {
    color: #fde68a;
  }
  .mic-test-err {
    color: #ffb8c5;
  }
  .row-copy {
    display: grid;
    gap: 3px;
    min-width: 0;
  }
  .row-copy strong {
    font-size: 15px;
    font-weight: 600;
    color: #f8f8ff;
  }
  .sub {
    font-size: 13px;
    color: var(--soft);
    line-height: 1.4;
  }

  /* Accessible lime pill switch */
  .switch {
    position: relative;
    display: inline-flex;
    align-items: center;
    width: 46px;
    height: 26px;
    flex: 0 0 auto;
  }
  .switch input {
    position: absolute;
    inset: 0;
    margin: 0;
    opacity: 0;
    cursor: pointer;
    z-index: 1;
  }
  .slider {
    width: 46px;
    height: 26px;
    border-radius: 999px;
    background: #ffffff1f;
    box-shadow: inset 0 0 0 1px #ffffff24;
    position: relative;
    transition: background 0.16s ease, box-shadow 0.16s ease;
  }
  .slider::after {
    content: '';
    position: absolute;
    top: 3px;
    left: 3px;
    width: 20px;
    height: 20px;
    border-radius: 50%;
    background: #e6e8f6;
    transition: transform 0.16s ease, background 0.16s ease;
  }
  .switch input:checked + .slider {
    background: #d5ff78;
    box-shadow: inset 0 0 0 1px #d5ff78;
  }
  .switch input:checked + .slider::after {
    transform: translateX(20px);
    background: #101523;
  }
  .switch input:focus-visible + .slider {
    outline: 2px solid var(--lime);
    outline-offset: 2px;
  }

  .stats-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    flex-wrap: wrap;
  }
  .stats-grid {
    display: flex;
    align-items: center;
    gap: 24px;
    flex-wrap: wrap;
  }
  .stat {
    display: grid;
    gap: 2px;
  }
  .stat-label {
    font-size: 12px;
    color: var(--soft);
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
  .stat-value {
    font-size: 20px;
    font-weight: 660;
    letter-spacing: -0.02em;
    color: #fff;
  }
  .stat-value.lime {
    color: var(--lime);
  }
  .local-save { flex-wrap: wrap; }
  .local-save .row-copy { flex: 1 1 160px; overflow-wrap: anywhere; }
  @media (max-width: 440px) {
    .local-save:has(.danger-btn) .row-copy { flex-basis: 100%; }
  }
  .clear-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .empty-note {
    margin: 12px 0 0;
    color: var(--soft);
    font-size: 14px;
    line-height: 1.45;
  }

  .game-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .game-link {
    display: grid;
    gap: 2px;
    min-width: 0;
    flex: 1;
    text-decoration: none;
    color: inherit;
    justify-content: start;
    align-items: start;
  }
  .game-title {
    font-size: 15px;
    font-weight: 600;
    color: #fff;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .game-link:hover .game-title {
    color: var(--lime);
  }
  .game-meta {
    font-size: 13px;
    color: var(--soft);
  }
  .game-end {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex: 0 0 auto;
  }
  .time-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 5px 10px;
    border-radius: 999px;
    background: #d5ff7816;
    color: var(--lime);
    box-shadow: inset 0 0 0 1px #d5ff782b;
    font-size: 13px;
    font-weight: 600;
    white-space: nowrap;
  }

  .sens-control {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    flex: 0 0 auto;
  }
  .sens-range {
    width: 148px;
    accent-color: var(--lime);
    cursor: pointer;
  }
  .sens-value {
    min-width: 44px;
    text-align: right;
    font-size: 13px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    color: var(--lime);
  }

  .ghost-btn,
  .danger-btn,
  .icon-trash {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border: 0;
    font: inherit;
    cursor: pointer;
    border-radius: 999px;
    transition: background 0.15s, color 0.15s;
  }
  .ghost-btn {
    padding: 7px 14px;
    font-size: 13px;
    font-weight: 560;
    background: #ffffff0e;
    color: #e4e6f5;
    box-shadow: inset 0 0 0 1px #ffffff16;
    text-decoration: none;
    white-space: nowrap;
  }
  .reset-taste-btn {
    min-width: 108px;
  }
  .clear-cache-btn {
    min-width: 118px;
  }
  .ghost-btn:hover:not(:disabled) {
    background: #ffffff1c;
    color: #fff;
  }
  .ghost-btn:disabled {
    opacity: 0.38;
    cursor: default;
  }
  .danger-btn {
    padding: 7px 14px;
    font-size: 13px;
    font-weight: 600;
    background: #ff5d7829;
    color: #ff98aa;
    box-shadow: inset 0 0 0 1px #ff5d7855;
    white-space: nowrap;
  }
  .danger-btn:hover {
    background: #ff5d783d;
    color: #fff;
  }
  .icon-trash {
    width: 32px;
    height: 32px;
    color: var(--soft);
    background: transparent;
  }
  .icon-trash:hover {
    background: #ff5d7822;
    color: #ff98aa;
  }

  .sort-control {
    display: flex;
    align-items: center;
    gap: 3px;
    padding: 3px;
    border-radius: 999px;
    background: #0d0f20;
    border: 1px solid #ffffff14;
    flex-wrap: nowrap;
    max-width: 100%;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .message-policy {
    justify-self: start;
    margin: 6px 0;
    flex-wrap: wrap;
    border-radius: 17px;
  }
  .sort-control::-webkit-scrollbar {
    display: none;
  }
  .sort-control button {
    height: 30px;
    padding: 0 11px;
    border: 0;
    border-radius: 999px;
    background: transparent;
    color: var(--soft);
    font: inherit;
    font-size: 13px;
    font-weight: 560;
    white-space: nowrap;
    cursor: pointer;
  }
  .sort-control button:hover {
    color: #fff;
    background: #ffffff10;
  }
  .sort-control button[aria-pressed='true'] {
    color: var(--lime);
    background: #d5ff781c;
    box-shadow: inset 0 0 0 1px #d5ff7836;
  }

  @media (max-width: 640px) {
    .settings-page :global(.iris-settings-group-item-default) {
      padding: 13px 14px;
    }
    .stack-mobile {
      flex-direction: column;
      align-items: stretch;
    }
    .sens-control {
      width: 100%;
    }
    .sens-range {
      flex: 1;
      min-width: 0;
      width: auto;
    }
    .sort-control {
      width: 100%;
    }
    .sort-control button {
      flex: 1 0 auto;
      padding: 0 8px;
    }
    .stats-grid {
      gap: 16px;
    }
    .stat-value {
      font-size: 18px;
    }
  }
</style>
