<script lang="ts">
  import './styles.css'
  import { gameLibrary } from './entries'
  import { parseWatch } from './live/links'
  import Live from './live/Live.svelte'
  import type { PlayerStatePatch } from './player-host'

  let {
    onReturnToStore = undefined,
  }: {
    minimized?: boolean
    onReturnToStore?: () => void
    onExpandPlayer?: () => void
    onPlayerState?: (patch: PlayerStatePatch) => void
  } = $props()

  const watch = parseWatch(location.hash)

  function handleBackToGames(e: MouseEvent) {
    if (!onReturnToStore || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
    try {
      if (new URL(gameLibrary, location.href).origin !== location.origin) return
    } catch {
      return
    }
    e.preventDefault()
    onReturnToStore()
  }
</script>

<svelte:head>
  <title>Watch live · Iris Games</title>
  <link rel="icon" href="./games.svg" />
</svelte:head>

{#if watch}
  <Live {watch} />
{:else}
  <section>
    <h1>Invalid stream link</h1>
    <a class="glass" href={gameLibrary} onclick={handleBackToGames}>Back to Games</a>
  </section>
{/if}

<style>
  a {
    color: white;
    text-decoration: none;
  }
  section {
    text-align: center;
    margin: 15vh auto;
  }
</style>
