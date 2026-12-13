<script lang="ts">
  import { onDestroy } from 'svelte'
  import type { Game } from './game'
  import type { Item } from './world'
  import {
    bindQuick,
    clothing,
    hold,
    sameItem,
    stacks,
    wear,
    weights,
    type Equipment,
    type Stats,
  } from './equipment'
  import { jogSpeed } from './movement'
  import ItemArt from './ItemArt.svelte'
  import Icon from './Icon.svelte'

  export let game: Game
  export let items: Item[]
  export let equipment: Equipment
  export let stats: Stats
  export let flying: boolean
  export let label: (item: Item) => string
  export let detail: (item: Item) => string
  export let change: (next: Equipment) => void
  export let drop: (i: number) => void

  let selection: Item | undefined
  let portrait: HTMLCanvasElement
  let turn = -0.4
  let drag: number | undefined
  let lastX = 0
  let request = 0
  let sort = false
  let highlighted = clothing.find((c) => equipment.clothes.includes(c.id)) ?? clothing[0]
  let hint = ''
  const names = { head: 'Head', torso: 'Body', feet: 'Feet', back: 'Back' }
  function show(canvas: HTMLCanvasElement, angle: number, _kit: Equipment) {
    cancelAnimationFrame(request)
    request = requestAnimationFrame(() => game.portrait(canvas, angle))
  }
  $: if (portrait) show(portrait, turn, equipment)
  onDestroy(() => cancelAnimationFrame(request))
  $: groups = stacks(items).sort((a, b) =>
    sort
      ? weights[b.item.kind] * b.indices.length - weights[a.item.kind] * a.indices.length
      : b.indices.at(-1)! - a.indices.at(-1)!,
  )
  $: selected = groups.find((g) => sameItem(g.item, selection)) ?? groups[0]
  function select(item: Item) {
    selection = item
    hint = ''
  }
  function equip(item: Item) {
    select(item)
    change(hold(equipment, sameItem(item, equipment.hand) ? undefined : item))
  }
  function bind(index: number, item = selected?.item) {
    if (!item) return
    const remove = sameItem(equipment.quick[index], item)
    change(bindQuick(equipment, index, remove ? null : item))
    hint = remove ? 'Slot ' + (index + 1) + ' cleared' : label(item) + ' assigned to ' + (index + 1)
  }
  function key(e: KeyboardEvent) {
    if (e.altKey || e.ctrlKey || e.metaKey || e.repeat || !selected) return
    if (/^[1-4]$/.test(e.key)) bind(Number(e.key) - 1)
    if (e.code === 'KeyQ' && !flying) drop(selected.indices[0])
    if (e.code === 'KeyE' && ['lantern', 'hammer'].includes(selected.item.kind)) equip(selected.item)
  }
</script>

<svelte:window onkeydown={key} />
<div class="loadout">
  <section class="figure">
    <div class="turntable">
      <svg viewBox="0 0 220 220" aria-hidden="true" fill="none" stroke="currentColor" stroke-width=".75">
        <circle cx="110" cy="110" r="104" /><circle cx="110" cy="110" r="100" />
        <circle cx="110" cy="110" r="94" stroke-dasharray="1 6.38" stroke-width="4" />
        {#each [0, 45, 90, 135, 180, 225, 270, 315] as a}
          <path transform={'rotate(' + a + ' 110 110)'} d="M110 3l6 12-6 26-6-26zM110 4v37m-9-26h18" />
        {/each}
      </svg>
      <canvas
        bind:this={portrait}
        width="480"
        height="600"
        aria-label="Equipped explorer"
        onpointerdown={(e) => {
          portrait.setPointerCapture(e.pointerId)
          lastX = e.clientX
          drag = e.pointerId
        }}
        onlostpointercapture={() => (drag = undefined)}
        onpointermove={(e) => {
          if (drag === e.pointerId) {
            turn += (e.clientX - lastX) * 0.022
            lastX = e.clientX
          }
        }}
      ></canvas>
      <button class="flip" aria-label="Turn explorer" title="Drag to rotate" onclick={() => (turn += Math.PI)}
        ><Icon name="reset" size={16} /></button
      >
    </div>
    <div class="traits">
      <div class="caption">Outfit</div>
      <div><Icon name="feather" size={15} /> Carry <b>{stats.weight} / {stats.capacity} kg</b></div>
      <div class="meter" class:over={stats.overloaded}>
        <i style:width={Math.min(100, (stats.weight / stats.capacity) * 100) + '%'}></i>
      </div>
      <div><Icon name="bolt" size={14} /> Stamina <b>{stats.stamina}</b></div>
      <div><Icon name="leaf" size={15} /> Recovery <b>+{stats.regen}/s</b></div>
      <div>
        <Icon name="run" size={16} /> Sprint
        <b>{stats.overloaded ? 'Too heavy' : (jogSpeed * stats.sprint).toFixed(1) + ' m/s'}</b>
      </div>
    </div>
  </section>
  <div class="stuff">
    <section>
      <div class="caption">Clothing <i></i><span> {equipment.clothes.length} / 4 worn </span></div>
      <div class="garments">
        {#each clothing as c}
          {@const active = equipment.clothes.includes(c.id)}
          <button
            title={c.label + ' · ' + c.bonus}
            class:worn={active}
            aria-pressed={active}
            aria-label={(active ? 'Remove ' : 'Equip ') + c.label}
            onpointerenter={() => (highlighted = c)}
            onfocus={() => (highlighted = c)}
            onclick={() => {
              highlighted = c
              change(wear(equipment, c.id))
              turn = c.slot === 'back' ? Math.PI + 0.54 : -0.4
            }}
          >
            <ItemArt kind={c.id} />
            {#if active}<i><Icon name="check" size={12} /></i>{/if}
          </button>
        {/each}
      </div>
      <div class="detail">
        <strong>{highlighted.label}</strong><small>{names[highlighted.slot]}</small>
        <span>{highlighted.bonus}</span>
      </div>
    </section>
    <section class="bag">
      <div class="caption">
        Backpack <i></i>
        <button onclick={() => (sort = !sort)} aria-label="Sort inventory" title="Sort inventory"
          >{sort ? 'Heaviest' : 'Recent'} <Icon name="sort" size={16} /></button
        >
      </div>
      {#if stats.overloaded}<div class="heavy">
          Too heavy to sprint. Drop something or wear more carrying gear.
        </div>{/if}
      <div class="goods">
        {#if !items.length}<small>Pick up objects with R to carry them between worlds.</small>{/if}
        {#each groups as { item, indices }}
          {@const held = sameItem(item, equipment.hand)}
          {@const tool = item.kind === 'hammer' || item.kind === 'lantern'}
          <div class="supply" class:chosen={sameItem(selected.item, item)}>
            <button
              class="select"
              aria-label={'Select ' + label(item)}
              aria-pressed={sameItem(selected.item, item)}
              draggable="true"
              ondragstart={(e) => {
                select(item)
                e.dataTransfer?.setData('text/plain', label(item))
              }}
              ondblclick={() => {
                if (tool) equip(item)
              }}
              oncontextmenu={(e) => {
                if (tool) {
                  e.preventDefault()
                  equip(item)
                }
              }}
              onclick={() => select(item)}
            >
              <ItemArt kind={item.kind} />
              <span
                >{label(item)}{indices.length > 1 ? ' ×' + indices.length : ''}
                <small>{Number((weights[item.kind] * indices.length).toFixed(1))} kg · {detail(item)}</small>
              </span>
            </button>
            {#if tool}<button
                class="wear"
                class:held
                aria-label={(held ? 'Stow ' : 'Equip ') + label(item)}
                onclick={() => equip(item)}>{held ? 'Stow' : 'Equip'}</button
              >{/if}
            <button
              class="drop"
              disabled={flying}
              title={flying ? 'Touch down to drop' : 'Drop one (Q)'}
              aria-label={'Drop ' + label(item)}
              onclick={() => drop(indices[0])}><Icon name="drop" size={18} /></button
            >
          </div>
        {/each}
      </div>
    </section>
    <section class="bindings">
      <div class="caption">Quick slots <i></i></div>
      <div class="slots">
        {#each equipment.quick as item, i}
          <button
            title={item ? label(item) : 'Empty'}
            aria-label={'Bind slot ' + (i + 1) + (item ? ', currently ' + label(item) : '')}
            ondragover={(e) => e.preventDefault()}
            ondrop={(e) => {
              e.preventDefault()
              bind(i)
            }}
            onclick={() => bind(i)}
            disabled={!selected}
          >
            <span>{i + 1}</span>{#if item}<ItemArt kind={item.kind} />{:else}<Icon
                name="plus"
                size={15}
              />{/if}
          </button>
        {/each}
        <small aria-live="polite"
          >{hint ||
            (selected
              ? 'Select an item, then tap a slot or press 1–4.'
              : 'Your shortcuts appear here.')}</small
        >
      </div>
    </section>
  </div>
</div>

<style>
  .loadout {
    display: grid;
    grid-template-columns: minmax(0, 0.74fr) minmax(0, 1.26fr);
    gap: 26px;
    --muted: #bcb39e;
    --gold: #e5c28a;
    --hair: #daba7e38;
    color: #f8eed8;
  }
  section,
  .stuff {
    min-width: 0;
  }
  .figure {
    position: relative;
    display: flex;
    flex-direction: column;
    background: radial-gradient(ellipse at 50% 34%, #293331 0, #171f21 51%, #111616 88%);
    border: 1px solid var(--hair);
    border-radius: 8px;
    overflow: hidden;
  }
  .turntable {
    position: relative;
    flex: 1;
    min-height: 270px;
    isolation: isolate;
  }
  .turntable:before {
    content: '';
    position: absolute;
    left: 28%;
    bottom: 6%;
    width: 44%;
    height: 4%;
    background: #0009;
    border-radius: 100%;
    filter: blur(4px);
  }
  .turntable > svg {
    position: absolute;
    width: 96%;
    left: 2%;
    top: 48%;
    transform: translateY(-50%);
    color: #e0c58c48;
  }
  .turntable canvas {
    position: absolute;
    left: 50%;
    top: 50%;
    transform: translate(-50%, -50%);
    height: 100%;
    width: auto;
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    cursor: grab;
    z-index: 1;
    mask-image: radial-gradient(ellipse 52% 64% at 50% 50%, #000 60%, transparent 93%);
  }
  .turntable canvas:active {
    cursor: grabbing;
  }
  .flip {
    position: absolute;
    z-index: 2;
    bottom: 5px;
    right: 5px;
    height: 36px;
    width: 36px;
    padding: 0;
    color: var(--gold);
  }
  .traits {
    padding: 0 18px 15px;
  }
  .traits > div:not(.caption) {
    display: flex;
    gap: 8px;
    align-items: center;
    font-size: 14px;
    color: #c5c6b5;
    line-height: 1.9;
  }
  .traits :global(svg) {
    color: var(--gold);
  }
  b {
    margin-left: auto;
    color: #f8ead1;
    font-weight: 580;
  }
  .traits .meter {
    height: 4px;
    background: #ffffff16;
    border-radius: 3px;
    overflow: hidden;
    margin: 2px 0 7px;
  }
  .meter i {
    background: var(--gold);
    height: 100%;
  }
  .meter.over i {
    background: #ff9964;
  }
  .caption {
    display: flex;
    align-items: center;
    gap: 10px;
    font:
      600 13px/1.3 Georgia,
      serif;
    text-transform: uppercase;
    letter-spacing: 1.7px;
    color: var(--gold);
    margin-bottom: 9px;
  }
  .caption i {
    flex: 1;
    height: 1px;
    background: var(--hair);
  }
  .caption span,
  .caption button {
    font:
      450 13px var(--font-ui, 'Outfit Variable', 'Outfit Fallback', sans-serif);
    color: var(--muted);
    text-transform: none;
    letter-spacing: 0;
    padding: 0;
    height: 20px;
    gap: 6px;
  }
  .garments {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 6px;
  }
  .garments button,
  .slots button {
    border: 1px solid #c8b38f33;
    background: radial-gradient(ellipse at center, #42393296, #1b1b19);
    border-radius: 6px;
    position: relative;
    height: 61px;
    padding: 0;
  }
  .garments button.worn {
    background: radial-gradient(ellipse at center, #493926, #27221d);
    border-color: #d3ad69ac;
  }
  .garments button:hover,
  .slots button:hover {
    box-shadow: inset 0 0 14px #f4c16d2a;
    border-color: var(--gold);
  }
  .garments i {
    position: absolute;
    right: 4px;
    top: 4px;
    color: #f7d597;
  }
  .detail {
    display: flex;
    align-items: baseline;
    gap: 8px;
    font-size: 14px;
    margin: 9px 0 17px;
  }
  strong {
    font-weight: 550;
  }
  .detail span {
    margin-left: auto;
    color: #c0d996;
    font-size: 13px;
  }
  .loadout small {
    margin: 0;
    font-size: 13px;
    color: var(--muted);
    line-height: 1.3;
  }
  .goods {
    max-height: 183px;
    overflow: auto;
    scrollbar-width: thin;
    display: grid;
    gap: 5px;
  }
  .supply {
    display: flex;
    align-items: center;
    gap: 4px;
    border: 1px solid transparent;
    background: #fff1ce06;
    padding: 3px;
    border-radius: 6px;
  }
  .supply.chosen {
    border-color: #d9af686b;
    background: #dab3750d;
  }
  .select {
    flex: 1;
    min-width: 0;
    gap: 12px;
    justify-content: flex-start;
    padding: 1px 5px;
    text-align: left;
    height: 46px;
    font-size: 15px;
    border-radius: 4px;
  }
  .select span,
  .select small {
    line-height: 1.35;
    display: block;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .wear,
  .drop {
    font-size: 13px;
    color: #f7d699;
    background: #44382a;
    border-radius: 5px;
    height: 36px;
    padding: 0 13px;
  }
  .wear.held {
    background: #e2c285;
    color: #171613;
  }
  .drop {
    color: #d2c19f;
    background: none;
    width: 36px;
    padding: 0;
  }
  .heavy {
    font-size: 13px;
    color: #ffbe87;
    margin-bottom: 8px;
  }
  .bindings {
    margin-top: 17px;
  }
  .slots {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .slots button {
    width: 53px;
    height: 48px;
    color: #918672;
    flex: none;
  }
  .slots button span {
    position: absolute;
    left: 4px;
    top: 2px;
    font-size: 11px;
    color: #e0c598;
  }
  .slots :global(.item-art) {
    width: 32px;
    height: 32px;
    margin-left: 4px;
  }
  .slots small {
    margin-left: 7px;
    max-width: 180px;
  }
  @media (max-width: 720px) {
    .loadout {
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .figure {
      flex-direction: row;
      align-items: center;
    }
    .turntable {
      width: 40%;
      flex: none;
      min-height: 0;
      height: 148px;
    }
    .traits {
      flex: 1;
      padding: 8px 11px 8px 2px;
    }
    .traits > div:not(.caption) {
      font-size: 12px;
      line-height: 1.8;
    }
    .traits .caption {
      display: none;
    }
    .flip {
      width: 27px;
      height: 27px;
      bottom: 1px;
      right: 2px;
    }
    .caption {
      font-size: 12px;
      margin-bottom: 6px;
    }
    .garments button {
      height: 48px;
    }
    .garments :global(.item-art),
    .select :global(.item-art) {
      width: 36px;
      height: 36px;
    }
    .detail {
      margin: 6px 0 9px;
      font-size: 13px;
    }
    .detail small {
      display: none;
    }
    .detail span,
    .loadout small {
      font-size: 12px;
    }
    .bindings {
      margin-top: 10px;
    }
    .select {
      font-size: 14px;
      gap: 6px;
      height: 41px;
      padding: 0 1px;
    }
    .wear {
      padding: 0 9px;
    }
    .slots button {
      width: 41px;
      height: 44px;
    }
    .slots :global(.item-art) {
      width: 27px;
      height: 27px;
      margin-left: 5px;
    }
    .slots small {
      font-size: 11px;
      margin-left: 3px;
    }
  }
</style>
