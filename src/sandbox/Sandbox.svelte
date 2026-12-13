<script lang="ts">
  import '../styles.css'
  import { onMount } from 'svelte'
  import Community from '../Community.svelte'
  import Icon from '../Icon.svelte'
  import ProgressBar from '../ProgressBar.svelte'
  import Live from '../live/Live.svelte'
  import Profile from '../live/Profile.svelte'
  import { gameLibrary } from '../entries'
  import type { Account } from '../accounts'
  import type { PreparedSandbox } from '../game-import'
  import {
    KEY_HI,
    KEY_LO,
    ROLE_CLIENT,
    ROLE_HOST,
    ROLE_SOLO,
    STEP_SAVE_DIRTY,
    type FramePacket,
    type InputPacket,
    type NetInMessage,
  } from './abi'
  import { SandboxRuntime } from './runtime'
  import { SandboxAudio, SandboxRenderer } from './renderer'
  import { SandboxNet, formatJoin, parseJoin, type JoinTarget, type NetSessionStatus } from './net'
  import {
    createBlossomAdapter,
    formatSaveHash,
    hashtreeSaves,
    parseSaveHash,
    type SaveSigner,
  } from './storage'

  export let bundle: PreparedSandbox

  let glCanvas: HTMLCanvasElement
  let hudCanvas: HTMLCanvasElement
  let hostDialog: HTMLDialogElement
  let controlsDialog: HTMLDialogElement
  let savesDialog: HTMLDialogElement
  let saveFileInput: HTMLInputElement
  let controlsModalOpen = false
  let savesModalOpen = false
  let saveBusy = false
  let saveMessage = ''
  let snapshotLink = ''
  let snapshotCopied = false
  let rebindingAction = ''
  let keyOverrides: Record<string, string> = {} // physicalKeyCode -> defaultGameKeyCode
  let actionToKey: Record<string, string> = {} // action -> currently bound physicalKeyCode
  let social: Community
  let unread = false
  let account: Account | undefined
  let paused = false
  let streaming = false
  let audioStream: MediaStream | undefined
  let muted = false
  let failure = ''
  let ready = false
  let frameCount = 0
  let loadLabel = 'Starting game…'
  let loadPercent: number | undefined = 10
  let noticeText = ''
  let noticeTimer: ReturnType<typeof setTimeout> | undefined
  let pointerLocked = false
  let touchMode = false

  // Multiplayer UI state
  let netRole = ROLE_SOLO
  let netStatus: NetSessionStatus = 'idle'
  let netPeers = 0
  let netError = ''
  let inviteUrl = ''
  let inviteCopied = false
  let netModalOpen = false
  let currentSeed = 0
  let net: SandboxNet | undefined

  let runtime: SandboxRuntime | undefined
  let renderer: SandboxRenderer | undefined
  let audio: SandboxAudio | undefined
  let raf = 0

  // Input state accumulated between worker steps
  let keysLo = 0
  let keysHi = 0
  let pressedLo = 0
  let pressedHi = 0
  let mouseDx = 0
  let mouseDy = 0
  let mouseX = 0
  let mouseY = 0
  let wheelY = 0
  let mouseHeld = 0
  let mousePressed = 0
  let touchMoveX = 0
  let touchMoveY = 0

  // Touch tracking
  let moveTouchId = -1
  let moveOriginX = 0
  let moveOriginY = 0
  let lookTouchId = -1
  let lookLastX = 0
  let lookLastY = 0
  let touchStickX = 0
  let touchStickY = 0

  const baseLink = new URLSearchParams(location.search).has('game')
    ? location.origin + location.pathname + location.search
    : location.origin + location.pathname + location.search

  function flash(msg: string) {
    clearTimeout(noticeTimer)
    noticeText = msg
    noticeTimer = setTimeout(() => (noticeText = ''), 3500)
  }

  function saveSlotId() {
    const g = new URLSearchParams(location.search).get('game')
    return g ? 'pkg:' + g : 'id:' + bundle.gameId
  }

  async function saveSigner(): Promise<SaveSigner> {
    if (!account) throw Error('Sign in with an Iris profile to sync encrypted cloud saves.')
    const { iris } = await import('../accounts')
    const client = iris.getClient()
    const pubkey = account.pubkey
    return {
      pubkey,
      signEvent: (draft) => client.signEvent(pubkey, draft),
      nip44Encrypt: (recipient, plain) => client.nip44Encrypt(pubkey, recipient, plain),
      nip44Decrypt: (sender, cipher) => client.nip44Decrypt(pubkey, sender, cipher),
    }
  }

  function openSavesModal() {
    savesModalOpen = true
    saveMessage = ''
    snapshotCopied = false
    pause(true)
    savesDialog?.showModal()
  }

  function closeSavesModal() {
    savesModalOpen = false
    savesDialog?.close()
    pause(false)
  }

  async function saveNow() {
    if (!runtime || saveBusy) return
    saveBusy = true
    saveMessage = ''
    try {
      const data = await runtime.requestSave()
      if (!data || !data.byteLength) {
        saveMessage = 'This game has nothing to save yet.'
        return
      }
      await hashtreeSaves.save(saveSlotId(), data, account?.pubkey)
      saveMessage = `Saved locally (${Math.max(1, Math.round(data.byteLength / 1024))} KB).`
    } catch (err) {
      saveMessage = err instanceof Error ? err.message : 'Save failed.'
    } finally {
      saveBusy = false
    }
  }

  async function exportSaveFile() {
    if (!runtime || saveBusy) return
    saveBusy = true
    saveMessage = ''
    try {
      const data = await runtime.requestSave()
      if (!data || !data.byteLength) {
        saveMessage = 'Nothing to export yet.'
        return
      }
      const slug = bundle.spec.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')
      const url = URL.createObjectURL(new Blob([data as BlobPart], { type: 'application/octet-stream' }))
      const a = document.createElement('a')
      a.href = url
      a.download = `${slug || 'game'}.iris-save`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      saveMessage = 'Exported save file.'
    } finally {
      saveBusy = false
    }
  }

  async function importSaveFile() {
    const file = saveFileInput?.files?.[0]
    if (!file || saveBusy) return
    saveBusy = true
    saveMessage = ''
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      await hashtreeSaves.save(saveSlotId(), bytes, account?.pubkey)
      await bootRuntime(currentSeed, netRole === ROLE_HOST ? ROLE_HOST : ROLE_SOLO, bytes)
      saveMessage = 'Imported save file.'
      closeSavesModal()
      flash('Loaded imported world save.')
    } catch (err) {
      saveMessage = err instanceof Error ? err.message : 'Could not load save file.'
    } finally {
      if (saveFileInput) saveFileInput.value = ''
      saveBusy = false
    }
  }

  async function syncCloud() {
    if (!runtime || saveBusy) return
    saveBusy = true
    saveMessage = ''
    try {
      const data = await runtime.requestSave()
      if (!data || !data.byteLength) {
        saveMessage = 'Nothing to sync yet.'
        return
      }
      const signer = await saveSigner()
      const enc = await hashtreeSaves.pushToBlossom(saveSlotId(), data, signer)
      snapshotLink = location.origin + location.pathname + location.search + formatSaveHash(enc.nhash)
      saveMessage = `Synced encrypted Hashtree save (${Math.max(1, Math.round(enc.size / 1024))} KB).`
    } catch (err) {
      saveMessage = err instanceof Error ? err.message : 'Cloud sync failed.'
    } finally {
      saveBusy = false
    }
  }

  async function restoreCloud() {
    if (saveBusy) return
    saveBusy = true
    saveMessage = ''
    try {
      const signer = await saveSigner()
      const res = await hashtreeSaves.pullFromBlossom(saveSlotId(), signer, AbortSignal.timeout(25_000))
      if (!res) {
        saveMessage = 'No encrypted cloud save found for this game.'
        return
      }
      await bootRuntime(currentSeed, netRole === ROLE_HOST ? ROLE_HOST : ROLE_SOLO, res.bytes)
      closeSavesModal()
      flash('Restored encrypted Hashtree save.')
    } catch (err) {
      saveMessage = err instanceof Error ? err.message : 'Could not restore cloud save.'
    } finally {
      saveBusy = false
    }
  }

  async function copySnapshot() {
    if (!snapshotLink) return
    try {
      await navigator.clipboard.writeText(snapshotLink)
      snapshotCopied = true
    } catch {
      flash('Select and copy the snapshot link.')
    }
  }

  function buildInvite(target: JoinTarget) {
    return location.origin + location.pathname + location.search + formatJoin(target)
  }

  function pause(active: boolean) {
    paused = active
    if (active) {
      keysLo = keysHi = mouseHeld = 0
      if (document.pointerLockElement === glCanvas) document.exitPointerLock()
    } else {
      glCanvas?.focus({ preventScroll: true })
    }
  }

  function openNetModal() {
    netModalOpen = true
    netError = ''
    inviteCopied = false
    pause(true)
    hostDialog?.showModal()
  }

  function closeNetModal() {
    netModalOpen = false
    hostDialog?.close()
    pause(false)
  }

  async function startHosting(mode: 'fips' | 'local') {
    if (!bundle.spec.multiplayer || netStatus === 'connecting') return
    netError = ''
    net?.close()
    netRole = ROLE_HOST
    net = new SandboxNet(ROLE_HOST, {
      onStatus(status, detail) {
        netStatus = status
        if (detail) netError = detail
      },
      onPeersChanged(count) {
        netPeers = count
      },
    })
    try {
      const target = await net.host(currentSeed, mode)
      inviteUrl = buildInvite(target)
      flash(mode === 'local' ? 'Local multiplayer room ready.' : 'Hosting multiplayer over FIPS.')
    } catch (err) {
      net?.close()
      net = undefined
      netRole = ROLE_SOLO
      netStatus = 'error'
      netError = err instanceof Error ? err.message : 'Could not start hosting.'
    }
  }

  function stopMultiplayer() {
    net?.close()
    net = undefined
    inviteUrl = ''
    netPeers = 0
    netStatus = 'idle'
    netError = ''
    if (netRole === ROLE_CLIENT) {
      // Restart locally in solo mode after disconnecting from a remote host.
      netRole = ROLE_SOLO
      if (location.hash.startsWith('#join=')) {
        history.replaceState(null, '', location.pathname + location.search)
      }
      void bootRuntime(currentSeed, ROLE_SOLO)
    } else {
      netRole = ROLE_SOLO
    }
    closeNetModal()
  }

  async function copyInvite() {
    if (!inviteUrl) return
    try {
      await navigator.clipboard.writeText(inviteUrl)
      inviteCopied = true
    } catch {
      flash('Select and copy the invite link.')
    }
  }

  function toggleMute() {
    muted = !muted
    audio?.setEnabled(!muted)
    if (muted) audioStream = undefined
    else if (streaming) audioStream = audio?.capture()
  }

  $: if (streaming && !muted) audioStream = audio?.capture()
  $: if (!streaming) {
    audio?.stopCapture()
    audioStream = undefined
  }

  let saveTimer: ReturnType<typeof setTimeout> | undefined
  let lastSavedAt = 0
  function scheduleSave() {
    if (netRole === ROLE_CLIENT) return
    const now = performance.now()
    if (saveTimer !== undefined) return
    const delay = Math.max(0, 4000 - (now - lastSavedAt))
    saveTimer = setTimeout(async () => {
      saveTimer = undefined
      lastSavedAt = performance.now()
      const data = await runtime?.requestSave()
      if (data && data.byteLength > 0) await hashtreeSaves.save(saveSlotId(), data, account?.pubkey)
    }, delay)
  }

  async function bootRuntime(seed: number, role: number, overrideSave?: Uint8Array) {
    runtime?.stop()
    failure = ''
    currentSeed = seed | 0
    const save =
      overrideSave ??
      (role === ROLE_CLIENT ? undefined : (await hashtreeSaves.loadLocal(saveSlotId(), account?.pubkey))?.bytes)
    runtime = new SandboxRuntime({
      frame(frame: FramePacket) {
        const w = glCanvas.clientWidth || window.innerWidth
        const h = glCanvas.clientHeight || window.innerHeight
        const dpr = Math.min(window.devicePixelRatio || 1, 2)
        renderer?.render(frame, w, h, dpr)
        if (!ready) ready = true
        frameCount++
        if (frame.audioCues.length) audio?.play(frame.audioCues)
        if (frame.netOut.length) net?.sendOutbox(frame.netOut)
        if (frame.stepFlags & STEP_SAVE_DIRTY) scheduleSave()
      },
      stopped(reason: string) {
        failure = reason
      },
    })
    await runtime.start(bundle.wasm, currentSeed, role, save)
  }

  function bindingsKey() {
    return 'iris-games.sandbox.keys.' + bundle.gameId
  }

  function rebuildKeyMap() {
    const rev: Record<string, string> = {}
    const act: Record<string, string> = {}
    for (const c of bundle.spec.controls) act[c.action] = c.key
    try {
      const saved = JSON.parse(localStorage.getItem(bindingsKey()) || 'null')
      if (saved && typeof saved === 'object') {
        for (const c of bundle.spec.controls) {
          const custom = (saved as Record<string, unknown>)[c.action]
          if (typeof custom === 'string' && (KEY_LO[custom] !== undefined || KEY_HI[custom] !== undefined)) {
            act[c.action] = custom
          }
        }
      }
    } catch {
      /* Storage optional. */
    }
    for (const c of bundle.spec.controls) {
      if (act[c.action] !== c.key) rev[c.key] = ''
    }
    for (const c of bundle.spec.controls) {
      const physical = act[c.action]
      if (physical) rev[physical] = c.key
    }
    actionToKey = act
    keyOverrides = rev
  }

  function saveKeyBindings(next: Record<string, string>) {
    try {
      localStorage.setItem(bindingsKey(), JSON.stringify(next))
    } catch {
      /* Storage optional. */
    }
    rebuildKeyMap()
  }

  function resetKeyBindings() {
    try {
      localStorage.removeItem(bindingsKey())
    } catch {
      /* Storage optional. */
    }
    rebindingAction = ''
    rebuildKeyMap()
  }

  function formatKeyCode(code: string) {
    if (code.startsWith('Key')) return code.slice(3)
    if (code.startsWith('Digit')) return code.slice(5)
    if (code.startsWith('Arrow')) return code.slice(5)
    if (code === 'ShiftLeft' || code === 'ShiftRight') return 'Shift'
    if (code === 'ControlLeft' || code === 'ControlRight') return 'Ctrl'
    return code
  }

  function openControlsModal() {
    controlsModalOpen = true
    rebindingAction = ''
    pause(true)
    controlsDialog?.showModal()
  }

  function closeControlsModal() {
    controlsModalOpen = false
    rebindingAction = ''
    controlsDialog?.close()
    pause(false)
  }

  function setKey(code: string, down: boolean) {
    const mapped = keyOverrides[code] ?? code
    const lo = KEY_LO[mapped]
    if (lo !== undefined) {
      if (down) {
        if (!(keysLo & (1 << lo))) pressedLo |= 1 << lo
        keysLo |= 1 << lo
      } else {
        keysLo &= ~(1 << lo)
      }
      return true
    }
    const hi = KEY_HI[mapped]
    if (hi !== undefined) {
      if (down) {
        if (!(keysHi & (1 << hi))) pressedHi |= 1 << hi
        keysHi |= 1 << hi
      } else {
        keysHi &= ~(1 << hi)
      }
      return true
    }
    return false
  }

  function onKeyDown(e: KeyboardEvent) {
    if (controlsModalOpen && rebindingAction) {
      e.preventDefault()
      if (e.code === 'Escape') {
        rebindingAction = ''
        return
      }
      if (KEY_LO[e.code] !== undefined || KEY_HI[e.code] !== undefined) {
        const next = { ...actionToKey, [rebindingAction]: e.code }
        rebindingAction = ''
        saveKeyBindings(next)
      }
      return
    }
    if (e.shiftKey && e.code === 'Tab') return
    if (paused || netModalOpen || controlsModalOpen || savesModalOpen) return
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
    audio?.unlock()
    if (setKey(e.code, true)) {
      if (e.code === 'Space' || e.code === 'Tab' || e.code.startsWith('Arrow')) e.preventDefault()
    }
  }

  function onKeyUp(e: KeyboardEvent) {
    setKey(e.code, false)
  }

  function onMouseDown(e: MouseEvent) {
    if (paused || netModalOpen) return
    audio?.unlock()
    const bit = e.button === 0 ? 1 : e.button === 2 ? 2 : e.button === 1 ? 4 : 0
    if (bundle.spec.pointerLock && !pointerLocked && e.button === 0 && !touchMode) {
      glCanvas.requestPointerLock?.()
    }
    if (bit) {
      mouseHeld |= bit
      mousePressed |= bit << 8
    }
  }

  function onMouseUp(e: MouseEvent) {
    const bit = e.button === 0 ? 1 : e.button === 2 ? 2 : e.button === 1 ? 4 : 0
    mouseHeld &= ~bit
  }

  function onMouseMove(e: MouseEvent) {
    if (paused || netModalOpen) return
    const rect = glCanvas.getBoundingClientRect()
    mouseX = e.clientX - rect.left
    mouseY = e.clientY - rect.top
    if (pointerLocked || mouseHeld & 1) {
      mouseDx += e.movementX
      mouseDy += e.movementY
    }
  }

  function onWheel(e: WheelEvent) {
    if (paused || netModalOpen) return
    wheelY += Math.sign(e.deltaY)
  }

  function onPointerLockChange() {
    pointerLocked = document.pointerLockElement === glCanvas
  }

  // Touch handlers
  function onStickStart(e: TouchEvent) {
    e.preventDefault()
    audio?.unlock()
    const t = e.changedTouches[0]
    if (!t || moveTouchId !== -1) return
    moveTouchId = t.identifier
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    moveOriginX = rect.left + rect.width / 2
    moveOriginY = rect.top + rect.height / 2
    updateStick(t.clientX, t.clientY)
  }

  function onStickMove(e: TouchEvent) {
    e.preventDefault()
    for (const t of Array.from(e.changedTouches)) {
      if (t.identifier === moveTouchId) updateStick(t.clientX, t.clientY)
    }
  }

  function onStickEnd(e: TouchEvent) {
    for (const t of Array.from(e.changedTouches)) {
      if (t.identifier === moveTouchId) {
        moveTouchId = -1
        touchMoveX = touchMoveY = touchStickX = touchStickY = 0
      }
    }
  }

  function updateStick(cx: number, cy: number) {
    const maxR = 44
    const dx = cx - moveOriginX
    const dy = cy - moveOriginY
    const d = Math.hypot(dx, dy)
    const clamped = d > maxR ? maxR / d : 1
    touchStickX = dx * clamped
    touchStickY = dy * clamped
    touchMoveX = touchStickX / maxR
    touchMoveY = -touchStickY / maxR
  }

  function onCanvasTouchStart(e: TouchEvent) {
    audio?.unlock()
    for (const t of Array.from(e.changedTouches)) {
      if (lookTouchId === -1) {
        lookTouchId = t.identifier
        lookLastX = t.clientX
        lookLastY = t.clientY
      }
    }
  }

  function onCanvasTouchMove(e: TouchEvent) {
    if (paused || netModalOpen) return
    for (const t of Array.from(e.changedTouches)) {
      if (t.identifier === lookTouchId) {
        mouseDx += (t.clientX - lookLastX) * 1.8
        mouseDy += (t.clientY - lookLastY) * 1.8
        lookLastX = t.clientX
        lookLastY = t.clientY
      }
    }
  }

  function onCanvasTouchEnd(e: TouchEvent) {
    for (const t of Array.from(e.changedTouches)) {
      if (t.identifier === lookTouchId) lookTouchId = -1
    }
  }

  function touchAction(action: 'jump' | 'mine' | 'place' | 'bag' | 'next', down: boolean) {
    audio?.unlock()
    if (action === 'jump') setKey('Space', down)
    else if (action === 'bag') setKey('KeyE', down)
    else if (action === 'next' && down) wheelY += 1
    else if (action === 'mine') {
      if (down) {
        mouseHeld |= 1
        mousePressed |= 1 << 8
      } else mouseHeld &= ~1
    } else if (action === 'place') {
      if (down) {
        mouseHeld |= 2
        mousePressed |= 2 << 8
      } else mouseHeld &= ~2
    }
  }

  onMount(() => {
    rebuildKeyMap()
    touchMode =
      bundle.spec.touchControls !== 'none' &&
      (window.matchMedia('(pointer: coarse)').matches || 'ontouchstart' in window)

    try {
      renderer = new SandboxRenderer(glCanvas, hudCanvas)
      audio = new SandboxAudio()
    } catch (err) {
      failure = err instanceof Error ? err.message : 'Renderer failed to initialize.'
      return
    }

    let cancelled = false
    const startTime = performance.now()
    let lastTime = startTime

    void (async () => {
      try {
        const assetCount = bundle.spec.assets.length
        for (let i = 0; i < assetCount; i++) {
          loadLabel = `Loading assets (${i + 1} / ${assetCount})…`
          loadPercent = 15 + ((i + 1) / Math.max(1, assetCount)) * 45
          const path = bundle.spec.assets[i]
          const bytes = bundle.assets.get(path)
          if (!bytes) continue
          const mime = path.endsWith('.webp') ? 'image/webp' : 'image/png'
          await renderer!.loadAssetTexture(i + 1, bytes, mime)
        }
        if (cancelled) return

        const joinTarget = bundle.spec.multiplayer ? parseJoin(location.hash) : undefined
        if (joinTarget) {
          loadLabel = 'Connecting to host browser…'
          loadPercent = undefined
          netRole = ROLE_CLIENT
          netStatus = 'connecting'
          net = new SandboxNet(ROLE_CLIENT, {
            onStatus(status, detail) {
              netStatus = status
              if (detail) flash(detail)
            },
          })
          const { seed } = await net.join(joinTarget)
          if (cancelled) return
          loadLabel = 'Generating world…'
          loadPercent = 82
          await bootRuntime(seed, ROLE_CLIENT)
          flash('Connected to host browser.')
        } else {
          let snapshotSave: Uint8Array | undefined
          const saveHash = parseSaveHash(location.hash)
          if (saveHash) {
            loadLabel = 'Decrypting shared world snapshot…'
            loadPercent = undefined
            snapshotSave = await hashtreeSaves.readByHash(saveHash, createBlossomAdapter())
            if (cancelled) return
          }
          loadLabel = 'Generating world…'
          loadPercent = 75
          const defaultSeed = 1337
          await bootRuntime(defaultSeed, ROLE_SOLO, snapshotSave)
          if (snapshotSave) flash('Loaded encrypted Hashtree world snapshot.')
        }

        if (cancelled) return

        const loop = (now: number) => {
          if (cancelled) return
          const dt = Math.min(50, Math.max(1, now - lastTime))
          lastTime = now
          if (runtime && !runtime.busy && !failure) {
            const w = glCanvas.clientWidth || window.innerWidth
            const h = glCanvas.clientHeight || window.innerHeight
            const dpr = Math.min(window.devicePixelRatio || 1, 2)
            const input: InputPacket = {
              width: Math.round(w),
              height: Math.round(h),
              dpr,
              flags: (pointerLocked ? 1 : 0) | (touchMode ? 2 : 0) | (!paused && !netModalOpen ? 4 : 0),
              keysLo: paused || netModalOpen ? 0 : keysLo,
              keysHi: paused || netModalOpen ? 0 : keysHi,
              keysPressedLo: paused || netModalOpen ? 0 : pressedLo,
              keysPressedHi: paused || netModalOpen ? 0 : pressedHi,
              mouseDx: paused || netModalOpen ? 0 : mouseDx,
              mouseDy: paused || netModalOpen ? 0 : mouseDy,
              mouseX,
              mouseY,
              wheelY: paused || netModalOpen ? 0 : wheelY,
              mouseButtons: paused || netModalOpen ? 0 : mouseHeld | mousePressed,
              touchMoveX: paused || netModalOpen ? 0 : touchMoveX,
              touchMoveY: paused || netModalOpen ? 0 : touchMoveY,
              netRole,
              netPeerId: net?.peerId ?? 0,
              netPeerCount: net?.peerCount ?? 0,
              netConnected: net?.isConnected ? 1 : 0,
              timeMs: now - startTime,
            }
            pressedLo = pressedHi = mousePressed = 0
            mouseDx = mouseDy = wheelY = 0
            const inbox: NetInMessage[] = net?.drainInbox() ?? []
            runtime.step(dt, input, inbox)
          }
          raf = requestAnimationFrame(loop)
        }
        raf = requestAnimationFrame(loop)
      } catch (err) {
        if (!cancelled) {
          failure = err instanceof Error ? err.message : 'Could not start game.'
        }
      }
    })()

    const onBlur = () => {
      keysLo = keysHi = mouseHeld = 0
    }
    const onHide = () => {
      if (document.visibilityState === 'hidden' && netRole !== ROLE_CLIENT) {
        void runtime?.requestSave().then((d) => {
          if (d && d.byteLength > 0) return hashtreeSaves.save(saveSlotId(), d, account?.pubkey)
        })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    document.addEventListener('pointerlockchange', onPointerLockChange)
    document.addEventListener('visibilitychange', onHide)

    return () => {
      cancelled = true
      cancelAnimationFrame(raf)
      clearTimeout(saveTimer)
      clearTimeout(noticeTimer)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('pointerlockchange', onPointerLockChange)
      document.removeEventListener('visibilitychange', onHide)
      net?.close()
      runtime?.stop()
      renderer?.dispose()
      audio?.dispose()
    }
  })
</script>

<svelte:head>
  <title>{bundle.spec.title} · Iris Games</title>
  <link rel="icon" href="./games.svg" />
</svelte:head>

<div class="stage">
  <canvas
    class="gl"
    data-sandbox
    data-state={failure ? 'error' : ready ? 'ready' : 'loading'}
    data-role={netRole === ROLE_HOST ? 'host' : netRole === ROLE_CLIENT ? 'client' : 'solo'}
    data-net={netStatus}
    data-peers={netPeers}
    data-frames={frameCount}
    tabindex="0"
    bind:this={glCanvas}
    onmousedown={onMouseDown}
    onmouseup={onMouseUp}
    onmousemove={onMouseMove}
    onwheel={onWheel}
    oncontextmenu={(e) => e.preventDefault()}
    ontouchstart={onCanvasTouchStart}
    ontouchmove={onCanvasTouchMove}
    ontouchend={onCanvasTouchEnd}
    ontouchcancel={onCanvasTouchEnd}
  ></canvas>
  <canvas class="hud" bind:this={hudCanvas}></canvas>

  <div class="bar">
    <a class="glass" href={gameLibrary}><Icon name="back" size={18} />Games</a>
    {#if bundle.spec.multiplayer}
      <button class="glass mp" class:live={netStatus === 'hosting' || netStatus === 'connected'} onclick={openNetModal}>
        <Icon name="friends" size={17} />
        <span>
          {#if netStatus === 'hosting'}
            Host · {netPeers + 1}
          {:else if netStatus === 'connected'}
            Joined
          {:else if netStatus === 'connecting'}
            Connecting…
          {:else}
            Multiplayer
          {/if}
        </span>
      </button>
    {/if}
    <button class="glass square" aria-label="Saves" title="Saves & Hashtree sync" onclick={openSavesModal}>
      <Icon name="library" />
    </button>
    <button class="glass square" aria-label={muted ? 'Unmute' : 'Mute'} onclick={toggleMute}>
      <Icon name={muted ? 'muted' : 'sound'} />
    </button>
    {#if bundle.spec.controls.length}
      <button class="glass square" aria-label="Controls" title="Controls & keybinds" onclick={openControlsModal}>
        <Icon name="help" />
      </button>
    {/if}
    <button
      class="glass square"
      class:unread
      aria-label="Chat"
      onclick={() => social.show('chat')}><Icon name="chat" /></button
    >
    <Live
      game={bundle.spec.title}
      getCanvas={() => glCanvas}
      {account}
      audio={audioStream}
      {pause}
      bind:streaming
    />
    {#if !streaming}<Profile bind:account {pause} />{/if}
  </div>

  {#if noticeText}
    <div class="banner" role="status">{noticeText}</div>
  {/if}

  {#if failure}
    <div class="overlay" role="alert">
      <div class="card">
        <h2>Game stopped</h2>
        <p>{failure}</p>
        <a class="primary" href={gameLibrary}>Back to Games</a>
      </div>
    </div>
  {:else if !ready}
    <div class="overlay" role="status">
      <div class="card">
        <h2>{bundle.spec.title}</h2>
        <p>{bundle.spec.objective}</p>
        <ProgressBar label={loadLabel} value={loadPercent} />
      </div>
    </div>
  {/if}

  {#if touchMode && !failure && !paused && !netModalOpen}
    <div
      class="stick"
      role="group"
      aria-label="Move"
      ontouchstart={onStickStart}
      ontouchmove={onStickMove}
      ontouchend={onStickEnd}
      ontouchcancel={onStickEnd}
    >
      <div class="knob" style="transform: translate({touchStickX}px, {touchStickY}px)"></div>
    </div>
    <div class="touch-actions">
      <button
        class="pad"
        aria-label="Mine"
        ontouchstart={(e) => {
          e.preventDefault()
          touchAction('mine', true)
        }}
        ontouchend={() => touchAction('mine', false)}>Mine</button
      >
      <button
        class="pad"
        aria-label="Place"
        ontouchstart={(e) => {
          e.preventDefault()
          touchAction('place', true)
        }}
        ontouchend={() => touchAction('place', false)}>Place</button
      >
      <button
        class="pad"
        aria-label="Jump"
        ontouchstart={(e) => {
          e.preventDefault()
          touchAction('jump', true)
        }}
        ontouchend={() => touchAction('jump', false)}>Jump</button
      >
      <button
        class="pad small"
        aria-label="Inventory"
        ontouchstart={(e) => {
          e.preventDefault()
          touchAction('bag', true)
        }}
        ontouchend={() => touchAction('bag', false)}>Bag</button
      >
      <button
        class="pad small"
        aria-label="Next item"
        ontouchstart={(e) => {
          e.preventDefault()
          touchAction('next', true)
        }}>Slot</button
      >
    </div>
  {/if}
</div>

<dialog
  bind:this={hostDialog}
  onclose={() => {
    netModalOpen = false
    pause(false)
  }}
  aria-label="Multiplayer"
>
  <header>
    <h2>Multiplayer</h2>
    <button aria-label="Close" onclick={closeNetModal}><Icon name="close" /></button>
  </header>
  {#if netRole === ROLE_HOST && netStatus === 'hosting'}
    <p>
      Your browser is hosting this world ({netPeers + 1}
      {netPeers === 0 ? 'player' : 'players'}). Keep this tab open while friends play.
    </p>
    <label class="field">
      Invite link
      <input readonly value={inviteUrl} onclick={(e) => (e.currentTarget as HTMLInputElement).select()} />
    </label>
    <div class="row">
      <button class="primary" onclick={copyInvite}>{inviteCopied ? 'Copied' : 'Copy invite'}</button>
      <button class="secondary" onclick={stopMultiplayer}>Stop hosting</button>
    </div>
  {:else if netRole === ROLE_CLIENT}
    <p>Connected to a host browser running {bundle.spec.title}.</p>
    <button class="secondary" onclick={stopMultiplayer}>Disconnect</button>
  {:else}
    <p>Host directly from your browser—no separate game server needed.</p>
    <div class="stack">
      <button class="primary" disabled={netStatus === 'connecting'} onclick={() => startHosting('fips')}>
        {netStatus === 'connecting' ? 'Connecting…' : 'Host online (FIPS P2P)'}
      </button>
      <button class="secondary" disabled={netStatus === 'connecting'} onclick={() => startHosting('local')}>
        Host local tabs (same device)
      </button>
    </div>
  {/if}
  {#if netError}<p class="err" role="alert">{netError}</p>{/if}
</dialog>

<dialog
  bind:this={controlsDialog}
  onclose={() => {
    controlsModalOpen = false
    rebindingAction = ''
    pause(false)
  }}
  aria-label="Controls"
>
  <header>
    <h2>Controls</h2>
    <button aria-label="Close" onclick={closeControlsModal}><Icon name="close" /></button>
  </header>
  <p>Click any action and press a new key to rebind it for this game.</p>
  <div class="binds">
    {#each bundle.spec.controls as binding}
      <button
        class="bind-row"
        class:listening={rebindingAction === binding.action}
        onclick={() => (rebindingAction = rebindingAction === binding.action ? '' : binding.action)}
      >
        <span>{binding.action}</span>
        <kbd>{rebindingAction === binding.action ? 'Press key…' : formatKeyCode(actionToKey[binding.action] ?? binding.key)}</kbd>
      </button>
    {/each}
  </div>
  <div class="row">
    <button class="secondary" onclick={resetKeyBindings}>Reset defaults</button>
    <button class="primary" onclick={closeControlsModal}>Done</button>
  </div>
</dialog>

<dialog
  bind:this={savesDialog}
  onclose={() => {
    savesModalOpen = false
    pause(false)
  }}
  aria-label="Saves"
>
  <header>
    <h2>Saves</h2>
    <button aria-label="Close" onclick={closeSavesModal}><Icon name="close" /></button>
  </header>
  <p>
    Worlds save locally on this device{account ? ` for ${account.name || 'your profile'}` : ''}. Signed-in
    players can also sync encrypted Hashtree cloud saves.
  </p>
  <div class="row">
    <button class="primary" disabled={saveBusy || netRole === ROLE_CLIENT} onclick={saveNow}>Save now</button>
    <button class="secondary" disabled={saveBusy} onclick={exportSaveFile}>Export</button>
    <button class="secondary" disabled={saveBusy || netRole === ROLE_CLIENT} onclick={() => saveFileInput.click()}
      >Import</button
    >
    <input type="file" hidden bind:this={saveFileInput} onchange={importSaveFile} />
  </div>
  <div class="stack">
    <button
      class="secondary"
      disabled={saveBusy || !account || netRole === ROLE_CLIENT}
      onclick={syncCloud}
    >
      {account ? 'Sync encrypted Hashtree cloud save' : 'Sign in for encrypted Hashtree cloud saves'}
    </button>
    {#if account}
      <button class="secondary" disabled={saveBusy || netRole === ROLE_CLIENT} onclick={restoreCloud}>
        Restore from Hashtree cloud
      </button>
    {/if}
  </div>
  {#if snapshotLink}
    <label class="field">
      Encrypted snapshot link (anyone with this link can load a copy)
      <input readonly value={snapshotLink} onclick={(e) => (e.currentTarget as HTMLInputElement).select()} />
    </label>
    <div class="row">
      <button class="primary" onclick={copySnapshot}>{snapshotCopied ? 'Copied' : 'Copy snapshot link'}</button>
    </div>
  {/if}
  {#if saveMessage}<p role="status">{saveMessage}</p>{/if}
</dialog>

<Community
  bind:this={social}
  bind:account
  {pause}
  bind:unread
  overlayOnly
  game={bundle.spec.title}
  link={inviteUrl || baseLink}
  channel={bundle.gameId}
/>

<style>
  .stage {
    position: fixed;
    inset: 0;
    background: #0a0c18;
    overflow: hidden;
    user-select: none;
    touch-action: none;
  }
  canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    display: block;
  }
  .gl {
    outline: none;
  }
  .hud {
    pointer-events: none;
  }
  .bar {
    position: absolute;
    top: max(env(safe-area-inset-top), 12px);
    left: 16px;
    right: 16px;
    display: flex;
    align-items: center;
    gap: 8px;
    pointer-events: none;
    z-index: 5;
  }
  .bar :global(button),
  .bar :global(dialog),
  .bar a {
    pointer-events: auto;
  }
  .bar a {
    margin-right: auto;
    color: white;
    text-decoration: none;
    gap: 6px;
    padding: 0 15px;
  }
  .bar :global(.glass) {
    background: #10152acc;
    height: 40px;
  }
  .mp {
    padding: 0 14px;
    gap: 7px;
  }
  .mp.live {
    box-shadow: inset 0 0 0 1.5px var(--green);
    color: var(--green);
  }
  .unread {
    box-shadow: inset 0 0 0 2px var(--green);
  }
  .banner {
    position: absolute;
    top: 66px;
    bottom: auto;
    left: 50%;
    transform: translateX(-50%);
    background: #12152ad8;
    color: white;
    padding: 9px 16px;
    border-radius: 20px;
    font-size: 14px;
    border: 1px solid #ffffff22;
    pointer-events: none;
    white-space: nowrap;
    max-width: 90vw;
    overflow: hidden;
    text-overflow: ellipsis;
    z-index: 6;
  }
  .overlay {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    background: #080a18c8;
    z-index: 10;
  }
  .card {
    background: #14172f;
    border: 1px solid #ffffff24;
    border-radius: 20px;
    padding: 24px;
    width: min(360px, 86vw);
    color: white;
    text-align: center;
  }
  .card h2 {
    margin: 0 0 10px;
  }
  .card p {
    color: #c5c9e4;
    margin: 0 0 18px;
  }
  dialog {
    background: #14162d;
    border: 1px solid #ffffff24;
    border-radius: 20px;
    color: white;
    width: min(390px, 86vw);
    padding: 22px;
    font:
      450 15px/1.45 'Outfit Variable',
      sans-serif;
  }
  dialog::backdrop {
    background: #03041ab8;
    backdrop-filter: blur(8px);
  }
  dialog header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 12px;
  }
  dialog header h2 {
    margin: 0;
    font-size: 22px;
  }
  dialog header button {
    background: #ffffff10;
    border: 0;
    color: white;
    border-radius: 50%;
    width: 34px;
    height: 34px;
    display: grid;
    place-items: center;
    cursor: pointer;
  }
  .field {
    display: block;
    color: #b7bcd9;
    font-size: 13px;
    margin: 12px 0;
  }
  .field input {
    display: block;
    width: 100%;
    box-sizing: border-box;
    margin-top: 6px;
    padding: 10px 12px;
    border-radius: 12px;
    background: #080a16;
    border: 1px solid #ffffff28;
    color: white;
    font: inherit;
  }
  .row,
  .stack {
    display: flex;
    gap: 10px;
    margin-top: 14px;
  }
  .stack {
    flex-direction: column;
  }
  .primary,
  .secondary {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 42px;
    padding: 0 18px;
    border-radius: 22px;
    border: 0;
    font: inherit;
    font-weight: 600;
    cursor: pointer;
    text-decoration: none;
    flex: 1;
  }
  .primary {
    background: var(--green);
    color: #131524;
  }
  .secondary {
    background: #ffffff15;
    color: white;
  }
  .err {
    color: #ff92a8;
    margin-top: 12px;
  }
  .binds {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 12px 0;
    max-height: 46dvh;
    overflow: auto;
  }
  .bind-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 10px 14px;
    border-radius: 12px;
    border: 1px solid #ffffff1c;
    background: #ffffff0a;
    color: white;
    font: inherit;
    cursor: pointer;
  }
  .bind-row.listening {
    border-color: var(--green);
    background: #d5ff781a;
  }
  .bind-row kbd {
    padding: 3px 9px;
    border-radius: 8px;
    background: #080a16;
    border: 1px solid #ffffff28;
    font-size: 13px;
    color: var(--green);
  }
  .stick {
    position: absolute;
    left: 16px;
    bottom: max(env(safe-area-inset-bottom), 88px);
    width: 108px;
    height: 108px;
    border-radius: 50%;
    background: #0d102266;
    border: 1.5px solid #ffffff30;
    display: grid;
    place-items: center;
    z-index: 4;
  }
  .knob {
    width: 42px;
    height: 42px;
    border-radius: 50%;
    background: #ffffff55;
    border: 1.5px solid #ffffff88;
  }
  .touch-actions {
    position: absolute;
    right: 14px;
    bottom: max(env(safe-area-inset-bottom), 88px);
    display: grid;
    grid-template-columns: repeat(2, 60px);
    gap: 8px;
    z-index: 4;
  }
  @media (max-width: 560px) {
    .bar {
      left: 8px;
      right: 8px;
      gap: 4px;
    }
    .bar :global(.glass) {
      height: 36px;
      font-size: 13px;
    }
    .bar :global(.square) {
      width: 36px;
      padding: 0;
    }
    .bar a {
      padding: 0 10px;
    }
    .mp {
      padding: 0 10px;
    }
    .mp span {
      display: none;
    }
    .bar :global(.profile) {
      padding: 0 10px;
      max-width: 72px;
    }
  }
  .pad {
    height: 52px;
    border-radius: 16px;
    border: 1px solid #ffffff35;
    background: #0d102288;
    color: white;
    font: inherit;
    font-weight: 600;
    font-size: 13px;
  }
  .pad.small {
    height: 40px;
    font-size: 12px;
  }
</style>
