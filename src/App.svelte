<script lang="ts">
  import { onMount, tick } from 'svelte'
  import { Game } from './game'
  import type { GamePackage } from './game-package'
  import type { Effects } from './worker-physics'
  import { featured, featuredName, featuredObjective } from './games'
  import { arrival, landingPoint } from './places'
  import { worlds, mini } from './catalog'
  import { loadPhysics } from './physics'
  import { parseWorld, parseSynth, sounds, type SoundId, type Prop, type World, type Item } from './world'
  import {
    readLocation,
    writeLocation,
    samePose,
    type PoseState,
    type SavedLocation,
  } from './location'
  import {
    libraryKey,
    readLibrary,
    storeSnapshot,
    packFor,
    place as placeItem,
    take,
    type Library,
  } from './inventory'
  import ItemArt from './ItemArt.svelte'
  import { record } from './ambience'
  import { Sound } from './sound'
  import Icon from './Icon.svelte'
  import Editor from './Editor.svelte'
  import type { Room, RoomStatus } from './social'
  import type { V } from './math'
  import type { Account } from './accounts'
  const gameLink = location.hash.startsWith('#game=') ? location.hash : ''
  let gamePackage: GamePackage | undefined
  let launching = false,
    opening = false,
    localGame = false,
    won = false,
    points = 0
  let launch: AbortController | undefined
  let picker: HTMLInputElement
  let lastCue = -Infinity
  function goHome() {
    if (localGame) location.reload()
    else location.assign(location.pathname)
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
  async function readGame(files?: File[]) {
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
  async function boot() {
    if (!gameLink) return loadPhysics()
    gamePackage = await readGame()
    return gamePackage.physics
  }
  async function openLocal() {
    if (!picker.files?.length || opening) return
    const id = loadId
    opening = true
    try {
      if (picker.files.length > 16) throw Error()
      const loaded = await readGame(Array.from(picker.files))
      if (id !== loadId || panel !== 'library') return
      gamePackage = loaded
      localGame = true
      if (location.hash) history.replaceState(null, '', location.pathname)
      await loadLink()
    } catch {
      if (id !== loadId || panel !== 'library') return
      closePanel()
      notice('Select the output folder from a Worlds build.')
    } finally {
      if (picker) picker.value = ''
      opening = false
    }
  }
  const icons = worlds.map(mini),
    sound = new Sound()
  const colors = ['#ffc63e', '#ff8073', '#88ffdf', '#ae91ff', '#aceeff', '#fdffd8']
  let library: Library | undefined
  let inventory: Item[] = []
  const mutedKey = 'iris-worlds.muted.v1'
  let canvas: HTMLCanvasElement,
    game: Game,
    ready = false,
    failure = '',
    landed = false,
    index = 0,
    current = worlds[0]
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
    mode: RoomStatus = 'local',
    chat = '',
    log: { name: string; text: string }[] = []
  const guestName = 'Pilot ' + Math.floor(1000 + Math.random() * 9000)
  let guest = guestName,
    color = colors[0],
    draftName = '',
    draftColor = '',
    peerCount = 0
  let account: Account | undefined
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
    share: 'Share planet',
    chat: 'Planet chat',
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
    if (gamePackage || !ready || !game || panel === 'edit') return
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
    if (clear && location.hash) history.replaceState(null, '', location.pathname)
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
    const prevGuest = guest,
      prevColor = color
    if (landed) void join()
    account = next
    inventory = library ? packFor(library, account?.pubkey ?? 'guest') : []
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
    room?.update({ position: pos, direction: dir, color, name: guest.trim() || 'Explorer' })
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
  async function join(address = '') {
    if (address) startup.abort()
    const id = ++loadId
    room?.close()
    room = undefined
    peerCount = 0
    game.peers.clear()
    log = []
    if (!(await share())) return
    try {
      const { Room } = await import('./social')
      if (id !== loadId || !landed) return
      room = new Room(
        hash,
        {
          peer: (id, pose) => {
            if (pose) game.peers.set(id, pose)
            else game.peers.delete(id)
            peerCount = game.peers.size
          },
          chat: (_, name, text) => {
            log = [...log.slice(-39), { name, text }]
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
    if (room?.say(chat)) chat = ''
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
    landed = false
    loadId++
    game.orbit()
    gamePackage?.physics.stop()
    peerCount = 0
    mode = 'local'
    log = []
    chat = ''
    sound.chime(330, 392, 494)
    if (persistLocation) saveLocation(true)
  }
  function closePanel() {
    stopPreview()
    if (panel === 'edit') game.setWorld(current)
    panel = ''
    modal?.close()
    game.paused = false
    if (landed) canvas.focus({ preventScroll: true })
  }
  function open(name: string) {
    if (!ready || launching) return
    if (gamePackage && ['inventory', 'edit', 'build', 'places', 'library'].includes(name)) return
    if (name === 'login') startup.abort()
    if (name === 'profile') {
      draftName = guest
      draftColor = color
    }
    game.releaseMouse()
    game.paused = true
    panel = name
    copied = false
    if (name === 'share') {
      pin = landed && !gamePackage ? landingPoint(game.location()) : ''
      pinEnabled = true
      void share()
    }
    modal.showModal()
    void tick().then(() => {
      modal.scrollTop = 0
      if (name === 'chat') {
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
      inventory = packFor(library, account?.pubkey ?? 'guest')
    } catch {
      library = undefined
      inventory = []
      notice('Local saves are unavailable.')
    }
  }
  function persist(w: World, items: Item[]) {
    if (!library) throw new Error('Local saves are unavailable.')
    library = storeSnapshot(localStorage, library, w, account?.pubkey ?? 'guest', items)
    // Keep quick drop in sync even if two actions arrive before the next render.
    inventory = items
  }
  function changeObjects(w: World, items: Item[], message: string) {
    persist(w, items)
    current = w
    index = -1
    game.setProps(w.props ?? [])
    nearby = undefined
    link = hash = ''
    copied = false
    history.replaceState(null, '', location.pathname)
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
  function keyboard(e: KeyboardEvent) {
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
    if (landed && !e.repeat && e.code === 'KeyQ') drop(inventory.length - 1)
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
      if (localStorage.getItem('iris:shared-login:selection')) {
        void import('./accounts')
          .then(({ restore }) => restore(startup.signal))
          .then((profile) => {
            if (profile && !startup.signal.aborted) setExplorer(profile)
          })
          .catch(() => notice('Could not restore your profile. Playing as a guest.'))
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
        await loadLink(true)
        ready = true
        saveLocation(true)
        if (landed) void tick().then(() => canvas.focus({ preventScroll: true }))
      })
      .catch((e) => {
        failure = gameLink ? 'This game is unavailable or could not be verified.' : (e as Error).message
        if (!gameLink) console.error(e)
      })
    return () => {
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

<svelte:document
  onvisibilitychange={() => {
    if (document.hidden) saveLocation(true)
  }}
/>
<svelte:window
  onkeydown={keyboard}
  onpointerdown={(e) => {
    if (!(e.target instanceof Element && e.target.closest('.volume, .compact-audio, .home'))) unlockAudio()
  }}
  onpagehide={() => saveLocation(true)}
  onstorage={(e) => {
    if (e.key === libraryKey || e.key === null) reloadLibrary()
  }}
  onhashchange={() => {
    if (gamePackage || gameLink || location.hash.startsWith('#game=')) {
      location.reload()
      return
    }
    if (ready) void loadLink(false).then(() => saveLocation(true))
  }}
/>
<main class:landed class:editing={panel === 'edit'} data-ready={ready}>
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
      <img alt="" src="./orbit.svg" width="56" />{failure || 'Finding your planet…'}
      {#if failure && gameLink}<button class="accent" onclick={goHome}>Back to Worlds</button>{/if}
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
        <div class="brand"><img alt="" src="./orbit.svg" width="40" />Iris Worlds</div>
      {/if}
      <nav>
        {#if landed}
          {#if !flying && !gamePackage}<button
              class="glass build"
              aria-label="Build here"
              onclick={() => open('build')}><Icon name="plus" size={18} /><span>Build</span></button
            >{/if}
          <button class="glass" onclick={() => open('chat')} aria-label="Planet chat"
            ><Icon name="chat" />{peerCount + 1}</button
          >
          {#if !localGame}<button class="glass square" onclick={() => open('share')} aria-label="Share planet"
              ><Icon name="share" /></button
            >{/if}
        {:else if gamePackage}
          <button class="glass library" onclick={goHome}><Icon name="back" size={18} />Worlds</button>
        {:else}
          <button class="glass library" onclick={() => open('library')}
            ><Icon name="library" size={18} /> My worlds</button
          >
        {/if}
        <button
          class="glass square volume"
          aria-label={volume ? 'Mute audio' : 'Enable audio'}
          onclick={toggleAudio}><Icon name={volume ? 'sound' : 'muted'} /></button
        >
        <button class="glass square" onclick={() => open('help')} aria-label="Controls"
          ><Icon name="help" size={22} /></button
        >
        {#if !account && !landed}
          <button class="glass login" onclick={() => open('login')}>Sign in</button>
        {:else}
          <button
            class="portrait"
            title={guest}
            style:--suit={color}
            onclick={() => open('profile')}
            aria-label="Explorer profile"><span></span></button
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
            ><Icon name="rocket" size={21} />{launching ? 'Starting…' : gamePackage ? 'Play' : 'Land'}</button
          >
          {#if !gamePackage}
            <button class="glass" onclick={() => open('edit')}><Icon name="spark" />Remix</button>{/if}
          {#if !localGame}<button class="glass square" aria-label="Share planet" onclick={() => open('share')}
              ><Icon name="share" size={20} /></button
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
            ><Icon name="rocket" size={17} />{flying ? 'Touch down' : 'Fly'}</button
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
      <div class="keys glass">
        <kbd>WASD</kbd> Move
        {#if locked}<kbd>Esc</kbd> Release mouse{:else}<kbd
            >{typeof canvas.requestPointerLock === 'function' ? 'Click' : 'Drag'}</kbd
          > Look{/if}
        {#if !flying}<kbd>Space</kbd> Jump <kbd>F</kbd> Toss
          {#if !gamePackage}<kbd>B</kbd> Build{/if}{/if}
        {#if !gamePackage}<kbd>G</kbd>
          {flying ? 'Touch down' : 'Fly'}{/if} <kbd>↵</kbd> Chat
      </div>
      <div class="touch">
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
  class:editor={panel === 'edit'}
  bind:this={modal}
  oncancel={(e) => {
    e.preventDefault()
    closePanel()
  }}
>
  <div class="row title">
    <h2>{titles[panel] || ''}</h2>
    <button aria-label="Close" class="bare" onclick={closePanel}><Icon name="close" /></button>
  </div>
  {#if panel === 'edit'}
    <Editor base={current} preview={(w) => game.setWorld(w)} {save} />
  {:else if panel === 'places'}
    <p>{current.name} · {current.radius / 500} km across. Choose a town to start a new star hunt.</p>
    {#each game.towns as town, i}
      <button class="saveItem" onclick={() => travel(i)}
        ><Icon name="discover" /><span>{town.name}</span><Icon name="right" /></button
      >
    {/each}
  {:else if panel === 'inventory'}
    {#if !inventory.length}
      <p>Walk up to a placed object and choose Pick up. You can carry it to another planet.</p>
      {#if !flying}<button class="accent wide" onclick={() => open('build')}
          ><Icon name="plus" />Build here</button
        >{/if}
    {:else}
      <p>
        {#if flying}Touch down to drop an item.{:else}Drop an item in front of you.<span class="shortcut">
            Press Q to drop the last item.</span
          >{/if}
      </p>
      <div class="inventory">
        {#each inventory as item, i}
          <div class="slot">
            <ItemArt kind={item.kind} />
            <div>
              {label(item)}
              <small
                >{typeof item.sound === 'object'
                  ? 'Custom synth'
                  : item.sound
                    ? soundLabels[item.sound]
                    : tools.find((t) => t.kind === item.kind)?.detail}</small
              >
            </div>
            <button
              class="accent"
              disabled={flying}
              aria-label={'Drop ' + label(item)}
              onclick={() => drop(i)}>Drop</button
            >
          </div>
        {/each}
      </div>
    {/if}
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
        location.hash = featured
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
        ><img alt="" width="47" src={mini(w)} /><span>{w.name}<small>{w.biome} · {w.landmark}</small></span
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
        G toggles flight. Press M to visit a town or B to place an object. Press Enter to chat and Esc to
        return to orbit. Use Remix to change a planet and save your own version.
      </p>
      <p>
        Press E to use a nearby object or R to pick it up. Open inventory with I and choose Drop, or use Q to
        drop the last item. Play piano with 1–8. Sound starts when you land unless muted.
      </p>
    {/if}
    <button class="secondary wide" onclick={() => open('profile')}>Your explorer</button>
    <button class="secondary wide" onclick={toggleAudio}
      ><Icon name={volume ? 'sound' : 'muted'} /> Sound {volume ? 'on' : 'off'}</button
    >
  {:else if panel === 'share'}
    <p>
      {#if gamePackage}This link opens the same version of {current.name}. Each player has their own score.{:else}
        Anyone with this link can visit and remix this snapshot of {current.name}. The link carries the
        verified Hashtree block.{/if}
    </p>
    {#if pin}<label class="pin"
        ><input type="checkbox" bind:checked={pinEnabled} onchange={() => (copied = false)} /> Land at my current
        spot</label
      >{/if}
    <label
      >Planet link<input
        value={link + (pinEnabled ? pin : '')}
        readonly
        onclick={(e) => e.currentTarget.select()}
      /></label
    >
    <button class="accent wide" disabled={!link} onclick={copy}
      ><Icon name={copied ? 'check' : 'copy'} />{copied ? 'Copied' : 'Copy link'}</button
    >
    <p>To play together across devices, land and choose the same relay in Planet chat.</p>
  {:else if panel === 'login'}
    {#await import('./SignIn.svelte')}
      <p role="status">Opening Iris Login…</p>
    {:then module}
      <svelte:component
        this={module.default}
        current={account}
        select={(profile: Account) => {
          setExplorer(profile)
          open('profile')
        }}
        back={() => open('profile')}
      />
    {:catch}
      <p role="alert">Sign-in unavailable. You can still play as a guest.</p>
    {/await}
  {:else if panel === 'profile'}
    {#if account}
      <div class="row">
        <b>{account.npub.slice(0, 11)}…{account.npub.slice(-5)}</b>
        {#if account.method === 'nsec'}<a
            class="tiny"
            target="_blank"
            rel="noopener noreferrer"
            href={'https://login.iris.to/#backup=' + account.npub}>Back up key</a
          >{/if}
      </div>
    {/if}
    <p>Choose your suit and the name other explorers see.</p>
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
  {:else if panel === 'chat'}
    <div class="row">
      <b>{mode === 'local' ? 'Local tabs' : mode === 'connected' ? 'Public relay' : mode}</b><span
        >{peerCount + 1} here</span
      >
    </div>
    <div class="log">
      {#if !log.length}<p>
          {mode === 'local'
            ? 'Open this planet in another tab to meet here locally, or choose a shared relay.'
            : 'Say hello to other explorers on this planet.'}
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
      /><button class="accent square" aria-label="Send"><Icon name="send" /></button>
    </form>
    <details>
      <summary>Connect a relay</summary>
      <p>
        The selected relay and other subscribers can read your name, location on this planet and chat. Only
        use a relay you choose.
      </p>
      <label>Relay URL<input placeholder="wss://…" bind:value={relay} /></label>
      <div class="row">
        <button class="secondary" onclick={() => join()}>Local only</button><button
          class="accent"
          disabled={!relay.trim()}
          onclick={() => join(relay.trim())}>Connect</button
        >
      </div>
    </details>
  {/if}
  {#if panel && banner}<p role="status">{banner}</p>{/if}
</dialog>
