import type { PublisherProfile } from '../publisher-trust.ts'

const encoder = new TextEncoder()

function cleanField(value?: string): string {
  if (!value) return ''
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i)
    if (c < 32 || c >= 127) return value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim()
  }
  return value.trim()
}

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
    const out = new Uint8Array(2 + keys.length * 98)
    out[0] = 1
    out[1] = keys.length
    let pos = 2
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!
      const profile = this.cached(k)
      if (!profile && (this.pending.has(k) || (!this.seen.has(k) && this.seen.size < 512))) {
        out[pos++] = 255
        continue
      }
      const d = cleanField(profile?.display_name)
      const dw = d ? encoder.encodeInto(d, out.subarray(pos + 1, pos + 49)).written : 0
      out[pos++] = dw
      pos += dw
      const n = cleanField(profile?.name)
      const nw = n ? encoder.encodeInto(n, out.subarray(pos + 1, pos + 49)).written : 0
      out[pos++] = nw
      pos += nw
    }
    return out.subarray(0, pos)
  }
}
