<script module lang="ts">
  export interface StableLabelState {
    label: string
    icon?: string
  }
</script>

<script lang="ts">
  import Icon from './Icon.svelte'

  let {
    active,
    states,
    icon = '',
    activeIcon,
    iconSize = 16,
    align = 'center',
  }: {
    active: string
    states: readonly (string | StableLabelState)[]
    icon?: string
    activeIcon?: string
    iconSize?: number
    align?: 'center' | 'start'
  } = $props()

  const normalized = $derived(
    states.map((entry) =>
      typeof entry === 'string'
        ? { label: entry, icon }
        : { label: entry.label, icon: entry.icon ?? '' },
    ),
  )

  const currentIcon = $derived.by(() => {
    if (activeIcon !== undefined) return activeIcon
    return normalized.find((item) => item.label === active)?.icon ?? icon
  })
</script>

<span class="stable-label" class:start={align === 'start'}>
  <span class="slot">
    {#if currentIcon}<Icon name={currentIcon} size={iconSize} />{/if}
    <span>{active}</span>
  </span>
  {#each normalized as item, i (i)}
    <span class="slot ghost" aria-hidden="true">
      {#if item.icon}<Icon name={item.icon} size={iconSize} />{/if}
      <span class="ghost-text" data-label={item.label}></span>
    </span>
  {/each}
</span>

<style>
  .stable-label {
    display: inline-grid;
    align-items: center;
    justify-items: center;
    gap: inherit;
    color: inherit;
    font: inherit;
  }
  .stable-label.start {
    justify-items: start;
  }
  .slot {
    grid-area: 1 / 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: inherit;
    white-space: nowrap;
    color: inherit;
    font: inherit;
  }
  .slot > span {
    color: inherit;
    font: inherit;
  }
  .stable-label.start .slot {
    justify-content: flex-start;
  }
  .slot :global(svg) {
    flex-shrink: 0;
  }
  .ghost {
    visibility: hidden;
    pointer-events: none;
    user-select: none;
  }
  .ghost-text::after {
    content: attr(data-label);
  }
</style>
