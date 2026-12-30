<script module lang="ts">
  let nextEditorId = 0
</script>

<script lang="ts">
  import { onDestroy } from 'svelte'
  import type { Event } from 'nostr-tools/pure'
  import Avatar from '@iris/svelte-ui/Avatar.svelte'
  import { DEFAULT_IMGPROXY_SETTINGS } from '@iris/svelte-ui/imgproxy'
  import Icon from './Icon.svelte'
  import StableLabel from './StableLabel.svelte'
  import {
    MAX_PROFILE_ABOUT_LENGTH,
    MAX_PROFILE_NAME_LENGTH,
    fetchLatestProfileEvent,
    parseSimpleProfileFields,
    saveProfile,
    uploadProfilePicture,
    type SimpleProfileFields,
  } from './profile-editor'
  import { ingestProfileEvent, publisherDirectory } from './publisher-directory'
  import { sanitizeProfilePictureUrl } from './publisher-trust'

  interface Props {
    pubkey: string
    compact?: boolean
    onSaved?: (event: Event, fields: SimpleProfileFields) => void
    onCancel?: () => void
  }

  let { pubkey, compact = false, onSaved, onCancel }: Props = $props()

  const editorId = `iris-profile-editor-${++nextEditorId}`
  const imgProxy = { ...DEFAULT_IMGPROXY_SETTINGS, enabled: true, fallbackToOriginal: false }
  const uploadStates = ['Upload', 'Uploading…', '100%'] as const
  const saveStates = ['Save profile', 'Saving…'] as const

  let baseEvent = $state.raw<Event | null>(null)
  let loading = $state(false)
  let malformed = $state(false)
  let saving = $state(false)
  let uploading = $state(false)
  let uploadProgress = $state(0)
  let uploadError = $state('')
  let error = $state('')
  let notice = $state('')

  let initial = $state<SimpleProfileFields>({ name: '', about: '', picture: '' })
  let name = $state('')
  let about = $state('')
  let picture = $state('')
  let previewPicture = $state('')
  let localPreview = $state('')

  let fileInput = $state<HTMLInputElement | undefined>(undefined)
  let loadAbort: AbortController | undefined
  let uploadAbort: AbortController | undefined
  let previewTimer: ReturnType<typeof setTimeout> | undefined
  let loadedPubkey = ''

  const dirty = $derived(
    name.trim() !== initial.name.trim() ||
      about.trim() !== initial.about.trim() ||
      picture.trim() !== initial.picture.trim(),
  )
  const canSubmit = $derived(!loading && !malformed && !saving && !uploading && dirty)
  const uploadLabel = $derived.by(() => {
    if (!uploading) return 'Upload'
    const pct = Math.round(uploadProgress * 100)
    return pct > 0 && pct < 100 ? `${pct}%` : 'Uploading…'
  })

  function clearPreviewTimer() {
    if (previewTimer) {
      clearTimeout(previewTimer)
      previewTimer = undefined
    }
  }

  function abortWork() {
    loadAbort?.abort()
    loadAbort = undefined
    uploadAbort?.abort()
    uploadAbort = undefined
    clearPreviewTimer()
    uploading = false
    uploadProgress = 0
  }

  function applyFields(fields: SimpleProfileFields) {
    initial = { ...fields }
    name = fields.name
    about = fields.about
    picture = fields.picture
    previewPicture = sanitizeProfilePictureUrl(fields.picture)
    localPreview = ''
  }

  function startLoad(targetPubkey: string) {
    abortWork()
    baseEvent = null
    malformed = false
    error = ''
    notice = ''
    uploadError = ''

    // Seed from cached directory profile immediately so fields don't flash empty.
    const cached = $publisherDirectory.profiles.get(targetPubkey)
    applyFields({
      name: cached?.display_name || cached?.name || '',
      about: cached?.about || '',
      picture: cached?.picture || '',
    })

    loading = true
    const controller = new AbortController()
    loadAbort = controller
    void fetchLatestProfileEvent(targetPubkey, controller.signal)
      .then(({ event }) => {
        if (controller.signal.aborted || pubkey !== targetPubkey) return
        baseEvent = event
        if (event) void ingestProfileEvent(event)
        const parsed = parseSimpleProfileFields(event)
        if (!parsed) {
          malformed = true
          return
        }
        malformed = false
        // Update form only if the user hasn't started editing yet.
        if (!dirty && !uploading) {
          applyFields(parsed)
        } else {
          initial = { ...parsed }
        }
      })
      .catch(() => {
        /* Keep cached fields if relays are slow; saveProfile re-checks before publishing. */
      })
      .finally(() => {
        if (loadAbort === controller) {
          loadAbort = undefined
          loading = false
        }
      })
  }

  $effect(() => {
    const pk = pubkey
    if (pk && pk !== loadedPubkey) {
      loadedPubkey = pk
      startLoad(pk)
    }
  })

  onDestroy(abortWork)

  function handlePictureInput(value: string) {
    picture = value
    localPreview = ''
    uploadError = ''
    error = ''
    notice = ''
    clearPreviewTimer()
    const trimmed = value.trim()
    if (!trimmed) {
      previewPicture = ''
      return
    }
    previewTimer = setTimeout(() => {
      previewTimer = undefined
      previewPicture = sanitizeProfilePictureUrl(picture)
    }, 300)
  }

  function handlePictureBlur() {
    clearPreviewTimer()
    previewPicture = sanitizeProfilePictureUrl(picture)
  }

  function readLocalPreview(file: File): Promise<string> {
    return new Promise((resolve) => {
      if (typeof FileReader === 'undefined') {
        resolve('')
        return
      }
      const reader = new FileReader()
      reader.onload = () => resolve(typeof reader.result === 'string' && reader.result.startsWith('data:image/') ? reader.result : '')
      reader.onerror = () => resolve('')
      reader.readAsDataURL(file)
    })
  }

  async function handleFileSelect(input: HTMLInputElement) {
    const file = input.files?.[0]
    input.value = ''
    if (!file || uploading || saving || malformed) return

    const targetPubkey = pubkey
    uploadAbort?.abort()
    const controller = new AbortController()
    uploadAbort = controller
    uploading = true
    uploadProgress = 0
    uploadError = ''
    error = ''
    notice = ''

    const previousLocal = localPreview
    const dataUrl = await readLocalPreview(file)
    if (!controller.signal.aborted && pubkey === targetPubkey && dataUrl) {
      localPreview = dataUrl
    }

    try {
      const result = await uploadProfilePicture(file, {
        pubkey: targetPubkey,
        signal: controller.signal,
        onProgress: (p) => {
          if (controller.signal.aborted || uploadAbort !== controller) return
          uploadProgress = p
        },
      })
      if (controller.signal.aborted || uploadAbort !== controller || pubkey !== targetPubkey) return
      picture = result.url
      previewPicture = sanitizeProfilePictureUrl(result.url)
    } catch (err) {
      if (controller.signal.aborted || uploadAbort !== controller) return
      if (pubkey === targetPubkey) {
        localPreview = previousLocal
        uploadError = err instanceof Error ? err.message : 'Couldn’t upload picture.'
      }
    } finally {
      if (uploadAbort === controller) {
        uploadAbort = undefined
        uploading = false
        uploadProgress = 0
      }
    }
  }

  async function handleSubmit(e: SubmitEvent) {
    e.preventDefault()
    if (!canSubmit) return

    const targetPubkey = pubkey
    const edits: Partial<SimpleProfileFields> = {}
    if (name.trim() !== initial.name.trim()) edits.name = name
    if (about.trim() !== initial.about.trim()) edits.about = about
    if (picture.trim() !== initial.picture.trim()) edits.picture = picture

    saving = true
    error = ''
    notice = ''
    try {
      const signed = await saveProfile(targetPubkey, edits, { baseEvent })
      if (pubkey !== targetPubkey) return
      baseEvent = signed
      const updated = parseSimpleProfileFields(signed) ?? {
        name: name.trim(),
        about: about.trim(),
        picture: picture.trim(),
      }
      const keptPreview = localPreview
      applyFields(updated)
      if (keptPreview && updated.picture === picture) {
        localPreview = keptPreview
      }
      notice = 'Profile saved.'
      onSaved?.(signed, updated)
    } catch (err) {
      if (pubkey !== targetPubkey) return
      error = err instanceof Error ? err.message : 'Couldn’t save profile.'
    } finally {
      if (pubkey === targetPubkey) saving = false
    }
  }
</script>

<form
  class="profile-editor"
  class:compact
  data-testid="profile-editor"
  onsubmit={handleSubmit}
>
  {#if malformed}
    <p class="msg error" role="alert">This profile contains unreadable metadata.</p>
  {:else}
    <fieldset disabled={saving}>
      <div class="avatar-row">
        <div class="avatar-preview" data-testid="profile-editor-avatar">
          {#if localPreview}
            <img src={localPreview} alt="" width="56" height="56" class="local-avatar" />
          {:else}
            <Avatar
              {pubkey}
              picture={previewPicture || null}
              name={name.trim() || undefined}
              size={56}
              saturation={62}
              lightness={58}
              {imgProxy}
              loadOriginalIfProxyFails={false}
            />
          {/if}
        </div>
        <div class="pic-col">
          <label for={`${editorId}-picture`}>Picture</label>
          <div class="url-row">
            <input
              id={`${editorId}-picture`}
              data-testid="profile-editor-picture"
              type="url"
              value={picture}
              disabled={uploading}
              placeholder="https://…"
              oninput={(e) => handlePictureInput(e.currentTarget.value)}
              onblur={handlePictureBlur}
            />
            <input
              bind:this={fileInput}
              data-testid="profile-editor-picture-file"
              type="file"
              accept="image/*"
              hidden
              onchange={(e) => void handleFileSelect(e.currentTarget)}
            />
            <button
              type="button"
              class="upload-btn"
              data-testid="profile-editor-picture-upload"
              aria-label="Upload picture"
              disabled={uploading || saving}
              onclick={() => fileInput?.click()}
            >
              <Icon name="upload" size={15} />
              <StableLabel active={uploadLabel} states={uploadStates} />
            </button>
          </div>
          {#if uploadError}
            <p class="field-msg error" data-testid="profile-editor-upload-error" role="alert">{uploadError}</p>
          {/if}
        </div>
      </div>

      <label class="field" for={`${editorId}-name`}>
        <span>Name</span>
        <input
          id={`${editorId}-name`}
          data-testid="profile-editor-name"
          type="text"
          autocomplete="nickname"
          maxlength={MAX_PROFILE_NAME_LENGTH}
          bind:value={name}
          placeholder="Display name"
          oninput={() => {
            error = ''
            notice = ''
          }}
        />
      </label>

      <label class="field" for={`${editorId}-about`}>
        <span>About</span>
        <textarea
          id={`${editorId}-about`}
          data-testid="profile-editor-about"
          rows={compact ? 2 : 3}
          maxlength={MAX_PROFILE_ABOUT_LENGTH}
          bind:value={about}
          placeholder="A short bio"
          oninput={() => {
            error = ''
            notice = ''
          }}
        ></textarea>
      </label>

      <div class="foot">
        <span class="editor-hint">
          {#if loading}
            Loading profile…
          {:else}
            Public profile
          {/if}
        </span>
        <div class="actions">
          {#if onCancel}
            <button type="button" class="cancel-btn" disabled={saving} onclick={onCancel}>Cancel</button>
          {/if}
          <button
            type="submit"
            class="save-btn"
            data-testid="profile-editor-save"
            aria-busy={saving}
            disabled={!canSubmit}
          >
            <StableLabel active={saving ? 'Saving…' : 'Save profile'} states={saveStates} />
          </button>
        </div>
      </div>
    </fieldset>
  {/if}

  {#if error}
    <p class="msg error" data-testid="profile-editor-error" role="alert">{error}</p>
  {:else if notice}
    <p class="msg notice" data-testid="profile-editor-success" role="status">{notice}</p>
  {/if}
</form>

<style>
  .profile-editor {
    display: grid;
    gap: 14px;
    min-width: 0;
  }
  fieldset {
    border: 0;
    margin: 0;
    padding: 0;
    min-width: 0;
    display: grid;
    gap: 14px;
  }
  .profile-editor.compact fieldset {
    gap: 12px;
  }

  .avatar-row {
    display: flex;
    align-items: flex-start;
    gap: 14px;
    min-width: 0;
  }
  .avatar-preview {
    flex: 0 0 auto;
    width: 56px;
    height: 56px;
    margin-top: 8px;
    border-radius: 50%;
    overflow: hidden;
    background: #0e1020;
    box-shadow: inset 0 0 0 1px #ffffff1a;
  }
  .local-avatar {
    display: block;
    width: 56px;
    height: 56px;
    object-fit: cover;
    border-radius: 50%;
  }
  .pic-col {
    flex: 1 1 auto;
    min-width: 0;
    display: grid;
    gap: 6px;
  }
  .pic-col label,
  .field > span {
    font-size: 13px;
    font-weight: 560;
    color: #c2c6de;
  }

  .url-row {
    display: flex;
    align-items: stretch;
    gap: 8px;
    min-width: 0;
  }
  .url-row input {
    flex: 1 1 auto;
    min-width: 0;
  }

  .field {
    display: grid;
    gap: 6px;
    min-width: 0;
  }

  input[type='text'],
  input[type='url'],
  textarea {
    box-sizing: border-box;
    width: 100%;
    min-width: 0;
    margin: 0;
    padding: 10px 12px;
    border: 1px solid #ffffff1a;
    border-radius: 12px;
    background: #0d0f1f;
    color: #fff;
    font: inherit;
    font-size: 15px;
    line-height: 1.4;
  }
  textarea {
    resize: vertical;
  }
  input[type='text']::placeholder,
  input[type='url']::placeholder,
  textarea::placeholder {
    color: #7c81a0;
  }
  input[type='text']:focus-visible,
  input[type='url']:focus-visible,
  textarea:focus-visible {
    outline: 2px solid #d5ff78;
    outline-offset: 1px;
    border-color: transparent;
  }
  input:disabled,
  textarea:disabled {
    opacity: 0.6;
  }

  .profile-editor .upload-btn,
  .profile-editor .actions .save-btn,
  .profile-editor .actions .cancel-btn {
    box-sizing: border-box;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 40px;
    min-height: 40px;
    padding: 0 14px;
    border-radius: 12px;
    border: 1px solid #ffffff1c;
    font: inherit;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    flex: 0 0 auto;
  }
  .profile-editor .upload-btn {
    background: #ffffff10;
    color: #f3f5ff;
  }
  .profile-editor .upload-btn:hover:not(:disabled) {
    background: #ffffff1c;
  }
  .profile-editor .actions .cancel-btn {
    border-radius: 999px;
    background: #ffffff0e;
    color: #e4e7f7;
  }
  .profile-editor .actions .cancel-btn:hover:not(:disabled) {
    background: #ffffff1a;
  }
  .profile-editor .actions .save-btn {
    border-radius: 999px;
    border-color: transparent;
    background: #d5ff78;
    color: #101125;
    font-weight: 660;
    padding: 0 18px;
  }
  .profile-editor .actions .save-btn:hover:not(:disabled) {
    filter: brightness(1.06);
  }
  button:disabled {
    opacity: 0.42;
    cursor: default;
  }
  button:focus-visible {
    outline: 2px solid #d5ff78;
    outline-offset: 2px;
  }

  .foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding-top: 2px;
  }
  .editor-hint {
    font-size: 13px;
    color: #9da2be;
  }
  .profile-editor .actions {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 0;
    margin-left: auto;
  }

  .msg,
  .field-msg {
    margin: 0;
    font-size: 13px;
    line-height: 1.4;
    overflow-wrap: anywhere;
  }
  .error {
    color: #ff9eb1;
  }
  .notice {
    color: #d5ff78;
  }

  @media (max-width: 420px) {
    .avatar-row {
      flex-direction: column;
      align-items: stretch;
    }
    .avatar-preview {
      align-self: flex-start;
      margin-top: 0;
    }
    .url-row {
      flex-wrap: wrap;
    }
    .upload-btn {
      width: 100%;
    }
  }
</style>
