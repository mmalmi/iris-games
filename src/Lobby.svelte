<script lang="ts">
  import { onMount, tick } from 'svelte'
  import { nhashEncode, sha256 } from '@hashtree/core'
  import { Room, type RoomStatus } from './social'
  import { onlineRoom } from './relays'
  import {
    closeNotificationsByTag,
    isAppInForeground,
    maybeRequestNotificationPermission,
    notifyBackgroundMessage,
  } from './notifications'
  import Icon from './Icon.svelte'
  export let channel: string, active: boolean
  export let unread = false
  export let title = ''
  export let onMessage: ((msg: { name: string; text: string }) => void) | undefined = undefined
  export let onFocusChat: (() => void) | undefined = undefined
  let msgSeq = 0
  let input: HTMLInputElement, log: HTMLDivElement
  let message = '',
    error = '',
    hash = ''
  let lines: { name: string; text: string }[] = []
  let mode: RoomStatus = 'offline',
    room: Room | undefined
  let here = 1
  const peers = new Set<string>()
  const name = 'Player ' + Math.floor(1000 + Math.random() * 9000)
  function connect(online = false) {
    room?.close()
    room = undefined
    peers.clear()
    here = 1
    error = message = ''
    lines = []
    if (!online) {
      mode = 'offline'
      return
    }
    void maybeRequestNotificationPermission()
    try {
      room = new Room(
        hash,
        {
          peer(id, pose) {
            if (pose) peers.add(id)
            else peers.delete(id)
            here = peers.size + 1
          },
          chat(senderId, senderName, text) {
            lines = [...lines.slice(-39), { name: senderName, text }]
            const fromPeer = senderId !== room?.id
            if (fromPeer && !isAppInForeground()) {
              notifyBackgroundMessage({
                id: `lobby:${channel}:${senderId}:${++msgSeq}`,
                title: title ? `${senderName} · ${title}` : senderName,
                body: text,
                tag: 'iris-games:chat:' + channel,
                onClick: () => {
                  onFocusChat?.()
                  void tick().then(focusInput)
                },
              })
            }
            if (!active) {
              unread = true
              if (fromPeer && isAppInForeground()) onMessage?.({ name: senderName, text })
            } else void tick().then(scroll)
          },
          status(s) {
            mode = s
          },
        },
        onlineRoom,
      )
      // The lobby uses the same guest protocol, never in-game positions or account IDs.
      room.update({ name, color: '#d5ff78', position: [0, 0, 0] })
    } catch {
      mode = 'offline'
    }
  }
  function send() {
    if (!room) {
      error = 'Join online to send messages.'
      return
    }
    if (!room.say(message)) {
      error = 'Couldn’t send. Check your connection.'
      return
    }
    error = message = ''
    input.focus()
  }
  function scroll() {
    if (log) log.scrollTop = log.scrollHeight
  }
  export function focusInput() {
    unread = false
    closeNotificationsByTag('iris-games:chat:' + channel)
    input?.focus({ preventScroll: true })
    void tick().then(scroll)
  }
  $: if (active && input) {
    focusInput()
  }
  onMount(() => {
    let closed = false
    void sha256(new TextEncoder().encode('iris-games/chat/v1/' + channel)).then((digest) => {
      if (closed) return
      hash = nhashEncode({ hash: digest })
    })
    return () => {
      closed = true
      room?.close()
    }
  })
</script>

<div class="room">
  <b>{mode === 'connected' ? 'Online' : mode === 'connecting' ? 'Connecting…' : 'Offline'}</b
  >{mode === 'connected' ? `${here} here` : 'Not connected'}
</div>
<div class="log" role="log" bind:this={log}>
  {#each lines as line}<div><b>{line.name}</b> {line.text}</div>{:else}
    <p>
      {mode === 'connected'
        ? 'Say hello to other players.'
        : 'Join online to chat with other players.'}
    </p>
  {/each}
</div>
<form
  onsubmit={(e) => {
    e.preventDefault()
    send()
  }}
>
  <input
    aria-label="Chat message"
    placeholder="Send a message"
    maxlength="240"
    autocomplete="off"
    bind:this={input}
    bind:value={message}
  />
  <button aria-label="Send" disabled={!message.trim() || !room || mode !== 'connected'}
    ><Icon name="send" /></button
  >
</form>
{#if error}<p role="alert">{error}</p>{/if}
<p>Online chat is public. Others can see and save your guest name and messages.</p>
<button class="join" disabled={!hash} onclick={() => connect(mode === 'offline')}
  >{mode === 'offline' ? 'Join online' : 'Leave chat'}</button
>

<style>
  .room,
  form {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 15px;
    gap: 10px;
  }
  .log {
    height: clamp(110px, 26dvh, 230px);
    background: #0003;
    overflow: auto;
    overflow-wrap: anywhere;
    border-radius: 13px;
    margin: 12px 0;
    padding: 12px;
    line-height: 1.55;
  }
  .log b {
    color: var(--green);
  }
  p {
    font-size: 14px;
    color: var(--muted);
    line-height: 1.45;
  }
  input {
    font: inherit;
    background: #0003;
    color: white;
    border: 1px solid #ffffff30;
    border-radius: 16px;
    flex: 1;
    min-width: 0;
    height: 42px;
    padding: 0 12px;
    box-sizing: border-box;
  }
  button {
    display: flex;
    justify-content: center;
    align-items: center;
    cursor: pointer;
    border: none;
    background: var(--green);
    color: #101123;
    border-radius: 24px;
    width: 42px;
    padding: 0;
    height: 42px;
    font: inherit;
    font-weight: 550;
  }
  button:disabled {
    opacity: 0.55;
  }
  .join {
    width: 100%;
    background: #ffffff15;
    color: white;
  }
</style>
