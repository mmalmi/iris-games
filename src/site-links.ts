export const IRIS_GIT_OWNER = 'npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm'
export const IRIS_GAMES_REPO_URL = `https://git.iris.to/#/${IRIS_GIT_OWNER}/iris-games`
export const IRIS_GAMES_HTREE_REPO = `htree://${IRIS_GIT_OWNER}/iris-games`
export const HAPS_GUIDE = 'https://appstore.iris.to/publish/#browser-games'
export const NATIVE_DESKTOP_APP_URL =
  'https://appstore.iris.to/#/npub1585q0hkkqts2k3xkgq9jqys0zg9y4kc6taxdlsj7kkjhdhpezg6stfe8ag/iris-games'
export const NATIVE_ANDROID_APP_URL = 'https://zapstore.dev/apps/to.iris.games'

export function isPortableOrigin(url: Pick<URL, 'hostname' | 'protocol'>): boolean {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return true
  return url.hostname.endsWith('.iris.localhost') || url.hostname.endsWith('.hashtree.cc')
}

export function usesPathRoutes(url?: Pick<URL, 'hostname' | 'protocol'>): boolean {
  const target = url ?? (typeof location !== 'undefined' ? location : undefined)
  if (!target) return true
  return !isPortableOrigin(target)
}

export function appAssetPath(
  name: string,
  loc?: Pick<URL, 'hostname' | 'pathname'>,
): string {
  const clean = name.replace(/^\.?\//, '')
  const target = loc ?? (typeof location !== 'undefined' ? location : undefined)
  if (target && target.hostname.endsWith('.hashtree.cc')) {
    const match = /^(\/htree\/[^/]+\/[^/]+\/)/.exec(target.pathname)
    if (match) return match[1] + clean
  }
  return '/' + clean
}

export function guideLinks(url: URL) {
  const drive = url.hostname.endsWith('.iris.localhost')
  const hosted = url.hostname.endsWith('.hashtree.cc')
  // Preserve the entry path when the launcher also knows the public web domain.
  const launcher = `https://apps.iris.to/#/${IRIS_GIT_OWNER}`
  const port = url.port ? ':' + url.port : ''
  return {
    hosted,
    create: drive || hosted ? '/create.html' : '/create',
    share: drive ? url.origin + '/create.html' : hosted ? launcher + '/games/create.html?htree=1' : undefined,
    markdown: drive ? url.origin + '/create.md' : hosted ? `htree://${IRIS_GIT_OWNER}/games/create.md` : undefined,
    publish: drive
      ? `${url.protocol}//appstore.${IRIS_GIT_OWNER}.iris.localhost${port}/publish/index.html#browser-games`
      : hosted ? launcher + '/appstore/publish/index.html?htree=1' : HAPS_GUIDE,
  }
}

// The browser launcher loads the entry in an iframe. Its transport parameters
// belong to the launcher, never to a game, an invitation or a shared URL.
export function entryRoute(url: URL) {
  const links = guideLinks(url)
  if (links.hosted && url.pathname.startsWith('/htree/') && /\/(create|index)\.html$/.test(url.pathname)) {
    url.pathname = url.pathname.endsWith('/create.html') ? links.create : '/'
    url.searchParams.delete('htree_c')
    url.searchParams.delete('htree_r')
  } else if (url.pathname === '/create/' || url.pathname === '/create.html') {
    url.pathname = links.create
  }
  return url.pathname + url.search + url.hash
}
