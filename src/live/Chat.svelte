<script lang="ts">
  import { coolName } from '../profile-name'
  import { tick } from 'svelte'
  import type { Session, Row } from './session'
  import Icon from '../Icon.svelte'
  export let session: Session
  export let rows: Row[]
  let draft = '',
    busy = false,
    error = ''
  let log: HTMLDivElement
  let input: HTMLInputElement
  export function focus() {
    input?.focus()
  }
  $: if (log && rows.length) scroll(rows.at(-1)?.id)
  let last: string | undefined
  async function scroll(id?: string) {
    if (id === last) return
    last = id
    await tick()
    if (log) log.scrollTop = log.scrollHeight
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
    {#if session.videoChat}<a href={session.videoChat} target="_blank" rel="noopener noreferrer"
        >Iris Video ↗</a
      >
    {:else}<small>Encrypted</small>{/if}
  </div>
  <div class="transcript" role="log" aria-label="Stream chat" bind:this={log}>
    {#each rows as row (row.id)}
      <div class="message">
        <b
          >{row.pubkey === session.me
            ? 'You'
            : row.pubkey === session.room.host
              ? 'Host'
              : coolName(row.pubkey)}</b
        >
        <bdi>{row.text}</bdi>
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

<style>
  .chat {
    display: flex;
    flex-direction: column;
    min-height: 0;
    flex: 1;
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
