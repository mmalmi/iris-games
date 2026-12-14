<script lang="ts">
  import { coolName } from '../profile-name'
  import { onMount } from 'svelte'
  import { followDirectory, type Directory } from './directory'
  import Icon from '../Icon.svelte'
  export let close: () => void
  let dialog: HTMLDialogElement
  let streams: ReturnType<Directory['streams']> = []
  let status = 'Looking for live games…'
  onMount(() => {
    dialog.showModal()
    return followDirectory((list, message) => {
      streams = list
      status = message
    })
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
<dialog bind:this={dialog} onclick={onDialogClick} onclose={close} aria-label="Live streams">
  <div>
    <h2>Live streams</h2>
    <button aria-label="Close" onclick={() => dialog.close()}><Icon name="close" /></button>
  </div>
  <section class="streams-body">
    {#each streams as item (item.link)}
      <a href={'./' + item.link}>
        <Icon name="live" size={23} /><span
          ><bdi>{item.title}</bdi><small>Player · {coolName(item.host)}</small></span
        ><Icon name="right" />
      </a>
    {:else}
      <p class="empty" role="status">{status}</p>
    {/each}
  </section>
  <p class="footer-hint">
    To share your game, open it and choose <strong><Icon name="live" size={16} /> Stream game</strong>.
  </p>
</dialog>

<style>
  dialog {
    box-sizing: border-box;
    width: min(380px, 90vw);
    margin: clamp(16px, 8dvh, 72px) auto auto;
    padding: 22px;
    border-radius: 22px;
    background: #14162d;
    border: 1px solid #ffffff24;
    color: #fff;
    max-height: calc(100dvh - 2 * clamp(16px, 8dvh, 72px));
    font:
      450 16px/1.45 var(--font-ui, 'Outfit Variable', 'Outfit Fallback', sans-serif);
  }
  .streams-body {
    min-height: 112px;
    display: flex;
    flex-direction: column;
  }
  .streams-body .empty {
    margin: 18px 0;
  }
  dialog:focus {
    outline: none;
  }
  dialog::backdrop {
    background: #03041aa8;
    backdrop-filter: blur(8px);
  }
  h2 {
    margin: 0;
    font-size: 24px;
    letter-spacing: -0.03em;
  }
  div,
  a,
  strong,
  button {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  div {
    justify-content: space-between;
  }
  button {
    border: 0;
    background: #ffffff0b;
    padding: 10px;
    border-radius: 99px;
    color: white;
    cursor: pointer;
  }
  a {
    background: #ffffff09;
    margin-top: 12px;
    border-radius: 15px;
    padding: 12px;
    color: #ff7f96;
    text-decoration: none;
  }
  a:hover,
  button:hover {
    background: #ffffff17;
  }
  span {
    flex: 1;
    overflow-wrap: anywhere;
    color: white;
    font-size: 18px;
  }
  small {
    display: block;
    color: #a6aacd;
    font-size: 14px;
  }
  p {
    color: #c6cae3;
    font-size: 15px;
  }
  .footer-hint {
    padding-top: 15px;
    border-top: 1px solid #ffffff20;
    margin-bottom: 0;
  }
  strong {
    display: inline-flex;
    gap: 4px;
    vertical-align: middle;
    color: #fff;
    font-weight: 580;
  }
</style>
