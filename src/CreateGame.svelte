<script lang="ts">
  import { onMount } from 'svelte'
  import { abiHtml, agentPrompt, createUrl, guideHtml } from 'virtual:create-guide'
  import { guideLinks, HAPS_GUIDE, IRIS_GAMES_REPO_URL } from './site-links'
  import { CREATE_META, CREATE_TITLE, applyPageMeta } from './seo'
  import { examplePrompt, gameFeatures } from './create-intro'
  import { listingHref } from './entries'
  import { shelf } from './shelf'
  import planet from './iris-worlds.webp'
  import CopyLabel from './CopyLabel.svelte'
  import Icon from './Icon.svelte'
  import StableLabel from './StableLabel.svelte'

  import type { Account } from './accounts'
  export let account: Account | undefined = undefined
  export let opening = false
  export let error = ''
  export let onOpenFolder: () => void

  const links = guideLinks(new URL(location.href))
  const prompt = links.markdown ? agentPrompt.replace(createUrl + '.md', links.markdown) : agentPrompt
  let itemsOpen = false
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

  type CopyKind = 'url' | 'prompt' | 'example'
  let copied: CopyKind | '' = ''
  let timer: ReturnType<typeof setTimeout> | undefined

  async function copy(kind: CopyKind, value: string) {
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
  <div class="intro">
    <div class="pitch">
      <h2>Make a game. <span>Play with friends.</span></h2>
      <p>Describe your game to a coding agent. Get a link to play in your browser.</p>
      <div class="example">
        <blockquote>{examplePrompt}</blockquote>
        <button type="button" class="primary" onclick={() => copy('example', examplePrompt)}>
          <CopyLabel copied={copied === 'example'} icon="copy" label="Copy example" copiedLabel="Example copied" />
        </button>
      </div>
      <strong>No signup. No server setup.</strong>
    </div>
    <a class="example-game" href={listingHref({ author: shelf.author, name: 'iris-worlds' })}>
      <img src={planet} alt="" width="1152" height="648" />
      <span><Icon name="play" size={16} /> Try Planet B</span>
    </a>
  </div>

  <ul class="features">
    {#each gameFeatures as feature}
      <li>
        <h3><Icon name={feature.icon} size={20} /> {feature.title}</h3>
        <p>{feature.text}</p>
      </li>
    {/each}
  </ul>

  <div class="action-grid">
    <div class="card agent-card">
      <h2>Start with your own idea</h2>
      <p>Copy the build and test instructions, then add your idea. Your agent can preview it locally before you publish.</p>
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
        <a href={IRIS_GAMES_REPO_URL} target="_blank" rel="noopener noreferrer">Source on Iris Git</a>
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
      <button class="secondary" onclick={() => itemsOpen = true}><Icon name="pack" size={17} /> Browse 3D items</button>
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

{#if itemsOpen}
  {#await import('./items/Items.svelte') then { default: Items }}
    <Items {account} finish={() => itemsOpen = false}/>
  {:catch}
    <p role="alert">Couldn’t open the catalog. Refresh to try again.</p>
  {/await}
{/if}

<style>
  .create-root {
    display: flex;
    flex-direction: column;
    gap: 22px;
    padding: 4px 0 48px;
    min-width: 0;
  }
  .intro {
    position: relative;
    isolation: isolate;
    overflow: hidden;
    border-radius: 22px;
    background: #090b1e;
    border: 1px solid #ffffff1c;
  }
  .pitch {
    width: 54%;
    padding: clamp(24px, 3vw, 40px);
    box-sizing: border-box;
  }
  .pitch h2 {
    margin: 0;
    font-size: clamp(34px, 4vw, 54px);
    line-height: 1.02;
    letter-spacing: -0.045em;
  }
  .pitch h2 span {
    display: block;
    color: #d5ff78;
  }
  .pitch p {
    margin: 16px 0;
    color: #d7dcf5;
    font-size: 17px;
    line-height: 1.45;
  }
  .example {
    border: 1px solid #ffffff25;
    background: #1d2039;
    border-radius: 18px;
    padding: 18px;
  }
  .example blockquote {
    margin: 0 0 14px;
    font-size: 18px;
    line-height: 1.45;
  }
  .pitch strong {
    display: block;
    margin-top: 16px;
    font-weight: 550;
    color: #d5ff78;
  }
  .example-game {
    position: absolute;
    inset: 0 0 0 54%;
    display: flex;
    align-items: flex-end;
    justify-content: center;
    padding: 26px;
    color: white;
    text-decoration: none;
  }
  .example-game img {
    position: absolute;
    inset: 0;
    z-index: -1;
    width: 100%;
    height: 100%;
    object-fit: cover;
    mask-image: linear-gradient(to right, transparent, black 13%);
  }
  .example-game span {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 12px 20px;
    border-radius: 999px;
    border: 1px solid #ffffff54;
    background: #090b1ee8;
    font-weight: 600;
  }
  .example-game:hover span,
  .example-game:focus-visible span {
    color: #131526;
    background: #d5ff78;
  }
  .features {
    list-style: none;
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: clamp(20px, 3vw, 38px);
    padding: 8px 20px;
    margin: 0;
  }
  .features h3 {
    display: flex;
    align-items: center;
    gap: 9px;
    margin: 0 0 6px;
    font-size: 19px;
    letter-spacing: -0.02em;
  }
  .features :global(svg) {
    color: #d5ff78;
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
  .features p,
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
  .example button,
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
    .pitch {
      width: 100%;
      padding: 22px 18px 0;
    }
    .pitch p, .example blockquote {
      font-size: 16px;
    }
    .example {
      padding: 14px;
    }
    .example-game {
      position: relative;
      inset: auto;
      max-width: 430px;
      margin-inline: auto;
      height: clamp(160px, 50vw, 220px);
      padding: 12px;
    }
    .example-game img {
      mask-image: linear-gradient(transparent, black 12%), linear-gradient(to right, transparent, black 10% 90%, transparent);
      mask-composite: intersect;
    }
    .features {
      grid-template-columns: 1fr;
      gap: 18px;
      padding: 0 12px;
    }
    .action-grid {
      grid-template-columns: 1fr;
    }
    .card {
      padding: 16px;
    }
    .example button,
    .card button {
      padding: 12px;
    }
    .guide {
      padding: 20px 16px;
    }
  }
</style>
