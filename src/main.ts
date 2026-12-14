import { entryRoute } from './site-links'
import './fonts.css'
import { mount } from 'svelte'
import Shell from './Shell.svelte'
import { classifyRoute } from './router'
import { previousPin } from './shelf'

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

const entry = entryRoute(new URL(location.href))
if (entry !== location.pathname + location.search + location.hash) {
  history.replaceState(history.state, '', entry)
}
if (!location.hash) {
  const pin = previousPin(location.search)
  if (pin !== location.search) history.replaceState(history.state, '', pin)
}

const initialRoute = classifyRoute(location)
const [initialStore, initialSubView] =
  initialRoute.kind === 'library'
    ? await Promise.all([
        import('./Games.svelte').then((m) => m.default),
        initialRoute.view === 'create'
          ? import('./CreateGame.svelte').then((m) => ({ view: 'create' as const, component: m.default }))
          : initialRoute.view === 'settings'
            ? import('./Settings.svelte').then((m) => ({ view: 'settings' as const, component: m.default }))
            : initialRoute.view === 'listing'
              ? import('./GameListing.svelte').then((m) => ({ view: 'listing' as const, component: m.default }))
              : initialRoute.view === 'profile'
                ? import('./ProfilePage.svelte').then((m) => ({ view: 'profile' as const, component: m.default }))
                : Promise.resolve(null),
      ])
    : [null, null]

const target = document.getElementById('app')!
target.replaceChildren()
mount(Shell, { target, props: { initialStore, initialSubView } })
