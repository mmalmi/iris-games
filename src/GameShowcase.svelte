<script lang="ts">
  import type { Snippet } from 'svelte'
  import GameArt from './GameArt.svelte'
  import Publisher from './Publisher.svelte'
  import { publisherDirectory, relationshipFor } from './publisher-directory'
  import { publisherLabel } from './publisher-trust'
  import { listingQuery } from './haps-address'
  import type { StoreGame } from './store-catalog'

  interface Props {
    game: StoreGame
    onDetails?: (event: MouseEvent) => void
    onPreview?: (index: number) => void
    children: Snippet
  }
  let { game, onDetails, onPreview, children }: Props = $props()
  let selected = $state(0)
  let hovering = $state<number | null>(null)
  const shots = $derived(onDetails ? game.images.slice(0, 3) : game.images)
  const current = $derived(hovering ?? selected)
  const image = $derived(shots[current] ?? game.hero ?? game.cover)
  const profile = $derived($publisherDirectory.profiles.get(game.author))
</script>

<div class="showcase" class:featured={!!onDetails}>
  {#snippet artwork()}
    <GameArt src={image} gameKey={game.key} width={1100} height={600} eager />
  {/snippet}
  <div class="stage" class:banner={!game.listing && image === game.hero}>
    {#if onDetails}
      <a
        href={'./' + listingQuery({ author: game.author, name: game.packageName })}
        aria-label={'View details for ' + game.name}
        onclick={onDetails}
      >{@render artwork()}</a>
    {:else if onPreview && shots.length}
      <button
        aria-label={`View ${game.name} screenshot ${current + 1}`}
        onclick={() => onPreview?.(current)}
      >{@render artwork()}</button>
    {:else}
      {@render artwork()}
    {/if}
  </div>
  <div class="details">
    <div aria-live="polite">
      <h2>{game.name}</h2>
      <div class="publisher">
        {#if onDetails}
          {publisherLabel(game.author, profile, game.publisher)}
        {:else}
          <Publisher
            pubkey={game.author}
            {profile}
            relationship={relationshipFor($publisherDirectory, game.author)}
            fallback={game.publisher}
            size={20}
            suffix={game.version ? 'v' + game.version : ''}
          />
        {/if}
      </div>
    </div>
    {#if shots.length > 1}
      <div class="previews" role="group" aria-label="Screenshots">
        {#each shots as shot, i (shot)}
          <button
            class:banner={!game.listing && shot === game.hero}
            aria-label={`Preview ${game.name} screenshot ${i + 1}`}
            aria-pressed={selected === i}
            class:active={current === i}
            onpointerenter={(e) => { if (e.pointerType === 'mouse') hovering = i }}
            onpointerleave={() => (hovering = null)}
            onclick={() => (selected = i)}
          >
            <GameArt src={shot} gameKey={game.key} width={220} height={120} />
          </button>
        {/each}
      </div>
    {/if}
    <div class="summary">
      {#if game.description}<p>{game.description}</p>{/if}
      <div class="tags">
        <span>{game.genre}</span><span>{game.mode}</span>
      </div>
    </div>
    {@render children()}
  </div>
</div>

<style>
  .showcase {
    display: grid;
    grid-template-columns: minmax(0, 1fr) clamp(340px, 34%, 392px);
    background: linear-gradient(112deg, #1d3448, #101c29 80%);
    box-shadow: 0 3px 14px #040b1399;
    --pub-ring: #132131;
  }
  .stage {
    position: relative;
    min-height: clamp(338px, 31vw, 374px);
    background: #0c151f;
  }
  .stage > :is(a, button) {
    display: block;
    position: absolute;
    inset: 0;
    height: 100%;
    width: 100%;
  }
  .banner {
    --art-position: 100% center;
  }
  button {
    background: transparent;
    border: none;
    cursor: pointer;
    padding: 0;
  }
  .stage button {
    cursor: zoom-in;
  }
  .details {
    min-width: 0;
    align-self: center;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 18px;
    padding: 24px 26px;
  }
  h2 {
    margin: 0;
    font-size: clamp(28px, 2.8vw, 34px);
    font-weight: 600;
    letter-spacing: -0.025em;
    line-height: 1.14;
    overflow-wrap: anywhere;
  }
  .publisher {
    color: var(--accent);
    font-size: 14px;
    margin-top: 5px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    padding-top: 2px;
  }
  .previews {
    display: flex;
    gap: 6px;
    overflow-x: auto;
    scrollbar-width: thin;
    scrollbar-color: #42637f #12202e;
    scroll-snap-type: x proximity;
  }
  .previews button {
    flex: 0 0 calc((100% - 12px) / 3);
    aspect-ratio: 1.8;
    background: #0f1621;
    overflow: hidden;
    min-width: 0;
    opacity: 0.74;
    scroll-snap-align: start;
  }
  .previews button.active {
    outline: 2px solid #fff;
    outline-offset: -2px;
    opacity: 1;
  }
  p {
    margin: 0 0 12px;
    font-size: 15px;
    line-height: 1.45;
    color: #d3dfe9;
    overflow-wrap: anywhere;
  }
  .featured :is(h2, p) {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    overflow: hidden;
  }
  .featured p {
    -webkit-line-clamp: 3;
    line-clamp: 3;
  }
  .tags {
    display: flex;
    gap: 5px;
    flex-wrap: wrap;
  }
  .tags span {
    background: #67b9f021;
    color: #8bcdf5;
    font-size: 13px;
    padding: 3px 8px;
    border-radius: 2px;
    overflow-wrap: anywhere;
  }
  .details :global(.actions) {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }
  .details :global(.actions > *) {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: none;
    border-radius: 2px;
    height: 44px;
    padding: 0 10px;
    gap: 8px;
    flex: 1 0 auto;
    font: inherit;
    font-weight: 550;
    font-size: 15px;
    text-decoration: none;
    cursor: pointer;
    white-space: nowrap;
    background: #2c4a61;
    color: #c2e6ff;
  }
  .details :global(.actions > .primary) {
    font-size: 16px;
    font-weight: 650;
    color: white;
    background: var(--play);
    text-shadow: 0 1px 3px #1c390d99;
    flex-grow: 2;
  }
  .details :global(.actions > :hover) {
    filter: brightness(1.15);
  }
  @media (max-width: 920px) {
    .showcase {
      grid-template-columns: minmax(0, 1fr) 310px;
    }
    .stage {
      min-height: 310px;
    }
    .details {
      padding: 18px;
      gap: 14px;
    }
    .banner {
      --art-position: 88% center;
    }
  }
  @media (max-width: 740px) {
    .showcase {
      grid-template-columns: minmax(0, 1fr);
    }
    .stage {
      min-height: 0;
      aspect-ratio: 2;
    }
    .banner {
      --art-position: 100% center;
    }
    .details {
      padding: 16px;
      gap: 12px;
    }
    .publisher {
      margin-top: 1px;
    }
    .previews button {
      max-width: 128px;
    }
    .details :global(.actions > *) {
      padding: 0 8px;
      gap: 6px;
    }
    .featured .details {
      grid-template-columns: minmax(0, 1fr) 46%;
      gap: 12px 8px;
      align-items: center;
    }
    .featured .details > :first-child:not(:has(+ .previews)),
    .summary, .details > :global(.actions) {
      grid-column: 1/-1;
    }
    .featured h2 {
      font-size: clamp(21px, 5.9vw, 26px);
    }
    .featured .previews {
      gap: 3px;
    }
    .featured .previews button {
      flex-basis: calc((100% - 6px) / 3);
      min-height: 42px;
    }
    .featured .previews .banner {
      --art-position: 84% center;
    }
    p {
      font-size: 14px;
      margin-bottom: 8px;
    }
  }
</style>
