<script lang="ts">
  import { onDestroy, tick } from 'svelte'
  import TipButton from '@iris/svelte-ui/TipButton.svelte'
  import TipModal from '@iris/svelte-ui/TipModal.svelte'
  import type { ExchangeRateSnapshot } from '@iris/svelte-ui/exchangeRates'
  import { formatTipBadge, resolveLightningEndpoint } from '@iris/svelte-ui/tips'
  import { formatChatIso, formatChatTime, formatChatTooltip } from '../chat-time'
  import { profileHash, profilePath } from '../haps-address'
  import { coolName, publisherLabel } from '../profile-name'
  import Publisher from '../Publisher.svelte'
  import {
    ensureGraph,
    fetchPublisherContext,
    publisherDirectory,
    relationshipFor,
    watchPublishers,
  } from '../publisher-directory'
  import { usesPathRoutes } from '../site-links'
  import { userRelations } from '../user-relations'
  import {
    createGamesTipSigner,
    gamesSharedWallet,
    loadGamesExchangeRates,
    readCachedGamesExchangeRates,
    signAnonymousTip,
    watchGamesTipReceipt,
  } from '../tips'
  import type { Session, Row } from './session'
  import Icon from '../Icon.svelte'

  export let session: Session
  export let rows: Row[]
  export let onOpenProfile: ((pubkey: string, fallbackName?: string) => void) | undefined = undefined
  let draft = '',
    busy = false,
    error = ''
  let tipOpen = false
  let tipRates: ExchangeRateSnapshot | null = readCachedGamesExchangeRates()
  let log: HTMLDivElement
  let input: HTMLInputElement

  export function focus() {
    input?.focus()
  }

  $: hostPubkey = session.room.host
  $: hostProfile = $publisherDirectory.profiles.get(hostPubkey) ?? null
  $: canTipHost = Boolean(
    session.isPublic && session.me !== hostPubkey && resolveLightningEndpoint(hostProfile),
  )
  $: hasTipRows = rows.some((row) => Boolean(row.tip))
  $: tipSigner = createGamesTipSigner(session.me)

  let authorsKey = ''
  let authorsFetchAbort: AbortController | null = null
  $: if (session.isPublic) {
    const pubkeys = [
      ...new Set([
        ...(hostPubkey ? [hostPubkey] : []),
        ...rows.map((r) => (r.tip?.anonymous ? '' : r.pubkey)).filter(Boolean),
      ]),
    ]
    const nextKey = pubkeys.join(',')
    if (nextKey !== authorsKey) {
      authorsKey = nextKey
      authorsFetchAbort?.abort()
      if (pubkeys.length) {
        authorsFetchAbort = new AbortController()
        watchPublishers(pubkeys)
        void ensureGraph()
        void fetchPublisherContext(pubkeys, authorsFetchAbort.signal, { includeViewerLists: false }).catch(
          () => {},
        )
      }
    }
  } else if (authorsFetchAbort) {
    authorsFetchAbort.abort()
    authorsFetchAbort = null
    authorsKey = ''
  }

  onDestroy(() => {
    authorsFetchAbort?.abort()
  })

  function authorProfileHref(pubkey: string): string {
    return usesPathRoutes() ? profilePath({ author: pubkey }) : profileHash({ author: pubkey })
  }

  function handleAuthorClick(event: MouseEvent, pubkey: string, fallback: string) {
    if (!onOpenProfile) return
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
    event.preventDefault()
    onOpenProfile(pubkey, fallback)
  }

  $: if ((tipOpen || hasTipRows) && (!tipRates || tipRates.stale)) {
    void loadGamesExchangeRates().then((next) => {
      if (next) tipRates = next
    })
  }

  $: if (log && rows.length) scroll(rows.at(-1)?.id)
  let last: string | undefined
  async function scroll(id?: string) {
    if (id === last) return
    last = id
    await tick()
    if (log) log.scrollTop = log.scrollHeight
  }

  function senderLabel(row: Row): string {
    if (row.tip?.anonymous || !row.pubkey) return 'Anonymous'
    if (row.pubkey === session.me) return 'You'
    if (row.pubkey === session.room.host) return 'Host'
    const profile = $publisherDirectory.profiles.get(row.pubkey) ?? null
    return profile?.display_name || profile?.name || coolName(row.pubkey)
  }

  async function send(id?: string, emoji?: string) {
    if (busy) return
    const text = draft.trim()
    if (!id && !text) return
    busy = true
    error = ''
    try {
      if (id && emoji) await session.react(id, emoji)
      else {
        await session.post(text)
        if (draft.trim() === text) draft = ''
      }
    } catch {
      error = 'Couldn’t send. Check your connection and try again.'
    } finally {
      busy = false
    }
  }
</script>

<div class="chat">
  <div class="row">
    <strong>Stream chat</strong>
    <div class="header-actions">
      {#if canTipHost}
        <TipButton
          label="Tip"
          size="sm"
          variant="pill"
          testId="stream-tip-button"
          onclick={() => {
            tipOpen = true
          }}
        />
      {/if}
      {#if session.isPublic}<small>Public</small>
      {:else}<small>Encrypted</small>{/if}
    </div>
  </div>
  <div class="transcript" role="log" aria-label="Stream chat" bind:this={log}>
    {#each rows as row (row.id)}
      {@const createdAtMs = row.created_at * 1000}
      {@const timeLabel = formatChatTime(createdAtMs)}
      {@const timeTitle = formatChatTooltip(createdAtMs)}
      {#if row.tip}
        {@const badge = formatTipBadge(row.tip.amountSats, 'USD', tipRates)}
        {@const tipAuthor = !row.tip.anonymous && row.pubkey ? row.pubkey : ''}
        <div class="message tip" data-testid="stream-chat-tip" title={timeTitle || undefined}>
          <div class="tip-head">
            {#if tipAuthor}
              <a
                class="user-row"
                href={authorProfileHref(tipAuthor)}
                data-testid="stream-chat-user-row"
                onclick={(e) => handleAuthorClick(e, tipAuthor, senderLabel(row))}
              >
                <Publisher
                  pubkey={tipAuthor}
                  profile={$publisherDirectory.profiles.get(tipAuthor)}
                  relationship={relationshipFor($publisherDirectory, tipAuthor)}
                  own={tipAuthor === session.me}
                  favorite={$userRelations.favorites.has(tipAuthor)}
                  suffix={tipAuthor === session.room.host && tipAuthor !== session.me ? 'Host' : ''}
                  size={20}
                />
              </a>
            {:else}
              <b>{senderLabel(row)}</b>
            {/if}
            <div class="tip-meta">
              {#if timeLabel}
                <time class="msg-time" datetime={formatChatIso(createdAtMs)} title={timeTitle || undefined}
                  >{timeLabel}</time
                >
              {/if}
              <span class="tip-pill" title={`${row.tip.amountSats.toLocaleString()} sats`}>
                <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true">
                  <path d="M13.5 2 4 13.5h6.5L9.5 22 20 10.5h-6.5L13.5 2Z" />
                </svg>
                {badge}
              </span>
            </div>
          </div>
          {#if row.text}<bdi class="tip-note">{row.text}</bdi>{/if}
        </div>
      {:else}
        <div class="message" title={timeTitle || undefined}>
          {#if row.pubkey}
            <a
              class="user-row"
              href={authorProfileHref(row.pubkey)}
              data-testid="stream-chat-user-row"
              onclick={(e) => handleAuthorClick(e, row.pubkey, senderLabel(row))}
            >
              <Publisher
                pubkey={row.pubkey}
                profile={$publisherDirectory.profiles.get(row.pubkey)}
                relationship={relationshipFor($publisherDirectory, row.pubkey)}
                own={row.pubkey === session.me}
                favorite={$userRelations.favorites.has(row.pubkey)}
                suffix={row.pubkey === session.room.host && row.pubkey !== session.me ? 'Host' : ''}
                size={20}
              />
              {#if timeLabel}
                <time class="msg-time" datetime={formatChatIso(createdAtMs)} title={timeTitle || undefined}
                  >{timeLabel}</time
                >
              {/if}
            </a>
          {:else}
            <div class="user-row static">
              <b>{senderLabel(row)}</b>
              {#if timeLabel}
                <time class="msg-time" datetime={formatChatIso(createdAtMs)} title={timeTitle || undefined}
                  >{timeLabel}</time
                >
              {/if}
            </div>
          {/if}
          <bdi class="message-text">{row.text}</bdi>
          <div class="reactions">
            {#each row.reactions as choice}
              <button
                type="button"
                class:mine={choice.mine}
                aria-label={'React ' + choice.emoji}
                aria-pressed={choice.mine}
                disabled={busy || choice.mine}
                onclick={() => send(row.id, choice.emoji)}
                >{choice.emoji}{#if choice.count}
                  {choice.count}{/if}</button
              >
            {/each}
          </div>
        </div>
      {/if}
    {:else}
      <p>Say hello to the stream.</p>
    {/each}
  </div>
  <form
    class="row"
    onsubmit={(e) => {
      e.preventDefault()
      void send()
    }}
  >
    <input
      bind:this={input}
      aria-label="Stream message"
      placeholder="Send a message"
      maxlength={2000}
      bind:value={draft}
      autocomplete="off"
    />
    <button class="accent square" aria-label="Send message" disabled={busy || !draft.trim()}
      ><Icon name="send" /></button
    >
  </form>
  {#if error}<p role="alert">{error}</p>{/if}
</div>

{#if tipOpen && session.isPublic}
  <TipModal
    open={tipOpen}
    recipientPubkey={hostPubkey}
    profile={hostProfile}
    recipientName={publisherLabel(hostPubkey, hostProfile)}
    targetLabel="Live stream"
    eventCoordinate={session.address}
    eventKind={30311}
    relays={session.relays}
    rates={tipRates}
    sharedWallet={gamesSharedWallet}
    signEvent={tipSigner}
    signAnonymousEvent={signAnonymousTip}
    watchReceipt={(invoice, onPaid) => watchGamesTipReceipt(hostPubkey, session.address, invoice, onPaid)}
    onClose={() => {
      tipOpen = false
    }}
  />
{/if}

<style>
  .chat {
    display: flex;
    flex-direction: column;
    min-height: 0;
    flex: 1;
  }
  .chat > .row {
    min-height: 32px;
  }
  .header-actions {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .transcript {
    flex: 1;
    min-height: 76px;
    overflow: auto;
    overscroll-behavior: contain;
    margin: 8px 0 14px;
    scrollbar-width: thin;
  }
  .message {
    padding: 9px 0;
    font-size: 15px;
    overflow-wrap: anywhere;
    line-height: 1.4;
  }
  .user-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    min-width: 0;
    padding: 3px 6px;
    margin: -3px -6px 3px;
    border-radius: 9px;
    color: inherit;
    text-decoration: none;
    transition: background 140ms ease;
  }
  a.user-row:hover {
    background: #ffffff12;
  }
  a.user-row:focus-visible {
    outline: 2px solid var(--green);
    outline-offset: 1px;
  }
  .user-row :global(.publisher) {
    flex: 1;
    min-width: 0;
    font-size: 13.5px;
    font-weight: 620;
    color: #d5ff78;
    --pub-ring: #181a2b;
  }
  .message-text {
    display: block;
    padding-left: 27px;
  }
  .tip-head .user-row {
    width: auto;
    flex: 1;
    margin: -3px 0 -3px -6px;
  }
  .msg-time {
    flex: none;
    font-size: 11.5px;
    color: #a6aac9;
    opacity: 0.72;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .message:hover .msg-time {
    opacity: 1;
  }
  .message.tip {
    margin: 6px 0;
    padding: 9px 11px;
    border-radius: 10px;
    background: rgba(245, 158, 11, 0.14);
    border: 1px solid rgba(245, 158, 11, 0.28);
  }
  .tip-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .tip-meta {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex: none;
  }
  .tip-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    border-radius: 999px;
    background: rgba(245, 158, 11, 0.22);
    color: #fbbf24;
    font-size: 12px;
    font-weight: 700;
    white-space: nowrap;
  }
  .tip-note {
    display: block;
    margin-top: 4px;
  }
  .message b {
    color: #d5ff78;
    margin-right: 6px;
    font-size: 14px;
  }
  .reactions {
    display: flex;
    gap: 6px;
    margin-top: 8px;
  }
  .reactions button {
    height: 30px;
    gap: 4px;
    padding: 0 10px;
    background: #ffffff0b;
    font-size: 14px;
  }
  .reactions button:hover,
  .reactions .mine {
    background: #ffffff24;
    opacity: 1;
  }
  .reactions .mine {
    box-shadow: inset 0 0 0 1px var(--green);
  }
  input {
    margin: 0;
    min-width: 0;
    font-size: 16px;
  }
  form button {
    flex: none;
  }
  small {
    margin: 0;
    color: #c7c9e2;
    font-size: 14px;
  }
</style>
