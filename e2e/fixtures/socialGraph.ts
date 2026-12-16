import type { Page } from '@playwright/test'
import { SocialGraph } from 'nostr-social-graph'
import { PUBLIC_SOCIAL_ROOT } from '../../src/publisher-trust'

/**
 * Seed the browser's `iris-games-social-graph` IndexedDB snapshot so mock store games
 * signed by ephemeral test keys appear in the public social graph during Store UI tests.
 * Uses `onupgradeneeded` (an atomic versionchange transaction queued before app scripts run)
 * so there is zero race with `publisher-directory.ts` and reloads keep the seeded graph.
 */
export async function seedPublicGraphAuthors(page: Page, authors: readonly string[]): Promise<void> {
  const graph = new SocialGraph(PUBLIC_SOCIAL_ROOT)
  for (const author of authors) {
    if (author && author !== PUBLIC_SOCIAL_ROOT) {
      graph.addFollower(PUBLIC_SOCIAL_ROOT, author)
    }
  }
  const bytes = Array.from(await graph.toBinary())
  await page.addInitScript((raw: number[]) => {
    try {
      const req = indexedDB.open('iris-games-social-graph', 1)
      req.onupgradeneeded = () => {
        const db = req.result
        const store = db.objectStoreNames.contains('snapshots')
          ? req.transaction!.objectStore('snapshots')
          : db.createObjectStore('snapshots')
        store.put(new Uint8Array(raw), 'current')
      }
      req.onsuccess = () => {
        req.result.close()
      }
    } catch {
      /* Ignore opaque origins such as about:blank or sandboxed frames. */
    }
  }, bytes)
}
