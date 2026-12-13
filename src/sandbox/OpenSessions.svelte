<script lang="ts">
  import { onMount } from 'svelte'
  import Icon from '../Icon.svelte'
  import Publisher from '../Publisher.svelte'
  import {
    ensureGraph,
    fetchPublisherContext,
    hydrateCached,
    publisherDirectory,
    relationshipFor,
    watchPublishers,
  } from '../publisher-directory'
  import { accessLabel, discoverOpenSessions, rankOpenSessions, type OpenSession } from './lobby'

  export let close: () => void
  let dialog: HTMLDialogElement
  let sessions: OpenSession[] = []
  let busy = true
  let message = ''
  const stop = new AbortController()

  $: ranked = rankOpenSessions(sessions, (pk) => relationshipFor($publisherDirectory, pk))

  async function refresh() {
    busy = true
    message = ''
    try {
      const found = await discoverOpenSessions(stop.signal)
      if (stop.signal.aborted) return
      sessions = found
      const hosts = [...new Set(found.filter((s) => !s.anonymous).map((s) => s.host))]
      if (hosts.length) {
        watchPublishers(hosts)
        void fetchPublisherContext(hosts, stop.signal).catch(() => {})
      }
      message = found.length ? '' : 'No open multiplayer sessions right now.'
    } catch {
      if (!stop.signal.aborted) message = 'Couldn’t load open sessions.'
    } finally {
      if (!stop.signal.aborted) busy = false
    }
  }

  onMount(() => {
    dialog.showModal()
    void hydrateCached()
    void ensureGraph()
    void refresh()
    return () => stop.abort()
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
    <h2>Open sessions</h2>
    <div class="actions">
      <button aria-label="Refresh sessions" disabled={busy} onclick={refresh}>
        {busy ? '…' : 'Refresh'}
      </button>
      <button aria-label="Close" onclick={() => dialog.close()}><Icon name="close" /></button>
    </div>
  </header>
  {#if busy && !ranked.length}
    <p class="status" role="status">Looking for open worlds…</p>
  {:else if ranked.length}
    <div class="list">
      {#each ranked as session (session.id)}
        <a class="row" href={session.joinUrl}>
          <div class="info">
            <div class="top">
              <strong>{session.title}</strong>
              <span class="pill" class:social={session.access !== 'open'}>{accessLabel(session.access)}</span>
            </div>
            <div class="meta">
              {#if session.anonymous}
                <span class="anon">Browser host</span>
              {:else}
                <Publisher
                  pubkey={session.host}
                  profile={$publisherDirectory.profiles.get(session.host)}
                  relationship={relationshipFor($publisherDirectory, session.host)}
                  size={20}
                />
              {/if}
              <span class="sep" aria-hidden="true">·</span>
              <span class="count">{session.players} / {session.maxPlayers}</span>
            </div>
          </div>
          <span class="join-cta">Join <Icon name="right" size={16} /></span>
        </a>
      {/each}
    </div>
  {:else}
    <p class="status" role="status">{message || 'No open multiplayer sessions right now.'}</p>
  {/if}
  <p class="hint">Open any multiplayer game and choose <strong>Multiplayer</strong> to host an open or friends session.</p>
</dialog>

<style>
  dialog {
    background: #14162d;
    border: 1px solid #ffffff24;
    border-radius: 22px;
    color: white;
    width: min(460px, 88vw);
    padding: 22px;
    max-height: 78dvh;
    font:
      450 16px/1.45 'Outfit Variable',
      sans-serif;
    overflow-wrap: anywhere;
  }
  dialog::backdrop {
    background: #03041ab8;
    backdrop-filter: blur(8px);
  }
  header,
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
    justify-content: space-between;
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
</style>
