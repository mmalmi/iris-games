<script lang="ts">
  import '@fontsource-variable/outfit'
  import type { Launch } from './game-import'
  import { gameLibrary, hasPackageLink, worldHome } from './entries'
  import { featured, featuredName, featuredObjective } from './games'
  import worlds from './covers/worlds.webp'
  import pond from './covers/pond.webp'

  export let playLocal: Launch
  let linked = hasPackageLink()
  let haps = linked
  function closeHaps() {
    haps = false
    if (linked) history.replaceState(null, '', gameLibrary)
    linked = false
  }
  const games = [
    {
      name: 'Iris Worlds',
      url: worldHome,
      cover: worlds,
      description: 'Build your own planet and explore it with friends.',
    },
    {
      name: featuredName,
      url: featured,
      cover: pond,
      description: featuredObjective,
    },
  ]
  let picker: HTMLInputElement
  let message = ''
  let opening = false
  let live = false
  async function select() {
    const files = picker.files
    if (!files?.length || opening) return
    if (files.length > 128) {
      message = 'Choose a single exported game folder.'
      picker.value = ''
      return
    }
    opening = true
    message = ''
    try {
      await playLocal(Array.from(files))
    } catch {
      opening = false
      picker.value = ''
      message = 'Choose a game export or a Haps catalog with one game release.'
    }
  }
</script>

<svelte:head>
  <title>Iris Games</title>
  <link rel="icon" href="./games.svg" />
</svelte:head>

<main>
  <div class="shelf">
    <header>
      <h1><img alt="" src="./games.svg" width="46" height="46" />Iris Games</h1>
      <a
        class="build"
        href="https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games/docs/games.md"
      >
        Create a game
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M5 19 19 5M6 5h13v13" />
        </svg>
      </a>
    </header>
    <section aria-label="Game library">
      {#each games as game, i}
        <a href={game.url} class="cover" class:pond={i === 1} aria-label={'Play ' + game.name}>
          <img alt="" src={game.cover} width="864" height="1080" />
          <div class="details">
            <h2>{game.name}</h2>
            <p>{game.description}</p>
            <span class="play">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M5 4c0-1.6 1.6-2.5 3-1.7L21 10.4c1.2.7 1.2 2.5 0 3.2L8 21.7c-1.4.8-3-.1-3-1.7Z" />
              </svg>
              Play
            </span>
          </div>
        </a>
      {/each}
    </section>
    <footer>
      <button aria-label="Live streams" onclick={() => (live = true)}>
        <svg
          width="20"
          height="20"
          viewBox="0 0 24 24"
          fill="none"
          stroke="#ff809a"
          stroke-width="2"
          stroke-linecap="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="3" fill="#ff809a" />
          <path d="M7 7a7 7 0 0 0 0 10M17 7a7 7 0 0 1 0 10M4 4a11 11 0 0 0 0 16M20 4a11 11 0 0 1 0 16" />
        </svg><span>Live<span class="wide"> streams</span></span>
      </button>
      <button aria-label="Browse Haps" onclick={() => (haps = true)}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <rect x="2" y="2" width="9" height="9" rx="2.5" /><rect
            x="13"
            y="2"
            width="9"
            height="9"
            rx="2.5"
          /><rect x="2" y="13" width="9" height="9" rx="2.5" /><rect
            x="13"
            y="13"
            width="9"
            height="9"
            rx="2.5"
          />
        </svg><span><span class="wide">Browse </span>Haps</span>
      </button>
      <input type="file" hidden webkitdirectory bind:this={picker} onchange={select} />
      <button
        aria-label={opening ? 'Opening…' : 'Open game folder'}
        onclick={() => picker.click()}
        disabled={opening}
      >
        <svg width="21" height="21" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M2 5a2 2 0 0 1 2-2h5l3 3h7a2 2 0 0 1 2 2v1H6a2 2 0 0 0-1.9 1.3L2 17Z" />
          <path
            d="M5.5 11.5A1 1 0 0 1 6.4 11h15.4a1 1 0 0 1 1 1.3l-2.5 7A2.4 2.4 0 0 1 18 21H4.4a1.6 1.6 0 0 1-1.5-2.1Z"
          />
        </svg>
        {#if opening}Opening…{:else}<span>Open <span class="wide">game </span>folder</span>{/if}
      </button>
      {#if message}<p role="alert">{message}</p>{/if}
    </footer>
  </div>
</main>
{#if haps}
  {#await import('./Haps.svelte') then Haps}
    <svelte:component this={Haps.default} play={playLocal} close={closeHaps} {linked} />
  {:catch}
    <p role="alert">Couldn’t load Haps. Refresh to try again.</p>
  {/await}
{/if}
{#if live}
  {#await import('./live/Directory.svelte') then Directory}
    <svelte:component this={Directory.default} close={() => (live = false)} />
  {:catch}
    <p role="alert">Couldn’t load live streams. Refresh to try again.</p>
  {/await}
{/if}

<style>
  main {
    color: #fbfbff;
    background:
      radial-gradient(ellipse at 29% 42%, #30336c57, transparent 53%),
      radial-gradient(ellipse at 77% 40%, #602d5040, transparent 48%), #090a17;
    display: flex;
    min-height: 100svh;
    font:
      440 16px/1.4 'Outfit Variable',
      sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .shelf {
    width: min(940px, max(700px, 117svh), 90vw);
    padding-block: max(28px, env(safe-area-inset-top)) max(24px, env(safe-area-inset-bottom));
    margin: auto;
  }
  header,
  h1,
  .build,
  button,
  .play {
    display: flex;
    align-items: center;
  }
  h1,
  h2,
  p {
    margin: 0;
  }
  header {
    justify-content: space-between;
    margin-bottom: clamp(20px, 4vh, 38px);
  }
  h1 {
    font-weight: 690;
    font-size: clamp(25px, 3.5vw, 35px);
    letter-spacing: -0.045em;
    gap: 0.38em;
  }
  h1 img {
    width: 1.36em;
    height: auto;
  }
  a {
    text-decoration: none;
    color: inherit;
  }
  .build,
  button {
    background: none;
    border: 0;
    min-height: 44px;
    gap: 9px;
    color: #c8c9de;
    font: inherit;
    font-size: 15px;
    font-weight: 510;
    cursor: pointer;
  }
  .build:hover,
  button:hover {
    color: white;
  }
  a:focus-visible,
  button:focus-visible {
    outline: 3px solid #d5ff78;
    outline-offset: 5px;
  }
  section {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: clamp(18px, 2.5vw, 28px);
  }
  .cover {
    --base: #10152e;
    width: 100%;
    position: relative;
    display: flex;
    align-items: flex-end;
    isolation: isolate;
    min-height: 435px;
    aspect-ratio: 0.85;
    border-radius: 26px;
    overflow: hidden;
    background: var(--base);
    box-shadow: 0 18px 48px #02030e44;
  }
  .pond {
    --base: #072527;
  }
  .cover img,
  .cover::after {
    position: absolute;
    inset: 0;
    height: 83%;
    width: 100%;
    object-fit: cover;
    z-index: -2;
  }
  .cover::after {
    content: '';
    z-index: -1;
    height: 100%;
    border-radius: inherit;
    background: linear-gradient(transparent 35%, #080914ab 62%, var(--base) 83%);
    box-shadow: inset 0 0 0 1px #ffffff24;
  }
  .cover.pond img {
    object-position: 50% 9%;
  }
  .details {
    padding: 7%;
    width: 100%;
    text-shadow: 0 2px 9px #06061677;
  }
  h2 {
    font-size: clamp(36px, 4vw, 48px);
    line-height: 1.08;
    font-weight: 670;
    letter-spacing: -0.048em;
  }
  p {
    color: #e1e2ee;
    letter-spacing: -0.01em;
    text-wrap: pretty;
  }
  .cover p {
    margin: 0.52em 0 1.4em;
    max-width: 20em;
    min-height: 2.8em;
    font-size: 17px;
  }
  .play {
    background: #d5ff78;
    color: #131522;
    width: fit-content;
    height: 47px;
    padding: 0 26px;
    gap: 10px;
    font-weight: 660;
    font-size: 17px;
    border-radius: 30px;
    text-shadow: none;
  }
  .pond .play {
    background: #ffe479;
  }
  .cover:hover .play,
  .cover:focus-visible .play {
    background: #fff;
  }
  footer {
    margin-top: clamp(16px, 3vh, 32px);
    text-align: center;
    display: flex;
    justify-content: center;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  button {
    margin: 0;
    padding: 0 18px;
    border-radius: 22px;
    background: #ffffff09;
  }
  button:hover {
    background: #ffffff15;
  }
  @media (prefers-reduced-motion: no-preference) {
    .cover img {
      transition: transform 0.42s ease;
    }
    .cover:hover img,
    .cover:focus-visible img {
      transform: scale(1.055);
    }
    .play,
    button {
      transition: background 0.2s;
    }
  }
  @media (max-width: 800px) {
    .cover {
      aspect-ratio: auto;
      min-height: 405px;
    }
    .cover p {
      font-size: 16px;
    }
  }
  @media (max-width: 650px) {
    .shelf {
      width: min(92vw, 445px);
      padding-top: max(13px, env(safe-area-inset-top));
    }
    header {
      margin: 0 3px 14px;
    }
    h1 {
      font-size: clamp(21px, 6vw, 27px);
    }
    .build {
      font-size: 14px;
      gap: 4px;
    }
    .build svg {
      width: 16px;
    }
    section {
      grid-template-columns: 1fr;
      gap: 16px;
    }
    .cover {
      min-height: 0;
      aspect-ratio: 1.13;
      border-radius: 21px;
    }
    .cover img {
      height: 84%;
      object-position: 50% 27%;
    }
    .cover::after {
      background: linear-gradient(transparent 37%, #060716b0 62%, var(--base) 84%);
    }
    .details {
      padding: 0 5.5% 5.5%;
      position: relative;
    }
    h2 {
      font-size: clamp(28px, 8.3vw, 36px);
    }
    .cover p {
      margin: 7px 0 0;
      max-width: 67%;
      min-height: 0;
      font-size: 14px;
    }
    .play {
      position: absolute;
      bottom: 22%;
      right: 5.5%;
      height: 41px;
      padding: 0 15px;
      font-size: 15px;
      gap: 6px;
    }
    .play svg {
      width: 14px;
    }
    footer {
      margin-top: 14px;
      gap: 6px;
    }
    .wide {
      display: none;
    }
    footer button {
      font-size: 14px;
      padding: 0 10px;
      gap: 6px;
    }
  }
</style>
