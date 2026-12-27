<script lang="ts">
  import Icon from './Icon.svelte'
  import {
    formatUploadRate,
    p2pActivity,
    p2pBandwidth,
    peerClassLabel,
  } from './p2p-policy'

  const rateText = $derived(formatUploadRate($p2pBandwidth.totalBps))
  const sourceLabel = $derived(peerClassLabel($p2pBandwidth.dominantClass))
</script>

{#if $p2pBandwidth.highBandwidth}
  <aside
    class="p2p-bw-pill"
    aria-live="polite"
    aria-label={`Sharing at ${rateText} to ${sourceLabel}`}
    data-testid="p2p-bandwidth-pill"
  >
    <span class="bw-icon" aria-hidden="true">
      <Icon name="upload" size={14} />
    </span>
    <span class="bw-copy">
      <strong data-testid="p2p-bandwidth-rate">Sharing ↑ {rateText}</strong>
      <span class="bw-meta" data-testid="p2p-bandwidth-source">{sourceLabel}</span>
    </span>
    <button
      type="button"
      class="bw-pause"
      aria-label="Pause peer sharing"
      title="Pause peer sharing"
      data-testid="p2p-bandwidth-pause"
      onclick={() => p2pActivity.setManuallyPaused(true)}
    >
      <Icon name="pause" size={11} />
      <span>Pause</span>
    </button>
  </aside>
{/if}

<style>
  .p2p-bw-pill {
    position: fixed;
    left: max(16px, env(safe-area-inset-left));
    bottom: max(16px, env(safe-area-inset-bottom));
    z-index: 44;
    display: inline-flex;
    align-items: center;
    gap: 9px;
    max-width: calc(100vw - 32px);
    padding: 6px 8px 6px 7px;
    border-radius: 999px;
    background: #14182df2;
    color: #f8f9ff;
    box-shadow:
      0 14px 36px #00000099,
      0 0 0 1px #ffbf594d;
    backdrop-filter: blur(14px);
    font-family: var(--font-ui, 'Outfit Variable', 'Outfit Fallback', sans-serif);
    font-variant-numeric: tabular-nums;
  }

  .bw-icon {
    width: 26px;
    height: 26px;
    flex: none;
    border-radius: 50%;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: #ffbf5924;
    color: #ffd07a;
  }

  .bw-copy {
    display: inline-flex;
    align-items: baseline;
    gap: 6px;
    min-width: 0;
    white-space: nowrap;
    font-size: 12.5px;
    line-height: 1.2;
  }

  .bw-copy strong {
    font-weight: 650;
    color: #fff6e6;
  }

  .bw-meta {
    color: #b7bed8;
    font-size: 12px;
  }

  .bw-pause {
    appearance: none;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 26px;
    padding: 0 10px;
    border: 0;
    border-radius: 999px;
    background: #ffffff14;
    color: #f3f5ff;
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    transition: background 140ms ease, color 140ms ease;
  }

  .bw-pause:hover {
    background: #ffffff26;
    color: #fff;
  }

  .bw-pause:focus-visible {
    outline: 2px solid #d5ff78;
    outline-offset: 2px;
  }

  @media (max-width: 560px) {
    .p2p-bw-pill {
      left: max(12px, env(safe-area-inset-left));
      bottom: max(12px, env(safe-area-inset-bottom));
      gap: 7px;
      padding: 5px 6px;
    }
    .bw-copy {
      font-size: 12px;
    }
  }
</style>
