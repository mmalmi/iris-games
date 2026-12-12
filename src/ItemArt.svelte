<script lang="ts">
  import type { Item } from './world'
  export let kind: Item['kind']
</script>

<svg aria-hidden="true" class="item-art" viewBox="0 0 48 48" width="42" height="42" fill="none">
  {#if kind === 'hammer'}
    <g transform="rotate(36 24 24)">
      <path d="M20 14h8l1 30H19z" fill="#db7743" />
      <path d="M21 14h3v27h-4z" fill="#ffb856" />
      <path d="M7 6h25l9 7v5l-11-3-3 5H15v-3H7z" fill="#89a2c3" />
      <path d="M7 6h25l9 7-11-3H7z" fill="#e0f6ff" />
      <path d="M7 6h6v11H7z" fill="#c6def9" />
    </g>
  {:else if kind === 'lantern'}
    <circle cx="24" cy="21" r="20" fill="#ffb134" opacity=".14" />
    <path d="M21 26h6v19h-6z" fill="#cc7a4e" />
    <path d="M11 14h26l-4 16H15z" fill="#ffaf32" />
    <path d="M15 14h17l-2 15H18z" fill="#fff492" />
    <path d="M24 2 6 15h36z" fill="#e8464a" />
    <path d="M24 2 6 15h17z" fill="#ff8864" />
    <path d="M10 28h28l-4 5H14z" fill="#9b5670" />
  {:else if kind === 'dog'}
    <path d="m8 18 7-12h18l7 12-1 16-10 8H18L9 34Z" fill="#ee994b" />
    <path d="m15 6-3 20-8 5-3-12Zm18 0 3 20 8 5 3-12Z" fill="#ad5943" />
    <path d="M22 6h4l2 18 7 6-6 10H19l-6-10 7-6Z" fill="#ffe2af" />
    <path d="M21 35h6v6a3 3 0 0 1-6 0Z" fill="#ff7791" />
    <path d="M20 29h8v3l-4 3-4-3Z" fill="#20192c" />
    <circle cx="16" cy="22" r="2.7" fill="#20192c" /><circle cx="32" cy="22" r="2.7" fill="#20192c" />
  {:else if kind === 'spring'}
    <path d="M19 24h10l4 15-8 4-10-4Z" fill="#ffeec5" />
    <path d="m3 20 9-11 13-4 13 6 7 10-4 6-17 3-17-3Z" fill="#fb536c" />
    <path d="m3 20 20 4 22-3-4 6-17 3-17-3Z" fill="#b03466" />
    <g fill="#fff7e2"
      ><circle cx="15" cy="16" r="4" /><circle cx="31" cy="14" r="3.5" /><circle cx="24" cy="8" r="2" /></g
    >
  {:else if kind === 'pine'}
    <path d="M20 31h8v14h-8Z" fill="#ba6950" />
    <path d="m24 9 20 27-20 4-20-4Z" fill="#168477" />
    <path d="m24 5 16 22-16 4-16-4Z" fill="#39be87" />
    <path d="m24 1 11 18-11 2-11-2Z" fill="#a2e96a" />
  {:else if kind === 'piano'}
    <path d="M4 7h40v35h-6v-8H10v8H4Z" fill="#218987" />
    <path d="M5 8h38v10H5Z" fill="#53d5bd" />
    <path d="M3 20h42v12H3Z" fill="#fff2cb" />
    <path d="M8 20v7m5-7v7m10-7v7m6-7v7m6-7v7" stroke="#262744" stroke-width="3" />
    <path d="M4 34h40M4 7h40" stroke="#ffbf59" stroke-width="2" />
  {:else}
    <path d="M31 34Q47 20 29 15" stroke="#e8973f" stroke-width="5" />
    <path d="m10 4 14 2 12 13-15 6-13-5Z" fill="#ffb637" />
    <path d="m10 4 10 2 6 8-2 8-8 4-10-4-3-9Z" fill="#ffe383" />
    <path d="m10 8 8 1 5 6-3 6-6 1-7-5Z" fill="#a05c31" />
    <path d="M6 30h36v14H6Z" fill="#c47545" />
    <path d="M11 34h26v6H11Z" fill="#522b42" />
    <path d="M4 28h40v4H4Z" fill="#ffce6d" />
  {/if}
</svg>
