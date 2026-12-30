<script context="module" lang="ts">
  export interface ActivitySnapshot {
    stepMs: number
    cpuPct: number
    memoryBytes: number
    memoryLimitBytes: number
    netAllowed: boolean
    netActive: boolean
    netPeers: number
    netTxBps: number
    netRxBps: number
    p2pUploadBps?: number
    p2pUploadLabel?: string
    p2pHighBandwidth?: boolean
    packageLoadedBytes: number
    packageTotalBytes: number
    extraUsedBytes: number
    extraQuotaBytes: number
    gpuBackend?: 'WebGPU' | 'WebGL'
    gpuWidth?: number
    gpuHeight?: number
    gpuDraws?: number
    gpuDrawCalls?: number
    gpuFrameMs?: number
  }
</script>

<script lang="ts">
  export let stats: ActivitySnapshot
  export let belowFps = false
  export let overlayOpen = false
  export let touchMode = false

  function fmtSize(bytes: number): string {
    if (bytes < 1024) return `${Math.round(bytes)} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  }

  function fmtRate(bps: number): string {
    if (bps < 1024) return `${Math.round(bps)} B/s`
    if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KB/s`
    return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`
  }

  $: memMb = (stats.memoryBytes / (1024 * 1024)).toFixed(1)
  $: memCapMb = Math.round(stats.memoryLimitBytes / (1024 * 1024))
  $: hasLazy = stats.packageTotalBytes > stats.packageLoadedBytes
  $: storageText = hasLazy
    ? `${fmtSize(stats.packageLoadedBytes)} / ${fmtSize(stats.packageTotalBytes)}`
    : fmtSize(stats.packageLoadedBytes)
  $: extraText =
    stats.extraUsedBytes > 0 ? ` · +${fmtSize(stats.extraUsedBytes)} / ${Math.round(stats.extraQuotaBytes / (1024 * 1024))} MB` : ''
  $: netText = !stats.netAllowed
    ? 'Off'
    : !stats.netActive
      ? 'Idle'
      : `↑ ${fmtRate(stats.netTxBps)} · ↓ ${fmtRate(stats.netRxBps)}`
  $: sharingText =
    (stats.p2pUploadBps ?? 0) >= 1024
      ? `↑ ${fmtRate(stats.p2pUploadBps ?? 0)}${stats.p2pUploadLabel ? ` · ${stats.p2pUploadLabel}` : ''}`
      : ''
  $: gpuText = stats.gpuBackend
    ? `${stats.gpuBackend}${stats.gpuFrameMs && stats.gpuFrameMs > 0 ? ` · ${stats.gpuFrameMs.toFixed(1)} ms` : ''}${stats.gpuWidth && stats.gpuHeight ? ` · ${stats.gpuWidth}×${stats.gpuHeight}` : ''}${
        stats.gpuDraws !== undefined
          ? stats.gpuDrawCalls !== undefined && stats.gpuDrawCalls !== stats.gpuDraws
            ? ` · ${stats.gpuDraws} (${stats.gpuDrawCalls} dc)`
            : ` · ${stats.gpuDraws} dc`
          : ''
      }`
    : ''
</script>

<aside
  class="activity-hud"
  class:below-fps={belowFps && !overlayOpen && !touchMode}
  class:overlay-open={overlayOpen}
  class:touch-mode={touchMode && !overlayOpen}
  class:touch-below-fps={touchMode && belowFps && !overlayOpen}
  aria-label="Activity monitor"
  data-testid="activity-monitor"
>
  <div class="row">
    <span class="label">CPU</span>
    <span class="val" data-testid="activity-cpu">{stats.stepMs.toFixed(1)} ms · {Math.round(stats.cpuPct)}%</span>
  </div>
  {#if gpuText}
    <div class="row">
      <span class="label">GPU</span>
      <span class="val" data-testid="activity-gpu">{gpuText}</span>
    </div>
  {/if}
  <div class="row">
    <span class="label">Memory</span>
    <span class="val" data-testid="activity-memory">{memMb} / {memCapMb} MB</span>
  </div>
  <div class="row">
    <span class="label">Network</span>
    <span class="val" class:muted={!stats.netAllowed} data-testid="activity-network">{netText}</span>
  </div>
  {#if sharingText}
    <div class="row">
      <span class="label">Sharing</span>
      <span class="val" class:warn={stats.p2pHighBandwidth} data-testid="activity-sharing">{sharingText}</span>
    </div>
  {/if}
  <div class="row">
    <span class="label">Storage</span>
    <span class="val" data-testid="activity-storage">{storageText}{extraText}</span>
  </div>
</aside>

<style>
  .activity-hud {
    position: fixed;
    top: max(10px, env(safe-area-inset-top));
    right: max(10px, env(safe-area-inset-right));
    z-index: 6;
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 196px;
    padding: 7px 10px;
    border-radius: 9px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(10, 12, 18, 0.84);
    color: rgba(244, 246, 252, 0.92);
    font: 600 11px/1.35 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-variant-numeric: tabular-nums;
    pointer-events: none;
    user-select: none;
  }

  .activity-hud.below-fps {
    top: calc(max(10px, env(safe-area-inset-top)) + 30px);
  }

  .activity-hud.overlay-open {
    top: calc(max(10px, env(safe-area-inset-top)) + 74px);
    right: max(18px, env(safe-area-inset-right));
  }

  .activity-hud.touch-mode {
    top: calc(max(10px, env(safe-area-inset-top)) + 56px);
  }

  .activity-hud.touch-below-fps {
    top: calc(max(10px, env(safe-area-inset-top)) + 84px);
  }

  .row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    white-space: nowrap;
  }

  .label {
    color: rgba(206, 214, 232, 0.7);
    font-weight: 500;
  }

  .val {
    color: rgba(248, 250, 255, 0.96);
    text-align: right;
  }

  .val.muted {
    color: rgba(206, 214, 232, 0.56);
  }

  .val.warn {
    color: #ffd07a;
  }
</style>
