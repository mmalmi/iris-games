<script lang="ts">
  import { onDestroy, onMount } from 'svelte'
  import Icon from '../Icon.svelte'
  import {
    uploadFileToHashtree,
    type UploadFileOutcome,
    type UploadFileRequest,
    type UploadProgress,
  } from './file-upload.ts'
  import type { BlossomEventSigner } from './storage.ts'

  export let game = ''
  export let request: UploadFileRequest
  /** Players in the same game can get the file straight from this device. */
  export let sharesWithPlayers = false
  export let resolveSigner: () => Promise<BlossomEventSigner | undefined>
  export let finish: (payload?: Uint8Array) => void

  let dialog: HTMLDialogElement | undefined
  let fileInput: HTMLInputElement | undefined
  let dragOver = false
  let busy = false
  let statusText = ''
  let progressPct = 0
  let errorText = ''
  let selectedFile: File | undefined
  let pendingLocal: UploadFileOutcome | undefined
  let abortCtrl: AbortController | undefined

  onMount(() => {
    if (dialog && !dialog.open) dialog.showModal()
  })

  onDestroy(() => {
    abortCtrl?.abort()
  })

  function fmtSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  }

  function cancel() {
    abortCtrl?.abort()
    finish(undefined)
  }

  function pickInput() {
    if (busy) return
    fileInput?.click()
  }

  async function processFile(file: File) {
    if (busy) return
    errorText = ''
    pendingLocal = undefined
    selectedFile = file
    if (file.size === 0) {
      errorText = 'That file is empty.'
      return
    }
    if (file.size > request.maxBytes) {
      errorText = `File is too large (${fmtSize(file.size)}). Max size is ${fmtSize(request.maxBytes)}.`
      return
    }
    busy = true
    statusText = 'Reading file…'
    progressPct = 5
    const ctrl = new AbortController()
    abortCtrl = ctrl
    try {
      const buf = await file.arrayBuffer()
      if (ctrl.signal.aborted) return
      const signer = await resolveSigner().catch(() => undefined)
      if (ctrl.signal.aborted) return
      const outcome = await uploadFileToHashtree(
        new Uint8Array(buf),
        { name: file.name, mime: file.type },
        {
          signer,
          signal: ctrl.signal,
          onProgress(p: UploadProgress) {
            if (p.phase === 'encrypting') {
              statusText = 'Preparing file…'
              progressPct = 20
            } else if (p.phase === 'uploading') {
              const frac = p.total > 0 ? p.completed / p.total : 0
              progressPct = Math.round(25 + frac * 70)
              statusText = `Uploading… ${progressPct}%`
            } else if (p.phase === 'done') {
              progressPct = 100
              statusText = 'Done'
            }
          },
        },
      )
      if (ctrl.signal.aborted) return
      if (outcome.uploadedRemote) {
        finish(outcome.payload)
      } else {
        pendingLocal = outcome
        errorText = sharesWithPlayers
          ? 'Could not reach upload servers. Players can still get this file from you while you are in the game.'
          : 'Could not reach upload servers. Retry or use on this device only.'
      }
    } catch (err) {
      if (ctrl.signal.aborted) return
      errorText = err instanceof Error ? err.message : 'Upload failed.'
    } finally {
      if (abortCtrl === ctrl) abortCtrl = undefined
      busy = false
    }
  }

  function onFileChange(e: Event) {
    const input = e.currentTarget as HTMLInputElement
    const file = input.files?.[0]
    input.value = ''
    if (file) void processFile(file)
  }

  function onDrop(e: DragEvent) {
    e.preventDefault()
    dragOver = false
    if (busy) return
    const file = e.dataTransfer?.files?.[0]
    if (file) void processFile(file)
  }
</script>

<dialog
  class="upload-dialog"
  aria-label="Upload file"
  data-testid="upload-file-dialog"
  bind:this={dialog}
  oncancel={(e) => {
    e.preventDefault()
    cancel()
  }}
  onclick={(e) => {
    if (e.target === dialog) cancel()
  }}
>
  <div class="upload-card">
    <div class="upload-head">
      <div>
        <h3>Upload file</h3>
        <p class="upload-sub" dir="auto">{game}</p>
      </div>
      <button type="button" class="icon-btn" aria-label="Close upload dialog" onclick={cancel}>
        <Icon name="close" size={18} />
      </button>
    </div>

    <p class="upload-desc">
      Choose a file to share with {game || 'this game'}. Anyone with the link in your world can load it.
    </p>

    <input
      bind:this={fileInput}
      type="file"
      class="sr-input"
      accept={request.accept || undefined}
      onchange={onFileChange}
    />

    <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
    <div
      class="drop-zone"
      class:over={dragOver}
      class:busy
      ondragover={(e) => {
        e.preventDefault()
        dragOver = true
      }}
      ondragleave={() => {
        dragOver = false
      }}
      ondrop={onDrop}
      onclick={pickInput}
    >
      <Icon name="upload" size={28} />
      {#if selectedFile && busy}
        <strong class="file-name" dir="auto">{selectedFile.name}</strong>
        <span class="file-meta">{fmtSize(selectedFile.size)} · {statusText}</span>
        <div class="bar-track" role="progressbar" aria-valuenow={progressPct} aria-valuemin={0} aria-valuemax={100}>
          <div class="bar-fill" style:width={`${progressPct}%`}></div>
        </div>
      {:else}
        <strong>Drop a file here or click to browse</strong>
        <span class="file-meta">Up to {fmtSize(request.maxBytes)}</span>
      {/if}
    </div>

    {#if errorText}
      <p class="upload-error" role="alert">{errorText}</p>
    {/if}

    <div class="upload-actions">
      <button type="button" class="btn-secondary" onclick={cancel}>Cancel</button>
      {#if pendingLocal && !busy}
        <button type="button" class="btn-secondary" onclick={() => finish(pendingLocal?.payload)}>
          {sharesWithPlayers ? 'Share with this game' : 'Use on this device only'}
        </button>
        {#if selectedFile}
          <button type="button" class="btn-primary" onclick={() => selectedFile && processFile(selectedFile)}>
            Retry upload
          </button>
        {/if}
      {:else}
        <button type="button" class="btn-primary" disabled={busy} onclick={pickInput}>
          Choose file
        </button>
      {/if}
    </div>
  </div>
</dialog>

<style>
  .upload-dialog {
    padding: 0;
    border: 0;
    background: transparent;
    color: #eef2ff;
    max-width: min(440px, calc(100vw - 24px));
    width: 100%;
    margin: auto;
  }
  .upload-dialog::backdrop {
    background: rgba(5, 8, 20, 0.72);
    backdrop-filter: blur(4px);
  }
  .upload-card {
    background: #12172a;
    border: 1px solid rgba(160, 178, 232, 0.22);
    border-radius: 16px;
    padding: 20px;
    display: flex;
    flex-direction: column;
    gap: 14px;
    box-shadow: 0 24px 64px rgba(0, 0, 0, 0.55);
  }
  .upload-head {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
  }
  .upload-head h3 {
    margin: 0;
    font-size: 18px;
    line-height: 1.25;
  }
  .upload-sub {
    margin: 2px 0 0;
    font-size: 13px;
    color: #9ba7c8;
  }
  .upload-desc {
    margin: 0;
    font-size: 13.5px;
    line-height: 1.45;
    color: #c7d1ee;
  }
  .icon-btn {
    border: 0;
    background: rgba(255, 255, 255, 0.08);
    color: #d5def7;
    width: 32px;
    height: 32px;
    border-radius: 999px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }
  .icon-btn:hover {
    background: rgba(255, 255, 255, 0.16);
  }
  .sr-input {
    position: absolute;
    width: 1px;
    height: 1px;
    opacity: 0;
    pointer-events: none;
  }
  .drop-zone {
    border: 1.5px dashed rgba(146, 170, 236, 0.4);
    border-radius: 12px;
    background: rgba(255, 255, 255, 0.03);
    padding: 26px 16px;
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 8px;
    cursor: pointer;
    transition: border-color 120ms ease, background 120ms ease;
    color: #dfe6ff;
  }
  .drop-zone:hover,
  .drop-zone.over {
    border-color: #7da2ff;
    background: rgba(125, 162, 255, 0.09);
  }
  .drop-zone.busy {
    cursor: default;
  }
  .file-name {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .file-meta {
    font-size: 12.5px;
    color: #9ba7c8;
  }
  .bar-track {
    width: 100%;
    height: 6px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.12);
    overflow: hidden;
    margin-top: 4px;
  }
  .bar-fill {
    height: 100%;
    background: #6ea1ff;
    transition: width 140ms ease;
  }
  .upload-error {
    margin: 0;
    font-size: 13px;
    color: #fda4af;
  }
  .upload-actions {
    display: flex;
    justify-content: flex-end;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 2px;
  }
  .btn-primary,
  .btn-secondary {
    border-radius: 10px;
    padding: 8px 14px;
    font-size: 13.5px;
    font-weight: 600;
    cursor: pointer;
    border: 1px solid transparent;
  }
  .btn-primary {
    background: #5b8cff;
    color: #071022;
  }
  .btn-primary:hover:not(:disabled) {
    background: #77a1ff;
  }
  .btn-primary:disabled {
    opacity: 0.55;
    cursor: default;
  }
  .btn-secondary {
    background: rgba(255, 255, 255, 0.08);
    color: #e4ebff;
    border-color: rgba(255, 255, 255, 0.14);
  }
  .btn-secondary:hover {
    background: rgba(255, 255, 255, 0.14);
  }
</style>
