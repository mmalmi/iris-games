<script lang="ts">
  export let label = ''
  export let value: number | undefined = undefined
  export let detail = ''
  export let active = false

  $: clamped = value === undefined ? undefined : Math.max(0, Math.min(100, Math.round(value)))
</script>

<div class="progress-wrap">
  {#if label || detail}
    <div class="meta">
      <span>{label}</span>
      {#if detail}
        <small>{detail}</small>
      {:else if clamped !== undefined}
        <small>{clamped}%</small>
      {/if}
    </div>
  {/if}
  <div
    class="track"
    role="progressbar"
    aria-label={label || 'Loading'}
    aria-valuemin={0}
    aria-valuemax={100}
    aria-valuenow={clamped}
  >
    {#if clamped !== undefined}
      <div class="fill" class:active style="width: {clamped}%"></div>
    {:else}
      <div class="fill indeterminate"></div>
    {/if}
  </div>
</div>

<style>
  .progress-wrap {
    width: 100%;
    max-width: 320px;
    margin: 12px auto 0;
  }
  .meta {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 10px;
    min-height: 18px;
    font-size: 13px;
    color: #d7d9ee;
    margin-bottom: 7px;
  }
  .meta span {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .meta small {
    color: #adb2d4;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .track {
    position: relative;
    height: 7px;
    border-radius: 99px;
    background: #ffffff1a;
    overflow: hidden;
  }
  .fill {
    position: relative;
    height: 100%;
    border-radius: inherit;
    background: var(--green, #d5ff78);
    transition: width 140ms ease-out;
    overflow: hidden;
  }
  .fill.active::after {
    content: '';
    position: absolute;
    inset: 0;
    background: linear-gradient(90deg, transparent, #ffffff4d, transparent);
    animation: sheen 1.35s ease-in-out infinite;
  }
  .fill.indeterminate {
    position: absolute;
    inset: 0 auto 0 0;
    width: 38%;
    animation: slide 1.15s ease-in-out infinite;
  }
  @keyframes sheen {
    0% {
      transform: translateX(-100%);
    }
    100% {
      transform: translateX(100%);
    }
  }
  @keyframes slide {
    0% {
      transform: translateX(-110%);
    }
    100% {
      transform: translateX(300%);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .fill.active::after {
      animation: none;
      opacity: 0;
    }
  }
</style>
