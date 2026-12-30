<script lang="ts">
  import { onMount } from 'svelte'
  import { npubEncode } from 'nostr-tools/nip19'
  import CopyLabel from '../CopyLabel.svelte'
  import Icon from '../Icon.svelte'
  import { ensureGraph, isStoreAuthorAllowed } from '../publisher-directory'
  import { queryPublicNostr } from '../nostr-bus'
  import { ITEM_FILTER, fetchItemFile, latestItems, type Item, type FileRef } from './catalog'
  import { expandCollections, indexItems } from './collections'
  import { shelf } from '../shelf'
  import { prepareGlb, GLB_LIMIT, MODEL_LIMIT } from './glb'
  import { isRigged, prepareRig } from './rig'
  import { preview, renderSize, paintRender } from './preview'
  import { countProtectedItems, infiniteScroll, reconcileViewportSafeList } from '../list-stability'
  import icons from './starters.webp?url'
  import bench from './log-bench.glb?url'
  import door from './oak-door.glb?url'
  import doorway from './timber-doorway.glb?url'
  import mirror from './silver-mirror.glb?url'

  import type { Account } from '../accounts'
  import PublishItem from './PublishItem.svelte'
  export let account: Account | undefined = undefined
  export let game = ''
  /** The game takes models with a skeleton. */
  export let rigs = false
  export let finish: (model?: Uint8Array) => void

  const outfitPrompt =
    'Read https://games.iris.to/docs/items.md (Outfits with a skeleton) and build one complete whole-body outfit as a rigged glTF 2.0 .glb for ' + game + ' ' +
    '(+Y up, one skeleton with bones named Hips, Spine, Head, LeftArm, LeftForeArm, LeftHand, LeftUpLeg, LeftLeg, LeftFoot and the same for Right, ' +
    'smooth skin weights at elbows and knees, vertex/base colors only, <= 240 KiB converted; optionally a second mesh so that one is named Man and one Woman). ' +
    'Give me the .glb file so I can load it with Open GLB. My outfit idea is '
  const itemPrompt = rigs ? outfitPrompt :
    'Use https://games.iris.to/docs/items.md and https://games.iris.to/examples/items/mesh.py to build a static glTF 2.0 .glb 3D item for Iris Games ' +
    '(metres, +Y up, vertex/base colors only, optional Snap_ empties, <= 240 KiB after IMDL conversion). ' +
    'Validate with `pnpm games model <item>.glb /tmp/check.pak` if available, and give me the .glb file so I can load it with Open GLB. My item idea is '
  let promptCopied = false
  let promptTimer: ReturnType<typeof setTimeout> | undefined
  async function copyItemPrompt() {
    try {
      await navigator.clipboard.writeText(itemPrompt)
      promptCopied = true
      clearTimeout(promptTimer)
      promptTimer = setTimeout(() => {
        promptCopied = false
      }, 1800)
    } catch {
      /* Clipboard unavailable. */
    }
  }

  const starters: Item[] = [
    { slug:'log-bench', title:'Log bench', topics:['oak','bench','seating','wood'] },
    { slug:'oak-door', title:'Oak door', topics:['door','hinged','wood','iron'] },
    { slug:'timber-doorway', title:'Timber doorway', topics:['frame','entrance','door','timber'] },
    { slug:'silver-mirror', title:'Silver mirror', topics:['mirror','reflection','bronze','glass'] },
  ].map(item => ({ ...item, mood:'rustic', description:'', license:'CC0-1.0', files:[] }))
  const sources = new Map(starters.map((item,i) => [item,[bench,door,doorway,mirror][i]]))
  const lifetime = new AbortController()
  let request = new AbortController()
  let dialog: HTMLDialogElement
  let input: HTMLInputElement
  let items = starters
  let selected = starters[0]
  let pending: Item | undefined
  let details: HTMLElement
  $: active = pending ?? selected
  let query = ''
  let mesh: Uint8Array | undefined
  let model: ReturnType<typeof prepareGlb> | ReturnType<typeof prepareRig> | undefined
  $: rigged = !!model && 'rigged' in model
  let metres: number | undefined
  const rounded = (n: number) => Number(n.toPrecision(5))
  $: target = model && metres === rounded(model.initial) ? model.initial : metres
  $: valid = model && target !== undefined && model.accepts(target)
  $: factor = valid && target !== undefined && model ? target / model.source : 0
  const compact = (n: number) => Number(n.toPrecision(3))
  function output(download: boolean) {
    if (busy || !mesh || !model || !valid) return
    const bytes = target === model.initial ? mesh : model.encode(target)
    if (download) save(bytes,'pak')
    else finish(bytes)
  }
  let render: Uint8Array | undefined
  $: size = render && renderSize(render)
  let original: Uint8Array | undefined
  let status = '', error = '', busy = false, discovering = false
  let local: Item | undefined
  let mood = '', facet = ''
  let sheets = new Map<string,string>()
  const sheetCache = new Map<string,string>()
  let list: HTMLDivElement
  const INITIAL_VISIBLE = 24
  const VISIBLE_STEP = 24
  let visibleCount = INITIAL_VISIBLE
  let pendingItems: Item[] | null = null
  let pendingNewCount = 0
  let pendingChanges = 0

  function itemKey(item: Item) {
    if (sources.has(item)) return shelf.author + ':iris-games-' + item.slug
    return item === local ? 'local' : (item.author ?? 'starter') + ':' + item.slug
  }

  $: library = indexItems(items)
  $: results = library.find(query,mood,facet)
  $: visible = results.slice(0, visibleCount)
  $: hasMore = visibleCount < results.length

  function resetWindow() {
    if (pendingItems) {
      items = pendingItems
      pendingItems = null
      pendingNewCount = 0
      pendingChanges = 0
    }
    visibleCount = INITIAL_VISIBLE
    list?.scrollTo(0,0)
  }

  function loadMore() {
    if (visibleCount < results.length) {
      visibleCount = Math.min(results.length, visibleCount + VISIBLE_STEP)
    }
  }

  function applyPending() {
    if (!pendingItems) return
    items = pendingItems
    pendingItems = null
    pendingNewCount = 0
    pendingChanges = 0
    visibleCount = INITIAL_VISIBLE
    list?.scrollTo(0,0)
  }

  function clearSearch() {
    query = mood = facet = ''
    resetWindow()
  }

  // The site's image policy accepts inline data. Encode each verified
  // sheet once and share it across the visible rows.
  function sheetUrl(digest: string, bytes: Uint8Array) {
    const cached = sheetCache.get(digest)
    if (cached) return cached
    let binary = ''
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    }
    const url = 'data:image/webp;base64,' + btoa(binary)
    sheetCache.set(digest, url)
    return url
  }

  function mergeSheets(rawSheets: ReadonlyMap<string, Uint8Array>) {
    if (!rawSheets.size) return
    let changed = false
    for (const digest of rawSheets.keys()) {
      if (!sheets.has(digest)) {
        changed = true
        break
      }
    }
    if (!changed) return
    const next = new Map(sheets)
    for (const [digest, data] of rawSheets) {
      if (!next.has(digest)) next.set(digest, sheetUrl(digest, data))
    }
    sheets = next
  }

  function reconcileDiscovered(found: Item[], rawSheets: ReadonlyMap<string, Uint8Array>) {
    mergeSheets(rawSheets)
    // Keep offline starters available once, even when their signed editions appear.
    const offline = starters.filter(s => !found.some(i => edition(i,s)))
    const candidate = [...(local ? [local] : []), ...offline, ...found]
    const protectedVisible = countProtectedItems(list, results, itemKey)
    let protectedInItems = 0
    if (protectedVisible > 0) {
      const boundaryKey = itemKey(results[protectedVisible - 1]!)
      const idx = items.findIndex(item => itemKey(item) === boundaryKey)
      protectedInItems = idx >= 0 ? idx + 1 : 0
    }
    const reconciled = reconcileViewportSafeList({
      current: items,
      incoming: candidate,
      keyOf: itemKey,
      protectedCount: protectedInItems,
    })
    // Signed editions can supply thumbnails without moving the starter rows.
    items = reconciled.displayed.map(item =>
      sources.has(item) ? found.find(other => edition(other, item)) ?? item : item,
    )
    pendingItems = reconciled.pending
    pendingNewCount = reconciled.pendingNewCount
    pendingChanges = reconciled.pendingChanges
  }

  function edition(item: Item, starter: Item) {
    return item.author === shelf.author && item.slug === 'iris-games-'+starter.slug
  }

  // Hold the last complete preview and its layout until the replacement is
  // ready. Model-to-model changes reuse the canvas and its GPU resources.
  function begin(item: Item) {
    request.abort()
    request = new AbortController()
    pending = item
    busy = true
    return request.signal
  }

  function present(item: Item) {
    pending = undefined
    busy = false
    details.scrollTop = 0
    selected = item
    model = metres = undefined
    render = original = mesh = undefined
    error = ''
  }

  async function discover() {
    discovering = true
    status = 'Searching your network…'
    const streamBatches = !items.some(item => item.author)
    try {
      const [result, graph] = await Promise.all([
        queryPublicNostr([ITEM_FILTER], { signal:lifetime.signal, maxEvents:128, timeoutMs:5500 }),
        ensureGraph(),
      ])
      const listings = latestItems(result.events.filter(e => isStoreAuthorAllowed(e.pubkey)))
      const batch = await expandCollections(
        listings,
        lifetime.signal,
        undefined,
        streamBatches
          ? (partial) => {
              if (partial.items.length) reconcileDiscovered(partial.items, partial.sheets)
            }
          : undefined,
      )
      lifetime.signal.throwIfAborted()
      const found = batch.items
      reconcileDiscovered(found, batch.sheets)
      status = found.length ? found.length+' from your network' : !graph || !result.settled ?
        'Network unavailable. Try again.' : 'No items in your network yet.'
      if (batch.skipped) status = found.length+' items · Some collections unavailable'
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
    const signal = begin(item)
    let bytes: Uint8Array | undefined
    try {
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
      const prepared = (rigs && isRigged(bytes) ? prepareRig : prepareGlb)(bytes, item.title)
      const next = prepared.encode(prepared.initial)
      present(item)
      original = bytes
      mesh = next
      model = prepared
      metres = rounded(prepared.initial)
    } catch (e) {
      if (signal.aborted) return
      present(item)
      original = bytes
      error = bytes || file instanceof File ?
        (e instanceof Error && !/JSON|undefined|null/.test(e.message) ? e.message : 'Unsupported or invalid GLB.') :
        'Could not verify or load this model.'
    }
  }

  let localFile: File
  function openFile() {
    const file = input.files?.[0]
    if (!file) return
    localFile = file
    items = items.filter(item => item !== local)
    local = { slug:'local', title:file.name.replace(/\.glb$/i,'').slice(0,80), license:'Local file', files:[], description:'', topics:[] }
    if (pendingItems) pendingItems = [local, ...pendingItems.filter(item => item.slug !== 'local')]
    items = [local,...items]
    clearSearch()
    input.value = ''
    void load(local,file)
  }

  async function showRender(item: Item) {
    const signal = begin(item)
    const file = item.files.find(f => f.format === 'png' || f.format === 'webp')
    try {
      const bytes = file && await fetchItemFile(file, signal)
      if (signal.aborted) return
      present(item)
      render = bytes
    } catch {
      if (signal.aborted) return
      present(item)
      error = 'Could not load preview.'
    }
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
    void discover()
    return () => { clearTimeout(promptTimer); lifetime.abort(); request.abort(); dialog.close() }
  })
</script>

<dialog bind:this={dialog} aria-label="Item catalog" oncancel={() => finish()}>
  <header>
    <h2>Items</h2>
    <button type="button" onclick={copyItemPrompt} title="Copy an AI agent prompt to create a 3D item">
      <CopyLabel copied={promptCopied} icon="spark" iconSize={16} label="AI prompt" copiedLabel="Copied" />
    </button>
    <button onclick={() => input.click()}><Icon name="folder" size={16}/> Open GLB</button>
    <input type="file" hidden accept=".glb" bind:this={input} onchange={openFile}/>
    <button aria-label="Close items" onclick={() => finish()}><Icon name="close"/></button>
  </header>
  <div class="columns">
    <aside>
      <input type="search" aria-label="Search items" maxlength="120" placeholder="Search items or tags" bind:value={query} oninput={resetWindow}/>
      <div class="filters">
        <select aria-label="Mood" bind:value={mood} disabled={!library.moods.length} onchange={resetWindow}>
          <option value="">All moods</option>
          {#if mood && !library.moods.includes(mood)}<option value={mood}>{mood}</option>{/if}
          {#each library.moods as name}
            <option value={name}>{name[0].toUpperCase()+name.slice(1)}</option>
          {/each}
        </select>
        <select aria-label="Filter items" bind:value={facet} onchange={resetWindow}>
          <option value="">All items</option>
          {#each library.filters as filter}
            <optgroup label={filter.label}>
              {#if filter.label === 'Tag' && facet.startsWith('Tag/') && !filter.options.includes(facet.slice(4))}
                <option value={facet}>{facet.slice(4)}</option>
              {/if}
              {#each filter.options as option}
                <option value={filter.label+'/'+option}>{option}</option>
              {/each}
            </optgroup>
          {/each}
        </select>
      </div>
      <div class="list-wrap">
        {#if pendingItems}
          <button type="button" class="pending-pill" data-testid="items-pending-update" onclick={applyPending}>
            {pendingNewCount > 0 ? `↑ ${pendingNewCount} new ${pendingNewCount === 1 ? 'item' : 'items'}` : `↑ Update list (${pendingChanges})`}
          </button>
        {/if}
        <div class="list" bind:this={list} data-testid="items-list">
          {#each visible as item (itemKey(item))}
            {@const starter = starters.findIndex(s => s === item || edition(item,s))}
            <button class="entry" data-list-key={itemKey(item)} aria-pressed={itemKey(active) === itemKey(item)} onclick={() => {
              const glb = item.files.find(f => f.format === 'glb')
              if (item === local) void load(item,localFile)
              else if (!item.author || glb) void load(item,glb)
              else void showRender(item)
            }}>
              {#if item.tile && sheets.has(item.tile.digest)}
                {@const tile = item.tile}
                <i aria-hidden="true">
                  <img alt="" src={sheets.get(tile.digest)} width="384" height={tile.rows*48}
                    style:left={-(tile.slot%8)*48+'px'} style:top={-Math.floor(tile.slot/8)*48+'px'}/>
                </i>
              {:else if starter >= 0}
                <i aria-hidden="true">
                  <img alt="" src={icons} width="192" height="48" style:left={-starter*48+'px'}/>
                </i>
              {/if}
              <div>
                <strong dir="auto">{item.title}</strong>
                <small>{item.mood || (item.author ? item.files.map(f => f.format.toUpperCase()).join(' · ') : item === local ? 'Local' : item.topics.join(' · '))}</small>
              </div>
            </button>
          {:else}
            <button onclick={clearSearch}>No matches · Clear filters</button>
          {/each}
          {#if hasMore}
            <div class="sentinel" aria-hidden="true"
              use:infiniteScroll={{ root: list, hasMore, preloadPx: 260, progress: visible.length, onLoadMore: loadMore }}></div>
          {/if}
        </div>
      </div>
      <button class="discover" onclick={discover} disabled={discovering}><Icon name="discover" size={17}/> Refresh</button>
      <small class="status" role="status">
        {#if status}{status}{/if}{#if results.length !== items.length}{status ? ' · ' : ''}{results.length} found{:else if items.length > starters.length}{status ? ' · ' : ''}{results.length} items{/if}
      </small>
    </aside>
    <section bind:this={details} aria-busy={busy} inert={!!pending}>
      {#if mesh || (render && size) || busy}
        <div class="stage">
          {#if mesh}
            <canvas width="540" height="540" aria-label="Game model preview" title="Drag or use arrow keys to rotate. Home resets the view." use:preview={{mesh}}></canvas>
          {:else if render && size}
            {#key render}<canvas aria-label="Render preview" class="render" width={size.width} height={size.height} use:paintRender={render}></canvas>{/key}
          {:else}
            <div class="stage-placeholder" aria-hidden="true"></div>
          {/if}
          {#if busy}<span class="stage-status" role="status">Loading {pending?.title ?? selected.title}…</span>{/if}
        </div>
      {/if}
      <h3 dir="auto">{selected.title}</h3>
      <small>{selected.license}{#if selected.creator} · By <bdi>{selected.creator}</bdi>{:else if !selected.author && selected !== local} · Iris Games{/if}</small>
      {#if error}<p role="alert">{error}</p>{/if}
      {#if mesh}
        {#if rigged}
          <small>Bends with the body and takes its size.</small>
        {:else if model}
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
            <small>{rigged ? 'The game can save this outfit.' : 'The game can save and share this mesh.'}</small>
          {:else}
            <p>Reduce the mesh to 240 KiB to add it in game.</p>
          {/if}
        {/if}
      {:else if !busy && !error}
        <p>Download only. A GLB is needed for placement.</p>
      {/if}
      {#if mesh}
        <p>{new DataView(mesh.buffer).getUint32(10,true)/3} triangles · {Math.ceil(mesh.length/1024)} KiB · {rigged ? 'With skeleton' : 'Static colors'}</p>
      {/if}
      {#if selected === local && original && mesh && !pending}
        {#key account?.pubkey}
          <PublishItem {account} bytes={original}/>
        {/key}
      {/if}
      {#if selected.author}
        {#if selected.mood || selected.topics.length}
          <div class="tags">
            {#if selected.mood}
              <button aria-pressed={mood === selected.mood} onclick={() => {mood = mood === selected.mood ? '' : selected.mood || ''; resetWindow()}}>{selected.mood}</button>
            {/if}
            {#each selected.topics.slice(0,3) as topic}
              {@const key = 'Tag/' + topic.toLowerCase()}
              <button aria-pressed={facet === key} onclick={() => {facet = facet === key ? '' : key; resetWindow()}}>#{topic}</button>
            {/each}
          </div>
        {/if}
        <details>
          <summary>About & credits</summary>
          {#if selected.collection}<p>{selected.collection} · {selected.topics.map(t => '#'+t).join(' ')}</p>{/if}
          {#if selected.description}<p dir="auto">{selected.description}</p>{/if}
          <span>Published by {npubEncode(selected.author)}</span>
          {#if selected.source}<span>{selected.source}</span>{/if}
        </details>
      {/if}
      {#if selected.mass || selected.density || selected.material}
        <p>{[selected.material, selected.mass && selected.mass+' kg', selected.density && selected.density+' kg/m³'].filter(Boolean).join(' · ')}{factor && factor !== 1 ? ' · at original size' : ''}</p>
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
    height:min(735px,94dvh); overflow:hidden; width: min(842px,96vw); max-width: 100%; max-height: 94dvh; margin: auto;
    border-radius: 22px; background: #141931; color: #f7f8ff; border: 1px solid #ffffff30;
    padding: 18px; box-shadow: 0 25px 85px #0009; touch-action: auto; overscroll-behavior: contain;
  }
  dialog[open] {display:grid; grid-template-rows:auto minmax(0,1fr)}
  dialog::backdrop {background:#080b1ebd; backdrop-filter:blur(6px)}
  dialog * {box-sizing:border-box}
  header,.files,button {display:flex; align-items:center; gap:8px}
  header {position:static; margin-bottom:14px}
  h2,h3,p {margin:0; color:inherit; line-height:1.28; text-align:left}
  h2 {margin-right:auto; font-size:24px}
  h3 {font-size:21px}
  button,select,input[type=search],input[type=number] {
    font:inherit; font-size:15px; color:inherit; border:1px solid #ffffff20;
    background:#ffffff0d; padding:8px 12px; min-height:40px; border-radius:12px;
  }
  button {justify-content:center; cursor:pointer; font-weight:550; white-space:normal; height:auto; flex-shrink:0}
  button:hover {background:#ffffff1a}
  button:disabled {opacity:.55;cursor:default}
  button.use {color:#121829; background:#d5ff78; width:100%; min-height:44px}
  section {min-height:0; overflow:auto; overflow-anchor:none; overscroll-behavior:contain}
  section > * {flex:none}
  .columns {min-height:0;display:grid; grid-template-rows:minmax(0,1fr); grid-template-columns: minmax(0, 38%) minmax(0,1fr); gap:18px}
  aside,section,.list {display:flex; flex-direction:column; gap:9px; overflow-wrap:anywhere; min-width:0}
  .filters,.tags {display:flex; align-items:center; gap:6px}
  .filters select {flex:1; min-width:0; padding:6px; background:#242b45; font-size:14px}
  .filters select:disabled {opacity:.5; cursor:default}
  .tags {flex-wrap:wrap}
  .tags button {font-size:13px; padding:4px 8px; min-height:28px; color:#c6d6f7; border-radius:9px;overflow-wrap:anywhere;max-width:100%}
  .tags button[aria-pressed=true] {color:#d5ff78; border-color:#d5ff7880}
  aside {min-height:0;overflow:auto}
  .list-wrap {position:relative; min-width:0;flex:1;min-height:120px}
  .pending-pill {
    position:absolute; top:8px; left:50%; transform:translateX(-50%); z-index:2;
    min-height:30px; padding:4px 12px; border-radius:999px; font-size:13px; font-weight:650;
    background:#d5ff78; color:#121829; border:0; box-shadow:0 6px 20px #0008; white-space:nowrap;
  }
  .pending-pill:hover {background:#e4ff9e}
  .list {height:100%; min-height:120px; overflow:auto; gap:4px; overscroll-behavior:contain; overflow-anchor:auto; contain:layout style}
  .sentinel {flex:0 0 1px; min-width:1px; min-height:1px; pointer-events:none}
  .entry {min-height:60px; line-height:1.35; justify-content:start; gap:9px; padding:6px; background:none; border-color:transparent; text-align:left; contain:layout style}
  .entry div {min-width:0}
  .entry i {position:relative; overflow:hidden; width:48px; height:48px; flex:none; border-radius:9px}
  .entry i img {position:absolute; max-width:none}
  .entry small {display:block;text-transform:capitalize}
  .entry[aria-pressed=true] {background:#d5ff7816; border-color:#d5ff7880; color:#d5ff78}
  .status {min-height:19px}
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
  .stage {position:relative; display:grid; justify-items:center; align-items:center; padding:6px 0 12px; border-radius:15px;
    background:radial-gradient(ellipse at 50% 42%,#59658c,#2c3554 65%,#212942)}
  .stage-placeholder {width:min(100%,32dvh); aspect-ratio:1}
  @keyframes reveal {to {visibility:visible}}
  .stage-status {position:absolute; bottom:8px; text-align:center; font-size:13px; color:#fff; pointer-events:none;
    visibility:hidden; animation:reveal 0s .2s forwards; padding:4px 10px; border-radius:12px; background:#141931ea}
  canvas {position:static; z-index:auto; width:min(100%,32dvh); height:auto; aspect-ratio:1; transform:none}
  canvas.render {width:100%; max-height:32dvh; object-fit:contain}
  canvas:not(.render) {touch-action:none; cursor:grab; user-select:none}
  canvas:not(.render):active {cursor:grabbing}
  canvas:focus-visible {outline:2px solid #d5ff78; border-radius:12px}
  @media(max-width:580px) {
    dialog {padding:12px; height:min(94dvh,920px)}
    header {gap:6px; margin-bottom:10px}
    header h2 {font-size:20px}
    header button {padding:6px 9px; min-height:36px; font-size:13.5px; gap:5px}
    .columns {grid-template-columns:100%;grid-template-rows:auto minmax(0,1fr);gap:10px}
    aside {display:grid; grid-template-columns:minmax(0,1fr) auto; gap:6px}
    .list-wrap,.filters,aside>small {grid-column:1/-1}
    .list {flex-direction:row; align-items:stretch; height:76px; min-height:76px; max-height:76px; touch-action:pan-x pan-y}
    .discover {grid-column:2;grid-row:1}
    .entry {min-width:110px; max-width:180px; min-height:64px; flex:1 0 auto; padding:6px}
    .entry:has(i) {min-width:164px}
    .filters select {min-height:34px}
    section {gap:7px}
    .list-wrap {min-height:0}
    .stage-placeholder,canvas {width:min(100%,25dvh)}
  }
  @media(max-height:500px) {
    dialog {overflow:auto}
    .columns {min-height:400px}
  }
</style>
