<script lang="ts">
  import { onDestroy } from 'svelte'
  import Icon from './Icon.svelte'
  import { togglePublicMute, userRelations } from './user-relations'

  interface Props {
    viewer: string
    pubkey: string
    displayName: string
    muted: boolean
    onResult: (notice: string, error: string) => void
  }

  let { viewer, pubkey, displayName, muted, onResult }: Props = $props()
  const id = $props.id()
  let root: HTMLDivElement
  let trigger: HTMLButtonElement
  let confirmation: HTMLDialogElement
  let open = $state(false)
  let mute = $state(true)
  const controller = new AbortController()
  onDestroy(() => controller.abort())

  $effect(() => {
    if (!open) return
    function dismiss(event: Event) {
      if (event.target instanceof Node && !root.contains(event.target)) open = false
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      event.preventDefault()
      open = false
      trigger.focus()
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('focusin', dismiss)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('focusin', dismiss)
      document.removeEventListener('keydown', escape)
    }
  })

  function ask() {
    mute = !muted
    open = false
    trigger.focus()
    confirmation.showModal()
  }

  async function confirm() {
    confirmation.close()
    onResult('', '')
    const { signal } = controller
    try {
      await togglePublicMute(viewer, pubkey, mute, { signal })
      if (!signal.aborted) onResult(mute ? 'Muted publicly.' : 'Removed from your public mute list.', '')
    } catch (error) {
      if (!signal.aborted) onResult('', error instanceof Error ? error.message : 'Couldn’t update your mute list.')
    }
  }
</script>

<div class="profile-menu" bind:this={root}>
  <button
    type="button"
    class="trigger"
    aria-label="Profile actions"
    aria-expanded={open}
    aria-busy={$userRelations.mutePending}
    disabled={$userRelations.mutePending}
    bind:this={trigger}
    onclick={() => (open = !open)}
  >
    <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="currentColor">
      <circle cx="4" cy="10" r="1.8" /><circle cx="10" cy="10" r="1.8" /><circle cx="16" cy="10" r="1.8" />
    </svg>
  </button>
  {#if open}
    <div class="dropdown">
      <button type="button" onclick={ask}>
        <Icon name={muted ? 'sound' : 'muted'} size={18} />
        {muted ? 'Unmute' : 'Mute publicly'}
      </button>
    </div>
  {/if}
</div>

<dialog
  bind:this={confirmation}
  aria-labelledby={id + "-title"}
  aria-describedby={id + "-description"}
  onkeydown={(event) => {
    if (event.key === 'Escape') event.stopPropagation()
  }}
>
  <h2 id={id + "-title"}>{mute ? 'Mute' : 'Unmute'} <bdi>{displayName}</bdi>{mute ? ' publicly?' : '?'}</h2>
  <p id={id + "-description"}>
    {mute
      ? 'This adds them to your public Nostr mute list. Anyone can see who you mute.'
      : 'This removes them from your public Nostr mute list. Earlier versions may still be visible.'}
  </p>
  <div class="choices">
    <button type="button" onclick={() => confirmation.close()}>Cancel</button>
    <button type="button" class="confirm" onclick={confirm} disabled={$userRelations.mutePending}>
      {mute ? 'Mute publicly' : 'Unmute'}
    </button>
  </div>
</dialog>

<style>
  .profile-menu {
    position: relative;
    margin-inline-start: auto;
    flex: none;
  }
  button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 9px;
    color: #f0efff;
    background: #ffffff10;
    border: 0;
    border-radius: 999px;
    font: inherit;
    font-size: 14px;
    font-weight: 600;
    padding: 11px 16px;
    cursor: pointer;
  }
  .trigger {
    width: 34px;
    height: 34px;
    padding: 0;
    color: #d4d7ee;
  }
  button:hover,
  .trigger[aria-expanded='true'] {
    background: #ffffff20;
  }
  button:disabled {
    opacity: 0.6;
    cursor: wait;
  }
  .dropdown,
  dialog {
    background: #20233d;
    color: #fff;
    border: 1px solid #ffffff20;
    box-shadow: 0 12px 36px #0006;
  }
  .dropdown {
    position: absolute;
    top: calc(100% + 6px);
    right: 0;
    z-index: 3;
    border-radius: 15px;
    padding: 4px;
    white-space: nowrap;
  }
  .dropdown button {
    border-radius: 11px;
  }
  .dropdown button:not(:hover) {
    background: transparent;
  }
  dialog {
    box-sizing: border-box;
    width: min(440px, calc(100vw - 32px));
    max-height: calc(100dvh - 32px);
    border-radius: 20px;
    padding: 24px;
  }
  dialog::backdrop {
    background: #050615b3;
  }
  h2 {
    margin: 0;
    font-size: 21px;
    overflow-wrap: anywhere;
  }
  p {
    color: #c6cae3;
    font-size: 15px;
    line-height: 1.5;
    margin: 12px 0 22px;
  }
  .choices {
    display: flex;
    justify-content: flex-end;
    flex-wrap: wrap;
    gap: 8px;
  }
  .confirm {
    background: var(--lime, #c0f767);
    color: #141622;
  }
  .confirm:hover {
    background: #d5ff9c;
  }
</style>
