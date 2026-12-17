import { finalizeEvent, generateSecretKey, type Event } from 'nostr-tools/pure'
import type { Filter } from 'nostr-tools/filter'
import { createSharedWalletAppHelper } from '@iris/wallet'
import {
  createExchangeRateClient,
  type ExchangeRateSnapshot,
} from '@iris/svelte-ui/exchangeRates'
import {
  createTipReceiptFilter,
  parseTipReceipt,
  summarizeTipReceipts,
  type TipEventTemplate,
  type TipInvoiceResult,
  type TipSignedEvent,
  type TipSigner,
  type TipSummary,
} from '@iris/svelte-ui/tips'
import { subscribePublicNostr } from './nostr-bus.ts'
import { resolveBrowserPresenceSigner } from './presence.ts'
import { directoryRelays } from './relays.ts'

export const GAME_LISTING_KIND = 32267
export const gamesSharedWallet = createSharedWalletAppHelper()

const rateClient = createExchangeRateClient({ cacheKey: 'iris-games:btc-exchange-rates:v1' })
let cachedRates: ExchangeRateSnapshot | null = null

export function readCachedGamesExchangeRates(): ExchangeRateSnapshot | null {
  const existing = cachedRates ?? rateClient.readCachedRates()
  if (existing) cachedRates = existing
  return existing
}

export async function loadGamesExchangeRates(): Promise<ExchangeRateSnapshot | null> {
  const existing = readCachedGamesExchangeRates()
  if (existing && !existing.stale) {
    return existing
  }
  const fresh = await rateClient.getRates()
  if (fresh) cachedRates = fresh
  return cachedRates ?? existing
}

export function gameTipCoordinate(author: string, packageName: string): string {
  return `${GAME_LISTING_KIND}:${author.toLowerCase()}:${packageName}`
}

export async function signAnonymousTip(draft: TipEventTemplate): Promise<TipSignedEvent> {
  const sk = generateSecretKey()
  const signed = finalizeEvent(
    {
      kind: draft.kind,
      created_at: draft.created_at,
      tags: draft.tags,
      content: draft.content,
    },
    sk,
  )
  return signed as TipSignedEvent
}

export function createGamesTipSigner(viewer: string | null): TipSigner | null {
  if (!viewer) return null
  return async (draft: TipEventTemplate): Promise<TipSignedEvent> => {
    const signer = await resolveBrowserPresenceSigner(viewer)
    if (!signer) {
      throw new Error('Sign in to send a public tip, or switch to Anonymous or Direct.')
    }
    const signed = await signer.signEvent(draft)
    return signed as TipSignedEvent
  }
}

export function watchTipSummary(
  target: { recipientPubkey?: string | null; eventCoordinate?: string | null },
  onChange: (summary: TipSummary) => void,
): { close: () => void; recordLocalTip: (amountSats: number) => void } {
  const events = new Map<string, Event>()
  let optimisticSats = 0
  let optimisticCount = 0
  let closed = false

  const emit = () => {
    if (closed) return
    const base = summarizeTipReceipts(events.values(), {
      recipientPubkey: target.recipientPubkey ?? undefined,
      eventCoordinate: target.eventCoordinate ?? undefined,
    })
    onChange({
      totalSats: base.totalSats + optimisticSats,
      tipCount: base.tipCount + optimisticCount,
      receipts: base.receipts,
    })
  }

  const filter = createTipReceiptFilter({
    recipientPubkey: target.eventCoordinate ? undefined : target.recipientPubkey,
    eventCoordinate: target.eventCoordinate,
    limit: 200,
  }) as Filter

  const sub = subscribePublicNostr(
    [filter],
    {
      onEvent(event) {
        if (closed || events.has(event.id)) return
        const parsed = parseTipReceipt(event, {
          recipientPubkey: target.recipientPubkey ?? undefined,
          eventCoordinate: target.eventCoordinate ?? undefined,
        })
        if (!parsed) return
        events.set(event.id, event)
        if (optimisticSats > 0 && optimisticCount > 0) {
          optimisticSats = Math.max(0, optimisticSats - parsed.amountSats)
          optimisticCount = Math.max(0, optimisticCount - 1)
        }
        emit()
      },
    },
    { relays: directoryRelays, includeIndex: false, includeP2P: false },
  )

  return {
    close() {
      closed = true
      sub.close()
    },
    recordLocalTip(amountSats: number) {
      if (closed || !(amountSats > 0)) return
      optimisticSats += Math.floor(amountSats)
      optimisticCount += 1
      emit()
    },
  }
}

export function watchGamesTipReceipt(
  recipientPubkey: string,
  eventCoordinate: string | null,
  invoice: TipInvoiceResult,
  onPaid: () => void,
): () => void {
  const since = Math.floor(Date.now() / 1000) - 60
  const filter = createTipReceiptFilter({
    recipientPubkey: eventCoordinate ? undefined : recipientPubkey,
    eventCoordinate: eventCoordinate ?? undefined,
    since,
    limit: 20,
  }) as Filter

  let done = false
  const sub = subscribePublicNostr(
    [filter],
    {
      onEvent(event) {
        if (done) return
        const parsed = parseTipReceipt(event, {
          recipientPubkey,
          eventCoordinate: eventCoordinate ?? undefined,
          expectedProviderPubkey: invoice.providerPubkey ?? undefined,
        })
        if (!parsed) return
        const hashMatches = invoice.paymentHash && parsed.paymentHash === invoice.paymentHash
        const boltMatches = parsed.bolt11.toLowerCase() === invoice.invoice.toLowerCase()
        if (hashMatches || boltMatches) {
          done = true
          sub.close()
          onPaid()
        }
      },
    },
    { relays: directoryRelays, includeIndex: false, includeP2P: false, cache: 'network-only' },
  )
  return () => {
    done = true
    sub.close()
  }
}
