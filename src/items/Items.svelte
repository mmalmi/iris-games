<script lang="ts">
  import { onMount } from 'svelte'
  import { npubEncode } from 'nostr-tools/nip19'
  import Icon from '../Icon.svelte'
  import { ensureGraph, isStoreAuthorAllowed } from '../publisher-directory'
  import { queryPublicNostr } from '../nostr-bus'
  import { ITEM_FILTER, fetchItemFile, latestItems, type Item, type FileRef } from './catalog'
  import { shelf } from '../shelf'
  import { prepareGlb, GLB_LIMIT, MODEL_LIMIT } from './glb'
  import { preview, renderSize, paintRender } from './preview'
  import beacon from './beacon.glb?url'
  import grove from './grove.glb?url'
  import toadstools from './toadstools.glb?url'

  export let game = ''
  export let finish: (model?: Uint8Array) => void

  const starters: Item[] = [
    { slug:'beacon', title:'Harbor beacon', topics:['Coast','Building'] },
    { slug:'grove', title:'Snowy grove', topics:['Trees','Winter'] },
    { slug:'toadstools', title:'Toadstools', topics:['Forest','Fungi'] },
  ].map(item => ({ ...item, description:'', license:'CC0-1.0', files:[] }))
  const sources = new Map(starters.map((item,i) => [item,[beacon,grove,toadstools][i]]))
  const lifetime = new AbortController()
  let request = new AbortController()
  let dialog: HTMLDialogElement
  let input: HTMLInputElement
  let items = starters
  let selected = starters[0]
  let query = ''
  let mesh: Uint8Array | undefined
  let model: ReturnType<typeof prepareGlb> | undefined
  let metres: number | undefined
  const rounded = (n: number) => Number(n.toPrecision(5))
  $: target = model && metres === rounded(model.initial) ? model.initial : metres
  $: valid = model && target !== undefined && model.accepts(target)
  $: factor = valid && target !== undefined && model ? target / model.source : 0
  const compact = (n: number) => Number(n.toPrecision(3))
  function output(download: boolean) {
    if (!mesh || !model || !valid) return
    const bytes = target === model.initial ? mesh : model.encode(target)
    if (download) save(bytes,'pak')
    else finish(bytes)
  }
  let render: Uint8Array | undefined
  $: size = render && renderSize(render)
  let original: Uint8Array | undefined
  let angle = -0.5
  let status = '', error = '', busy = false, discovering = false
  let local: Item | undefined
  $: results = items.filter(item => [item.title,item.creator,item.material,item.description,item.license,...item.topics,
    ...item.files.map(f => f.format), item.author ? npubEncode(item.author) : 'glb'].join(' ').toLowerCase().includes(query.trim().toLowerCase()))

  function edition(item: Item, starter: Item) {
    return item.author === shelf.author && item.slug === 'iris-games-'+starter.slug
  }

  function select(item: Item) {
    request.abort()
    request = new AbortController()
    busy = false
    selected = item
    model = metres = undefined
    render = original = mesh = undefined
    angle = -0.5
    error = ''
  }

  async function discover() {
    discovering = true
    status = 'Searching your network…'
    try {
      const [result, graph] = await Promise.all([
        queryPublicNostr([ITEM_FILTER], { signal:lifetime.signal, maxEvents:128, timeoutMs:5500 }),
        ensureGraph(),
      ])
      const found = latestItems(result.events.filter(e => isStoreAuthorAllowed(e.pubkey)))
      // Keep offline starters available once, even when their signed editions appear.
      const offline = starters.filter(s => !found.some(i => edition(i,s)))
      items = [...(local ? [local] : []), ...offline, ...found]
      status = found.length ? found.length+' from your network' : !graph || !result.settled ?
        'Network unavailable. Try again.' : 'No items in your network yet.'
    } catch { status = 'Could not load items. Try again.' }
    finally { discovering = false }
  }

  function save(bytes: Uint8Array, extension: string) {
    const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)]))
    const link = document.createElement('a')
    link.href = url
    link.download = selected.slug+'.'+extension
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 30000)
  }

  async function load(item: Item, file?: FileRef | File) {
    select(item)
    const { signal } = request
    busy = true
    try {
      let bytes: Uint8Array
      if (file instanceof File) {
        if (file.size > GLB_LIMIT) throw Error('Choose a GLB up to 8 MiB.')
        bytes = new Uint8Array(await file.arrayBuffer())
      } else if (file) {
        bytes = await fetchItemFile(file, signal)
      } else {
        const response = await fetch(sources.get(item)!, {signal})
        if (!response.ok) throw Error('Could not load example.')
        bytes = new Uint8Array(await response.arrayBuffer())
      }
      signal.throwIfAborted()
      original = bytes
      const prepared = prepareGlb(bytes, item.title)
      mesh = prepared.encode(prepared.initial)
      model = prepared
      metres = rounded(prepared.initial)
    } catch (e) {
      if (!signal.aborted) error = original || file instanceof File ?
        (e instanceof Error && !/JSON|undefined|null/.test(e.message) ? e.message : 'Unsupported or invalid GLB.') :
        'Could not verify or load this model.'
    } finally { if (!signal.aborted) busy = false }
  }

  let localFile: File
  function openFile() {
    const file = input.files?.[0]
    if (!file) return
    localFile = file
    items = items.filter(item => item !== local)
    local = { slug:'local', title:file.name.replace(/\.glb$/i,'').slice(0,80), license:'Local file', files:[], description:'', topics:[] }
    items = [local,...items]
    query = ''
    input.value = ''
    void load(local,file)
  }

  async function showRender(item: Item) {
    select(item)
    const file = item.files.find(f => f.format === 'png' || f.format === 'webp')
    if (!file) return
    const { signal } = request
    busy = true
    try {
      const bytes = await fetchItemFile(file, signal)
      if (!signal.aborted) render = bytes
    } catch { if (!signal.aborted) error = 'Could not load preview.' }
    finally { if (!signal.aborted) busy = false }
  }

  async function download(file: FileRef) {
    const { signal } = request
    busy = true
    error = ''
    try {
      const bytes = await fetchItemFile(file,signal)
      if (!signal.aborted) save(bytes,file.format)
    } catch { if (!signal.aborted) error = 'File missing or verification failed.' }
    finally { if (!signal.aborted) busy = false }
  }

  onMount(() => {
    dialog.showModal()
    void load(selected)
    return () => { lifetime.abort(); request.abort(); dialog.close() }
  })
</script>

<dialog bind:this={dialog} aria-label="Item catalog" oncancel={() => finish()}>
  <header>
    <h2>Items</h2>
    <button onclick={() => input.click()}><Icon name="folder" size={16}/> Open GLB</button>
    <input type="file" hidden accept=".glb" bind:this={input} onchange={openFile}/>
    <button aria-label="Close items" onclick={() => finish()}><Icon name="close"/></button>
  </header>
  <div class="columns">
    <aside>
      <input type="search" aria-label="Search items" placeholder="Search items" bind:value={query}/>
      <div class="list">
        {#each results as item (item)}
          <button class="entry" aria-pressed={selected === item || (sources.has(selected) && edition(item,selected))} onclick={() => {
            const glb = item.files.find(f => f.format === 'glb')
            if (item === local) void load(item,localFile)
            else if (!item.author || glb) void load(item,glb)
            else void showRender(item)
          }}>
            <strong dir="auto">{item.title}</strong>
            <small>{item.author ? item.files.map(f => f.format.toUpperCase()).join(' · ') : item === local ? 'Local' : item.topics.join(' · ')}</small>
          </button>
        {:else}
          <small>No matches</small>
        {/each}
      </div>
      <button onclick={discover} disabled={discovering}><Icon name="discover" size={17}/> Browse Nostr</button>
      {#if status}<small role="status">{status}</small>{/if}
    </aside>
    <section>
      {#if mesh}
        <div class="stage">
          <canvas width="540" height="540" aria-label="Game model preview" use:preview={{mesh,angle}}></canvas>
          <input type="range" min={-3.142} max={3.142} step="0.01" aria-label="Rotate model" bind:value={angle}/>
        </div>
      {:else if render && size}
        <canvas aria-label="Render preview" class="render" width={size.width} height={size.height} use:paintRender={render}></canvas>
      {/if}
      <h3 dir="auto">{selected.title}</h3>
      <small>{selected.license}{#if selected.creator} · By <bdi>{selected.creator}</bdi>{:else if !selected.author && selected !== local} · Iris Games{/if}</small>
      {#if selected.author}
        <details>
          <summary>About & credits</summary>
          {#if selected.description}<p dir="auto">{selected.description}</p>{/if}
          <span>Published by {npubEncode(selected.author)}</span>
          {#if selected.source}<span>{selected.source}</span>{/if}
        </details>
      {/if}
      {#if selected.mass || selected.density || selected.material}
        <p>{[selected.material, selected.mass && selected.mass+' kg', selected.density && selected.density+' kg/m³'].filter(Boolean).join(' · ')}{factor && factor !== 1 ? ' · at original size' : ''}</p>
      {/if}
      {#if busy}<p role="status">Loading…</p>{/if}
      {#if error}<p role="alert">{error}</p>{/if}
      {#if mesh}
        <p>{new DataView(mesh.buffer).getUint32(10,true)/3} triangles · {Math.ceil(mesh.length/1024)} KiB · Static colors</p>
        {#if model}
          <div class="scale">
            <label>{['Width','Height','Depth'][model.axis]}
              <input type="number" step="any" inputmode="decimal" bind:value={metres}/> m
            </label>
            <button disabled={target === model.initial} onclick={() => metres = rounded(model!.initial)}>Reset</button>
          </div>
          {#if valid}
            <small>{model.dimensions.map(d => compact(d * factor)).join(' × ')} m · {compact(factor)}× original</small>
          {:else}
            <small role="alert">Choose {rounded(model.min)} to {rounded(model.max)} m to keep the proportions.</small>
          {/if}
        {/if}
        {#if game}
          {#if mesh.length <= MODEL_LIMIT}
            <button class="use" disabled={!valid} onclick={() => output(false)}>Add to {game}</button>
            <small>The game can save and share this mesh.</small>
          {:else}
            <p>Reduce the mesh to 240 KiB to add it in game.</p>
          {/if}
        {/if}
      {:else if !busy && !error}
        <p>Download only. A GLB is needed for placement.</p>
      {/if}
      <div class="files">
        {#if mesh}<button disabled={!valid} onclick={() => output(true)}><Icon name="drop" size={15}/> PAK</button>{/if}
        {#if original && selected !== local}<button onclick={() => original && save(original,'glb')}><Icon name="drop" size={15}/> GLB</button>{/if}
        {#each selected.files as file}
          {#if file.format !== 'glb' || !original}
            <button disabled={busy} onclick={() => download(file)}><Icon name="drop" size={15}/> {file.format.toUpperCase()} · {Math.ceil(file.size/1024)} KiB</button>
          {/if}
        {/each}
      </div>
    </section>
  </div>
</dialog>

<style>
  dialog {
    box-sizing:border-box; color-scheme: dark; font: 450 16px/1.35 var(--font-ui,'Outfit Variable',sans-serif);
    width: min(760px,96vw); max-width: 100%; max-height: 94dvh; margin: auto;
    border-radius: 22px; background: #141931; color: #f7f8ff; border: 1px solid #ffffff30;
    padding: 18px; box-shadow: 0 25px 85px #0009; touch-action: auto; overscroll-behavior: contain;
  }
  dialog::backdrop {background:#080b1ebd; backdrop-filter:blur(6px)}
  dialog * {box-sizing:border-box}
  header,.files,button {display:flex; align-items:center; gap:8px}
  header {position:static; margin-bottom:14px}
  h2,h3,p {margin:0; color:inherit; line-height:1.28; text-align:left}
  h2 {margin-right:auto; font-size:24px}
  h3 {font-size:21px}
  button,input[type=search],input[type=number] {
    font:inherit; font-size:15px; color:inherit; border:1px solid #ffffff20;
    background:#ffffff0d; padding:8px 12px; min-height:40px; border-radius:12px;
  }
  button {justify-content:center; cursor:pointer; font-weight:550; white-space:normal; height:auto; flex-shrink:0}
  button:hover {background:#ffffff1a}
  button:disabled {opacity:.55;cursor:default}
  button.use {color:#121829; background:#d5ff78; width:100%; min-height:44px}
  .columns {display:grid; grid-template-columns: minmax(0, 34%) minmax(0,1fr); gap:18px}
  aside,section,.list {display:flex; flex-direction:column; gap:9px; overflow-wrap:anywhere; min-width:0}
  .list {max-height:42dvh; overflow:auto; gap:4px}
  .entry {line-height:1.35; align-items:start; flex-direction:column; gap:2px; background:none; border-color:transparent; text-align:left}
  .entry[aria-pressed=true] {background:#d5ff7816; border-color:#d5ff7880; color:#d5ff78}
  input,small,p {margin:0}
  small,p {font-size:14px; color:#bdc7e4}
  details {color:#bdc7e4;font-size:14px}
  summary {cursor:pointer}
  details p {margin-top:5px}
  span {display:block;user-select:text;font-size:12px;padding-top:5px}
  .scale,.scale label {display:flex;align-items:center;gap:8px;font-size:15px}
  .scale label {flex:1}
  input[type=number] {width:105px;max-width:30vw;font-size:16px}
  [role=alert] {color:#ffc3b5}
  .files {flex-wrap:wrap}
  .stage {display:grid; justify-items:center; padding:6px 0 12px; border-radius:15px;
    background:radial-gradient(ellipse at 50% 42%,#59658c,#2c3554 65%,#212942)}
  canvas {position:static; z-index:auto; width:min(100%,32dvh); height:auto; aspect-ratio:1; transform:none}
  canvas.render {width:100%; max-height:32dvh; object-fit:contain}
  input[type=range] {width:50%; accent-color:#d5ff78; touch-action:pan-y}
  @media(max-width:580px) {
    dialog {padding:12px}
    .columns {grid-template-columns:100%; gap:10px}
    aside {display:grid; grid-template-columns:minmax(0,1fr) auto; gap:6px}
    .list {grid-column:1/-1; grid-row:2; flex-direction:row; max-height:100px}
    .entry {min-width:112px; max-width:160px; flex:1 0 auto; padding:7px}
    aside>small {grid-column:1/-1}
    canvas {width:min(100%,25dvh)}
  }
</style>
