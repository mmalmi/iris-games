import { mount, unmount } from 'svelte'
import { arcade, showLibrary } from './entries'

const target = document.getElementById('app')!

if (arcade()) {
  const { default: Arcade } = await import('./Arcade.svelte')
  mount(Arcade, { target })
} else if (showLibrary()) {
  const { default: Games } = await import('./Games.svelte')
  const library = mount(Games, { target, props: { playLocal: openPlayer } })
  let opened = false
  function openShared() {
    if (arcade()) location.reload()
    else if (!showLibrary()) void openPlayer().catch(() => location.reload())
  }
  window.addEventListener('hashchange', openShared)
  openShared()
  async function openPlayer(folder?: File[]) {
    const { default: App } = await import('./App.svelte')
    // Back and forward can both fire while the player bundle downloads.
    if (opened || (!folder && showLibrary())) return
    opened = true
    window.removeEventListener('hashchange', openShared)
    await unmount(library)
    mount(App, { target, props: { folder } })
  }
} else {
  const { default: App } = await import('./App.svelte')
  mount(App, { target })
}
