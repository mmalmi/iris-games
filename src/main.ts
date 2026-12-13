import './fonts.css'
import { mount, unmount } from 'svelte'
import { arcade, showLibrary } from './entries'
import type { WorldsSpec } from './worlds-spec'
import type { GameInput, PreparedSandbox } from './game-import'

const target = document.getElementById('app')!
let active: ReturnType<typeof mount>
let generation = 0

// Recover once if a newer deployment replaced hashed dynamic chunks while this tab stayed open.
window.addEventListener('vite:preloadError', (event) => {
  try {
    const key = 'iris-games.chunk-reload'
    const last = Number(sessionStorage.getItem(key) || '0')
    if (Date.now() - last < 15_000) return
    sessionStorage.setItem(key, String(Date.now()))
    event.preventDefault()
    location.reload()
  } catch {
    /* Fall back to inline retry UI. */
  }
})

function openShared() {
  if (arcade()) location.reload()
  else if (!showLibrary()) void openPlayer().catch(() => location.reload())
}

async function openPlayer(input?: GameInput, query?: string) {
  const id = ++generation
  const prepared = input ? await (await import('./game-import')).prepare(input) : undefined
  const start = prepared?.sandbox
    ? await sandboxPlayer(prepared.sandbox)
    : prepared?.pond
      ? await arcadePlayer(prepared.pond)
      : await worldPlayer(prepared?.folder, query, prepared?.collection)
  if (id !== generation || (!input && showLibrary())) return
  window.removeEventListener('hashchange', openShared)
  if (active) await unmount(active)
  const keepHash =
    location.hash.startsWith('#join=') ||
    location.hash.startsWith('#save=') ||
    location.hash.startsWith('#world=')
      ? location.hash
      : ''
  if (query) history.replaceState(null, '', query + keepHash)
  else if (input && location.hash && !keepHash)
    history.replaceState(null, '', location.pathname + location.search)
  active = start()
}

async function arcadePlayer(pond?: { spec: import('./pond/spec').PondSpec; scoreId: string }) {
  const { default: Arcade } = await import('./Arcade.svelte')
  return () => mount(Arcade, { target, props: { pond } })
}

async function sandboxPlayer(bundle: PreparedSandbox) {
  const { default: Sandbox } = await import('./sandbox/Sandbox.svelte')
  return () => mount(Sandbox, { target, props: { bundle } })
}

async function devSandboxPlayer() {
  const res = await fetch('./sandbox/game.json', { credentials: 'omit' })
  if (!res.ok) throw Error('No local wasm-v1 sandbox project served.')
  const manifestBytes = new Uint8Array(await res.arrayBuffer())
  const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes))
  const files = new Map<string, Uint8Array>([['game.json', manifestBytes]])
  const wasmRes = await fetch('./sandbox/game.wasm', { credentials: 'omit' })
  if (!wasmRes.ok) throw Error('Missing game.wasm.')
  files.set('game.wasm', new Uint8Array(await wasmRes.arrayBuffer()))
  if (Array.isArray(manifest.assets)) {
    for (const path of manifest.assets) {
      const aRes = await fetch('./sandbox/' + path, { credentials: 'omit' })
      if (!aRes.ok) throw Error('Missing asset: ' + path)
      files.set(path, new Uint8Array(await aRes.arrayBuffer()))
    }
  }
  const prepared = await (await import('./game-import')).prepare(files)
  if (!prepared.sandbox) throw Error('Invalid sandbox project.')
  return sandboxPlayer(prepared.sandbox)
}

async function worldPlayer(folder?: GameInput, query?: string, collection?: WorldsSpec) {
  const { default: App } = await import('./App.svelte')
  return () => mount(App, { target, props: { folder, query, collection, playLocal: openPlayer } })
}

const mode = arcade()
if (mode === 'sandbox') {
  active = (await devSandboxPlayer())()
} else if (mode) {
  active = (await arcadePlayer())()
} else if (showLibrary()) {
  const { default: Games } = await import('./Games.svelte')
  active = mount(Games, { target, props: { playLocal: openPlayer } })
  window.addEventListener('hashchange', openShared)
  openShared()
} else {
  active = (await worldPlayer())()
}
