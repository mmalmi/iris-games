<script lang="ts">
  import { abiHtml, agentPrompt, createUrl, guideHtml, repoUrl } from 'virtual:create-guide'
  import CopyLabel from './CopyLabel.svelte'
  import Icon from './Icon.svelte'

  export let opening = false
  export let error = ''
  export let onOpenFolder: () => void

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

<svelte:head>
  <title>Add game · Iris Games</title>
</svelte:head>

<section class="create-root" aria-label="Add game">
  <div class="action-grid">
    <div class="card agent-card">
      <div class="card-kicker">Humans &amp; coding agents</div>
      <h2>Give this page to an agent</h2>
      <p>
        Point any coding agent at this URL. It contains the full build, Iris Git (<code>htree://</code>), Haps
        publishing, and <code>wasm-v1</code> ABI spec — same page for humans and agents.
      </p>
      <div class="url-row">
        <code class="url-chip">{createUrl}</code>
        <button type="button" class="primary" onclick={() => copy('url', createUrl)}>
          <CopyLabel copied={copied === 'url'} icon="copy" iconSize={16} label="Copy URL" />
        </button>
        <button type="button" class="secondary" onclick={() => copy('prompt', agentPrompt)}>
          <CopyLabel
            copied={copied === 'prompt'}
            icon="spark"
            iconSize={16}
            label="Copy agent prompt"
            copiedLabel="Prompt copied"
          />
        </button>
      </div>
      <div class="meta-links">
        <a href="/create.md">Raw Markdown</a>
        <span aria-hidden="true">·</span>
        <a href="/llms.txt">llms.txt</a>
        <span aria-hidden="true">·</span>
        <a href={repoUrl} rel="noopener noreferrer">Source on Iris Git</a>
      </div>
    </div>

    <div class="card folder-card">
      <div class="card-kicker">Local preview</div>
      <h2>Open a game folder</h2>
      <p>
        Play a local <code>wasm-v1</code> build, <code>pond-v1</code> folder, or signed Haps catalog directly in this
        tab. Files stay on your device.
      </p>
      <button
        type="button"
        class="secondary folder-btn"
        aria-label={opening ? 'Opening…' : 'Open game folder'}
        onclick={onOpenFolder}
        disabled={opening}
      >
        <Icon name="folder" size={17} />
        {opening ? 'Opening…' : 'Open game folder'}
      </button>
      {#if error}<p class="folder-error" role="alert">{error}</p>{/if}
    </div>
  </div>

  <nav class="toc" aria-label="Guide sections">
    <a class="pill" href="#1-install-the-cli-tools">1. Install CLI</a>
    <a class="pill" href="#2-build-and-test-your-game-locally">2. Build &amp; test</a>
    <a class="pill" href="#3-share-source-code-on-iris-git-htree">3. Push to Iris Git</a>
    <a class="pill" href="#4-pack-and-publish-to-the-iris-games-store">4. Publish with Haps</a>
    <a class="pill" href="#5-return-the-live-links-to-the-player">5. Share store links</a>
    <a class="pill" href="#wasm-v1-abi">wasm-v1 ABI</a>
  </nav>

  <article class="guide">
    {@html guideHtml}
    <hr class="abi-divider" />
    {@html abiHtml}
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
  .card-kicker {
    font-size: 12px;
    font-weight: 650;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: #d5ff78;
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
  .card code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 0.9em;
    background: #ffffff12;
    padding: 1px 5px;
    border-radius: 5px;
  }
  .url-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin-top: 4px;
  }
  .url-chip {
    background: #070921c7 !important;
    border: 1px solid #ffffff1f;
    color: #d5ff78;
    padding: 8px 11px !important;
    border-radius: 10px !important;
    font-size: 13.5px !important;
    overflow-wrap: anywhere;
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
    margin-top: 4px;
  }
  .folder-error {
    color: #ff99ac !important;
    font-weight: 500;
  }
  .meta-links {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin-top: 2px;
    font-size: 13.5px;
    color: #9ba1c6;
  }
  .meta-links a {
    color: #d5ff78;
    text-decoration: none;
  }
  .meta-links a:hover {
    text-decoration: underline;
  }
  .toc {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    padding: 7px 13px;
    border-radius: 999px;
    border: 1px solid #ffffff1c;
    background: #141730;
    color: #e6e9ff;
    font-size: 13.5px;
    font-weight: 500;
    text-decoration: none;
  }
  .pill:hover {
    background: #1f2447;
    color: #fff;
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
  .abi-divider {
    margin: 40px 0 18px;
    border: 0;
    border-top: 1px solid #d5ff7840;
  }
  @media (max-width: 820px) {
    .action-grid {
      grid-template-columns: 1fr;
    }
  }
</style>
