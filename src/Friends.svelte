<script lang="ts">
  import { onDestroy } from 'svelte'
  import type { Account } from './accounts'
  import { chatAddress, findFriends, follows, nameBatch, withNames, type Friend } from './friends'
  import { isPresenceEnabled } from './playtime'
  import type { FriendPresence } from './presence'
  import { ingestGraphEvents } from './publisher-directory'
  import Icon from './Icon.svelte'

  export let account: Account | undefined
  export let link: string
  export let game: string
  export let login: () => void

  let owner = ''
  let request = new AbortController()
  let people: Friend[] | undefined
  let presence = new Map<string, FriendPresence>()
  let shown = 0
  let term = ''
  let busy = false
  let failed = false
  let selected: Friend | undefined
  let copy: 'ready' | 'copying' | 'manual' | 'copied' = 'ready'
  let target = ''
  $: if ((account?.pubkey ?? '') !== owner) reset(account?.pubkey ?? '')
  $: if (selected && target !== link) selected = undefined
  $: matches = findFriends(people ?? [], term).slice(0, shown)
  onDestroy(() => request.abort())

  function reset(next: string) {
    request.abort()
    request = new AbortController()
    owner = next
    people = selected = undefined
    presence = new Map()
    shown = 0
    target = term = ''
    busy = failed = false
  }

  async function load() {
    if (busy || !owner) return
    const { signal } = request
    busy = true
    failed = false
    try {
      const list =
        people ??
        (await follows(owner, signal, (event) => {
          void ingestGraphEvents([event])
        }))
      if (signal.aborted) return
      people = list
      const start = shown
      shown = Math.min(list.length, shown + nameBatch)
      const page = await withNames(list.slice(start, shown), signal)
      if (!signal.aborted) {
        people = [...list.slice(0, start), ...page, ...list.slice(shown)]
        if (isPresenceEnabled() && page.length) {
          void import('./presence')
            .then(({ fetchFriendsPresence }) =>
              fetchFriendsPresence(
                page.map((p) => p.pubkey),
                signal,
              ),
            )
            .then((found) => {
              if (signal.aborted || !found.size) return
              presence = new Map([...presence, ...found])
            })
            .catch(() => {})
        }
      }
    } catch {
      if (!signal.aborted) failed = true
    } finally {
      if (!signal.aborted) busy = false
    }
  }

  function choose(person: Friend) {
    selected = person
    target = link
    copy = 'ready'
  }

  // Only the clipboard gets the invite. Chat still needs the player to paste
  // and send it, and browsers may require a separate click to open a new tab.
  async function handoff(person: Friend) {
    if (!target || target !== link || copy !== 'ready') return
    const { signal } = request
    copy = 'copying'
    try {
      await navigator.clipboard.writeText(target)
    } catch {
      if (!signal.aborted && selected === person) copy = 'manual'
      return
    }
    if (signal.aborted || selected !== person || target !== link) return
    copy = 'copied'
    window.open(chatAddress(person.pubkey), '_blank', 'noopener,noreferrer')
  }
</script>

{#snippet external()}
  <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="currentColor">
    <path d="M4 1h11v11h-2V4.4l-10 10-1.4-1.5L11.5 3H4Z" />
  </svg>
{/snippet}

<div class="friends">
  {#if !account}
    <div class="prompt">
      <p>Find people you follow on Iris.</p>
      <button onclick={login}>Sign in</button>
    </div>
  {:else if !people}
    <div class="prompt">
      <p role="status">{failed ? 'Couldn’t find your public follows.' : 'People you follow on Iris'}</p>
      <button onclick={load} disabled={busy}
        >{busy ? 'Loading…' : failed ? 'Try again' : 'Load friends'}</button
      >
    </div>
  {:else if !people.length}
    <p role="status">When you follow people on Iris, they’ll appear here.</p>
  {:else if selected}
    {@const friend = selected}
    <div class="prompt">
      <button class="back" aria-label="Back to friends" onclick={() => (selected = undefined)}
        ><Icon name="back" /></button
      >
      <div class="identity">
        <strong dir="auto">{friend.name || 'Iris profile'}</strong>
        <small class="address">{friend.npub}</small>
      </div>
    </div>
    {#if copy === 'manual'}
      <p role="status">Copy this invite, then paste and send it in Iris Chat.</p>
      <input
        aria-label="Game invite"
        readonly
        value={target}
        onfocus={(event) => event.currentTarget.select()}
      />
    {:else}
      <p role="status">
        {copy === 'copied' ? 'Invite copied. ' : ''}Paste and send the <bdi>{game}</bdi> invite in Iris Chat.
      </p>
    {/if}
    {#if copy === 'ready' || copy === 'copying'}
      <button class="action" disabled={copy === 'copying'} onclick={() => handoff(friend)}>
        Copy &amp; open Iris Chat {@render external()}
      </button>
    {:else}
      <a class="action" href={chatAddress(friend.pubkey)} target="_blank" rel="noopener noreferrer"
        >Open Iris Chat {@render external()}</a
      >
    {/if}
  {:else}
    <input
      type="search"
      aria-label="Find a friend"
      placeholder="Find a friend"
      bind:value={term}
      maxlength="96"
      autocomplete="off"
    />
    <div class="people">
      {#each matches as person (person.pubkey)}
        {@const short = person.npub.slice(0, 12) + '…' + person.npub.slice(-6)}
        {@const status = presence.get(person.pubkey)}
        <div class="person">
          <span class="avatar" aria-hidden="true" style:--hue={parseInt(person.pubkey.slice(0, 2), 16) * 1.4}>
            {Array.from(person.name || person.npub[5])[0].toUpperCase()}
          </span>
          <div class="identity">
            <strong dir="auto">{person.name || short}</strong>
            {#if status}
              <small class="status-line" class:playing={status.status === 'playing'}>
                <span class="status-dot" aria-hidden="true"></span>
                {#if status.status === 'playing' && status.gameName}
                  {#if status.listingPath}
                    <a class="playing-link" href={status.listingPath}>Playing {status.gameName}</a>
                  {:else}
                    Playing {status.gameName}
                  {/if}
                {:else}
                  Online
                {/if}
              </small>
            {:else if person.name}<small>{short}</small>{/if}
          </div>
          {#if link}
            <button aria-label={'Invite ' + (person.name || short)} onclick={() => choose(person)}
              >Invite</button
            >
          {:else}
            <a
              href={chatAddress(person.pubkey)}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={'Open Iris Chat with ' + (person.name || short)}>Chat {@render external()}</a
            >
          {/if}
        </div>
      {:else}
        {#if !busy}<p>No matches in the names loaded so far.</p>{/if}
      {/each}
      {#if busy}
        <p role="status">Loading names…</p>
      {:else if shown < people.length}
        <button class="more" onclick={load}>Load more names · {shown} of {people.length}</button>
      {/if}
    </div>
  {/if}
</div>

<style>
  .friends {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
    text-align: left;
    color: #f9f9ff;
    font:
      480 15px/1.35 'Outfit Variable',
      sans-serif;
  }
  .prompt,
  .person {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .prompt {
    justify-content: space-between;
  }
  .people {
    overflow-y: auto;
    max-height: min(335px, 42dvh);
    overscroll-behavior: contain;
    scrollbar-width: thin;
    touch-action: pan-y;
  }
  .person {
    padding: 7px 4px;
  }
  .avatar {
    display: grid;
    place-items: center;
    width: 36px;
    height: 36px;
    border-radius: 50%;
    background: hsl(var(--hue) 52% 31%);
    font-weight: 680;
    overflow: hidden;
  }
  .identity {
    min-width: 0;
    flex: 1;
  }
  strong,
  small {
    display: block;
    text-overflow: ellipsis;
    white-space: nowrap;
    overflow: hidden;
  }
  .address {
    white-space: normal;
    overflow-wrap: anywhere;
    user-select: text;
  }
  strong {
    font-weight: 600;
  }
  p,
  small {
    margin: 0;
    color: #c3c6df;
    line-height: 1.4;
    overflow-wrap: anywhere;
  }
  small {
    font-size: 13px;
  }
  .status-line {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: #9be8a4;
    max-width: 100%;
  }
  .status-line.playing {
    color: #d5ff78;
  }
  .status-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentColor;
    flex: none;
  }
  .playing-link {
    display: inline;
    height: auto;
    padding: 0;
    background: none;
    border-radius: 0;
    color: inherit;
    font-weight: 560;
    text-decoration: underline;
    text-underline-offset: 2px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .playing-link:hover {
    background: none;
    color: #fff;
  }
  input,
  button,
  a {
    font: inherit;
    color: inherit;
    box-sizing: border-box;
    border: 0;
  }
  input {
    width: 100%;
    font-size: 16px;
    margin: 0;
    padding: 11px 14px;
    border-radius: 12px;
    background: #080a1b99;
    border: 1px solid #ffffff24;
    user-select: text;
  }
  button,
  a {
    cursor: pointer;
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: center;
    gap: 8px;
    background: #ffffff13;
    border-radius: 24px;
    height: 40px;
    padding: 0 15px;
    font-weight: 570;
    white-space: nowrap;
    text-decoration: none;
  }
  button:hover,
  a:hover {
    background: #ffffff24;
  }
  button:disabled {
    opacity: 0.6;
    cursor: default;
  }
  :is(button, input, a):focus-visible {
    outline: 2px solid #d5ff78;
    outline-offset: 2px;
  }
  .back {
    width: 40px;
    padding: 0;
  }
  .more {
    display: flex;
    margin: 8px auto 4px;
    font-size: 14px;
  }
  .action {
    background: #d5ff78;
    color: #17220c;
    font-weight: 650;
    height: 44px;
  }
  .action:hover {
    background: #e5ffab;
  }
</style>
