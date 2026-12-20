<script lang="ts">
  import { onMount, untrack } from 'svelte'
  import { SvelteMap } from 'svelte/reactivity'
  import Publisher from './Publisher.svelte'
  import Icon from './Icon.svelte'
  import { profileHref } from './entries'
  import { publishPublicNostr, subscribePublicNostr } from './nostr-bus'
  import { directoryRelays } from './relays'
  import { resolveBrowserSigner } from './presence'
  import {
    ensureGraph, fetchPublisherContext, isSocialGraphAuthorAllowed,
    publisherDirectory, relationshipFor, watchPublishers,
  } from './publisher-directory'
  import {
    CREATION_LENGTH, mergePlayer, playerDirectory, playerDraft, playerFilter, readPlayer, type Player,
  } from './game-players'
  import { countProtectedItems, infiniteScroll, reconcileViewportSafeList } from './list-stability'

  interface Props {
    publisher: string
    packageName: string
    viewer: string | null
    viewerName: string
    onSignIn?: () => void
    onOpenProfile?: (pubkey: string) => void
  }

  let { publisher, packageName, viewer, viewerName, onSignIn, onOpenProfile }: Props = $props()
  const directory = $derived(playerDirectory(publisher, packageName))
  const players = new SvelteMap<string, Player>()
  let ready = $state(false)
  let open = $state(false)
  let editing = $state(false)
  let creation = $state('')
  let busy = $state(false)
  let error = $state('')
  let creationsOnly = $state(false)
  const INITIAL_LIMIT = 12
  const LIMIT_STEP = 16
  let limit = $state(INITIAL_LIMIT)
  let closed = false
  let listEl: HTMLDivElement | undefined = $state()
  let displayed = $state.raw<Player[]>([])
  let pending = $state.raw<Player[] | null>(null)
  let pendingNewCount = $state(0)
  let initialSettled = $state(false)
  let syncTrigger = $state(0)
  let forceNextSync = false
  const mine = $derived(viewer ? players.get(viewer) : undefined)
  const listed = $derived(mine?.creation != null)

  onMount(() => () => { closed = true })

  // Only query a game's directory when the player opens it. Never send
  // a list of the viewer's follows in the subscription.
  $effect(() => {
    if (!open) return
    const game = directory
    const owner = viewer
    let coalesceTimer: ReturnType<typeof setTimeout> | undefined
    const settle = () => {
      if (coalesceTimer !== undefined) {
        clearTimeout(coalesceTimer)
        coalesceTimer = undefined
      }
      initialSettled = true
    }
    void ensureGraph()
    const sub = subscribePublicNostr([playerFilter(game)], {
      onEvent(event) {
        const profile = readPlayer(game, event)
        if (profile) {
          mergePlayer(players, profile, owner)
          if (!initialSettled && coalesceTimer === undefined) {
            coalesceTimer = setTimeout(settle, 150)
          }
        }
      },
      onEose() {
        ready = true
        settle()
      },
      onError() {
        ready = true
        settle()
      },
    }, { relays: directoryRelays, includeP2P: true, cache: 'cache-first' })
    return () => {
      if (coalesceTimer !== undefined) clearTimeout(coalesceTimer)
      sub.close()
    }
  })

  const ranked = $derived.by(() => {
    const dir = $publisherDirectory
    void dir.graphVersion
    const rank = (pk: string) => pk === viewer ? -1 : (relationshipFor(dir, pk).distance ?? 1000)
    return [...players.values()]
      .filter(p => p.creation !== null && (p.pubkey === viewer || isSocialGraphAuthorAllowed(p.pubkey)))
      .sort((a,b) => rank(a.pubkey) - rank(b.pubkey) || b.time - a.time || a.id.localeCompare(b.id))
  })

  $effect(() => {
    void syncTrigger
    if (!open || !initialSettled) return
    const incoming = ranked
    untrack(() => {
      const allowHeadUpdate = forceNextSync || displayed.length === 0
      forceNextSync = false
      const protectedVisible = allowHeadUpdate
        ? 0
        : countProtectedItems(listEl, filtered, (p) => p.pubkey, { scrollContainer: false })
      let protectedInDisplayed = 0
      if (protectedVisible > 0) {
        const boundaryKey = filtered[protectedVisible - 1]!.pubkey
        const idx = displayed.findIndex((p) => p.pubkey === boundaryKey)
        protectedInDisplayed = idx >= 0 ? idx + 1 : 0
      }
      const res = reconcileViewportSafeList({
        current: displayed,
        incoming,
        keyOf: (p) => p.pubkey,
        protectedCount: protectedInDisplayed,
        allowHeadUpdate,
      })
      displayed = res.displayed
      pending = res.pending
      pendingNewCount = res.pendingNewCount
    })
  })

  function applyPending() {
    if (!pending) return
    displayed = pending
    pending = null
    pendingNewCount = 0
  }

  function toggleCreations() {
    creationsOnly = !creationsOnly
    limit = INITIAL_LIMIT
    if (pending) applyPending()
  }

  const visible = $derived(displayed)
  const filtered = $derived(creationsOnly ? visible.filter(p => p.creation) : visible)
  const shown = $derived(filtered.slice(0, limit))
  const hasMore = $derived(filtered.length > limit)
  const authorKey = $derived(open ? visible.map(p => p.pubkey).sort().join(',') : '')
  $effect(() => {
    if (!authorKey) return
    const authors = authorKey.split(',')
    watchPublishers(authors)
    const controller = new AbortController()
    void fetchPublisherContext(authors, controller.signal, { includeViewerLists: false }).catch(() => {})
    return () => controller.abort()
  })

  function edit() {
    if (!viewer) return onSignIn?.()
    creation = mine?.creation ?? ''
    error = ''
    editing = true
  }

  async function publish(value: string | null) {
    if (!viewer || busy || closed) return
    busy = true
    error = ''
    try {
      const now = Math.floor(Date.now() / 1000)
      const draft = playerDraft(directory, value, Math.max(now, (mine?.time ?? 0) + 1))
      const signer = await resolveBrowserSigner(viewer)
      if (closed) return
      if (!signer || signer.pubkey !== viewer) throw Error()
      const signed = await signer.signEvent(draft)
      const profile = readPlayer(directory, signed)
      if (closed) return
      if (!profile || profile.pubkey !== viewer || profile.creation !== (value?.trim() ?? null) ||
          profile.time !== draft.created_at) throw Error()
      const result = await publishPublicNostr(signed, { relays: directoryRelays, includeP2P: true })
      if (!result.accepted) throw Error()
      forceNextSync = true
      mergePlayer(players, profile, viewer)
      syncTrigger++
      editing = false
      creationsOnly = false
    } catch {
      error = 'Couldn’t update your listing. Please try again.'
    } finally {
      busy = false
    }
  }
</script>

<section aria-label="Players" data-testid="game-players">
  <button class="heading" aria-expanded={open} onclick={() => open = !open}>
    <Icon name="friends" size={18} />
    Players
    {#if open && visible.length}<span class="count">{visible.length}</span>{/if}
    <span class="space"></span>
    <span class="chevron" class:open><Icon name="right" size={16} /></span>
  </button>
  {#if open}
    <div class="toolbar">
      <button class="pill" aria-pressed={creationsOnly} onclick={toggleCreations}>
        <Icon name="spark" size={14} /> Creations
      </button>
      {#if pending}
        <button class="pill update" data-testid="players-pending-update" onclick={applyPending}>
          {pendingNewCount > 0 ? `↑ ${pendingNewCount} new` : '↑ Update'}
        </button>
      {/if}
      {#if !editing}<button class="action" onclick={edit}>{listed ? 'Edit listing' : 'List me'}</button>{/if}
    </div>
    {#if editing}
      <form onsubmit={e => { e.preventDefault(); void publish(creation) }}>
        <label>
          Creation name <span>(optional)</span>
          <input maxlength={CREATION_LENGTH} bind:value={creation} placeholder="A world, model or build" disabled={busy}/>
        </label>
        <p>Your profile and this name will be public on Nostr for this game. Saves and playtime stay private. Copies may remain after you unlist.</p>
        <div class="actions">
          <button type="submit" class="primary" disabled={busy}>Publish</button>
          <button type="button" class="pill" disabled={busy} onclick={() => { editing = false; error = '' }}>Cancel</button>
          {#if listed}
            <button type="button" class="action" disabled={busy} onclick={() => publish(null)}>Unlist</button>
          {/if}
        </div>
        {#if error}<p role="alert">{error}</p>{/if}
      </form>
    {/if}
    <div class="rows" bind:this={listEl}>
      {#each shown as player (player.pubkey)}
        <a data-list-key={player.pubkey} href={profileHref({author:player.pubkey})}
           onclick={e => {
             if (onOpenProfile && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
               e.preventDefault()
               onOpenProfile(player.pubkey)
             }
           }}>
          <Publisher pubkey={player.pubkey} profile={$publisherDirectory.profiles.get(player.pubkey)}
            relationship={relationshipFor($publisherDirectory,player.pubkey)} own={player.pubkey === viewer}
            fallback={player.pubkey === viewer ? viewerName : ''} size={26} />
          {#if player.creation}<span class="creation" dir="auto">{player.creation}</span>{/if}
        </a>
      {:else}
        {#if !editing}
          <p>{!ready ? 'Looking for players…' : creationsOnly ? 'No creations listed in your network yet.' : 'No players in your network have listed themselves here yet.'}</p>
        {/if}
      {/each}
      {#if hasMore}
        <div class="sentinel" aria-hidden="true"
          use:infiniteScroll={{ root: null, hasMore, preloadPx: 240, progress: shown.length, onLoadMore: () => { limit += LIMIT_STEP } }}></div>
      {/if}
    </div>
  {/if}
</section>

<style>
  section { background:#15172a; border-radius:22px; padding:0 20px; box-shadow:inset 0 0 0 1px #ffffff12; --pub-ring:#15172a }
  section:has(.toolbar) {padding-bottom:16px}
  button, .toolbar, .actions, a {display:flex; align-items:center; gap:8px}
  button {color:#f4f5ff; background:none; border:0; cursor:pointer; padding:0; font:inherit; font-size:14px; font-weight:580; min-height:38px}
  button:disabled {opacity:.55}
  button:hover, a:hover {color:var(--lime)}
  .heading {width:100%; min-height:62px; font-size:16px; font-weight:620; letter-spacing:-.015em}
  .count {border-radius:16px; padding:3px 8px; background:#d5ff7824; color:var(--lime); font-size:12px}
  .space {flex:1}
  .chevron {display:flex; color:var(--soft)}
  .chevron.open {transform:rotate(90deg)}
  .pill, .primary {background:#ffffff0b; padding:6px 14px; border-radius:24px}
  .pill.update {background:var(--lime); color:#17192a; font-weight:650}
  .rows {display:flex; flex-direction:column}
  .sentinel {height:1px; pointer-events:none}
  .action {margin-left:auto; color:var(--lime)}
  .primary, .pill[aria-pressed=true] {background:var(--lime);color:#17192a}
  form {display:grid; gap:12px; margin:12px 0; background:#0f1122; border-radius:16px; padding:16px}
  label {font-size:14px; color:#f4f5ff}
  label span, p, .creation {color:var(--soft);font-size:13px}
  input {display:block; box-sizing:border-box; width:100%; padding:11px; border-radius:10px; background:#ffffff0b; border:1px solid #ffffff20; margin-top:8px; color:white; font-size:16px}
  p {line-height:1.55; margin:12px 0 0}
  form p {margin:0}
  p[role=alert] {color:#ffb9ad}
  a {justify-content:space-between; flex-wrap:wrap; padding:10px 0; color:inherit; text-decoration:none; border-bottom:1px solid #ffffff0c}
  a:last-child {border:0}
  .creation {overflow-wrap:anywhere; text-align:right; margin-left:auto}
</style>
