<script lang="ts">
  import ProxyImg from '@iris/svelte-ui/ProxyImg.svelte'
  import { DEFAULT_IMGPROXY_SETTINGS } from '@iris/svelte-ui/imgproxy'
  import MarkdownNodes from './MarkdownNodes.svelte'
  import type { MarkdownLink, MarkdownNode } from './markdown'
  import { publisherLabel } from './profile-name'
  import { publisherDirectory } from './publisher-directory'

  interface Props {
    nodes: MarkdownNode[]
    onOpenProfile?: (pubkey: string, fallbackName?: string) => void
  }

  let { nodes, onOpenProfile }: Props = $props()

  const imgProxy = { ...DEFAULT_IMGPROXY_SETTINGS, enabled: true, fallbackToOriginal: false }

  function followLink(event: MouseEvent, link: MarkdownLink) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    if (link.pubkey && onOpenProfile) {
      event.preventDefault()
      onOpenProfile(link.pubkey)
    }
  }
</script>

{#each nodes as node, i (i)}
  {#if node.type === 'text'}
    {node.text}
  {:else if node.type === 'code'}
    {#if node.block}<pre><code>{node.text}</code></pre>{:else}<code>{node.text}</code>{/if}
  {:else if node.type === 'break'}
    <br />
  {:else if node.type === 'rule'}
    <hr />
  {:else if node.type === 'element'}
    <svelte:element this={node.tag} start={node.start}>
      <MarkdownNodes nodes={node.children} {onOpenProfile} />
    </svelte:element>
  {:else if node.type === 'link'}
    <a
      href={node.link.href}
      title={node.title}
      target={node.link.external ? '_blank' : undefined}
      rel={node.link.external ? 'noopener noreferrer' : undefined}
      onclick={(event) => followLink(event, node.link)}
    >
      {#if node.mention && node.link.pubkey}
        @{publisherLabel(node.link.pubkey, $publisherDirectory.profiles.get(node.link.pubkey))}
      {:else}
        <MarkdownNodes nodes={node.children} {onOpenProfile} />
      {/if}
    </a>
  {:else if node.type === 'image'}
    <span class="md-image" title={node.title}>
      <ProxyImg
        src={node.src}
        alt={node.alt}
        title={node.title ?? null}
        width={820}
        {imgProxy}
        loadOriginalIfProxyFails={false}
        hideBroken={true}
        class="md-img"
      />
    </span>
  {/if}
{/each}
