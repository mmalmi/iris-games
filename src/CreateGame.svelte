<script lang="ts">
  import { onMount } from 'svelte'
  import { abiHtml, agentPrompt, createUrl, guideHtml } from 'virtual:create-guide'
  import { guideLinks, HAPS_GUIDE } from './site-links'
  import { CREATE_META, CREATE_TITLE, applyPageMeta } from './seo'
  import CopyLabel from './CopyLabel.svelte'
  import Icon from './Icon.svelte'
  import StableLabel from './StableLabel.svelte'

  export let opening = false
  export let error = ''
  export let onOpenFolder: () => void

  const links = guideLinks(new URL(location.href))
  const prompt = links.markdown ? agentPrompt.replace(createUrl + '.md', links.markdown) : agentPrompt
  let guide: HTMLElement
  let reference: HTMLDetailsElement

  function followAnchor() {
    const target = document.getElementById(location.hash.slice(1))
    if (target && reference.contains(target)) {
      reference.open = true
      target.scrollIntoView()
    }
  }

  const hapsPublishBase = HAPS_GUIDE.split('#')[0]

  onMount(() => {
    applyPageMeta(CREATE_META)
    const publishBase = links.publish.split('#')[0]
    for (const link of guide.querySelectorAll('a')) {
      if (link.href === createUrl) link.href = links.create
      if (link.href === HAPS_GUIDE || link.href.startsWith(hapsPublishBase + '#')) {
        if (links.hosted) {
          link.href = links.publish
          link.target = '_top'
        } else {
          const hash = link.href.includes('#') ? link.href.slice(link.href.indexOf('#')) : ''
          link.href = publishBase + hash
        }
      }
    }
    followAnchor()
  })

  let copied: '' | 'url' | 'prompt' = ''
  let timer: ReturnType<typeof setTimeout> | undefined

  async function copy(kind: 'url' | 'prompt', value: string) {
    try {
      await navigator.clipboard.writeText(value)
      copied = kind
      clearTimeout(timer)
      timer = setTimeout(() => {
        copied = ''
      }, 1800)
    } catch {
      /* Clipboard unavailable. */
    }
  }
</script>

<svelte:window onhashchange={followAnchor} />

<svelte:head>
  <title>{CREATE_TITLE}</title>
</svelte:head>

<section class="create-root" aria-label="Add game">
  <div class="action-grid">
    <div class="card agent-card">
      <h2>Build with a coding agent</h2>
      <p>Paste the prompt into your agent and add your game idea.</p>
      <div class="url-row">
        <button type="button" class="primary" onclick={() => copy('prompt', prompt)}>
          <CopyLabel
            copied={copied === 'prompt'}
            icon="spark"
            iconSize={16}
            label="Copy agent prompt"
            copiedLabel="Prompt copied"
          />
        </button>
        <button type="button" class="secondary" onclick={() => copy('url', links.share ?? createUrl)}>
          <CopyLabel copied={copied === 'url'} icon="copy" iconSize={16} label="Copy URL" />
        </button>
        <a href="/create.md">Raw Markdown</a>
      </div>
    </div>

    <div class="card">
      <h2>Play locally</h2>
      <p>Choose a game folder or a single-release Haps catalog. Your files stay on this device.</p>
      <button
        type="button"
        class="secondary folder-btn"
        aria-label={opening ? 'Opening…' : 'Open game folder'}
        onclick={onOpenFolder}
        disabled={opening}
      >
        <Icon name="folder" size={17} />
        <StableLabel active={opening ? 'Opening…' : 'Open game folder'} states={['Open game folder', 'Opening…']} />
      </button>
      {#if error}<p class="folder-error" role="alert">{error}</p>{/if}
    </div>
  </div>

  <article class="guide" bind:this={guide}>
    {@html guideHtml}
    <details bind:this={reference}>
      <summary>Technical reference for wasm-v1</summary>
      {@html abiHtml}
    </details>
  </article>
</section>

<style>
  .create-root {
    display: flex;
    flex-direction: column;
    gap: 22px;
    padding: 4px 0 48px;
    min-width: 0;
  }
  .action-grid {
    display: grid;
    grid-template-columns: minmax(0, 1.45fr) minmax(0, 1fr);
    gap: 16px;
  }
  .card {
    background: #141730;
    border: 1px solid #ffffff1c;
    border-radius: 20px;
    padding: 20px 22px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
  }
  .agent-card {
    background: linear-gradient(135deg, #d5ff781c, #161a36 58%);
    border-color: #d5ff784d;
  }
  .card h2 {
    margin: 0;
    font-size: 21px;
    line-height: 1.2;
    letter-spacing: -0.02em;
    color: #fff;
  }
  .card p {
    margin: 0;
    font-size: 14.5px;
    line-height: 1.55;
    color: #c8cde8;
  }
  .url-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin-top: auto;
  }
  .card button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    border: 0;
    border-radius: 999px;
    padding: 9px 15px;
    font: 600 14px/1.2 var(--font-ui, 'Outfit Variable', 'Outfit Fallback', sans-serif);
    cursor: pointer;
  }
  .primary {
    background: #d5ff78;
    color: #131526;
  }
  .primary:hover {
    background: #fff;
  }
  .secondary {
    background: #ffffff14;
    color: #fff;
    box-shadow: inset 0 0 0 1px #ffffff20;
  }
  .secondary:hover {
    background: #ffffff24;
  }
  .folder-btn {
    align-self: flex-start;
    margin-top: auto;
  }
  .folder-error {
    color: #ff99ac !important;
    font-weight: 500;
  }
  .url-row a {
    padding: 8px;
    color: #d5ff78;
    font-size: 14px;
    text-underline-offset: 3px;
  }
  .guide {
    background: #101329;
    border: 1px solid #ffffff16;
    border-radius: 22px;
    padding: 28px clamp(18px, 4vw, 36px);
    min-width: 0;
  }
  .guide :global(h1) {
    font-size: clamp(24px, 4vw, 34px);
    line-height: 1.18;
    letter-spacing: -0.03em;
    margin: 0 0 14px;
    color: #fff;
  }
  .guide :global(h2) {
    font-size: clamp(19px, 3vw, 24px);
    line-height: 1.25;
    letter-spacing: -0.02em;
    margin: 34px 0 12px;
    padding-top: 14px;
    border-top: 1px solid #ffffff18;
    color: #fff;
  }
  .guide :global(h1 + h2) {
    border-top: 0;
    margin-top: 6px;
  }
  .guide :global(h3) {
    font-size: 17px;
    margin: 24px 0 8px;
    color: #fff;
  }
  .guide :global(p) {
    margin: 0 0 14px;
    line-height: 1.65;
    color: #d7dcf5;
  }
  .guide :global(ul),
  .guide :global(ol) {
    margin: 0 0 16px;
    padding-left: 22px;
    line-height: 1.6;
    color: #d7dcf5;
  }
  .guide :global(li) {
    margin-bottom: 8px;
  }
  .guide :global(a) {
    color: #d5ff78;
    text-underline-offset: 3px;
    overflow-wrap: anywhere;
  }
  .guide :global(a:hover) {
    color: #fff;
  }
  .guide :global(code) {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 0.88em;
    background: #ffffff12;
    padding: 2px 6px;
    border-radius: 6px;
    overflow-wrap: anywhere;
  }
  .guide :global(pre) {
    margin: 12px 0 18px;
    padding: 14px 16px;
    border-radius: 14px;
    background: #080a1c;
    border: 1px solid #ffffff1a;
    overflow-x: auto;
    max-width: 100%;
  }
  .guide :global(pre code) {
    background: none;
    padding: 0;
    font-size: 13.5px;
    line-height: 1.55;
    color: #f4f7ff;
    white-space: pre;
    overflow-wrap: normal;
  }
  .guide :global(.table-wrap) {
    width: 100%;
    overflow-x: auto;
    margin: 14px 0 20px;
    border: 1px solid #ffffff1a;
    border-radius: 14px;
    background: #080a1c;
  }
  .guide :global(table) {
    width: 100%;
    border-collapse: collapse;
    font-size: 14px;
    text-align: left;
  }
  .guide :global(th),
  .guide :global(td) {
    padding: 10px 14px;
    border-bottom: 1px solid #ffffff14;
    vertical-align: top;
  }
  .guide :global(th) {
    background: #ffffff0a;
    color: #fff;
    font-weight: 600;
    white-space: nowrap;
  }
  .guide :global(tr:last-child td) {
    border-bottom: 0;
  }
  details {
    margin-top: 30px;
    border-top: 1px solid #ffffff20;
  }
  summary {
    padding-top: 22px;
    color: #d5ff78;
    font-size: 18px;
    font-weight: 600;
    cursor: pointer;
  }
  @media (max-width: 820px) {
    .action-grid {
      grid-template-columns: 1fr;
    }
    .card {
      padding: 16px;
    }
    .card button {
      padding: 12px;
    }
    .guide {
      padding: 20px 16px;
    }
  }
</style>
