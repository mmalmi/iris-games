<script lang="ts">
  import CopyLabel from './CopyLabel.svelte'
  import Icon from './Icon.svelte'

  let { agentUrl, sourceUrl = '' }: { agentUrl: string; sourceUrl?: string } = $props()

  let copied = $state(false)
  let copyTimer: ReturnType<typeof setTimeout> | undefined

  $effect(() => () => clearTimeout(copyTimer))

  async function copyUrl() {
    try {
      await navigator.clipboard.writeText(agentUrl)
      copied = true
      clearTimeout(copyTimer)
      copyTimer = setTimeout(() => (copied = false), 1800)
    } catch {
      /* Clipboard unavailable. The URL stays selectable. */
    }
  }
</script>

<section aria-label="Make your own version" data-testid="make-your-own">
  <h2><Icon name="spark" size={17} />Make your own version</h2>
  <p>Point your AI agent at this page and tell it what to change.</p>
  <div class="row">
    <div class="url">
      <span class="url-text" title={agentUrl}>{agentUrl}</span>
      <button type="button" class="copy" data-testid="agent-url-copy" onclick={copyUrl}>
        <CopyLabel {copied} icon="copy" iconSize={15} label="Copy URL" />
      </button>
    </div>
    {#if sourceUrl}
      <a
        class="source"
        href={sourceUrl}
        target="_blank"
        rel="noopener noreferrer"
        title={sourceUrl.startsWith('https://git.iris.to/') ? 'View source on Iris Git' : 'View source repository'}
        data-testid="game-source-link"
      >
        Source code
        <Icon name="external" size={14} />
      </a>
    {/if}
  </div>
</section>

<style>
  section {
    display: grid;
    /* Let the long URL shrink instead of widening the page. */
    grid-template-columns: minmax(0, 1fr);
    min-width: 0;
    gap: 14px;
    padding: 22px;
    background: #15172a;
    border-radius: 22px;
    box-shadow: inset 0 0 0 1px #ffffff12;
  }
  h2 {
    margin: 0;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 16px;
    font-weight: 620;
    letter-spacing: -0.015em;
    color: #f4f5ff;
  }
  p {
    margin: 0;
    color: var(--soft);
    font-size: 15px;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .url {
    display: flex;
    align-items: center;
    gap: 10px;
    flex: 1 1 260px;
    min-width: 0;
    padding: 4px 4px 4px 16px;
    border-radius: 999px;
    background: #0d0f1f;
    box-shadow: inset 0 0 0 1px #ffffff10;
  }
  .url-text {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 14px;
    color: #d6d8ed;
    user-select: all;
  }
  .copy,
  .source {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    flex: none;
    border-radius: 999px;
    color: #fff;
    font: inherit;
    font-size: 14px;
    font-weight: 600;
    text-decoration: none;
    cursor: pointer;
    transition: background 0.15s;
  }
  .copy {
    height: 36px;
    padding: 0 16px;
    border: 0;
    background: #ffffff1a;
  }
  .source {
    height: 44px;
    padding: 0 18px;
    background: #ffffff0a;
    box-shadow: inset 0 0 0 1px #ffffff14;
  }
  .copy:hover,
  .source:hover {
    background: #ffffff2e;
  }

  @media (max-width: 640px) {
    section {
      padding: 16px;
      border-radius: 18px;
    }
    .source {
      flex: 1 1 auto;
    }
  }
</style>
