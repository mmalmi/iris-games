<script lang="ts">
  import { onMount } from 'svelte'
  import Icon from '../Icon.svelte'
  import SessionCount from './SessionCount.svelte'
  import SessionHost from './SessionHost.svelte'
  import StableLabel from '../StableLabel.svelte'
  import {
    ensureGraph,
    fetchPublisherContext,
    hydrateCached,
    publisherDirectory,
    relationshipFor,
    watchPublishers,
  } from '../publisher-directory'
  import { accessLabel, rankOpenSessions, subscribeOpenSessions, type OpenSession } from './lobby'
  import { userRelations } from '../user-relations'

  export let count = 0
  export let onOpenProfile: ((pubkey: string) => void) | undefined = undefined
  let dialog: HTMLDialogElement
  let sessions: OpenSession[] = []
  let visibleIds: Set<string> | undefined
  let busy = false
  let message = ''
  let sub: { close: () => void } | undefined
  let profiles: AbortController | undefined
  let fetchedViewerContext: string | null = null
  const requestedHosts = new Set<string>()

  $: ranked = rankOpenSessions(
    sessions,
    (pk) => relationshipFor($publisherDirectory, pk),
    { isFavorite: (pk) => $userRelations.favorites.has(pk) },
  )
  $: count = ranked.length
  // Keep the live counts and drop unjoinable rooms, but don't insert new
  // targets under a player while they're picking a room.
  $: visible = ranked.filter((room) => !visibleIds || visibleIds.has(room.id))
  $: pending = ranked.length - visible.length
  $: if (profiles && $publisherDirectory.viewer && $publisherDirectory.viewer !== fetchedViewerContext) {
    fetchedViewerContext = $publisherDirectory.viewer
    void fetchPublisherContext([], profiles.signal).catch(() => {})
  }

  function loadHosts(list: readonly OpenSession[] = sessions) {
    if (!list.length) return
    const publishers = new Set<string>()
    for (const { gameAuthor, host, anonymous } of list) {
      publishers.add(gameAuthor)
      if (!anonymous) publishers.add(host)
    }
    watchPublishers(publishers)
    if (!$publisherDirectory.graphReady) void hydrateCached()

    // Ranking uses local graph data. Only signed-in hosts need profiles.
    if (!profiles) return
    const hosts: string[] = []
    for (const { host, anonymous } of list) {
      if (anonymous || requestedHosts.has(host)) continue
      hosts.push(host)
      requestedHosts.add(host)
    }
    if (!hosts.length) return
    if ($publisherDirectory.viewer) fetchedViewerContext = $publisherDirectory.viewer
    void fetchPublisherContext(hosts, profiles.signal).catch(() => {})
  }

  function stop() {
    sub?.close()
    sub = undefined
    busy = false
  }

  function start() {
    stop()
    if (document.hidden) return
    busy = true
    message = ''
    const replaying = sessions.length > 0
    sub = subscribeOpenSessions((found, state) => {
      // A reconnect replays the list one event at a time.
      if (state.loading && replaying) return
      const next = found.filter((s) => s.players < s.maxPlayers)
      sessions = next
      busy = state.loading
      message = state.error
      if (profiles && !busy && !visibleIds && next.length) snapshot()
      loadHosts(next)
    })
  }

  function snapshot() {
    visibleIds = new Set(sessions.map((s) => s.id))
  }

  function refresh() {
    if (pending) {
      snapshot()
    } else {
      visibleIds = undefined
      start()
    }
  }

  export function show() {
    if (!busy && sessions.length) snapshot()
    dialog.showModal()
    profiles = new AbortController()
    void hydrateCached()
    void ensureGraph()
    loadHosts()
    if ((!sub || message) && !document.hidden) start()
  }
  export function hide() {
    if (dialog?.open) dialog.close()
    close()
  }
  function close() {
    profiles?.abort()
    profiles = undefined
    visibleIds = undefined
    fetchedViewerContext = null
    requestedHosts.clear()
  }

  onMount(() => {
    function sync() {
      if (document.hidden) stop()
      else if (!sub) start()
    }
    function reconnect() {
      if (!document.hidden) start()
    }
    sync()
    document.addEventListener('visibilitychange', sync)
    window.addEventListener('online', reconnect)
    return () => {
      document.removeEventListener('visibilitychange', sync)
      window.removeEventListener('online', reconnect)
      stop()
      close()
    }
  })
  function onKeydown(e: KeyboardEvent) {
    if (e.key !== 'Escape' || e.defaultPrevented || !dialog?.open) return
    e.preventDefault()
    dialog.close()
  }
  function onDialogClick(e: MouseEvent) {
    if (e.target !== dialog) return
    const r = dialog.getBoundingClientRect()
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
      dialog.close()
    }
  }
</script>

<svelte:window onkeydown={onKeydown} />
<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_noninteractive_element_interactions -->
<dialog bind:this={dialog} onclick={onDialogClick} onclose={close} aria-label="Open sessions">
  <header>
    <h2>Open sessions <SessionCount {count} /></h2>
    <div class="actions">
      <button
        class="refresh-btn"
        class:pending={pending > 0}
        aria-label={pending ? `Refresh sessions, ${pending} new` : 'Refresh sessions'}
        disabled={busy}
        onclick={refresh}
      >
        <StableLabel active={busy ? '…' : pending ? `${pending} new` : 'Refresh'} states={['Refresh', '…']} />
      </button>
      <button aria-label="Close" onclick={() => dialog.close()}><Icon name="close" /></button>
    </div>
  </header>
  <div class="sessions-body">
    {#if busy && !visible.length}
      <p class="status" role="status">Looking for open sessions…</p>
    {:else if profiles && visible.length}
      <div class="list">
        {#each visible as session (session.id)}
          <a
            class="row"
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
              }
            }}
          >
            <div class="info">
              <div class="top">
                <strong>{session.title}</strong>
                <span class="pill" class:social={session.access !== 'open'}>{accessLabel(session.access)}</span>
              </div>
              <div class="meta">
                <SessionHost {session} />
                <span class="sep" aria-hidden="true">·</span>
                <span class="count">{session.players} / {session.maxPlayers}</span>
              </div>
            </div>
            <span class="join-cta">Join <Icon name="right" size={16} /></span>
          </a>
        {/each}
      </div>
    {:else if profiles && pending}
      <p class="status" role="status">The sessions you were viewing are no longer available.</p>
    {:else if profiles}
      <p class="status" role="status">{message || 'No open multiplayer sessions right now.'}</p>
    {/if}
  </div>
  <p class="hint">Open any multiplayer game and choose <strong>Multiplayer</strong> to host an open or friends session.</p>
</dialog>

<style>
  dialog {
    background: #14162d;
    border: 1px solid #ffffff24;
    border-radius: 22px;
    color: white;
    box-sizing: border-box;
    width: min(506px, 94vw);
    margin: clamp(16px, 8dvh, 72px) auto auto;
    padding: 22px;
    max-height: calc(100dvh - 2 * clamp(16px, 8dvh, 72px));
    font:
      450 16px/1.45 var(--font-ui, 'Outfit Variable', 'Outfit Fallback', sans-serif);
    overflow-wrap: anywhere;
  }
  .refresh-btn {
    min-width: 78px;
    justify-content: center;
  }
  .refresh-btn.pending {
    color: #d5ff78;
    background: #d5ff7822;
  }
  .sessions-body {
    min-height: 150px;
    display: flex;
    flex-direction: column;
  }
  dialog::backdrop {
    background: #03041ab8;
    backdrop-filter: blur(8px);
  }
  header,
  h2,
  .actions,
  .top,
  .meta,
  .join-cta,
  button {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  header {
    flex-wrap: wrap;
    justify-content: space-between;
  }
  .actions {
    margin-left: auto;
  }
  h2 {
    margin: 0;
    font-size: 24px;
    letter-spacing: -0.03em;
  }
  button {
    background: #ffffff0e;
    border: 0;
    border-radius: 24px;
    color: inherit;
    font: inherit;
    font-size: 14px;
    padding: 8px 12px;
    cursor: pointer;
  }
  button:hover {
    background: #ffffff20;
  }
  button:disabled {
    opacity: 0.55;
    cursor: wait;
  }
  .list {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin-top: 16px;
  }
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 14px;
    border-radius: 15px;
    background: #ffffff0a;
    color: inherit;
    text-decoration: none;
    --pub-ring: #202237;
  }
  .row:hover {
    background: #ffffff18;
    --pub-ring: #2d2f44;
  }
  .info {
    min-width: 0;
    flex: 1;
  }
  .top {
    flex-wrap: wrap;
    gap: 8px;
  }
  strong {
    font-size: 17px;
  }
  .pill {
    font-size: 12px;
    padding: 2px 8px;
    border-radius: 99px;
    background: #d5ff7822;
    color: #d5ff78;
    font-weight: 600;
  }
  .pill.social {
    background: #3ec1ff22;
    color: #7cd5ff;
  }
  .meta {
    margin-top: 6px;
    font-size: 14px;
    color: #b5bbd9;
    min-width: 0;
  }
  .sep {
    opacity: 0.55;
  }
  .count {
    white-space: nowrap;
  }
  .join-cta {
    color: #d5ff78;
    font-size: 14px;
    font-weight: 650;
    white-space: nowrap;
    flex: none;
  }
  .status,
  .hint {
    color: #c5c8e2;
    font-size: 14px;
    margin: 16px 0 0;
  }
  .hint {
    color: #9ba0be;
  }
  @media (max-width: 400px) {
    dialog {
      padding: 14px;
    }
    h2 {
      font-size: 19px;
    }
    button {
      padding: 8px 10px;
    }
  }
  @media (max-width: 360px) {
    h2 {
      font-size: 17px;
      gap: 5px;
    }
    .refresh-btn {
      min-width: 66px;
    }
    button {
      padding: 8px;
    }
  }
</style>
