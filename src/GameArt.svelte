<script lang="ts">
  import ProxyImg from '@iris/svelte-ui/ProxyImg.svelte'
  import { DEFAULT_IMGPROXY_SETTINGS } from '@iris/svelte-ui/imgproxy'
  import { isListingImage } from './haps'
  import { coverStyle } from './store-catalog'

  interface Props {
    src?: string
    gameKey: string
    width: number
    height: number
    eager?: boolean
  }
  let { src, gameKey, width, height, eager = false }: Props = $props()
  const imgProxy = { ...DEFAULT_IMGPROXY_SETTINGS, enabled: true, fallbackToOriginal: false }
  let failed = $state<string>()
</script>

{#if src && src !== failed && isListingImage(src)}
  <span class="remote">
    <ProxyImg
      {src}
      alt=""
      ariaHidden={true}
      {width}
      {height}
      {imgProxy}
      loadOriginalIfProxyFails={false}
      loading={eager ? 'eager' : 'lazy'}
      class="cover-img"
      onError={() => (failed = src)}
    />
  </span>
{:else if src && src !== failed && (src.startsWith(location.origin + '/') || /^\.?\/[^/]/.test(src))}
  <img
    alt=""
    {src}
    {width}
    {height}
    loading={eager ? 'eager' : 'lazy'}
    fetchpriority={eager ? 'high' : 'auto'}
    onerror={() => (failed = src)}
  />
{:else}
  {@const art = coverStyle(gameKey)}
  <span aria-hidden="true" style="background: linear-gradient(125deg, {art.from}, {art.to}); color: {art.accent}">
    {art.initials}
  </span>
{/if}

<style>
  .remote :global(.cover-img), img, span {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: var(--art-position, center);
  }
  span:not(.remote) {
    display: grid;
    place-items: center;
    font: 700 1.4em 'Outfit Variable', sans-serif;
    letter-spacing: 0.1em;
  }
</style>
