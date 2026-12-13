<script lang="ts">
  import { onDestroy } from 'svelte'
  import { generateWorld, editWorld, parseWorld, type World } from './world'
  import { mini } from './catalog'
  import Icon from './Icon.svelte'
  export let worlds: World[]
  export let base: World
  export let preview: (w: World) => void
  export let save: (w: World) => void
  let draft = { ...base }
  const choices = worlds.map((w) => ({ id: w.biome, image: mini(w) }))
  const limits = { radius: 4000, trees: 95, rocks: 75, flowers: 170, moons: 3, gravity: 22 }
  const fields = Object.keys(limits) as Array<keyof typeof limits>
  let prompt = '',
    error = '',
    busy = false,
    custom = false,
    endpoint = '',
    model = '',
    key = ''
  let timer: ReturnType<typeof setTimeout>
  let request: AbortController | undefined
  function refresh(w: World) {
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (w.name.trim()) preview(w)
    }, 125)
  }
  $: refresh({ ...draft })
  onDestroy(() => {
    clearTimeout(timer)
    request?.abort()
  })
  async function apply() {
    busy = true
    error = ''
    const controller = (request = new AbortController())
    const timeout = setTimeout(() => controller.abort(), 30000)
    try {
      draft = custom
        ? await generateWorld(draft, prompt, { endpoint, model, key }, controller.signal)
        : editWorld(draft, prompt)
      prompt = ''
    } catch (e) {
      error = controller.signal.aborted ? 'Model request timed out.' : (e as Error).message
    } finally {
      clearTimeout(timeout)
      busy = false
    }
  }
  function commit() {
    try {
      save(parseWorld(JSON.stringify(draft)))
    } catch (e) {
      error = (e as Error).message
    }
  }
</script>

<fieldset disabled={busy}>
  <label>World name<input maxlength="48" bind:value={draft.name} /></label>
  <div class="row">
    <label for="prompt">Describe a change</label><button
      class="tiny"
      class:active={custom}
      onclick={() => (custom = !custom)}>{custom ? 'Model on' : 'Use a model'}</button
    >
  </div>
  {#if custom}
    <div class="model">
      <p>
        Send this world and prompt to your OpenAI-compatible endpoint. Credentials stay in memory until you
        close the editor.
      </p>
      <label
        >API base<input
          type="url"
          autocomplete="off"
          placeholder="http://localhost:11434/v1"
          bind:value={endpoint}
        /></label
      >
      <label>Model<input autocomplete="off" placeholder="Model ID" bind:value={model} /></label>
      <label>API key (optional)<input autocomplete="off" type="password" bind:value={key} /></label>
    </div>
  {/if}
  <textarea
    id="prompt"
    bind:value={prompt}
    rows="3"
    maxlength="600"
    placeholder="A snowy forest with a cabin, low gravity and two moons…"
    onkeydown={(e) => {
      if (e.key === 'Enter' && !e.shiftKey && prompt.trim()) {
        e.preventDefault()
        void apply()
      }
    }}
  ></textarea>
  <button class="wide secondary" disabled={!prompt.trim()} onclick={apply}
    ><Icon name="spark" size={17} />{busy
      ? 'Shaping planet…'
      : custom
        ? 'Apply with model'
        : 'Apply offline'}</button
  >
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  <div class="row">
    <b>Biome</b><button
      class="tiny"
      onclick={() => (draft.seed = crypto.getRandomValues(new Uint32Array(1))[0])}
      ><Icon name="dice" size={16} /> Shuffle map</button
    >
  </div>
  <div class="choices">
    {#each choices as c}
      <button
        class:selected={draft.biome === c.id}
        aria-label={c.id}
        title={c.id}
        onclick={() => (draft.biome = c.id)}><img alt="" src={c.image} /></button
      >
    {/each}
  </div>
  <div class="two">
    <label
      >Landmark<select bind:value={draft.landmark}
        >{#each ['windmill', 'cabin', 'lighthouse', 'crystals', 'none'] as v}<option value={v}>{v}</option
          >{/each}</select
      ></label
    >
    <label
      >Sky<select bind:value={draft.sky}
        >{#each ['day', 'sunset', 'night'] as v}<option value={v}>{v}</option>{/each}</select
      ></label
    >
  </div>
  {#each fields as field}
    <label class="range"
      >{field === 'radius' ? 'Width' : field}<input
        type="range"
        min={field === 'gravity' ? 2 : field === 'radius' ? 500 : 0}
        max={limits[field]}
        step={field === 'gravity' ? 0.01 : field === 'radius' ? 50 : 1}
        bind:value={draft[field]}
      /><output
        >{field === 'radius'
          ? draft.radius / 500 + ' km'
          : field === 'gravity'
            ? (draft.gravity / 9.81).toFixed(2) + ' g'
            : draft[field]}</output
      ></label
    >
  {/each}
</fieldset>
<div class="save">
  <button class="accent wide" disabled={busy || !draft.name.trim()} onclick={commit}>Save world</button>
</div>
