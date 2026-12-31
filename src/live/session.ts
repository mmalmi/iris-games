import { generateSecretKey, type Event } from 'nostr-tools/pure'
import { bytesToHex } from '@noble/hashes/utils.js'
import { createNostrIdentitySignerFromSecretKey } from '@iris/identity/signers'
import { knownTipProvider, resolveTipProvider } from '@iris/svelte-ui/tips'
import { get } from 'svelte/store'
import { LiveChat, type Signer } from './chat.ts'
import {
  address,
  announcement,
  GAMES_SITE_URL,
  invite,
  isHashtreeBroadcast,
  type Broadcast,
} from './links.ts'
import { connectVideo, freshPeer } from './transport.ts'
import { startCapture, startPlayback } from './media.ts'
import {
  startHashtreeBroadcast,
  startHashtreeWatch,
  type HashtreeBroadcastHandle,
  type HashtreeWatchHandle,
} from './hashtree-stream.ts'
import { publishPublicNostr, subscribePublicNostr } from '../nostr-bus.ts'
import { p2pActivity } from '../p2p-policy.ts'
import { fetchPublisherContext, publisherDirectory } from '../publisher-directory.ts'

import { relays } from './directory.ts'
const now = () => Math.floor(Date.now() / 1000)

export type Row = ReturnType<LiveChat['rows']>[number]
export type Session = Awaited<ReturnType<typeof startSession>>
type Options = {
  canvas: HTMLCanvasElement
  video?: HTMLVideoElement
  audio?: MediaStream
  mic?: MediaStream
  micLive?: boolean
  camera?: MediaStream
  signal: AbortSignal
  watch?: Broadcast
  game?: string
  gameUrl?: string
  profile?: string
  publicStream?: boolean
  saveReplay?: boolean
  update(rows: Row[]): void
  viewers(count: number): void
  ready(): void
  ended(message: string): void
  notice(message: string): void
  onModeChange?(mode: 'live' | 'replay'): void
}

// This module is loaded only after Go live or Watch. No game module has
// access to the profile signer, the temporary keys or the relay connections.
export async function startSession(options: Options) {
  const { watch, game, profile, canvas, video, signal } = options
  signal.throwIfAborted()
  const key = generateSecretKey()
  const signer: Signer = profile
    ? (await import('../accounts.ts')).iris.createEventSigner(profile)
    : createNostrIdentitySignerFromSecretKey(key)
  const me = await signer.getPublicKey()

  const useHashtree = watch ? isHashtreeBroadcast(watch) : Boolean(options.publicStream)
  const fipsIdentity = useHashtree ? undefined : await freshPeer()
  const room: Broadcast = watch ?? (
    useHashtree
      ? { host: me, peer: crypto.randomUUID().toLowerCase() }
      : {
          host: me,
          peer: fipsIdentity!.peer,
          secret: bytesToHex(crypto.getRandomValues(new Uint8Array(32))),
        }
  )

  const link = location.origin + location.pathname + invite(room)
  const streamAddress = address(room)
  const chat = new LiveChat(streamAddress, room.secret)
  const isPublic = !room.secret
  const saveReplay = Boolean(!watch && useHashtree && options.saveReplay)
  const controller = new AbortController()

  let sendFrame: Awaited<ReturnType<typeof connectVideo>> | undefined
  let source: Awaited<ReturnType<typeof startCapture>> | undefined
  let sink: Awaited<ReturnType<typeof startPlayback>> | undefined
  let htreeBroadcast: HashtreeBroadcastHandle | undefined
  let htreeWatch: HashtreeWatchHandle | undefined

  const started = now()
  let heartbeat: number | undefined
  let last = 0
  let publishing: Promise<void> | undefined

  const publish = async (event: Event) => {
    const res = await publishPublicNostr(event, { relays, includeP2P: isPublic })
    if (!res.accepted) throw Error('Could not publish stream event.')
  }

  async function advertiseLegacy(ended: boolean) {
    last = Math.max(last + 1, now())
    const event = await signer.signEvent(announcement(room, game!, GAMES_SITE_URL, started, last, ended))
    if (event.pubkey !== room.host || (!ended && controller.signal.aborted)) return
    await publish(event)
  }

  function announceLegacy() {
    if (publishing) return
    publishing = advertiseLegacy(false)
      .catch(() => {
        if (!signal.aborted) options.notice('Could not list the stream. You can still share its link.')
      })
      .finally(() => {
        publishing = undefined
      })
  }

  let retryProviderAfter = 0
  let providerLookup: Promise<string | null> | null = null
  const queuedTips: Event[] = []
  function resolveAuthorizedProvider(): Promise<string | null> {
    if (providerLookup) return providerLookup
    providerLookup = (async () => {
      try {
        let hostProfile = get(publisherDirectory).profiles.get(room.host) ?? null
        if (!hostProfile) {
          await fetchPublisherContext([room.host], controller.signal).catch(() => {})
          hostProfile = get(publisherDirectory).profiles.get(room.host) ?? null
        }
        if (!hostProfile || controller.signal.aborted) return null
        return await resolveTipProvider(room.host, hostProfile, { signal: controller.signal })
      } catch {
        return null
      }
    })().then((provider) => {
      providerLookup = null
      const current = get(publisherDirectory).profiles.get(room.host) ?? null
      if (!current || provider !== knownTipProvider(room.host, current)) provider = null
      if (!provider) retryProviderAfter = Date.now() + 60_000
      if (provider && !controller.signal.aborted && queuedTips.length) {
        let changed = false
        for (const pending of queuedTips.splice(0)) {
          if (chat.receiveTip(pending, provider)) changed = true
        }
        if (changed) options.update(chat.rows(me))
      } else {
        queuedTips.length = 0
      }
      return provider
    })
    return providerLookup
  }

  const receive = (event: Event) => {
    if (controller.signal.aborted) return
    if (isPublic && event.kind === 9735) {
      const profile = get(publisherDirectory).profiles.get(room.host) ?? null
      const authorizedProvider = knownTipProvider(room.host, profile)
      if (!authorizedProvider && Date.now() >= retryProviderAfter) {
        if (queuedTips.length < 40) queuedTips.push(event)
        void resolveAuthorizedProvider()
      } else if (authorizedProvider && chat.receiveTip(event, authorizedProvider)) {
        options.update(chat.rows(me))
      }
      return
    }
    if (chat.receive(event)) options.update(chat.rows(me))
  }

  let subscriptions: { close(): void }[] = []
  p2pActivity.setStreamActive(true)

  function close() {
    if (controller.signal.aborted) return
    controller.abort()
    p2pActivity.setStreamActive(false)
    source?.close()
    sink?.close()
    htreeWatch?.close()
    clearInterval(heartbeat)
    for (const sub of subscriptions) sub.close()
    subscriptions = []
    const cleanup: Promise<unknown>[] = []
    if (htreeBroadcast) {
      cleanup.push(htreeBroadcast.stop())
    } else if (!watch && isPublic && last) {
      cleanup.push(Promise.resolve(publishing).then(() => advertiseLegacy(true)))
    }
    void Promise.allSettled(cleanup).then(() => {
      key.fill(0)
    })
  }

  try {
    signal.throwIfAborted()
    signal.addEventListener('abort', close, { once: true })

    if (useHashtree) {
      if (watch) {
        if (!video) throw Error('Video element unavailable for playback.')
        const startedWatch = await startHashtreeWatch({
          room,
          video,
          relays,
          signal: controller.signal,
          ready: options.ready,
          ended: options.ended,
          notice: options.notice,
          onModeChange: options.onModeChange,
        })
        if (controller.signal.aborted) {
          startedWatch.close()
          signal.throwIfAborted()
        }
        htreeWatch = startedWatch
      } else {
        const startedBroadcast = await startHashtreeBroadcast({
          room,
          game: game!,
          gameUrl: options.gameUrl,
          signer,
          canvas,
          audio: options.audio,
          mic: options.mic,
          micLive: options.micLive,
          camera: options.camera,
          saveReplay,
          relays,
          signal: controller.signal,
          notice: options.notice,
          ended: options.ended,
        })
        if (controller.signal.aborted) {
          void startedBroadcast.stop()
          signal.throwIfAborted()
        }
        htreeBroadcast = startedBroadcast
      }
      signal.throwIfAborted()
      subscriptions = [
        subscribePublicNostr(
          chat.filters,
          { onEvent: receive },
          { relays, includeIndex: false, includeP2P: true },
        ),
      ]
    } else {
      if (watch) sink = await startPlayback(canvas, options.ready, options.ended)
      else
        source = await startCapture(
          canvas,
          options.audio,
          (frame) => sendFrame?.(frame),
          options.ended,
          { mic: options.mic, micLive: options.micLive, camera: options.camera },
        )
      if (signal.aborted) {
        source?.close()
        sink?.close()
        signal.throwIfAborted()
      }
      sendFrame = await connectVideo(
        {
          room,
          identity: fipsIdentity!.identity,
          source,
          sink,
          count: options.viewers,
          ended: options.ended,
        },
        controller.signal,
      )
      signal.throwIfAborted()
      subscriptions = [
        subscribePublicNostr(
          chat.filters,
          { onEvent: receive },
          { relays, includeIndex: false, includeP2P: isPublic },
        ),
      ]
      if (!watch && isPublic) {
        announceLegacy()
        heartbeat = window.setInterval(announceLegacy, 300000)
      }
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
    address: streamAddress,
    relays,
    isPublic,
    mode: (useHashtree ? 'hashtree' : 'p2p') as 'hashtree' | 'p2p',
    saveReplay,
    post: (text: string) => submit(chat.post(text, signer)),
    react: (id: string, emoji: string) => submit(chat.react(id, emoji, signer)),
    setMuted: (muted: boolean) => {
      sink?.setMuted(muted)
      htreeWatch?.setMuted(muted)
    },
    setAudio: (audio?: MediaStream) => {
      source?.setAudio(audio)
      htreeBroadcast?.setAudio(audio)
    },
    setMic: (mic?: MediaStream, live?: boolean) => {
      source?.setMic(mic, live)
      htreeBroadcast?.setMic(mic, live)
    },
    setMicLive: (live: boolean) => {
      source?.setMicLive(live)
      htreeBroadcast?.setMicLive(live)
    },
    setCamera: (camera?: MediaStream) => {
      source?.setCamera(camera)
      htreeBroadcast?.setCamera(camera)
    },
  }
}
