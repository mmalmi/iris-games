import { mount, unmount } from 'svelte'
import { player, showLibrary } from './entries'

const target = document.getElementById('app')!

function openShared() {
  const hash = location.hash
  if (!hash.startsWith('#game=') && !hash.startsWith('#nhash1')) return false
  location.replace(player + hash)
  return true
}

if (showLibrary) {
  if (!openShared()) {
    window.addEventListener('hashchange', openShared)
    const { default: Games } = await import('./Games.svelte')
    const library = mount(Games, { target, props: { playLocal } })
    async function playLocal(folder: File[]) {
      const { default: App } = await import('./App.svelte')
      window.removeEventListener('hashchange', openShared)
      await unmount(library)
      mount(App, { target, props: { folder } })
    }
  }
} else {
  const { default: App } = await import('./App.svelte')
  mount(App, { target })
}
