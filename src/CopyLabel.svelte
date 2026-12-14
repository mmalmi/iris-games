<script lang="ts">
  import Icon from './Icon.svelte'

  let {
    copied = false,
    label,
    copiedLabel = 'Copied',
    icon = '',
    copiedIcon = 'check',
    iconSize = 16,
  }: {
    copied?: boolean
    label: string
    copiedLabel?: string
    icon?: string
    copiedIcon?: string
    iconSize?: number
  } = $props()
</script>

<span class="copy-label">
  <span class="slot" class:hidden={copied} aria-hidden={copied ? 'true' : undefined}>
    {#if icon}<Icon name={icon} size={iconSize} />{/if}
    <span>{label}</span>
  </span>
  <span class="slot" class:hidden={!copied} aria-hidden={!copied ? 'true' : undefined}>
    {#if icon}<Icon name={copiedIcon} size={iconSize} />{/if}
    <span>{copiedLabel}</span>
  </span>
</span>

<style>
  .copy-label {
    display: inline-grid;
    align-items: center;
    justify-items: center;
    gap: inherit;
  }
  .slot {
    grid-area: 1 / 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: inherit;
    white-space: nowrap;
  }
  .slot :global(svg) {
    flex-shrink: 0;
  }
  .hidden {
    visibility: hidden;
    pointer-events: none;
    user-select: none;
  }
</style>
