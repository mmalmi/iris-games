<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte'
  import { coolName } from '@iris/svelte-ui/profile'
  import './styles.css'
  import { arcade, gameLibrary, onGames, showLibrary, usePublicBlocks, worldHome, worldsOrigin } from './entries'
  import Invite from './Invite.svelte'
  import OverlayAlerts from './OverlayAlerts.svelte'
  import { socialShortcut } from './shortcuts'
  import { onlineRoom } from './relays'
  import Live from './live/Live.svelte'
  import { Game } from './game'
  import type { GamePackage } from './game-package'
  import type { Effects } from './worker-physics'
  import { featured, featuredName, featuredObjective } from './games'
  import { arrival, landingPoint } from './places'
  import { mini } from './catalog'
  import { parseWorlds, type WorldsSpec } from './worlds-spec'
  import { shelf } from './shelf'
  import { resolveGameMetaFromSearch, startPlaySession, type PlaySessionController } from './playtime'
  import { publisherLabel } from './profile-name'
  import { publisherDirectory, readSavedSelection, readSavedViewer, watchPublishers } from './publisher-directory'
  import { friendChatStore } from './friend-chat'
  import {
    closeNotificationsByTag,
    isAppInForeground,
    maybeRequestNotificationPermission,
    notifyBackgroundMessage,
    registerDmFocusHandler,
  } from './notifications'
  import { setRelationsViewer } from './user-relations'
  import { loadPhysics } from './physics'
  import { parseWorld, parseSynth, sounds, type SoundId, type Prop, type World, type Item } from './world'
  import { readLocation, writeLocation, samePose, type PoseState, type SavedLocation } from './location'
  import {
    libraryKey,
    readLibrary,
    storeSnapshot,
    packFor,
    equipmentFor,
    storeEquipment,
    place as placeItem,
    take,
    type Library,
  } from './inventory'
  import ItemArt from './ItemArt.svelte'
  import Inventory from './Inventory.svelte'
  import { defaultEquipment, hold, sameItem, stats, type Equipment } from './equipment'
  import { record } from './ambience'
  import { Sound } from './sound'
  import Icon from './Icon.svelte'
  import ProgressBar from './ProgressBar.svelte'
  import Editor from './Editor.svelte'
  import type { Room, RoomStatus } from './social'
  import type { V } from './math'
  import type { Account } from './accounts'
  import type { GameInput, Launch } from './game-import'
  import type { PlayerStatePatch } from './player-host'
  export let playLocal: Launch
  export let folder: GameInput | undefined = undefined
  export let collection: WorldsSpec | undefined = undefined
  export let query: string | undefined = undefined
  export let minimized = false
  export let onReturnToStore: (() => void) | undefined = undefined
  export let onExpandPlayer: (() => void) | undefined = undefined
  export let onPlayerState: ((patch: PlayerStatePatch) => void) | undefined = undefined
  let prevMinimized = minimized
  let worlds: World[] = []
  const sharedChallenge = !!query && !collection
  const gameLink = sharedChallenge ? query! : location.hash.startsWith('#game=') ? location.hash : ''
  const backLabel = onGames || folder ? 'Games' : 'Worlds'
  let gamePackage: GamePackage | undefined
  let launching = false,
    opening = false,
    localGame = !!folder && !query,
    won = false,
    points = 0
  let launch: AbortController | undefined
  let picker: HTMLInputElement
  let lastCue = -Infinity
  function goHome() {
    if (onReturnToStore && (onGames || query || localGame)) {
      onReturnToStore()
      return
    }
    if (onGames || query) location.assign(gameLibrary)
    else if (localGame) location.reload()
    else location.assign(location.pathname)
  }
  function handleBrandClick(e: MouseEvent) {
    if (!onReturnToStore || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
    try {
      if (new URL(gameLibrary, location.href).origin !== location.origin) return
    } catch {
      return
    }
    e.preventDefault()
    onReturnToStore()
  }
  const effects: Effects = {
    update(frame) {
      if (!landed || !gamePackage) return
      const goal = gamePackage.spec.goal
      if (!won && frame.score >= goal) {
        won = true
        notice('Goal reached!')
      }
      points = frame.score
      if (game.paused) return
      const now = performance.now()
      if (now - lastCue >= 150 && (frame.cue || frame.struck || frame.jumped)) {
        lastCue = now
        if (frame.cue) sound.chime([0, 440, 660, 880][frame.cue], 988)
        else if (frame.struck) sound.knock(0)
        else sound.jump()
      }
    },
    stopped() {
      closePanel()
      leave()
      notice('Game stopped. Its simulation exceeded a limit or returned an invalid result.')
    },
  }
  async function readGame(files?: GameInput) {
    const { openGame, openFolder } = await import('./game-package')
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 10000)
    try {
      return files
        ? await openFolder(files, controller.signal, effects)
        : await openGame(gameLink, controller.signal, effects)
    } finally {
      clearTimeout(timeout)
    }
  }
  async function loadStarters() {
    const { readFeatured } = await import('./featured')
    return parseWorlds(await readFeatured(shelf.worlds, usePublicBlocks('worlds'), startup.signal))
  }
  async function boot() {
    if (!gameLink && !folder) {
      const [physics, spec] = await Promise.all([
        loadPhysics(usePublicBlocks('worlds') ? startup.signal : undefined),
        collection ?? loadStarters(),
      ])
      worlds = spec.worlds
      return physics
    }
    gamePackage = await readGame(folder)
    return gamePackage.physics
  }
  async function openLocal() {
    if (!picker.files?.length || opening) return
    const id = loadId
    opening = true
    try {
      if (picker.files.length > 128) throw Error()
      await playLocal(Array.from(picker.files))
    } catch {
      if (id !== loadId || panel !== 'library') return
      closePanel()
      notice('Select an exported game folder.')
    } finally {
      if (picker) picker.value = ''
      opening = false
    }
  }
  $: icons = worlds.map(mini)
  const sound = new Sound()
  const colors = ['#ffc63e', '#ff8073', '#88ffdf', '#ae91ff', '#aceeff', '#fdffd8']
  let library: Library | undefined
  let inventory: Item[] = []
  let equipment = defaultEquipment([])
  let stamina = 100,
    sprinting = false,
    walking = false,
    exhausted = false,
    fast = false,
    lamp = true
  let bearing = 0
  const winds = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW']
  $: attributes = stats(inventory, equipment)
  $: if (game) game.dress(equipment, attributes, !!gamePackage)
  function loadPack() {
    const id = account?.pubkey ?? 'guest'
    inventory = library ? packFor(library, id) : []
    equipment = library ? equipmentFor(library, id) : defaultEquipment([])
  }
  function changeEquipment(next: Equipment) {
    try {
      if (!library) throw Error('Local saves are unavailable.')
      const id = account?.pubkey ?? 'guest'
      library = storeEquipment(localStorage, library, id, next)
      equipment = equipmentFor(library, id)
      if (!panel) {
        game.use()
        canvas.focus({ preventScroll: true })
      }
    } catch (error) {
      notice((error as Error).message)
      reloadLibrary()
    }
  }
  function shortcut(i: number) {
    if (gamePackage || !landed || panel) return
    const item = equipment.quick[i]
    if (!item) {
      open('inventory')
      return
    }
    if (item.kind === 'hammer' || item.kind === 'lantern') {
      changeEquipment(hold(equipment, sameItem(item, equipment.hand) ? undefined : item))
    } else drop(inventory.findIndex((other) => sameItem(item, other)))
  }
  function useHand() {
    if (!landed || gamePackage || flying || panel) return
    if (equipment.hand?.kind === 'hammer') open('build')
    else if (equipment.hand?.kind === 'lantern') {
      game.lamp = !game.lamp
      game.use()
      canvas.focus({ preventScroll: true })
    }
  }
  function describe(item: Item) {
    if (typeof item.sound === 'object') return 'Custom synth'
    if (item.sound) return soundLabels[item.sound]
    if (item.kind === 'lantern') return 'Light the trail'
    if (item.kind === 'hammer') return 'Build objects'
    return tools.find((t) => t.kind === item.kind)?.detail ?? ''
  }
  const mutedKey = 'iris-worlds.muted.v1'
  let canvas: HTMLCanvasElement,
    game: Game,
    ready = false,
    failure = '',
    landed = false,
    index = 0,
    current: World
  let panel = '',
    banner = '',
    score = 0,
    volume = true,
    link = '',
    hash = '',
    copied = false
  let labels: { x: number; y: number; name: string }[] = []
  let flying = false,
    place = ''
  let pin = '',
    pinEnabled = true
  let relay = '',
    room: Room | undefined,
    mode: RoomStatus = 'offline',
    chat = '',
    log: { name: string; text: string }[] = []
  const guestName = 'Pilot ' + Math.floor(1000 + Math.random() * 9000)
  let guest = guestName,
    color = colors[0],
    draftName = '',
    draftColor = '',
    peerCount = 0
  let peerNames: Record<string, string> = {}
  let returnToFriends = false
  let account: Account | undefined
  let pendingAccount =
    !collection && !folder && (onGames || location.origin === worldsOrigin) ? readSavedSelection() : null
  let streaming = false
  let streamViewers = 0
  let streamUnread = false
  let broadcastPanel = false
  let liveRef: Live | undefined
  let alertsRef: OverlayAlerts | undefined
  let dmPubkey: string | null = null
  let profileCardPubkey: string | null = null
  let profileCardFallback = ''
  $: setRelationsViewer(account?.pubkey ?? null)
  let playSession: PlaySessionController | undefined
  $: playSession?.setPaused(
    !ready || Boolean(failure) || Boolean(panel) || broadcastPanel || Boolean(profileCardPubkey) || minimized,
  )
  $: onPlayerState?.({
    title: gamePackage ? gamePackage.world.name : (collection?.title ?? 'Iris Worlds'),
    dockable: Boolean(ready && !failure),
    muted: !volume,
    toggleMute: ready && !failure ? toggleAudio : null,
  })
  $: if (minimized !== prevMinimized) {
    prevMinimized = minimized
    if (minimized) {
      if (panel) closePanel(false)
      liveRef?.close()
      profileCardPubkey = null
      game?.setMinimized(true)
    } else {
      game?.setMinimized(false)
      if (landed && !panel && !broadcastPanel && !profileCardPubkey) {
        canvas?.focus({ preventScroll: true })
      }
    }
  }
  $: streamAudio = streaming && volume && ready && landed ? sound.capture() : undefined
  $: if (!streaming) sound.stopCapture()
  function pauseForStream(active: boolean) {
    broadcastPanel = active
    game.paused = active
    if (active) game.releaseMouse()
    else if (landed) canvas.focus({ preventScroll: true })
  }
  const startup = new AbortController()
  let aim: HTMLDivElement, modal: HTMLDialogElement
  let locked = false
  let nearby: Prop | undefined,
    unlit = false,
    playing = false
  let track: SoundId | 'auto' | 'synth' = 'auto',
    formula = record,
    previewing = false
  let previewTimer: ReturnType<typeof setTimeout>
  const soundLabels = {
    wind: 'Wind',
    surf: 'Waves',
    forest: 'Birds and leaves',
    mill: 'Windmill',
    crystal: 'Wind chimes',
    fire: 'Crackling fire',
    night: 'Night insects',
    silent: 'Silent',
  }
  let hintTimer: ReturnType<typeof setTimeout>,
    loadId = 0
  let lastSavedWorld = '',
    lastSavedFragment = '',
    lastSavedPose: PoseState | undefined,
    lastSavedAt = 0
  let dragId = -1,
    stick: HTMLButtonElement,
    sx = 0,
    sy = 0
  let chatEnd: HTMLDivElement
  const titles: Record<string, string> = {
    places: 'Travel',
    build: 'Build here',
    inventory: 'Inventory',
    edit: 'Shape your world',
    library: 'My worlds',
    help: 'Flight manual',
    profile: 'Your explorer',
    login: 'Sign in',
    share: sharedChallenge ? 'Share game' : 'Share planet',
    chat: 'Planet chat',
    friends: 'Friends',
    invite: 'Invite to play',
  }
  function notice(s: string) {
    clearTimeout(hintTimer)
    banner = s
    hintTimer = setTimeout(() => (banner = ''), 3700)
  }
  function store(kind: 'sessionStorage' | 'localStorage') {
    try {
      return window[kind]
    } catch {
      return null
    }
  }
  function saveLocation(force = false) {
    if (collection || gamePackage || !ready || !game || panel === 'edit') return
    const now = performance.now()
    if (!force && now - lastSavedAt < 400) return
    const pose = game.state()
    const worldJson = JSON.stringify(current)
    const fragment = location.hash
    if (worldJson === lastSavedWorld && fragment === lastSavedFragment && samePose(lastSavedPose, pose))
      return
    writeLocation(store('sessionStorage'), store('localStorage'), {
      version: 1,
      world: current,
      ...pose,
      fragment,
    })
    lastSavedWorld = worldJson
    lastSavedFragment = fragment
    lastSavedPose = pose
    lastSavedAt = now
  }
  function starterIndex(w: World) {
    const json = JSON.stringify(w)
    return worlds.findIndex((starter) => JSON.stringify(starter) === json)
  }
  function applyRestored(saved: SavedLocation) {
    game.restore(saved)
    if (!saved.landed) return
    landed = true
    place = game.place
    flying = game.flying
    void join()
  }
  function choose(w: World, i = -1, clear = true, persistLocation = true) {
    leave(false)
    closePanel()
    if (clear && location.hash) {
      history.replaceState(null, '', worldHome)
      onPlayerState?.({ url: worldHome })
    }
    current = w
    index = i
    game.setWorld(w, gamePackage?.physics, gamePackage?.spec.targets)
    link = hash = ''
    copied = false
    sound.chime(262, 392)
    loadId++
    if (persistLocation) saveLocation(true)
  }
  function next(delta: number) {
    if (gamePackage) return
    const i = (Math.max(0, index) + delta + worlds.length) % worlds.length
    choose(worlds[i], i)
  }
  async function loadLink(restore = false) {
    const id = ++loadId,
      fragment = location.hash
    if (gamePackage) {
      choose(gamePackage.world, -1, false, false)
      hash = gamePackage.nhash
      link = localGame ? '' : location.origin + location.pathname + gameLink
      return
    }
    if (!fragment) {
      if (restore) {
        const saved = readLocation(store('sessionStorage'), store('localStorage'), '')
        if (saved) {
          choose(saved.world, starterIndex(saved.world), false, false)
          applyRestored(saved)
          return
        }
      }
      return choose(worlds[0], 0, false, false)
    }
    try {
      const visit = arrival(fragment)
      const s = await (await import('./share')).readSnapshot(visit.fragment)
      if (id !== loadId) return
      const parsed = parseWorld(s.json)
      choose(parsed, -1, false, false)
      if (restore) {
        const saved = readLocation(store('sessionStorage'), null, fragment)
        if (saved && JSON.stringify(saved.world) === JSON.stringify(parsed)) {
          applyRestored(saved)
          return
        }
      }
      if (visit.spot) {
        if (game.reset(visit.spot)) notice('Landing point set. Land to visit this spot.')
        else notice('That landing point is blocked. Using the starting point.')
      }
    } catch {
      if (id === loadId) {
        choose(worlds[0], 0)
        notice('Could not verify that planet. Opened Mossfall instead.')
      }
    }
  }
  async function share() {
    if (hash) return true
    const id = loadId
    try {
      const snapshot = await (await import('./share')).snapshot(JSON.stringify(current))
      if (id !== loadId) return false
      hash = snapshot.nhash
      link = location.origin + location.pathname + snapshot.fragment
      return true
    } catch {
      notice('Could not create a share link.')
      return false
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(link + (pinEnabled ? pin : ''))
      copied = true
    } catch {
      notice('Select the link and copy it manually.')
    }
  }
  function setExplorer(next?: Account) {
    pendingAccount = null
    const prevGuest = guest,
      prevColor = color
    if (landed) void join()
    account = next
    loadPack()
    color = colors[0]
    guest = next ? next.name?.slice(0, 32) || 'Pilot ' + next.pubkey.slice(0, 5) : guestName
    if (next) {
      try {
        const saved = JSON.parse(localStorage.getItem('iris-worlds.explorer.' + next.pubkey) || 'null')
        if (colors.includes(saved?.color)) color = saved.color
        if (typeof saved?.name === 'string') guest = saved.name.slice(0, 32)
      } catch {
        /* Preferences are optional. */
      }
    }
    if (panel === 'profile' && draftName === prevGuest && draftColor === prevColor) {
      draftName = guest
      draftColor = color
    }
  }
  function saveExplorer() {
    startup.abort()
    guest = draftName.trim() || 'Explorer'
    color = draftColor
    if (account) {
      try {
        localStorage.setItem('iris-worlds.explorer.' + account.pubkey, JSON.stringify({ name: guest, color }))
      } catch {
        notice('Your explorer will reset on reload.')
      }
    }
    closePanel()
  }
  async function signOut() {
    const { iris } = await import('./accounts')
    await iris.signOut({ localOnly: true })
    iris.destroy()
    setExplorer()
    closePanel()
  }
  function avatar(pos: V, dir: V) {
    place = game.place
    flying = game.flying
    if (nearby !== game.nearby) nearby = game.nearby
    playing = !!nearby && game.playing === nearby.id
    unlit = nearby?.kind === 'lantern' && game.unlit
    stamina = Math.ceil(game.runner.energy)
    sprinting = game.runner.sprinting
    exhausted = game.runner.exhausted
    walking = game.walking
    fast = game.sprintToggle
    lamp = game.lamp
    bearing = game.bearing
    room?.update({
      position: pos,
      direction: dir,
      color,
      gear: game.gear,
      state: game.activity,
      gesture: game.gesture,
      unlit: !game.lamp || undefined,
      name: guest.trim() || 'Explorer',
    })
    saveLocation(false)
  }
  function applyAudio() {
    try {
      sound.setEnabled(volume)
    } catch {
      volume = false
      notice('Audio is unavailable in this browser.')
    }
  }
  function unlockAudio() {
    if (landed && volume && !sound.enabled) applyAudio()
  }
  function toggleAudio() {
    volume = !volume
    applyAudio()
    if (volume) sound.chime(392, 494, 587)
    try {
      localStorage.setItem(mutedKey, String(!volume))
    } catch {
      notice('Sound setting applies to this visit only.')
    }
  }
  function interact(note = 0) {
    if (!nearby) return
    if (nearby.kind === 'piano' || nearby.kind === 'gramophone') {
      if (nearby.sound === 'silent') notice('This object was built without sound.')
      else if (!volume) notice('Sound is muted. Use the speaker to turn it on.')
    }
    game.interact(note)
    canvas.focus({ preventScroll: true })
  }
  function stopPreview() {
    clearTimeout(previewTimer)
    if (previewing) sound.scene(null)
    previewing = false
  }
  function previewSound() {
    if (previewing) return stopPreview()
    try {
      const synth = parseSynth({ formula })
      if (!volume) toggleAudio()
      if (!volume) return
      sound.scene({ synth: { ...synth, id: -1, distance: 2, speed: 0, gain: 0.85, pan: 0 } })
      previewing = true
      previewTimer = setTimeout(stopPreview, 5000)
    } catch (e) {
      notice((e as Error).message)
    }
  }
  let planetMsgSeq = 0
  let unregisterDm: (() => void) | undefined
  function syncDmHandler(active: boolean) {
    unregisterDm?.()
    unregisterDm = undefined
    if (active) {
      unregisterDm = registerDmFocusHandler((pubkey) => {
        liveRef?.close()
        profileCardPubkey = null
        openFriendDm(pubkey)
      })
    }
  }
  $: syncDmHandler(!minimized)
  onDestroy(() => {
    unregisterDm?.()
    unregisterDm = undefined
  })

  async function join(address = '') {
    if (address) {
      startup.abort()
      void maybeRequestNotificationPermission()
    }
    const id = ++loadId
    room?.close()
    room = undefined
    peerCount = 0
    peerNames = {}
    game.peers.clear()
    labels = []
    log = []
    if (!address) {
      mode = 'offline'
      return
    }
    if (!(await share())) return
    try {
      const { Room } = await import('./social')
      if (id !== loadId || !landed) return
      room = new Room(
        hash,
        {
          peer: (id, pose) => {
            game.peer(id, pose)
            if (!pose) {
              delete peerNames[id]
              peerNames = { ...peerNames }
            } else if (peerNames[id] !== pose.name) peerNames = { ...peerNames, [id]: pose.name }
            peerCount = game.peers.size
            if (!peerCount) labels = []
          },
          chat: (senderId, name, text) => {
            log = [...log.slice(-39), { name, text }]
            const fromPeer = senderId !== room?.id
            if (fromPeer && !isAppInForeground()) {
              notifyBackgroundMessage({
                id: `planet:${hash}:${senderId}:${++planetMsgSeq}`,
                title: `${name} · ${current.name}`,
                body: text,
                tag: 'iris-games:planet:' + hash,
                onClick: () => {
                  if (minimized) onExpandPlayer?.()
                  liveRef?.close()
                  profileCardPubkey = null
                  open('chat')
                },
              })
            }
            if (panel !== 'chat') notice(name + ' · ' + text)
            else void tick().then(() => chatEnd?.scrollIntoView({ block: 'end' }))
          },
          status: (s) => (mode = s),
        },
        address,
      )
    } catch (e) {
      mode = 'offline'
      notice((e as Error).message)
    }
  }
  function send() {
    if (!room) notice('Join online to send messages.')
    else if (room.say(chat)) chat = ''
    else notice('Message not sent. Check the room connection.')
  }
  function fly() {
    if (gamePackage) return
    game.fly()
    flying = game.flying
    canvas.focus({ preventScroll: true })
    sound.chime(...(flying ? [330, 494] : [494, 330]))
    saveLocation(true)
  }
  function travel(i: number) {
    game.travel(i)
    closePanel()
    flying = false
    place = game.place
    sound.chime(330, 440, 523)
    saveLocation(true)
  }
  async function land() {
    if (!ready || landed || launching) return
    applyAudio()
    if (gamePackage) {
      launching = true
      won = false
      points = score = 0
      const request = (launch = new AbortController())
      const timer = setTimeout(() => request.abort(), 15000)
      try {
        await gamePackage.start(request.signal)
      } catch {
        gamePackage.physics.stop()
        notice('Could not start this game. Check its files or try again.')
        return
      } finally {
        clearTimeout(timer)
        launching = false
      }
    }
    closePanel()
    if (!game.landed) game.land(!!gamePackage)
    landed = true
    place = game.place
    flying = game.flying
    sound.chime(522, 392, 330, 262)
    void join()
    saveLocation(true)
  }
  function leave(persistLocation = true) {
    if (!landed) return
    nearby = undefined
    room?.close()
    room = undefined
    game.peers.clear()
    labels = []
    landed = false
    loadId++
    game.orbit()
    gamePackage?.physics.stop()
    peerCount = 0
    peerNames = {}
    mode = 'offline'
    log = []
    chat = ''
    sound.chime(330, 392, 494)
    if (persistLocation) saveLocation(true)
  }
  function closePanel(refocus: boolean | Event = true) {
    stopPreview()
    if (panel === 'edit') game.setWorld(current)
    panel = ''
    modal?.close()
    game.paused = false
    if (refocus !== false && landed && !minimized) canvas.focus({ preventScroll: true })
  }
  function open(name: string) {
    if (!ready || launching) return
    if (gamePackage && ['inventory', 'edit', 'build', 'places', 'library'].includes(name)) return
    if (name === 'login') {
      returnToFriends = panel === 'friends'
      startup.abort()
    }
    if (name === 'inventory') banner = ''
    if (name === 'profile') {
      draftName = guest
      draftColor = color
    }
    game.releaseMouse()
    game.paused = true
    panel = name
    copied = false
    if (['share', 'invite', 'friends'].includes(name)) {
      pin = landed && !gamePackage ? landingPoint(game.location()) : ''
      pinEnabled = true
      void share()
    }
    if (name === 'chat') {
      void maybeRequestNotificationPermission()
      if (hash) closeNotificationsByTag('iris-games:planet:' + hash)
    }
    if (!modal.open) modal.showModal()
    void tick().then(() => {
      modal.scrollTop = 0
      if (name === 'chat' && landed) {
        modal.querySelector('input')?.focus({ preventScroll: true })
        chatEnd?.scrollIntoView({ block: 'end' })
      }
    })
  }
  const tools: { kind: Prop['kind']; label: string; detail: string }[] = [
    { kind: 'piano', label: 'Piano', detail: 'Play eight notes' },
    { kind: 'gramophone', label: 'Gramophone', detail: 'Play a looping record' },
    { kind: 'dog', label: 'Dog', detail: 'Barks when you approach' },
    { kind: 'hammer', label: 'Hammer', detail: 'Tap out a beat' },
    { kind: 'spring', label: 'Spring mushroom', detail: 'Step on it to bounce' },
    { kind: 'lantern', label: 'Glow lantern', detail: 'Mark a path at night' },
    { kind: 'pine', label: 'Pine tree', detail: 'Grow your own grove' },
  ]
  function label(item: Item) {
    return tools.find((tool) => tool.kind === item.kind)!.label
  }
  function reloadLibrary() {
    try {
      library = readLibrary(localStorage)
      loadPack()
    } catch {
      library = undefined
      loadPack()
      notice('Local saves are unavailable.')
    }
  }
  function persist(w: World, items: Item[]) {
    if (!library) throw new Error('Local saves are unavailable.')
    library = storeSnapshot(localStorage, library, w, account?.pubkey ?? 'guest', items)
    // Keep quick drop in sync even if two actions arrive before the next render.
    loadPack()
  }
  function changeObjects(w: World, items: Item[], message: string) {
    persist(w, items)
    current = w
    index = -1
    game.setProps(w.props ?? [])
    game.use()
    nearby = undefined
    link = hash = ''
    copied = false
    history.replaceState(null, '', worldHome)
    onPlayerState?.({ url: worldHome })
    void join()
    if (panel) closePanel()
    canvas.focus({ preventScroll: true })
    sound.chime(392, 523)
    saveLocation(true)
    notice(message)
  }
  function build(kind?: Prop['kind']) {
    try {
      const audio =
        !kind || track === 'auto' ? undefined : track === 'synth' ? parseSynth({ formula }) : track
      const w = kind
        ? placeItem(current, { kind, sound: audio }, game.placement(kind))
        : parseWorld(JSON.stringify({ ...current, props: current.props?.slice(0, -1) }))
      changeObjects(w, inventory, 'Saved a new snapshot in My worlds')
      if (equipment.hand?.kind === 'hammer' && equipment.hand.sound !== 'silent') sound.knock(0)
      track = 'auto'
    } catch (e) {
      notice((e as Error).message)
    }
  }
  function pickUp() {
    if (gamePackage || !nearby || nearby !== game.reachable) return
    try {
      const { world, item } = take(current, nearby)
      changeObjects(world, [...inventory, item], label(item) + ' picked up')
    } catch (e) {
      notice((e as Error).message)
    }
  }
  function drop(slot: number) {
    if (gamePackage) return
    const item = inventory[slot]
    if (!item) return notice('Your inventory is empty.')
    try {
      const world = placeItem(current, item, game.placement(item.kind))
      changeObjects(
        world,
        inventory.filter((_, i) => i !== slot),
        label(item) + ' dropped',
      )
    } catch (e) {
      notice((e as Error).message)
    }
  }
  function save(w: World) {
    persist(w, inventory)
    panel = ''
    choose(w)
    notice('Saved to My worlds on this device')
  }
  function openFriendDm(pubkey?: string) {
    dmPubkey = pubkey ?? null
    open('friends')
  }
  function handleStreamChat({ pubkey, text }: { pubkey: string; text: string }) {
    watchPublishers([pubkey])
    const name = publisherLabel(pubkey, $publisherDirectory.profiles.get(pubkey) ?? null)
    alertsRef?.pushToast({ kind: 'stream', title: name, body: text })
  }
  function keyboard(e: KeyboardEvent) {
    if (minimized || e.defaultPrevented || e.isComposing) return
    if (ready && e.shiftKey && e.code === 'Tab' && !e.repeat && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault()
      if (profileCardPubkey) {
        profileCardPubkey = null
        if (panel) closePanel()
        else if (landed) canvas.focus({ preventScroll: true })
        return
      }
      if (broadcastPanel) {
        liveRef?.close()
        return
      }
      if (panel) {
        closePanel()
        return
      }
      const pending = alertsRef?.consumePendingAction()
      if (pending) {
        if (pending.kind === 'dm' || pending.kind === 'invite') openFriendDm(pending.pubkey)
        else if (pending.kind === 'stream') liveRef?.openChat()
        else if (pending.kind === 'chat') open('chat')
        else open('friends')
        return
      }
      open('friends')
      return
    }
    if (broadcastPanel) return
    const action = socialShortcut(e)
    if (ready && !panel && action) {
      e.preventDefault()
      open(action)
      return
    }
    if (
      e.key === 'Tab' &&
      !e.altKey &&
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      landed &&
      !gamePackage &&
      !panel &&
      e.target === canvas
    ) {
      e.preventDefault()
      if (!e.repeat) open('inventory')
      return
    }
    if (panel === 'inventory' && e.code === 'KeyI' && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey)
      return closePanel()
    if (!ready || panel || e.ctrlKey || e.altKey || e.metaKey) return
    if (e.key === 'Escape' && landed && !e.repeat) {
      if (locked || game.mouseLocked) {
        game.releaseMouse()
        locked = false
      } else leave()
      return
    }
    if (landed && !e.repeat && !['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) unlockAudio()
    if (landed && !e.repeat && e.code === 'KeyG') fly()
    if (landed && !e.repeat && e.code === 'KeyI') open('inventory')
    if (landed && !e.repeat && !gamePackage) {
      if (e.code === 'KeyQ')
        drop(
          equipment.hand
            ? inventory.findIndex((item) => sameItem(item, equipment.hand))
            : inventory.length - 1,
        )
      if (e.code === 'KeyX' && equipment.hand) changeEquipment(hold(equipment))
      if (e.code === 'KeyC' && !flying) game.walking = !game.walking
      if (e.code === 'KeyE' && !nearby) useHand()
      if (nearby?.kind !== 'piano' && /^Digit[1-4]$/.test(e.code)) shortcut(Number(e.code.slice(-1)) - 1)
    }
    if (landed && !e.repeat && nearby) {
      if (e.code === 'KeyR') return pickUp()
      if (e.code === 'KeyE') interact()
      if (nearby.kind === 'piano' && /^[1-8]$/.test(e.key)) interact(Number(e.key) - 1)
    }
    if (landed && e.code === 'KeyB' && !flying) open('build')
    if (landed && e.code === 'KeyM') open('places')
    if (e.key === 'ArrowRight' && !landed) next(1)
    if (e.key === 'ArrowLeft' && !landed) next(-1)
    if (e.key === 'Enter' && e.target === canvas && !e.repeat) {
      e.preventDefault()
      if (landed) open('chat')
      else land()
    }
    if (e.key === '?') open('help')
  }
  function move(e: PointerEvent) {
    if (dragId !== e.pointerId) return
    const b = stick.getBoundingClientRect(),
      x = e.clientX - b.x - b.width / 2,
      y = e.clientY - b.y - b.height / 2
    const s = Math.max(1, Math.hypot(x, y) / 32)
    sx = x / s
    sy = y / s
    game.joystick = [sx / 32, -sy / 32]
  }
  onMount(() => {
    reloadLibrary()
    try {
      volume = localStorage.getItem(mutedKey) !== 'true'
      if (!collection && !folder && localStorage.getItem('iris:shared-login:selection')) {
        void import('./accounts')
          .then(({ restore }) => restore(startup.signal))
          .then((profile) => {
            if (profile && !startup.signal.aborted) setExplorer(profile)
          })
          .catch(() => notice('Could not restore your profile. Playing as a guest.'))
          .finally(() => {
            if (!startup.signal.aborted) pendingAccount = null
          })
      } else {
        pendingAccount = null
      }
    } catch {
      notice('Local saves are unavailable.')
    }
    let active = true
    void boot()
      .then(async (physics) => {
        if (!active) return
        game = new Game(canvas, physics, {
          sound,
          mouse: (value) => (locked = value),
          lockError: () => notice('Mouse capture unavailable. Drag to look around.'),
          score: (n) => {
            score = n
            if (gamePackage) return
            if (n) {
              sound.chime(523 + n * 64, 784 + n * 64)
              if (n === 5) notice('All five stars found! Explore another planet or go again.')
            }
          },
          pose: avatar,
          useHand,
          names: (items) => (labels = items),
          aim: (x, y, behind) => {
            if (!aim) return
            const visible = !behind && x > 30 && y > 95 && x < innerWidth - 30 && y < innerHeight - 106
            aim.hidden = visible
            if (!visible) {
              const angle = Math.atan2(y - innerHeight / 2, x - innerWidth / 2) + (behind ? Math.PI : 0)
              aim.style.transform = 'rotate(' + angle + 'rad) translateX(min(22vw, 21vh))'
            }
          },
        })
        await loadLink(!collection)
        if (minimized) game.setMinimized(true)
        ready = true
        saveLocation(true)
        if (!playSession && (!folder || query)) {
          const meta = resolveGameMetaFromSearch(query || location.search, {
            key: `${shelf.author}/iris-worlds`,
            author: shelf.author,
            name: gamePackage?.world.name ?? collection?.title ?? shelf.worlds.title,
            genre: 'Sandbox',
            mode: 'Multiplayer',
            description: shelf.worlds.objective,
          })
          if (meta) {
            playSession = startPlaySession(meta, {
              viewer: () => account?.pubkey ?? readSavedViewer(),
              paused: Boolean(panel) || broadcastPanel || minimized,
            })
          }
        }
        if (landed && !minimized) void tick().then(() => canvas.focus({ preventScroll: true }))
      })
      .catch((e) => {
        failure =
          folder && !query
            ? 'Could not open this folder. Choose a game export.'
            : gameLink
              ? 'This game is unavailable or could not be verified.'
              : (e as Error).message
        if (!gameLink && !folder) console.error(e)
      })
    return () => {
      playSession?.stop()
      playSession = undefined
      saveLocation(true)
      stopPreview()
      startup.abort()
      active = false
      loadId++
      clearTimeout(hintTimer)
      room?.close()
      launch?.abort()
      gamePackage?.physics.stop()
      game?.dispose()
      sound.dispose()
    }
  })
  $: if (game) game.color = color
  $: saved = library?.worlds ?? []
</script>

<svelte:head>
  {#if !minimized}
    <title
      >{gamePackage ? gamePackage.world.name + ' · Iris Games' : (collection?.title ?? 'Iris Worlds')}</title
    >
  {/if}
</svelte:head>

<svelte:document
  onvisibilitychange={() => {
    if (document.hidden) saveLocation(true)
  }}
/>
<svelte:window
  onkeydown={keyboard}
  onpointerdown={(e) => {
    if (minimized) return
    if (!(e.target instanceof Element && e.target.closest('.volume, .compact-audio, .home'))) unlockAudio()
  }}
  onpagehide={() => saveLocation(true)}
  onstorage={(e) => {
    if (e.key === libraryKey || e.key === null) reloadLibrary()
  }}
  onhashchange={() => {
    if (minimized) return
    if (arcade() || showLibrary() || gamePackage || gameLink || location.hash.startsWith('#game=')) {
      return
    }
    if (ready) {
      onPlayerState?.({ url: location.pathname + location.search + location.hash })
      void loadLink(false).then(() => saveLocation(true))
    }
  }}
/>
<main
  class:atlas={!gamePackage && !landed}
  class:realm={landed && !gamePackage}
  class:landed
  class:editing={panel === 'edit'}
  data-ready={ready}
>
  <canvas
    bind:this={canvas}
    aria-label="Planet view"
    tabindex="-1"
    onpointerup={() => {
      if (!landed) saveLocation(false)
    }}
    onwheel={() => saveLocation(false)}
  ></canvas>
  {#if !ready}
    <section class="loading" role="status">
      <img alt="" src="./orbit.svg" width="56" height="56" />{failure || 'Finding your planet…'}
      {#if !failure}<ProgressBar label="Loading engine…" />{/if}
      {#if failure && (gameLink || folder)}<button class="accent" onclick={goHome}>Back to {backLabel}</button
        >{/if}
    </section>
  {:else}
    <header>
      {#if landed}
        <button class="glass home" onclick={() => leave()}><Icon name="back" /> Orbit</button>
        {#if gamePackage}
          <div class="stars glass" aria-label="Game score">
            <Icon name="star" size={18} />{points} / {gamePackage.spec.goal}
          </div>
        {:else}
          <div class="stars glass" aria-label="Stars collected">
            <Icon name="star" size={18} />{score} / 5
          </div>
        {/if}
      {:else}
        <a class="brand" href={gameLibrary} title="All games" onclick={handleBrandClick}
          ><img alt="" src={gamePackage ? './games.svg' : './orbit.svg'} width="40" height="40" />{gamePackage
            ? 'Iris Games'
            : 'Iris Worlds'}</a
        >
      {/if}
      <nav>
        {#if landed}
          {#if !flying && !gamePackage}<button
              class="glass build"
              aria-label="Build here"
              onclick={() => open('build')}><Icon name="plus" size={18} /><span>Build</span></button
            >{/if}
          <button
            class="glass"
            onclick={() => open('chat')}
            title="Planet chat (T or Enter)"
            aria-label="Planet chat"
            aria-keyshortcuts="T Enter"><Icon name="chat" />{peerCount + 1}</button
          >
          {#if !localGame}<button
              class="glass square"
              onclick={() => open('share')}
              aria-label={sharedChallenge ? 'Share game' : 'Share planet'}><Icon name="share" /></button
            >{/if}
        {:else if gamePackage}
          <button class="glass library" onclick={goHome}><Icon name="back" size={18} />{backLabel}</button>
        {:else}
          <button class="glass library" onclick={() => open('library')}
            ><Icon name="library" size={18} /> My worlds</button
          >
        {/if}
        <button
          class="glass square people"
          class:unread={$friendChatStore.totalUnread > 0}
          aria-label="Friends"
          aria-keyshortcuts="P Shift+Tab"
          title="Friends (P)"
          onclick={() => open('friends')}><Icon name="friends" /></button
        >
        {#key account?.pubkey}
          <Live
            bind:this={liveRef}
            game={gamePackage ? 'Game' : 'Iris Worlds'}
            getCanvas={() => canvas}
            audio={streamAudio}
            {account}
            pause={pauseForStream}
            bind:streaming
            bind:viewers={streamViewers}
            bind:unread={streamUnread}
            disabled={minimized}
            onChat={handleStreamChat}
            onFocusStream={() => {
              if (minimized) onExpandPlayer?.()
              closePanel(false)
              profileCardPubkey = null
            }}
          />
        {/key}
        <button
          class="glass square volume"
          aria-label={volume ? 'Mute audio' : 'Enable audio'}
          onclick={toggleAudio}><Icon name={volume ? 'sound' : 'muted'} /></button
        >
        <button class="glass square" onclick={() => open('help')} aria-label="Controls"
          ><Icon name="help" size={22} /></button
        >
        {#if !account && !pendingAccount && !landed && !folder}
          <button class="glass login" onclick={() => open('login')}>Sign in</button>
        {:else}
          <button
            class="portrait"
            class:dressed={landed && equipment.clothes.length > 0}
            title={guest}
            style:--suit={color}
            onclick={() => open('profile')}
            aria-label={account || landed || folder ? 'Explorer profile' : 'Profile'}
            >{#if landed && equipment.clothes.length}<ItemArt
                kind={equipment.clothes.find((c) => c === 'hood' || c === 'beanie') ?? equipment.clothes[0]}
              />{:else}<span></span>{/if}</button
          >
        {/if}
      </nav>
    </header>
    {#if !landed}
      <section class="hero">
        <div class="kicker">
          <i></i>{gamePackage ? 'Game' : index < 0 ? 'Custom world' : 'Planet 0' + (index + 1)}<span></span>
        </div>
        <h1 class:long={current.name.length > 11}>{current.name}</h1>
        {#if gamePackage}
          <div class="objective">{gamePackage.spec.objective}</div>
        {:else}
          <div class="stats">
            <span><Icon name="leaf" size={17} />{current.biome}</span><em></em>
            <span><Icon name="gravity" size={17} />{Number((current.gravity / 9.81).toFixed(2))} g</span><em
            ></em>
            <span><Icon name="orbit" size={16} />{current.radius / 500} km across</span>
          </div>
        {/if}
        <div class="actions">
          <button class="accent" disabled={launching} onclick={land}
            ><Icon name={gamePackage ? 'rocket' : 'discover'} size={21} />{launching
              ? 'Starting…'
              : gamePackage
                ? 'Play'
                : 'Land'}</button
          >
          {#if !gamePackage}
            <button class="glass" onclick={() => open('edit')}><Icon name="spark" />Remix</button>{/if}
          {#if !localGame}<button
              class="glass square"
              aria-label={sharedChallenge ? 'Share game' : 'Share planet'}
              onclick={() => open('share')}><Icon name="share" size={20} /></button
            >{/if}
        </div>
      </section>
      {#if !gamePackage}<div class="carousel">
          <button class="bare" aria-label="Previous planet" onclick={() => next(-1)}
            ><Icon name="left" /></button
          >
          {#each worlds as w, i}
            <button
              class:selected={i === index}
              class="thumb"
              aria-label={w.name}
              title={w.name}
              aria-pressed={i === index}
              onclick={() => choose(w, i)}><img alt="" src={icons[i]} /></button
            >
          {/each}
          <button class="bare" aria-label="Next planet" onclick={() => next(1)}><Icon name="right" /></button>
        </div>
      {/if}
      <div class="hint"><Icon name="drag" size={15} />Drag to rotate</div>
    {:else}
      {#if peerCount}{#each labels as item}
          <span class="tag" style:left={item.x + 'px'} style:top={item.y + 'px'}>{item.name}</span>
        {/each}{/if}
      {#if score < (gamePackage?.spec.targets?.length ?? 5)}<div class="aim" bind:this={aim} hidden>
          <Icon name="right" size={26} />
        </div>{/if}
      {#if gamePackage}
        {#if won}
          <button
            class="glass again"
            onclick={() => {
              won = false
              points = 0
              game.reset()
              canvas.focus()
            }}><Icon name="reset" />Play again</button
          >
        {/if}
      {:else if score === 5}<button class="glass again" onclick={() => travel(0)}
          ><Icon name="reset" />Hunt again</button
        >{/if}
      <div class="travel">
        {#if !gamePackage}
          <button class="glass" aria-label="Travel" onclick={() => open('places')}
            ><Icon name="discover" size={18} />{place}</button
          >
          <button class="glass" onclick={fly}
            ><Icon name="feather" size={17} />{flying ? 'Touch down' : 'Fly'}</button
          >
          <button
            class="glass pack"
            onclick={() => open('inventory')}
            aria-label="Inventory"
            title="Inventory (I)"
          >
            <Icon name="pack" size={18} /><span>Inventory</span>{inventory.length}
          </button>
        {/if}
        <button
          class="glass compact-audio"
          aria-label={volume ? 'Mute audio' : 'Enable audio'}
          onclick={toggleAudio}
        >
          <Icon name={volume ? 'sound' : 'muted'} size={16} />
        </button>
      </div>
      {#if nearby && !flying}
        <div class="interact">
          {#if nearby.kind === 'piano'}
            <div class="keyboard glass">
              {#each ['C', 'D', 'E', 'F', 'G', 'A', 'B', 'C'] as label, i}
                <button aria-label={'Play ' + label + ' ' + (i + 1)} onclick={() => interact(i)}
                  >{label}<small>{i + 1}</small></button
                >
              {/each}
            </div>
          {/if}
          <div class="object-actions glass">
            <ItemArt kind={nearby.kind} />
            <span>{label(nearby)}</span>
            <button
              class="accent"
              aria-label={playing ? 'Stop record' : unlit ? 'Light lantern' : 'Use ' + label(nearby)}
              onclick={() => interact()}
            >
              <kbd aria-hidden="true">E</kbd>{playing ? 'Stop' : unlit ? 'Light' : 'Use'}
            </button>
            {#if !gamePackage}<button class="secondary" onclick={pickUp}
                ><kbd aria-hidden="true">R</kbd>Pick up</button
              >{/if}
          </div>
        </div>
      {/if}
      {#if !gamePackage}
        <div class="compass" aria-hidden="true">
          <div class="ribbon">
            {#each [-3, -2, -1, 0, 1, 2, 3] as offset}
              {@const point = Math.round(bearing / 45) + offset}
              <span class:major={point % 2 === 0} style:left={50 + (point * 45 - bearing) * 0.89 + '%'}
                >{winds[(point + 16) % 8]}</span
              >
            {/each}
          </div>
          <i></i>
        </div>
        {#if !flying}
          <div class="belt">
            {#if exhausted || attributes.overloaded || walking || sprinting}
              <div class="pace">
                {attributes.overloaded
                  ? 'Overburdened'
                  : exhausted
                    ? 'Catching breath'
                    : sprinting
                      ? 'Sprinting'
                      : 'Walking'}
              </div>
            {/if}
            <div
              class="energy"
              role="meter"
              aria-label="Stamina"
              aria-valuenow={stamina}
              aria-valuemin="0"
              aria-valuemax={attributes.stamina}
            >
              <i
                class:tired={exhausted || attributes.overloaded}
                style:width={Math.min(100, (stamina / attributes.stamina) * 100) + '%'}
              ></i>
            </div>
            <div class="hotbar">
              {#each equipment.quick as item, i}
                <button
                  class:chosen={!!item && sameItem(equipment.hand, item)}
                  title={item ? label(item) : 'Assign an item'}
                  aria-label={'Quick slot ' + (i + 1) + (item ? ', ' + label(item) : ', empty')}
                  aria-pressed={!!item && sameItem(equipment.hand, item)}
                  onclick={() => shortcut(i)}
                >
                  <span>{i + 1}</span>{#if item}<ItemArt kind={item.kind} />{:else}<Icon
                      name="plus"
                      size={14}
                    />{/if}
                </button>
              {/each}
            </div>
          </div>
          {#if equipment.hand && !nearby}
            <button class="toolUse glass" onclick={useHand}>
              <kbd aria-hidden="true">E</kbd>{equipment.hand.kind === 'hammer'
                ? 'Build with hammer'
                : lamp
                  ? 'Douse lantern'
                  : 'Light lantern'}
            </button>
          {/if}
        {/if}
        <div class="journeyKeys keys">
          {#if locked}<span><kbd>Esc</kbd> Release mouse</span>{:else}<span
              ><kbd>{typeof canvas.requestPointerLock === 'function' ? 'Click' : 'Drag'}</kbd> Look</span
            >{/if}
          <span><kbd>WASD</kbd> Move</span>
          {#if !flying}<span><kbd>Shift</kbd> Sprint</span><span><kbd>Space</kbd> Jump</span>{/if}
          <span><kbd>I</kbd> Inventory</span>
        </div>
      {:else}
        <div class="keys glass">
          <kbd>WASD</kbd> Move
          {#if locked}<kbd>Esc</kbd> Release mouse{:else}<kbd
              >{typeof canvas.requestPointerLock === 'function' ? 'Click' : 'Drag'}</kbd
            > Look{/if}
          <kbd>Space</kbd> Jump <kbd>F</kbd> Toss <kbd>↵</kbd> Chat
        </div>
      {/if}
      <div class="touch">
        {#if !flying && !gamePackage}
          <button
            class="glass sprint"
            aria-label="Sprint"
            aria-pressed={fast}
            disabled={attributes.overloaded}
            onclick={() => (game.sprintToggle = !game.sprintToggle)}><Icon name="run" size={22} /></button
          >
        {/if}
        <button
          class="stick"
          aria-label="Move"
          bind:this={stick}
          onpointerdown={(e) => {
            dragId = e.pointerId
            stick.setPointerCapture(dragId)
            move(e)
          }}
          onpointermove={move}
          onlostpointercapture={() => {
            dragId = -1
            sx = sy = 0
            game.joystick = [0, 0]
          }}><span style:transform={'translate(' + sx + 'px,' + sy + 'px)'}></span></button
        >
        {#if !flying}<button class="glass square" aria-label="Toss" onclick={() => game.toss()}
            ><Icon name="ball" size={28} /></button
          >
          <button class="accent square" aria-label="Jump" onclick={() => game.jump()}
            ><Icon name="jump" size={26} /></button
          >{/if}
      </div>
    {/if}
  {/if}
  {#if banner && !panel}<div role="status" class="toast">{banner}</div>{/if}
</main>
<dialog
  class:loadout={panel === 'inventory'}
  class:medieval={landed && !gamePackage}
  class:editor={panel === 'edit'}
  bind:this={modal}
  oncancel={(e) => {
    e.preventDefault()
    closePanel()
  }}
>
  <div class="row title">
    <h2>
      {#if panel === 'inventory'}<Icon name="pack" size={23} />{/if}{titles[panel] || ''}
    </h2>
    <button aria-label="Close" class="bare" onclick={closePanel}><Icon name="close" /></button>
  </div>
  {#if panel === 'edit'}
    <Editor {worlds} base={current} preview={(w) => game.setWorld(w)} {save} />
  {:else if panel === 'places'}
    <p>{current.name} · {current.radius / 500} km across. Choose a town to start a new star hunt.</p>
    {#each game.towns as town, i}
      <button class="saveItem" onclick={() => travel(i)}
        ><Icon name="discover" /><span>{town.name}</span><Icon name="right" /></button
      >
    {/each}
  {:else if panel === 'inventory'}
    <Inventory
      {game}
      {equipment}
      stats={attributes}
      items={inventory}
      {flying}
      {label}
      detail={describe}
      change={changeEquipment}
      {drop}
    />
  {:else if panel === 'build'}
    <p>Pick an object to place it two steps ahead and save a new copy in My worlds.</p>
    <label
      >Object sound<select bind:value={track} onchange={stopPreview}>
        <option value="auto">Automatic</option>
        <option value="synth">Custom synth</option>
        {#each sounds as s}<option value={s}>{soundLabels[s]}</option>{/each}
      </select></label
    >
    {#if track === 'synth'}
      <label
        >Sound formula<textarea
          rows="3"
          maxlength="220"
          spellcheck="false"
          oninput={stopPreview}
          bind:value={formula}
        ></textarea></label
      >
      <p class="math">
        Use t for seconds, d for distance and v for speed. Try sin, cos, abs, sqrt, floor, min and max. Only
        the nearest synth plays.
      </p>
      <button class="secondary wide" onclick={previewSound}
        ><Icon name="sound" />{previewing
          ? 'Stop preview'
          : volume
            ? 'Preview sound'
            : 'Unmute and preview'}</button
      >
    {/if}
    <div class="palette">
      {#each tools as tool}
        <button class="saveItem" disabled={current.props?.length === 16} onclick={() => build(tool.kind)}
          ><ItemArt kind={tool.kind} /><span>{tool.label}<small>{tool.detail}</small></span><Icon
            name="plus"
          /></button
        >
      {/each}
    </div>
    {#if current.props?.length}<button class="wide secondary" onclick={() => build()}
        >Undo last object ({current.props.length}/16)</button
      >{/if}
  {:else if panel === 'library'}
    <button
      class="saveItem gameEntry"
      onclick={() => {
        location.assign(featured)
      }}
      ><Icon name="star" size={28} /><span>{featuredName}<small>{featuredObjective}</small></span><Icon
        name="right"
      /></button
    >
    <input type="file" hidden webkitdirectory bind:this={picker} onchange={openLocal} />
    <button class="secondary wide" disabled={opening} onclick={() => picker.click()}
      >{opening ? 'Opening…' : 'Open game folder'}</button
    >
    {#if !saved.length}<p>Remix a planet and save it here. Your worlds stay in this browser.</p>{/if}
    {#each saved as w}
      <button class="saveItem" onclick={() => choose(w)}
        ><img alt="" width="47" height="47" src={mini(w)} /><span>{w.name}<small>{w.biome} · {w.landmark}</small></span
        ><Icon name="right" /></button
      >
    {/each}
    <button
      class="accent wide"
      onclick={() => {
        closePanel()
        open('edit')
      }}><Icon name="plus" /> Create from {current.name}</button
    >
  {:else if panel === 'help'}
    {#if gamePackage}<p>{gamePackage.spec.objective}</p>{:else}
      <p>
        Pick a planet, drag to turn it, and scroll to zoom. Land and follow the golden stars. Collect all five
        on foot.
      </p>{/if}
    <p>
      Move with WASD. Click the planet to look around with your mouse. Esc releases it. You can also drag to
      look. Press Space to jump and F to toss a ball. On touchscreens use the joystick and action buttons.
    </p>
    {#if gamePackage}<p>Press E to use a nearby object, Enter to chat and Esc to exit the game.</p>{:else}
      <p>
        Hold Shift to sprint or tap the running figure on a touchscreen. C toggles walking. Pause to recover
        stamina. Fly with G, visit a town with M and build with B. Enter opens chat. Esc returns to orbit.
      </p>
      <p>
        Press Tab or I for inventory. Choose clothing to wear it. Select an item and press 1–4 to assign it.
        Outside inventory, the same keys equip tools or place objects. Near a piano, 1–8 play notes instead.
      </p>
      <p>
        Press E to interact or R to pick up an object. Away from objects, use E or a captured mouse click to
        use your tool. X stows it. Q drops the held tool or the last item in the pack.
      </p>
    {/if}
    <p>T opens planet chat after landing. Press P or Shift + Tab for friends and J to invite.</p>
    {@render socialButtons()}
    <button class="secondary wide" onclick={() => open('profile')}>Your explorer</button>
    <button class="secondary wide" onclick={toggleAudio}
      ><Icon name={volume ? 'sound' : 'muted'} /> Sound {volume ? 'on' : 'off'}</button
    >
  {:else if panel === 'friends' || panel === 'invite'}
    {#if landed}
      <p>
        {peerCount + 1} here · {guest} (you){#each Object.values(peerNames) as player}, <bdi>{player}</bdi
          >{/each}
      </p>
      <button class="secondary wide" onclick={() => open('chat')}><Icon name="chat" /> Planet chat</button>
    {/if}
    {#if link}
      <p>
        {gamePackage
          ? 'Share this game. Each player has their own score.'
          : 'Anyone with this link can visit and remix ' + current.name + '.'} To meet, both land and choose
        Join online in Planet chat.
      </p>
      {#if pin}<label class="pin"
          ><input type="checkbox" bind:checked={pinEnabled} /> Land at my current spot</label
        >{/if}
    {/if}
    {#if link || localGame}
      <Invite
        {account}
        game={current.name}
        link={link + (pinEnabled ? pin : '')}
        login={() => open('login')}
        friends={panel === 'friends'}
        {dmPubkey}
        onClearDm={() => (dmPubkey = null)}
        onOpenProfile={(pk, fallbackName) => {
          profileCardPubkey = pk
          profileCardFallback = fallbackName ?? ''
        }}
      />
    {:else}<div class="panel-wait" role="status">Creating invite…</div>{/if}
    {#if panel === 'invite'}<button class="secondary wide" onclick={() => open('friends')}
        ><Icon name="friends" />Choose a friend</button
      >{/if}
  {:else if panel === 'share'}
    <p>
      {#if gamePackage}This link opens the same version of {current.name}. Each player has their own score.{:else}
        Anyone with this link can visit and remix this snapshot of {current.name}.{/if}
    </p>
    {#if pin}<label class="pin"
        ><input type="checkbox" bind:checked={pinEnabled} onchange={() => (copied = false)} /> Land at my current
        spot</label
      >{/if}
    <label
      >{sharedChallenge ? 'Game link' : 'Planet link'}<input
        value={link + (pinEnabled ? pin : '')}
        readonly
        onclick={(e) => e.currentTarget.select()}
      /></label
    >
    <button class="accent wide" disabled={!link} onclick={copy}
      ><Icon name={copied ? 'check' : 'copy'} />{copied ? 'Copied' : 'Copy link'}</button
    >
    <p>To play together, both land and choose Join online in Planet chat.</p>
    {@render socialButtons()}
  {:else if panel === 'login'}
    {#await import('./SignIn.svelte')}
      <div class="panel-wait login-wait" role="status">Opening Iris Login…</div>
    {:then module}
      <svelte:component
        this={module.default}
        current={account}
        select={(profile: Account) => {
          setExplorer(profile)
          open(returnToFriends ? 'friends' : 'profile')
        }}
        back={() => open(returnToFriends ? 'friends' : 'profile')}
      />
    {:catch}
      <p role="alert">Sign-in unavailable. You can still play as a guest.</p>
    {/await}
  {:else if panel === 'profile'}
    {#if account}
      <div class="row">
        <b>{account.name || coolName(account.pubkey)}</b>
        {#if account.method === 'nsec'}<a
            class="tiny"
            target="_blank"
            rel="noopener noreferrer"
            href={'https://login.iris.to/#backup=' + account.npub}>Back up key</a
          >{/if}
      </div>
    {/if}
    <p>Choose your color and the name other explorers see.</p>
    <label>Display name<input bind:value={draftName} maxlength="32" /></label>
    <div class="choices suits">
      {#each colors as c, i}<button
          aria-label={'Suit ' + (i + 1)}
          class:selected={draftColor === c}
          style:background={c}
          onclick={() => (draftColor = c)}
        ></button>{/each}
    </div>
    <button class="accent wide" onclick={saveExplorer}>Done</button>
    <div class="row">
      <button onclick={() => open('login')}>{account ? 'Switch profile' : 'Sign in'}</button>
      {#if account}<button onclick={signOut}>Sign out</button>{/if}
    </div>
  {:else if panel === 'chat' && !landed}
    <p>{gamePackage ? 'Start playing' : 'Land on ' + current.name} to join planet chat.</p>
    <button
      class="accent wide"
      onclick={async () => {
        await land()
        if (landed) open('chat')
      }}>{gamePackage ? 'Play and chat' : 'Land and chat'}</button
    >
    {@render socialButtons()}
  {:else if panel === 'chat'}
    <div class="row">
      <b>{mode === 'connected' ? 'Public relay' : mode === 'connecting' ? 'Connecting…' : 'Offline'}</b
      ><span>{mode === 'connected' ? `${peerCount + 1} here` : 'Not connected'}</span>
    </div>
    <div class="log">
      {#if !log.length}<p>
          {mode === 'connected'
            ? 'Say hello to other explorers on this planet.'
            : 'Join online to chat and meet other explorers on this planet.'}
        </p>{/if}
      {#each log as line}<div><b>{line.name}</b> {line.text}</div>{/each}
      <div bind:this={chatEnd}></div>
    </div>
    <form
      onsubmit={(e) => {
        e.preventDefault()
        send()
      }}
    >
      <input
        aria-label="Chat message"
        placeholder="Message this planet"
        bind:value={chat}
        maxlength="240"
      /><button class="accent square" aria-label="Send" disabled={mode !== 'connected' || !chat.trim()}
        ><Icon name="send" /></button
      >
    </form>
    {@render socialButtons()}
    {#if mode === 'offline'}
      <p>Joining online shares your name, location and chat publicly on this planet.</p>
      <button class="secondary wide" onclick={() => join(onlineRoom)}>Join online</button>
    {:else}
      <button class="secondary wide" onclick={() => join()}>Leave online room</button>
    {/if}
    <details>
      <summary>Connect a relay</summary>
      <p>
        The selected relay and other subscribers can read your name, location on this planet and chat. Only
        use a relay you choose.
      </p>
      <label>Relay URL<input placeholder="wss://…" bind:value={relay} /></label>
      <div class="row">
        {#if mode !== 'offline'}<button class="secondary" onclick={() => join()}>Disconnect</button>{/if}<button
          class="accent"
          disabled={!relay.trim()}
          onclick={() => join(relay.trim())}>Connect</button
        >
      </div>
    </details>
  {/if}
  {#if panel && banner}<p role="status">{banner}</p>{/if}
</dialog>

{#if ready && landed && !minimized}
  <OverlayAlerts
    bind:this={alertsRef}
    overlayOpen={Boolean(panel)}
    modalOpen={broadcastPanel || Boolean(profileCardPubkey)}
    touchMode={typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches}
    showTouchTrigger={false}
    showStartupHint={false}
    ready={landed}
    {streaming}
    viewers={streamViewers}
    {streamUnread}
    onOpenLive={() => liveRef?.open()}
    onOpenChat={() => open('chat')}
    onOpenFriends={(pk) => openFriendDm(pk)}
  />
{/if}

{#if profileCardPubkey}
  {#await import('./ProfileCard.svelte') then { default: ProfileCard }}
    <ProfileCard
      pubkey={profileCardPubkey}
      viewer={account?.pubkey ?? null}
      fallbackName={profileCardFallback}
      onClose={() => {
        profileCardPubkey = null
        if (!panel && !broadcastPanel && landed) canvas.focus({ preventScroll: true })
      }}
      onSignIn={() => open('login')}
      onMessage={(pk) => {
        profileCardPubkey = null
        openFriendDm(pk)
      }}
    />
  {/await}
{/if}

{#snippet socialButtons()}
  <div class="row contacts">
    <button class="secondary" onclick={() => open('friends')}><Icon name="friends" size={18} />Friends</button
    >
    {#if !localGame}<button class="secondary" aria-keyshortcuts="J" onclick={() => open('invite')}
        ><Icon name="share" size={18} />Invite to play</button
      >{/if}
  </div>
{/snippet}

<style>
  .contacts {
    margin: 12px 0;
  }
  .contacts button {
    flex: 1;
    padding: 0 9px;
  }
  .panel-wait {
    display: grid;
    place-items: center;
    min-height: 150px;
    color: var(--muted);
    font-size: 14px;
  }
  .panel-wait.login-wait {
    min-height: 210px;
  }
  @media (max-width: 850px) {
    .people {
      display: none;
    }
  }
</style>
