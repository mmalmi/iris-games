import type { PublisherProfile } from '../publisher-trust.ts'

/** Public metadata only. One instance per granted snapshot, no game-selected relays. */
export class NostrProfiles {
  private readonly cancel = new AbortController()
  private readonly seen = new Set<string>()
  private readonly pending = new Set<string>()
  private nextBatch = 0

  private readonly members: Set<string>
  private readonly cached: (key: string) => PublisherProfile | undefined
  private readonly fetch: (keys: string[], signal: AbortSignal) => Promise<void>

  constructor(members: Set<string>, cached: NostrProfiles['cached'], fetch: NostrProfiles['fetch']) {
    this.members = members
    this.cached = cached
    this.fetch = fetch
  }

  close() {
    this.cancel.abort()
  }

  read(keys: string[], now = performance.now()): Uint8Array | undefined {
    if (this.cancel.signal.aborted || keys.some(k => !this.members.has(k))) return
    const missing = [...new Set(keys)].filter(k => !this.seen.has(k) && !this.cached(k))
    // Polling is cheap and never blocks permission/status checks on a slow relay.
    if (missing.length && !this.pending.size && now >= this.nextBatch && this.seen.size < 512) {
      const batch = missing.slice(0, 512 - this.seen.size)
      this.nextBatch = now + 500
      for (const k of batch) {
        this.seen.add(k)
        this.pending.add(k)
      }
      void this.fetch(batch, this.cancel.signal).catch(() => {}).finally(() => this.pending.clear())
    }
    const result = [1, keys.length]
    const encoder = new TextEncoder()
    const bytes = new Uint8Array(48)
    for (const k of keys) {
      const profile = this.cached(k)
      if (!profile && (this.pending.has(k) || (!this.seen.has(k) && this.seen.size < 512))) {
        result.push(255)
        continue
      }
      for (const value of [profile?.display_name, profile?.name]) {
        const { written } = encoder.encodeInto((value ?? '').replace(/[\p{Cc}\p{Cf}]/gu, '').trim(), bytes)
        result.push(written, ...bytes.subarray(0, written))
      }
    }
    return Uint8Array.from(result)
  }
}
