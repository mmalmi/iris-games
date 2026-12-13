import { mount, unmount } from 'svelte'
import { arcade, showLibrary } from './entries'
import type { WorldsSpec } from './worlds-spec'
import type { GameInput } from './game-import'

const target = document.getElementById('app')!
let active: ReturnType<typeof mount>
let generation = 0

function openShared() {
  if (arcade()) location.reload()
  else if (!showLibrary()) void openPlayer().catch(() => location.reload())
}

async function openPlayer(input?: GameInput, query?: string) {
  const id = ++generation
  const prepared = input ? await (await import('./game-import')).prepare(input) : undefined
  const start = prepared?.pond
    ? await arcadePlayer(prepared.pond)
    : await worldPlayer(prepared?.folder, query, prepared?.collection)
  if (id !== generation || (!input && showLibrary())) return
  window.removeEventListener('hashchange', openShared)
  if (active) await unmount(active)
  if (query) history.replaceState(null, '', query)
  else if (input && location.hash) history.replaceState(null, '', location.pathname + location.search)
  active = start()
}

async function arcadePlayer(pond?: { spec: import('./pond/spec').PondSpec; scoreId: string }) {
  const { default: Arcade } = await import('./Arcade.svelte')
  return () => mount(Arcade, { target, props: { pond } })
}

async function worldPlayer(folder?: GameInput, query?: string, collection?: WorldsSpec) {
  const { default: App } = await import('./App.svelte')
  return () => mount(App, { target, props: { folder, query, collection, playLocal: openPlayer } })
}

if (arcade()) {
  active = (await arcadePlayer())()
} else if (showLibrary()) {
  const { default: Games } = await import('./Games.svelte')
  active = mount(Games, { target, props: { playLocal: openPlayer } })
  window.addEventListener('hashchange', openShared)
  openShared()
} else {
  active = (await worldPlayer())()
}
