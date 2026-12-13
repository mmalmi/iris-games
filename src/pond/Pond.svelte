<script lang="ts">
  import { onMount } from 'svelte'
  import { PondGame, type Result } from './game.ts'
  import { PondView } from './paint.ts'
  import type { PondSpec } from './spec.ts'
  import { makeSound } from './sound.ts'

  export let spec: PondSpec
  export let scoreId = ''
  export let paused = false
  export let minimized = false
  export let muted = false
  export let audioTap: (destination: MediaStream | undefined) => void = () => {}
  let canvas: HTMLCanvasElement
  let sound: ReturnType<typeof makeSound> | undefined
  let hidden = document.hidden
  let status = 'Tap or press Space to hop.'
  $: stopped = paused || hidden
  $: sound?.mute(stopped || muted)

  export function toggleMute() {
    muted = !muted
    try {
      localStorage.setItem('iris-games.pond.mute', muted ? '1' : '0')
    } catch {}
    if (!muted && !minimized) {
      try {
        sound ??= makeSound(audioTap)
        sound.wake()
      } catch {
        /* Web Audio may be disabled. */
      }
    }
    sound?.mute(stopped || muted)
  }

  onMount(() => {
    const key = 'iris-games.pond.best' + (scoreId ? '.' + scoreId : '')
    const muteKey = 'iris-games.pond.mute'
    let best = 0
    try {
      best = Math.max(0, Number(localStorage.getItem(key)) || 0)
      muted = localStorage.getItem(muteKey) === '1'
    } catch {
      /* Playing without persistent storage is fine. */
    }
    const game = new PondGame(spec, best)
    const view = new PondView(canvas, spec.water)
    const touch = matchMedia('(pointer:coarse)').matches
    let frame = 0,
      last = 0
    function paint() {
      canvas.dataset.state = game.state
      canvas.dataset.score = String(game.score)
      canvas.dataset.safe = String(game.safe)
      view.paint(game, !muted, touch)
    }
    function result(event: Result | undefined) {
      if (!event) return
      if (!muted) sound?.play(event, game.streak)
      if (game.best > best) {
        best = game.best
        try {
          localStorage.setItem(key, String(best))
        } catch {}
      }
      if (event === 'splash') status = 'Splash! Score ' + game.score + '. Tap to hop again.'
      else if (event !== 'hop') status = 'Score ' + game.score + '. Hop when the pad glows.'
    }
    let lastPreview = 0
    function tick(now: number) {
      // Paint occasionally while a menu is open so a new viewer can get
      // a first frame even if the player is still copying the watch link.
      if (stopped) {
        last = 0
        if (!hidden && now - lastPreview > 500) {
          lastPreview = now
          paint()
        }
      } else {
        result(game.advance(last ? Math.min(0.065, (now - last) / 1000) : 0))
        last = now
        paint()
      }
      frame = requestAnimationFrame(tick)
    }
    function act(toggle: boolean) {
      if (stopped) return
      if (toggle) {
        muted = !muted
        try {
          localStorage.setItem(muteKey, muted ? '1' : '0')
        } catch {}
      }
      if (!muted) {
        try {
          sound ??= makeSound(audioTap)
          sound.wake()
        } catch {
          /* Web Audio may be disabled. */
        }
      }
      if (toggle) {
        sound?.mute(muted)
        if (!muted) sound?.play('land', 0)
      } else result(game.hop())
      paint()
    }
    function keydown(e: KeyboardEvent) {
      if (e.defaultPrevented || stopped || minimized || e.ctrlKey || e.altKey || e.metaKey || e.repeat) return
      if ((e.target as HTMLElement)?.closest?.('button,a,input,select,textarea,[contenteditable]')) return
      if (['Space', 'Enter', 'ArrowUp', 'KeyM'].includes(e.code)) {
        e.preventDefault()
        act(e.code === 'KeyM')
      }
    }
    function tap(e: PointerEvent) {
      if (e.button || !e.isPrimary || stopped || minimized) return
      e.preventDefault()
      canvas.focus({ preventScroll: true })
      act(view.soundAt(e.offsetX, e.offsetY))
    }
    function visibility() {
      hidden = document.hidden
      last = 0
    }
    function resize() {
      view.resize()
      paint()
    }
    const observer = new ResizeObserver(resize)
    observer.observe(canvas)
    canvas.addEventListener('pointerdown', tap)
    window.addEventListener('keydown', keydown)
    document.addEventListener('visibilitychange', visibility)
    resize()
    frame = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      canvas.removeEventListener('pointerdown', tap)
      window.removeEventListener('keydown', keydown)
      document.removeEventListener('visibilitychange', visibility)
      audioTap(undefined)
      sound?.close()
    }
  })
</script>

<canvas
  bind:this={canvas}
  data-pond
  data-paused={String(stopped)}
  aria-label="{spec.title}. {spec.objective} Tap or press Space to hop. Press M for sound."
  tabindex="0"
></canvas>
<span aria-live="polite">{status}</span>

<style>
  canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    display: block;
    touch-action: none;
    cursor: pointer;
    background: #118d95;
    outline: none;
    z-index: 0;
    user-select: none;
    -webkit-tap-highlight-color: transparent;
  }
  span {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }
</style>
