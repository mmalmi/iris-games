// Wire format shared with Iris Video's liveChat.ts and linkStreamChat.ts (MIT).
// https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-video
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import type { Filter } from 'nostr-tools/filter'
import { v2 as nip44 } from 'nostr-tools/nip44'
import { createWrap } from 'nostr-tools/nip59'
import { getEventHash, getPublicKey, verifyEvent, type Event, type EventTemplate } from 'nostr-tools/pure'
import { parseTipReceipt } from '@iris/svelte-ui/tips'

export type Signer = {
  getPublicKey(): string | Promise<string>
  signEvent(draft: EventTemplate): Event | Promise<Event>
  nip44Encrypt?(recipient: string, text: string): string | Promise<string>
}

type Rumor = Omit<Event, 'sig'>
type Room = { secret: Uint8Array; recipient: string }
type Votes = { senders: Map<string, number>; counts: number[] }
type Message = { id: string; pubkey: string; created_at: number; text: string; votes: Votes }
type TipItem = {
  id: string
  pubkey: string
  created_at: number
  text: string
  amountSats: number
  anonymous: boolean
  paymentHash: string | null
}
const choices = ['❤️', '😂', '👏', '😮']
const history = 40
const reactors = 1000
const maxText = 2000
const maxCipher = 48 * 1024
const maxTipTagBytes = 32 * 1024
const now = () => Math.floor(Date.now() / 1000)
const hex = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)

function linkRoom(address: string, key: string): Room {
  if (typeof key !== 'string' || !/^(?:[a-f0-9]{2}){32,33}$/i.test(key))
    throw new Error('Invalid stream link.')
  const secret = hkdf(
    sha256,
    hexToBytes(key),
    utf8ToBytes('iris-video/link-chat/v1'),
    utf8ToBytes(address),
    32,
  )
  return { secret, recipient: getPublicKey(secret) }
}

function bounded(e: Rumor, limit: number) {
  return (
    hex(e?.id) &&
    hex(e.pubkey) &&
    Number.isSafeInteger(e.created_at) &&
    e.created_at >= 0 &&
    e.created_at <= now() + 300 &&
    typeof e.content === 'string' &&
    e.content.length <= limit &&
    Array.isArray(e.tags) &&
    e.tags.length <= 16 &&
    e.tags.every(
      (t) => Array.isArray(t) && t.length <= 6 && t.every((s) => typeof s === 'string' && s.length <= 512),
    )
  )
}

// nostr-tools caches successful verification on a symbol, even on a mutated
// object. Rebuild only the wire fields for both relay and local events.
function checked(e: Event, limit: number): Event | undefined {
  if (!bounded(e, limit) || typeof e.sig !== 'string' || !/^[0-9a-f]{128}$/.test(e.sig)) return
  const { kind, id, sig, pubkey, content, created_at, tags } = e
  const clean = { kind, id, sig, pubkey, content, created_at, tags: tags.map((t) => t.slice()) }
  if (verifyEvent(clean)) return clean
}

function decrypt(room: Room, pubkey: string, content: string): string {
  if (typeof content !== 'string' || content.length > maxCipher) throw new Error('Invalid encrypted message.')
  return nip44.decrypt(content, nip44.utils.getConversationKey(room.secret, pubkey))
}

function open(room: Room, wire: Event): Rumor | undefined {
  if (
    wire.kind !== 1059 ||
    !bounded(wire, maxCipher) ||
    !wire.tags.some((t) => t[0] === 'p' && t[1] === room.recipient)
  )
    return
  const wrap = checked(wire, maxCipher)
  if (!wrap) return
  const seal = checked(JSON.parse(decrypt(room, wrap.pubkey, wrap.content)), maxCipher)
  if (seal?.kind !== 13 || seal.tags.length) return
  const rumor: Rumor = JSON.parse(decrypt(room, seal.pubkey, seal.content))
  if (bounded(rumor, maxText) && rumor.pubkey === seal.pubkey && rumor.id === getEventHash(rumor))
    return rumor
}

function checkedTipReceipt(e: Event): Event | undefined {
  if (
    !e ||
    e.kind !== 9735 ||
    !hex(e.id) ||
    !hex(e.pubkey) ||
    typeof e.sig !== 'string' ||
    !/^[0-9a-f]{128}$/.test(e.sig) ||
    !Number.isSafeInteger(e.created_at) ||
    e.created_at < 0 ||
    e.created_at > now() + 300 ||
    typeof e.content !== 'string' ||
    e.content.length > maxText ||
    !Array.isArray(e.tags) ||
    e.tags.length > 64 ||
    !e.tags.every(
      (t) => Array.isArray(t) && t.length <= 16 && t.every((s) => typeof s === 'string' && s.length <= maxTipTagBytes),
    )
  ) {
    return
  }
  const { kind, id, sig, pubkey, content, created_at, tags } = e
  const clean: Event = { kind, id, sig, pubkey, content, created_at, tags: tags.map((t) => t.slice()) }
  if (verifyEvent(clean)) return clean
}

function votes(): Votes {
  return { senders: new Map(), counts: choices.map(() => 0) }
}

export class LiveChat {
  readonly filters: Filter[]
  private readonly address: string
  private readonly host: string
  readonly #room?: Room
  private readonly messages: Message[] = []
  private readonly tips: TipItem[] = []
  private readonly pending = new Map<string, Votes>()
  private readonly seen = new Set<string>()

  constructor(address: string, linkSecretHex?: string) {
    if (
      typeof address !== 'string' ||
      address.length > 512 ||
      !/^30311:[a-f0-9]{64}:[^\u0000-\u001f]+$/.test(address)
    )
      throw new Error('Invalid stream address.')
    this.address = address
    this.host = address.split(':')[1]
    if (linkSecretHex !== undefined) this.#room = linkRoom(address, linkSecretHex)
    this.filters = this.#room
      ? [{ kinds: [1059], '#p': [this.#room.recipient], limit: 2 * history }]
      : [1311, 7, 9735].map((kind) => ({ kinds: [kind], '#a': [address], limit: history }))
  }

  async post(text: string, signer: Signer): Promise<Event> {
    if (typeof text !== 'string' || text.length > maxText || !text.trim())
      throw new Error('Enter a message up to 2,000 characters.')
    return this.send(
      { kind: 1311, tags: [['a', this.address]], content: text.trim(), created_at: now() },
      signer,
    )
  }

  async react(id: string, emoji: string, signer: Signer): Promise<Event> {
    const target = this.messages.find((m) => m.id === id)
    if (!target || !choices.includes(emoji)) throw new Error('Invalid chat reaction.')
    const tags = [
      ['a', this.address],
      ['e', id],
      ['p', target.pubkey],
      ['k', '1311'],
    ]
    return this.send(
      { kind: 7, tags, content: emoji === choices[0] ? '+' : emoji, created_at: now() },
      signer,
    )
  }

  private async send(draft: EventTemplate, signer: Signer): Promise<Event> {
    const pubkey = await signer.getPublicKey()
    if (!hex(pubkey)) throw new Error('Invalid chat identity.')
    const room = this.#room
    if (room) {
      if (!signer.nip44Encrypt) throw new Error('Your signer needs NIP-44 encryption for this chat.')
      const message = { ...draft, pubkey }
      const plain = JSON.stringify({ ...message, id: getEventHash(message) })
      const content = await signer.nip44Encrypt(room.recipient, plain)
      // Check the signer encrypted for this room before requesting a seal.
      if (decrypt(room, pubkey, content) !== plain) throw new Error('Chat encryption failed.')
      draft = {
        kind: 13,
        tags: [],
        content,
        created_at: draft.created_at - Math.floor(Math.random() * 172800),
      }
    }
    const expected = getEventHash({ ...draft, pubkey })
    const signed = checked(await signer.signEvent(draft), room ? maxCipher : maxText)
    if (!signed || signed.id !== expected) throw new Error('Chat signer changed.')
    return room ? createWrap(signed, room.recipient) : signed
  }

  // Returns true only for visible changes. A reaction received early becomes
  // visible together with its message, even if the two arrive via different relays.
  receive(e: Event): boolean {
    let entry: Rumor | undefined
    try {
      if (this.seen.has(e.id) || (!this.#room && e.kind !== 1311 && e.kind !== 7)) return false
      entry = this.#room ? open(this.#room, e) : checked(e, maxText)
    } catch {
      return false
    }
    if (!entry || !entry.tags.some((t) => t[0] === 'a' && t[1] === this.address)) return false
    // Cache only authenticated IDs so an invalid copy cannot suppress the
    // real event. Avoid decrypting the same envelope once per relay.
    if (this.seen.size >= 4 * history) this.seen.delete(this.seen.values().next().value!)
    this.seen.add(e.id)
    if (entry.kind === 7) return this.addReaction(entry)
    const { id, created_at, pubkey, content } = entry
    if (entry.kind !== 1311 || !content.trim() || this.messages.some((m) => m.id === id)) return false
    this.messages.push({ id, created_at, pubkey, text: content, votes: this.pending.get(id) ?? votes() })
    this.pending.delete(id)
    this.messages.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
    if (this.messages.length > history) return this.messages.shift()?.id !== id
    return true
  }

  receiveTip(e: Event, expectedProviderPubkey: string): boolean {
    if (this.#room || !hex(expectedProviderPubkey) || !e || this.seen.has(e.id)) return false
    const clean = checkedTipReceipt(e)
    if (!clean) return false
    const parsed = parseTipReceipt(clean, {
      recipientPubkey: this.host,
      eventCoordinate: this.address,
      expectedProviderPubkey,
    })
    if (!parsed) return false
    const descriptionTag = clean.tags.find((t) => t[0] === 'description')?.[1]
    if (!descriptionTag) return false
    try {
      const req = JSON.parse(descriptionTag) as Event
      if (!req || req.kind !== 9734 || !verifyEvent(req)) return false
    } catch {
      return false
    }
    if (this.seen.size >= 4 * history) this.seen.delete(this.seen.values().next().value!)
    this.seen.add(clean.id)
    if (
      this.tips.some(
        (existing) =>
          existing.id === parsed.id ||
          (parsed.paymentHash && existing.paymentHash === parsed.paymentHash),
      )
    ) {
      return false
    }
    this.tips.push({
      id: 'tip:' + parsed.id,
      pubkey: parsed.anonymous ? '' : (parsed.senderPubkey ?? ''),
      created_at: parsed.createdAt,
      text: parsed.comment.slice(0, maxText),
      amountSats: parsed.amountSats,
      anonymous: parsed.anonymous,
      paymentHash: parsed.paymentHash,
    })
    this.tips.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
    if (this.tips.length > history) return this.tips.shift()?.id !== 'tip:' + parsed.id
    return true
  }

  private addReaction({ tags, content, pubkey }: Rumor) {
    const id = tags.filter((t) => t[0] === 'e').at(-1)?.[1]
    const choice = ['', '+', '❤'].includes(content) ? 0 : choices.indexOf(content)
    if (!hex(id) || choice < 0) return false
    const target = this.messages.find((m) => m.id === id)
    let tally = target?.votes ?? this.pending.get(id)
    if (!tally) {
      // Relay history can arrive in either order. Never let unrelated early
      // reactions evict counts for a visible message.
      if (this.pending.size >= history) this.pending.delete(this.pending.keys().next().value!)
      tally = votes()
      this.pending.set(id, tally)
    }
    const mask = tally.senders.get(pubkey) ?? 0
    const bit = 1 << choice
    if (mask & bit || (!mask && tally.senders.size >= reactors)) return false
    tally.senders.set(pubkey, mask | bit)
    tally.counts[choice]++
    return !!target
  }

  rows(viewerPubkey: string) {
    const combined = [
      ...this.messages.map(({ id, pubkey, created_at, text, votes }) => ({
        id,
        pubkey,
        created_at,
        text,
        reactions: choices.map((emoji, i) => ({
          emoji,
          count: votes.counts[i],
          mine: !!((votes.senders.get(viewerPubkey) ?? 0) & (1 << i)),
        })),
        tip: undefined as { amountSats: number; anonymous: boolean } | undefined,
      })),
      ...this.tips.map(({ id, pubkey, created_at, text, amountSats, anonymous }) => ({
        id,
        pubkey,
        created_at,
        text,
        reactions: [] as { emoji: string; count: number; mine: boolean }[],
        tip: { amountSats, anonymous },
      })),
    ]
    combined.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
    return combined
  }
}
