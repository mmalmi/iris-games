import { once } from 'node:events'
import type { BrowserContext, WebSocketRoute } from '@playwright/test'
import type { Event } from 'nostr-tools/pure'
import { WebSocket } from 'ws'
import type { PublishedWasmGame } from '../../tests/wasm-fixture'

async function bridgeFipsSeed(socket: WebSocketRoute, seedUrl: string) {
  const local = new WebSocket(seedUrl, { perMessageDeflate: false })
  local.on('error', () => void socket.close())
  local.on('close', () => void socket.close())
  local.on('message', (data) =>
    socket.send(Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)),
  )
  socket.onMessage((data) => {
    if (local.readyState === WebSocket.OPEN) local.send(data)
  })
  socket.onClose(() => local.terminate())
  await once(local, 'open')
}

export function createInMemoryRelay(initialEvents: Event[] = []) {
  const stored: Event[] = [...initialEvents]
  const observed: Event[] = []
  const subs = new Map<WebSocketRoute, Map<string, Record<string, unknown>>>()

  const matches = (ev: Event, filter: Record<string, unknown>) => {
    const kinds = filter.kinds as number[] | undefined
    if (kinds && !kinds.includes(ev.kind)) return false
    const authors = filter.authors as string[] | undefined
    if (authors && !authors.includes(ev.pubkey)) return false
    const pTags = filter['#p'] as string[] | undefined
    if (pTags && !ev.tags.some((t) => t[0] === 'p' && pTags.includes(t[1]))) return false
    const dTags = filter['#d'] as string[] | undefined
    if (dTags && !ev.tags.some((t) => t[0] === 'd' && dTags.includes(t[1]))) return false
    return true
  }

  return {
    observed,
    attach(ws: WebSocketRoute) {
      const sockSubs = new Map<string, Record<string, unknown>>()
      subs.set(ws, sockSubs)
      ws.onClose(() => subs.delete(ws))
      ws.onMessage((raw) => {
        const frame = JSON.parse(String(raw))
        if (frame[0] === 'REQ') {
          const [, id, ...filters] = frame as [string, string, ...Record<string, unknown>[]]
          const filter = filters[0] ?? {}
          sockSubs.set(id, filter)
          for (const ev of stored) {
            if (filters.some((f) => matches(ev, f))) {
              ws.send(JSON.stringify(['EVENT', id, ev]))
            }
          }
          ws.send(JSON.stringify(['EOSE', id]))
        } else if (frame[0] === 'CLOSE') {
          sockSubs.delete(frame[1])
        } else if (frame[0] === 'EVENT') {
          const ev = frame[1] as Event
          observed.push(ev)
          if (ev.kind < 20000 || ev.kind >= 30000) stored.push(ev)
          ws.send(JSON.stringify(['OK', ev.id, true, '']))
          for (const [otherWs, otherSubs] of subs) {
            for (const [subId, filter] of otherSubs) {
              if (matches(ev, filter)) {
                try {
                  otherWs.send(JSON.stringify(['EVENT', subId, ev]))
                } catch {
                  /* ignore closed peer socket */
                }
              }
            }
          }
        }
      })
    },
  }
}

export async function wireGameContext(
  ctx: BrowserContext,
  game: PublishedWasmGame,
  seedUrl: string,
  relay: ReturnType<typeof createInMemoryRelay>,
) {
  await ctx.route(/^https:\/\/cdn\.iris\.to\//, async (r) => {
    const hex = r.request().url().match(/^https:\/\/cdn\.iris\.to\/([a-f0-9]{64})\.bin$/)?.[1]
    const bytes = hex ? await game.getBlock(hex) : null
    if (!bytes) return r.abort()
    return r.fulfill({ body: Buffer.from(bytes), headers: { 'access-control-allow-origin': '*' } })
  })
  await ctx.routeWebSocket('**/*', (ws) => {
    const url = new URL(ws.url()).href
    if (url === 'wss://fips1.iris.to/fips') return void bridgeFipsSeed(ws, seedUrl)
    if (new URL(url).pathname === '/fips') return void ws.close()
    relay.attach(ws)
  })
}
