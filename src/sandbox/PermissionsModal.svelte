<script lang="ts">
  import Icon from '../Icon.svelte'
  import {
    DEFAULT_GAME_PERMISSIONS,
    PACKAGE_STORAGE_COPY,
    PERMISSION_COPY,
    type GamePermissions,
    type PermissionKind,
  } from './permissions.ts'

  export let open = false
  export let gameTitle: string
  export let permissions: GamePermissions
  export let extraUsedBytes = 0
  export let extraQuotaBytes = 32 * 1024 * 1024
  export let promptKind: PermissionKind | null = null
  export let onToggle: (kind: PermissionKind, allowed: boolean) => void
  export let onClearStorage: () => void | Promise<void>
  export let onClose: () => void
  export let remembered: Partial<GamePermissions>
  export let onForget: (kind: PermissionKind) => void
  export let onResolvePrompt: (allowed: boolean, remember?: boolean) => void

  let remember = false
  $: resetChoice(promptKind)
  function resetChoice(_kind: PermissionKind | null) { remember = false }
  let clearing = false
  let dialogEl: HTMLDialogElement | undefined
  let promptDialogEl: HTMLDialogElement | undefined

  $: if (dialogEl) {
    if (open && !dialogEl.open) dialogEl.showModal()
    else if (!open && dialogEl.open) dialogEl.close()
  }

  $: if (promptDialogEl) {
    if (promptKind && !promptDialogEl.open) promptDialogEl.showModal()
    else if (!promptKind && promptDialogEl.open) promptDialogEl.close()
  }

  function fmtSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  }

  async function handleClear() {
    if (clearing) return
    clearing = true
    try {
      await onClearStorage()
    } finally {
      clearing = false
    }
  }

  const kinds: PermissionKind[] = ['networking', 'socialGraph', 'storageRead', 'storageWrite']
</script>

<dialog
  class="perm-dialog"
  aria-label="Permissions"
  data-testid="permissions-dialog"
  bind:this={dialogEl}
  oncancel={(e) => {
    e.preventDefault()
    onClose()
  }}
  onclick={(e) => {
    if (e.target === dialogEl) onClose()
  }}
>
  <div class="perm-card">
    <div class="perm-head">
      <div>
        <h3>Permissions</h3>
        <p class="perm-sub" dir="auto">{gameTitle}</p>
      </div>
      <button type="button" class="icon-btn" aria-label="Close permissions" onclick={onClose}>
        <Icon name="close" size={18} />
      </button>
    </div>

    <div class="perm-list">
      <div class="perm-row always-on">
        <div class="perm-copy">
          <strong>{PACKAGE_STORAGE_COPY.label}</strong>
          <span>{PACKAGE_STORAGE_COPY.summary}</span>
        </div>
        <span class="perm-badge">{PACKAGE_STORAGE_COPY.status}</span>
      </div>

      {#each kinds as kind (kind)}
        {@const copy = PERMISSION_COPY[kind]}
        <label class="perm-row toggle-row">
          <span class="perm-copy">
            <strong>{copy.label}</strong>
            <span>{copy.summary}</span>
          </span>
          <span class="switch">
            <input
              type="checkbox"
              role="switch"
              aria-label={copy.label}
              data-testid={`perm-toggle-${kind}`}
              checked={permissions[kind]}
              onchange={(e) => onToggle(kind, (e.currentTarget as HTMLInputElement).checked)}
            />
            <span class="slider" aria-hidden="true"></span>
          </span>
        </label>
        {#if remembered[kind] !== undefined}
          <button type="button" class="ghost-btn forget" aria-label={`Forget ${copy.label} decision`} onclick={() => onForget(kind)}>
            {#if DEFAULT_GAME_PERMISSIONS[kind]}
              {remembered[kind] ? 'Allowed' : 'Disabled'} · Reset to default
            {:else}
              {remembered[kind] ? 'Allowed' : 'Denied'} · Ask again
            {/if}
          </button>
        {/if}
      {/each}
    </div>

    <div class="perm-foot">
      <span class="quota-text" data-testid="perm-storage-usage">
        Extra storage: {fmtSize(extraUsedBytes)} / {Math.round(extraQuotaBytes / (1024 * 1024))} MB
      </span>
      {#if extraUsedBytes > 0}
        <button
          type="button"
          class="ghost-btn"
          data-testid="perm-clear-storage"
          disabled={clearing}
          onclick={handleClear}
        >
          {clearing ? 'Clearing…' : 'Clear extra storage'}
        </button>
      {/if}
    </div>
  </div>
</dialog>

<dialog
  class="perm-dialog"
  aria-label="Permission request"
  data-testid="permission-prompt"
  bind:this={promptDialogEl}
  oncancel={(e) => {
    e.preventDefault()
    onResolvePrompt(false)
  }}
  onclick={(e) => {
    if (e.target === promptDialogEl) onResolvePrompt(false)
  }}
>
  {#if promptKind}
    {@const copy = PERMISSION_COPY[promptKind]}
    <div class="perm-card prompt-card">
      <div class="prompt-title-row">
        <Icon name="shield" size={20} />
        <h3 dir="auto">{copy.promptTitle(gameTitle)}</h3>
      </div>
      <p class="prompt-body">{copy.promptBody(gameTitle)}</p>
      <label class="remember">
        <input type="checkbox" data-testid="permission-remember" bind:checked={remember} />
        Remember my decision
      </label>
      <div class="prompt-actions">
        <button
          type="button"
          class="ghost-btn"
          data-testid="permission-deny"
          onclick={() => onResolvePrompt(false, remember)}
        >
          Deny
        </button>
        <button
          type="button"
          class="primary-btn"
          data-testid="permission-allow"
          onclick={() => onResolvePrompt(true, remember)}
        >
          Allow
        </button>
      </div>
    </div>
  {/if}
</dialog>

<style>
  .remember { display: flex; align-items: center; gap: 9px; font-size: 14px; cursor: pointer; }
  .remember input { width: 17px; height: 17px; margin: 0; accent-color: #82bfff; }
  .forget { align-self: flex-end; font-size: 12px; }

  .perm-dialog {
    padding: 0;
    border: 0;
    outline: none;
    background: transparent;
    color: #f3f5fa;
    max-width: min(440px, calc(100vw - 24px));
    width: 100%;
    max-height: calc(100dvh - 24px);
    overflow-y: auto;
    border-radius: 14px;
  }

  .perm-dialog::backdrop {
    background: rgba(6, 8, 14, 0.72);
    backdrop-filter: blur(4px);
  }

  .perm-card {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 18px;
    border-radius: 14px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(16, 20, 30, 0.96);
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.55);
  }

  .perm-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
  }

  .perm-head h3,
  .prompt-title-row h3 {
    margin: 0;
    font-size: 16px;
    font-weight: 700;
    line-height: 1.25;
  }

  .perm-sub {
    margin: 2px 0 0;
    font-size: 13px;
    color: rgba(214, 222, 240, 0.72);
  }

  .icon-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    border: 0;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.08);
    color: #f3f5fa;
    cursor: pointer;
  }

  .icon-btn:hover {
    background: rgba(255, 255, 255, 0.14);
  }

  .perm-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .perm-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    padding: 10px 12px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.08);
  }

  .toggle-row {
    cursor: pointer;
  }

  .perm-copy {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .perm-copy strong {
    font-size: 13.5px;
    font-weight: 600;
    color: #f6f8fc;
  }

  .perm-copy span {
    font-size: 12px;
    line-height: 1.35;
    color: rgba(206, 214, 232, 0.72);
  }

  .perm-badge {
    flex-shrink: 0;
    padding: 3px 8px;
    border-radius: 999px;
    background: rgba(56, 189, 130, 0.16);
    color: #6ee7b7;
    font-size: 11px;
    font-weight: 600;
  }

  .switch {
    position: relative;
    display: inline-flex;
    flex-shrink: 0;
    width: 40px;
    height: 22px;
  }

  .switch input {
    opacity: 0;
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    margin: 0;
    cursor: pointer;
    z-index: 1;
  }

  .slider {
    position: absolute;
    inset: 0;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.2);
    transition: background 140ms ease;
  }

  .slider::after {
    content: '';
    position: absolute;
    left: 3px;
    top: 3px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: #fff;
    transition: transform 140ms ease;
  }

  .switch input:checked + .slider {
    background: #d5ff78;
  }

  .switch input:checked + .slider::after {
    transform: translateX(18px);
    background: #141626;
  }

  .switch input:focus-visible + .slider {
    outline: 2px solid #d5ff78;
    outline-offset: 2px;
  }

  .perm-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding-top: 2px;
  }

  .quota-text {
    font-size: 12px;
    color: rgba(206, 214, 232, 0.72);
    font-variant-numeric: tabular-nums;
  }

  .prompt-title-row {
    display: flex;
    align-items: center;
    gap: 10px;
    color: #d5ff78;
  }

  .prompt-title-row h3 {
    color: #f6f8fc;
  }

  .prompt-body {
    margin: 0;
    font-size: 13.5px;
    line-height: 1.45;
    color: rgba(220, 226, 242, 0.84);
  }

  .prompt-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 4px;
  }

  .ghost-btn,
  .primary-btn {
    border-radius: 9px;
    padding: 8px 14px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    border: 1px solid transparent;
  }

  .ghost-btn {
    background: rgba(255, 255, 255, 0.08);
    border-color: rgba(255, 255, 255, 0.12);
    color: #e6ebf7;
  }

  .ghost-btn:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.14);
  }

  .primary-btn {
    background: #d5ff78;
    color: #141626;
  }

  .primary-btn:hover {
    background: #e2ff99;
  }
</style>
