<script lang="ts">
  import { onMount, tick } from 'svelte'
  import { Game } from './game'
  import { arrival, landingPoint } from './places'
  import { worlds, mini } from './catalog'
  import { loadPhysics } from './physics'
  import { parseWorld, type Prop, type World } from './world'
  import { Sound } from './sound'
  import Icon from './Icon.svelte'
  import Editor from './Editor.svelte'
  import type { Room, RoomStatus } from './social'
  import type { V } from './math'
  const icons = worlds.map(mini),
    sound = new Sound()
  const colors = ['#ffc63e', '#ff8073', '#88ffdf', '#ae91ff', '#aceeff', '#fdffd8']
  const storage = 'iris-worlds.saves.v1'
  let canvas: HTMLCanvasElement,
    game: Game,
    ready = false,
    failure = '',
    landed = false,
    index = 0,
    current = worlds[0]
  let panel = '',
    banner = '',
    saved: World[] = [],
    count = 0,
    score = 0,
    volume = false,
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
  let guest = 'Pilot ' + Math.floor(1000 + Math.random() * 9000),
    color = colors[0],
    peerCount = 0
  let aim: HTMLDivElement, modal: HTMLDialogElement
  let hintTimer: ReturnType<typeof setTimeout>,
    loadId = 0
  let dragId = -1,
    stick: HTMLButtonElement,
    sx = 0,
    sy = 0
  let chatEnd: HTMLDivElement
  const titles: Record<string, string> = {
    places: 'Travel',
    build: 'Build here',
    edit: 'Shape your world',
    library: 'My worlds',
    help: 'Flight manual',
    profile: 'Your explorer',
    share: 'Share planet',
    chat: 'Planet chat',
  }
  function notice(s: string) {
    clearTimeout(hintTimer)
    banner = s
    hintTimer = setTimeout(() => (banner = ''), 3700)
  }
  function choose(w: World, i = -1, clear = true) {
    leave()
    closePanel()
    if (clear && location.hash) history.replaceState(null, '', location.pathname)
    current = w
    index = i
    game.setWorld(w)
    link = hash = ''
    copied = false
    sound.chime(262, 392)
    loadId++
  }
  function next(delta: number) {
    const i = (Math.max(0, index) + delta + worlds.length) % worlds.length
    choose(worlds[i], i)
  }
  async function loadLink() {
    const id = ++loadId,
      fragment = location.hash
    if (!fragment) return choose(worlds[0], 0, false)
    try {
      const visit = arrival(fragment)
      const s = await (await import('./share')).readSnapshot(visit.fragment)
      if (id !== loadId) return
      choose(parseWorld(s.json), -1, false)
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
  function avatar(pos: V, dir: V) {
    place = game.place
    flying = game.flying
    room?.update({ position: pos, direction: dir, color, name: guest.trim() || 'Explorer' })
  }
  async function join(address = '') {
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
    game.fly()
    flying = game.flying
    canvas.focus({ preventScroll: true })
    sound.chime(...(flying ? [330, 494] : [494, 330]))
  }
  function travel(i: number) {
    game.travel(i)
    closePanel()
    flying = false
    place = game.place
    sound.chime(330, 440, 523)
  }
  function land() {
    if (!ready || landed) return
    closePanel()
    if (!game.landed) game.land()
    landed = true
    place = game.place
    flying = game.flying
    sound.chime(522, 392, 330, 262)
    void join()
  }
  function leave() {
    if (!landed) return
    room?.close()
    room = undefined
    game.peers.clear()
    landed = false
    loadId++
    game.orbit()
    peerCount = 0
    mode = 'local'
    log = []
    chat = ''
    sound.chime(330, 392, 494)
  }
  function closePanel() {
    if (panel === 'edit') game.setWorld(current)
    panel = ''
    modal?.close()
    game.paused = false
    if (landed) canvas.focus({ preventScroll: true })
  }
  function open(name: string) {
    if (!ready) return
    game.paused = true
    panel = name
    copied = false
    if (name === 'share') {
      pin = landed ? landingPoint(game.location()) : ''
      pinEnabled = true
      void share()
    }
    modal.showModal()
    void tick().then(() => {
      modal.scrollTop = 0
      if (name === 'chat') chatEnd?.scrollIntoView({ block: 'end' })
    })
  }
  const tools: { kind: Prop['kind']; label: string; detail: string }[] = [
    { kind: 'spring', label: 'Spring mushroom', detail: 'Step on it to bounce' },
    { kind: 'lantern', label: 'Glow lantern', detail: 'Mark a path at night' },
    { kind: 'pine', label: 'Pine tree', detail: 'Grow your own grove' },
  ]
  function build(kind?: Prop['kind']) {
    try {
      const props = current.props ?? []
      const list = kind
        ? [...props, { id: (props.at(-1)?.id ?? 0) + 1, kind, at: game.placement() }]
        : props.slice(0, -1)
      const w = parseWorld(JSON.stringify({ ...current, props: list }))
      const saves = [w, ...saved.filter((old) => JSON.stringify(old) !== JSON.stringify(w))]
      localStorage.setItem(storage, JSON.stringify(saves))
      current = w
      saved = saves
      index = -1
      game.setProps(list)
      link = hash = ''
      copied = false
      history.replaceState(null, '', location.pathname)
      void join()
      closePanel()
      sound.chime(392, 523)
      notice('Saved a new snapshot in My worlds')
    } catch (e) {
      notice((e as Error).message)
    }
  }
  function save(w: World) {
    const list = [w, ...saved.filter((old) => JSON.stringify(old) !== JSON.stringify(w))]
    localStorage.setItem(storage, JSON.stringify(list))
    saved = list
    panel = ''
    choose(w)
    notice('Saved to My worlds on this device')
  }
  function keyboard(e: KeyboardEvent) {
    if (!ready || panel || e.ctrlKey || e.altKey || e.metaKey) return
    if (e.key === 'Escape' && landed) leave()
    if (landed && !e.repeat && e.code === 'KeyG') fly()
    if (landed && e.code === 'KeyB' && !flying) open('build')
    if (landed && e.code === 'KeyM') open('places')
    if (e.key === 'ArrowRight' && !landed) next(1)
    if (e.key === 'ArrowLeft' && !landed) next(-1)
    if (e.key === 'Enter' && e.target === canvas && !landed) land()
    if (e.key === 'Enter' && e.target === canvas && landed) open('chat')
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
    try {
      saved = (JSON.parse(localStorage.getItem(storage) || '[]') as World[]).map((w) =>
        parseWorld(JSON.stringify(w)),
      )
    } catch {
      notice('Local saves are unavailable.')
    }
    let active = true
    void loadPhysics()
      .then(async (physics) => {
        if (!active) return
        game = new Game(canvas, physics, {
          score: (n) => {
            score = n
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
        await loadLink()
        ready = true
      })
      .catch((e) => {
        failure = (e as Error).message
        console.error(e)
      })
    return () => {
      active = false
      loadId++
      clearTimeout(hintTimer)
      room?.close()
      game?.dispose()
      sound.dispose()
    }
  })
  $: if (game) game.color = color
  $: count = saved.length
</script>

<svelte:window
  onkeydown={keyboard}
  onhashchange={() => {
    if (ready) void loadLink()
  }}
/>
<main class:landed class:editing={panel === 'edit'} data-ready={ready}>
  <canvas bind:this={canvas} aria-label="Planet view" tabindex="-1"></canvas>
  {#if !ready}
    <section class="loading" role="status">
      <img alt="" src="./orbit.svg" width="56" />{failure || 'Finding your planet…'}
    </section>
  {:else}
    <header>
      {#if landed}
        <button class="glass home" onclick={leave}><Icon name="back" /> Orbit</button>
        <div class="stars glass" aria-label="Stars collected"><Icon name="star" size={18} />{score} / 5</div>
      {:else}
        <div class="brand"><img alt="" src="./orbit.svg" width="40" />Iris Worlds</div>
      {/if}
      <nav>
        {#if landed}
          {#if !flying}<button class="glass build" aria-label="Build here" onclick={() => open('build')}
              ><Icon name="plus" size={18} /><span>Build</span></button
            >{/if}
          <button class="glass" onclick={() => open('chat')} aria-label="Planet chat"
            ><Icon name="chat" />{peerCount + 1}</button
          >
          <button class="glass square" onclick={() => open('share')} aria-label="Share planet"
            ><Icon name="share" /></button
          >
        {:else}
          <button class="glass library" onclick={() => open('library')}
            ><Icon name="library" size={18} /> My worlds</button
          >
        {/if}
        <button
          class="glass square volume"
          aria-label={volume ? 'Mute audio' : 'Enable audio'}
          onclick={() => (volume = sound.toggle())}><Icon name={volume ? 'sound' : 'muted'} /></button
        >
        <button class="glass square" onclick={() => open('help')} aria-label="Controls"
          ><Icon name="help" size={22} /></button
        >
        <button
          class="portrait"
          style:--suit={color}
          onclick={() => open('profile')}
          aria-label="Explorer profile"><span></span></button
        >
      </nav>
    </header>
    {#if !landed}
      <section class="hero">
        <div class="kicker"><i></i>{index < 0 ? 'Custom world' : 'Planet 0' + (index + 1)}<span></span></div>
        <h1 class:long={current.name.length > 11}>{current.name}</h1>
        <div class="stats">
          <span><Icon name="leaf" size={17} />{current.biome}</span><em></em>
          <span><Icon name="gravity" size={17} />{Number((current.gravity / 9.81).toFixed(2))} g</span><em
          ></em>
          <span><Icon name="orbit" size={16} />{current.radius / 500} km across</span>
        </div>
        <div class="actions">
          <button class="accent" onclick={land}><Icon name="rocket" size={21} />Land</button>
          <button class="glass" onclick={() => open('edit')}><Icon name="spark" />Remix</button>
          <button class="glass square" aria-label="Share planet" onclick={() => open('share')}
            ><Icon name="share" size={20} /></button
          >
        </div>
      </section>
      <div class="carousel">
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
      <div class="hint"><Icon name="drag" size={15} />Drag to rotate</div>
    {:else}
      {#if peerCount}{#each labels as item}
          <span class="tag" style:left={item.x + 'px'} style:top={item.y + 'px'}>{item.name}</span>
        {/each}{/if}
      {#if score < 5}<div class="aim" bind:this={aim} hidden><Icon name="right" size={26} /></div>{/if}
      {#if score === 5}<button class="glass again" onclick={() => travel(0)}
          ><Icon name="reset" />Hunt again</button
        >{/if}
      <div class="travel">
        <button class="glass" aria-label="Travel" onclick={() => open('places')}
          ><Icon name="discover" size={18} />{place}</button
        >
        <button class="glass" onclick={fly}
          ><Icon name="rocket" size={17} />{flying ? 'Touch down' : 'Fly'}</button
        >
      </div>
      <div class="keys glass">
        <kbd>WASD</kbd> Move <kbd>Drag</kbd> Look {#if !flying}<kbd>Space</kbd> Jump <kbd>F</kbd> Toss
          <kbd>B</kbd> Build{/if} <kbd>G</kbd>
        {flying ? 'Touch down' : 'Fly'} <kbd>↵</kbd> Chat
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
  {:else if panel === 'build'}
    <p>Place an object two steps ahead. This saves a separate copy and moves you to its local room.</p>
    {#each tools as tool}
      <button class="saveItem" disabled={current.props?.length === 16} onclick={() => build(tool.kind)}
        ><Icon name="plus" /><span>{tool.label}<small>{tool.detail}</small></span></button
      >
    {/each}
    {#if current.props?.length}<button class="wide secondary" onclick={() => build()}
        >Undo last object ({current.props.length}/16)</button
      >{/if}
  {:else if panel === 'library'}
    {#if !count}<p>Remix a planet and save it here. Your worlds stay in this browser.</p>{/if}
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
    <p>
      Pick a planet, drag to turn it, and scroll to zoom. Land and follow the golden stars. Collect all five
      on foot.
    </p>
    <p>
      Move with WASD, drag to look, press Space to jump and F to toss a ball. On touchscreens use the joystick
      and action buttons.
    </p>
    <p>
      G toggles flight. Press M to visit a town or B to place an object. Press Enter to chat and Esc to return
      to orbit. Use Remix to change a planet and save your own version.
    </p>
    <button class="secondary wide" onclick={() => (volume = sound.toggle())}
      ><Icon name={volume ? 'sound' : 'muted'} /> Sound {volume ? 'on' : 'off'}</button
    >
  {:else if panel === 'share'}
    <p>
      Anyone with this link can visit and remix this snapshot of {current.name}. The link carries the verified
      Hashtree block.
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
    <p>To play together across devices, both land and choose the same Nostr relay in Planet chat.</p>
  {:else if panel === 'profile'}
    <p>Choose your suit and guest name. A temporary Nostr key signs your presence each time you land.</p>
    <label>Display name<input bind:value={guest} maxlength="32" /></label>
    <div class="choices suits">
      {#each colors as c, i}<button
          aria-label={'Suit ' + (i + 1)}
          class:selected={color === c}
          style:background={c}
          onclick={() => (color = c)}
        ></button>{/each}
    </div>
    <button class="accent wide" onclick={closePanel}>Done</button>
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
      <summary>Connect a Nostr relay</summary>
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
