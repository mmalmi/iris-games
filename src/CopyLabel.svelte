<script lang="ts">
  import StableLabel from './StableLabel.svelte'

  let {
    copied = false,
    label,
    copiedLabel = 'Copied',
    icon = '',
    copiedIcon = 'check',
    iconSize = 16,
    align = 'center',
  }: {
    copied?: boolean
    label: string
    copiedLabel?: string
    icon?: string
    copiedIcon?: string
    iconSize?: number
    align?: 'center' | 'start'
  } = $props()

  const states = $derived(
    icon
      ? [
          { label, icon },
          { label: copiedLabel, icon: copiedIcon },
        ]
      : [label, copiedLabel],
  )
</script>

<StableLabel
  active={copied ? copiedLabel : label}
  activeIcon={icon ? (copied ? copiedIcon : icon) : ''}
  {states}
  {iconSize}
  {align}
/>
