<script lang="ts">
  import CopyLabel from './CopyLabel.svelte'
  import Icon from './Icon.svelte'
  export let link: string, game: string, login: () => void, viewer: string | null
  export let linkSummary = ''
  export let friends: boolean
  export let dmPubkey: string | null = null
  export let onClearDm: (() => void) | undefined = undefined
  export let onOpenProfile: ((pubkey: string, fallbackName?: string) => void) | undefined = undefined
  let copied = false,
    error = '',
    field: HTMLInputElement
  let native = typeof navigator.share === 'function'
  let friendsPromise: Promise<typeof import('./Friends.svelte')> | undefined
  $: if (friends) friendsPromise ??= import('./Friends.svelte')
  $: if (link) {
    copied = false
    error = ''
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(link)
      copied = true
      error = ''
    } catch {
      field.select()
      error = 'Copy the selected link to invite someone.'
    }
  }
  async function share() {
    try {
      await navigator.share({ title: game, text: 'Play ' + game + ' with me', url: link })
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError'))
        error = 'Couldn’t open sharing. Copy the invite instead.'
    }
  }
</script>

{#snippet linkActions()}
  {#if link}
    <div class="invite">
      <label>Invite link<input readonly value={link} bind:this={field} onclick={() => field.select()} /></label>
      <div>
        <button class="copy" onclick={copy}
          ><CopyLabel {copied} icon="copy" iconSize={17} label="Copy invite" /></button
        >
        {#if native}<button onclick={share}><Icon name="share" size={17} />Share</button>{/if}
      </div>
      {#if error}<p role="status">{error}</p>{/if}
    </div>
  {:else}
    <p>This game needs a shareable link before you can invite someone.</p>
  {/if}
{/snippet}
{#if !friends && !linkSummary}{@render linkActions()}{/if}
{#if friends && friendsPromise}
  {#await friendsPromise}
    <div class="friends-loading" role="status">Loading friends…</div>
  {:then Friends}
    <svelte:component
      this={Friends.default}
      {viewer}
      {link}
      {game}
      {login}
      {dmPubkey}
      {onClearDm}
      {onOpenProfile}
    />
  {:catch}
    <p role="alert">Couldn’t load friends. Refresh to get the latest version.</p>
    <button type="button" onclick={() => location.reload()}>Refresh page</button>
  {/await}
{/if}

{#if linkSummary}
  <details>
    <summary>{linkSummary}</summary>
    {@render linkActions()}
  </details>
{/if}

<style>
  details {
    margin-top: 12px;
    border-top: 1px solid var(--line);
  }
  summary {
    cursor: pointer;
    padding: 14px 0 4px;
    font-size: 15px;
    color: #d3d9fa;
  }
  .invite {
    margin: 14px 0;
  }
  .invite div {
    display: flex;
    gap: 8px;
    margin: 10px 0;
  }
  label {
    display: block;
    color: var(--muted);
    font-size: 14px;
  }
  input {
    display: block;
    box-sizing: border-box;
    margin: 6px 0 0;
    font: inherit;
    width: 100%;
    border-radius: 11px;
    padding: 10px 12px;
    color: white;
    background: #06081388;
    border: 1px solid #ffffff25;
    text-overflow: ellipsis;
  }
  button {
    display: flex;
    flex: 1;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding: 0 8px;
    white-space: nowrap;
    background: #ffffff12;
    border: 0;
    border-radius: 20px;
    font: inherit;
    font-weight: 600;
    color: white;
    height: 41px;
    cursor: pointer;
  }
  button:hover {
    filter: brightness(1.1);
  }
  .copy {
    background: var(--green);
    color: #171727;
  }
  .friends-loading {
    display: grid;
    place-items: center;
    min-height: 52px;
    color: var(--muted);
    font-size: 14px;
  }
</style>
