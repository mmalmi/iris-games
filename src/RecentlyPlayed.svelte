<script lang="ts">
  import type { Snippet } from 'svelte'
  import Icon from './Icon.svelte'
  import { playHref } from './entries'
  import { formatLastPlayed, type GameHistoryEntry } from './playtime'
  import { formatGameTitle, type StoreGame } from './store-catalog'

  export let games: StoreGame[]
  export let history: Record<string, GameHistoryEntry>
  export let cover: Snippet<[StoreGame]>
  export let onPlay: (game: StoreGame) => void

  function fallbackGame(entry: GameHistoryEntry): StoreGame | null {
    const slash = entry.key.indexOf('/')
    if (slash <= 0) return null
    const packageName = entry.key.slice(slash + 1)
    if (!packageName) return null
    try {
      return {
        key: entry.key,
        packageName,
        name: entry.name || formatGameTitle(packageName),
        url: playHref({ author: entry.author, name: packageName }),
        author: entry.author,
        publisher: '',
        images: [],
        genre: entry.genre || 'Game',
        mode: entry.mode || '',
        description: entry.description || '',
      }
    } catch {
      return null
    }
  }

  $: gamesByKey = new Map(games.map((game) => [game.key, game]))
  $: recent = Object.values(history)
    .filter((entry) => entry.lastPlayedAt > 0)
    .sort((a, b) => b.lastPlayedAt - a.lastPlayedAt)
    .map((entry) => gamesByKey.get(entry.key) ?? fallbackGame(entry))
    .filter((game): game is StoreGame => game !== null)
    .slice(0, 12)

  let strip: HTMLDivElement
  let cards: HTMLDivElement
  let width = 0
  let content = 0
  let offset = 0
  function move(direction: -1 | 1) {
    const bounds = strip.getBoundingClientRect()
    const items = Array.from(cards.children)
    // Start the next page at the first clipped card so a partial preview is never skipped.
    if (direction > 0) {
      const next = items.find((item) => item.getBoundingClientRect().right > bounds.right + 1)
      if (next) strip.scrollBy({ left: next.getBoundingClientRect().left - bounds.left })
    } else {
      const first = items.findIndex((item) => item.getBoundingClientRect().left >= bounds.left - 1)
      const page = items.filter((item) => {
        const rect = item.getBoundingClientRect()
        return rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1
      }).length
      const previous = items[Math.max(0, first - Math.max(page, 1))]
      strip.scrollBy({ left: previous.getBoundingClientRect().left - bounds.left })
    }
  }
</script>

{#if recent.length}
  <section aria-label="Recently played">
    <div class="heading">
      <h2>Recently played</h2>
      {#if content > width}
        <button aria-label="Previous games" disabled={offset < 1} onclick={() => move(-1)}>
          <Icon name="left" size={15} />
        </button>
        <button aria-label="Next games" disabled={offset + width >= content - 1} onclick={() => move(1)}>
          <Icon name="right" size={15} />
        </button>
      {/if}
    </div>
    <div
      class="strip"
      class:scrollable={content > width}
      bind:this={strip}
      bind:clientWidth={width}
      onscroll={() => (offset = strip.scrollLeft)}
    >
      <div class="cards" bind:this={cards} bind:clientWidth={content}>
        {#each recent as game}
          <a
            href={game.url}
            aria-label={'Play ' + game.name}
            title={game.name}
            onclick={() => onPlay(game)}
          >
            <span class="recent-cover">{@render cover(game)}</span>
            <span class="info">
              <strong>{game.name}</strong>
              <span>{formatLastPlayed(history[game.key].lastPlayedAt)}</span>
            </span>
            <span class="play"><Icon name="play" size={13} /></span>
          </a>
        {/each}
      </div>
    </div>
  </section>
{/if}

<style>
  section {
    margin-bottom: 22px;
  }
  .heading,
  .cards,
  a,
  button,
  .play {
    display: flex;
    align-items: center;
  }
  .heading {
    gap: 6px;
    margin-bottom: 10px;
    min-height: 32px;
  }
  h2 {
    margin: 0 auto 0 0;
    font-size: 19px;
    font-weight: 570;
    letter-spacing: -0.02em;
  }
  button,
  .play {
    justify-content: center;
    width: 32px;
    height: 32px;
    border-radius: 50%;
    background: #ffffff10;
    color: inherit;
    border: 0;
    flex: none;
  }
  button:disabled {
    opacity: 0.35;
  }
  button:enabled {
    cursor: pointer;
  }
  .strip {
    overflow-x: auto;
    scrollbar-width: none;
    overscroll-behavior-x: contain;
  }
  .scrollable {
    scroll-snap-type: x mandatory;
  }
  @media (prefers-reduced-motion: no-preference) {
    .strip {
      scroll-behavior: smooth;
    }
  }
  .cards {
    gap: 12px;
    width: max-content;
  }
  a {
    box-sizing: border-box;
    scroll-snap-align: start;
    gap: 12px;
    width: clamp(216px, 22vw, 256px);
    padding: 8px 14px 8px 8px;
    border-radius: 15px;
    background: #181a2b;
    box-shadow: inset 0 0 0 1px #ffffff0f;
    text-decoration: none;
    color: inherit;
  }
  .recent-cover {
    width: 54px;
    height: 54px;
    flex: none;
    overflow: hidden;
    border-radius: 10px;
  }
  .recent-cover > :global(.cover-slot),
  .recent-cover > :global(.cover-art),
  .recent-cover > :global(img),
  .recent-cover > :global(*) {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .recent-cover :global(svg) {
    display: none;
  }
  .info {
    min-width: 0;
    flex: 1;
    color: var(--soft);
    font-size: 13px;
  }
  strong {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 16px;
    font-weight: 580;
    color: white;
  }
  .play {
    background: #d5ff781a;
    color: var(--lime);
  }
  a:focus-visible,
  button:focus-visible {
    outline: 2px solid var(--lime);
    outline-offset: -2px;
  }
  a:hover,
  button:enabled:hover {
    background: #25283e;
  }
  a:hover .play {
    background: var(--lime);
    color: #141629;
  }
</style>
