import { entryRoute } from './site-links'
import './fonts.css'
import { mount } from 'svelte'
import { setHtreeImageLoader } from '@iris/svelte-ui/htreeImage'
import Shell from './Shell.svelte'
import { shouldReloadOnPreloadError } from './player-host'
import { classifyRoute } from './router'

setHtreeImageLoader(async (req) => {
  const { loadHtreePictureBytes } = await import('./hashtree')
  return loadHtreePictureBytes(req)
})

// Recover once if a newer deployment replaced hashed dynamic chunks while browsing the store.
// Never reload mid-game — let in-game lazy panels fall back cleanly without dropping sessions.
window.addEventListener('vite:preloadError', (event) => {
  try {
    if (!shouldReloadOnPreloadError(sessionStorage)) return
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
