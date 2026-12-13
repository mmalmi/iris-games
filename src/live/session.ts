import { generateSecretKey, type Event } from 'nostr-tools/pure'
import { bytesToHex } from '@noble/hashes/utils.js'
import { SimplePool } from 'nostr-tools/pool'
import { naddrEncode } from 'nostr-tools/nip19'
import { createNostrIdentitySignerFromSecretKey } from '@iris/identity/signers'
import { LiveChat, type Signer } from './chat.ts'
import { address, announcement, invite, type Broadcast } from './links.ts'
import { connectVideo, freshPeer } from './transport.ts'
import { startCapture, startPlayback } from './media.ts'

import { relays } from './directory.ts'
const now = () => Math.floor(Date.now() / 1000)

export type Row = ReturnType<LiveChat['rows']>[number]
export type Session = Awaited<ReturnType<typeof startSession>>
type Options = {
  canvas: HTMLCanvasElement
  audio?: MediaStream
  signal: AbortSignal
  watch?: Broadcast
  game?: string
  profile?: string
  publicStream?: boolean
  update(rows: Row[]): void
  viewers(count: number): void
  ready(): void
  ended(message: string): void
  notice(message: string): void
}

// This module is loaded only after Go live or Watch. No game module has
// access to the profile signer, the temporary keys or the relay connections.
export async function startSession(options: Options) {
  const { watch, game, profile, canvas, signal } = options
  signal.throwIfAborted()
  const key = generateSecretKey()
  const signer: Signer = profile
    ? (await import('../accounts.ts')).iris.createEventSigner(profile)
    : createNostrIdentitySignerFromSecretKey(key)
  const me = await signer.getPublicKey()
  const { identity, peer } = await freshPeer()
  const room = watch ?? {
    host: me,
    peer,
    secret: options.publicStream ? undefined : bytesToHex(crypto.getRandomValues(new Uint8Array(32))),
  }
  const link = location.origin + location.pathname + invite(room)
  const chat = new LiveChat(address(room), room.secret)
  const videoChat = room.secret
    ? undefined
    : 'https://video.iris.to/#/live/' +
      naddrEncode({ kind: 30311, pubkey: room.host, identifier: room.peer, relays })
  let sendFrame: Awaited<ReturnType<typeof connectVideo>> | undefined
  let source: Awaited<ReturnType<typeof startCapture>> | undefined
  let sink: Awaited<ReturnType<typeof startPlayback>> | undefined
  const started = now()
  const pool = new SimplePool({ enableReconnect: true })
  const controller = new AbortController()
  let heartbeat: number | undefined
  let last = 0
  let publishing: Promise<void> | undefined
  const publish = async (event: Event) => {
    await Promise.any(pool.publish(relays, event, { maxWait: 5000 }))
  }
  async function advertise(ended: boolean) {
    last = Math.max(last + 1, now())
    const event = await signer.signEvent(announcement(room, game!, location.origin, started, last, ended))
    if (event.pubkey !== room.host || (!ended && controller.signal.aborted)) return
    await publish(event)
  }
  function announce() {
    if (publishing) return
    publishing = advertise(false)
      .catch(() => {
        if (!signal.aborted) options.notice('Could not list the stream. You can still share its link.')
      })
      .finally(() => {
        publishing = undefined
      })
  }
  const receive = (event: Event) => {
    if (!controller.signal.aborted && chat.receive(event)) options.update(chat.rows(me))
  }
  let subscriptions: { close(): void }[] = []
  function close() {
    if (controller.signal.aborted) return
    controller.abort()
    source?.close()
    sink?.close()
    clearInterval(heartbeat)
    // Pool subscription closes are asynchronous. Let them flush CLOSE before
    // destroying their sockets, even if a signer is still finishing a post.
    const cleanup: Promise<unknown>[] = [Promise.allSettled(subscriptions.map((sub) => sub.close()))]
    if (!watch && !room.secret && last) {
      cleanup.push(Promise.resolve(publishing).then(() => advertise(true)))
    }
    void Promise.allSettled(cleanup).then(() => {
      pool.destroy()
      key.fill(0)
    })
  }
  try {
    signal.throwIfAborted()
    signal.addEventListener('abort', close, { once: true })
    if (watch) sink = await startPlayback(canvas, options.ready, options.ended)
    else source = await startCapture(canvas, options.audio, (frame) => sendFrame?.(frame), options.ended)
    if (signal.aborted) {
      source?.close()
      sink?.close()
      signal.throwIfAborted()
    }
    sendFrame = await connectVideo(
      { room, identity, source, sink, count: options.viewers, ended: options.ended },
      controller.signal,
    )
    signal.throwIfAborted()
    subscriptions = chat.filters.map((filter) => pool.subscribe(relays, filter, { onevent: receive }))
    if (!watch && !room.secret) {
      announce()
      heartbeat = window.setInterval(announce, 300000)
    }
  } catch (e) {
    close()
    throw e
  }
  async function submit(draft: Promise<Event>) {
    const event = await draft
    signal.throwIfAborted()
    await publish(event)
    receive(event)
  }
  return {
    link,
    room,
    me,
    videoChat,
    post: (text: string) => submit(chat.post(text, signer)),
    react: (id: string, emoji: string) => submit(chat.react(id, emoji, signer)),
    setMuted: (muted: boolean) => sink?.setMuted(muted),
    setAudio: (audio?: MediaStream) => source?.setAudio(audio),
  }
}
