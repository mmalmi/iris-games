<script lang="ts">
  import { onDestroy, tick } from 'svelte'
  import TipButton from '@iris/svelte-ui/TipButton.svelte'
  import TipModal from '@iris/svelte-ui/TipModal.svelte'
  import type { ExchangeRateSnapshot } from '@iris/svelte-ui/exchangeRates'
  import { formatTipBadge, resolveLightningEndpoint } from '@iris/svelte-ui/tips'
  import { formatChatIso, formatChatTime, formatChatTooltip } from '../chat-time'
  import { coolName, publisherLabel } from '../profile-name'
  import { fetchPublisherContext, publisherDirectory, watchPublishers } from '../publisher-directory'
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

  let hostFetchAbort: AbortController | null = null
  $: if (session.isPublic && hostPubkey) {
    hostFetchAbort?.abort()
    hostFetchAbort = new AbortController()
    watchPublishers([hostPubkey])
    void fetchPublisherContext([hostPubkey], hostFetchAbort.signal).catch(() => {})
  }

  onDestroy(() => {
    hostFetchAbort?.abort()
  })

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
      {#if session.videoChat}<a href={session.videoChat} target="_blank" rel="noopener noreferrer"
          >Iris Video ↗</a
        >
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
        <div class="message tip" data-testid="stream-chat-tip" title={timeTitle || undefined}>
          <div class="tip-head">
            <b>{senderLabel(row)}</b>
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
          <div class="message-line">
            <div class="message-body">
              <b>{senderLabel(row)}</b>
              <bdi>{row.text}</bdi>
            </div>
            {#if timeLabel}
              <time class="msg-time" datetime={formatChatIso(createdAtMs)} title={timeTitle || undefined}
                >{timeLabel}</time
              >
            {/if}
          </div>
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
  .message-line {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
  }
  .message-body {
    min-width: 0;
    flex: 1;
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
  small,
  a {
    margin: 0;
    color: #c7c9e2;
    text-decoration: none;
    font-size: 14px;
  }
  a:hover {
    color: white;
  }
</style>
