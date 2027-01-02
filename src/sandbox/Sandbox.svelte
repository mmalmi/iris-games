<script lang="ts">
  import '../styles.css'
  import { CanvasGestures } from './gestures'
  import {
    DEFAULT_RAF_PERIOD_MS,
    GPU_BUSY_AUDIO_CADENCE_MS,
    OVERLAP_STEP_MIN_MS,
    canKickGpuStep,
    extractRawPointerDelta,
    requestRawPointerLock,
    updateRafPeriod,
  } from './frame-pacing'
  import { onDestroy, onMount, tick } from 'svelte'
  import { get } from 'svelte/store'
  import { getP2PBandwidthSnapshot, p2pActivity, peerClassLabel } from '../p2p-policy'
  import { canShortcut } from '../shortcuts'
  import Community from '../Community.svelte'
  import {
    DEFAULT_MOUSE_SENSITIVITY,
    MOUSE_SENSITIVITY_MAX,
    MOUSE_SENSITIVITY_MIN,
    MOUSE_SENSITIVITY_STEP,
    formatMouseSensitivity,
    resolveGameMetaFromSearch,
    startPlaySession,
    type PlaySessionController,
  } from '../playtime'
  import { readSavedSelection, readSavedViewer } from '../publisher-directory'
  import CopyLabel from '../CopyLabel.svelte'
  import Icon from '../Icon.svelte'
  import OverlayAlerts, { type StreamHudMessage } from '../OverlayAlerts.svelte'
  import ProgressBar from '../ProgressBar.svelte'
  import Publisher from '../Publisher.svelte'
  import SessionCount from './SessionCount.svelte'
  import SessionHost from './SessionHost.svelte'
  import StableLabel, { type StableLabelState } from '../StableLabel.svelte'
  import Live from '../live/Live.svelte'
  import Profile from '../live/Profile.svelte'
  import { gameLibrary, listingHref, onGames } from '../entries'
  import { GAMES_ORIGIN, NOINDEX_ROBOTS, STORE_DESCRIPTION, STORE_URL, applyPageMeta } from '../seo'
  import { NATIVE_DESKTOP_APP_URL, appAssetPath } from '../site-links'
  import type { Account } from '../accounts'
  import type { PreparedSandbox } from '../game-import'
  import type { PlayerStatePatch } from '../player-host'
  import type { SessionAccess } from '../publisher-trust'
  import { npubEncode } from 'nostr-tools/nip19'
  import {
    encodeJoinToken,
    extractHashParam,
    listingPath,
    parseAddress,
    parseHashRoute,
    parsePathRoute,
    playPath,
    withHashParam,
    withoutHashSessionParams,
  } from '../haps-address'
  import {
    addMutualGameFriend,
    friendChatStore,
    leaveFriendGame,
    rememberSessionPlayers,
    startFriendChat,
  } from '../friend-chat'
  import type { PresenceGame } from '../presence'
  import {
    gamePersonal,
    setHudChat,
    setMicDeviceId,
    setMicMode,
    setMouseSensitivity,
    setShowActivity,
    setShowOverlayHint,
    setVoiceListen,
    setVoiceSpeak,
  } from '../game-linear-store'
  import { remoteBlock } from '../pack'
  import ActivityMonitor, { type ActivitySnapshot } from './ActivityMonitor.svelte'
  import type { NostrProfiles } from './nostr-profiles'
  import PermissionsModal from './PermissionsModal.svelte'
  import { getSharedGameExtraStorage } from './game-storage'
  import {
    acquireHostSessionLease,
    clearStoredHostSession,
    readStoredHostSession,
    saveStoredHostSession,
    type HostSessionLease,
    type StoredHostSession,
  } from './host-session'
  import { SandboxHostIo, type HostIoStats } from './host-io'
  import type { UploadFileRequest } from './file-upload'
  import {
    DEFAULT_GAME_STORAGE_QUOTA_BYTES,
    DEFAULT_GAME_PERMISSIONS,
    migrateLegacyGamePermissions,
    rememberedPermissions,
    resolveGameScopeId,
    setGamePermission,
    subscribePermissions,
    type GamePermissions,
    type PermissionKind,
  } from './permissions'
  import {
    mediaIndicator,
    queryMediaPermission,
    setPreferredMicDeviceId,
    setPttHeld,
    syncIndicatorMicMode,
  } from '../media-devices'
  import type { SessionVoicePacket } from './session-voice'
  import type { SessionVoiceEngine } from './voice-engine'
  import {
    closeNotificationsByTag,
    isAppInForeground,
    notifyBackgroundMessage,
    registerDmFocusHandler,
  } from '../notifications'
  import { createSessionPeerNotifier } from './peer-notifications'
  import { resolveShooterTouchButtons } from './spec'
  import { MAX_CHAT_HISTORY, type SessionChatMessage } from './session-chat'
  import type { SessionChatBinding, SessionChatLine } from '../SessionChat.svelte'
  import { publisherLabel } from '../profile-name'
  import { markMutualFavorite, setRelationsViewer, userRelations } from '../user-relations'
  import {
    ensureGraph,
    fetchPublisherContext,
    hydrateCached,
    ingestProfileEvent,
    prepareHostSocialGraph,
    publisherDirectory,
    relationshipFor,
    setViewer,
    watchPublishers,
  } from '../publisher-directory'
  import {
    INPUT_HUD_CLIP,
    INPUT_HUD_PEER_TOKENS,
    INPUT_SKIP_RENDER,
    INPUT_TEXT_INPUT,
    INPUT_UPLOAD_FILE,
    INPUT_WORLD_TREE,
    INPUT_PUBLIC_WORLDS,
    INPUT_TEX_INDEXED,
    INPUT_MULTIPLAYER_MENU,
    KEY_HI,
    KEY_LO,
    MAX_TEXTURES,
    ROLE_CLIENT,
    ROLE_HOST,
    ROLE_MESH,
    ROLE_SOLO,
    STEP_OPEN_MULTIPLAYER,
    STEP_QUIT,
    STEP_RENDER,
    INPUT_QUIT,
    INPUT_PICK_MODEL,
    INPUT_PICK_RIG,
    INPUT_RENDERER_MASK,
    INPUT_WEBGL,
    INPUT_WEBGL_MANUAL,
    INPUT_WEBGPU,
    INPUT_MANY_REQUESTS,
    STEP_POINTER_LOCK,
    STEP_TOUCH_GESTURES,
    STEP_TOUCH_POINTS,
    STEP_TEXT_INPUT,
    TOUCH_BEGAN,
    TOUCH_ENDED,
    TOUCH_MAX,
    STEP_SAVE_DIRTY,
    type FramePacket,
    type InputPacket,
  } from './abi'
  import { SandboxRuntime, type SandboxBinaryAsset, type SandboxSlowPhase } from './runtime'
  import { effectiveMaxPlayers } from './spec'
  import { SandboxAudio, SandboxRenderer } from './renderer'
  import { gameShaders } from './lighting.ts'
  import { computeStartupProgress } from './startup-progress'
  import {
    AuthRejectedError,
    AuthRequiredError,
    JOIN_SLOW_MS,
    SandboxNet,
    parseJoin,
    type AuthSigner,
    type ConnectedPeer,
    type JoinTarget,
    type NetLinkStats,
    type NetSession,
    type NetSessionStatus,
  } from './net'
  import {
    SandboxElectedNet,
    SandboxMeshNet,
    WorldCheckpointStore,
    createWorldTarget,
    parseWorldHash,
    type WorldCheckpointPayload,
    type WorldMode,
    type WorldTarget,
  } from './world-room'
  import {
    SessionPublisher,
    accessLabel,
    canonicalGameQueryFromSearch,
    getCachedOpenSessions,
    rankOpenSessions,
    sessionGameKeyFromSearch,
    subscribeOpenSessions,
    type ListedAccess,
    type OpenSession,
  } from './lobby'
  import { FallbackStore, nhashDecode, type CID, type Store } from '@hashtree/core'
  import { getHashtreeInstance } from '../hashtree'
  import {
    checkSaveSize,
    hashtreeSaves,
    parseSaveHash,
    type LoadedSaveRoot,
    type LocalSave,
    type SaveSigner,
  } from './storage'
  import { WorldTreeError, WorldTreeSession } from './world-tree-session'
  import { PublicWorldHub, publicWorldNamespace } from './public-worlds'
  import {
    createDeviceAppSigner,
    ensureDeviceKeySession,
    loadDeviceKeySession,
    prefetchDeviceKeyRoster,
    type DeviceKeySession,
  } from './device-key'
  import {
    dismissDatadirSuggestion,
    findCompatibleSaveSources,
    getDatadirGrant,
    isDatadirSuggestionDismissed,
    resolveEffectiveSaveBaseSlot,
    revokeDatadirGrant,
    setDatadirGrant,
    type CompatibleSaveSource,
    type DatadirGrant,
  } from './datadir-grants'
  import {
    DEFAULT_ESCAPE_ALIAS,
    ESCAPE_ALIAS_ACTION,
    escapeAliasStorageKey,
    formatKeyLabel,
    fullscreenHint,
    isAllowedEscapeAlias,
    pointerUnlockHint,
    readEscapeAlias,
    resolvePhysicalKey,
    shouldLockEscape,
    supportsFullscreen,
    supportsKeyboardLock,
    syncEscapeKeyboardLock,
    followShift,
    isModifierRemapped,
  } from './escape'
  import { GamepadPoller } from './gamepad'

  export let bundle: PreparedSandbox
  export let gameAddress: { author: string; name: string } | null | undefined = undefined
  const gameScopeId =
    gameAddress === null
      ? bundle.gameId
      : resolveGameScopeId({
          bundleGameId: bundle.gameId,
          author: gameAddress?.author,
          packageName: gameAddress?.name,
          pathname: typeof location !== 'undefined' ? location.pathname : '',
          search: typeof location !== 'undefined' ? location.search : '',
          hash: typeof location !== 'undefined' ? location.hash : '',
        })
  const overlayAcceptFriendStates = ['Accept', 'Accepting…'] as const
  const overlayFriendStates: readonly StableLabelState[] = [
    { label: 'Add friend', icon: 'plus' },
    { label: 'Sending…', icon: 'plus' },
    { label: 'Request sent' },
  ]
  const overlayMicStates = ['Mic', 'Allow mic', 'Mic (V)', 'Mic on'] as const
  const refreshSessionsStates = ['Refresh', 'Checking…'] as const
  export let minimized = false
  export let updateLabel = ''
  export let showFloatingUpdate = false
  export let updatingVersion = false
  export let updateError = ''
  export let onApplyUpdate: (() => void) | undefined = undefined
  export let onDismissUpdate: (() => void) | undefined = undefined
  export let onQuit: (() => void) | undefined = undefined
  export let onReturnToStore: (() => void) | undefined = undefined
  export let onExpandPlayer: (() => void) | undefined = undefined
  export let onPlayerState: ((patch: PlayerStatePatch) => void) | undefined = undefined
  let lastUpdateError = ''
  $: if (updateError && updateError !== lastUpdateError) {
    lastUpdateError = updateError
    flash(updateError)
  } else if (!updateError) {
    lastUpdateError = ''
  }
  let prevMinimized = minimized
  let canonicalGameUrl = STORE_URL
  $: if (!minimized) {
    const desc = bundle.spec.objective || STORE_DESCRIPTION
    const parsedRoute = parseHashRoute(location.hash) ?? parsePathRoute(location.pathname, location.search)
    canonicalGameUrl =
      parsedRoute?.kind === 'play'
        ? GAMES_ORIGIN + listingPath({ author: parsedRoute.author, name: parsedRoute.name })
        : STORE_URL
    const ogUrl =
      parsedRoute?.kind === 'play'
        ? GAMES_ORIGIN + playPath({ author: parsedRoute.author, name: parsedRoute.name })
        : STORE_URL
    applyPageMeta({
      canonical: canonicalGameUrl,
      description: desc,
      robots: NOINDEX_ROBOTS,
      ogTitle: `${bundle.spec.title} · Iris Games`,
      ogDescription: desc,
      ogUrl,
    })
  }

  let glCanvas: HTMLCanvasElement
  let hudCanvas: HTMLCanvasElement
  let canvasW = 0
  let canvasH = 0
  function currentCanvasSize() {
    return {
      w: canvasW || glCanvas?.clientWidth || window.innerWidth,
      h: canvasH || glCanvas?.clientHeight || window.innerHeight,
    }
  }
  let hostDialog: HTMLDialogElement
  let controlsDialog: HTMLDialogElement
  let savesDialog: HTMLDialogElement
  let saveFileInput: HTMLInputElement
  let controlsModalOpen = false
  let savesModalOpen = false
  let saveBusy = false
  let pins: LocalSave[] = []
  let pendingPin: { key: string; restore: boolean } | undefined
  let pinOwner: string | undefined
  let activeDatadirGrant: DatadirGrant | null = null
  let compatibleSaves: CompatibleSaveSource[] = []
  let showOtherSaves = false
  let datadirNotified = false
  let saveMessage = ''
  let snapshotLink = ''
  let snapshotCopied = false
  let rebindingAction = ''
  let keyOverrides: Record<string, string> = {} // physicalKeyCode -> defaultGameKeyCode
  let actionToKey: Record<string, string> = {} // action -> currently bound physicalKeyCode
  let escapeAlias = DEFAULT_ESCAPE_ALIAS
  let fullscreenSupported = typeof document !== 'undefined' ? supportsFullscreen() : false
  let keyboardLockSupported = typeof navigator !== 'undefined' ? supportsKeyboardLock() : false
  let fullscreen = typeof document !== 'undefined' ? Boolean(document.fullscreenElement) : false
  let keyboardLocked = false
  let keyboardLockSeq = 0
  let pointerLockHintShown = false
  let social: Community
  let liveRef: Live
  let profileRef: Profile
  let alertsRef: OverlayAlerts
  let barEl: HTMLDivElement
  let menuBehindPanel = false
  let confirmQuit = false
  let unread = false
  let chatMessages: SessionChatMessage[] = []
  let voiceEngine: SessionVoiceEngine | undefined
  let voiceEngineLoading: Promise<SessionVoiceEngine | undefined> | undefined
  let speakingPeers = new Set<number>()
  let mutedPeerIds = new Set<number>()
  let mutedPeerPubkeys = new Set<string>()
  let unmutedPeerIds = new Set<number>()
  let unmutedPeerPubkeys = new Set<string>()
  let localTalking = false
  let voicePlaybackBlocked = false
  let voiceError = ''
  let sessionMicActivated = false
  let voicePermissionPending = false
  let voicePromptInFlight = false
  let windowFocused = typeof document === 'undefined' ? true : document.hasFocus()
  let pageVisible = typeof document === 'undefined' || !document.hidden
  $: voiceListen = $gamePersonal.settings.voiceListen
  $: autoMuteOvermuted = $gamePersonal.settings.autoMuteOvermuted
  $: voiceSpeakSetting = $gamePersonal.settings.voiceSpeak
  $: voiceCompressor = $gamePersonal.settings.voiceCompressor
  $: micMode = $gamePersonal.settings.micMode
  $: micDeviceId = $gamePersonal.settings.micDeviceId
  $: hudChat = $gamePersonal.settings.hudChat
  $: showOverlayHint = $gamePersonal.settings.showOverlayHint
  $: mouseSensitivity = $gamePersonal.settings.mouseSensitivity
  $: syncIndicatorMicMode(micMode)
  $: void setPreferredMicDeviceId(micDeviceId)
  $: inMultiplayer = Boolean(bundle.spec.multiplayer && net && (netStatus === 'hosting' || netStatus === 'connected'))
  // Keep mic hardware closed on session join/host in PTT mode until the user
  // explicitly enables mic in this session or presses V to talk.
  $: voiceMicWanted = Boolean(inMultiplayer && voiceSpeakSetting && (micMode === 'open' || sessionMicActivated))
  $: voicePttStandby = Boolean(
    inMultiplayer && voiceSpeakSetting && micMode === 'ptt' && !sessionMicActivated && !voicePermissionPending,
  )
  $: if (net) {
    net.setVoiceListen?.(voiceListen)
    net.setVoiceSpeakArmed?.(Boolean(inMultiplayer && voiceSpeakSetting && ($mediaIndicator.micActive || micMode === 'ptt')))
  }
  $: if (voiceEngine) {
    voiceEngine.setListenEnabled(voiceListen)
    voiceEngine.setMicMode(micMode)
    voiceEngine.setCompressor?.(voiceCompressor)
    voiceEngine.setPttHeld($mediaIndicator.pttHeld)
  }
  $: if (voiceMicWanted) {
    if (!voicePromptInFlight && !voicePermissionPending && !$mediaIndicator.micActive) {
      void syncSessionVoiceSpeak(true, false)
    }
  } else {
    voicePermissionPending = false
    if (voiceEngine) void voiceEngine.setSpeakEnabled(false)
  }
  $: if (!inMultiplayer) {
    sessionMicActivated = false
    voicePermissionPending = false
    if (voiceEngine) closeSessionVoice()
  }
  let chatNotifSeq = 0
  const chatNotificationTag = 'iris-games:chat:' + bundle.gameId
  let account: Account | undefined
  let sessionViewerPubkey: string | null = null
  let overlayFocused = false
  let modalPaused = false
  let profileCardPubkey: string | null = null
  let profileCardFallback = ''
  let sentFriendRequests = new Set<string>()
  let incomingFriendRequests = new Set<string>()
  let friendError = ''
  let friendBusy = new Set<string>()
  let streamViewers = 0
  let streamUnread = false
  $: effectiveViewer = account?.pubkey ?? sessionViewerPubkey ?? null
  $: setRelationsViewer(effectiveViewer)
  $: paused = overlayFocused || modalPaused || permissionsModalOpen || Boolean(activePromptKind) || Boolean(profileCardPubkey)
  $: anyModalOpen =
    netModalOpen ||
    controlsModalOpen ||
    savesModalOpen ||
    permissionsModalOpen ||
    Boolean(activePromptKind) ||
    modalPaused ||
    Boolean(profileCardPubkey)
  // Hosting or joining can authenticate the player long after the game booted.
  let gameDetails: PresenceGame | null = null
  $: playing = gameDetails && { ...gameDetails, multiplayer: inMultiplayer }
  const getPlaying = () => playing
  $: if (effectiveViewer && playing) {
    void startFriendChat(effectiveViewer, getPlaying)
  }
  let playSession: PlaySessionController | undefined
  $: showSessionIssue = Boolean(joinAuthError || clientClosedReason)
  $: retryJoinTarget = pendingJoinTarget ?? lastJoinTarget
  $: isJoiningSession =
    !ready &&
    !failure &&
    !showSessionIssue &&
    (Boolean(pendingJoinTarget) || Boolean(worldTarget)) &&
    netStatus === 'connecting'
  $: playSession?.setPaused(
    paused ||
      minimized ||
      netModalOpen ||
      controlsModalOpen ||
      savesModalOpen ||
      Boolean(failure) ||
      showSessionIssue ||
      !ready,
  )
  $: sessionState =
    failure || showSessionIssue || (netRole === ROLE_CLIENT && netStatus === 'closed')
      ? ('ended' as const)
      : ready
        ? ('active' as const)
        : ('loading' as const)
  $: isDirectHost = Boolean(!worldTarget && netRole === ROLE_HOST && netStatus === 'hosting')
  $: onPlayerState?.({
    title: bundle.spec.title,
    dockable: ready && sessionState === 'active',
    muted,
    toggleMute: !failure ? toggleMute : null,
    sessionState,
    hosting: isDirectHost,
    gameId: bundle.gameId,
  })
  $: if (minimized !== prevMinimized) {
    prevMinimized = minimized
    if (minimized) {
      closeAllOverlayModals(false)
      syncPauseSideEffects(true, false)
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {})
    } else if (!paused && !anyModalOpen) {
      syncPauseSideEffects(false, true)
    }
  }
  let streaming = false
  let streamPublic = false
  let showStreamChatOverlay = true
  let streamChatMessages: StreamHudMessage[] = []
  let audioStream: MediaStream | undefined
  let muted = false
  let failure = ''
  let slowPhase: SandboxSlowPhase | null = null
  let slowSnoozed = false
  let slowSnoozeTimer: ReturnType<typeof setTimeout> | undefined
  let rejectedSave:
    | { bytes: Uint8Array; seed: number; role: number; slot: string; pubkey?: string; isLocal: boolean }
    | undefined
  let recoveringSave = false
  let ready = false
  let frameCount = 0
  const fpsKey = 'iris-games.showFps'
  let showFps = false
  let fps = 0
  let fpsStart = 0
  let sampledFrames = 0
  try {
    showFps = localStorage.getItem(fpsKey) === 'true'
  } catch { /* Optional display preference. */ }

  function toggleFps() {
    showFps = !showFps
    fps = fpsStart = 0
    try {
      localStorage.setItem(fpsKey, String(showFps))
    } catch { /* Still usable for this game. */ }
  }

  $: showActivity = $gamePersonal.settings.showActivity
  function toggleActivity() {
    setShowActivity(!showActivity)
  }

  let permissionViewer: string | null = null
  migrateLegacyGamePermissions(bundle.gameId, gameScopeId, bundle.spec.title, undefined, null)
  let remembered = rememberedPermissions(gameScopeId)
  let sessionChoices: Partial<GamePermissions> = {}
  let gamePermissions: GamePermissions = { ...DEFAULT_GAME_PERMISSIONS, ...remembered }
  let snapshot: { viewer: string | null; version: number; bytes: Uint8Array; profiles: NostrProfiles } | undefined
  let legacySnapshot: Uint8Array | undefined
  function clearGraph() {
    hostIo?.revokeSocialGraph()
    snapshot?.profiles.close()
    snapshot = undefined
    legacySnapshot = undefined
  }
  function permissionsNow(): GamePermissions {
    return permissionViewer === effectiveViewer
      ? gamePermissions
      : { ...DEFAULT_GAME_PERMISSIONS, socialGraph: false }
  }
  function refreshPermissions(viewer: string | null) {
    const changed = permissionViewer !== viewer
    // A Host or Join action can restore the signer mid-connection. Keep that
    // explicit connection alive without copying other account permissions.
    const connecting = changed && !permissionViewer && gamePermissions.networking &&
      (netStatus === 'connecting' || inMultiplayer)
    if (changed) {
      permissionViewer = viewer
      sessionChoices = {}
      for (const prompt of promptQueue.splice(0)) prompt.resolve(false)
      if (activePromptKind) {
        activePromptKind = null
        pause(false)
      }
    }
    migrateLegacyGamePermissions(bundle.gameId, gameScopeId, bundle.spec.title, undefined, viewer)
    const next = rememberedPermissions(gameScopeId, undefined, viewer)
    for (const kind of Object.keys(sessionChoices) as PermissionKind[]) {
      if (next[kind] !== remembered[kind]) delete sessionChoices[kind]
    }
    remembered = next
    if (connecting && next.networking === undefined) sessionChoices.networking = true
    const wasNet = gamePermissions.networking
    const wasShared = gamePermissions.socialGraph
    gamePermissions = { ...DEFAULT_GAME_PERMISSIONS, ...remembered, ...sessionChoices }
    if (changed || (wasShared && !gamePermissions.socialGraph)) clearGraph()
    if (wasNet && !gamePermissions.networking && net) playSoloInstead()
  }
  $: if (effectiveViewer !== permissionViewer) refreshPermissions(effectiveViewer)

  function grant(kind: PermissionKind, allowed: boolean, remember = false) {
    sessionChoices[kind] = allowed
    if (remember) setGamePermission(gameScopeId, kind, allowed, bundle.spec.title, undefined, permissionViewer)
    refreshPermissions(permissionViewer)
  }
  function forgetPermission(kind: PermissionKind) {
    delete sessionChoices[kind]
    setGamePermission(gameScopeId, kind, undefined, bundle.spec.title, undefined, permissionViewer)
    refreshPermissions(permissionViewer)
  }
  function denied(kind: PermissionKind) {
    return (sessionChoices[kind] ?? remembered[kind]) === false
  }
  let permissionsModalOpen = false
  let activePromptKind: PermissionKind | null = null
  let promptQueue: Array<{ kind: PermissionKind; resolve: (allowed: boolean) => void }> = []
  let hostIo: SandboxHostIo | undefined
  let worldTreeSession: WorldTreeSession | undefined
  let publicWorldHub: PublicWorldHub | undefined
  let pickResolve: ((model?: Uint8Array) => void) | undefined
  let pickRigs = false
  function finishPick(model?: Uint8Array) {
    if (!pickResolve) return
    pickResolve(model)
    pickResolve = undefined
    pause(false)
  }
  function pickModel(rigs: boolean): Promise<Uint8Array | undefined> {
    if (pickResolve || uploadResolve || paused || minimized || anyModalOpen || !document.hasFocus()) return Promise.resolve(undefined)
    pause(true)
    pickRigs = rigs
    return new Promise(resolve => { pickResolve = resolve })
  }
  let uploadResolve: ((payload?: Uint8Array) => void) | undefined
  let uploadRequest: UploadFileRequest | undefined
  function finishUpload(payload?: Uint8Array) {
    if (!uploadResolve) return
    uploadResolve(payload)
    uploadResolve = undefined
    uploadRequest = undefined
    pause(false)
  }
  function uploadFile(req: UploadFileRequest): Promise<Uint8Array | undefined> {
    if (uploadResolve || pickResolve || paused || minimized || anyModalOpen || !document.hasFocus()) return Promise.resolve(undefined)
    uploadRequest = req
    pause(true)
    return new Promise(resolve => { uploadResolve = resolve })
  }
  async function resolveUploadSigner() {
    if (!account) return undefined
    try {
      return await saveSigner()
    } catch {
      return undefined
    }
  }
  let extraUsedBytes = 0
  let extraQuotaBytes = DEFAULT_GAME_STORAGE_QUOTA_BYTES

  let actWindowStart = 0
  let actStepSum = 0
  let actFrames = 0
  let actTxBytes = 0
  let actRxBytes = 0
  let actLastStepMs = 0
  let activityStats: ActivitySnapshot = {
    stepMs: 0,
    cpuPct: 0,
    memoryBytes: 0,
    memoryLimitBytes: bundle.spec.memoryMiB * 1024 * 1024,
    netAllowed: gamePermissions.networking,
    netActive: false,
    netPeers: 0,
    netTxBps: 0,
    netRxBps: 0,
    packageLoadedBytes: bundle.wasm.byteLength,
    packageTotalBytes: bundle.wasm.byteLength,
    extraUsedBytes: 0,
    extraQuotaBytes: DEFAULT_GAME_STORAGE_QUOTA_BYTES,
  }

  const gpuProfileRequested =
    typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('gpuProfile') === '1'

  function syncActivitySnapshot(now: number, force = false) {
    if (!force && (!showActivity || minimized)) return
    const ioStats: HostIoStats | undefined = hostIo?.getStats()
    const elapsed = actWindowStart > 0 ? Math.max(1, now - actWindowStart) : 500
    if (force || now - actWindowStart >= 500) {
      const avgStep = actFrames > 0 ? actStepSum / actFrames : actLastStepMs
      const cpuPct = Math.min(100, (actStepSum / elapsed) * 100)
      const scale = 1000 / elapsed
      const gpu = renderer?.getStats()
      const p2pBw = getP2PBandwidthSnapshot()
      activityStats = {
        stepMs: avgStep,
        cpuPct,
        memoryBytes: runtime?.memoryBytes ?? activityStats.memoryBytes,
        memoryLimitBytes: bundle.spec.memoryMiB * 1024 * 1024,
        netAllowed: gamePermissions.networking,
        netActive: Boolean(net && gamePermissions.networking && (inMultiplayer || netStatus === 'connecting')),
        netPeers,
        netTxBps: actTxBytes * scale,
        netRxBps: actRxBytes * scale,
        p2pUploadBps: p2pBw.totalBps,
        p2pUploadLabel: peerClassLabel(p2pBw.dominantClass),
        p2pHighBandwidth: p2pBw.highBandwidth,
        packageLoadedBytes: ioStats?.packageLoadedBytes ?? activityStats.packageLoadedBytes,
        packageTotalBytes: ioStats?.packageTotalBytes ?? activityStats.packageTotalBytes,
        extraUsedBytes: ioStats?.extraUsedBytes ?? extraUsedBytes,
        extraQuotaBytes: ioStats?.extraQuotaBytes ?? extraQuotaBytes,
        gpuBackend: gpu?.backend,
        gpuWidth: gpu?.width,
        gpuHeight: gpu?.height,
        gpuDraws: gpu?.draws,
        gpuDrawCalls: gpu?.drawCalls,
        gpuFrameMs: gpu?.gpuFrameMs,
      }
      actWindowStart = now
      actStepSum = 0
      actFrames = 0
      actTxBytes = 0
      actRxBytes = 0
    }
  }

  $: if (showActivity && !minimized) {
    renderer?.setProfiling(true)
    syncActivitySnapshot(performance.now(), true)
  } else {
    renderer?.setProfiling(gpuProfileRequested)
  }

  function openPermissionsModal() {
    permissionsModalOpen = true
    pause(true)
    void hostIo?.refreshUsage()
  }

  function closePermissionsModal() {
    permissionsModalOpen = false
    pause(false)
  }

  function handleTogglePermission(kind: PermissionKind, allowed: boolean) {
    if (DEFAULT_GAME_PERMISSIONS[kind]) {
      if (allowed === DEFAULT_GAME_PERMISSIONS[kind]) forgetPermission(kind)
      else grant(kind, allowed, true)
    } else {
      grant(kind, allowed, remembered[kind] !== undefined)
    }
    if (kind === 'networking' && !allowed && (net || netRole !== ROLE_SOLO || netStatus === 'connecting')) {
      playSoloInstead()
    }
    syncActivitySnapshot(performance.now(), true)
  }

  async function handleClearExtraStorage() {
    await getSharedGameExtraStorage().clear(gameScopeId)
    extraUsedBytes = 0
    await hostIo?.refreshUsage()
    syncActivitySnapshot(performance.now(), true)
  }

  function drainNextPrompt() {
    if (activePromptKind || promptQueue.length === 0) return
    const next = promptQueue[0]
    if (permissionsNow()[next.kind]) {
      promptQueue.shift()
      next.resolve(true)
      drainNextPrompt()
      return
    }
    if (denied(next.kind)) {
      promptQueue.shift()
      next.resolve(false)
      drainNextPrompt()
      return
    }
    activePromptKind = next.kind
    pause(true)
  }

  function requestGamePermission(kind: PermissionKind): Promise<boolean> {
    if (DEFAULT_GAME_PERMISSIONS[kind]) return Promise.resolve(permissionsNow()[kind])
    if (permissionsNow()[kind]) return Promise.resolve(true)
    if (denied(kind)) return Promise.resolve(false)
    return new Promise((resolve) => {
      promptQueue.push({ kind, resolve })
      drainNextPrompt()
    })
  }

  function resolvePermissionPrompt(allowed: boolean, remember = false) {
    const kind = activePromptKind
    activePromptKind = null
    const current = promptQueue.shift()
    if (kind) {
      grant(kind, allowed, remember)
      // Resolve any duplicate queued requests for the same permission kind immediately.
      for (let i = promptQueue.length - 1; i >= 0; i--) {
        if (promptQueue[i].kind === kind) {
          const [dup] = promptQueue.splice(i, 1)
          dup.resolve(allowed)
        }
      }
    }
    current?.resolve(allowed)
    syncActivitySnapshot(performance.now(), true)
    if (promptQueue.length > 0) {
      drainNextPrompt()
    } else {
      pause(false)
    }
  }

  function ensureNetworkingAllowedByUserAction() {
    if (!gamePermissions.networking) {
      grant('networking', true, true)
    }
    syncActivitySnapshot(performance.now(), true)
  }

  function sampleFps(now: number) {
    if (!fpsStart || now - fpsStart > 2500) {
      fpsStart = now
      sampledFrames = 0
      return
    }
    sampledFrames++
    if (now - fpsStart >= 1000) {
      fps = Math.round((sampledFrames * 1000) / (now - fpsStart))
      fpsStart = now
      sampledFrames = 0
    }
  }
  let loadLabel = 'Starting game…'
  let loadPercent: number | undefined = 5
  let loadActive = false
  let noticeText = ''
  let noticeTimer: ReturnType<typeof setTimeout> | undefined
  let pointerLocked = false
  let wantsPointerLock = false
  let wantsTextInput = false
  let imeInput: HTMLInputElement | undefined
  let textInputQueue = ''
  let pendingTextQueue = ''
  let pendingClickText = ''
  let awaitingTextTransition = false
  let sawClickBeforeStep = false
  let textInputFlags = 0
  let textComposing = false
  const textInputEncoder = new TextEncoder()

  function takeTextInputBytes(): Uint8Array | undefined {
    if (!textInputQueue) return undefined
    let encoded = textInputEncoder.encode(textInputQueue)
    if (encoded.byteLength <= 32) {
      textInputQueue = ''
      return encoded
    }
    // Slice on a UTF-16 code-point boundary so we never split a character.
    let end = 0
    for (const ch of textInputQueue) {
      const nextLen = textInputEncoder.encode(textInputQueue.slice(0, end + ch.length)).byteLength
      if (nextLen > 32) break
      end += ch.length
    }
    const chunk = textInputQueue.slice(0, end)
    textInputQueue = textInputQueue.slice(end)
    encoded = textInputEncoder.encode(chunk)
    return encoded.byteLength > 0 ? encoded : undefined
  }
  const playersKey = 'iris-games.showSessionPlayers'
  let showPlayers = true
  try {
    showPlayers = localStorage.getItem(playersKey) !== 'false'
  } catch {
    // The preference still works for this session without storage.
  }
  function togglePlayers() {
    showPlayers = !showPlayers
    try {
      localStorage.setItem(playersKey, String(showPlayers))
    } catch {
      // Storage is optional.
    }
  }
  let touchMode = false

  // Multiplayer UI state
  let netRole = ROLE_SOLO
  let netStatus: NetSessionStatus = 'idle'
  let netPeers = 0
  let connectedPeers: ConnectedPeer[] = []
  let netLinkStats: NetLinkStats = {}
  let guestNames = new Map<number, string>()

  function latencyTone(rttMs?: number): 'good' | 'warn' | 'bad' {
    if (rttMs === undefined) return 'good'
    if (rttMs < 50) return 'good'
    if (rttMs <= 120) return 'warn'
    return 'bad'
  }

  function hasLinkStats(stats: { rttMs?: number; direct?: boolean }): boolean {
    return stats.rttMs !== undefined || stats.direct !== undefined
  }
  let viewportWidth = window.innerWidth
  $: visiblePeers = connectedPeers.slice(0, viewportWidth < 560 ? 1 : viewportWidth < 800 ? 2 : 3)
  $: hiddenPeers = netPeers - visiblePeers.length
  let netError = ''
  let inviteUrl = ''
  let inviteCopied = false
  let netModalOpen = false
  let netTab: 'host' | 'world' | 'sessions' = 'host'
  let hostAccess: SessionAccess = 'link'
  let activeAccess: SessionAccess = 'link'
  let hostMaxPlayers = effectiveMaxPlayers(bundle.spec)
  let hostMaxPlayersCustomized = false
  let activeMaxPlayers = hostMaxPlayers
  $: gameMaxPlayers = effectiveMaxPlayers(bundle.spec)
  $: if (!hostMaxPlayersCustomized || hostMaxPlayers > gameMaxPlayers) {
    hostMaxPlayers = gameMaxPlayers
  }
  $: if (hostMaxPlayers < 2) hostMaxPlayers = 2

  function clampHostMaxPlayers(value: number): number {
    if (!Number.isFinite(value)) return gameMaxPlayers
    return Math.max(2, Math.min(gameMaxPlayers, Math.round(value)))
  }

  function maxPlayerPresets(max: number): number[] {
    const base = max >= 32 ? [4, 8, 16, 32, 64] : [2, 4, 8, 16]
    const out = base.filter((n) => n <= max)
    if (!out.includes(max)) out.push(max)
    return out
  }

  function setHostMaxPlayers(value: number) {
    hostMaxPlayers = clampHostMaxPlayers(value)
    hostMaxPlayersCustomized = true
  }

  function setLiveMaxPlayers(value: number) {
    const clamped = clampHostMaxPlayers(value)
    activeMaxPlayers = clamped
    hostMaxPlayers = clamped
    hostMaxPlayersCustomized = true
    if (net instanceof SandboxNet) net.setMaxPlayers(clamped)
    publisher?.setMaxPlayers(clamped)
    persistCurrentHostSession()
  }
  let hostListed = false
  let hostLease: HostSessionLease | null = null
  let hostSessionStartedAt = 0
  let hostAnonPublisherSecret: string | undefined = undefined
  let pendingResumeHost: StoredHostSession | undefined = undefined
  let unloading = false

  function releaseHostLease() {
    hostLease?.release()
    hostLease = null
  }

  function persistCurrentHostSession() {
    if (
      worldTarget ||
      !(net instanceof SandboxNet) ||
      netRole !== ROLE_HOST ||
      netStatus !== 'hosting' ||
      !hostLease
    ) {
      return
    }
    const creds = net.getHostCredentials()
    if (!creds) return
    saveStoredHostSession(bundle.gameId, {
      fipsSecretKey: creds.fipsSecretKey,
      roomSecret: creds.roomSecret,
      access: activeAccess,
      maxPlayers: activeMaxPlayers,
      seed: currentSeed,
      ...(hostAnonPublisherSecret ? { anonPublisherSecret: hostAnonPublisherSecret } : {}),
      startedAt: hostSessionStartedAt || Math.floor(Date.now() / 1000),
    })
  }

  function clearCurrentHostSession() {
    pendingResumeHost = undefined
    hostSessionStartedAt = 0
    hostAnonPublisherSecret = undefined
    if (hostLease) {
      clearStoredHostSession(bundle.gameId)
      releaseHostLease()
    }
  }
  let hostBusyNote = ''
  let openSessionsList: OpenSession[] = []
  let loadingSessions = false
  let sessionsMessage = ''
  let sessionsSub: { close: () => void } | undefined
  let sessionsProfiles: AbortController | undefined
  let subscribedGameKey = ''
  const requestedSessionHosts = new Set<string>()
  let hostingOwn = false
  let hostAbort: AbortController | undefined
  let joinAbort: AbortController | undefined
  let joinSeq = 0
  let publisher: SessionPublisher | undefined
  let pendingJoinTarget: JoinTarget | undefined
  let lastJoinTarget: JoinTarget | undefined
  let slowJoin = false
  let slowJoinTimer: ReturnType<typeof setTimeout> | undefined
  let pendingWorldTarget: WorldTarget | undefined
  let joinAuthError = ''
  let joinNeedsSignIn = false
  let clientClosedReason = ''
  let currentSeed = 0
  let net: NetSession | undefined
  let hadAccount = false

  // Persistent shared-secret world state (#world=...)
  let worldTarget: WorldTarget | undefined
  let worldMode: WorldMode | '' = ''
  let worldStore: WorldCheckpointStore | undefined
  let worldLink = ''
  let worldCopied = false
  let worldRev = 0
  let worldSyncNote = ''
  let worldAbort: AbortController | undefined
  let worldSavePromise: Promise<void> | undefined
  let worldSaveQueued = false
  let worldSaveQueuedRemote = false
  let loadedExplicitSnapshot = false
  let pendingHudOps: FramePacket['hudOps'] | undefined
  let seenRemoteCheckpoints = new Set<string>()

  $: if (account) {
    if (sessionViewerPubkey && sessionViewerPubkey !== account.pubkey) resetSessionFriends()
    hadAccount = true
    sessionViewerPubkey = account.pubkey
    setViewer(account.pubkey)
    void prefetchDeviceKeyRoster(account.pubkey)
    if (
      runtime &&
      !worldStore &&
      !pendingRestore &&
      !loadedExplicitSnapshot &&
      netRole === ROLE_SOLO &&
      account.pubkey !== loadedSavePubkey &&
      !savedProgressThisBoot
    ) {
      const targetPubkey = account.pubkey
      const slot = saveSlotId(ROLE_SOLO)
      void hashtreeSaves
        .loadLocalRoot(slot, targetPubkey)
        .then((saved) => {
          if (
            cancelled ||
            !saved ||
            worldStore ||
            pendingRestore ||
            loadedExplicitSnapshot ||
            netRole !== ROLE_SOLO ||
            account?.pubkey !== targetPubkey ||
            loadedSavePubkey === targetPubkey ||
            savedProgressThisBoot
          ) {
            return
          }
          return bootRuntime(currentSeed, ROLE_SOLO, undefined, undefined, saved)
        })
        .catch(() => {})
    }
    if (net instanceof SandboxNet && (netStatus === 'hosting' || netStatus === 'connected')) {
      void resolveAuthSigner().then((s) => {
        if (s && net instanceof SandboxNet) void net.announceIdentity(s)
      })
    }
    if (pendingJoinTarget && joinNeedsSignIn) {
      const target = pendingJoinTarget
      joinNeedsSignIn = false
      joinAuthError = ''
      void joinTargetNow(target)
    }
  } else if (hadAccount) {
    hadAccount = false
    leaveFriendGame(getPlaying, true)
    sessionViewerPubkey = null
    resetSessionFriends()
    setViewer(null)
  }

  $: rankedOpenSessions = rankOpenSessions(
    openSessionsList,
    (pk) => relationshipFor($publisherDirectory, pk),
    { isFavorite: (pk) => $userRelations.favorites.has(pk) },
  )
  $: showSlowJoinSessions = Boolean(
    isJoiningSession && slowJoin && pendingJoinTarget && bundle.spec.multiplayer,
  )
  $: needFallbackSessions = Boolean(bundle.spec.multiplayer && (showSessionIssue || showSlowJoinSessions))
  // Keep the tab count and the list on one game-scoped subscription, also used during join recovery.
  $: browsingSessions = pageVisible && !minimized && netModalOpen && netRole === ROLE_SOLO && !worldTarget
  $: sessionsGameKey = needFallbackSessions || browsingSessions
    ? sessionGameKeyFromSearch(location.search, location.hash, location.pathname)
    : undefined
  $: issueOpenSessions = rankedOpenSessions.filter((s) => s.peer !== lastJoinTarget?.peer)
  $: if (sessionsGameKey) {
    if (subscribedGameKey !== sessionsGameKey || !sessionsSub) startOpenSessions(sessionsGameKey)
  } else if (sessionsSub) {
    stopOpenSessions()
  }
  $: if (sessionsProfiles && (needFallbackSessions || (browsingSessions && netTab === 'sessions'))) {
    loadSessionHosts(openSessionsList, sessionsProfiles.signal)
  }
  $: authenticatedPeers = connectedPeers.filter(
    (p): p is ConnectedPeer & { pubkey: string } => Boolean(p.pubkey),
  )

  // Keep the subscription stable through roster redraws. Guest labels never
  // become Nostr addresses. Anonymous local games do not open relay connections.
  $: sessionChatPubkeys = chatMessages
    .map((m) => m.pubkey)
    .filter((pk): pk is string => Boolean(pk))
  $: sessionAuthors =
    inMultiplayer || effectiveViewer
      ? [
          ...new Set([
            ...(effectiveViewer ? [effectiveViewer] : []),
            ...(inMultiplayer ? authenticatedPeers.map((p) => p.pubkey) : []),
            ...(inMultiplayer ? sessionChatPubkeys : []),
          ]),
        ]
          .sort()
          .join(',')
      : ''
  let closeProfiles: (() => void) | undefined
  let profileRetryTimer: ReturnType<typeof setTimeout> | undefined
  const profileLifetime = new AbortController()
  let lastFollowedAuthors = new Set<string>()
  $: followSessionProfiles(sessionAuthors)
  function followSessionProfiles(keys: string) {
    closeProfiles?.()
    clearTimeout(profileRetryTimer)
    profileRetryTimer = undefined
    if (!keys) {
      lastFollowedAuthors = new Set()
      return
    }
    const authors = keys.split(',').slice(0, 64)
    watchPublishers(authors)
    const dir = get(publisherDirectory)
    const toFetch = authors.filter((pk) => !lastFollowedAuthors.has(pk) || !dir.profiles.has(pk))
    lastFollowedAuthors = new Set(authors)
    if (toFetch.length) {
      void fetchPublisherContext(
        toFetch,
        AbortSignal.any([profileLifetime.signal, AbortSignal.timeout(5000)]),
        { force: true, cache: 'network-only' },
      ).catch(() => {})
    }
    const request = new AbortController()
    let subscription: { close(): void } | undefined
    closeProfiles = () => {
      request.abort()
      subscription?.close()
    }
    void import('../nostr-bus').then(({ subscribePublicNostr }) => {
      if (request.signal.aborted || profileLifetime.signal.aborted) return
      subscription = subscribePublicNostr(
        [{ kinds: [0], authors }],
        {
          onEvent(event) {
            if (!request.signal.aborted && authors.includes(event.pubkey)) void ingestProfileEvent(event).catch(() => {})
          },
        },
        {
          cache: 'network-only',
          beforeVerify: (e) =>
            e.kind === 0 && authors.includes(e.pubkey) && e.content.length <= 65536 && e.tags.length <= 4096,
        },
      )
    }).catch(() => {})
    profileRetryTimer = setTimeout(() => {
      profileRetryTimer = undefined
      if (request.signal.aborted || profileLifetime.signal.aborted) return
      const missing = authors.filter((pk) => !get(publisherDirectory).profiles.has(pk))
      if (!missing.length) return
      void fetchPublisherContext(
        missing,
        AbortSignal.any([profileLifetime.signal, AbortSignal.timeout(5000)]),
        { includeViewerLists: false, force: true, cache: 'network-only' },
      ).catch(() => {})
    }, 8000)
  }
  onDestroy(() => {
    clearTimeout(profileRetryTimer)
    profileLifetime.abort()
    closeProfiles?.()
    if (typeof window !== 'undefined') {
      const w = window as unknown as Record<string, unknown>
      delete w.__irisGpuStats
      delete w.__irisGpuProfile
    }
  })

  // Only SandboxNet attaches a signed player identity to a session slot.
  // Guest aliases, world beacons and public game listings never grant access.
  $: if (net instanceof SandboxNet && net.isConnected && effectiveViewer && authenticatedPeers.length) {
    rememberSessionPlayers(effectiveViewer, authenticatedPeers.map((p) => p.pubkey))
  }

  // Keep the names in the player. A game can request a label for a
  // numeric peer ID, but never receives the result or a profile key.
  function scoreboardName(name: string) {
    const chars = Array.from(name)
    return chars.length > 16 ? chars.slice(0, 15).join('') + '…' : name
  }

  let hudNames: Map<number, string>
  $: {
    const labels = new Map<number, string>()
    if (showPlayers && inMultiplayer && net?.isConnected) {
      for (const p of connectedPeers) {
        const name = p.pubkey
          ? publisherLabel(p.pubkey, $publisherDirectory.profiles.get(p.pubkey) ?? null)
          : guestNames.get(p.peerId)
        if (name) labels.set(p.peerId, scoreboardName(name))
      }
      if (effectiveViewer) {
        const name = publisherLabel(
          effectiveViewer,
          $publisherDirectory.profiles.get(effectiveViewer) ?? null,
          account?.name,
        )
        if (name) labels.set(net.peerId, scoreboardName(name))
      }
    }
    hudNames = labels
  }

  let runtime: SandboxRuntime | undefined
  let pendingRestore: SandboxRuntime | undefined
  let cancelled = false
  let binaryAssets: SandboxBinaryAsset[] = []
  let renderer: SandboxRenderer | undefined
  let graphicsMode = 0
  let webgpuIssue = ''
  let audio: SandboxAudio | undefined
  // Suspending a solo game must not stop serving peers or recording a broadcast.
  let suspendedAt: number | undefined
  $: freezeGame = ready && paused && !minimized && !streaming && !net && netRole === ROLE_SOLO
  $: if (!freezeGame && suspendedAt !== undefined) ensureRenderLoop?.()
  let raf = 0
  let bgTimer: ReturnType<typeof setInterval> | undefined
  let ensureRenderLoop: (() => void) | undefined
  let syncBackgroundLoop: (() => void) | undefined
  let kickMissedStep: (() => void) | undefined
  let kickGpuStep: (() => void) | undefined
  let missedRaf = false
  let missedGpu = false
  let rafEpoch = 0
  let renderedRafEpoch = -1
  let lastRafTime = 0
  let lastRafSkew = 0
  let rafPeriodMs = DEFAULT_RAF_PERIOD_MS
  let pendingVisual: { game: SandboxRuntime; frame: FramePacket } | undefined
  let pointerRawActive = false
  $: {
    void freezeGame
    void muted
    void inMultiplayer
    void streaming
    syncBackgroundLoop?.()
  }

  // Input state accumulated between worker steps
  let keysLo = 0
  let keysHi = 0
  let pressedLo = 0
  let pressedHi = 0
  let mouseDx = 0
  let mouseDy = 0
  let mouseX = 0
  let mouseY = 0
  let wheelY = 0
  let mouseHeld = 0
  let mousePressed = 0
  let touchMoveX = 0
  let touchMoveY = 0
  let heldEscapeCodes = new Set<string>()
  let escapePulseFrames = 0
  let capsLockOn: boolean | undefined
  let releaseCapsLock = false

  // Event-gated gamepad poller (zero getGamepads calls / timers until connected)
  const gamepad = new GamepadPoller()
  let gamepadConnected = false
  let overlayPadTimer: ReturnType<typeof setInterval> | undefined

  function stopOverlayGamepadPoll() {
    if (overlayPadTimer !== undefined) {
      clearInterval(overlayPadTimer)
      overlayPadTimer = undefined
    }
  }

  function stepOverlayGamepad() {
    if (!overlayFocused || anyModalOpen || minimized || !gamepad.active) {
      stopOverlayGamepadPoll()
      return
    }
    if (!windowFocused || document.visibilityState === 'hidden') return
    if (!gamepad.pollOverlay()) {
      gamepadConnected = gamepad.active
      stopOverlayGamepadPoll()
      return
    }
    const pressed = gamepad.overlayPressedLo
    if (gamepad.menuPressed || (pressed & (1 << KEY_LO.Escape))) {
      if (confirmQuit) {
        confirmQuit = false
        return
      }
      closeOverlay(true)
      return
    }
    const up = (pressed & (1 << KEY_LO.ArrowUp)) !== 0
    const down = (pressed & (1 << KEY_LO.ArrowDown)) !== 0
    if (up || down) {
      const actions = Array.from(barEl?.querySelectorAll<HTMLElement>('.overlay-actions :is(button:enabled, a[href])') ?? [])
      if (actions.length) {
        const i = actions.indexOf(document.activeElement as HTMLElement)
        const next = i >= 0 ? (i + (down ? 1 : -1) + actions.length) % actions.length : 0
        actions[next].focus()
      }
      return
    }
    if (pressed & ((1 << KEY_LO.Space) | (1 << KEY_LO.Enter))) {
      const active = document.activeElement
      if (active instanceof HTMLElement && barEl?.contains(active)) {
        active.click()
      } else {
        barEl?.querySelector<HTMLElement>('.resume')?.click()
      }
    }
  }

  $: if (overlayFocused && !anyModalOpen && !minimized && gamepadConnected) {
    if (overlayPadTimer === undefined) {
      gamepad.seedOverlay()
      overlayPadTimer = setInterval(stepOverlayGamepad, 50)
    }
  } else {
    stopOverlayGamepadPoll()
  }

  // Touch tracking
  const gestures = new CanvasGestures()
  let gestureMode = false
  // The game draws its own touch controls and reads raw touches.
  let pointsMode = false
  const pointTouches = new Map<number, { id: number; flags: number; x: number; y: number }>()
  let gestureDrag = false
  const touchHeld = new Set<Parameters<typeof touchAction>[0]>()
  let moveTouchId = -1
  let moveOriginX = 0
  let moveOriginY = 0
  let lookTouchId = -1
  let lookLastX = 0
  let lookLastY = 0
  let touchStickX = 0
  let touchStickY = 0
  let rtsTouchId = -1
  let rtsStartX = 0
  let rtsStartY = 0
  let rtsMoved = false
  let rtsRmbFired = false
  let rtsPanBtn = 0
  let rtsLongTimer: ReturnType<typeof setTimeout> | undefined
  let rtsTapRelease = false

  function cleanBaseUrl() {
    return withoutHashSessionParams(location.origin + location.pathname + location.search + location.hash)
  }

  function cleanBaseRel() {
    return withoutHashSessionParams(location.pathname + location.search + location.hash)
  }

  const baseLink = cleanBaseUrl()

  function resolveGamePageHref(): string {
    try {
      const addr = parseAddress(location.search, location.hash, location.pathname)
      return listingHref({ author: addr.author, name: addr.name })
    } catch {
      return ''
    }
  }

  const gamePageHref = resolveGamePageHref()

  function flash(msg: string) {
    clearTimeout(noticeTimer)
    noticeText = msg
    noticeTimer = setTimeout(() => (noticeText = ''), 3500)
  }

  const initialBaseSaveSlot = (() => {
    if (gameAddress?.author && gameAddress?.name) {
      return `pkg:${npubEncode(gameAddress.author)}/${gameAddress.name}`
    }
    const parsedHash = parseHashRoute(location.hash) ?? parsePathRoute(location.pathname, location.search)
    const g =
      parsedHash?.kind === 'play'
        ? `${npubEncode(parsedHash.author)}/${parsedHash.name}`
        : parsedHash?.kind === 'nhash'
          ? parsedHash.nhash
          : new URLSearchParams(location.search).get('game')
    return g ? 'pkg:' + g : 'id:' + bundle.gameId
  })()

  function ownBaseSaveSlot() {
    return initialBaseSaveSlot
  }

  function saveSlotId(role = netRole) {
    const ownBase = ownBaseSaveSlot()
    if (worldStore) return `${ownBase}:${worldStore.channel.slotId}`
    const base = resolveEffectiveSaveBaseSlot(gameScopeId, ownBase, undefined, account?.pubkey ?? null)
    // A hosted map can save a server configuration instead of a campaign.
    return role === ROLE_HOST ? `${base}:host` : base
  }

  function buildWorldLink(target: WorldTarget) {
    return withHashParam(cleanBaseUrl(), 'world', target.secret)
  }

  function preferredWorldMode(): WorldMode {
    return bundle.spec.netMode === 'mesh' ? 'mesh' : 'elected'
  }

  async function resolveAuthSigner(signal?: AbortSignal): Promise<AuthSigner | undefined> {
    if (account) {
      const { iris } = await import('../accounts')
      const client = iris.getClient()
      const pubkey = account.pubkey
      return {
        pubkey,
        signEvent: (draft) => client.signEvent(pubkey, draft),
      }
    }
    try {
      const { restore, iris } = await import('../accounts')
      const restored = await restore(signal ?? AbortSignal.timeout(2500))
      if (restored) {
        account = restored
        const client = iris.getClient()
        const pubkey = restored.pubkey
        return {
          pubkey,
          signEvent: (draft) => client.signEvent(pubkey, draft),
        }
      }
    } catch {
      /* Optional shared login restore. */
    }
    const ext = (window as Window & {
      nostr?: {
        getPublicKey?: () => Promise<string>
        signEvent?: (draft: unknown) => Promise<unknown>
      }
    }).nostr
    if (typeof ext?.getPublicKey === 'function' && typeof ext?.signEvent === 'function') {
      try {
        const pubkey = await ext.getPublicKey()
        if (typeof pubkey === 'string' && /^[0-9a-f]{64}$/.test(pubkey)) {
          return {
            pubkey,
            signEvent: (draft) => ext.signEvent!(draft) as Promise<import('nostr-tools/pure').Event>,
          }
        }
      } catch {
        /* Extension declined or unavailable. */
      }
    }
    return undefined
  }

  async function saveSigner(): Promise<SaveSigner> {
    if (!account) throw Error('Sign in with an Iris profile to sync cloud saves.')
    const { iris } = await import('../accounts')
    const client = iris.getClient()
    const pubkey = account.pubkey
    return {
      pubkey,
      signEvent: (draft) => client.signEvent(pubkey, draft),
      nip44Encrypt: (recipient, plain) => client.nip44Encrypt(pubkey, recipient, plain),
      nip44Decrypt: (sender, cipher) => client.nip44Decrypt(pubkey, sender, cipher),
    }
  }

  async function ensureBrowserDeviceKey(): Promise<{ device: DeviceKeySession; owner: SaveSigner }> {
    const owner = await saveSigner()
    const device = await ensureDeviceKeySession(owner)
    return { device, owner }
  }

  function openSavesModal() {
    savesModalOpen = true
    pins = []
    pendingPin = undefined
    showOtherSaves = false
    void refreshPins()
    void refreshDatadirState()
    saveMessage = ''
    snapshotCopied = false
    pause(true)
    savesDialog?.showModal()
  }

  async function refreshDatadirState() {
    const pubkey = account?.pubkey
    const ownBase = ownBaseSaveSlot()
    activeDatadirGrant = getDatadirGrant(gameScopeId, undefined, pubkey ?? null)
    try {
      const saves = await hashtreeSaves.listLocal(pubkey)
      if (pubkey !== account?.pubkey) return
      compatibleSaves = findCompatibleSaveSources(saves, ownBase, bundle.spec.saveFormat)
    } catch {
      compatibleSaves = []
    }
  }

  async function copyFromCompatibleSave(source: CompatibleSaveSource) {
    if (saveBusy || worldStore || netRole !== ROLE_SOLO) return
    saveBusy = true
    saveMessage = ''
    const pubkey = account?.pubkey
    const ownBase = ownBaseSaveSlot()
    try {
      await hashtreeSaves.cloneLocalSlot(source.slot, ownBase, pubkey, {
        title: bundle.spec.title,
        saveFormat: bundle.spec.saveFormat ?? source.saveFormat,
      })
      await bootRuntime(currentSeed, ROLE_SOLO)
      await refreshPins()
      await refreshDatadirState()
      closeSavesModal()
      flash(`Copied saves from ${source.title}.`)
    } catch (err) {
      saveMessage = err instanceof Error ? err.message : 'Could not copy saves.'
    } finally {
      saveBusy = false
    }
  }

  async function shareCompatibleSaveFolder(source: CompatibleSaveSource) {
    if (saveBusy || worldStore || netRole !== ROLE_SOLO) return
    saveBusy = true
    saveMessage = ''
    const pubkey = account?.pubkey
    try {
      // Create an automatic zero-copy rollback backup before sharing live write access.
      const backup = await hashtreeSaves.pinLocalSlot(source.slot, pubkey, { title: source.title })
      activeDatadirGrant = setDatadirGrant(
        {
          gameScopeId,
          gameTitle: bundle.spec.title,
          targetSlot: source.slot,
          targetTitle: source.title,
          saveFormat: bundle.spec.saveFormat ?? source.saveFormat,
          rollbackPinKey: backup?.pinKey,
          rollbackNhash: backup?.nhash,
        },
        undefined,
        pubkey ?? null,
      )
      await bootRuntime(currentSeed, ROLE_SOLO)
      await refreshPins()
      await refreshDatadirState()
      closeSavesModal()
      flash(`Sharing saves with ${source.title}.`)
    } catch (err) {
      saveMessage = err instanceof Error ? err.message : 'Could not share save folder.'
    } finally {
      saveBusy = false
    }
  }

  async function disconnectSharedSaveFolder() {
    if (saveBusy || worldStore || netRole !== ROLE_SOLO) return
    saveBusy = true
    saveMessage = ''
    const pubkey = account?.pubkey
    try {
      revokeDatadirGrant(gameScopeId, undefined, pubkey ?? null)
      activeDatadirGrant = null
      await bootRuntime(currentSeed, ROLE_SOLO)
      await refreshPins()
      await refreshDatadirState()
      saveMessage = 'Switched back to separate saves for this game.'
    } catch (err) {
      saveMessage = err instanceof Error ? err.message : 'Could not switch save folder.'
    } finally {
      saveBusy = false
    }
  }

  function dismissCompatibleSource(source: CompatibleSaveSource) {
    dismissDatadirSuggestion(gameScopeId, source.slot, undefined, account?.pubkey ?? null)
    compatibleSaves = compatibleSaves.filter((s) => s.slot !== source.slot)
  }

  function closeSavesModal() {
    savesModalOpen = false
    savesDialog?.close()
    pause(false)
  }

  async function refreshPins() {
    const slot = saveSlotId()
    const pubkey = account?.pubkey
    try {
      const saves = await hashtreeSaves.listLocal(pubkey)
      if (slot !== saveSlotId() || pubkey !== account?.pubkey) return
      pinOwner = pubkey
      pins = saves.filter(s => s.root.pinOf === slot)
    } catch {
      saveMessage = 'Could not load pinned saves.'
    }
  }

  async function pinSave() {
    if (!runtime || saveBusy) return
    const slot = saveSlotId()
    const pubkey = account?.pubkey
    saveBusy = true
    pendingPin = undefined
    try {
      const bytes = await runtime.requestSave()
      const useTree = Boolean(worldTreeSession?.isActive())
      if (!bytes?.length && !useTree) throw Error('This game has nothing to save yet.')
      if (slot !== saveSlotId() || pubkey !== account?.pubkey) throw Error('Game or profile changed.')
      if (useTree && worldTreeSession) {
        await hashtreeSaves.saveWorldTree(slot, worldTreeSession, bytes ?? undefined, pubkey, {
          pin: true,
          title: bundle.spec.title,
          saveFormat: bundle.spec.saveFormat,
        })
      } else {
        await hashtreeSaves.save(slot, bytes!, pubkey, {
          pin: true,
          title: bundle.spec.title,
          saveFormat: bundle.spec.saveFormat,
        })
      }
      saveMessage = 'Pinned a copy on this device.'
      await refreshPins()
    } catch (error) {
      saveMessage = error instanceof Error ? error.message : 'Could not pin save.'
    } finally {
      saveBusy = false
    }
  }

  async function applyPin(pin: LocalSave, restore: boolean) {
    if (saveBusy || pinOwner !== account?.pubkey || pin.root.pinOf !== saveSlotId()) return
    pendingPin = undefined
    saveBusy = true
    try {
      if (restore) {
        await restoreSave(async (slot, pubkey) => {
          const saved = await hashtreeSaves.loadLocalRoot(pin.slot, pubkey)
          if (!saved || saved.nhash !== pin.root.nhash) throw Error('This pin is no longer available.')
          return {
            bytes: saved.bytes,
            worldTree: saved.worldTree,
            cid: saved.cid,
            remoteStore: saved.remoteStore,
            commit: () =>
              saved.worldTree && worldTreeSession
                ? hashtreeSaves.saveWorldTree(slot, worldTreeSession, saved.bytes, pubkey, {
                    title: bundle.spec.title,
                    saveFormat: bundle.spec.saveFormat,
                  })
                : hashtreeSaves.save(slot, saved.bytes, pubkey, {
                    title: bundle.spec.title,
                    saveFormat: bundle.spec.saveFormat,
                  }),
          }
        })
        closeSavesModal()
        flash('Restored pinned save.')
      } else {
        await hashtreeSaves.releaseLocal(pin, pinOwner)
        saveMessage = 'Removed the local pin.'
        await refreshPins()
      }
    } catch (error) {
      saveMessage = error instanceof Error ? error.message : 'Could not update pinned save.'
    } finally {
      saveBusy = false
    }
  }

  async function saveNow() {
    if (!runtime || saveBusy) return
    saveBusy = true
    saveMessage = ''
    const slot = saveSlotId()
    try {
      const data = await runtime.requestSave()
      const useTree = Boolean(worldTreeSession?.isActive())
      if ((!data || !data.byteLength) && !useTree) {
        saveMessage = 'This game has nothing to save yet.'
        return
      }
      if (worldStore && worldTarget) {
        await persistWorldCheckpoint()
        const kb = Math.max(1, Math.round(((data?.byteLength ?? 0) + (worldTreeSession?.getUsage().usedBytes ?? 0)) / 1024))
        saveMessage = `Saved & synced shared world (${kb} KB).`
      } else if (useTree && worldTreeSession) {
        const saved = await hashtreeSaves.saveWorldTree(slot, worldTreeSession, data ?? undefined, account?.pubkey, {
          title: bundle.spec.title,
          saveFormat: bundle.spec.saveFormat,
        })
        saveMessage = `Saved locally (${Math.max(1, Math.round(saved.size / 1024))} KB).`
      } else {
        await hashtreeSaves.save(slot, data!, account?.pubkey, {
          title: bundle.spec.title,
          saveFormat: bundle.spec.saveFormat,
        })
        saveMessage = `Saved locally (${Math.max(1, Math.round(data!.byteLength / 1024))} KB).`
      }
    } catch (err) {
      saveMessage = err instanceof Error ? err.message : 'Save failed.'
    } finally {
      saveBusy = false
    }
  }

  async function exportSaveFile() {
    if (!runtime || saveBusy) return
    saveBusy = true
    saveMessage = ''
    try {
      const data = await runtime.requestSave()
      if (!data || !data.byteLength) {
        saveMessage = 'Nothing to export yet.'
        return
      }
      const slug = bundle.spec.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')
      const url = URL.createObjectURL(new Blob([data as BlobPart], { type: 'application/octet-stream' }))
      const a = document.createElement('a')
      a.href = url
      a.download = `${slug || 'game'}.iris-save`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      saveMessage = 'Exported save file.'
    } finally {
      saveBusy = false
    }
  }

  async function importSaveFile() {
    const file = saveFileInput?.files?.[0]
    if (!file || saveBusy) return
    saveBusy = true
    saveMessage = ''
    try {
      checkSaveSize(file.size)
      await restoreSave(async (slot, pubkey) => {
        const bytes = new Uint8Array(await file.arrayBuffer())
        return {
          bytes,
          commit: () =>
            hashtreeSaves.save(slot, bytes, pubkey, {
              title: bundle.spec.title,
              saveFormat: bundle.spec.saveFormat,
            }),
        }
      })
      saveMessage = 'Imported save file.'
      closeSavesModal()
      flash('Loaded imported world save.')
    } catch (err) {
      saveMessage = err instanceof Error ? err.message : 'Could not load save file.'
    } finally {
      if (saveFileInput) saveFileInput.value = ''
      saveBusy = false
    }
  }

  async function syncCloud() {
    if (!runtime || saveBusy) return
    saveBusy = true
    saveMessage = ''
    try {
      const data = await runtime.requestSave()
      const useTree = Boolean(worldTreeSession?.isActive())
      if ((!data || !data.byteLength) && !useTree) {
        saveMessage = 'Nothing to sync yet.'
        return
      }
      const { device } = await ensureBrowserDeviceKey()
      const enc =
        useTree && worldTreeSession
          ? await hashtreeSaves.pushWorldTreeWithDeviceKey(saveSlotId(), worldTreeSession, data ?? undefined, device, {
              title: bundle.spec.title,
              saveFormat: bundle.spec.saveFormat,
            })
          : await hashtreeSaves.pushWithDeviceKey(saveSlotId(), data!, device, {
              title: bundle.spec.title,
              saveFormat: bundle.spec.saveFormat,
            })
      snapshotLink = withHashParam(cleanBaseUrl(), 'save', enc.nhash)
      saveMessage = `Synced cloud save (${Math.max(1, Math.round(enc.size / 1024))} KB).`
    } catch (err) {
      saveMessage = err instanceof Error ? err.message : 'Cloud sync failed.'
    } finally {
      saveBusy = false
    }
  }

  async function restoreCloud() {
    if (saveBusy) return
    saveBusy = true
    saveMessage = ''
    try {
      let mergedDevices = 1
      await restoreSave(async (slot) => {
        const { device, owner } = await ensureBrowserDeviceKey()
        const res = await hashtreeSaves.pullWithDeviceKey(slot, device, AbortSignal.timeout(25_000), {
          legacySigner: owner,
          title: bundle.spec.title,
          saveFormat: bundle.spec.saveFormat,
        })
        if (!res) throw Error('No cloud save found for this game.')
        mergedDevices = res.mergedDevices
        return res
      })
      closeSavesModal()
      flash(mergedDevices > 1 ? `Merged cloud saves from ${mergedDevices} devices.` : 'Restored cloud save.')
    } catch (err) {
      saveMessage = err instanceof Error ? err.message : 'Could not restore cloud save.'
    } finally {
      saveBusy = false
    }
  }

  async function copySnapshot() {
    if (!snapshotLink) return
    try {
      await navigator.clipboard.writeText(snapshotLink)
      snapshotCopied = true
    } catch {
      flash('Select and copy the snapshot link.')
    }
  }

  function buildInvite(target: JoinTarget) {
    return withHashParam(minimized ? baseLink : cleanBaseUrl(), 'join', encodeJoinToken(target.peer, target.secret))
  }

  async function updateKeyboardLock(): Promise<boolean> {
    const isPaused =
      overlayFocused ||
      modalPaused ||
      permissionsModalOpen ||
      Boolean(activePromptKind) ||
      Boolean(profileCardPubkey) ||
      minimized
    const wantLock = shouldLockEscape({
      fullscreen,
      paused: isPaused,
      modalOpen:
        netModalOpen ||
        controlsModalOpen ||
        savesModalOpen ||
        permissionsModalOpen ||
        Boolean(activePromptKind),
    })
    const seq = ++keyboardLockSeq
    const locked = await syncEscapeKeyboardLock(wantLock)
    if (seq !== keyboardLockSeq) {
      if (locked) void syncEscapeKeyboardLock(false)
      return false
    }
    keyboardLocked = locked
    return locked
  }

  async function toggleFullscreen() {
    if (!fullscreenSupported) return
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen()
        closeOverlay(true)
      } else {
        overlayFocused = false
        syncPauseSideEffects(false)
        await document.documentElement.requestFullscreen()
      }
    } catch {
      flash('Could not change fullscreen mode.')
    }
  }

  async function onFullscreenChange() {
    const wasFullscreen = fullscreen
    fullscreen = Boolean(document.fullscreenElement)
    const locked = await updateKeyboardLock()
    if (!wasFullscreen && fullscreen) {
      flash(fullscreenHint({ keyboardLocked: locked, escapeAlias }))
      glCanvas?.focus({ preventScroll: true })
    }
  }

  function syncPauseSideEffects(active: boolean, refocus = true) {
    if (active) {
      keysLo = keysHi = pressedLo = pressedHi = mouseHeld = mousePressed = 0
      shiftDownAt = -Infinity
      mouseDx = mouseDy = wheelY = 0
      moveTouchId = lookTouchId = -1
      touchMoveX = touchMoveY = touchStickX = touchStickY = 0
      touchHeld.clear()
      clearRtsTouch()
      gestures.reset()
      gestureDrag = false
      heldEscapeCodes.clear()
      escapePulseFrames = 0
      gamepad.clear()
      if (document.pointerLockElement === glCanvas) document.exitPointerLock()
    } else {
      gamepad.suppressUntilRelease()
      if (refocus && !minimized) {
        glCanvas?.focus({ preventScroll: true })
      }
    }
    void updateKeyboardLock()
  }

  function pause(active: boolean) {
    if (active && overlayFocused) menuBehindPanel = true
    if (!active) menuBehindPanel = false
    if (active) overlayFocused = false
    modalPaused = active
    syncPauseSideEffects(
      active || overlayFocused || permissionsModalOpen || Boolean(activePromptKind) || Boolean(profileCardPubkey),
    )
  }

  function openOverlay() {
    confirmQuit = inviteCopied = worldCopied = false
    overlayFocused = true
    syncPauseSideEffects(true)
    void tick().then(() => {
      if (!overlayFocused) return
      barEl.scrollTop = 0
      barEl.querySelector<HTMLElement>('.resume')?.focus({ preventScroll: true })
    })
  }

  function closeOverlay(refocus = true) {
    overlayFocused = false
    if (refocus && !anyModalOpen) syncPauseSideEffects(false)
  }

  function closeAllOverlayModals(refocus = true) {
    finishPick()
    finishUpload()
    for (const prompt of promptQueue.splice(0)) prompt.resolve(false)
    activePromptKind = null
    if (netModalOpen) {
      netModalOpen = false
      hostDialog?.close()
    }
    if (controlsModalOpen) {
      controlsModalOpen = false
      rebindingAction = ''
      controlsDialog?.close()
    }
    if (savesModalOpen) {
      savesModalOpen = false
      savesDialog?.close()
    }
    if (permissionsModalOpen) {
      permissionsModalOpen = false
    }
    social?.close()
    liveRef?.close()
    profileRef?.close()
    profileCardPubkey = null
    modalPaused = false
    menuBehindPanel = false
    overlayFocused = false
    syncPauseSideEffects(false, refocus)
  }
  function handleBackToGames(e: MouseEvent) {
    if (!onReturnToStore || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
    try {
      if (new URL(gameLibrary, location.href).origin !== location.origin) return
    } catch {
      return
    }
    e.preventDefault()
    onReturnToStore()
  }

  function toggleOverlayFocus() {
    if (
      anyModalOpen ||
      social?.isOpen() ||
      liveRef?.isOpen() ||
      profileRef?.isOpen()
    ) {
      closeAllOverlayModals()
      return
    }
    if (overlayFocused) {
      closeOverlay(true)
      return
    }
    const pending = alertsRef?.consumePendingAction()
    if (pending) {
      if (pending.kind === 'dm' || pending.kind === 'invite') {
        if (pending.pubkey) social?.openDirectMessage(pending.pubkey)
        else social?.show('friends')
      } else if (pending.kind === 'friend_req') {
        openOverlay()
      } else if (pending.kind === 'chat') {
        social?.show('chat')
      } else if (pending.kind === 'stream') {
        liveRef?.openChat()
      } else {
        openOverlay()
      }
      return
    }
    openOverlay()
  }

  function openPlayerProfile(pubkey: string, fallbackName = '') {
    overlayFocused = false
    profileCardPubkey = pubkey
    profileCardFallback = fallbackName
    syncPauseSideEffects(true)
  }

  function closePlayerProfile() {
    profileCardPubkey = null
    if (!modalPaused && !netModalOpen && !controlsModalOpen && !savesModalOpen && !overlayFocused) {
      syncPauseSideEffects(false)
    }
  }

  function friendRequestStateFor(
    pubkey: string,
    mutualSet: ReadonlySet<string>,
    sentSet: ReadonlySet<string>,
    incomingSet: ReadonlySet<string>,
  ): 'none' | 'sent' | 'incoming' | 'friends' {
    if (effectiveViewer && mutualSet.has(pubkey)) return 'friends'
    if (incomingSet.has(pubkey)) return 'incoming'
    if (sentSet.has(pubkey)) return 'sent'
    return 'none'
  }

  function canSessionFriend(pubkey: string): boolean {
    return (
      net instanceof SandboxNet &&
      (authenticatedPeers.some((p) => p.pubkey === pubkey) || incomingFriendRequests.has(pubkey))
    )
  }

  let unregisterDm: (() => void) | undefined
  function syncDmHandler(active: boolean) {
    unregisterDm?.()
    unregisterDm = undefined
    if (active) {
      unregisterDm = registerDmFocusHandler((pubkey) => {
        closeAllOverlayModals(false)
        social?.openDirectMessage(pubkey, true)
      })
    }
  }
  $: syncDmHandler(!minimized)
  $: p2pActivity.setMultiplayerActive(
    netStatus === 'connecting' || netStatus === 'hosting' || netStatus === 'connected',
  )
  const peerNotifier = createSessionPeerNotifier({
    gameId: bundle.gameId,
    gameTitle: () => bundle.spec.title,
    resolveName(pubkey) {
      const p = get(publisherDirectory).profiles.get(pubkey)
      const name = (p?.display_name || p?.name || '').trim()
      return name || null
    },
    fallbackName(pubkey) {
      return publisherLabel(pubkey, get(publisherDirectory).profiles.get(pubkey) ?? null)
    },
    onFocusGame() {
      if (minimized) onExpandPlayer?.()
    },
  })

  const unsubGamePermissions = subscribePermissions(() => {
    refreshPermissions(permissionViewer)
    syncActivitySnapshot(performance.now(), true)
  })

  onDestroy(() => {
    unsubGamePermissions()
    clearGraph()
    pickResolve?.()
    uploadResolve?.()
    hostIo?.dispose()
    hostIo = undefined
    publicWorldHub?.dispose()
    publicWorldHub = undefined
    while (promptQueue.length > 0) promptQueue.shift()?.resolve(false)
    activePromptKind = null
    p2pActivity.setMultiplayerActive(false)
    peerNotifier.stop()
    closeSessionVoice()
    setPttHeld(false)
    clearSessionChat()
    unregisterDm?.()
    unregisterDm = undefined
  })

  function closeSessionVoice() {
    voiceEngineLoading = undefined
    voiceEngine?.close()
    voiceEngine = undefined
    localTalking = false
    voicePlaybackBlocked = false
    voiceError = ''
    sessionMicActivated = false
    voicePermissionPending = false
    voicePromptInFlight = false
    if (speakingPeers.size > 0) speakingPeers = new Set()
    if (mutedPeerIds.size > 0) mutedPeerIds = new Set()
    if (mutedPeerPubkeys.size > 0) mutedPeerPubkeys = new Set()
    if (unmutedPeerIds.size > 0) unmutedPeerIds = new Set()
    if (unmutedPeerPubkeys.size > 0) unmutedPeerPubkeys = new Set()
  }

  async function ensureSessionVoice(): Promise<SessionVoiceEngine | undefined> {
    if (!net || !inMultiplayer) return undefined
    if (voiceEngine) return voiceEngine
    if (voiceEngineLoading) return voiceEngineLoading
    const ownerNet = net
    voiceEngineLoading = import('./voice-engine')
      .then(({ createSessionVoiceEngine }) => {
        if (net !== ownerNet || !inMultiplayer) return undefined
        const engine = createSessionVoiceEngine({
          compressor: voiceCompressor,
          send: (opusBytes, seq, timestampMs) => {
            if (net === ownerNet) ownerNet.sendVoice?.(opusBytes, seq, timestampMs)
          },
          onSpeakingChange: (next) => {
            speakingPeers = new Set(next)
          },
          onLocalTalkingChange: (talking) => {
            localTalking = talking
          },
          onPlaybackBlockedChange: (blocked) => {
            voicePlaybackBlocked = blocked
          },
          onPlaybackWarning: (msg) => {
            flash(msg)
          },
          onMicEnded: () => {
            setVoiceSpeak(false)
          },
          onError: (msg) => {
            voiceError = msg
            setVoiceSpeak(false)
            flash(msg)
          },
        })
        engine.setListenEnabled(voiceListen)
        engine.setMicMode(micMode)
        engine.setCompressor?.(voiceCompressor)
        engine.setPttHeld($mediaIndicator.pttHeld)
        voiceEngine = engine
        return engine
      })
      .catch(() => {
        if (net === ownerNet) {
          voiceError = 'Voice unavailable. Reload after your game if Iris Games updated.'
        }
        return undefined
      })
      .finally(() => {
        voiceEngineLoading = undefined
      })
    return voiceEngineLoading
  }

  async function syncSessionVoiceSpeak(enabled: boolean, allowPrompt: boolean) {
    if (!enabled) {
      voicePermissionPending = false
      await voiceEngine?.setSpeakEnabled(false)
      return
    }
    if (!allowPrompt) {
      if (voicePromptInFlight || $mediaIndicator.micActive) return
      const perm = await queryMediaPermission('microphone')
      if (voicePromptInFlight || $mediaIndicator.micActive || !voiceMicWanted) return
      if (perm !== 'granted') {
        voicePermissionPending = true
        return
      }
    }
    voicePermissionPending = false
    if (allowPrompt) voicePromptInFlight = true
    try {
      const engine = await ensureSessionVoice()
      if (!engine || !(inMultiplayer && voiceSpeakSetting)) return
      const ok = await engine.setSpeakEnabled(true)
      if (ok) voiceError = ''
    } finally {
      if (allowPrompt) voicePromptInFlight = false
    }
  }

  function isPeerAutoOvermuted(pubkey?: string, dir = $publisherDirectory, autoMute = autoMuteOvermuted): boolean {
    if (!autoMute || !pubkey || pubkey === effectiveViewer) return false
    return relationshipFor(dir, pubkey).overmuted
  }

  function isPeerMutedInGame(
    peerId: number,
    pubkey: string | undefined,
    mutedIds = mutedPeerIds,
    mutedPks = mutedPeerPubkeys,
    unmutedIds = unmutedPeerIds,
    unmutedPks = unmutedPeerPubkeys,
    dir = $publisherDirectory,
    autoMute = autoMuteOvermuted,
  ): boolean {
    if (mutedIds.has(peerId) || (pubkey && mutedPks.has(pubkey))) return true
    if (isPeerAutoOvermuted(pubkey, dir, autoMute)) {
      return !(unmutedIds.has(peerId) || (pubkey && unmutedPks.has(pubkey)))
    }
    return false
  }

  function togglePeerMute(peerId: number, pubkey?: string) {
    const currentlyMuted = isPeerMutedInGame(peerId, pubkey)
    const nextMutedIds = new Set(mutedPeerIds)
    const nextMutedPks = new Set(mutedPeerPubkeys)
    const nextUnmutedIds = new Set(unmutedPeerIds)
    const nextUnmutedPks = new Set(unmutedPeerPubkeys)
    if (currentlyMuted) {
      nextMutedIds.delete(peerId)
      if (pubkey) nextMutedPks.delete(pubkey)
      if (isPeerAutoOvermuted(pubkey)) {
        nextUnmutedIds.add(peerId)
        if (pubkey) nextUnmutedPks.add(pubkey)
      }
    } else {
      nextUnmutedIds.delete(peerId)
      if (pubkey) nextUnmutedPks.delete(pubkey)
      nextMutedIds.add(peerId)
      if (pubkey) nextMutedPks.add(pubkey)
      voiceEngine?.dropPeer?.(peerId)
      if (speakingPeers.has(peerId)) {
        const nextSpeaking = new Set(speakingPeers)
        nextSpeaking.delete(peerId)
        speakingPeers = nextSpeaking
      }
    }
    mutedPeerIds = nextMutedIds
    mutedPeerPubkeys = nextMutedPks
    unmutedPeerIds = nextUnmutedIds
    unmutedPeerPubkeys = nextUnmutedPks
  }

  $: canKickPeers = net instanceof SandboxNet && netRole === ROLE_HOST && !worldTarget

  function kickPeer(peerId: number) {
    if (!canKickPeers || peerId <= 0) return
    if (!net?.kickPeer?.(peerId)) return
    voiceEngine?.dropPeer?.(peerId)
    if (speakingPeers.has(peerId)) {
      const nextSpeaking = new Set(speakingPeers)
      nextSpeaking.delete(peerId)
      speakingPeers = nextSpeaking
    }
    flash('Player disconnected.')
  }

  function handleIncomingSessionVoice(packet: SessionVoicePacket) {
    if (!voiceListen || !inMultiplayer) return
    const peerPubkey = connectedPeers.find((p) => p.peerId === packet.peerId)?.pubkey
    if (isPeerMutedInGame(packet.peerId, peerPubkey)) return
    if (voiceEngine) {
      voiceEngine.receive(packet)
      return
    }
    void ensureSessionVoice().then((engine) => {
      if (engine && voiceListen && !isPeerMutedInGame(packet.peerId, peerPubkey)) engine.receive(packet)
    })
  }

  function activateSessionPttOnDemand() {
    if (!inMultiplayer || !voiceSpeakSetting || micMode !== 'ptt' || $mediaIndicator.micActive) return
    sessionMicActivated = true
    voicePermissionPending = false
    void syncSessionVoiceSpeak(true, true)
  }

  function toggleSessionVoiceSpeak() {
    voiceError = ''
    if (voicePermissionPending) {
      sessionMicActivated = true
      voicePermissionPending = false
      void syncSessionVoiceSpeak(true, true)
      return
    }
    if (!voiceSpeakSetting) {
      sessionMicActivated = true
      voicePermissionPending = false
      setVoiceSpeak(true)
      void syncSessionVoiceSpeak(true, true)
    } else {
      sessionMicActivated = false
      voicePermissionPending = false
      setVoiceSpeak(false)
    }
  }

  function toggleSessionVoiceListen() {
    setVoiceListen(!voiceListen)
  }

  function toggleSessionMicMode() {
    const next = micMode === 'ptt' ? 'open' : 'ptt'
    setMicMode(next)
    if (next === 'open' && voiceSpeakSetting) {
      sessionMicActivated = true
      voicePermissionPending = false
      void syncSessionVoiceSpeak(true, true)
    }
  }

  function clearChatUnread() {
    unread = false
    closeNotificationsByTag(chatNotificationTag)
  }

  function clearSessionChat() {
    chatMessages = []
    guestNames = new Map()
    if (mutedPeerIds.size > 0) mutedPeerIds = new Set()
    if (mutedPeerPubkeys.size > 0) mutedPeerPubkeys = new Set()
    if (unmutedPeerIds.size > 0) unmutedPeerIds = new Set()
    if (unmutedPeerPubkeys.size > 0) unmutedPeerPubkeys = new Set()
    clearChatUnread()
  }

  function localChatDisplayName(): string | undefined {
    const pubkey = effectiveViewer
    if (pubkey) {
      const profile = get(publisherDirectory).profiles.get(pubkey) ?? null
      return publisherLabel(pubkey, profile, account?.name)
    }
    return undefined
  }

  function isGenericChatName(name?: string): boolean {
    if (!name) return true
    return name === 'Host' || name === 'You' || /^(?:Guest|Player) \d+$/.test(name)
  }

  function resolveChatSenderPubkey(msg: SessionChatMessage, peers: readonly ConnectedPeer[] = connectedPeers): string | undefined {
    if (msg.pubkey) return msg.pubkey
    if (msg.mine) return effectiveViewer ?? undefined
    return peers.find((p) => p.peerId === msg.peerId)?.pubkey
  }

  function resolveChatSenderName(msg: SessionChatMessage): string {
    const pubkey = resolveChatSenderPubkey(msg)
    if (pubkey) {
      const profile = get(publisherDirectory).profiles.get(pubkey) ?? null
      const customFallback = isGenericChatName(msg.name) ? undefined : msg.name
      return publisherLabel(pubkey, profile, customFallback ?? (msg.mine ? account?.name : undefined))
    }
    return msg.name || (msg.isHost ? 'Host' : `Guest ${msg.peerId}`)
  }

  $: sessionChatLines = chatMessages
    .filter(
      (msg) =>
        msg.mine ||
        !isPeerMutedInGame(
          msg.peerId,
          msg.pubkey,
          mutedPeerIds,
          mutedPeerPubkeys,
          unmutedPeerIds,
          unmutedPeerPubkeys,
          $publisherDirectory,
          autoMuteOvermuted,
        ),
    )
    .map((msg): SessionChatLine => {
      const pubkey = resolveChatSenderPubkey(msg, connectedPeers)
      const customFallback = isGenericChatName(msg.name) ? undefined : msg.name
      const name = pubkey
        ? publisherLabel(
            pubkey,
            $publisherDirectory.profiles.get(pubkey) ?? null,
            customFallback ?? (msg.mine ? account?.name : undefined),
          )
        : msg.name || (msg.isHost ? 'Host' : `Guest ${msg.peerId}`)
      return {
        id: msg.id,
        name,
        pubkey,
        text: msg.text,
        mine: msg.mine,
        createdAt: msg.createdAt,
        ...(msg.undelivered ? { undelivered: true } : {}),
      }
    })

  function handleChatDeliveryFailed(id: string) {
    let changed = false
    const next = chatMessages.map((m) => {
      if (m.id === id && m.mine && !m.undelivered) {
        changed = true
        return { ...m, undelivered: true }
      }
      return m
    })
    if (changed) chatMessages = next
  }

  function handleIncomingSessionChat(msg: SessionChatMessage) {
    if (msg.pubkey) {
      watchPublishers([msg.pubkey])
      if (!get(publisherDirectory).profiles.has(msg.pubkey)) {
        void fetchPublisherContext([msg.pubkey], AbortSignal.timeout(4500), { includeViewerLists: false }).catch(
          () => {},
        )
      }
    }
    // A name already shared in session chat is a guest alias, never a
    // verified identity or a target for social actions.
    else if (!msg.mine && msg.name && connectedPeers.some((p) => p.peerId === msg.peerId && !p.pubkey)) {
      guestNames = new Map(guestNames).set(msg.peerId, msg.name)
    }
    chatMessages = [...chatMessages.slice(-(MAX_CHAT_HISTORY - 1)), msg]
    if (!msg.mine && isPeerMutedInGame(msg.peerId, msg.pubkey)) return
    const senderName = resolveChatSenderName(msg)
    const chatVisible = !minimized && Boolean(social?.isChatOpen())
    if (!isAppInForeground()) {
      notifyBackgroundMessage({
        id: `session-chat:${bundle.gameId}:${++chatNotifSeq}`,
        title: 'Iris Games',
        body: 'New game chat message',
        tag: chatNotificationTag,
        onClick: () => {
          if (minimized) onExpandPlayer?.()
          closeAllOverlayModals(false)
          void tick().then(() => social?.show('chat', true))
        },
      })
    }
    if (!chatVisible) {
      unread = true
      if (isAppInForeground() && !minimized && !hudChat) {
        alertsRef?.pushToast({ kind: 'chat', pubkey: msg.pubkey, title: senderName, body: msg.text })
      }
    }
  }

  function sendSessionChat(text: string): boolean {
    const sent = net?.sendChat?.(text, localChatDisplayName())
    if (!sent) return false
    chatMessages = [...chatMessages.slice(-(MAX_CHAT_HISTORY - 1)), sent]
    return true
  }

  $: sessionChatBinding = bundle.spec.multiplayer
    ? ({
        messages: sessionChatLines,
        status: netStatus,
        peers: netPeers,
        send: sendSessionChat,
        onClearUnread: clearChatUnread,
        hudChat,
        onToggleHudChat: () => setHudChat(!hudChat),
        voiceListen,
        voiceSpeak: voiceSpeakSetting,
        voicePermissionPending,
        micMode,
        micDeviceId,
        onSelectMicDevice: setMicDeviceId,
        onToggleVoiceListen: toggleSessionVoiceListen,
        onToggleVoiceSpeak: toggleSessionVoiceSpeak,
        onToggleMicMode: toggleSessionMicMode,
        voiceError,
      } satisfies SessionChatBinding)
    : undefined

  function resetSessionFriends() {
    sentFriendRequests = new Set()
    incomingFriendRequests = new Set()
    friendBusy = new Set()
    friendError = ''
  }

  function guestLabel(peer: ConnectedPeer, names: ReadonlyMap<number, string>) {
    const prefix = worldMode === 'mesh' ? 'Player' : 'Guest'
    return names.get(peer.peerId) || (peer.isHost ? 'Host' : `${prefix} ${peer.peerId}`)
  }

  function updateRoster(count: number, peers: ConnectedPeer[]) {
    netPeers = count
    connectedPeers = peers
    netLinkStats = net?.getLinkStats?.() ?? {}
    if (guestNames.size) {
      const guests = new Set(peers.filter((p) => !p.pubkey).map((p) => p.peerId))
      guestNames = new Map([...guestNames].filter(([id]) => guests.has(id)))
    }
  }

  function updateSessionPeers(count: number, peers: ConnectedPeer[], active = true) {
    updateRoster(count, peers)
    const keys = peers.map((p) => p.pubkey).filter((pk): pk is string => Boolean(pk))
    sentFriendRequests = new Set([...sentFriendRequests].filter((pk) => keys.includes(pk)))
    incomingFriendRequests = new Set([...incomingFriendRequests].filter((pk) => keys.includes(pk)))
    if (active) peerNotifier.updatePeers(peers)
  }

  function handleIncomingFriendRequest(fromPubkey: string) {
    watchPublishers([fromPubkey])
    void fetchPublisherContext([fromPubkey], AbortSignal.timeout(4500), { includeViewerLists: false }).catch(() => {})
    const name = publisherLabel(fromPubkey, $publisherDirectory.profiles.get(fromPubkey) ?? null)
    // A private favorite alone does not grant consent to a two-way friendship.
    const crossed =
      sentFriendRequests.has(fromPubkey) ||
      $userRelations.mutualFavorites.has(fromPubkey) ||
      $friendChatStore.friends.has(fromPubkey)
    const next = new Set(incomingFriendRequests)
    next.add(fromPubkey)
    incomingFriendRequests = next
    if (crossed) {
      runFriendAction(fromPubkey, true)
      return
    }
    if (!isAppInForeground()) {
      notifyBackgroundMessage({
        id: `friend-req:${fromPubkey}:${Date.now()}`,
        title: name,
        body: 'Sent you a friend request',
        tag: 'iris-games:friend-req:' + fromPubkey,
        onClick: () => {
          if (minimized) onExpandPlayer?.()
          closeAllOverlayModals(false)
          openOverlay()
        },
      })
    } else {
      alertsRef?.pushToast({
        kind: 'friend_req',
        title: name,
        body: 'Sent you a friend request',
        pubkey: fromPubkey,
        durationMs: 9000,
      })
    }
  }

  function handleFriendAccepted(fromPubkey: string) {
    if (!sentFriendRequests.has(fromPubkey)) return
    watchPublishers([fromPubkey])
    void fetchPublisherContext([fromPubkey], AbortSignal.timeout(4500), { includeViewerLists: false }).catch(() => {})
    const name = publisherLabel(fromPubkey, $publisherDirectory.profiles.get(fromPubkey) ?? null)
    const nextSent = new Set(sentFriendRequests)
    nextSent.delete(fromPubkey)
    sentFriendRequests = nextSent
    const nextIn = new Set(incomingFriendRequests)
    nextIn.delete(fromPubkey)
    incomingFriendRequests = nextIn
    if (effectiveViewer) {
      markMutualFavorite(effectiveViewer, fromPubkey, name)
      void addMutualGameFriend(effectiveViewer, fromPubkey, name)
    }
    alertsRef?.pushToast({
      kind: 'info',
      title: name,
      pubkey: fromPubkey,
      body: 'Accepted friend request · Mutual favorite',
      durationMs: 5000,
    })
  }

  function runFriendAction(pubkey: string, accept = false) {
    const action = accept ? acceptSessionFriendRequest : sendSessionFriendRequest
    const session = net
    void action(pubkey).catch((err) => {
      if (session === net) friendError = err instanceof Error ? err.message : 'Try again while connected.'
    })
  }

  function sendSessionFriendRequest(pubkey: string) {
    return sendFriendAction(pubkey, incomingFriendRequests.has(pubkey))
  }

  function acceptSessionFriendRequest(pubkey: string) {
    return sendFriendAction(pubkey, true)
  }

  async function sendFriendAction(pubkey: string, accept: boolean) {
    const session = net
    const viewer = effectiveViewer
    if (friendBusy.has(pubkey)) return
    friendError = ''
    friendBusy = new Set(friendBusy).add(pubkey)
    try {
      const signer = await resolveAuthSigner()
      if (!signer || (effectiveViewer && signer.pubkey !== effectiveViewer)) {
        throw Error('Sign in with your player profile to add friends.')
      }
      if (
        !(session instanceof SandboxNet) ||
        session !== net ||
        !authenticatedPeers.some((p) => p.pubkey === pubkey)
      ) {
        throw Error('This player is no longer connected.')
      }
      if (!(await session.announceIdentity(signer)) || viewer !== effectiveViewer) {
        throw Error('Couldn’t verify your profile. Rejoin with the same profile and try again.')
      }
      const ok = accept
        ? await session.acceptFriendRequest(pubkey, signer)
        : await session.sendFriendRequest(pubkey, signer)
      if (!ok || session !== net || viewer !== effectiveViewer) {
        throw Error(accept ? 'Couldn’t accept the request. Try again.' : 'Couldn’t send the request. Try again.')
      }
      sessionViewerPubkey = signer.pubkey
      setViewer(signer.pubkey)
      setRelationsViewer(signer.pubkey)
      const name = publisherLabel(pubkey, $publisherDirectory.profiles.get(pubkey) ?? null)
      if (accept) {
        ignoreSessionFriendRequest(pubkey)
        sentFriendRequests.delete(pubkey)
        sentFriendRequests = new Set(sentFriendRequests)
        markMutualFavorite(signer.pubkey, pubkey, name)
        void addMutualGameFriend(signer.pubkey, pubkey, name)
        flash(`You and ${name} are now friends.`)
      } else {
        sentFriendRequests = new Set(sentFriendRequests).add(pubkey)
        flash(`Friend request sent to ${name}.`)
      }
    } finally {
      friendBusy.delete(pubkey)
      friendBusy = new Set(friendBusy)
    }
  }

  function ignoreSessionFriendRequest(fromPubkey: string) {
    friendError = ''
    const next = new Set(incomingFriendRequests)
    next.delete(fromPubkey)
    incomingFriendRequests = next
  }

  function handleStreamChat({ pubkey, text }: { pubkey: string; text: string }) {
    if (streamPublic) {
      watchPublishers([pubkey])
      void fetchPublisherContext([pubkey], AbortSignal.timeout(4500), { includeViewerLists: false }).catch(() => {})
    }
    if (!showStreamChatOverlay) {
      alertsRef?.pushToast({ kind: 'stream', pubkey, body: text })
    }
  }

  function openNetModal(tab: 'host' | 'world' | 'sessions' = 'host') {
    netModalOpen = true
    netError = ''
    inviteCopied = false
    worldCopied = false
    if (netRole === ROLE_SOLO && !worldTarget) {
      netTab = tab
    } else {
      netTab = worldTarget ? 'world' : 'host'
    }
    pause(true)
    hostDialog?.showModal()
  }

  function closeNetModal() {
    netModalOpen = false
    hostDialog?.close()
    pause(false)
  }

  function clearSlowJoin() {
    clearTimeout(slowJoinTimer)
    slowJoinTimer = undefined
    slowJoin = false
  }

  function stopOpenSessions() {
    sessionsSub?.close()
    sessionsSub = undefined
    sessionsProfiles?.abort()
    sessionsProfiles = undefined
    requestedSessionHosts.clear()
    subscribedGameKey = ''
    openSessionsList = []
    loadingSessions = false
    sessionsMessage = ''
  }

  function loadSessionHosts(sessions: OpenSession[], signal: AbortSignal) {
    const unseen: string[] = []
    for (const { host, anonymous } of sessions) {
      if (anonymous || requestedSessionHosts.has(host)) continue
      requestedSessionHosts.add(host)
      unseen.push(host)
    }
    if (unseen.length) void fetchPublisherContext(unseen, signal).catch(() => {})
  }

  function startOpenSessions(gameKey: string) {
    stopOpenSessions()
    subscribedGameKey = gameKey
    loadingSessions = true
    sessionsProfiles = new AbortController()
    void hydrateCached()
    void ensureGraph()
    const applySessions = (found: OpenSession[]) => {
      openSessionsList = found.filter((s) => s.players < s.maxPlayers)
      watchPublishers(openSessionsList.filter((s) => !s.anonymous).map((s) => s.host))
    }
    applySessions(getCachedOpenSessions(gameKey))
    const replaying = openSessionsList.length > 0
    sessionsSub = subscribeOpenSessions((found, state) => {
      // Avoid flashing partial counts as the relay replays a cached list.
      if (state.loading && replaying) return
      applySessions(found)
      loadingSessions = state.loading
      sessionsMessage = state.error
    }, gameKey)
  }

  async function persistWorldCheckpoint(forceRemote = false) {
    if (!runtime || !worldStore || !worldTarget || pendingRestore) return
    if (worldSavePromise) {
      worldSaveQueued = true
      worldSaveQueuedRemote = worldSaveQueuedRemote || forceRemote
      await worldSavePromise
      return
    }
    const run = (async () => {
      let nextRemote = forceRemote
      while (true) {
        worldSaveQueued = false
        worldSaveQueuedRemote = false
        if (!runtime || !worldStore || !worldTarget || pendingRestore) return
        const current = runtime
        const store = worldStore
        const pubkey = account?.pubkey
        const stillCurrent = () =>
          current === runtime && store === worldStore && pubkey === account?.pubkey && !pendingRestore
        try {
          const data = await current.requestSave()
          const useTree = Boolean(worldTreeSession?.isActive())
          if ((!data?.byteLength && !useTree) || !stillCurrent()) break
          const coreBytes = data ?? new Uint8Array(0)
          // Always persist personal local progress (position/inventory/hotbar) for this world.
          if (useTree && worldTreeSession) {
            await hashtreeSaves.saveWorldTree(saveSlotId(), worldTreeSession, coreBytes, pubkey, {
              title: bundle.spec.title,
              saveFormat: bundle.spec.saveFormat,
            })
          } else {
            await hashtreeSaves.save(saveSlotId(), coreBytes, pubkey, {
              title: bundle.spec.title,
              saveFormat: bundle.spec.saveFormat,
            })
          }
          if (!stillCurrent()) break
          const shouldPublishShared =
            (worldMode === 'mesh' && netRole === ROLE_MESH) ||
            (worldMode === 'elected' && netRole === ROLE_HOST)
          if (!shouldPublishShared) break
          const dTag =
            worldMode === 'mesh' && net instanceof SandboxMeshNet
              ? 'crdt:' + net.writerTag
              : 'world-head'
          worldRev += 1
          let signer: SaveSigner | undefined
          if (account) {
            try {
              const existingDevice = loadDeviceKeySession(account.pubkey)
              if (existingDevice) {
                const app = createDeviceAppSigner(existingDevice)
                signer = {
                  pubkey: app.pubkey,
                  signEvent: app.signEvent,
                  nip44Encrypt: () => Promise.reject(Error('Unused for Blossom auth.')),
                  nip44Decrypt: () => Promise.reject(Error('Unused for Blossom auth.')),
                }
              } else if (!account.method || account.method === 'nsec') {
                // Only invoke the main signer silently when no browser popup is needed.
                signer = await saveSigner()
              }
            } catch {
              /* Fall back to inline/local persistence. */
            }
          }
          if (!stillCurrent()) break
          worldSyncNote = 'Syncing…'
          const saved = await store.saveCheckpoint(coreBytes, {
            dTag,
            rev: worldRev,
            signer,
            forceRemote: nextRemote,
            worldTree: worldTreeSession,
          })
          if (!stillCurrent()) break
          if (saved.skippedUnchanged) {
            worldRev -= 1
          } else if (worldMode === 'mesh' && net instanceof SandboxMeshNet) {
            net.announceSyncHead(saved.rev, saved.nhash)
            net.announceHead(saved)
          } else if (worldMode === 'elected' && net instanceof SandboxElectedNet) {
            net.setCheckpointRev(worldRev)
            net.announceSyncHead(saved.rev, saved.nhash)
          }
          worldSyncNote = saved.remotePublished
            ? `Synced (${Math.max(1, Math.round(saved.size / 1024))} KB)`
            : 'Saved locally'
        } catch {
          if (stillCurrent()) worldSyncNote = 'Saved locally'
        }
        if (!worldSaveQueued || cancelled) break
        nextRemote = worldSaveQueuedRemote
      }
    })()
    worldSavePromise = run
    try {
      await run
    } finally {
      if (worldSavePromise === run) worldSavePromise = undefined
    }
  }

  async function applyRemoteMeshCheckpoint(payload: WorldCheckpointPayload) {
    if (!worldStore || !runtime || worldMode !== 'mesh') return
    const key = `${payload.dTag}:${payload.nhash}`
    if (seenRemoteCheckpoints.has(key)) return
    seenRemoteCheckpoints.add(key)
    const current = runtime
    const peerStore = net instanceof SandboxMeshNet ? net.getPeerBlockStore() : undefined
    const bytes = await worldStore.resolvePayloadBytes(payload, peerStore)
    if (!bytes?.byteLength || current !== runtime) return
    const accepted = await current.applySave(bytes)
    if (!accepted && current === runtime) worldSyncNote = 'Game rejected shared snapshot.'
  }

  async function joinWorldNow(target: WorldTarget, updateHash = false) {
    ensureNetworkingAllowedByUserAction()
    const attempt = ++joinSeq
    const mode = preferredWorldMode()
    clearSlowJoin()
    joinAbort?.abort()
    hostAbort?.abort()
    worldAbort?.abort()
    worldAbort = new AbortController()
    const signal = worldAbort.signal

    pendingJoinTarget = undefined
    lastJoinTarget = undefined
    pendingWorldTarget = target
    joinAuthError = ''
    joinNeedsSignIn = false
    clientClosedReason = ''
    failure = ''
    netError = ''
    ready = false
    stopRuntime()
    loadLabel = 'Joining shared world…'
    loadPercent = undefined

    peerNotifier.stop()
    closeSessionVoice()
    clearSessionChat()
    clearCurrentHostSession()
    net?.close()
    void publisher?.stop()
    publisher = undefined
    hostListed = false
    connectedPeers = []
    netLinkStats = {}
    netPeers = 0
    seenRemoteCheckpoints = new Set()
    peerNotifier.startSession('world')

    worldTarget = target
    worldMode = mode
    worldLink = buildWorldLink(target)
    inviteUrl = ''
    inviteCopied = false
    worldRev = 0
    worldSyncNote = ''
    if (updateHash) {
      const nextUrl = withHashParam(cleanBaseRel(), 'world', target.secret)
      history.replaceState(history.state, '', nextUrl)
      onPlayerState?.({ url: nextUrl, sessionState: 'loading' })
    }

    try {
      if (mode === 'mesh') {
        const meshNet = new SandboxMeshNet(target, {
          onStatus(status, detail) {
            netStatus = status
            if (detail) flash(detail)
          },
          onPeersChanged(count, peers) {
            updateRoster(count, peers)
            peerNotifier.updateWorldPeerCount(count, netStatus)
          },
          onRemoteCheckpoint(payload) {
            void applyRemoteMeshCheckpoint(payload)
          },
          onSyncHead(head) {
            try {
              const cid = nhashDecode(head.nhash)
              if (cid.key && worldTreeSession?.isActive()) {
                worldTreeSession.setRemoteStore(
                  new FallbackStore({
                    primary: meshNet.getPeerBlockStore(),
                    fallbacks: [getHashtreeInstance().createRoutedReadStore()],
                  }),
                )
              }
            } catch {
              /* Ignore malformed head. */
            }
          },
          onChat: handleIncomingSessionChat,
          onChatDeliveryFailed: handleChatDeliveryFailed,
          onVoice: handleIncomingSessionVoice,
        })
        const store = new WorldCheckpointStore(target, meshNet.channel, 'mesh')
        worldStore = store
        net = meshNet
        netRole = ROLE_MESH

        const [started, checkpoints, personalLocal] = await Promise.all([
          meshNet.start({ maxPlayers: gameMaxPlayers }),
          store.loadAll(signal),
          hashtreeSaves.loadLocalRoot(saveSlotId(), account?.pubkey),
        ])
        if (signal.aborted || attempt !== joinSeq || cancelled) return

        loadLabel = 'Loading shared world…'
        loadPercent = 82
        await bootRuntime(started.seed, ROLE_MESH, undefined, undefined, personalLocal)
        if (signal.aborted || attempt !== joinSeq || cancelled) return
        pendingWorldTarget = undefined
        peerNotifier.markWorldReady(netPeers)

        for (const cp of checkpoints) {
          seenRemoteCheckpoints.add(`${cp.dTag}:${cp.nhash}`)
          if (cp.worldTree && cp.cid && worldTreeSession) {
            await worldTreeSession.attachRoot(cp.cid, cp.remoteStore)
          }
          if (cp.bytes.byteLength > 0 && !(await runtime?.applySave(cp.bytes))) {
            throw Error('Game rejected shared snapshot.')
          }
          if (cp.rev > worldRev) worldRev = cp.rev
        }
        if (checkpoints.length) {
          worldSyncNote = `Loaded ${checkpoints.length} encrypted ${checkpoints.length === 1 ? 'snapshot' : 'snapshots'}`
        }
        flash('Connected to shared world.')
      } else {
        const electedNet = new SandboxElectedNet(target, {
          onStatus(status, detail) {
            // A replacement host reuses ID zero even if our role stays client.
            if (status === 'connecting') updateRoster(0, [])
            netStatus = status
            if (detail) flash(detail)
          },
          onRoleChanged(nextRole, detail) {
            guestNames = new Map()
            netRole = nextRole
            worldTreeSession?.setWritable(nextRole !== ROLE_CLIENT)
            if (detail) flash(detail)
            if (nextRole === ROLE_HOST) {
              if (detail) peerNotifier.notifySessionEvent(detail)
              void persistWorldCheckpoint(true)
            }
          },
          onSyncHead(head) {
            if (netRole !== ROLE_CLIENT || !worldTreeSession) return
            try {
              const cid = nhashDecode(head.nhash)
              if (cid.key) {
                const peerFallback = new FallbackStore({
                  primary: electedNet.getPeerBlockStore(),
                  fallbacks: [getHashtreeInstance().createRoutedReadStore()],
                })
                void worldTreeSession.attachRoot(cid, peerFallback)
              }
            } catch {
              /* Ignore malformed sync head. */
            }
          },
          onPeersChanged(count, peers) {
            updateRoster(count, peers)
            peerNotifier.updateWorldPeerCount(count, netStatus)
          },
          onChat: handleIncomingSessionChat,
          onChatDeliveryFailed: handleChatDeliveryFailed,
          onVoice: handleIncomingSessionVoice,
        })
        const store = new WorldCheckpointStore(target, electedNet.channel, 'elected')
        worldStore = store
        net = electedNet

        const [started, personalLocal] = await Promise.all([
          electedNet.start({ maxPlayers: gameMaxPlayers }),
          hashtreeSaves.loadLocalRoot(saveSlotId(), account?.pubkey),
        ])
        if (signal.aborted || attempt !== joinSeq || cancelled) return

        // Only a newly elected host needs to bootstrap from cloud checkpoints;
        // joining clients receive live state from the active host instead of
        // downloading a full Blossom checkpoint only to discard it.
        const checkpoints = started.role === ROLE_HOST ? await store.loadAll(signal) : []
        if (signal.aborted || attempt !== joinSeq || cancelled) return

        netRole = started.role
        loadLabel = started.role === ROLE_HOST ? 'Loading shared world as host…' : 'Syncing from active host…'
        loadPercent = 82
        await bootRuntime(started.seed, started.role, undefined, undefined, personalLocal)
        if (signal.aborted || attempt !== joinSeq || cancelled) return
        pendingWorldTarget = undefined
        peerNotifier.markWorldReady(netPeers)

        const latest = checkpoints[0]
        if (latest) {
          if (latest.worldTree && latest.cid && worldTreeSession) {
            await worldTreeSession.attachRoot(latest.cid, latest.remoteStore)
          }
          if (started.role === ROLE_HOST && latest.bytes.byteLength > 0 && !(await runtime?.applySave(latest.bytes))) {
            throw Error('Game rejected shared snapshot.')
          }
          worldRev = latest.rev
          electedNet.setCheckpointRev(worldRev)
          electedNet.announceSyncHead(worldRev, latest.nhash)
          worldSyncNote = 'Loaded encrypted snapshot'
        }
        flash(
          started.role === ROLE_HOST
            ? 'Shared world ready — you are hosting.'
            : 'Joined shared world.',
        )
      }
    } catch (err) {
      if (signal.aborted || attempt !== joinSeq || cancelled) return
      peerNotifier.stop()
      closeSessionVoice()
      setPttHeld(false)
      net?.close()
      net = undefined
      worldTarget = undefined
      worldMode = ''
      worldStore = undefined
      worldLink = ''
      netRole = ROLE_SOLO
      netStatus = 'error'
      joinNeedsSignIn = false
      joinAuthError = err instanceof Error ? err.message : 'Could not join shared world.'
    }
  }

  async function startSharedWorld() {
    if (!bundle.spec.multiplayer || netStatus === 'connecting') return
    const target = createWorldTarget()
    await joinWorldNow(target, true)
    if (worldTarget) {
      // Persist an initial encrypted checkpoint shortly after boot so empty-room reloads keep the world.
      scheduleSave()
    }
  }

  async function copyWorldLink() {
    if (!worldLink) return
    try {
      await navigator.clipboard.writeText(worldLink)
      worldCopied = true
    } catch {
      if (overlayFocused) social?.show('invite')
      else flash('Select and copy the shared world link.')
    }
  }

  async function joinTargetNow(
    target: JoinTarget,
    connectingLabel = 'Connecting to host…',
    timeoutMs?: number,
  ) {
    ensureNetworkingAllowedByUserAction()
    const attempt = ++joinSeq
    clearSlowJoin()
    joinAbort?.abort()
    joinAbort = new AbortController()
    const signal = joinAbort.signal
    hostAbort?.abort()
    worldAbort?.abort()
    clearCurrentHostSession()
    pendingJoinTarget = target
    lastJoinTarget = target
    pendingWorldTarget = undefined
    joinAuthError = ''
    joinNeedsSignIn = false
    clientClosedReason = ''
    failure = ''
    ready = false
    stopRuntime()
    loadLabel = connectingLabel
    loadPercent = undefined
    slowJoinTimer = setTimeout(() => {
      slowJoinTimer = undefined
      if (!signal.aborted && attempt === joinSeq && !cancelled && pendingJoinTarget && netStatus === 'connecting') {
        slowJoin = true
      }
    }, JOIN_SLOW_MS)
    peerNotifier.stop()
    closeSessionVoice()
    clearSessionChat()
    net?.close()
    void publisher?.stop()
    publisher = undefined
    hostListed = false
    worldTarget = undefined
    worldMode = ''
    worldStore = undefined
    worldLink = ''
    worldSyncNote = ''
    worldRev = 0
    inviteUrl = ''
    inviteCopied = false
    netRole = ROLE_CLIENT
    resetSessionFriends()
    netStatus = 'connecting'
    peerNotifier.startSession('client')
    const clientNet = new SandboxNet(ROLE_CLIENT, {
      onStatus(status, detail) {
        if (attempt !== joinSeq || net !== clientNet) return
        netStatus = status
        if (status === 'closed') {
          inviteUrl = ''
          inviteCopied = false
          closeSessionVoice()
          setPttHeld(false)
          closeAllOverlayModals(false)
          syncPauseSideEffects(true, false)
          clientClosedReason = detail || 'Host is not reachable anymore.'
          if (detail) peerNotifier.notifySessionEvent(detail)
        } else if (detail) {
          flash(detail)
        }
      },
      onPeersChanged(count, peers) {
        if (attempt !== joinSeq || net !== clientNet) return
        updateSessionPeers(count, peers, clientNet.isConnected)
      },
      onFriendRequest: handleIncomingFriendRequest,
      onFriendAccepted: handleFriendAccepted,
      onChat: handleIncomingSessionChat,
      onChatDeliveryFailed: handleChatDeliveryFailed,
      onVoice: handleIncomingSessionVoice,
      onHostRestarted() {
        if (attempt !== joinSeq || net !== clientNet || cancelled) return
        void joinTargetNow(target, 'Host restarted — reconnecting…', 10_000)
      },
    })
    net = clientNet
    clientNet.setVoiceListen(voiceListen)
    clientNet.setVoiceSpeakArmed(Boolean(voiceSpeakSetting && ($mediaIndicator.micActive || micMode === 'ptt')))
    try {
      const signer = await resolveAuthSigner(signal)
      if (signal.aborted || attempt !== joinSeq || cancelled) return
      if (signer) {
        sessionViewerPubkey = signer.pubkey
        setViewer(signer.pubkey)
      }
      const { seed } = await clientNet.join(target, {
        signer,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      })
      if (signal.aborted || attempt !== joinSeq || cancelled) return
      clearSlowJoin()
      pendingJoinTarget = undefined
      loadLabel = 'Generating world…'
      loadPercent = 82
      await bootRuntime(seed, ROLE_CLIENT)
      if (signal.aborted || attempt !== joinSeq || cancelled) return
      if (clientNet.isConnected) {
        inviteUrl = buildInvite(target)
        inviteCopied = false
      }
      flash('Connected to host.')
    } catch (err) {
      if (signal.aborted || attempt !== joinSeq || cancelled) {
        clientNet.close()
        return
      }
      clearSlowJoin()
      inviteUrl = ''
      inviteCopied = false
      peerNotifier.stop()
      closeSessionVoice()
      setPttHeld(false)
      clientNet.close()
      if (net === clientNet) net = undefined
      netRole = ROLE_SOLO
      netStatus = 'error'
      if (err instanceof AuthRequiredError) {
        joinNeedsSignIn = true
        joinAuthError = err.message
      } else if (err instanceof AuthRejectedError) {
        joinNeedsSignIn = false
        joinAuthError = err.message
      } else {
        joinNeedsSignIn = false
        joinAuthError = err instanceof Error ? err.message : 'Host is not reachable anymore.'
      }
    }
  }

  function joinOpenSession(session: OpenSession) {
    if (netModalOpen) closeNetModal()
    const target: JoinTarget = { kind: 'fips', peer: session.peer, secret: session.secret }
    const nextUrl = withHashParam(cleanBaseRel(), 'join', encodeJoinToken(target.peer, target.secret))
    history.replaceState(history.state, '', nextUrl)
    onPlayerState?.({ url: nextUrl, sessionState: 'loading' })
    void joinTargetNow(target)
  }

  async function hostOwnSession() {
    if (!bundle.spec.multiplayer || hostingOwn || (netRole === ROLE_HOST && netStatus === 'connecting')) return
    hostingOwn = true
    const hadClientOrNoRuntime = !runtime || !ready || netRole === ROLE_CLIENT || Boolean(worldTarget)
    const attempt = ++joinSeq
    clearSlowJoin()
    joinAbort?.abort()
    hostAbort?.abort()
    worldAbort?.abort()
    void publisher?.stop()
    publisher = undefined
    hostListed = false
    peerNotifier.stop()
    closeSessionVoice()
    clearSessionChat()
    setPttHeld(false)
    const prevNet = net
    net = undefined
    prevNet?.close()
    clearCurrentHostSession()
    pendingJoinTarget = undefined
    lastJoinTarget = undefined
    pendingWorldTarget = undefined
    worldTarget = undefined
    worldMode = ''
    worldStore = undefined
    worldLink = ''
    worldSyncNote = ''
    worldRev = 0
    inviteUrl = ''
    netPeers = 0
    connectedPeers = []
    netLinkStats = {}
    resetSessionFriends()
    joinAuthError = ''
    joinNeedsSignIn = false
    clientClosedReason = ''
    netError = ''
    hostBusyNote = ''
    hostAccess = 'open'
    netRole = ROLE_HOST
    netStatus = 'idle'
    if (extractHashParam(location.hash, 'join') || extractHashParam(location.hash, 'world')) {
      const nextUrl = cleanBaseRel()
      history.replaceState(history.state, '', nextUrl)
      onPlayerState?.({ url: nextUrl, sessionState: 'loading' })
    }
    try {
      const seed = currentSeed || 1337
      currentSeed = seed
      if (hadClientOrNoRuntime) {
        ready = false
        loadLabel = 'Starting open session…'
        loadPercent = 75
        await bootRuntime(seed, ROLE_HOST)
        if (cancelled || attempt !== joinSeq) return
      }
      const started = await startHosting()
      if (cancelled) return
      if (!started) {
        openNetModal('host')
      } else {
        syncPauseSideEffects(false)
      }
    } catch (err) {
      if (!cancelled && attempt === joinSeq) {
        failure = err instanceof Error ? err.message : 'Could not start game.'
      }
    } finally {
      hostingOwn = false
    }
  }

  function endSession() {
    joinSeq += 1
    clearSlowJoin()
    clearTimeout(noticeTimer)
    noticeText = ''
    joinAbort?.abort()
    hostAbort?.abort()
    worldAbort?.abort()
    void publisher?.stop()
    publisher = undefined
    hostListed = false
    peerNotifier.stop()
    closeSessionVoice()
    clearSessionChat()
    setPttHeld(false)
    const prevNet = net
    net = undefined
    prevNet?.close()
    clearCurrentHostSession()
    pendingJoinTarget = undefined
    lastJoinTarget = undefined
    pendingWorldTarget = undefined
    worldTarget = undefined
    worldMode = ''
    worldStore = undefined
    worldLink = ''
    worldSyncNote = ''
    worldRev = 0
    inviteUrl = ''
    netPeers = 0
    connectedPeers = []
    netLinkStats = {}
    resetSessionFriends()
    netRole = ROLE_SOLO
    netStatus = 'idle'
    netError = ''
    hostBusyNote = ''
    joinAuthError = ''
    joinNeedsSignIn = false
    clientClosedReason = ''
  }

  function playSoloInstead() {
    endSession()
    ready = false
    if (extractHashParam(location.hash, 'join') || extractHashParam(location.hash, 'world')) {
      const nextUrl = cleanBaseRel()
      history.replaceState(history.state, '', nextUrl)
      onPlayerState?.({ url: nextUrl, sessionState: 'loading' })
    }
    loadLabel = 'Generating world…'
    loadPercent = 75
    void bootRuntime(currentSeed || 1337, ROLE_SOLO).catch((err) => {
      if (!cancelled) failure = err instanceof Error ? err.message : 'Could not start game.'
    })
  }

  async function startHosting(resume?: StoredHostSession): Promise<boolean> {
    if (!bundle.spec.multiplayer || netStatus === 'connecting') return false
    if (resume) {
      if (!gamePermissions.networking) return false
    } else {
      ensureNetworkingAllowedByUserAction()
    }
    joinSeq += 1
    clearSlowJoin()
    joinAbort?.abort()
    pendingJoinTarget = undefined
    lastJoinTarget = undefined
    pendingWorldTarget = undefined
    joinAuthError = ''
    joinNeedsSignIn = false
    clientClosedReason = ''
    netError = ''
    hostBusyNote = ''
    hostAbort?.abort()
    hostAbort = new AbortController()
    const signal = hostAbort.signal
    const reused = resume ?? pendingResumeHost
    if (resume) {
      hostAccess = resume.access
      hostMaxPlayers = clampHostMaxPlayers(resume.maxPlayers)
      hostMaxPlayersCustomized = true
    }
    const chosenAccess = resume ? resume.access : hostAccess
    const chosenMaxPlayers = clampHostMaxPlayers(resume ? resume.maxPlayers : hostMaxPlayers)
    const needsNostr = chosenAccess === 'follows' || chosenAccess === 'fof'

    let signer: AuthSigner | undefined
    let checkPeer: ((pubkey: string) => { allowed: boolean; reason?: string }) | undefined
    if (needsNostr) {
      hostBusyNote = 'Checking sign-in…'
      netStatus = 'connecting'
      signer = await resolveAuthSigner(signal)
      if (!signer) {
        netStatus = 'idle'
        hostBusyNote = ''
        netError = 'Sign in first to host a follows or friends-of-friends session.'
        return false
      }
      hostBusyNote = 'Checking follows…'
      try {
        checkPeer = await prepareHostSocialGraph(signer.pubkey, chosenAccess, signal)
      } catch (err) {
        netStatus = 'error'
        hostBusyNote = ''
        netError = err instanceof Error ? err.message : 'Could not load your follows.'
        return false
      }
    } else if (chosenAccess === 'open') {
      netStatus = 'connecting'
      hostBusyNote = 'Connecting…'
      signer = await resolveAuthSigner(signal)
    } else if (account || 'nostr' in window) {
      netStatus = 'connecting'
      hostBusyNote = 'Connecting…'
      signer = await resolveAuthSigner(signal)
    } else {
      netStatus = 'connecting'
      hostBusyNote = 'Connecting…'
    }
    if (signal.aborted || cancelled) return false
    if (signer) {
      sessionViewerPubkey = signer.pubkey
      setViewer(signer.pubkey)
    }

    if (!hostLease) {
      const acquired = await acquireHostSessionLease(bundle.gameId)
      if (signal.aborted || cancelled) {
        acquired?.release()
        return false
      }
      hostLease = acquired
    }
    const credentials = hostLease ? reused : undefined
    if (netRole === ROLE_SOLO && saveTimer !== undefined) {
      clearTimeout(saveTimer)
      saveTimer = undefined
      try {
        await saveProgress()
      } catch {
        releaseHostLease()
        netStatus = 'error'
        netError = 'Could not save your solo game.'
        return false
      }
      if (signal.aborted || cancelled) return false
    }

    peerNotifier.stop()
    closeSessionVoice()
    clearSessionChat()
    net?.close()
    await publisher?.stop()
    publisher = undefined
    hostListed = false
    hostAnonPublisherSecret = undefined
    connectedPeers = []
    netLinkStats = {}
    resetSessionFriends()
    inviteUrl = ''
    inviteCopied = false
    netPeers = 0
    netRole = ROLE_HOST
    activeAccess = chosenAccess
    activeMaxPlayers = chosenMaxPlayers
    hostBusyNote = 'Connecting…'
    peerNotifier.startSession('host')
    const hostNet = new SandboxNet(ROLE_HOST, {
      onStatus(status, detail) {
        netStatus = status
        if (detail) netError = detail
      },
      onPeersChanged(count, peers) {
        updateSessionPeers(count, peers, hostNet.isConnected)
        publisher?.setPlayers(count + 1)
      },
      onFriendRequest: handleIncomingFriendRequest,
      onFriendAccepted: handleFriendAccepted,
      onChat: handleIncomingSessionChat,
      onChatDeliveryFailed: handleChatDeliveryFailed,
      onVoice: handleIncomingSessionVoice,
    })
    net = hostNet
    hostNet.setVoiceListen(voiceListen)
    hostNet.setVoiceSpeakArmed(Boolean(voiceSpeakSetting && ($mediaIndicator.micActive || micMode === 'ptt')))
    try {
      const target = await hostNet.host(currentSeed, {
        access: chosenAccess,
        maxPlayers: chosenMaxPlayers,
        maxConnections: Math.max(1, gameMaxPlayers - 1),
        signer,
        checkPeer,
        fipsSecretKey: credentials?.fipsSecretKey,
        roomSecret: credentials?.roomSecret,
      })
      if (signal.aborted || cancelled || net !== hostNet) return false
      const startedAt = credentials?.startedAt ?? Math.floor(Date.now() / 1000)
      hostSessionStartedAt = startedAt
      pendingResumeHost = undefined
      inviteUrl = buildInvite(target)
      if (chosenAccess !== 'link') {
        const gameKey = sessionGameKeyFromSearch(location.search, location.hash, location.pathname)
        const canonicalQuery = canonicalGameQueryFromSearch(location.search, location.hash, location.pathname)
        if (gameKey && canonicalQuery) {
          hostBusyNote = 'Listing open session…'
          try {
            publisher = new SessionPublisher(
              {
                gameKey,
                gameQuery: canonicalQuery,
                title: bundle.spec.title,
                access: chosenAccess as ListedAccess,
                maxPlayers: chosenMaxPlayers,
                peer: target.peer,
                secret: target.secret,
                startedAt,
              },
              signer,
              credentials?.anonPublisherSecret
                ? { anonSecretKey: credentials.anonPublisherSecret }
                : undefined,
            )
            hostAnonPublisherSecret = publisher.anonSecretKeyHex
            await publisher.start()
            if (signal.aborted || cancelled || net !== hostNet) return false
            hostListed = true
          } catch {
            if (signal.aborted || cancelled || net !== hostNet) return false
            // Keep FIPS host running with shareable invite link even if relays fail.
            hostListed = false
            netError = 'Hosting multiplayer, but could not list in Open sessions. Share the invite link directly.'
          }
        }
      }
      persistCurrentHostSession()
      hostBusyNote = ''
      flash(
        resume
          ? 'Resumed hosting.'
          : chosenAccess === 'link'
            ? 'Hosting multiplayer.'
            : `Hosting ${accessLabel(chosenAccess).toLowerCase()} session.`,
      )
      return true
    } catch (err) {
      if (signal.aborted || cancelled || net !== hostNet) return false
      peerNotifier.stop()
      closeSessionVoice()
      setPttHeld(false)
      releaseHostLease()
      net?.close()
      net = undefined
      netRole = ROLE_SOLO
      netStatus = 'error'
      hostBusyNote = ''
      netError = err instanceof Error ? err.message : 'Could not start hosting.'
      return false
    }
  }

  async function leaveSession(restartSolo: boolean) {
    const current = net
    if (worldStore && worldTarget) await persistWorldCheckpoint(true)
    if (cancelled || !current || net !== current) return
    // Stop hosting preserves the running world. Play solo starts a fresh
    // instance with the private save even if the host is on a multiplayer map.
    if (restartSolo) playSoloInstead()
    else endSession()
    closeNetModal()
  }

  async function copyInvite() {
    if (!inviteUrl) return
    try {
      await navigator.clipboard.writeText(inviteUrl)
      inviteCopied = true
    } catch {
      if (overlayFocused) social?.show('invite')
      else flash('Select and copy the invite link.')
    }
  }

  function toggleMute() {
    muted = !muted
    audio?.setEnabled(!muted)
    if (muted) audioStream = undefined
    else if (streaming) audioStream = audio?.capture()
  }

  $: if (streaming && !muted) audioStream = audio?.capture()
  $: if (!streaming) {
    audio?.stopCapture()
    audioStream = undefined
  }

  let saveTimer: ReturnType<typeof setTimeout> | undefined
  let saveInFlight = false
  let saveQueued = false
  let saveQueuedRemote = false
  let loadedSavePubkey: string | undefined
  let savedProgressThisBoot = false
  let lastSavedAt = 0
  let lastBgCloudSyncAt = 0
  let bgCloudSyncInFlight = false
  const bgCloudKnownHashes = new Set<string>()
  async function saveProgress(forceRemote = false) {
    if (pendingRestore) return
    if (saveInFlight) {
      saveQueued = true
      saveQueuedRemote = saveQueuedRemote || forceRemote
      return
    }
    saveInFlight = true
    try {
      let nextRemote = forceRemote
      while (true) {
        saveQueued = false
        saveQueuedRemote = false
        if (pendingRestore) return
        lastSavedAt = performance.now()
        if (worldStore && worldTarget) {
          await persistWorldCheckpoint(nextRemote)
          savedProgressThisBoot = true
        } else {
          const current = runtime
          const slot = saveSlotId()
          const pubkey = account?.pubkey
          const data = await current?.requestSave()
          if (
            cancelled ||
            pendingRestore ||
            !current ||
            current !== runtime ||
            slot !== saveSlotId() ||
            pubkey !== account?.pubkey
          ) {
            return
          }
          const useTree = Boolean(worldTreeSession?.isActive())
          let committedRecord: Awaited<ReturnType<typeof hashtreeSaves.save>> | undefined
          if (useTree && worldTreeSession) {
            committedRecord = await hashtreeSaves.saveWorldTree(slot, worldTreeSession, data ?? undefined, pubkey, {
              title: bundle.spec.title,
              saveFormat: bundle.spec.saveFormat,
            })
            savedProgressThisBoot = true
          } else if (data && data.byteLength > 0) {
            committedRecord = await hashtreeSaves.save(slot, data, pubkey, {
              title: bundle.spec.title,
              saveFormat: bundle.spec.saveFormat,
            })
            savedProgressThisBoot = true
          }
          // If this browser already has an enrolled Device Key (zero prompts, zero relay wait),
          // silently push private Merkle diffs of the ALREADY-COMMITTED record in the background
          // so other browsers see updates without ever re-writing local IDB or mutating WorldTreeSession.
          const existingDevice = pubkey ? loadDeviceKeySession(pubkey) : null
          if (
            committedRecord &&
            existingDevice &&
            !bgCloudSyncInFlight &&
            (nextRemote || performance.now() - lastBgCloudSyncAt >= 15_000)
          ) {
            bgCloudSyncInFlight = true
            lastBgCloudSyncAt = performance.now()
            const fallbackStore = useTree ? worldTreeSession?.getRemoteStore() : undefined
            void hashtreeSaves
              .publishSavedRecordWithDeviceKey(slot, committedRecord, existingDevice, {
                knownHashes: bgCloudKnownHashes,
                fallbackStore,
              })
              .catch(() => {})
              .finally(() => {
                bgCloudSyncInFlight = false
              })
          }
        }
        if (!saveQueued || cancelled) break
        nextRemote = saveQueuedRemote
      }
    } finally {
      saveInFlight = false
    }
  }

  let quitting = false
  async function quitGame(game: SandboxRuntime) {
    if (quitting || game !== runtime || !onQuit) return
    quitting = true
    if (saveTimer !== undefined || (worldStore && worldTarget)) {
      if (saveTimer !== undefined) {
        clearTimeout(saveTimer)
        saveTimer = undefined
      }
      try {
        await saveProgress(true)
      } catch {
        quitting = false
        flash('Could not save your game.')
        return
      }
    }
    if (runtime === game && !minimized) onQuit()
    quitting = false
  }

  function scheduleSave() {
    if (!worldStore && netRole === ROLE_CLIENT) return
    const now = performance.now()
    if (saveTimer !== undefined) return
    const interval = 1500
    const delay = Math.max(0, interval - (now - lastSavedAt))
    saveTimer = setTimeout(async () => {
      saveTimer = undefined
      await saveProgress()
    }, delay)
  }

  function createRuntime() {
    const game = new SandboxRuntime({
      frame(frame: FramePacket) {
        // The manifest allows capture. The game decides when it needs it.
        const usePoints = touchMode && Boolean(frame.stepFlags & STEP_TOUCH_POINTS)
        const useGestures = touchMode && !usePoints && Boolean(frame.stepFlags & STEP_TOUCH_GESTURES)
        if (gestureMode !== useGestures || pointsMode !== usePoints) {
          gestureMode = useGestures
          pointsMode = usePoints
          pointTouches.clear()
          gestures.reset()
          gestureDrag = false
          moveTouchId = lookTouchId = -1
          touchMoveX = touchMoveY = touchStickX = touchStickY = 0
          for (const action of touchHeld) touchAction(action, false)
        }
        const nextTextInput = Boolean(frame.stepFlags & STEP_TEXT_INPUT)
        if (nextTextInput && !wantsTextInput && pendingTextQueue) {
          textInputQueue += pendingTextQueue
        }
        pendingTextQueue = ''
        awaitingTextTransition = false
        if (nextTextInput !== wantsTextInput) {
          wantsTextInput = nextTextInput
          if (wantsTextInput) {
            if (document.pointerLockElement === glCanvas) document.exitPointerLock()
            if (touchMode && !paused && !minimized && !anyModalOpen) {
              imeInput?.focus({ preventScroll: true })
            }
          } else {
            textInputQueue = ''
            pendingClickText = ''
            sawClickBeforeStep = false
            textInputFlags = 0
            textComposing = false
            if (document.activeElement === imeInput) imeInput?.blur()
          }
        }
        const nextPointerLock = !wantsTextInput && bundle.spec.pointerLock && Boolean(frame.stepFlags & STEP_POINTER_LOCK)
        if (nextPointerLock !== wantsPointerLock) wantsPointerLock = nextPointerLock
        if (!wantsPointerLock && document.pointerLockElement === glCanvas) document.exitPointerLock()
        // Dispatch real-time audio BEFORE GPU mesh uploads/rendering so heavy frame spikes never starve the worklet.
        if (frame.audioCues.length) audio?.play(frame.audioCues)
        if (frame.pcm && frame.pcmRate) {
          if (!audio?.playPcm(frame.pcm, frame.pcmRate)) game.recycleBuffers([frame.pcm])
        } else if (frame.pcm) {
          game.recycleBuffers([frame.pcm])
        }
        const wantVisual =
          document.visibilityState !== 'hidden' &&
          Boolean(frame.stepFlags & STEP_RENDER)
        if (frame.netOut?.byteLength && gamePermissions.networking) {
          actTxBytes += frame.netOut.byteLength
          net?.sendOutbox(frame.netOut)
        }
        if (frame.ioOut?.byteLength) hostIo?.handleIoOut(frame.ioOut, frame.freshInput)
        if (wantVisual) {
          if (renderedRafEpoch !== rafEpoch) {
            if (!presentVisualFrame(frame, game)) return
          } else {
            // Already presented a visual frame in this vsync: hold the latest
            // frame until the start of the next rAF so we never overwrite the
            // swapchain texture twice in one vsync or double-spike GPU inFlight.
            if (pendingVisual) {
              if (!discardVisualFrame(pendingVisual.frame, pendingVisual.game)) return
            }
            pendingVisual = { game, frame }
          }
          const gpuBusyAfter = Boolean((renderer as { gpuBusy?: boolean } | undefined)?.gpuBusy)
          // Only overlap the next WASM step mid-vsync when WASM itself ran long
          // enough to risk missing the next refresh; fast (<6 ms) steps stay
          // rAF-aligned for uniform mouse/keyboard sampling and minimal latency.
          const canOverlapNextStep =
            missedRaf &&
            !pendingVisual &&
            !gpuBusyAfter &&
            !paused &&
            !minimized &&
            !anyModalOpen &&
            !quitting &&
            typeof frame.stepMs === 'number' &&
            frame.stepMs >= OVERLAP_STEP_MIN_MS &&
            !(frame.stepFlags & (STEP_QUIT | STEP_OPEN_MULTIPLAYER))
          if (canOverlapNextStep) {
            kickMissedStep?.()
          }
        } else {
          if (!discardVisualFrame(frame, game)) return
        }
        if (!ready) ready = true
        frameCount++
        if (glCanvas) glCanvas.dataset.frames = String(frameCount)
        if (typeof frame.stepMs === 'number') {
          actLastStepMs = frame.stepMs
          if (showActivity && !minimized) {
            actStepSum += frame.stepMs
            actFrames++
          }
        }
        if (showActivity && !minimized) syncActivitySnapshot(performance.now())
        if (frame.stepFlags & STEP_SAVE_DIRTY) scheduleSave()
        if ((frame.stepFlags & STEP_QUIT) && !paused && !minimized && !anyModalOpen && document.hasFocus()) {
          void quitGame(game)
          return
        }
        if (
          (frame.stepFlags & STEP_OPEN_MULTIPLAYER) &&
          bundle.spec.multiplayer &&
          !paused &&
          !minimized &&
          !anyModalOpen &&
          document.hasFocus()
        ) {
          openNetModal()
        }
      },
      stopped(reason: string) {
        if (game === runtime) failure = reason
      },
      slow(phase: SandboxSlowPhase | null) {
        if (game !== runtime) return
        slowPhase = phase
        if (phase === null) {
          slowSnoozed = false
          clearTimeout(slowSnoozeTimer)
          slowSnoozeTimer = undefined
        } else if (!slowSnoozed && document.pointerLockElement) {
          document.exitPointerLock?.()
        }
      },
    })
    return game
  }

  function presentVisualFrame(frame: FramePacket, game: SandboxRuntime): boolean {
    const { w, h } = currentCanvasSize()
    const dpr = minimized ? 1 : Math.min(window.devicePixelRatio || 1, 2)
    try {
      if (minimized || paused || anyModalOpen) {
        ;(renderer as { pauseScale?: () => void } | undefined)?.pauseScale?.()
      }
      let renderFrame = frame
      if (pendingHudOps !== undefined) {
        if (frame.hudUnchanged) {
          renderFrame = { ...frame, hudOps: pendingHudOps, hudUnchanged: false }
        }
        pendingHudOps = undefined
      }
      const recyclable = renderer?.render(renderFrame, w, h, dpr, hudNames)
      if (minimized || paused || anyModalOpen) {
        ;(renderer as { pauseScale?: () => void } | undefined)?.pauseScale?.()
      }
      if (recyclable?.length) game.recycleBuffers(recyclable)
      renderedRafEpoch = rafEpoch
      if (showFps && !minimized) sampleFps(performance.now())
      return true
    } catch (err) {
      if (game === runtime) {
        failure = err instanceof Error ? err.message : 'Renderer failed.'
        game.stop()
      }
      return false
    }
  }

  function discardVisualFrame(frame: FramePacket, game: SandboxRuntime): boolean {
    const { w, h } = currentCanvasSize()
    const dpr = minimized ? 1 : Math.min(window.devicePixelRatio || 1, 2)
    if ((frame.stepFlags & STEP_RENDER) && !frame.hudUnchanged) {
      pendingHudOps = frame.hudOps
    }
    const hiddenRecycle: ArrayBuffer[] = []
    // Still apply mesh/texture ops while skipping a visual render so uploads are never lost or leaked.
    if (renderer && (frame.meshOps.length || frame.texOps.length)) {
      try {
        const rec = renderer.render(
          { ...frame, scene: undefined, draws: undefined, drawsCount: 0, hudOps: [] },
          w,
          h,
          dpr,
          hudNames,
        )
        if (rec.length) hiddenRecycle.push(...rec)
      } catch (err) {
        if (game === runtime) {
          failure = err instanceof Error ? err.message : 'Renderer failed.'
          game.stop()
        }
        return false
      }
    }
    if (frame.draws) hiddenRecycle.push(frame.draws)
    const uBuf = frame.scene?.uniforms?.buffer
    if (uBuf instanceof ArrayBuffer && uBuf.byteLength > 0) hiddenRecycle.push(uBuf)
    if (hiddenRecycle.length) game.recycleBuffers(hiddenRecycle)
    return true
  }

  function clearPendingVisual() {
    const queued = pendingVisual
    if (!queued) return
    pendingVisual = undefined
    discardVisualFrame(queued.frame, queued.game)
  }

  function clearSlowBanner() {
    slowPhase = null
    slowSnoozed = false
    clearTimeout(slowSnoozeTimer)
    slowSnoozeTimer = undefined
  }

  function waitOnSlowGame() {
    slowSnoozed = true
    clearTimeout(slowSnoozeTimer)
    slowSnoozeTimer = setTimeout(() => {
      slowSnoozeTimer = undefined
      if (slowPhase !== null) slowSnoozed = false
    }, 15_000)
  }

  function stopSlowGame() {
    clearSlowBanner()
    quitting = false
    stopRuntime()
    failure = 'Stopped by player.'
  }

  function slowBannerText(phase: SandboxSlowPhase): string {
    if (phase === 'save') return 'Saving is taking a while…'
    if (phase === 'load') return 'Loading save is taking a while…'
    if (phase === 'asset') return 'Loading game files…'
    return 'Game is taking a while…'
  }

  // A rejected restore must leave both the running game and its save slot intact.
  async function restoreSave(
    read: (
      slot: string,
      pubkey?: string,
    ) => Promise<{
      bytes: Uint8Array
      worldTree?: boolean
      cid?: CID
      remoteStore?: Store
      commit: () => Promise<unknown>
    }>,
  ) {
    const previous = runtime
    const role = netRole
    const slot = saveSlotId()
    const pubkey = account?.pubkey
    const prevTreeRoot = worldTreeSession?.getRootCid()
    const prevTreeActive = worldTreeSession?.isActive() ?? false
    const assertCurrent = () => {
      if (cancelled || previous !== runtime || role !== netRole || slot !== saveSlotId() || pubkey !== account?.pubkey)
        throw Error('Game or profile changed during restore.')
    }
    const loaded = await read(slot, pubkey)
    const { bytes, commit } = loaded
    assertCurrent()
    // Validate the candidate save BEFORE mutating the live WorldTreeSession so a
    // rejected restore never clears uncommitted dirty blocks in `deltaStore`.
    const next = createRuntime()
    pendingRestore = next
    let treeMutated = false
    try {
      await next.start(bundle.wasm, currentSeed, role, bytes.byteLength ? bytes : undefined, binaryAssets, bundle.spec.memoryMiB)
      assertCurrent()
      if (loaded.worldTree && loaded.cid && worldTreeSession) {
        await worldTreeSession.attachRoot(loaded.cid, loaded.remoteStore)
        treeMutated = true
      } else if (worldTreeSession) {
        await worldTreeSession.reset()
        treeMutated = true
      }
      assertCurrent()
      await commit()
      assertCurrent()
      clearTimeout(saveTimer)
      saveTimer = undefined
      hostIo?.reset()
      pendingHudOps = undefined
      previous?.stop()
      runtime = next
      wantsPointerLock = false
      ensureRenderLoop?.()
    } catch (err) {
      if (treeMutated && worldTreeSession) {
        if (prevTreeActive && prevTreeRoot) await worldTreeSession.attachRoot(prevTreeRoot)
        else await worldTreeSession.reset()
      }
      throw err
    } finally {
      if (runtime !== next) next.stop()
      pendingRestore = undefined
    }
  }

  function stopRuntime() {
    clearSlowBanner()
    clearPendingVisual()
    missedRaf = false
    missedGpu = false
    pendingRestore?.stop()
    pendingRestore = undefined
    runtime?.stop()
    runtime = undefined
    hostIo?.reset()
    pendingHudOps = undefined
    clearTimeout(saveTimer)
    saveTimer = undefined
  }

  function isSaveRejectionError(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err ?? '')
    return /rejected save|exceeds game capacity|does not support loading saves/i.test(msg)
  }

  function downloadRejectedSave() {
    if (!rejectedSave) return
    const slug = bundle.spec.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')
    const url = URL.createObjectURL(
      new Blob([rejectedSave.bytes as BlobPart], { type: 'application/octet-stream' }),
    )
    const a = document.createElement('a')
    a.href = url
    a.download = `${slug || 'game'}-rejected.iris-save`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  async function startFreshAfterRejectedSave() {
    if (!rejectedSave || recoveringSave) return
    const target = rejectedSave
    recoveringSave = true
    try {
      if (target.isLocal) {
        const saves = await hashtreeSaves.listLocal(target.pubkey)
        const current = saves.find((s) => s.slot === target.slot && !s.root.pinOf)
        if (current) await hashtreeSaves.releaseLocal(current, target.pubkey)
      }
      const role = target.role === ROLE_HOST && !net ? ROLE_SOLO : target.role
      if (target.role === ROLE_HOST && !net) {
        netRole = ROLE_SOLO
        releaseHostLease()
      }
      rejectedSave = undefined
      await bootRuntime(target.seed, role, new Uint8Array(0))
    } catch (err) {
      if (!cancelled) {
        failure = err instanceof Error ? err.message : 'Could not start game.'
      }
    } finally {
      recoveringSave = false
    }
  }

  async function bootRuntime(
    seed: number,
    role: number,
    overrideSave?: Uint8Array,
    onProgress?: (fraction: number) => void,
    overrideRoot?: LoadedSaveRoot,
  ) {
    stopRuntime()
    const next = createRuntime()
    runtime = next
    wantsPointerLock = false
    failure = ''
    rejectedSave = undefined
    currentSeed = seed | 0
    worldTreeSession?.setWritable(role !== ROLE_CLIENT)
    const isLocal = overrideSave === undefined && overrideRoot === undefined && role !== ROLE_CLIENT
    const slot = saveSlotId(role)
    const pubkey = account?.pubkey
    loadedSavePubkey = pubkey
    savedProgressThisBoot = false
    const loaded =
      overrideRoot ??
      (overrideSave !== undefined || role === ROLE_CLIENT
        ? undefined
        : await hashtreeSaves.loadLocalRoot(slot, pubkey))
    if (cancelled || runtime !== next) return
    if (
      !loaded &&
      isLocal &&
      !worldStore &&
      role === ROLE_SOLO &&
      bundle.spec.saveFormat &&
      !datadirNotified &&
      !getDatadirGrant(gameScopeId, undefined, pubkey ?? null)
    ) {
      datadirNotified = true
      void hashtreeSaves
        .listLocal(pubkey)
        .then((saves) => {
          if (cancelled || runtime !== next) return
          const match = findCompatibleSaveSources(saves, ownBaseSaveSlot(), bundle.spec.saveFormat).find(
            (s) => s.formatMatch && !isDatadirSuggestionDismissed(gameScopeId, s.slot, undefined, pubkey ?? null),
          )
          if (match) flash(`Saves from ${match.title} found — open Saves to copy or share.`)
        })
        .catch(() => {})
    }
    if (loaded?.worldTree && worldTreeSession) {
      await worldTreeSession.attachRoot(loaded.cid, loaded.remoteStore)
    } else if (worldTreeSession) {
      await worldTreeSession.reset()
    }
    const save = overrideSave ?? (loaded?.bytes.byteLength ? loaded.bytes : undefined)
    if (cancelled || runtime !== next) return
    onProgress?.(0.25)
    try {
      await next.start(bundle.wasm, currentSeed, role, save, binaryAssets, bundle.spec.memoryMiB)
    } catch (err) {
      if (!cancelled && runtime === next && save && save.byteLength > 0 && isSaveRejectionError(err)) {
        rejectedSave = { bytes: save.slice(), seed: currentSeed, role, slot, pubkey, isLocal }
      }
      throw err
    }
    if (cancelled || runtime !== next) return
    onProgress?.(1)
    ensureRenderLoop?.()
  }

  function bindingsKey(id = gameScopeId) {
    return 'iris-games.sandbox.keys.' + id
  }

  function rebuildKeyMap() {
    const rev: Record<string, string> = {}
    const act: Record<string, string> = {}
    for (const c of bundle.spec.controls) act[c.action] = c.key
    try {
      const raw =
        localStorage.getItem(bindingsKey()) ??
        (gameScopeId !== bundle.gameId ? localStorage.getItem(bindingsKey(bundle.gameId)) : null)
      const saved = JSON.parse(raw || 'null')
      if (saved && typeof saved === 'object') {
        for (const c of bundle.spec.controls) {
          const custom = (saved as Record<string, unknown>)[c.action]
          if (typeof custom === 'string' && (KEY_LO[custom] !== undefined || KEY_HI[custom] !== undefined)) {
            act[c.action] = custom
          }
        }
      }
    } catch {
      /* Storage optional. */
    }
    for (const c of bundle.spec.controls) {
      if (act[c.action] !== c.key) rev[c.key] = ''
    }
    for (const c of bundle.spec.controls) {
      const physical = act[c.action]
      if (physical) rev[physical] = c.key
    }
    actionToKey = act
    keyOverrides = rev
    escapeAlias = readEscapeAlias(
      typeof localStorage !== 'undefined' ? localStorage : undefined,
      gameScopeId,
      bundle.gameId,
    )
  }

  function saveEscapeAlias(code: string) {
    escapeAlias = code
    try {
      localStorage.setItem(escapeAliasStorageKey(gameScopeId), code)
      if (gameScopeId !== bundle.gameId) localStorage.removeItem(escapeAliasStorageKey(bundle.gameId))
    } catch {
      /* Storage optional. */
    }
  }

  function saveKeyBindings(next: Record<string, string>) {
    try {
      localStorage.setItem(bindingsKey(), JSON.stringify(next))
      if (gameScopeId !== bundle.gameId) localStorage.removeItem(bindingsKey(bundle.gameId))
    } catch {
      /* Storage optional. */
    }
    rebuildKeyMap()
  }

  function onMouseSensitivityInput(e: Event) {
    const target = e.currentTarget as HTMLInputElement
    setMouseSensitivity(Number(target.value))
  }

  function resetMouseSensitivity() {
    setMouseSensitivity(DEFAULT_MOUSE_SENSITIVITY)
  }

  function resetKeyBindings() {
    try {
      localStorage.removeItem(bindingsKey())
      localStorage.removeItem(escapeAliasStorageKey(gameScopeId))
      if (gameScopeId !== bundle.gameId) {
        localStorage.removeItem(bindingsKey(bundle.gameId))
        localStorage.removeItem(escapeAliasStorageKey(bundle.gameId))
      }
    } catch {
      /* Storage optional. */
    }
    rebindingAction = ''
    rebuildKeyMap()
  }

  function sendGameEscape() {
    if (controlsModalOpen) closeControlsModal()
    if (netModalOpen) closeNetModal()
    if (savesModalOpen) closeSavesModal()
    if (paused) pause(false)
    audio?.unlock()
    const bit = 1 << KEY_LO.Escape
    if (!(keysLo & bit)) pressedLo |= bit
    keysLo |= bit
    escapePulseFrames = 2
  }

  function openControlsModal() {
    controlsModalOpen = true
    rebindingAction = ''
    pause(true)
    controlsDialog?.showModal()
  }

  function closeControlsModal() {
    controlsModalOpen = false
    rebindingAction = ''
    controlsDialog?.close()
    pause(false)
  }

  function toggleControlsModal() {
    if (controlsModalOpen) {
      closeControlsModal()
    } else if (
      !anyModalOpen &&
      !failure &&
      !showSessionIssue &&
      !social?.isOpen() &&
      !liveRef?.isOpen() &&
      !profileRef?.isOpen()
    ) {
      openControlsModal()
    }
  }

  function setKey(code: string, down: boolean) {
    const mapped = resolvePhysicalKey(code, keyOverrides, escapeAlias)
    if (mapped === 'Escape') {
      const bit = 1 << KEY_LO.Escape
      if (down) {
        heldEscapeCodes.add(code)
        if (!(keysLo & bit)) pressedLo |= bit
        keysLo |= bit
      } else {
        heldEscapeCodes.delete(code)
        if (heldEscapeCodes.size === 0 && escapePulseFrames === 0) {
          keysLo &= ~bit
        }
      }
      return true
    }
    const lo = KEY_LO[mapped]
    if (lo !== undefined) {
      if (down) {
        if (!(keysLo & (1 << lo))) pressedLo |= 1 << lo
        keysLo |= 1 << lo
      } else {
        keysLo &= ~(1 << lo)
      }
      return true
    }
    const hi = KEY_HI[mapped]
    if (hi !== undefined) {
      if (down) {
        if (!(keysHi & (1 << hi))) pressedHi |= 1 << hi
        keysHi |= 1 << hi
      } else {
        keysHi &= ~(1 << hi)
      }
      return true
    }
    return false
  }

  let shiftTellsMask = 0
  let shiftDownAt = -Infinity
  function shiftChannelBit(e: KeyboardEvent | MouseEvent) {
    if ('code' in e) return 0
    return 1 << ((e.type === 'mousedown' ? 2 : 0) + (pointerLocked ? 1 : 0))
  }

  function reconcileModifiers(e: KeyboardEvent | MouseEvent) {
    const code = 'code' in e ? e.code : ''
    if (!isModifierRemapped(keyOverrides, 'ShiftLeft', 'ShiftRight')) {
      const bit = 1 << KEY_LO.ShiftLeft
      const ch = shiftChannelBit(e)
      const next = followShift((keysLo & bit) !== 0, (shiftTellsMask & ch) !== 0, e, shiftDownAt)
      if (next.mouseTells && ch) shiftTellsMask |= ch
      if (next.held) {
        if (!(keysLo & bit) && e.type !== 'keyup') pressedLo |= bit
        keysLo |= bit
        if (e.shiftKey && typeof e.timeStamp === 'number') {
          shiftDownAt = Math.max(shiftDownAt, e.timeStamp)
        }
      } else {
        keysLo &= ~bit
        if (code === 'ShiftLeft' || code === 'ShiftRight' || e.type !== 'mousemove') {
          shiftDownAt = -Infinity
        }
      }
    }
    if (
      !e.ctrlKey &&
      code !== 'ControlLeft' &&
      code !== 'ControlRight' &&
      !isModifierRemapped(keyOverrides, 'ControlLeft', 'ControlRight')
    ) {
      keysLo &= ~(1 << KEY_LO.ControlLeft)
    }
  }

  function onKeyDown(e: KeyboardEvent) {
    if (minimized || pickResolve || uploadResolve) return
    voiceEngine?.unlock()
    if (e.code === 'CapsLock') {
      if (e.repeat) return
      capsLockOn = e.getModifierState('CapsLock')
    }
    // Games never receive F1, but a player may have chosen it as the Esc alias.
    if (e.code === 'F1' && escapeAlias !== 'F1' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault()
      if (!e.repeat) toggleControlsModal()
      return
    }
    if (controlsModalOpen && rebindingAction) {
      e.preventDefault()
      if (e.code === 'Escape') {
        rebindingAction = ''
        return
      }
      if (rebindingAction === ESCAPE_ALIAS_ACTION) {
        if (e.code === 'Backspace' || e.code === 'Delete') {
          rebindingAction = ''
          saveEscapeAlias('')
          return
        }
        if (isAllowedEscapeAlias(e.code)) {
          rebindingAction = ''
          saveEscapeAlias(e.code)
        }
        return
      }
      if (KEY_LO[e.code] !== undefined || KEY_HI[e.code] !== undefined) {
        const next = { ...actionToKey, [rebindingAction]: e.code }
        // Swap occupied keys so neither action silently becomes unreachable.
        for (const [action, key] of Object.entries(actionToKey)) {
          if (action !== rebindingAction && key === e.code) next[action] = actionToKey[rebindingAction]
        }
        rebindingAction = ''
        saveKeyBindings(next)
      }
      return
    }
    if (e.shiftKey && e.code === 'Tab' && !e.repeat && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault()
      toggleOverlayFocus()
      return
    }
    if (
      e.code === 'KeyV' &&
      !e.repeat &&
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.metaKey &&
      !wantsTextInput &&
      ($mediaIndicator.micActive || (inMultiplayer && voiceSpeakSetting)) &&
      micMode === 'ptt' &&
      !keyOverrides.KeyV &&
      escapeAlias !== e.code &&
      !(e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable], [role="textbox"]'))
    ) {
      e.preventDefault()
      activateSessionPttOnDemand()
      setPttHeld(true)
      return
    }
    if (overlayFocused && !anyModalOpen) {
      if (e.repeat && (e.key === 'Enter' || e.code === 'Space')) {
        e.preventDefault()
        return
      }
      // Shift+Tab is the game shortcut. Keep forward Tab inside the overlay,
      // including after a request button disappears on acceptance.
      if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const items = barEl.querySelectorAll<HTMLElement>('button:enabled, a[href], input:enabled')
        const last = Array.from(items).filter((el) => !el.closest('dialog')).at(-1)
        if (!barEl.contains(document.activeElement) || document.activeElement === last) {
          e.preventDefault()
          items[0]?.focus()
        }
        return
      }
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault()
        if (confirmQuit) {
          confirmQuit = false
          return
        }
        closeOverlay(true)
        return
      }
      if (!e.repeat && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          const actions = Array.from(barEl.querySelectorAll<HTMLElement>('.overlay-actions :is(button:enabled, a[href])'))
          const i = actions.indexOf(document.activeElement as HTMLElement)
          if (i >= 0) {
            e.preventDefault()
            actions[(i + (e.key === 'ArrowDown' ? 1 : -1) + actions.length) % actions.length].focus()
          }
          return
        }
        if (e.code === 'KeyC') {
          e.preventDefault()
          openControlsModal()
          return
        }
        if (e.code === 'KeyT' && bundle.spec.multiplayer) {
          e.preventDefault()
          social.show('chat')
          return
        }
        if (e.code === 'KeyP') {
          e.preventDefault()
          social.show('friends')
          return
        }
        if (e.code === 'KeyJ') {
          e.preventDefault()
          social.show('invite')
          return
        }
      }
      return
    }
    if (paused || netModalOpen || controlsModalOpen || savesModalOpen || showSessionIssue) return
    const isImeTarget = imeInput !== undefined && e.target === imeInput
    if (!isImeTarget && (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) return
    if (wantsTextInput) {
      if (e.code === 'Backspace') {
        textInputFlags |= 1
        e.preventDefault()
        return
      }
      if (e.code === 'Enter' || e.code === 'NumpadEnter') {
        textInputFlags |= 2
        e.preventDefault()
        return
      }
      if (e.code === 'Escape') {
        textInputFlags |= 4
        e.preventDefault()
        return
      }
      if (!isImeTarget && !textComposing && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        textInputQueue += e.key
        e.preventDefault()
        return
      }
      if (e.ctrlKey || e.metaKey) return
      if (isImeTarget) return
    } else if (
      !e.repeat &&
      !isImeTarget &&
      !textComposing &&
      e.key.length === 1 &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey
    ) {
      if (sawClickBeforeStep) {
        pendingClickText += e.key
      } else if (awaitingTextTransition) {
        pendingTextQueue += e.key
      }
    }
    // Leave game bindings and text input in pointer-lock games' menus alone.
    if (
      bundle.spec.multiplayer &&
      e.code === 'KeyT' && !e.shiftKey && ready && canShortcut(e) &&
      !keyOverrides.KeyT && escapeAlias !== e.code && (!bundle.spec.pointerLock || wantsPointerLock)
    ) {
      e.preventDefault()
      social.show('chat')
      return
    }
    reconcileModifiers(e)
    audio?.unlock()
    if (voiceEngine) voiceEngine.unlock()
    else if (inMultiplayer && voiceListen && !voiceEngineLoading) {
      void ensureSessionVoice().then((e) => e?.unlock())
    }
    if (setKey(e.code, true)) {
      if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') {
        shiftDownAt = Math.max(shiftDownAt, e.timeStamp)
      }
      // Some keyboards send only one event per toggle. Let the game see
      // that press for one step even if Caps Lock is bound to another action.
      if (e.code === 'CapsLock') releaseCapsLock = true
      if (
        e.code === 'Escape' ||
        e.code === 'Space' ||
        e.code === 'Tab' ||
        e.code.startsWith('Arrow') ||
        (escapeAlias && e.code === escapeAlias)
      ) {
        e.preventDefault()
      }
    }
  }

  function onPaste(e: ClipboardEvent) {
    if (minimized || paused || anyModalOpen || pickResolve || uploadResolve || !wantsTextInput) return
    const isImeTarget = imeInput !== undefined && e.target === imeInput
    if (!isImeTarget && (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) return
    const raw = e.clipboardData?.getData('text')
    if (!raw) return
    const clean = raw.replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim()
    if (!clean) return
    const avail = Math.max(0, 512 - textInputQueue.length)
    if (avail > 0) textInputQueue += clean.slice(0, avail)
    e.preventDefault()
  }

  function onKeyUp(e: KeyboardEvent) {
    if (e.code === 'KeyV') setPttHeld(false)
    if (minimized) return
    // macOS may send only keyup when switching Caps Lock off. A normal
    // down/up pair reports the same modifier state and counts just once.
    if (e.code === 'CapsLock' && e.getModifierState('CapsLock') !== capsLockOn) {
      onKeyDown(e)
      return
    }
    setKey(e.code, false)
    reconcileModifiers(e)
  }

  function onMouseDown(e: MouseEvent) {
    if (paused || minimized || netModalOpen || showSessionIssue) return
    reconcileModifiers(e)
    audio?.unlock()
    if (voiceEngine) voiceEngine.unlock()
    else if (inMultiplayer && voiceListen && !voiceEngineLoading) {
      void ensureSessionVoice().then((e) => e?.unlock())
    }
    const bit = e.button === 0 ? 1 : e.button === 2 ? 2 : e.button === 1 ? 4 : 0
    if (!pointerLocked) {
      const rect = glCanvas.getBoundingClientRect()
      mouseX = e.clientX - rect.left
      mouseY = e.clientY - rect.top
    }
    if (
      wantsPointerLock && !pointerLocked && e.button === 0 && !touchMode &&
      typeof glCanvas.requestPointerLock === 'function'
    ) {
      // Capture is asynchronous. Neither the press nor its held state belongs to the game.
      requestRawPointerLock(glCanvas)
      return
    }
    if (bit) {
      mouseHeld |= bit
      mousePressed |= bit << 8
      if (bit === 1 && !wantsTextInput) {
        pendingClickText = ''
        sawClickBeforeStep = true
      }
    }
  }

  let canvasRect: DOMRect | null = null
  function getCanvasRect(): DOMRect {
    return (canvasRect ??= glCanvas.getBoundingClientRect())
  }

  function onMouseUp(e: MouseEvent) {
    const bit = e.button === 0 ? 1 : e.button === 2 ? 2 : e.button === 1 ? 4 : 0
    mouseHeld &= ~bit
  }

  function onPointerRawUpdate(e: PointerEvent) {
    if (!pointerLocked || paused || minimized || netModalOpen || showSessionIssue) return
    const { dx, dy } = extractRawPointerDelta(e)
    if (dx === 0 && dy === 0) return
    pointerRawActive = true
    mouseDx += dx
    mouseDy += dy
  }

  function onMouseMove(e: MouseEvent) {
    if (paused || minimized || netModalOpen || showSessionIssue) return
    reconcileModifiers(e)
    if (!pointerLocked) {
      const rect = getCanvasRect()
      mouseX = e.clientX - rect.left
      mouseY = e.clientY - rect.top
    }
    if (pointerLocked) {
      if (!pointerRawActive) {
        mouseDx += e.movementX
        mouseDy += e.movementY
      }
    } else if (mouseHeld & 1) {
      mouseDx += e.movementX
      mouseDy += e.movementY
    }
  }

  function onWheel(e: WheelEvent) {
    if (paused || minimized || netModalOpen || showSessionIssue) return
    wheelY += Math.sign(e.deltaY)
  }

  function onPointerLockChange() {
    const wasLocked = pointerLocked
    pointerLocked = document.pointerLockElement === glCanvas
    pointerRawActive = false
    if (pointerLocked && noticeText === pointerUnlockHint({ escapeAlias, keyboardLockSupported })) {
      clearTimeout(noticeTimer)
      noticeText = ''
    }
    if (
      wasLocked &&
      wantsPointerLock &&
      !pointerLocked &&
      !pointerLockHintShown &&
      !paused &&
      !netModalOpen &&
      !controlsModalOpen &&
      !savesModalOpen
    ) {
      pointerLockHintShown = true
      flash(pointerUnlockHint({ escapeAlias, keyboardLockSupported }))
    }
  }

  // Touch handlers
  function onStickStart(e: TouchEvent) {
    e.preventDefault()
    audio?.unlock()
    const t = e.changedTouches[0]
    if (!t || moveTouchId !== -1) return
    moveTouchId = t.identifier
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    moveOriginX = rect.left + rect.width / 2
    moveOriginY = rect.top + rect.height / 2
    updateStick(t.clientX, t.clientY)
  }

  function onStickMove(e: TouchEvent) {
    e.preventDefault()
    for (const t of Array.from(e.changedTouches)) {
      if (t.identifier === moveTouchId) updateStick(t.clientX, t.clientY)
    }
  }

  function onStickEnd(e: TouchEvent) {
    for (const t of Array.from(e.changedTouches)) {
      if (t.identifier === moveTouchId) {
        moveTouchId = -1
        touchMoveX = touchMoveY = touchStickX = touchStickY = 0
      }
    }
  }

  function updateStick(cx: number, cy: number) {
    const maxR = 44
    const dx = cx - moveOriginX
    const dy = cy - moveOriginY
    const d = Math.hypot(dx, dy)
    const clamped = d > maxR ? maxR / d : 1
    touchStickX = dx * clamped
    touchStickY = dy * clamped
    touchMoveX = touchStickX / maxR
    touchMoveY = -touchStickY / maxR
  }

  $: directPointerTouch = !bundle.spec.pointerLock && bundle.spec.touchControls === 'none'

  function clearRtsTouch() {
    clearTimeout(rtsLongTimer)
    rtsLongTimer = undefined
    if (rtsPanBtn) {
      mouseHeld &= ~rtsPanBtn
      rtsPanBtn = 0
    }
    rtsTouchId = -1
    rtsMoved = false
    rtsRmbFired = false
  }

  function canvasGesture(e: TouchEvent) {
    // Suppress the synthetic mouse click after a tap, including canceled
    // taps. The canvas already uses touch-action: none for pan and zoom.
    if (e.type === 'touchend' && e.cancelable) e.preventDefault()
    if (paused || netModalOpen) return
    const result = gestures.update(e.type, e.targetTouches)
    if (!result) return
    if (result.wheel !== undefined) {
      wheelY += result.wheel
      return
    }
    const point = result.tap ?? result.drag
    const rect = getCanvasRect()
    mouseX = point.clientX - rect.left
    mouseY = point.clientY - rect.top
    if (result.tap) {
      mousePressed |= 1 << 8
      mouseHeld |= 1
      rtsTapRelease = true
    } else {
      mouseDx += result.dx
      mouseDy += result.dy
      gestureDrag = true
    }
  }

  // Report every canvas touch to the game and interpret none of them.
  function canvasPoints(e: TouchEvent) {
    const ending = e.type === 'touchend' || e.type === 'touchcancel'
    // Suppress the synthetic mouse click that follows a tap.
    if (ending && e.cancelable) e.preventDefault()
    if (!ending && (paused || netModalOpen)) return
    const rect = getCanvasRect()
    for (const t of Array.from(e.changedTouches)) {
      let point = pointTouches.get(t.identifier)
      // A finger already down when the game took over joins on its next move.
      if (!point && !ending && pointTouches.size < TOUCH_MAX) {
        let id = 0
        const used = new Set(Array.from(pointTouches.values(), (p) => p.id))
        while (used.has(id)) id++
        point = { id, flags: TOUCH_BEGAN, x: 0, y: 0 }
        pointTouches.set(t.identifier, point)
      }
      if (!point) continue
      point.x = t.clientX - rect.left
      point.y = t.clientY - rect.top
      if (ending) point.flags |= TOUCH_ENDED
    }
  }

  // Each touch is reported at least once, with its start and end marked.
  function takeTouches(blocked: boolean): number[] {
    const out: number[] = []
    for (const [key, p] of pointTouches) {
      out.push(p.id, blocked ? p.flags | TOUCH_ENDED : p.flags, p.x, p.y)
      if (blocked || p.flags & TOUCH_ENDED) pointTouches.delete(key)
      else p.flags = 0
    }
    return out
  }

  function onCanvasTouchStart(e: TouchEvent) {
    audio?.unlock()
    if (pointsMode) return canvasPoints(e)
    if (gestureMode) return canvasGesture(e)
    if (directPointerTouch) {
      if (paused || netModalOpen) return
      e.preventDefault()
      const rect = getCanvasRect()
      // 2-finger tap issues RMB order at the primary finger location
      if (e.touches.length >= 2 && rtsTouchId !== -1 && !rtsMoved && !rtsRmbFired) {
        clearTimeout(rtsLongTimer)
        rtsRmbFired = true
        mousePressed |= 2 << 8
        return
      }
      const t = e.changedTouches[0]
      if (!t || rtsTouchId !== -1) return
      rtsTouchId = t.identifier
      mouseX = t.clientX - rect.left
      mouseY = t.clientY - rect.top
      rtsStartX = mouseX
      rtsStartY = mouseY
      rtsMoved = false
      rtsRmbFired = false
      rtsPanBtn = 0
      const sidebarW = rect.width < 780 ? 176 : 216
      const inSidebar = mouseX >= rect.width - sidebarW
      if (!inSidebar) {
        clearTimeout(rtsLongTimer)
        rtsLongTimer = setTimeout(() => {
          if (rtsTouchId !== -1 && !rtsMoved && !rtsRmbFired) {
            rtsRmbFired = true
            mousePressed |= 2 << 8
          }
        }, 320)
      }
      return
    }
    for (const t of Array.from(e.changedTouches)) {
      if (lookTouchId === -1) {
        lookTouchId = t.identifier
        lookLastX = t.clientX
        lookLastY = t.clientY
      }
    }
  }

  function onCanvasTouchMove(e: TouchEvent) {
    if (pointsMode) return canvasPoints(e)
    if (gestureMode) return canvasGesture(e)
    if (paused || netModalOpen) return
    if (directPointerTouch) {
      e.preventDefault()
      const rect = getCanvasRect()
      for (const t of Array.from(e.changedTouches)) {
        if (t.identifier === rtsTouchId) {
          mouseX = t.clientX - rect.left
          mouseY = t.clientY - rect.top
          if (!rtsMoved && Math.hypot(mouseX - rtsStartX, mouseY - rtsStartY) > 12) {
            rtsMoved = true
            clearTimeout(rtsLongTimer)
            const sidebarW = rect.width < 780 ? 176 : 216
            rtsPanBtn = rtsStartX >= rect.width - sidebarW ? 1 : 4
            mouseHeld |= rtsPanBtn
            if (rtsPanBtn === 1) mousePressed |= 1 << 8
          }
        }
      }
      return
    }
    for (const t of Array.from(e.changedTouches)) {
      if (t.identifier === lookTouchId) {
        mouseDx += (t.clientX - lookLastX) * 1.8
        mouseDy += (t.clientY - lookLastY) * 1.8
        lookLastX = t.clientX
        lookLastY = t.clientY
      }
    }
  }

  function onCanvasTouchEnd(e: TouchEvent) {
    if (pointsMode) return canvasPoints(e)
    if (gestureMode) return canvasGesture(e)
    if (directPointerTouch) {
      for (const t of Array.from(e.changedTouches)) {
        if (t.identifier === rtsTouchId) {
          const wasTap = !rtsMoved && !rtsRmbFired
          clearRtsTouch()
          if (wasTap && !paused && !netModalOpen) {
            mouseHeld |= 1
            mousePressed |= 1 << 8
            rtsTapRelease = true
          }
        }
      }
      return
    }
    for (const t of Array.from(e.changedTouches)) {
      if (t.identifier === lookTouchId) lookTouchId = -1
    }
  }

  $: isShooterTouch = bundle.spec.controls.some((c) => /fire|shoot|weapon/i.test(c.action))
  $: shooterTouch = resolveShooterTouchButtons(bundle.spec.controls)

  function touchAction(action: 'jump' | 'mine' | 'place' | 'bag' | 'next' | 'maps' | 'scores', down: boolean) {
    audio?.unlock()
    if (!down) touchHeld.delete(action)
    else if (action !== 'next') touchHeld.add(action)
    if (action === 'jump') setKey(isShooterTouch ? shooterTouch.secondaryKey : 'Space', down)
    else if (action === 'bag') setKey('KeyE', down)
    else if (action === 'maps') setKey('KeyM', down)
    else if (action === 'scores') setKey('Tab', down)
    else if (action === 'next' && down) wheelY += 1
    else if (action === 'mine') {
      if (down) {
        mouseHeld |= 1
        mousePressed |= 1 << 8
      } else mouseHeld &= ~1
    } else if (action === 'place') {
      if (down) {
        mouseHeld |= 2
        mousePressed |= 2 << 8
      } else mouseHeld &= ~2
    }
  }

  onMount(() => {
    rebuildKeyMap()
    fullscreenSupported = supportsFullscreen()
    keyboardLockSupported = supportsKeyboardLock()
    fullscreen = Boolean(document.fullscreenElement)
    touchMode =
      bundle.spec.touchControls !== 'none' &&
      (window.matchMedia('(pointer: coarse)').matches || 'ontouchstart' in window)
    gamepadConnected = gamepad.probe()

    let canvasResizeObserver: ResizeObserver | undefined
    const syncCanvasSize = () => {
      canvasW = glCanvas?.clientWidth || 0
      canvasH = glCanvas?.clientHeight || 0
      canvasRect = glCanvas ? glCanvas.getBoundingClientRect() : null
    }
    const invalidateCanvasRect = () => {
      canvasRect = null
    }
    syncCanvasSize()
    if (typeof ResizeObserver !== 'undefined' && glCanvas) {
      canvasResizeObserver = new ResizeObserver(syncCanvasSize)
      canvasResizeObserver.observe(glCanvas)
    }

    try {
      audio = new SandboxAudio((buf) => runtime?.recycleBuffers([buf]))
    } catch (err) {
      canvasResizeObserver?.disconnect()
      failure = err instanceof Error ? err.message : 'Renderer failed to initialize.'
      return
    }

    let startTime = performance.now()
    let gpuSlowTimer: ReturnType<typeof setTimeout> | undefined

    void (async () => {
      let renderReady = false
      let startupDone = false
      let networkLoading = false
      const layout = gameShaders(bundle.wasm)
      const shaders = 'gpu' in navigator && layout
      const assetCount = bundle.spec.assets.length
      binaryAssets = []
      const imageAssets: Array<{ slot: number; bytes: Uint8Array; mime: string }> = []
      let eagerBytes = bundle.wasm.byteLength
      for (let i = 0; i < assetCount; i++) {
        const path = bundle.spec.assets[i]
        const bytes = bundle.assets.get(path)
        if (!bytes) continue
        if (bytes instanceof Blob) {
          eagerBytes += bytes.size
          binaryAssets.push({ slot: i + 1, bytes })
        } else {
          eagerBytes += bytes.byteLength
          const mime = path.endsWith('.webp') ? 'image/webp' : 'image/png'
          imageAssets.push({ slot: i + 1, bytes, mime })
        }
      }

      const startup = {
        hasGpuShaders: Boolean(shaders),
        shaderBytes: shaders ? shaders.world.length + shaders.lens.length : 0,
        assetCount,
        gpu: shaders ? 0 : 1,
        gpuDone: 0,
        gpuTotal: 0,
        gpuSlow: false,
        assets: assetCount > 0 ? binaryAssets.length / assetCount : 1,
        boot: 0,
        bootLabel: 'Generating world…',
        percent: 5,
      }
      const syncStartupProgress = () => {
        if (cancelled || ready || startupDone || networkLoading) return
        const next = computeStartupProgress({
          hasGpuShaders: startup.hasGpuShaders,
          shaderBytes: startup.shaderBytes,
          assetCount: startup.assetCount,
          gpu: startup.gpu,
          gpuDone: startup.gpuDone,
          gpuTotal: startup.gpuTotal,
          gpuSlow: startup.gpuSlow,
          assets: startup.assets,
          boot: startup.boot,
          bootLabel: startup.bootLabel,
          previousPercent: startup.percent,
        })
        startup.percent = next.percent
        loadLabel = next.label
        loadPercent = next.percent
        loadActive = Boolean(startup.hasGpuShaders && startup.gpu < 1 && startup.gpuSlow)
      }

      try {
        hostIo?.dispose()
        publicWorldHub?.dispose()
        worldTreeSession = new WorldTreeSession(hashtreeSaves.local, {
          onDirty: () => scheduleSave(),
        })
        publicWorldHub = new PublicWorldHub({
          namespace: publicWorldNamespace(gameScopeId, bundle.spec.saveFormat),
          localStore: hashtreeSaves.local,
          worldTree: worldTreeSession,
          getOwnPubkey: () => account?.pubkey,
          ensureDeviceSession: async () => {
            try {
              return (await ensureBrowserDeviceKey()).device
            } catch (err) {
              throw new WorldTreeError(
                'denied',
                err instanceof Error ? err.message : 'Sign in to publish your world.',
              )
            }
          },
        })
        hostIo = new SandboxHostIo({
          gameId: gameScopeId,
          eagerAssetCount: assetCount,
          eagerBytes,
          lazyAssetPaths: bundle.spec.lazyAssets ?? [],
          lazyAssets: bundle.lazyAssets,
          getPermissions: permissionsNow,
          pickModel,
          uploadFile,
          worldTree: worldTreeSession,
          publicWorlds: publicWorldHub,
          nostrProfiles: keys => snapshot?.viewer === effectiveViewer ? snapshot.profiles.read(keys) : undefined,
          socialGraph: async (legacy, start) => {
            const viewer = effectiveViewer
            if (legacy && legacySnapshot) return legacySnapshot
            // Pin one graph across pages, even if a newer graph arrives mid-read.
            if (!legacy && snapshot?.viewer === viewer && (!start || snapshot.version === $publisherDirectory.graphVersion))
              return snapshot.bytes
            if (!start) return
            const [{ socialSnapshot, legacySocialSnapshot }, graph, { NostrProfiles }] =
              await Promise.all([import('./social-snapshot'), ensureGraph(), import('./nostr-profiles')])
            if (!graph || viewer !== effectiveViewer || !permissionsNow().socialGraph) return
            const label = (pk: string) => publisherLabel(pk, $publisherDirectory.profiles.get(pk))
            if (legacy) return legacySnapshot = legacySocialSnapshot(graph, viewer, label)
            snapshot?.profiles.close()
            let members = new Set<string>()
            const bytes = socialSnapshot(graph, viewer, label, keys => { members = keys })
            snapshot = bytes && {
              viewer, version: $publisherDirectory.graphVersion, bytes,
              profiles: new NostrProfiles(members, key => $publisherDirectory.profiles.get(key),
                (keys, signal) => fetchPublisherContext(keys, signal, { includeViewerLists: false })),
            }
            return bytes
          },
          requestPermission: (kind) => requestGamePermission(kind),
          deliverAsset: async (slot, bytes, path) => {
            if (path && (path.endsWith('.png') || path.endsWith('.webp'))) {
              if (!renderer || slot < 1 || slot >= MAX_TEXTURES) return false
              try {
                const mime = path.endsWith('.webp') ? 'image/webp' : 'image/png'
                await renderer.loadAssetTexture(slot, bytes, mime)
                return true
              } catch {
                return false
              }
            }
            const target = runtime
            if (!target) return false
            return target.deliverAsset(slot, bytes)
          },
          externalRead: (hash, limit, signal) => remoteBlock(hash, limit, signal),
          onStatsChange: (s) => {
            extraUsedBytes = s.extraUsedBytes
            extraQuotaBytes = s.extraQuotaBytes
            syncActivitySnapshot(performance.now(), true)
          },
        })
        syncActivitySnapshot(performance.now(), true)

        const playMeta = resolveGameMetaFromSearch(
          location.search,
          {
            name: bundle.spec.title,
            mode: bundle.spec.multiplayer ? 'Multiplayer' : undefined,
            description: bundle.spec.objective,
          },
          location.hash,
          location.pathname,
        )
        if (playMeta) {
          gameDetails = {
            author: playMeta.author,
            packageName: playMeta.key.slice(playMeta.author.length + 1),
            name: playMeta.name,
          }
          playSession = startPlaySession(playMeta, {
            viewer: () => account?.pubkey ?? readSavedViewer(),
            paused: true,
          })
        }

        let lastTime = performance.now() - 1000 / 60
        const inputPacket: InputPacket = {
          width: 0,
          height: 0,
          dpr: 1,
          flags: 0,
          keysLo: 0,
          keysHi: 0,
          keysPressedLo: 0,
          keysPressedHi: 0,
          mouseDx: 0,
          mouseDy: 0,
          mouseX: 0,
          mouseY: 0,
          wheelY: 0,
          mouseButtons: 0,
          touchMoveX: 0,
          touchMoveY: 0,
          netRole: ROLE_SOLO,
          netPeerId: 0,
          netPeerCount: 0,
          netConnected: 0,
          timeMs: 0,
        }
        const stepOnce = (now: number, audioOnly = false) => {
          if (cancelled || !runtime || !renderReady || failure) return
          if (freezeGame) {
            suspendedAt ??= now
            return
          }
          if (suspendedAt !== undefined) {
            startTime += now - suspendedAt
            suspendedAt = undefined
            lastTime = now - 1000 / 60
          }
          // A docked solo preview stays animated at about 20 fps. Keep the
          // normal cadence for broadcasts, multiplayer and foreground input.
          const preview = minimized && !streaming && netRole === ROLE_SOLO && !net
          const hidden = document.visibilityState === 'hidden'
          const gpuBusy =
            !hidden && Boolean((renderer as { gpuBusy?: boolean } | undefined)?.gpuBusy)
          // Prioritize audio continuity over visual frame rate: when the GPU is backpressured
          // (or rAF fell behind), still tick the WASM worker with INPUT_SKIP_RENDER so PCM
          // synthesis never starves while visuals catch up.
          const skipVisual = audioOnly || hidden || gpuBusy
          const cadenceOk = skipVisual
            ? hidden || now - lastTime >= (audioOnly ? (preview ? 56 : 16) : GPU_BUSY_AUDIO_CADENCE_MS)
            : !preview || now - lastTime >= 49
          if (gpuBusy && !audioOnly && !hidden && !quitting) {
            missedGpu = true
          }
          if (!runtime.busy && !quitting && cadenceOk) {
            // Never queue more than one visual frame ahead of vsync presentation.
            if (!skipVisual && pendingVisual) return
            // Match the worker's 160 ms ceiling (inside Planet B's 185 ms PCM buffer) so even
            // long main-thread/GPU hitches refill the AudioWorklet without dropping audio time.
            const dt = Math.min(160, Math.max(1, now - lastTime))
            lastTime = now
            const { w, h } = currentCanvasSize()
            const dpr = minimized ? 1 : Math.min(window.devicePixelRatio || 1, 2)
            let blocked = paused || minimized || netModalOpen || showSessionIssue
            let padActive = false
            if (!blocked && gamepad.active && document.visibilityState !== 'hidden') {
              padActive = gamepad.poll(dt)
              if (!gamepad.active) gamepadConnected = false
              if (padActive && gamepad.menuPressed) {
                toggleOverlayFocus()
                blocked = true
              } else if (padActive && (gamepad.keysPressedLo || gamepad.mousePressed)) {
                audio?.unlock()
                if (voiceEngine) voiceEngine.unlock()
                else if (inMultiplayer && voiceListen && !voiceEngineLoading) {
                  void ensureSessionVoice().then((e) => e?.unlock())
                }
              }
            }
            const usePad = padActive && !blocked
            const lookScale = bundle.spec.pointerLock ? mouseSensitivity : 1
            const outTouchX = blocked ? 0 : moveTouchId !== -1 ? touchMoveX : usePad ? gamepad.moveX : touchMoveX
            const outTouchY = blocked ? 0 : moveTouchId !== -1 ? touchMoveY : usePad ? gamepad.moveY : touchMoveY
            inputPacket.width = Math.round(w)
            inputPacket.height = Math.round(h)
            inputPacket.dpr = dpr
            inputPacket.flags =
              (pointerLocked ? 1 : 0) |
              (touchMode ? 2 : 0) |
              (!blocked ? 4 : 0) |
              (bundle.spec.multiplayer ? INPUT_MULTIPLAYER_MENU : 0) |
              (onQuit && !blocked ? INPUT_QUIT : 0) |
              INPUT_PICK_MODEL |
              INPUT_PICK_RIG |
              INPUT_MANY_REQUESTS |
              INPUT_HUD_PEER_TOKENS |
              INPUT_TEX_INDEXED |
              (renderer?.gpuInputFlags ?? 0) |
              INPUT_HUD_CLIP |
              INPUT_TEXT_INPUT |
              INPUT_UPLOAD_FILE |
              (worldTreeSession ? INPUT_WORLD_TREE : 0) |
              (publicWorldHub ? INPUT_PUBLIC_WORLDS : 0) |
              (skipVisual ? INPUT_SKIP_RENDER : 0)
            const mode = inputPacket.flags & INPUT_RENDERER_MASK
            const issue = renderer?.webgpuIssue ?? ''
            if (mode !== graphicsMode) graphicsMode = mode
            if (issue !== webgpuIssue) webgpuIssue = issue
            inputPacket.keysLo = blocked ? 0 : (keysLo | (usePad ? gamepad.keysLo : 0)) >>> 0
            inputPacket.keysHi = blocked ? 0 : keysHi
            inputPacket.keysPressedLo = blocked ? 0 : (pressedLo | (usePad ? gamepad.keysPressedLo : 0)) >>> 0
            inputPacket.keysPressedHi = blocked ? 0 : pressedHi
            inputPacket.mouseDx = blocked ? 0 : mouseDx * lookScale + (usePad ? gamepad.lookDx : 0)
            inputPacket.mouseDy = blocked ? 0 : mouseDy * lookScale + (usePad ? gamepad.lookDy : 0)
            inputPacket.mouseX = mouseX
            inputPacket.mouseY = mouseY
            inputPacket.wheelY = blocked ? 0 : wheelY
            inputPacket.mouseButtons = blocked
              ? 0
              : (mouseHeld | mousePressed | (gestureDrag ? 1 : 0) | (usePad ? gamepad.mouseHeld | gamepad.mousePressed : 0)) >>> 0
            inputPacket.touchMoveX = outTouchX
            inputPacket.touchMoveY = outTouchY
            inputPacket.touches = pointsMode ? takeTouches(blocked) : undefined
            inputPacket.netRole = netRole
            inputPacket.netPeerId = net?.peerId ?? 0
            inputPacket.netPeerCount = net?.peerCount ?? 0
            inputPacket.netConnected = net?.isConnected ? 1 : 0
            inputPacket.timeMs = now - startTime
            inputPacket.text = blocked ? undefined : takeTextInputBytes()
            inputPacket.textFlags = blocked ? 0 : textInputFlags | (textComposing ? 8 : 0)
            textInputFlags = 0
            pressedLo = pressedHi = mousePressed = 0
            if (releaseCapsLock) {
              releaseCapsLock = false
              setKey('CapsLock', false)
            }
            if (escapePulseFrames > 0) {
              escapePulseFrames--
              if (escapePulseFrames === 0 && heldEscapeCodes.size === 0) {
                keysLo &= ~(1 << KEY_LO.Escape)
              }
            }
            gestureDrag = false
            if (rtsTapRelease) {
              mouseHeld &= ~1
              rtsTapRelease = false
            }
            mouseDx = mouseDy = wheelY = 0
            const maxIn = runtime.netInCap > 0 ? Math.min(runtime.netInCap, 65_536) : 65_536
            const inbox = net && gamePermissions.networking ? net.drainInbox(maxIn) : undefined
            if (inbox instanceof ArrayBuffer) {
              actRxBytes += inbox.byteLength
            } else if (Array.isArray(inbox)) {
              for (const msg of inbox) actRxBytes += 8 + (msg.payload?.byteLength ?? 0)
            }
            const ioIn = hostIo && runtime.ioInCap > 0 ? hostIo.drainIoIn(runtime.ioInCap) : undefined
            missedRaf = false
            if (!skipVisual) missedGpu = false
            if (!wantsTextInput) {
              pendingTextQueue = sawClickBeforeStep ? pendingClickText : ''
              pendingClickText = ''
              sawClickBeforeStep = false
              awaitingTextTransition = Boolean(
                !blocked &&
                (inputPacket.keysPressedLo || inputPacket.keysPressedHi || (inputPacket.mouseButtons & (1 << 8))),
              )
            }
            runtime.step(dt, inputPacket, inbox, ioIn)
          }
        }
        kickMissedStep = () => {
          if (!missedRaf || cancelled || freezeGame || quitting || !runtime || runtime.busy || pendingVisual) return
          missedRaf = false
          const now = Math.max(lastTime + 1, lastRafTime > 0 ? lastRafTime : performance.now() - lastRafSkew)
          stepOnce(now)
        }
        kickGpuStep = () => {
          if (
            !missedGpu ||
            cancelled ||
            freezeGame ||
            quitting ||
            !runtime ||
            runtime.busy ||
            pendingVisual ||
            document.visibilityState === 'hidden' ||
            renderedRafEpoch === rafEpoch
          ) {
            return
          }
          const now = Math.max(lastTime + 1, performance.now() - lastRafSkew)
          if (lastRafTime > 0 && !canKickGpuStep(now - lastRafTime, rafPeriodMs)) {
            return
          }
          missedGpu = false
          stepOnce(now)
        }
        const loop = (now: number) => {
          raf = 0
          if (cancelled || !runtime || !renderReady || failure) return
          if (freezeGame) {
            suspendedAt ??= now
            missedRaf = false
            missedGpu = false
            return
          }
          rafEpoch++
          if (lastRafTime > 0) {
            rafPeriodMs = updateRafPeriod(rafPeriodMs, now - lastRafTime)
          }
          lastRafTime = now
          lastRafSkew = performance.now() - now
          if (pendingVisual) {
            const queued = pendingVisual
            pendingVisual = undefined
            if (queued.game === runtime && document.visibilityState !== 'hidden') {
              if (!presentVisualFrame(queued.frame, queued.game)) return
            } else {
              discardVisualFrame(queued.frame, queued.game)
            }
          }
          if (runtime.busy && !quitting) missedRaf = true
          stepOnce(now)
          raf = requestAnimationFrame(loop)
        }
        syncBackgroundLoop = () => {
          const hidden = document.visibilityState === 'hidden'
          const wantBg =
            !cancelled &&
            !freezeGame &&
            !failure &&
            Boolean(runtime) &&
            renderReady &&
            (hidden ? !muted || inMultiplayer || streaming : !muted)
          if (wantBg) {
            if (bgTimer === undefined) {
              bgTimer = setInterval(() => {
                if (cancelled || !runtime || !renderReady || failure || freezeGame) {
                  syncBackgroundLoop?.()
                  return
                }
                const now = Math.max(lastTime + 1, performance.now() - lastRafSkew)
                if (document.visibilityState === 'hidden') {
                  stepOnce(now, true)
                  return
                }
                // Foreground audio stall guard: if rAF is delayed by compositor/GPU load,
                // step audio-only inside the 64 ms worklet cushion without stealing 30-50 fps
                // visual frames (33 ms cadence). Respect the ~20 fps docked mini-player preview.
                const preview = minimized && !streaming && netRole === ROLE_SOLO && !net
                if (!muted && now - lastTime >= (preview ? 56 : 42)) {
                  stepOnce(now, true)
                }
              }, 16)
            }
          } else if (bgTimer !== undefined) {
            clearInterval(bgTimer)
            bgTimer = undefined
          }
        }
        ensureRenderLoop = () => {
          syncBackgroundLoop?.()
          if (cancelled || raf || !runtime || !renderReady || failure) return
          lastTime = Math.max(0, performance.now() - lastRafSkew - 1000 / 60)
          raf = requestAnimationFrame(loop)
        }

        const joinTarget = bundle.spec.multiplayer ? parseJoin(location.hash) : undefined
        const initialWorld = bundle.spec.multiplayer ? parseWorldHash(location.hash) : undefined
        networkLoading = Boolean(initialWorld || joinTarget)
        syncStartupProgress()

        const gpuTask = (async () => {
          let decodedImages = 0
          const bitmapPromises = imageAssets.map(async ({ slot, bytes, mime }) => {
            const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: mime }))
            if (cancelled) {
              bitmap.close()
              return null
            }
            decodedImages++
            startup.assets = ((binaryAssets.length + decodedImages) / Math.max(1, assetCount)) * 0.85
            syncStartupProgress()
            return { slot, bitmap }
          })
          const releaseBitmaps = () => {
            void Promise.allSettled(bitmapPromises).then((items) => {
              for (const item of items) {
                if (item.status === 'fulfilled' && item.value) item.value.bitmap.close()
              }
            })
          }

          let Renderer = SandboxRenderer
          const clearGpuSlowTimer = () => {
            if (gpuSlowTimer !== undefined) {
              clearTimeout(gpuSlowTimer)
              gpuSlowTimer = undefined
            }
          }
          if (shaders) {
            gpuSlowTimer = setTimeout(() => {
              gpuSlowTimer = undefined
              if (cancelled || startup.gpu >= 1) return
              startup.gpuSlow = true
              syncStartupProgress()
            }, 900)
            try {
              Renderer = (await import('./gpu/render.js')).gameRenderer(shaders, (frac, info) => {
                startup.gpu = frac
                if (info) {
                  startup.gpuDone = info.doneCount
                  startup.gpuTotal = info.totalCount
                }
                if (frac >= 1) {
                  clearGpuSlowTimer()
                  startup.gpuSlow = false
                }
                syncStartupProgress()
              })
            } catch {
              clearGpuSlowTimer()
              startup.hasGpuShaders = false
              startup.gpu = 1
              startup.gpuSlow = false
              syncStartupProgress()
            }
            if (cancelled) {
              clearGpuSlowTimer()
              releaseBitmaps()
              return
            }
          }
          renderer = new Renderer(glCanvas, hudCanvas, layout)
          ;(renderer as { setOnGpuReady?: (cb: () => void) => void }).setOnGpuReady?.(() => kickGpuStep?.())
          if (layout && Renderer === SandboxRenderer) {
            renderer.webgpuIssue = !window.isSecureContext
              ? 'WebGPU needs HTTPS'
              : shaders ? 'WebGPU failed to load' : 'No WebGPU API'
          }
          if (showActivity || gpuProfileRequested) renderer.setProfiling(true)
          if (typeof window !== 'undefined') {
            const w = window as unknown as Record<string, unknown>
            w.__irisGpuStats = () => renderer?.getStats()
            w.__irisGpuProfile = (on: boolean) => renderer?.setProfiling(Boolean(on))
          }
          let bitmaps: Array<{ slot: number; bitmap: ImageBitmap } | null>
          try {
            ;[, bitmaps] = await Promise.all([
              renderer.ready ?? Promise.resolve(),
              Promise.all(bitmapPromises).catch((err) => {
                releaseBitmaps()
                throw err
              }),
            ])
          } finally {
            clearGpuSlowTimer()
            startup.gpuSlow = false
          }
          if (cancelled) {
            for (const item of bitmaps) item?.bitmap.close()
            return
          }
          startup.gpu = 1
          const readyBitmaps = bitmaps.filter(
            (item): item is { slot: number; bitmap: ImageBitmap } => item !== null,
          )
          if (readyBitmaps.length) {
            renderer.uploadAssetBitmaps(readyBitmaps)
          }
          startup.assets = 1
          syncStartupProgress()
          renderReady = true
          ensureRenderLoop?.()
        })()

        const sessionTask = (async () => {
          // Restore any saved signed-in profile before bootRuntime loads local saves so signed-in
          // players never boot into the empty guest slot and overwrite their saved world/location.
          if (!account && onGames && readSavedSelection()) {
            try {
              const { restore } = await import('../accounts')
              const restored = await restore(AbortSignal.timeout(2000))
              if (!cancelled && restored) account = restored
            } catch {
              /* Fall back to guest slot if shared login restore fails. */
            }
          }
          if (cancelled) return
          if (initialWorld) {
            await joinWorldNow(initialWorld)
            if (cancelled) return
            networkLoading = false
            startup.boot = 1
            syncStartupProgress()
          } else if (joinTarget) {
            await joinTargetNow(joinTarget)
            if (cancelled) return
            networkLoading = false
            startup.boot = 1
            syncStartupProgress()
          } else {
            let snapshotRoot: LoadedSaveRoot | undefined
            const saveHash = parseSaveHash(location.hash)
            if (saveHash) {
              networkLoading = true
              loadLabel = 'Decrypting shared world snapshot…'
              loadPercent = undefined
              snapshotRoot = await hashtreeSaves.readRootByHash(
                saveHash,
                getHashtreeInstance().createRoutedReadStore(),
              )
              if (cancelled) return
              networkLoading = false
              startup.boot = 0.2
              syncStartupProgress()
            }
            const savedHost =
              bundle.spec.multiplayer && !saveHash && gamePermissions.networking
                ? readStoredHostSession(bundle.gameId)
                : null
            let resumedLease: HostSessionLease | null = null
            if (savedHost) {
              resumedLease = await acquireHostSessionLease(bundle.gameId)
              if (!resumedLease && !cancelled) {
                // Brief retry in case the reloading tab's Web Lock release is still settling.
                await new Promise((r) => setTimeout(r, 120))
                if (!cancelled) resumedLease = await acquireHostSessionLease(bundle.gameId)
              }
            }
            if (cancelled) {
              resumedLease?.release()
              return
            }
            if (savedHost && resumedLease) {
              hostLease = resumedLease
              startup.bootLabel = 'Resuming hosted session…'
              syncStartupProgress()
              netRole = ROLE_HOST
              await bootRuntime(savedHost.seed || 1337, ROLE_HOST, undefined, (frac) => {
                startup.boot = frac * 0.85
                syncStartupProgress()
              })
              if (cancelled) {
                releaseHostLease()
                return
              }
              const resumed = await startHosting(savedHost)
              if (cancelled) return
              if (!resumed) {
                pendingResumeHost = savedHost
                netRole = ROLE_SOLO
                releaseHostLease()
              }
              startup.boot = 1
              syncStartupProgress()
            } else {
              startup.bootLabel = 'Generating world…'
              syncStartupProgress()
              const defaultSeed = 1337
              if (snapshotRoot) loadedExplicitSnapshot = true
              await bootRuntime(
                defaultSeed,
                ROLE_SOLO,
                undefined,
                (frac) => {
                  startup.boot = frac
                  syncStartupProgress()
                },
                snapshotRoot,
              )
              if (snapshotRoot) flash('Loaded world snapshot.')
            }
          }
        })()

        // Avoid unhandled rejection if one parallel leg rejects while the other is still finishing.
        gpuTask.catch(() => {})
        sessionTask.catch(() => {})
        await Promise.all([gpuTask, sessionTask])
        startupDone = true
      } catch (err) {
        startupDone = true
        if (!cancelled && !failure) {
          failure = err instanceof Error ? err.message : 'Could not start game.'
        }
      }
    })()

    const onGestureUnlock = () => {
      if (minimized) return
      audio?.unlock()
      if (voiceEngine) {
        voiceEngine.unlock()
      } else if (inMultiplayer && voiceListen && !voiceEngineLoading) {
        void ensureSessionVoice().then((e) => e?.unlock())
      }
    }
    const onBlur = () => {
      windowFocused = false
      keysLo = keysHi = pressedLo = pressedHi = mouseHeld = mousePressed = 0
      shiftDownAt = -Infinity
      mouseDx = mouseDy = wheelY = 0
      moveTouchId = lookTouchId = -1
      touchMoveX = touchMoveY = touchStickX = touchStickY = 0
      touchHeld.clear()
      clearRtsTouch()
      gestures.reset()
      gestureDrag = false
      heldEscapeCodes.clear()
      escapePulseFrames = 0
      gamepad.clear()
      setPttHeld(false)
    }
    const onFocus = () => {
      windowFocused = true
      gamepadConnected = gamepad.probe()
      if (overlayFocused && !anyModalOpen && gamepadConnected) gamepad.seedOverlay()
      peerNotifier.dismissNotifications()
      if (!minimized && social?.isChatOpen()) clearChatUnread()
    }
    const onGamepadConnected = () => {
      gamepad.markConnected()
      gamepadConnected = true
    }
    const onGamepadDisconnected = () => {
      gamepadConnected = gamepad.probe()
    }
    const onHide = () => {
      pageVisible = !document.hidden
      net?.setVoiceBackground?.(document.visibilityState !== 'visible')
      syncBackgroundLoop?.()
      if (document.visibilityState === 'visible') {
        ensureRenderLoop?.()
      }
      if (document.visibilityState === 'visible' && isAppInForeground()) {
        gamepadConnected = gamepad.probe()
        peerNotifier.dismissNotifications()
        if (!minimized && social?.isChatOpen()) clearChatUnread()
        return
      }
      if (document.visibilityState === 'hidden') {
        clearPendingVisual()
      }
      if (document.visibilityState === 'hidden' && !pendingRestore) {
        setPttHeld(false)
        persistCurrentHostSession()
        if (saveTimer !== undefined) {
          clearTimeout(saveTimer)
          saveTimer = undefined
        }
        if (worldStore && worldTarget) {
          void persistWorldCheckpoint()
        } else if (netRole !== ROLE_CLIENT) {
          void saveProgress()
        }
      }
    }
    const onPageHide = () => {
      unloading = true
      const preserveHost = Boolean(!worldTarget && netRole === ROLE_HOST && netStatus === 'hosting')
      if (preserveHost) persistCurrentHostSession()
      if (!pendingRestore) {
        if (saveTimer !== undefined) {
          clearTimeout(saveTimer)
          saveTimer = undefined
        }
        if (worldStore && worldTarget) {
          void persistWorldCheckpoint()
        } else if (netRole !== ROLE_CLIENT) {
          void saveProgress()
        }
      }
      peerNotifier.stop()
      closeSessionVoice()
      setPttHeld(false)
      if (preserveHost) {
        net?.close({ sendLeave: false })
        publisher?.detach()
      } else {
        net?.close()
        void publisher?.stop()
      }
      releaseHostLease()
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('mouseup', onMouseUp)
    window.addEventListener('paste', onPaste)
    window.addEventListener('pointerdown', onGestureUnlock, { capture: true, passive: true })
    window.addEventListener('touchstart', onGestureUnlock, { capture: true, passive: true })
    window.addEventListener('blur', onBlur)
    window.addEventListener('focus', onFocus)
    window.addEventListener('gamepadconnected', onGamepadConnected)
    window.addEventListener('gamepaddisconnected', onGamepadDisconnected)
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('resize', invalidateCanvasRect, { passive: true })
    window.addEventListener('scroll', invalidateCanvasRect, { capture: true, passive: true })
    glCanvas?.addEventListener('pointerrawupdate', onPointerRawUpdate as EventListener)
    document.addEventListener('pointerlockchange', onPointerLockChange)
    document.addEventListener('fullscreenchange', onFullscreenChange)
    document.addEventListener('visibilitychange', onHide)

    return () => {
      cancelled = true
      stopOverlayGamepadPoll()
      gamepad.disconnect()
      leaveFriendGame(getPlaying, !account)
      playSession?.stop()
      playSession = undefined
      cancelAnimationFrame(raf)
      if (bgTimer !== undefined) {
        clearInterval(bgTimer)
        bgTimer = undefined
      }
      clearTimeout(saveTimer)
      clearTimeout(noticeTimer)
      clearTimeout(gpuSlowTimer)
      clearTimeout(rtsLongTimer)
      clearSlowBanner()
      clearSlowJoin()
      stopOpenSessions()
      hostAbort?.abort()
      joinAbort?.abort()
      worldAbort?.abort()
      if (unloading) {
        publisher?.detach()
        releaseHostLease()
      } else {
        void publisher?.stop()
        clearCurrentHostSession()
      }
      void syncEscapeKeyboardLock(false)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('mouseup', onMouseUp)
      window.removeEventListener('paste', onPaste)
      window.removeEventListener('pointerdown', onGestureUnlock, { capture: true })
      window.removeEventListener('touchstart', onGestureUnlock, { capture: true })
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('gamepadconnected', onGamepadConnected)
      window.removeEventListener('gamepaddisconnected', onGamepadDisconnected)
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('resize', invalidateCanvasRect)
      window.removeEventListener('scroll', invalidateCanvasRect, { capture: true })
      glCanvas?.removeEventListener('pointerrawupdate', onPointerRawUpdate as EventListener)
      document.removeEventListener('pointerlockchange', onPointerLockChange)
      document.removeEventListener('fullscreenchange', onFullscreenChange)
      document.removeEventListener('visibilitychange', onHide)
      peerNotifier.stop()
      closeSessionVoice()
      setPttHeld(false)
      net?.close(unloading ? { sendLeave: false } : undefined)
      clearPendingVisual()
      pendingRestore?.stop()
      runtime?.stop()
      canvasResizeObserver?.disconnect()
      ;(renderer as { setOnGpuReady?: (cb: (() => void) | null) => void } | undefined)?.setOnGpuReady?.(null)
      renderer?.dispose()
      audio?.dispose()
    }
  })
</script>

{#snippet fallbackSessions(spaced = false)}
  <div class="issue-sessions" class:spaced>
    <div class="issue-sessions-head">
      <span class="sublabel">Open sessions</span>
      {#if issueOpenSessions.length}
        <span class="badge">{issueOpenSessions.length}</span>
      {/if}
    </div>
    {#if loadingSessions && !issueOpenSessions.length}
      <p class="issue-sessions-note">Looking for open sessions…</p>
    {:else if issueOpenSessions.length}
      <div class="sessions-list issue-sessions-list">
        {#each issueOpenSessions as s (s.id)}
          <button type="button" class="session-row" onclick={() => joinOpenSession(s)}>
            <div class="session-info">
              <div class="session-top">
                <SessionHost session={s} />
                <span class="badge" class:social={s.access !== 'open'}>{accessLabel(s.access)}</span>
              </div>
              <span class="session-sub">{s.players} / {s.maxPlayers} players</span>
            </div>
            <span class="join-tag">Join</span>
          </button>
        {/each}
      </div>
    {:else}
      <p class="issue-sessions-note">No other open sessions right now.</p>
    {/if}
  </div>
{/snippet}

{#snippet localPlayer(compact = false)}
  {#if effectiveViewer}
    <Publisher
      pubkey={effectiveViewer}
      profile={$publisherDirectory.profiles.get(effectiveViewer)}
      own
      fallback={account?.name}
      size={compact ? 20 : 30}
      suffix="You"
    />
  {:else}
    <Icon name="user" size={compact ? 18 : 20} />You
  {/if}
{/snippet}

{#snippet sessionPlayers()}
  <div class="overlay-player-row self" class:speaking={localTalking} data-testid="overlay-self">
    {#if effectiveViewer}
      <button
        type="button"
        class="peer-profile-btn"
        onclick={() =>
          openPlayerProfile(
            effectiveViewer,
            publisherLabel(effectiveViewer, $publisherDirectory.profiles.get(effectiveViewer) ?? null, account?.name),
          )}
      >
        {@render localPlayer()}
        {#if localTalking}
          <span class="speaking-tag" aria-label="Speaking"><Icon name="mic" size={14} /></span>
        {/if}
      </button>
    {:else}
      {@render localPlayer()}
      {#if localTalking}
        <span class="speaking-tag" aria-label="Speaking"><Icon name="mic" size={14} /></span>
      {/if}
    {/if}
    {#if netRole === ROLE_HOST && worldMode !== 'mesh'}<span class="mini-tag">Host</span>{/if}
  </div>
  {#each authenticatedPeers as p (p.peerId)}
    {@const reqState = friendRequestStateFor(
      p.pubkey,
      new Set([...$userRelations.mutualFavorites, ...$friendChatStore.friends]),
      sentFriendRequests,
      incomingFriendRequests,
    )}
    {@const peerMuted = isPeerMutedInGame(
      p.peerId,
      p.pubkey,
      mutedPeerIds,
      mutedPeerPubkeys,
      unmutedPeerIds,
      unmutedPeerPubkeys,
      $publisherDirectory,
      autoMuteOvermuted,
    )}
    {@const peerSpeaking = !peerMuted && speakingPeers.has(p.peerId)}
    <div
      class="overlay-player-row"
      class:requested={reqState === 'incoming'}
      class:speaking={peerSpeaking}
      class:muted-player={peerMuted}
      data-testid="overlay-player-row"
    >
      <button
        type="button"
        class="peer-profile-btn"
        onclick={() =>
          openPlayerProfile(
            p.pubkey,
            publisherLabel(p.pubkey, $publisherDirectory.profiles.get(p.pubkey) ?? null),
          )}
      >
        <Publisher
          pubkey={p.pubkey}
          profile={$publisherDirectory.profiles.get(p.pubkey)}
          relationship={relationshipFor($publisherDirectory, p.pubkey)}
          size={28}
          suffix={p.isHost ? 'Host' : ''}
        />
        {#if peerSpeaking}
          <span class="speaking-tag" aria-label="Speaking"><Icon name="mic" size={14} /></span>
        {/if}
        {#if reqState === 'incoming'}<span class="request-label">Friend request</span>{/if}
      </button>
      {#if hasLinkStats(p)}
        <span class="peer-net" data-testid="peer-net-stat">
          {#if p.rttMs !== undefined}<span class="lat-{latencyTone(p.rttMs)}">{p.rttMs} ms</span>{/if}
          {#if p.rttMs !== undefined && p.direct !== undefined}<span class="net-sep">·</span>{/if}
          {#if p.direct !== undefined}<span class={p.direct ? 'link-direct' : 'link-relay'}>{p.direct ? 'Direct' : 'Relay'}</span>{/if}
        </span>
      {/if}
      {#if reqState === 'incoming'}
        <div class="req-inline">
          <button
            type="button"
            class="mini-btn accent"
            data-testid="overlay-accept-friend"
            disabled={friendBusy.has(p.pubkey)}
            onclick={() => runFriendAction(p.pubkey, true)}
          >
            <StableLabel
              active={friendBusy.has(p.pubkey) ? 'Accepting…' : 'Accept'}
              states={overlayAcceptFriendStates}
            />
          </button>
          <button
            type="button"
            class="mini-btn"
            disabled={friendBusy.has(p.pubkey)} onclick={() => ignoreSessionFriendRequest(p.pubkey)}>Ignore</button
          >
        </div>
      {:else if reqState === 'friends'}
        <span class="mini-tag" data-testid="overlay-friends-badge">Friends</span>
      {:else if reqState === 'sent'}
        <span class="mini-tag muted friend-status" data-testid="overlay-request-sent">
          <StableLabel active="Request sent" states={overlayFriendStates} iconSize={15} />
        </span>
      {:else if p.pubkey === effectiveViewer}
        <span class="mini-tag muted">Your profile</span>
      {:else if net instanceof SandboxNet}
        <button
          type="button"
          class="mini-btn friend-action"
          data-testid="overlay-add-friend"
          title="Send a private friend request"
          disabled={friendBusy.has(p.pubkey)}
          onclick={() => runFriendAction(p.pubkey)}
        >
          <StableLabel
            active={friendBusy.has(p.pubkey) ? 'Sending…' : 'Add friend'}
            states={overlayFriendStates}
            iconSize={15}
          />
        </button>
      {/if}
      {#if p.pubkey !== effectiveViewer}
        <button
          type="button"
          class="mini-btn peer-mute-btn"
          class:is-muted={peerMuted}
          data-testid="overlay-mute-player"
          aria-pressed={peerMuted}
          aria-label={peerMuted ? 'Unmute player in game' : 'Mute player in game'}
          title={peerMuted
            ? 'Muted in this game (voice & chat) — click to unmute'
            : 'Mute player’s in-game voice and chat'}
          onclick={() => togglePeerMute(p.peerId, p.pubkey)}
        >
          <Icon name={peerMuted ? 'muted' : 'sound'} size={15} />
        </button>
      {/if}
      {#if canKickPeers && p.peerId > 0}
        <button
          type="button"
          class="mini-btn peer-kick-btn"
          data-testid="overlay-kick-player"
          aria-label="Kick player"
          title="Disconnect player from session"
          onclick={() => kickPeer(p.peerId)}
        >
          Kick
        </button>
      {/if}
    </div>
  {/each}
  {#each connectedPeers.filter((p) => !p.pubkey) as p (p.peerId)}
    {@const peerMuted = isPeerMutedInGame(
      p.peerId,
      undefined,
      mutedPeerIds,
      mutedPeerPubkeys,
      unmutedPeerIds,
      unmutedPeerPubkeys,
      $publisherDirectory,
      autoMuteOvermuted,
    )}
    {@const peerSpeaking = !peerMuted && speakingPeers.has(p.peerId)}
    <div
      class="overlay-player-row anonymous"
      class:speaking={peerSpeaking}
      class:muted-player={peerMuted}
      data-testid="overlay-player-row"
    >
      <Icon name="user" size={18} /><bdi>{guestLabel(p, guestNames)}</bdi>
      {#if peerSpeaking}
        <span class="speaking-tag" aria-label="Speaking"><Icon name="mic" size={13} /></span>
      {/if}
      {#if hasLinkStats(p)}
        <span class="peer-net" data-testid="peer-net-stat">
          {#if p.rttMs !== undefined}<span class="lat-{latencyTone(p.rttMs)}">{p.rttMs} ms</span>{/if}
          {#if p.rttMs !== undefined && p.direct !== undefined}<span class="net-sep">·</span>{/if}
          {#if p.direct !== undefined}<span class={p.direct ? 'link-direct' : 'link-relay'}>{p.direct ? 'Direct' : 'Relay'}</span>{/if}
        </span>
      {:else}
        <span class="guest-tag">Guest profile</span>
      {/if}
      <button
        type="button"
        class="mini-btn peer-mute-btn"
        class:is-muted={peerMuted}
        data-testid="overlay-mute-player"
        aria-pressed={peerMuted}
        aria-label={peerMuted ? 'Unmute player in game' : 'Mute player in game'}
        title={peerMuted
          ? 'Muted in this game (voice & chat) — click to unmute'
          : 'Mute player’s in-game voice and chat'}
        onclick={() => togglePeerMute(p.peerId)}
      >
        <Icon name={peerMuted ? 'muted' : 'sound'} size={15} />
      </button>
      {#if canKickPeers && p.peerId > 0}
        <button
          type="button"
          class="mini-btn peer-kick-btn"
          data-testid="overlay-kick-player"
          aria-label="Kick player"
          title="Disconnect player from session"
          onclick={() => kickPeer(p.peerId)}
        >
          Kick
        </button>
      {/if}
    </div>
  {/each}
  {#if netPeers > connectedPeers.length}
    <p class="guest-hint">+{netPeers - connectedPeers.length} more in this world</p>
  {/if}
  {#if net instanceof SandboxNet && connectedPeers.some((p) => !p.pubkey)}
    <p class="guest-hint">Both players need to sign in to add each other as friends.</p>
  {/if}
  {#if friendError}<p class="friend-error" role="alert">{friendError}</p>{/if}
{/snippet}

<svelte:window bind:innerWidth={viewportWidth} />

<svelte:head>
  {#if !minimized}
    <title>{bundle.spec.title} · Iris Games</title>
  {/if}
</svelte:head>

<div class="stage">
  <canvas
    class="gl"
    data-sandbox
    data-state={failure ? 'error' : ready ? 'ready' : 'loading'}
    data-role={netRole === ROLE_MESH ? 'mesh' : netRole === ROLE_HOST ? 'host' : netRole === ROLE_CLIENT ? 'client' : 'solo'}
    data-world={worldMode}
    data-net={netStatus}
    data-peers={netPeers}
    data-frames="0"
    data-fullscreen={fullscreen ? '1' : '0'}
    data-keyboard-lock={keyboardLocked ? '1' : '0'}
    data-escape-alias={escapeAlias}
    tabindex="0"
    bind:this={glCanvas}
    onmousedown={onMouseDown}
    onmouseup={onMouseUp}
    onmousemove={onMouseMove}
    onwheel={onWheel}
    oncontextmenu={(e) => e.preventDefault()}
    ontouchstart={onCanvasTouchStart}
    ontouchmove={onCanvasTouchMove}
    ontouchend={onCanvasTouchEnd}
    ontouchcancel={onCanvasTouchEnd}
  ></canvas>
  <canvas class="hud" bind:this={hudCanvas}></canvas>
  <input
    bind:this={imeInput}
    class="ime-sink"
    type="text"
    autocomplete="off"
    autocorrect="off"
    autocapitalize="off"
    spellcheck="false"
    tabindex="-1"
    aria-hidden="true"
    oncompositionstart={() => {
      textComposing = true
    }}
    oncompositionend={(e) => {
      textComposing = false
      const val = e.currentTarget.value
      if (val) {
        textInputQueue += val
        e.currentTarget.value = ''
      }
    }}
    oninput={(e) => {
      if (textComposing) return
      const val = e.currentTarget.value
      if (val) {
        textInputQueue += val
        e.currentTarget.value = ''
      }
    }}
  />
  {#if showFps && fps && !minimized}
    <span class="fps-counter" data-testid="fps-counter">{fps} FPS{#if inMultiplayer && hasLinkStats(netLinkStats)}{#if netLinkStats.rttMs !== undefined}<span class="net-sep">·</span><span class="lat-{latencyTone(netLinkStats.rttMs)}" data-testid="hud-rtt">{netLinkStats.rttMs} ms</span>{/if}{#if netLinkStats.direct !== undefined}<span class="net-sep">·</span><span class={netLinkStats.direct ? 'link-direct' : 'link-relay'} data-testid="hud-link">{netLinkStats.direct ? 'Direct' : 'Relay'}</span>{/if}{/if}</span>
  {/if}
  {#if showActivity && !minimized}
    <ActivityMonitor stats={activityStats} belowFps={showFps && Boolean(fps)} overlayOpen={overlayFocused} {touchMode} />
  {/if}

  {#if overlayFocused && !minimized}
    <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
    <div class="overlay-scrim" data-testid="iris-overlay-scrim" onclick={() => closeOverlay(true)}></div>
  {/if}

  <div
    class="bar"
    class:open={overlayFocused && !minimized}
    class:behind={menuBehindPanel && modalPaused && !minimized}
    role={overlayFocused ? 'dialog' : undefined}
    aria-label="Iris overlay"
    aria-modal={overlayFocused || undefined}
    data-testid="iris-overlay-bar"
    bind:this={barEl}
  >
    <div class="menu-body">
      <div class="menu-rail">
        <div class="playing">
          <h2 dir="auto">{bundle.spec.title}</h2>
          <span>
            {#if inMultiplayer}
              <i></i>{worldMode ? 'Shared world' : netRole === ROLE_HOST ? 'Hosting' : 'Multiplayer'}
              · {netPeers + 1} {netPeers === 0 ? 'player' : 'players'}
              {#if hasLinkStats(netLinkStats)}
                {#if netLinkStats.rttMs !== undefined}
                  · <span class="lat-{latencyTone(netLinkStats.rttMs)}">{netLinkStats.rttMs} ms</span>
                {/if}
                {#if netLinkStats.direct !== undefined}
                  · <span class={netLinkStats.direct ? 'link-direct' : 'link-relay'}>{netLinkStats.direct ? 'Direct' : 'Relay'}</span>
                {/if}
              {/if}
            {:else if netStatus === 'connecting'}
              Connecting…
            {:else if streaming}
              <Icon name="live" size={15} />Live
            {:else}
              <Icon name="pause" size={13} />Paused
            {/if}
          </span>
          {#if graphicsMode === INPUT_WEBGL}
            <span data-testid="overlay-renderer">WebGL · {webgpuIssue || 'WebGPU unavailable'}</span>
          {:else if graphicsMode === INPUT_WEBGL_MANUAL}
            <span data-testid="overlay-renderer">WebGL · F8 for WebGPU</span>
          {:else if graphicsMode === INPUT_WEBGPU}
            <span data-testid="overlay-renderer">WebGPU</span>
          {/if}
        </div>
        <div class="overlay-actions">
          <button class="resume" aria-label="Resume game" onclick={() => closeOverlay(true)}>
            <Icon name="play" size={17} />Resume
            {#if !touchMode}<kbd aria-hidden="true">Esc</kbd>{/if}
          </button>
          {#if bundle.spec.multiplayer}
            <button onclick={() => openNetModal()}>
              <Icon name="multiplayer" size={20} />
              {worldMode && inMultiplayer ? 'Shared world' : netStatus === 'hosting' ? 'Host settings' : netStatus === 'connected' ? 'Session' : 'Multiplayer'}
              <Icon name="right" size={14} />
            </button>
          {/if}
          {#if worldLink || inviteUrl}
            <button onclick={worldLink ? copyWorldLink : copyInvite}>
              <Icon name="copy" size={18} />
              <CopyLabel
                align="start"
                copied={worldLink ? worldCopied : inviteCopied}
                label={worldLink ? 'Copy world link' : 'Copy invite'}
              />
            </button>
          {/if}
          <button aria-label="Controls" aria-keyshortcuts="C F1" onclick={openControlsModal}>
            <Icon name="keyboard" size={19} />Controls{#if !touchMode}<kbd>C</kbd>{/if}
          </button>
          <button onclick={openSavesModal}><Icon name="folder" size={19} />Saves<Icon name="right" size={14} /></button>
          <button data-testid="overlay-permissions" onclick={openPermissionsModal}>
            <Icon name="shield" size={19} />Permissions<Icon name="right" size={14} />
          </button>
          <div class="menu-divider"></div>
          <a aria-label="Games" href={gameLibrary} onclick={handleBackToGames} title="Browse games and keep this game open">
            <Icon name="library" size={19} />Back to games
          </a>
          {#if onQuit}
            <button
              class:confirm={confirmQuit}
              disabled={quitting || !runtime}
              onclick={() => {
                if (!confirmQuit) confirmQuit = true
                else if (runtime) void quitGame(runtime)
              }}
              onblur={() => (confirmQuit = false)}
            >
              <Icon name="exit" size={19} />{confirmQuit ? 'Confirm quit' : 'Quit game'}
            </button>
          {/if}
        </div>
      </div>
      {#if !minimized && overlayFocused && (inMultiplayer || incomingFriendRequests.size > 0)}
        <aside class="overlay-players" aria-label="Players in session" data-testid="overlay-players-card">
          <div class="overlay-players-head">
            <strong>Players · {netPeers + 1}</strong>
            <label class="show-players">
              <input type="checkbox" checked={showPlayers} onchange={togglePlayers} /> Show players in game
            </label>
          </div>
          <div class="overlay-players-list">{@render sessionPlayers()}</div>
        </aside>
      {/if}
    </div>
    <div class="bar-head">
      <div class="brand"><img src={appAssetPath('games.svg')} width="32" height="32" alt="" /><span>Iris Games</span></div>
      <button aria-label="Friends" title="Friends and messages (P)" aria-keyshortcuts="P" onclick={() => social.show('friends')}>
        <Icon name="friends" size={19} />
        {#if $friendChatStore.totalUnread}<span class="unread">{$friendChatStore.totalUnread}</span>{/if}
      </button>
      {#if bundle.spec.multiplayer}
        <button aria-label="Chat" title="Game chat (T)" aria-keyshortcuts="T" onclick={() => social.show('chat')}>
          <Icon name="chat" size={19} />
          {#if unread}<span class="unread">New</span>{/if}
        </button>
      {/if}
      <button aria-label={bundle.spec.multiplayer ? 'Invite' : 'Share game'} title={bundle.spec.multiplayer ? 'Invite (J)' : 'Share game (J)'} aria-keyshortcuts="J" onclick={() => social.show('invite')}>
        <Icon name="share" size={18} />
      </button>
      <button aria-label={muted ? 'Unmute' : 'Mute'} title={muted ? 'Unmute' : 'Mute'} onclick={toggleMute}>
        <Icon name={muted ? 'muted' : 'sound'} size={19} />
      </button>
      {#if fullscreenSupported}
        <button
          class="utility"
          aria-label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
          aria-pressed={fullscreen}
          title={fullscreen
            ? 'Exit fullscreen'
            : keyboardLockSupported
              ? 'Fullscreen (captures Esc for game)'
              : 'Fullscreen'}
          onclick={toggleFullscreen}
        >
          <svg
            aria-hidden="true"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            {#if fullscreen}
              <path d="M8 3v3a2 2 0 0 1-2 2H3M21 8h-3a2 2 0 0 1-2-2V3M3 16h3a2 2 0 0 1 2 2v3M16 21v-3a2 2 0 0 1 2-2h3" />
            {:else}
              <path d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3" />
            {/if}
          </svg>
        </button>
      {/if}
      <button aria-label="Close overlay" title="Close overlay" onclick={() => closeOverlay(true)}><Icon name="close" size={20} /></button>
    </div>
    {#if !minimized && overlayFocused && updateLabel && onApplyUpdate}
      <div class="overlay-update-bar">
        <span class="overlay-update-copy">
          <Icon name="reset" size={16} />
          <span>New version available</span>
        </span>
        <button
          type="button"
          class="overlay-update-action"
          data-testid="overlay-bar-update"
          disabled={updatingVersion}
          aria-label={updatingVersion ? 'Updating game' : updateLabel}
          onclick={onApplyUpdate}
        >
          <StableLabel active={updatingVersion ? 'Updating…' : updateLabel} states={[updateLabel, 'Updating…']} />
        </button>
      </div>
    {/if}

    <div class="utilities">
      {#if !touchMode}
        <div class="menu-hint">
          <kbd>⇧ Shift</kbd><kbd>Tab</kbd> Toggle overlay
          <label class="hint-toggle">
            <input
              type="checkbox"
              checked={showOverlayHint}
              data-testid="toggle-overlay-hint"
              onchange={() => setShowOverlayHint(!showOverlayHint)}
            />
            <span>Show hint</span>
          </label>
        </div>
      {/if}
      {#if inMultiplayer}
        {@const overlayMicActive = voiceSpeakSetting && !voicePermissionPending}
        <button
          class="utility"
          class:voice-on={overlayMicActive}
          class:voice-hot={overlayMicActive && (micMode === 'open' ? localTalking : $mediaIndicator.pttHeld)}
          data-testid="overlay-voice-mic"
          aria-label={voicePermissionPending
            ? 'Allow microphone access'
            : voiceSpeakSetting
              ? 'Turn off in-game mic'
              : 'Turn on in-game mic'}
          aria-pressed={overlayMicActive}
          title={voicePermissionPending
            ? 'Click to allow microphone access'
            : voiceSpeakSetting
              ? micMode === 'ptt'
                ? 'Mic armed (hold V to talk) — click to disable'
                : 'Mic live — click to mute'
              : 'Enable in-game voice mic'}
          onclick={toggleSessionVoiceSpeak}
        >
          <Icon name={overlayMicActive ? 'mic' : 'micOff'} size={18} />
          <span class="util-label">
            <StableLabel
              active={voicePermissionPending
                ? 'Allow mic'
                : voiceSpeakSetting
                  ? micMode === 'ptt'
                    ? 'Mic (V)'
                    : 'Mic on'
                  : 'Mic'}
              states={overlayMicStates}
            />
          </span>
          {#if overlayMicActive && $mediaIndicator.micActive}
            <span
              class="overlay-mic-bars"
              class:hot={$mediaIndicator.transmitting}
              class:active={$mediaIndicator.micLevel > 0.02}
              data-testid="overlay-mic-meter"
              data-mic-level={Math.round($mediaIndicator.micLevel * 100)}
              aria-hidden="true"
            >
              <i style:transform={`scaleY(${(0.22 + Math.min(1, $mediaIndicator.micLevel * 1.15) * 0.78).toFixed(2)})`}></i>
              <i style:transform={`scaleY(${(0.22 + Math.min(1, $mediaIndicator.micLevel * 1.45) * 0.78).toFixed(2)})`}></i>
              <i style:transform={`scaleY(${(0.22 + Math.min(1, $mediaIndicator.micLevel * 0.95) * 0.78).toFixed(2)})`}></i>
            </span>
          {/if}
        </button>
        <button
          class="utility"
          class:voice-off={!voiceListen}
          data-testid="overlay-voice-listen"
          aria-label={voiceListen ? 'Mute incoming voice chat' : 'Listen to voice chat'}
          aria-pressed={voiceListen}
          title={voiceListen ? 'Listening to players — click to mute voice chat' : 'Voice chat muted — click to listen'}
          onclick={toggleSessionVoiceListen}
        >
          <Icon name={voiceListen ? 'headphones' : 'headphonesOff'} size={18} />
          <span class="util-label"><CopyLabel copied={!voiceListen} label="Voice" copiedLabel="Deafened" /></span>
        </button>
        <button
          class="utility"
          class:voice-on={micMode === 'open'}
          data-testid="overlay-voice-mode"
          aria-label="Switch microphone mode"
          aria-pressed={micMode === 'open'}
          title={micMode === 'ptt'
            ? 'Push to talk (hold V) — click for continuous Voice activity'
            : 'Continuous Voice activity — click for Push to talk (hold V)'}
          onclick={toggleSessionMicMode}
        >
          <span class="util-label"><CopyLabel copied={micMode !== 'ptt'} label="Push to talk" copiedLabel="Voice auto" /></span>
        </button>
        {#if voiceError}
          <span class="overlay-voice-err" role="alert" data-testid="overlay-voice-error">{voiceError}</span>
        {/if}
      {/if}
      <button
        class="utility fps-toggle"
        aria-label="Show FPS"
        aria-pressed={showFps}
        title="Show FPS and latency"
        onclick={toggleFps}
      >FPS</button>
      <button
        class="utility fps-toggle"
        data-testid="overlay-activity-toggle"
        aria-label="Show activity monitor"
        aria-pressed={showActivity}
        title="Show CPU, graphics, memory, network, and storage"
        onclick={toggleActivity}
      >Activity</button>
      <Live
        showLabel
        bind:this={liveRef}
        game={bundle.spec.title}
        gameUrl={canonicalGameUrl}
        getCanvas={() => glCanvas}
        {account}
        audio={audioStream}
        {pause}
        bind:streaming
        bind:streamPublic
        bind:viewers={streamViewers}
        bind:unread={streamUnread}
        bind:showChatOverlay={showStreamChatOverlay}
        bind:chatMessages={streamChatMessages}
        disabled={minimized}
        onChat={handleStreamChat}
        onOpenProfile={(pk, fallback) => {
          liveRef?.close()
          openPlayerProfile(
            pk,
            fallback || publisherLabel(pk, $publisherDirectory.profiles.get(pk) ?? null),
          )
        }}
        onFocusStream={() => {
          if (minimized) onExpandPlayer?.()
          closeAllOverlayModals(false)
        }}
      />
      {#if !streaming}
        <Profile
          bind:this={profileRef}
          bind:account
          sessionViewer={sessionViewerPubkey}
          {pause}
          onViewProfile={(pk) =>
            openPlayerProfile(pk, publisherLabel(pk, $publisherDirectory.profiles.get(pk) ?? null, account?.name))}
        />
      {/if}
    </div>
  </div>

  {#if !minimized}
    <OverlayAlerts
      bind:this={alertsRef}
      overlayOpen={overlayFocused}
      modalOpen={anyModalOpen || Boolean(failure) || showSessionIssue}
      {touchMode}
      {showOverlayHint}
      {showFps}
      {inMultiplayer}
      {hudChat}
      hudChatMessages={sessionChatLines}
      {ready}
      {streaming}
      {streamPublic}
      viewers={streamViewers}
      {streamUnread}
      streamChatOverlay={showStreamChatOverlay}
      {streamChatMessages}
      chatUnread={unread}
      pendingFriendRequests={incomingFriendRequests.size}
      notice={noticeText}
      updateLabel={ready && showFloatingUpdate ? updateLabel : ''}
      {updatingVersion}
      {pointerLocked}
      pointerUnlocked={wantsPointerLock && !pointerLocked}
      {windowFocused}
      {voicePlaybackBlocked}
      {voicePttStandby}
      {voicePermissionPending}
      onOpenOverlay={openOverlay}
      onOpenControls={escapeAlias === 'F1' ? undefined : openControlsModal}
      onOpenLive={() => liveRef?.open()}
      onOpenLiveChat={() => liveRef?.openChat()}
      onCloseStreamChat={() => {
        showStreamChatOverlay = false
      }}
      onOpenProfile={(pk, fallback) =>
        openPlayerProfile(pk, fallback || publisherLabel(pk, $publisherDirectory.profiles.get(pk) ?? null))}
      onOpenChat={() => social?.show('chat')}
      onOpenFriends={(pk) => (pk ? social?.openDirectMessage(pk) : social?.show('friends'))}
      onOpenFriendRequest={() => openOverlay()}
      onMicClick={openOverlay}
      onActivatePtt={activateSessionPttOnDemand}
      onAllowMic={toggleSessionVoiceSpeak}
      onUnlockVoice={() => voiceEngine?.unlock()}
      {onApplyUpdate}
      {onDismissUpdate}
    >
      {#if ready && !paused && showPlayers && netPeers > 0}
        <aside class="session-roster" aria-label="Session players" data-testid="session-roster">
          <div class="roster-row self" class:speaking={localTalking} data-testid="roster-self">
            {@render localPlayer(true)}
            {#if localTalking}
              <span class="speaking-tag" aria-label="Speaking"><Icon name="mic" size={12} /></span>
            {/if}
          </div>
          {#each visiblePeers as p, i (p.peerId)}
            {@const peerMuted = isPeerMutedInGame(
              p.peerId,
              p.pubkey,
              mutedPeerIds,
              mutedPeerPubkeys,
              unmutedPeerIds,
              unmutedPeerPubkeys,
              $publisherDirectory,
              autoMuteOvermuted,
            )}
            {@const peerSpeaking = !peerMuted && speakingPeers.has(p.peerId)}
            <div class="roster-row">
              {#if p.pubkey}
                <button
                  class="roster-player"
                  class:speaking={peerSpeaking}
                  class:muted-player={peerMuted}
                  tabindex="-1"
                  disabled={pointerLocked}
                  onclick={() => p.pubkey && openPlayerProfile(p.pubkey)}
                >
                  <Publisher
                    pubkey={p.pubkey}
                    profile={$publisherDirectory.profiles.get(p.pubkey)}
                    relationship={relationshipFor($publisherDirectory, p.pubkey)}
                    size={20}
                  />
                  {#if peerMuted}
                    <span class="muted-tag" aria-label="Muted"><Icon name="muted" size={12} /></span>
                  {:else if peerSpeaking}
                    <span class="speaking-tag" aria-label="Speaking"><Icon name="mic" size={12} /></span>
                  {/if}
                </button>
              {:else}
                <span class="roster-player" class:speaking={peerSpeaking} class:muted-player={peerMuted}
                  ><Icon name="user" size={20} /><bdi>{guestLabel(p, guestNames)}</bdi>{#if peerMuted}<span
                      class="muted-tag"
                      aria-label="Muted"><Icon name="muted" size={12} /></span
                    >{:else if peerSpeaking}<span
                      class="speaking-tag"
                      aria-label="Speaking"><Icon name="mic" size={12} /></span
                    >{/if}</span
                >
              {/if}
              {#if i === 0}
                <button
                  class="roster-count"
                  tabindex="-1"
                  disabled={pointerLocked}
                  aria-label="Show all players"
                  onclick={openOverlay}
                >
                  {#if hiddenPeers > 0}+{hiddenPeers}{:else}<Icon name="friends" size={14} />{/if}
                </button>
              {/if}
            </div>
          {:else}
            <div class="roster-row"><Icon name="friends" size={14} />{netPeers + 1} players</div>
          {/each}
        </aside>
      {/if}
    </OverlayAlerts>
  {/if}

  {#if failure}
    <div class="overlay" role="alert">
      <div class="card">
        <h2>Game stopped</h2>
        <p>{failure}</p>
        {#if rejectedSave}
          <p class="save-recovery-note">
            {rejectedSave.isLocal
              ? 'Your saved world may be from an incompatible version. Download a backup or start fresh.'
              : 'This shared save could not be loaded by this version. Download a copy or start fresh.'}
          </p>
          <div class="row">
            <button
              class="primary"
              disabled={recoveringSave}
              onclick={() => void startFreshAfterRejectedSave()}
            >
              {recoveringSave ? 'Starting…' : 'Start fresh'}
            </button>
            <button class="secondary" disabled={recoveringSave} onclick={downloadRejectedSave}>
              Download save
            </button>
          </div>
          <div class="card-links">
            <a href={gameLibrary} onclick={handleBackToGames}>Back to Games</a>
            {#if gamePageHref}
              <a href={gamePageHref}>Game page</a>
            {/if}
          </div>
        {:else}
          <div class="row">
            <button class="primary" onclick={() => location.reload()}>Refresh</button>
            <a class="secondary" href={gameLibrary} onclick={handleBackToGames}>Back to Games</a>
          </div>
          {#if gamePageHref}
            <div class="card-links">
              <a href={gamePageHref}>Game page</a>
            </div>
          {/if}
        {/if}
      </div>
    </div>
  {:else if showSessionIssue}
    <div class="overlay" role="alert">
      <div class="card" class:issue-card={bundle.spec.multiplayer}>
        <h2>{bundle.spec.title}</h2>
        <p>{joinAuthError || clientClosedReason}</p>
        {#if bundle.spec.multiplayer && sessionsGameKey}
          {@render fallbackSessions()}
        {/if}
        <div class="row">
          {#if joinNeedsSignIn}
            <button class="primary" onclick={() => social.show('friends')}>Sign in to join</button>
            {#if bundle.spec.multiplayer}
              <button class="secondary" onclick={() => void hostOwnSession()}>Host open game</button>
            {/if}
            <button class="secondary" onclick={playSoloInstead}>Play solo</button>
          {:else}
            {#if bundle.spec.multiplayer}
              <button class="primary" onclick={() => void hostOwnSession()}>Host open game</button>
            {/if}
            {#if retryJoinTarget}
              <button
                class={bundle.spec.multiplayer ? 'secondary' : 'primary'}
                onclick={() => retryJoinTarget && void joinTargetNow(retryJoinTarget)}
                >Try again</button
              >
            {:else if pendingWorldTarget}
              <button
                class={bundle.spec.multiplayer ? 'secondary' : 'primary'}
                onclick={() => pendingWorldTarget && void joinWorldNow(pendingWorldTarget)}
                >Try again</button
              >
            {:else}
              <button class="secondary" onclick={() => location.reload()}>Refresh</button>
            {/if}
            <button
              class={bundle.spec.multiplayer || retryJoinTarget || pendingWorldTarget ? 'secondary' : 'primary'}
              onclick={playSoloInstead}>Play solo</button
            >
          {/if}
        </div>
        <div class="card-links">
          {#if gamePageHref}
            <a href={gamePageHref}>Game page</a>
          {/if}
          <a href={gameLibrary} onclick={handleBackToGames}>Iris Games</a>
        </div>
      </div>
    </div>
  {:else if !ready}
    <div class="overlay" role="status">
      <div class="card" class:issue-card={showSlowJoinSessions}>
        <h2>{bundle.spec.title}</h2>
        <p>
          {showSlowJoinSessions
            ? 'Still trying to reach the host. The session may have ended.'
            : bundle.spec.objective}
        </p>
        <ProgressBar label={loadLabel} value={loadPercent} active={loadActive || slowPhase === 'init'} />
        {#if showSlowJoinSessions && sessionsGameKey}
          {@render fallbackSessions(true)}
        {/if}
        {#if isJoiningSession}
          <div class="row">
            {#if bundle.spec.multiplayer}
              <button class={showSlowJoinSessions ? 'primary' : 'secondary'} onclick={() => void hostOwnSession()}
                >Host open game</button
              >
            {/if}
            <button class="secondary" onclick={playSoloInstead}>Play solo</button>
          </div>
          <div class="card-links">
            {#if gamePageHref}
              <a href={gamePageHref}>Game page</a>
            {/if}
            <a href={gameLibrary} onclick={handleBackToGames}>Iris Games</a>
          </div>
        {:else if slowPhase === 'init'}
          <p class="save-recovery-note">Still starting…</p>
          <div class="row">
            <button class="secondary" onclick={stopSlowGame}>Stop</button>
            <a class="secondary" href={gameLibrary} onclick={handleBackToGames}>Back to Games</a>
          </div>
        {/if}
      </div>
    </div>
  {:else if slowPhase && !slowSnoozed && !minimized}
    <div class="slow-banner" role="status" aria-live="polite">
      <span>{slowBannerText(slowPhase)}</span>
      <div class="slow-banner-actions">
        <button type="button" class="slow-wait" onclick={waitOnSlowGame}>Wait</button>
        <button type="button" class="slow-stop" onclick={stopSlowGame}>Stop</button>
      </div>
    </div>
  {/if}

  {#if touchMode && !gestureMode && !pointsMode && ready && !failure && !showSessionIssue && !paused && !minimized && !netModalOpen}
    <div
      class="stick"
      role="group"
      aria-label="Move"
      ontouchstart={onStickStart}
      ontouchmove={onStickMove}
      ontouchend={onStickEnd}
      ontouchcancel={onStickEnd}
    >
      <div class="knob" style="transform: translate({touchStickX}px, {touchStickY}px)"></div>
    </div>
    <div class="touch-actions">
      {#if isShooterTouch}
        <button
          class="pad"
          aria-label="Fire"
          ontouchstart={(e) => {
            e.preventDefault()
            touchAction('mine', true)
          }}
          ontouchend={() => touchAction('mine', false)}
          ontouchcancel={() => touchAction('mine', false)}>Fire</button
        >
        <button
          class="pad"
          aria-label={shooterTouch.secondaryAria}
          ontouchstart={(e) => {
            e.preventDefault()
            touchAction('jump', true)
          }}
          ontouchend={() => touchAction('jump', false)}
          ontouchcancel={() => touchAction('jump', false)}>{shooterTouch.secondaryLabel}</button
        >
        <button
          class="pad small"
          aria-label="Next weapon"
          ontouchstart={(e) => {
            e.preventDefault()
            touchAction('next', true)
          }}>Weap</button
        >
        <button
          class="pad small"
          aria-label={shooterTouch.mapsAria}
          ontouchstart={(e) => {
            e.preventDefault()
            touchAction('maps', true)
          }}
          ontouchend={() => touchAction('maps', false)}
          ontouchcancel={() => touchAction('maps', false)}>{shooterTouch.mapsLabel}</button
        >
        <button
          class="pad small"
          aria-label={shooterTouch.tabAria}
          ontouchstart={(e) => {
            e.preventDefault()
            touchAction('scores', true)
          }}
          ontouchend={() => touchAction('scores', false)}
          ontouchcancel={() => touchAction('scores', false)}>{shooterTouch.tabLabel}</button
        >
      {:else}
        <button
          class="pad"
          aria-label="Mine"
          ontouchstart={(e) => {
            e.preventDefault()
            touchAction('mine', true)
          }}
          ontouchend={() => touchAction('mine', false)}
          ontouchcancel={() => touchAction('mine', false)}>Mine</button
        >
        <button
          class="pad"
          aria-label="Place"
          ontouchstart={(e) => {
            e.preventDefault()
            touchAction('place', true)
          }}
          ontouchend={() => touchAction('place', false)}
          ontouchcancel={() => touchAction('place', false)}>Place</button
        >
        <button
          class="pad"
          aria-label="Jump"
          ontouchstart={(e) => {
            e.preventDefault()
            touchAction('jump', true)
          }}
          ontouchend={() => touchAction('jump', false)}
          ontouchcancel={() => touchAction('jump', false)}>Jump</button
        >
        <button
          class="pad small"
          aria-label="Inventory"
          ontouchstart={(e) => {
            e.preventDefault()
            touchAction('bag', true)
          }}
          ontouchend={() => touchAction('bag', false)}
          ontouchcancel={() => touchAction('bag', false)}>Bag</button
        >
        <button
          class="pad small"
          aria-label="Next item"
          ontouchstart={(e) => {
            e.preventDefault()
            touchAction('next', true)
          }}>Slot</button
        >
      {/if}
    </div>
  {/if}
</div>

<dialog
  bind:this={hostDialog}
  onclose={() => {
    if (!netModalOpen || hostDialog.open) return
    netModalOpen = false
    pause(false)
  }}
  aria-label="Multiplayer"
>
  <div class="dlg-head">
    <h2>Multiplayer</h2>
    <button aria-label="Close" onclick={closeNetModal}><Icon name="close" /></button>
  </div>
  {#if worldTarget}
    <div class="status-pills">
      <span class="badge">
        {worldMode === 'mesh' ? 'Shared world' : netRole === ROLE_HOST ? 'Shared world · Hosting' : 'Shared world'}
      </span>
      <span class="badge listed">{netPeers + 1} {netPeers === 0 ? 'player' : 'players'}</span>
      {#if hasLinkStats(netLinkStats)}
        <span class="badge net-pill" data-testid="session-net-pill">
          {#if netLinkStats.rttMs !== undefined}<span class="lat-{latencyTone(netLinkStats.rttMs)}">{netLinkStats.rttMs} ms</span>{/if}
          {#if netLinkStats.rttMs !== undefined && netLinkStats.direct !== undefined}<span class="net-sep">·</span>{/if}
          {#if netLinkStats.direct !== undefined}<span class={netLinkStats.direct ? 'link-direct' : 'link-relay'}>{netLinkStats.direct ? 'Direct' : 'Relay'}</span>{/if}
        </span>
      {/if}
      {#if worldSyncNote}<span class="badge listed">{worldSyncNote}</span>{/if}
    </div>
    <p>
      {#if worldMode === 'mesh'}
        Anyone with this link can drop in anytime and edits stay in sync automatically.
      {:else if netRole === ROLE_HOST}
        Your browser is hosting this shared world. If you leave, another online player automatically takes over.
      {:else}
        Connected to this shared world. If the host leaves, another online player automatically takes over.
      {/if}
    </p>
    <div class="peers-list">
      <span class="sublabel">Players in session</span>
      {@render sessionPlayers()}
    </div>
    <label class="field">
      Shared world link
      <input readonly value={worldLink} onclick={(e) => (e.currentTarget as HTMLInputElement).select()} />
    </label>
    <div class="row">
      <button class="primary" onclick={copyWorldLink}><CopyLabel copied={worldCopied} label="Copy world link" /></button>
      <button class="secondary" onclick={() => void leaveSession(true)}>Play solo</button>
    </div>
  {:else if netRole === ROLE_HOST && netStatus === 'hosting'}
    <div class="status-pills">
      <span class="badge">{accessLabel(activeAccess)}</span>
      <span class="badge listed">{netPeers + 1} / {activeMaxPlayers} players</span>
      {#if hasLinkStats(netLinkStats)}
        <span class="badge net-pill" data-testid="session-net-pill">
          {#if netLinkStats.rttMs !== undefined}<span class="lat-{latencyTone(netLinkStats.rttMs)}">{netLinkStats.rttMs} ms</span>{/if}
          {#if netLinkStats.rttMs !== undefined && netLinkStats.direct !== undefined}<span class="net-sep">·</span>{/if}
          {#if netLinkStats.direct !== undefined}<span class={netLinkStats.direct ? 'link-direct' : 'link-relay'}>{netLinkStats.direct ? 'Direct' : 'Relay'}</span>{/if}
        </span>
      {/if}
      {#if hostListed}<span class="badge listed">Listed in Open sessions</span>{/if}
    </div>
    <p>
      Your browser is hosting this world ({netPeers + 1} / {activeMaxPlayers} players). Keep this tab open while friends play.
    </p>
    {#if gameMaxPlayers > 2}
      <div class="cap-box compact">
        <div class="cap-head">
          <label for="live-max-players">Max players</label>
          <div class="cap-input-wrap">
            <input
              id="live-max-players"
              type="number"
              min="2"
              max={gameMaxPlayers}
              value={activeMaxPlayers}
              onchange={(e) => setLiveMaxPlayers(Number((e.currentTarget as HTMLInputElement).value))}
            />
            <span class="cap-max">/ {gameMaxPlayers}</span>
          </div>
        </div>
      </div>
    {/if}
    <label class="field">
      Invite link
      <input readonly value={inviteUrl} onclick={(e) => (e.currentTarget as HTMLInputElement).select()} />
    </label>
    {#if inMultiplayer}
      <div class="peers-list">
        <span class="sublabel">Connected players</span>
        {@render sessionPlayers()}
      </div>
    {/if}
    <div class="row">
      <button class="primary" onclick={copyInvite}><CopyLabel copied={inviteCopied} label="Copy invite" /></button>
      <button class="secondary" onclick={() => void leaveSession(false)}>Stop hosting</button>
    </div>
    <div class="row">
      <button class="secondary" onclick={() => void leaveSession(true)}>Play solo</button>
    </div>
    <p class="native-tip">Play solo ends the session for everyone and reopens your solo game.</p>
    <p class="native-tip">
      Want much faster gameplay, background hosting, direct connections, or offline LAN play? Use the <a href={NATIVE_DESKTOP_APP_URL} target="_blank" rel="noreferrer">desktop app</a>.
    </p>
  {:else if netRole === ROLE_CLIENT}
    <div class="status-pills">
      <span class="badge">Connected</span>
      <span class="badge listed">{netPeers + 1} {netPeers === 0 ? 'player' : 'players'}</span>
      {#if hasLinkStats(netLinkStats)}
        <span class="badge net-pill" data-testid="session-net-pill">
          {#if netLinkStats.rttMs !== undefined}<span class="lat-{latencyTone(netLinkStats.rttMs)}">{netLinkStats.rttMs} ms</span>{/if}
          {#if netLinkStats.rttMs !== undefined && netLinkStats.direct !== undefined}<span class="net-sep">·</span>{/if}
          {#if netLinkStats.direct !== undefined}<span class={netLinkStats.direct ? 'link-direct' : 'link-relay'}>{netLinkStats.direct ? 'Direct' : 'Relay'}</span>{/if}
        </span>
      {/if}
    </div>
    <p>Connected to host running {bundle.spec.title}.</p>
    {#if inviteUrl}
      <label class="field">
        Invite link
        <input readonly value={inviteUrl} onclick={(e) => (e.currentTarget as HTMLInputElement).select()} />
      </label>
    {/if}
    {#if inMultiplayer}
      <div class="peers-list">
        <span class="sublabel">Players in session</span>
        {@render sessionPlayers()}
      </div>
    {/if}
    <div class="row">
      {#if inviteUrl}
        <button class="primary" onclick={copyInvite}><CopyLabel copied={inviteCopied} label="Copy invite" /></button>
      {/if}
      <button class="secondary" onclick={() => void leaveSession(true)}>Play solo</button>
    </div>
  {:else}
    <div class="mp-tabs" role="tablist">
      <button
        role="tab"
        aria-selected={netTab === 'host'}
        class:active={netTab === 'host'}
        onclick={() => (netTab = 'host')}>Host</button
      >
      <button
        role="tab"
        aria-selected={netTab === 'world'}
        class:active={netTab === 'world'}
        onclick={() => (netTab = 'world')}>Shared world</button
      >
      <button
        role="tab"
        aria-selected={netTab === 'sessions'}
        class:active={netTab === 'sessions'}
        onclick={() => (netTab = 'sessions')}
      >
        Open sessions <SessionCount count={rankedOpenSessions.length} />
      </button>
    </div>
    <div class="mp-panel">
      {#if netTab === 'world'}
        <p>
          {#if preferredWorldMode() === 'mesh'}
            Create a persistent shared world. Anyone with the link can drop in anytime and edits sync automatically.
          {:else}
            Create a persistent shared world. An online player hosts automatically and hands over if they leave.
          {/if}
        </p>
        <div class="stack">
          <button class="primary" disabled={netStatus === 'connecting'} onclick={() => void startSharedWorld()}>
            {netStatus === 'connecting' ? 'Connecting…' : 'Create shared world'}
          </button>
        </div>
      {:else if netTab === 'host'}
        <p>Host directly from your browser—no separate game server needed.</p>
        <div class="access-grid" role="radiogroup" aria-label="Who can join">
          <button
            type="button"
            role="radio"
            aria-checked={hostAccess === 'link'}
            class="access-opt"
            class:selected={hostAccess === 'link'}
            onclick={() => (hostAccess = 'link')}
          >
            <strong>Invite link</strong>
            <span>Private · anyone with link</span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={hostAccess === 'open'}
            class="access-opt"
            class:selected={hostAccess === 'open'}
            onclick={() => (hostAccess = 'open')}
          >
            <strong>Open</strong>
            <span>Listed · anyone can join</span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={hostAccess === 'follows'}
            class="access-opt"
            class:selected={hostAccess === 'follows'}
            onclick={() => (hostAccess = 'follows')}
          >
            <strong>Follows</strong>
            <span>People you follow</span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={hostAccess === 'fof'}
            class="access-opt"
            class:selected={hostAccess === 'fof'}
            onclick={() => (hostAccess = 'fof')}
          >
            <strong>Friends of friends</strong>
            <span>Friends &amp; their friends</span>
          </button>
        </div>
        {#if (hostAccess === 'follows' || hostAccess === 'fof') && !account}
          <div class="sign-hint">
            <span>Sign in to limit access to your follows or friends of friends.</span>
            <button
              type="button"
              class="link-btn"
              onclick={() => {
                closeNetModal()
                social.show('friends')
              }}>Sign in</button
            >
          </div>
        {/if}
        {#if gameMaxPlayers > 2}
          <div class="cap-box">
            <div class="cap-head">
              <label for="host-max-players">Max players</label>
              <div class="cap-input-wrap">
                <input
                  id="host-max-players"
                  type="number"
                  min="2"
                  max={gameMaxPlayers}
                  value={hostMaxPlayers}
                  onchange={(e) => setHostMaxPlayers(Number((e.currentTarget as HTMLInputElement).value))}
                />
                <span class="cap-max">/ {gameMaxPlayers}</span>
              </div>
            </div>
            <div class="cap-presets" role="group" aria-label="Max player presets">
              {#each maxPlayerPresets(gameMaxPlayers) as preset}
                <button
                  type="button"
                  class="cap-chip"
                  class:selected={hostMaxPlayers === preset}
                  onclick={() => setHostMaxPlayers(preset)}>{preset}</button
                >
              {/each}
            </div>
          </div>
        {/if}
        <div class="stack">
          {#if !gamePermissions.networking}
            <p class="muted" data-testid="net-permission-note">
              Networking is off for this game. Hosting enables it — turn it off anytime in Permissions.
            </p>
          {/if}
          <button class="primary" disabled={netStatus === 'connecting'} onclick={() => startHosting()}>
            {netStatus === 'connecting' ? hostBusyNote || 'Connecting…' : 'Host online'}
          </button>
        </div>
        <p class="native-tip">
          For much faster gameplay, background hosting without tab throttling, direct connections, and offline LAN play, try the <a href={NATIVE_DESKTOP_APP_URL} target="_blank" rel="noreferrer">desktop app</a>.
        </p>
      {:else}
        <div class="sessions-head">
          <span class="sublabel">Open {bundle.spec.title} worlds</span>
          <button
            class="link-btn refresh-btn"
            disabled={loadingSessions || !sessionsGameKey}
            onclick={() => sessionsGameKey && startOpenSessions(sessionsGameKey)}
          >
            <StableLabel active={loadingSessions ? 'Checking…' : 'Refresh'} states={refreshSessionsStates} />
          </button>
        </div>
        {#if loadingSessions && !rankedOpenSessions.length}
          <p class="muted" role="status">Looking for open sessions…</p>
        {:else if rankedOpenSessions.length}
          <div class="sessions-list">
            {#each rankedOpenSessions as s (s.id)}
              <button class="session-row" onclick={() => joinOpenSession(s)}>
                <div class="session-info">
                  <div class="session-top">
                    <SessionHost session={s} />
                    <span class="badge" class:social={s.access !== 'open'}>{accessLabel(s.access)}</span>
                  </div>
                  <span class="session-sub">{s.players} / {s.maxPlayers} players</span>
                </div>
                <span class="join-tag">Join</span>
              </button>
            {/each}
          </div>
        {:else}
          <p class="muted" role="status">{sessionsMessage || 'No open sessions for this game yet.'}</p>
        {/if}
      {/if}
    </div>
  {/if}
  {#if netError}<p class="err" role="alert">{netError}</p>{/if}
</dialog>

<dialog
  bind:this={controlsDialog}
  oncancel={(e) => {
    if (rebindingAction) {
      e.preventDefault()
      rebindingAction = ''
    }
  }}
  onclose={() => {
    // The browser reports a close late. F1 may have opened Controls again by then.
    if (controlsDialog.open) return
    controlsModalOpen = false
    rebindingAction = ''
    pause(false)
  }}
  aria-label="Controls"
>
  <div class="dlg-head">
    <h2>Controls</h2>
    <button aria-label="Close" onclick={closeControlsModal}><Icon name="close" /></button>
  </div>
  <p class="controls-note">
    {#if bundle.spec.controls.length}
      Select an action and press a key. Assigned keys swap. Changes apply immediately on this device.
    {/if}
    {#if keyboardLockSupported}
      Fullscreen captures Esc taps for the game (hold Esc to exit).
    {:else}
      Use the Esc alias or Send Esc when the browser captures Esc.
    {/if}
  </p>
  {#if bundle.spec.pointerLock}
    <div class="sens-card">
      <div class="sens-head">
        <label for="sandbox-mouse-sensitivity">Mouse sensitivity</label>
        <div class="sens-meta">
          <span class="sens-val">{formatMouseSensitivity(mouseSensitivity)}</span>
          <button
            type="button"
            class="sens-reset"
            disabled={mouseSensitivity === DEFAULT_MOUSE_SENSITIVITY}
            onclick={resetMouseSensitivity}>Reset</button
          >
        </div>
      </div>
      <input
        id="sandbox-mouse-sensitivity"
        class="sens-range"
        type="range"
        aria-label="Mouse sensitivity"
        min={MOUSE_SENSITIVITY_MIN}
        max={MOUSE_SENSITIVITY_MAX}
        step={MOUSE_SENSITIVITY_STEP}
        value={mouseSensitivity}
        oninput={onMouseSensitivityInput}
      />
    </div>
  {/if}
  <div class="binds">
    <button
      class="bind-row"
      class:listening={rebindingAction === ESCAPE_ALIAS_ACTION}
      onclick={() => (rebindingAction = rebindingAction === ESCAPE_ALIAS_ACTION ? '' : ESCAPE_ALIAS_ACTION)}
    >
      <span>Game Esc alias</span>
      <kbd>{rebindingAction === ESCAPE_ALIAS_ACTION ? 'Press key · Backspace clears' : formatKeyLabel(escapeAlias)}</kbd>
    </button>
    {#each bundle.spec.controls as binding}
      <button
        class="bind-row"
        class:listening={rebindingAction === binding.action}
        onclick={() => (rebindingAction = rebindingAction === binding.action ? '' : binding.action)}
      >
        <span>{binding.action}</span>
        <kbd>{rebindingAction === binding.action ? 'Press key…' : formatKeyLabel(actionToKey[binding.action] ?? binding.key)}</kbd>
      </button>
    {/each}
  </div>
  {#if !touchMode}
    <div class="host-keys" data-testid="host-keys">
      {#if escapeAlias !== 'F1'}<span><kbd>F1</kbd>Controls</span>{/if}
      <span><kbd>Shift+Tab</kbd>Overlay</span>
      {#if bundle.spec.multiplayer}
        {#if !keyOverrides.KeyT && escapeAlias !== 'KeyT'}<span><kbd>T</kbd>Chat</span>{/if}
        {#if micMode === 'ptt' && !keyOverrides.KeyV && escapeAlias !== 'KeyV'}<span><kbd>V</kbd>Push to talk</span>{/if}
      {/if}
    </div>
  {/if}
  <div class="row">
    <button class="secondary" onclick={sendGameEscape}>Send Esc</button>
    <button class="secondary" onclick={resetKeyBindings}>Reset</button>
    <button class="primary" onclick={closeControlsModal}>Done</button>
  </div>
</dialog>

<dialog
  bind:this={savesDialog}
  onclose={() => {
    if (!savesModalOpen || savesDialog.open) return
    savesModalOpen = false
    pause(false)
  }}
  aria-label="Saves"
>
  <div class="dlg-head">
    <h2>Saves</h2>
    <button aria-label="Close" onclick={closeSavesModal}><Icon name="close" /></button>
  </div>
  <p>
    Progress saves on this device{account ? ` for ${account.name || 'your profile'}` : ''}. Pin a copy to keep it through future saves.
  </p>
  <div class="row">
    <button class="primary" disabled={saveBusy || netRole === ROLE_CLIENT} onclick={saveNow}>Save now</button>
    <button class="secondary" disabled={saveBusy || netRole === ROLE_CLIENT} onclick={pinSave}>Pin copy</button>
  </div>
  {#if pins.length && pinOwner === account?.pubkey}
    <section class="local-pins" aria-label="Pinned saves">
      <strong>Pinned on this device</strong>
      {#each pins as pin (pin.key)}
        <div class="pin-row">
          <span>
            {new Date(pin.root.updatedAt * 1000).toLocaleDateString(undefined, { dateStyle: 'medium' })}
            <small>
              {new Date(pin.root.updatedAt * 1000).toLocaleTimeString(undefined, { timeStyle: 'short' })}
              · {pin.root.size && pin.root.size < 1024 ? pin.root.size + ' B' : Math.ceil((pin.root.size ?? 0) / 1024) + ' KiB'}
            </small>
          </span>
          {#if pendingPin?.key === pin.key}
            {@const restore = pendingPin.restore}
            {#if restore && worldStore}<small>Restoring may replace progress for everyone in this shared world.</small>{/if}
            <button class="secondary" disabled={saveBusy || (restore && netRole === ROLE_CLIENT)} onclick={() => applyPin(pin, restore)}>
              {restore ? 'Replace progress' : 'Remove pin'}
            </button>
            <button class="secondary" onclick={() => pendingPin = undefined}>Cancel</button>
          {:else}
            <button class="secondary" disabled={saveBusy || netRole === ROLE_CLIENT} onclick={() => pendingPin = { key: pin.key, restore: true }}>Restore</button>
            <button class="secondary" disabled={saveBusy} onclick={() => pendingPin = { key: pin.key, restore: false }}>Unpin</button>
          {/if}
        </div>
      {/each}
    </section>
  {/if}
  {#if !worldStore && netRole === ROLE_SOLO && (activeDatadirGrant || compatibleSaves.length > 0)}
    <section class="local-pins" aria-label="Shared save folder" data-testid="saves-shared-folder">
      {#if activeDatadirGrant}
        <strong>Shared save folder</strong>
        <div class="pin-row">
          <span>
            Using saves from <b dir="auto">{activeDatadirGrant.targetTitle}</b>
            <small>Progress stays in sync with that game. Disconnect anytime to use separate saves.</small>
          </span>
          <button
            class="secondary"
            disabled={saveBusy}
            data-testid="saves-disconnect-shared"
            onclick={disconnectSharedSaveFolder}
          >
            Separate
          </button>
        </div>
      {:else}
        {@const matched = compatibleSaves.filter((s) => s.formatMatch)}
        {@const visibleSources = matched.length > 0 && !showOtherSaves ? matched : showOtherSaves ? compatibleSaves : []}
        {#if matched.length > 0}
          <strong>Compatible saves on this device</strong>
          {#each visibleSources as src (src.slot)}
            <div class="pin-row" data-testid={`saves-compat-${src.slot}`}>
              <span>
                <b dir="auto">{src.title}</b>
                <small>
                  {new Date(src.updatedAt * 1000).toLocaleDateString(undefined, { dateStyle: 'medium' })}
                  {#if src.size} · {src.size < 1024 ? src.size + ' B' : Math.ceil(src.size / 1024) + ' KiB'}{/if}
                </small>
              </span>
              <button class="secondary" disabled={saveBusy} onclick={() => copyFromCompatibleSave(src)}>Copy here</button>
              <button class="secondary" disabled={saveBusy} onclick={() => shareCompatibleSaveFolder(src)}>Share live</button>
              <button class="secondary" disabled={saveBusy} aria-label={`Dismiss ${src.title}`} onclick={() => dismissCompatibleSource(src)}>Hide</button>
            </div>
          {/each}
          {#if compatibleSaves.length > matched.length}
            <div class="pin-row">
              <button class="secondary" onclick={() => (showOtherSaves = !showOtherSaves)}>
                {showOtherSaves ? 'Show compatible only' : 'Show other games'}
              </button>
            </div>
          {/if}
        {:else}
          <div class="pin-row">
            <span>
              Use saves from another game
              <small>Copy or share another version’s saves on this device.</small>
            </span>
            <button class="secondary" onclick={() => (showOtherSaves = !showOtherSaves)}>
              {showOtherSaves ? 'Hide' : 'Choose…'}
            </button>
          </div>
          {#if showOtherSaves}
            {#each compatibleSaves as src (src.slot)}
              <div class="pin-row">
                <span>
                  <b dir="auto">{src.title}</b>
                  <small>
                    {new Date(src.updatedAt * 1000).toLocaleDateString(undefined, { dateStyle: 'medium' })}
                    {#if src.size} · {src.size < 1024 ? src.size + ' B' : Math.ceil(src.size / 1024) + ' KiB'}{/if}
                  </small>
                </span>
                <button class="secondary" disabled={saveBusy} onclick={() => copyFromCompatibleSave(src)}>Copy here</button>
                <button class="secondary" disabled={saveBusy} onclick={() => shareCompatibleSaveFolder(src)}>Share live</button>
              </div>
            {/each}
          {/if}
        {/if}
      {/if}
    </section>
  {/if}
  <div class="row">
    <button class="secondary" disabled={saveBusy} onclick={exportSaveFile}>Export</button>
    <button class="secondary" disabled={saveBusy || netRole === ROLE_CLIENT} onclick={() => saveFileInput.click()}
      >Import</button
    >
    <input type="file" hidden bind:this={saveFileInput} onchange={importSaveFile} />
  </div>
  <div class="stack">
    <button
      class="secondary"
      disabled={saveBusy || !account || netRole === ROLE_CLIENT}
      onclick={syncCloud}
    >
      {account ? 'Sync encrypted cloud save' : 'Sign in for encrypted cloud saves'}
    </button>
    {#if account}
      <button class="secondary" disabled={saveBusy || netRole === ROLE_CLIENT} onclick={restoreCloud}>
        Restore from cloud
      </button>
    {/if}
  </div>
  {#if snapshotLink}
    <label class="field">
      Encrypted snapshot link (anyone with this link can load a copy)
      <input readonly value={snapshotLink} onclick={(e) => (e.currentTarget as HTMLInputElement).select()} />
    </label>
    <div class="row">
      <button class="primary" onclick={copySnapshot}><CopyLabel copied={snapshotCopied} label="Copy snapshot link" /></button>
    </div>
  {/if}
  {#if saveMessage}<p role="status">{saveMessage}</p>{/if}
</dialog>

<Community
  bind:this={social}
  bind:account
  {pause}
  overlayOnly
  manageOverlayKey={false}
  disabled={minimized}
  game={bundle.spec.title}
  link={worldLink || inviteUrl || baseLink}
  sessionViewer={sessionViewerPubkey}
  inviteMode={worldLink || inviteUrl ? 'session' : netStatus === 'connected' ? 'guest' : 'game'}
  setupMultiplayer={bundle.spec.multiplayer && netRole === ROLE_SOLO ? () => openNetModal() : undefined}
  sessionChat={sessionChatBinding}
  onOpenProfile={(pk, fallbackName) => openPlayerProfile(pk, fallbackName ?? '')}
/>

{#if profileCardPubkey}
  {#await import('../ProfileCard.svelte') then { default: ProfileCard }}
    <ProfileCard
      pubkey={profileCardPubkey}
      viewer={effectiveViewer}
      fallbackName={profileCardFallback}
      friendRequestState={profileCardPubkey
        ? friendRequestStateFor(
            profileCardPubkey,
            new Set([...$userRelations.mutualFavorites, ...$friendChatStore.friends]),
            sentFriendRequests,
            incomingFriendRequests,
          )
        : 'none'}
      onSendFriendRequest={profileCardPubkey && canSessionFriend(profileCardPubkey)
        ? sendSessionFriendRequest
        : undefined}
      onAcceptFriendRequest={profileCardPubkey && incomingFriendRequests.has(profileCardPubkey)
        ? acceptSessionFriendRequest
        : undefined}
      onIgnoreFriendRequest={profileCardPubkey && incomingFriendRequests.has(profileCardPubkey)
        ? ignoreSessionFriendRequest
        : undefined}
      onClose={closePlayerProfile}
      onSignIn={() => social?.show('friends')}
      onMessage={(pk) => {
        profileCardPubkey = null
        social?.openDirectMessage(pk)
      }}
    />
  {:catch}
    <dialog open aria-label="Player profile" class="modal">
      <p role="alert">Couldn’t load profile. Reload after your game if Iris Games updated.</p>
      <div class="modal-actions">
        <button type="button" onclick={closePlayerProfile}>Close</button>
      </div>
    </dialog>
  {/await}
{/if}

{#if pickResolve}
  {#await import('../items/Items.svelte') then { default: Items }}
    <Items {account} game={bundle.spec.title} rigs={pickRigs} finish={finishPick}/>
  {:catch}
    <dialog open><button onclick={() => finishPick()}>Item catalog unavailable · Return to game</button></dialog>
  {/await}
{/if}
{#if uploadResolve && uploadRequest}
  {#await import('./UploadFile.svelte') then { default: UploadFile }}
    <UploadFile
      game={bundle.spec.title}
      request={uploadRequest}
      sharesWithPlayers={inMultiplayer && p2pActivity.getBudget().canServePeer('session')}
      resolveSigner={resolveUploadSigner}
      finish={finishUpload}
    />
  {:catch}
    <dialog open><button onclick={() => finishUpload()}>File upload unavailable · Return to game</button></dialog>
  {/await}
{/if}
<PermissionsModal
  open={permissionsModalOpen}
  gameTitle={bundle.spec.title}
  permissions={gamePermissions}
  {remembered}
  onForget={forgetPermission}
  {extraUsedBytes}
  {extraQuotaBytes}
  promptKind={activePromptKind}
  onToggle={handleTogglePermission}
  onClearStorage={handleClearExtraStorage}
  onClose={closePermissionsModal}
  onResolvePrompt={resolvePermissionPrompt}
/>

<style>
  .stage {
    position: fixed;
    inset: 0;
    background: #0a0c18;
    overflow: hidden;
    user-select: none;
    touch-action: none;
  }
  canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    display: block;
  }
  .gl {
    outline: none;
  }
  .hud {
    pointer-events: none;
  }
  .ime-sink {
    position: fixed;
    left: -9999px;
    top: 0;
    width: 1px;
    height: 1px;
    opacity: 0;
    pointer-events: none;
  }
  .fps-counter {
    position: absolute;
    top: max(8px, env(safe-area-inset-top));
    left: max(8px, env(safe-area-inset-left));
    display: inline-flex;
    align-items: center;
    gap: 5px;
    pointer-events: none;
    padding: 3px 7px;
    background: #080b19c9;
    color: #fff;
    font: 600 12px/1.35 ui-monospace, monospace;
    border-radius: 6px;
  }
  .net-sep {
    opacity: 0.48;
  }
  .lat-good,
  .link-direct {
    color: #a8f5a2;
  }
  .lat-warn,
  .link-relay {
    color: #fbbf24;
  }
  .lat-bad {
    color: #f87171;
  }
  .peer-net {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-left: auto;
    flex: none;
    font: 600 11.5px/1.2 ui-monospace, monospace;
    white-space: nowrap;
  }
  .badge.net-pill {
    gap: 4px;
    background: #ffffff14;
    color: #e6e9f8;
    font-family: ui-monospace, monospace;
  }
  .overlay-scrim,
  .bar.behind {
    background: linear-gradient(90deg, #080a19eb, #090c20a6 64%, #0b1026bf);
  }
  .overlay-scrim {
    position: fixed;
    inset: 0;
    z-index: 4;
  }
  .bar {
    --edge: clamp(16px, 4vw, 72px);
    --vertical: clamp(14px, 4dvh, 48px);
    position: fixed;
    z-index: 6;
    inset: 0;
    display: flex;
    flex-direction: column;
    padding: max(var(--vertical), env(safe-area-inset-top)) max(var(--edge), env(safe-area-inset-right))
      max(var(--vertical), env(safe-area-inset-bottom)) max(var(--edge), env(safe-area-inset-left));
    gap: 14px;
    pointer-events: none;
    visibility: hidden;
    overflow: auto;
    overscroll-behavior: contain;
    color: #f4f5ff;
    touch-action: pan-y;
  }
  .bar.open,
  .bar :global(dialog[open]) {
    visibility: visible;
  }
  .bar.open :is(button, a, .overlay-players, .overlay-update-bar, .hint-toggle),
  .bar :global(button.glass),
  .bar :global(dialog[open]) {
    pointer-events: auto;
  }
  .bar-head,
  .brand,
  .utilities,
  .menu-hint {
    display: flex;
    align-items: center;
    gap: 9px;
  }
  .bar-head {
    order: -2;
  }
  .brand {
    margin-right: auto;
    font-weight: 720;
    font-size: 18px;
    white-space: nowrap;
  }
  .bar-head button {
    position: relative;
    padding: 0;
    width: 40px;
    height: 40px;
    background: #e2e8ff19;
    color: inherit;
  }
  .unread {
    position: absolute;
    top: -5px;
    right: -5px;
    color: #121b0b;
    background: var(--green);
    border-radius: 99px;
    padding: 3px 6px;
    font-size: 11px;
    font-weight: 650;
  }
  .menu-body {
    flex: 1 0 auto;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 20px;
  }
  .menu-rail {
    width: clamp(284px, 29vw, 390px);
    min-width: 0;
  }
  .playing {
    padding: 0 5px 16px;
  }
  .playing h2 {
    margin: 0;
    font-size: clamp(28px, 3.2vw, 44px);
    font-weight: 720;
    letter-spacing: -0.025em;
    line-height: 1.1;
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .playing span {
    display: flex;
    align-items: center;
    gap: 7px;
    margin-top: 6px;
    color: #d3d5e5;
    font-weight: 500;
    font-size: 14px;
  }
  .playing i {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--green);
  }
  .overlay-actions {
    display: grid;
    gap: 4px;
  }
  .overlay-actions button,
  .overlay-actions a {
    display: flex;
    align-items: center;
    justify-content: flex-start;
    gap: 14px;
    height: 46px;
    padding: 0 20px;
    border-radius: 999px;
    color: inherit;
    font-size: 16px;
    font-weight: 590;
    text-decoration: none;
  }
  .overlay-actions :global(svg:first-child) {
    width: 20px;
  }
  .overlay-actions :global(svg + svg),
  .overlay-actions kbd {
    margin-left: auto;
    opacity: 0.72;
  }
  .overlay-actions .resume {
    height: 50px;
    font-weight: 670;
    color: #101709;
    background: var(--green);
  }
  .overlay-actions .resume:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 2px #ffffff45;
  }
  .bar-head button:hover,
  .overlay-actions :is(a, button):hover,
  .overlay-actions :is(a, button):focus-visible,
  .utilities .utility:hover,
  .utilities :global(button.glass:hover) {
    background: #ffffff20;
  }
  .overlay-actions .resume:is(:hover, :focus-visible) {
    background: var(--green);
  }
  .overlay-actions .resume:hover {
    background: #e2ffa3;
  }
  .overlay-actions .confirm {
    background: #ff526225;
    color: #ffc2c4;
  }
  .menu-divider {
    height: 1px;
    background: #ffffff24;
    margin: 7px 0;
  }
  .bar kbd {
    font: 550 12px/1.35 var(--font-ui, sans-serif);
    padding: 0;
    border: 0;
    color: inherit;
    background: none;
    box-shadow: none;
  }
  .menu-hint {
    margin-right: auto;
    font-size: 13px;
    color: #c2c6dc;
    gap: 6px;
  }
  .menu-hint kbd {
    color: white;
    margin: 0;
    background: #ffffff10;
    border: 1px solid #ffffff20;
    border-radius: 999px;
    padding: 3px 9px;
  }
  .hint-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-left: 8px;
    padding-left: 10px;
    border-left: 1px solid #ffffff1a;
    color: #cfd5ec;
    font-size: 12.5px;
    cursor: pointer;
    user-select: none;
  }
  .hint-toggle input {
    width: 14px;
    height: 14px;
    margin: 0;
    accent-color: var(--green);
    cursor: pointer;
  }
  .utilities {
    justify-content: flex-end;
    flex-wrap: wrap;
    gap: 6px;
  }
  .utilities .utility,
  .utilities :global(button.glass) {
    padding: 0 13px;
    height: 40px;
    gap: 7px;
    font-size: 14px;
    background: #e2e8ff15;
    color: #f0f2ff;
    box-shadow: none;
    backdrop-filter: none;
  }
  .utilities :global(button.glass.signin) {
    background: var(--green);
    color: #101709;
    font-weight: 650;
  }
  .utilities :global(button.glass.signin:hover) {
    background: #e2ffa3;
    color: #101709;
  }
  .utilities .fps-toggle {
    font-weight: 650;
    font-size: 13px;
  }
  .utilities .fps-toggle[aria-pressed='true'] {
    background: #dcff8021;
    color: var(--green);
  }
  .utilities .utility.voice-on {
    border-color: #d5ff7878;
    background: #d5ff7816;
    color: var(--green);
  }
  .utilities .utility.voice-hot {
    border-color: #ff4f5e90;
    background: #ff4f5e24;
    color: #ffb8c2;
  }
  .utilities .utility.voice-off {
    color: #ffb8c5;
    border-color: #ff4f5e44;
  }
  .overlay-mic-bars {
    display: inline-flex;
    align-items: flex-end;
    gap: 2px;
    height: 13px;
    flex: none;
    opacity: 0.48;
    transition: opacity 90ms ease;
  }
  .overlay-mic-bars.active,
  .overlay-mic-bars.hot {
    opacity: 1;
  }
  .overlay-mic-bars i {
    display: block;
    width: 2.5px;
    height: 100%;
    border-radius: 999px;
    background: var(--green);
    transform-origin: bottom;
    transition: transform 70ms linear, background-color 90ms ease;
  }
  .overlay-mic-bars.hot i {
    background: #ff7a86;
  }
  .overlay-voice-err {
    font-size: 13px;
    color: #ffb8c5;
    padding: 0 6px;
  }
  .overlay-update-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    order: -1;
    align-self: flex-end;
    max-width: 100%;
    padding: 10px 12px 10px 14px;
    border-radius: 14px;
    border: 1px solid #d5ff7852;
    background: #d5ff7812;
  }
  .overlay-update-copy {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    font-size: 14px;
    font-weight: 550;
    color: #eaf7d2;
  }
  .overlay-update-copy :global(svg) {
    color: var(--green);
    flex: none;
  }
  .overlay-update-action {
    flex: none;
    height: 34px;
    padding: 0 13px;
    border-radius: 999px;
    border: 0;
    background: var(--green);
    color: #131c09;
    font-size: 13.5px;
    font-weight: 650;
    cursor: pointer;
  }
  .overlay-update-action:hover:not(:disabled) {
    background: white;
  }
  .overlay-update-action:disabled {
    opacity: 0.7;
    cursor: wait;
  }
  .roster-player.speaking,
  .roster-row.speaking,
  .overlay-player-row.speaking {
    border-color: #d5ff7888;
    box-shadow: 0 0 0 1px #d5ff7855;
    border-radius: 8px;
  }
  .speaking-tag {
    display: inline-flex;
    align-items: center;
    color: var(--green);
    flex: none;
  }
  .overlay-actions a:focus-visible {
    outline: 2px solid var(--green);
  }
  .session-roster {
    width: min(148px, 44vw);
    padding: 2px 6px;
    box-sizing: border-box;
    border-radius: 12px;
    color: white;
    background: #101528b3;
    font-size: 12px;
    line-height: 16px;
  }
  .roster-row {
    display: flex;
    align-items: center;
    gap: 4px;
    height: 30px;
  }
  .session-roster button {
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    opacity: 1;
    cursor: inherit;
    text-align: left;
  }
  .roster-player, .roster-count {
    display: flex;
    align-items: center;
    padding: 0 2px;
    height: 100%;
    border-radius: 8px;
  }
  .roster-player {
    flex: 1;
    justify-content: flex-start;
    min-width: 0;
    gap: 7px;
    overflow: hidden;
  }
  .session-roster button:enabled {
    cursor: pointer;
    pointer-events: auto;
  }
  .session-roster button:hover:enabled {
    background: #ffffff1a;
  }
  .session-roster .roster-count {
    flex: 0 0 24px;
    justify-content: center;
    color: #d3d5e0;
    font-variant-numeric: tabular-nums;
  }
  .roster-player bdi,
  .anonymous bdi {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .show-players {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 13px;
    cursor: pointer;
  }
  .show-players input {
    margin: 0;
    width: 16px;
    height: 16px;
    accent-color: #9cafff;
  }
  .overlay-players {
    width: min(410px, 50%);
    padding: 17px;
    min-width: 0;
    border: 1px solid #ffffff20;
    background: #171b30f5;
    border-radius: 18px;
  }
  .self {
    color: #e5e9f9;
  }
  .self .mini-tag {
    margin-left: auto;
  }
  .overlay-players-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 4px 12px;
    margin-bottom: 6px;
  }
  .overlay-players-list {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 5px;
    max-height: min(380px, 46dvh);
    overflow: auto;
    padding: 4px;
    margin: -4px;
  }
  .overlay-player-row {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 44px;
    box-sizing: border-box;
    padding: 4px 10px;
    border-radius: 12px;
    background: #ffffff0c;
    --pub-ring: #1d2038;
  }
  .anonymous {
    min-height: 48px;
  }
  .anonymous .guest-tag {
    margin-left: auto;
    color: #b9bdd4;
    font-size: 13px;
  }
  .guest-hint {
    margin: 0;
    font-size: 13px;
    color: #b9bdd4;
  }
  .friend-error {
    color: #ffbeb8;
    font-size: 14px;
    margin: 4px 0;
  }
  .request-label {
    color: #d5ff78;
    font-size: 13px;
  }
  .peer-profile-btn {
    display: flex;
    justify-content: flex-start;
    align-items: center;
    min-width: 0;
    flex: 1;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    padding: 0;
    text-align: left;
    cursor: pointer;
  }
  .peer-profile-btn:hover {
    opacity: 0.9;
  }
  .req-inline {
    display: flex;
    gap: 6px;
    flex: none;
  }
  .mini-btn {
    box-sizing: border-box;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    border: 1px solid #ffffff24;
    border-radius: 999px;
    padding: 0 10px;
    background: #ffffff14;
    color: white;
    font-weight: 600;
    height: 36px;
    gap: 4px;
    font-size: 13px;
    cursor: pointer;
    white-space: nowrap;
  }
  .mini-btn:not(.accent):hover {
    background: #ffffff28;
  }
  .mini-btn.accent {
    border-color: transparent;
    background: #d5ff78;
    color: #101222;
  }
  .peer-mute-btn {
    width: 32px;
    height: 32px;
    padding: 0;
    color: #cfd5ec;
  }
  .peer-mute-btn.is-muted {
    border-color: #f8717166;
    background: #f8717126;
    color: #fca5a5;
  }
  .peer-kick-btn {
    border-color: #f8717140;
    color: #fca5a5;
  }
  .peer-kick-btn:hover {
    border-color: #f8717188;
    background: #f8717126;
    color: #fecaca;
  }
  .overlay-player-row.muted-player > :not(.peer-mute-btn):not(.peer-kick-btn),
  .roster-player.muted-player {
    opacity: 0.65;
  }
  .muted-tag {
    display: inline-flex;
    align-items: center;
    color: #fca5a5;
    flex: none;
  }
  .mini-tag {
    flex: none;
    padding: 4px 9px;
    border-radius: 999px;
    background: #d5ff7822;
    color: #d5ff78;
    font-size: 11.5px;
    font-weight: 650;
  }
  .mini-tag.muted {
    background: #ffffff12;
    color: #b9bdd4;
  }
  .mini-tag.friend-status {
    box-sizing: border-box;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 36px;
    padding: 0 10px;
    border: 1px solid transparent;
    gap: 4px;
    font-size: 13px;
    font-weight: 600;
    white-space: nowrap;
  }
  @media (min-width: 880px) and (min-height: 530px) {
    .bar.behind {
      visibility: visible;
    }
  }
  @media (max-height: 610px), (max-width: 690px) {
    .bar {
      --vertical: 12px;
      --edge: 16px;
      gap: 10px;
      pointer-events: auto;
    }
    .playing {
      padding-bottom: 10px;
    }
    .playing h2 {
      font-size: 26px;
    }
    .overlay-actions :is(a, button) {
      height: 44px;
      font-size: 15px;
      gap: 10px;
      padding-inline: 12px;
    }
    .menu-divider {
      margin-block: 4px;
    }
    .overlay-players {
      padding: 12px;
    }
    .overlay-players-head strong {
      font-size: 14px;
    }
    .menu-hint {
      display: none;
    }
  }
  @media (max-width: 760px) {
    .overlay-player-row.requested {
      flex-wrap: wrap;
    }
    .requested .peer-profile-btn {
      flex-basis: 100%;
    }
  }
  @media (max-width: 690px) {
    .menu-body {
      flex-direction: column;
      justify-content: center;
      gap: 14px;
    }
    .menu-rail,
    .overlay-players {
      width: min(100%, 430px);
    }
    .utilities {
      justify-content: center;
    }
  }
  @media (pointer: coarse) {
    .bar-head button {
      width: 44px;
      height: 44px;
    }
    .utilities .utility,
    .utilities :global(button.glass) {
      height: 44px;
    }
  }
  @media (max-width: 520px) {
    .brand span {
      display: none;
    }
    .bar-head {
      gap: 5px;
    }
    .utilities .utility,
    .utilities :global(button.glass) {
      padding: 0 10px;
    }
  }
  @media (max-width: 366px) {
    .bar {
      --edge: 10px;
    }
    .bar-head button {
      width: 40px;
      height: 42px;
    }
  }
  @media (max-height: 455px) and (min-width: 560px) {
    .bar {
      --vertical: 9px;
      gap: 6px;
    }
    .menu-body {
      flex-direction: row;
      align-items: flex-start;
      justify-content: space-between;
    }
    .menu-rail {
      width: min(100%, 530px);
    }
    .playing {
      display: flex;
      gap: 14px;
      align-items: center;
      flex-wrap: wrap;
      padding-bottom: 6px;
    }
    .playing h2 {
      font-size: 22px;
    }
    .playing span {
      margin: 0;
    }
    .overlay-actions {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .overlay-actions :is(a, button) {
      height: 40px;
    }
    .overlay-actions kbd,
    .menu-divider {
      display: none;
    }
    .menu-body:has(.overlay-players) .menu-rail {
      width: 55%;
    }
    .menu-body:has(.overlay-players) .overlay-actions :is(a, button) {
      font-size: 13px;
      gap: 6px;
      padding-inline: 7px;
    }
    .overlay-players-list {
      max-height: 100px;
    }
  }
  .overlay {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    background: #080a18c8;
    z-index: 10;
  }
  .slow-banner {
    position: absolute;
    top: max(12px, env(safe-area-inset-top));
    left: 50%;
    transform: translateX(-50%);
    z-index: 9;
    display: inline-flex;
    align-items: center;
    gap: 12px;
    max-width: calc(100vw - 24px);
    padding: 8px 10px 8px 14px;
    border-radius: 999px;
    background: #14172feb;
    border: 1px solid #ffffff28;
    box-shadow: 0 10px 28px #00000070;
    backdrop-filter: blur(10px);
    color: #fff;
    font-size: 13.5px;
    font-weight: 550;
  }
  .slow-banner-actions {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex: none;
  }
  .slow-banner button {
    border: 1px solid #ffffff24;
    border-radius: 999px;
    height: 30px;
    min-height: 0;
    padding: 0 12px;
    font: inherit;
    font-size: 12.5px;
    line-height: 1;
    font-weight: 600;
    cursor: pointer;
  }
  .slow-wait {
    background: #ffffff14;
    color: #fff;
  }
  .slow-wait:hover,
  .slow-wait:focus-visible {
    background: #ffffff24;
  }
  .slow-stop {
    background: #f8717126;
    border-color: #f8717166;
    color: #fecaca;
  }
  .slow-stop:hover,
  .slow-stop:focus-visible {
    background: #f871713d;
    color: #fff;
  }
  .card {
    box-sizing: border-box;
    background: #14172f;
    border: 1px solid #ffffff24;
    border-radius: 20px;
    padding: 24px;
    width: min(380px, 90vw);
    max-height: calc(100dvh - 32px);
    overflow-y: auto;
    color: white;
    text-align: center;
  }
  .card.issue-card {
    width: min(440px, 92vw);
  }
  .card h2 {
    margin: 0 0 10px;
  }
  .card p {
    color: #c5c9e4;
    margin: 0 0 18px;
  }
  .issue-sessions {
    margin: 0 0 16px;
    padding: 12px;
    min-height: 86px;
    border-radius: 15px;
    background: #ffffff07;
    border: 1px solid #ffffff14;
    text-align: left;
  }
  .issue-sessions.spaced {
    margin-top: 16px;
  }
  .issue-sessions-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 8px;
  }
  .issue-sessions-list {
    max-height: min(210px, 32dvh);
  }
  .card p.issue-sessions-note {
    margin: 0;
    font-size: 13.5px;
    color: #a8add0;
  }
  .card p.save-recovery-note {
    margin: -8px 0 18px;
    font-size: 13.5px;
    color: #a8add0;
  }
  .card .row {
    flex-wrap: wrap;
  }
  .card .row > * {
    min-width: 120px;
  }
  .card.issue-card .row > .primary {
    flex: 1 0 100%;
  }
  .card-links {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: center;
    gap: 8px 18px;
    margin-top: 16px;
    padding-top: 14px;
    border-top: 1px solid #ffffff16;
  }
  .card-links a {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 36px;
    padding: 0 6px;
    color: #c5c9e4;
    font-size: 14px;
    font-weight: 550;
    text-decoration: none;
    border-radius: 10px;
  }
  .card-links a:hover,
  .card-links a:focus-visible {
    color: white;
    text-decoration: underline;
    text-underline-offset: 3px;
  }
  dialog,
  .bar :global(dialog),
  :global(.iris-player-scope dialog.game-sheet) {
    box-sizing: border-box;
    background: #14162d;
    border: 1px solid #ffffff24;
    border-radius: 20px;
    color: white;
    width: min(460px, 94vw);
    margin: auto max(4vw, env(safe-area-inset-right)) auto auto;
    max-height: calc(100dvh - 48px);
    overscroll-behavior: contain;
    padding: 22px;
    font:
      450 15px/1.45 var(--font-ui, 'Outfit Variable', 'Outfit Fallback', sans-serif);
  }
  .local-pins {
    margin-top: 16px;
    padding: 12px;
    border-radius: 14px;
    background: #080a1666;
    font-size: 14px;
  }
  .pin-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    margin-top: 10px;
    gap: 6px;
  }
  .pin-row span { flex: 1 1 124px; }
  .pin-row small { display: block; color: #b7bfda; }
  .pin-row .secondary { flex: none; min-height: 38px; padding: 0 12px; }
  @media (max-width: 430px) {
    .pin-row span { flex: 1 0 100%; }
    .pin-row .secondary { flex: auto; }
  }
  .mp-panel {
    min-height: 270px;
  }
  .native-tip {
    margin: 12px 0 0;
    font-size: 12.5px;
    line-height: 1.45;
    color: #9ba1c6;
  }
  .native-tip a {
    color: #d5ff78;
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .refresh-btn {
    min-width: 84px;
    text-align: center;
  }
  dialog::backdrop,
  .bar :global(dialog)::backdrop,
  :global(.iris-player-scope dialog.game-sheet)::backdrop {
    background: #04071b94;
    backdrop-filter: none;
  }
  @media (max-width: 879px), (max-height: 529px) {
    dialog,
    .bar :global(dialog),
    :global(.iris-player-scope dialog.game-sheet) {
      width: min(510px, 100vw);
      max-width: 100vw;
      margin: auto auto 0;
      padding: 18px max(16px, env(safe-area-inset-right)) max(18px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left));
      max-height: calc(100dvh - max(10px, env(safe-area-inset-top)));
      border-radius: 20px 20px 0 0;
    }
  }
  @media (prefers-reduced-motion: no-preference) {
    .bar.open .menu-body,
    dialog[open],
    :global(.iris-player-scope dialog.game-sheet[open]) {
      animation: reveal-panel 130ms ease-out;
    }
    @keyframes reveal-panel {
      from { opacity: 0; transform: translateY(5px); }
    }
  }
  dialog .dlg-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 14px;
  }
  dialog .dlg-head h2 {
    margin: 0;
    font-size: 22px;
  }
  dialog .dlg-head button {
    background: #ffffff10;
    border: 0;
    color: white;
    border-radius: 50%;
    width: 34px;
    height: 34px;
    display: grid;
    place-items: center;
    cursor: pointer;
  }
  .field {
    display: block;
    color: #b7bcd9;
    font-size: 13px;
    margin: 12px 0;
  }
  .field input {
    display: block;
    width: 100%;
    box-sizing: border-box;
    margin-top: 6px;
    padding: 10px 12px;
    border-radius: 12px;
    background: #080a16;
    border: 1px solid #ffffff28;
    color: white;
    font: inherit;
  }
  .row,
  .stack {
    display: flex;
    gap: 10px;
    margin-top: 14px;
  }
  .stack {
    flex-direction: column;
  }
  .primary,
  .secondary {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 42px;
    padding: 0 18px;
    border-radius: 22px;
    border: 0;
    font: inherit;
    font-weight: 600;
    cursor: pointer;
    text-decoration: none;
    flex: 1;
  }
  .primary {
    background: var(--green);
    color: #131524;
  }
  .secondary {
    background: #ffffff15;
    color: white;
  }
  .err {
    color: #ff92a8;
    margin-top: 12px;
  }
  .mp-tabs {
    display: flex;
    gap: 6px;
    padding: 4px;
    border-radius: 14px;
    background: #0a0c19;
    margin-bottom: 14px;
  }
  .mp-tabs button {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    flex: 1;
    height: 36px;
    border: 0;
    border-radius: 10px;
    background: transparent;
    color: #adb1cb;
    font: inherit;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
  }
  .mp-tabs button:last-child {
    flex: 1.3;
  }
  @media (max-width: 400px) {
    .mp-tabs button {
      font-size: 12px;
      padding: 0 2px;
    }
    .mp-tabs button:first-child {
      flex: 0.7;
    }
  }
  .mp-tabs button.active {
    background: #232746;
    color: white;
  }
  .access-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
    margin: 12px 0;
  }
  .access-opt {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    padding: 10px 12px;
    border-radius: 12px;
    border: 1px solid #ffffff1c;
    background: #ffffff08;
    color: white;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .access-opt strong {
    font-size: 14px;
  }
  .access-opt span {
    font-size: 12px;
    color: #adb1cb;
    line-height: 1.25;
  }
  .access-opt.selected {
    border-color: var(--green);
    background: #d5ff7816;
  }
  .cap-box {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px 12px;
    border-radius: 12px;
    border: 1px solid #ffffff1c;
    background: #ffffff08;
    margin: 0 0 12px;
  }
  .cap-box.compact {
    padding: 7px 12px;
    margin: 4px 0 10px;
  }
  .cap-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .cap-head label {
    font-size: 13px;
    font-weight: 600;
    color: #e2e5f5;
  }
  .cap-input-wrap {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .cap-input-wrap input {
    width: 54px;
    padding: 4px 6px;
    border-radius: 8px;
    border: 1px solid #ffffff24;
    background: #0e101c;
    color: white;
    font: inherit;
    font-size: 13px;
    font-weight: 600;
    text-align: center;
    appearance: textfield;
    -moz-appearance: textfield;
  }
  .cap-input-wrap input::-webkit-inner-spin-button,
  .cap-input-wrap input::-webkit-outer-spin-button {
    -webkit-appearance: none;
    margin: 0;
  }
  .cap-max {
    font-size: 12px;
    color: #9ba0be;
  }
  .cap-presets {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .cap-chip {
    flex: 1 1 0;
    min-width: 40px;
    padding: 5px 8px;
    border-radius: 8px;
    border: 1px solid #ffffff1c;
    background: #ffffff0a;
    color: #cfd3ea;
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }
  .cap-chip.selected {
    border-color: var(--green);
    background: #d5ff7822;
    color: var(--green);
  }
  .sign-hint {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 9px 12px;
    border-radius: 12px;
    background: #3ec1ff16;
    border: 1px solid #3ec1ff33;
    color: #cdefff;
    font-size: 13px;
    margin-bottom: 10px;
  }
  .link-btn {
    background: #ffffff14;
    border: 0;
    border-radius: 999px;
    padding: 5px 12px;
    color: var(--green);
    font: inherit;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    flex: none;
  }
  .status-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 8px;
  }
  .badge {
    display: inline-flex;
    align-items: center;
    padding: 3px 9px;
    border-radius: 99px;
    font-size: 12px;
    font-weight: 600;
    background: #d5ff7822;
    color: var(--green);
  }
  .badge.social,
  .badge.listed {
    background: #3ec1ff22;
    color: #7cd5ff;
  }
  .sublabel {
    font-size: 13px;
    color: #adb1cb;
    font-weight: 550;
  }
  .peers-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 10px 0;
  }
  .sessions-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 10px;
  }
  .sessions-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    max-height: 44dvh;
    overflow: auto;
  }
  .session-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    width: 100%;
    padding: 10px 12px;
    border-radius: 13px;
    border: 1px solid #ffffff16;
    background: #ffffff08;
    color: white;
    font: inherit;
    text-align: left;
    cursor: pointer;
    --pub-ring: #1d2038;
  }
  .session-row:hover {
    background: #ffffff15;
    border-color: #d5ff7866;
  }
  .session-info {
    min-width: 0;
    flex: 1;
  }
  .session-top {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .session-sub {
    display: block;
    font-size: 12px;
    color: #adb1cb;
    margin-top: 4px;
  }
  .join-tag {
    color: var(--green);
    font-size: 14px;
    font-weight: 650;
    flex: none;
  }
  .muted {
    color: #adb1cb;
    font-size: 14px;
  }
  .controls-note {
    color: #b7bcd9;
    font-size: 13px;
    margin: 0 0 10px;
  }
  .sens-card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 14px;
    margin: 10px 0 0;
    border-radius: 12px;
    border: 1px solid #ffffff1c;
    background: #ffffff0a;
  }
  .sens-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    min-height: 24px;
    font-size: 14px;
  }
  .sens-meta {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .sens-val {
    min-width: 42px;
    text-align: right;
    font-variant-numeric: tabular-nums;
    font-weight: 600;
    color: var(--green);
  }
  .sens-reset {
    height: auto;
    min-height: 0;
    padding: 3px 9px;
    border-radius: 8px;
    border: 1px solid #ffffff28;
    background: #080a16;
    color: #d6daf0;
    font: inherit;
    font-size: 12px;
    line-height: 1.25;
    cursor: pointer;
  }
  .sens-reset:disabled {
    opacity: 0.38;
    cursor: default;
  }
  .sens-range {
    width: 100%;
    accent-color: var(--green);
    cursor: pointer;
  }
  .binds {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 12px 0;
    max-height: 36dvh;
    overflow: auto;
  }
  .bind-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 10px 14px;
    border-radius: 12px;
    border: 1px solid #ffffff1c;
    background: #ffffff0a;
    color: white;
    font: inherit;
    cursor: pointer;
  }
  .bind-row.listening {
    border-color: var(--green);
    background: #d5ff781a;
  }
  .host-keys {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 16px;
    margin: 0 0 14px;
    color: #b7bcd9;
    font-size: 13px;
  }
  .host-keys span {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .host-keys kbd {
    padding: 2px 7px;
    border-radius: 7px;
    background: #080a16;
    border: 1px solid #ffffff28;
    font-size: 12px;
    color: white;
  }
  .bind-row kbd {
    padding: 3px 9px;
    border-radius: 8px;
    background: #080a16;
    border: 1px solid #ffffff28;
    font-size: 13px;
    color: var(--green);
  }
  .stick {
    position: absolute;
    left: 16px;
    bottom: max(env(safe-area-inset-bottom), 88px);
    width: 108px;
    height: 108px;
    border-radius: 50%;
    background: #0d102266;
    border: 1.5px solid #ffffff30;
    display: grid;
    place-items: center;
    z-index: 4;
  }
  .knob {
    width: 42px;
    height: 42px;
    border-radius: 50%;
    background: #ffffff55;
    border: 1.5px solid #ffffff88;
  }
  .touch-actions {
    position: absolute;
    right: 14px;
    bottom: max(env(safe-area-inset-bottom), 88px);
    display: grid;
    grid-template-columns: repeat(2, 60px);
    gap: 8px;
    z-index: 4;
  }
  .pad {
    height: 52px;
    border-radius: 16px;
    border: 1px solid #ffffff35;
    background: #0d102288;
    color: white;
    font: inherit;
    font-weight: 600;
    font-size: 13px;
  }
  .pad.small {
    height: 40px;
    font-size: 12px;
  }
</style>
