<script lang="ts">
  import MarkdownNodes from './MarkdownNodes.svelte'
  import { collectMentionPubkeys, parseMarkdown } from './markdown'
  import { watchPublishers } from './publisher-directory'

  interface Props {
    text: string
    onOpenProfile?: (pubkey: string, fallbackName?: string) => void
  }

  let { text, onOpenProfile }: Props = $props()

  const nodes = $derived(parseMarkdown(text))
  const mentions = $derived(collectMentionPubkeys(nodes))

  $effect(() => {
    if (mentions.length) watchPublishers(mentions)
  })
</script>

<div class="md-content">
  <MarkdownNodes {nodes} {onOpenProfile} />
</div>

<style>
  .md-content {
    min-width: 0;
    max-width: 100%;
    color: #d7d9ee;
    font-size: 15px;
    line-height: 1.6;
    overflow-wrap: anywhere;
  }
  .md-content :global(> :first-child) {
    margin-top: 0;
  }
  .md-content :global(> :last-child) {
    margin-bottom: 0;
  }
  .md-content :global(p) {
    margin: 0 0 0.85em;
    line-height: inherit;
  }
  .md-content :global(h1),
  .md-content :global(h2),
  .md-content :global(h3),
  .md-content :global(h4),
  .md-content :global(h5),
  .md-content :global(h6) {
    margin: 1.2em 0 0.45em;
    font-weight: 650;
    line-height: 1.25;
    letter-spacing: -0.02em;
    color: #fff;
  }
  .md-content :global(h1) {
    font-size: 1.32em;
  }
  .md-content :global(h2) {
    font-size: 1.18em;
  }
  .md-content :global(h3) {
    font-size: 1.06em;
  }
  .md-content :global(h4),
  .md-content :global(h5),
  .md-content :global(h6) {
    font-size: 1em;
  }
  .md-content :global(strong) {
    font-weight: 650;
    color: #f4f5ff;
  }
  .md-content :global(em) {
    font-style: italic;
  }
  .md-content :global(s) {
    text-decoration: line-through;
  }
  .md-content :global(ul),
  .md-content :global(ol) {
    margin: 0.45em 0 0.85em;
    padding-left: 1.45em;
  }
  .md-content :global(ul) {
    list-style: disc;
  }
  .md-content :global(ol) {
    list-style: decimal;
  }
  .md-content :global(li) {
    margin: 0.25em 0;
  }
  .md-content :global(li > p) {
    margin: 0 0 0.35em;
  }
  .md-content :global(li > p:last-child) {
    margin-bottom: 0;
  }
  .md-content :global(li > ul),
  .md-content :global(li > ol) {
    margin: 0.22em 0;
  }
  .md-content :global(blockquote) {
    margin: 0.85em 0;
    padding: 0.1em 0 0.1em 0.9em;
    border-left: 2px solid #ffffff2e;
    color: var(--soft);
  }
  .md-content :global(code) {
    border-radius: 5px;
    background: #ffffff10;
    padding: 0.1em 0.35em;
    font-size: 0.88em;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    color: #f2f4ff;
  }
  .md-content :global(pre) {
    max-width: 100%;
    overflow-x: auto;
    margin: 0.85em 0;
    border-radius: 10px;
    border: 1px solid #ffffff14;
    padding: 10px 13px;
    background: #0a0c1b;
    line-height: 1.5;
  }
  .md-content :global(pre code) {
    padding: 0;
    background: none;
    overflow-wrap: normal;
    white-space: pre;
    font-size: 0.86em;
  }
  .md-content :global(a) {
    color: var(--lime);
    text-decoration: none;
    text-underline-offset: 0.18em;
  }
  .md-content :global(a:hover) {
    text-decoration: underline;
  }
  .md-content :global(hr) {
    margin: 1.1em 0;
    border: 0;
    border-top: 1px solid #ffffff16;
  }
  .md-content :global(table) {
    display: block;
    max-width: 100%;
    overflow-x: auto;
    border-collapse: collapse;
    margin: 0.85em 0;
    font-size: 0.94em;
  }
  .md-content :global(th),
  .md-content :global(td) {
    padding: 6px 10px;
    border: 1px solid #ffffff18;
    text-align: left;
  }
  .md-content :global(th) {
    font-weight: 650;
    color: #fff;
    background: #ffffff0a;
  }
  .md-content :global(.md-image) {
    display: inline-block;
    max-width: 100%;
    margin: 0.45em 0;
    vertical-align: middle;
  }
  .md-content :global(.md-img) {
    display: block;
    max-width: 100%;
    max-height: 420px;
    width: auto;
    height: auto;
    border-radius: 10px;
    box-shadow: inset 0 0 0 1px #ffffff18;
    background: #0a0c1b;
  }
</style>
