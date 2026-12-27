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
  knownTipProvider,
  resolveTipProvider,
  type TipProfile,
  type TipReceipt,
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
  target: { recipientPubkey: string; profile: TipProfile; eventCoordinate?: string },
  onChange: (summary: TipSummary) => void,
): () => void {
  const { recipientPubkey, profile, eventCoordinate } = target
  const receipts = new Map<string, TipReceipt>()
  const pending = new Map<string, Event>()
  const controller = new AbortController()
  let loading = false
  let retryAfter = 0

  const accept = (event: Event, provider: string) => {
    const receipt = parseTipReceipt(event, { recipientPubkey, eventCoordinate, expectedProviderPubkey: provider })
    if (!receipt?.paymentHash || receipts.has(receipt.paymentHash)) return false
    receipts.set(receipt.paymentHash, receipt)
    return true
  }
  const emit = () => {
    const sorted = [...receipts.values()].sort((a, b) => b.createdAt - a.createdAt)
    onChange({
      totalSats: sorted.reduce((total, receipt) => total + receipt.amountMillisats, 0) / 1000,
      tipCount: sorted.length,
      receipts: sorted,
    })
  }
  const filter = createTipReceiptFilter({ recipientPubkey, eventCoordinate, limit: 200 }) as Filter
  const sub = subscribePublicNostr(
    [filter],
    {
      onEvent(event) {
        if (controller.signal.aborted) return
        const provider = knownTipProvider(recipientPubkey, profile)
        if (provider) {
          if (accept(event, provider)) emit()
          return
        }
        // Look up only the opened profile or listing, never a URL supplied by a receipt.
        if (Date.now() < retryAfter || pending.size >= 200) return
        pending.set(event.id, event)
        if (loading) return
        loading = true
        void resolveTipProvider(recipientPubkey, profile, { signal: controller.signal }).then((key) => {
          loading = false
          if (controller.signal.aborted) return
          if (key) {
            let changed = false
            for (const queued of pending.values()) if (accept(queued, key)) changed = true
            if (changed) emit()
          } else {
            retryAfter = Date.now() + 60_000
          }
          pending.clear()
        })
      },
    },
    { relays: directoryRelays, includeIndex: false, includeP2P: false },
  )
  return () => {
    controller.abort()
    pending.clear()
    sub.close()
  }
}

export function watchGamesTipReceipt(
  recipientPubkey: string,
  eventCoordinate: string | null,
  invoice: TipInvoiceResult,
  onPaid: () => void,
): () => void {
  if (!invoice.zapRequest || !invoice.providerPubkey || !invoice.paymentHash) return () => {}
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
        if (hashMatches && boltMatches && parsed.amountMillisats === invoice.amountMillisats) {
          done = true
          onPaid()
          queueMicrotask(() => sub.close())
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
