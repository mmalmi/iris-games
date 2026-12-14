import {
  closeNotificationsByTag,
  isAppInForeground,
  notifyBackgroundMessage,
} from '../notifications.ts'
import type { ConnectedPeer, NetSessionStatus } from './net.ts'

export type SessionNotifyMode = 'host' | 'client' | 'world'

export interface SessionPeerNotifierOptions {
  gameId: string
  gameTitle: () => string
  resolveName: (pubkey: string) => string | null
  fallbackName: (pubkey: string) => string
  onFocusGame: () => void
  identityWaitMs?: number
  clientGraceMs?: number
  now?: () => number
  notify?: typeof notifyBackgroundMessage
  closeTag?: typeof closeNotificationsByTag
  isForeground?: typeof isAppInForeground
}

export interface SessionPeerNotifier {
  startSession(mode: SessionNotifyMode): void
  markWorldReady(currentCount: number): void
  updatePeers(peers: ConnectedPeer[]): void
  updateWorldPeerCount(count: number, status: NetSessionStatus): void
  notifySessionEvent(body: string): void
  dismissNotifications(): void
  stop(): void
}

export function createSessionPeerNotifier(options: SessionPeerNotifierOptions): SessionPeerNotifier {
  const identityWaitMs = options.identityWaitMs ?? 450
  const clientGraceMs = options.clientGraceMs ?? 1500
  const now = options.now ?? (() => Date.now())
  const notify = options.notify ?? notifyBackgroundMessage
  const closeTag = options.closeTag ?? closeNotificationsByTag
  const isForeground = options.isForeground ?? isAppInForeground

  let activeMode: SessionNotifyMode | null = null
  let sessionGen = 0
  let eventSeq = 0
  let startedAt = 0
  let initialSynced = false
  let worldBaseline: number | null = null

  const knownPeers = new Map<number, ConnectedPeer>()
  const pendingJoins = new Map<number, ReturnType<typeof setTimeout>>()
  const activeTags = new Set<string>()

  function peerTag(peerId: number): string {
    return `iris-games:mp:${options.gameId}:peer:${peerId}`
  }

  function clearPending() {
    for (const timer of pendingJoins.values()) clearTimeout(timer)
    pendingJoins.clear()
  }

  function dismissNotifications() {
    for (const tag of activeTags) closeTag(tag)
    activeTags.clear()
  }

  function labelForPeer(peer: ConnectedPeer | undefined): string | null {
    if (!peer?.pubkey) return null
    return options.resolveName(peer.pubkey) || options.fallbackName(peer.pubkey)
  }

  function emit(kind: 'join' | 'leave' | 'world' | 'session', tag: string, body: string, peerId?: number) {
    if (isForeground()) return
    const id = `mp:${kind}:${sessionGen}:${peerId ?? 's'}:${++eventSeq}`
    const notif = notify({
      id,
      title: options.gameTitle() || 'Iris Games',
      body,
      tag,
      onClick: () => {
        activeTags.delete(tag)
        options.onFocusGame()
      },
    })
    if (notif) activeTags.add(tag)
  }

  function flushPendingJoin(peerId: number, expectedGen: number) {
    const timer = pendingJoins.get(peerId)
    if (timer !== undefined) {
      clearTimeout(timer)
      pendingJoins.delete(peerId)
    }
    if (expectedGen !== sessionGen || !activeMode) return
    const current = knownPeers.get(peerId)
    if (!current) return
    const name = labelForPeer(current)
    emit('join', peerTag(peerId), name ? `${name} joined` : 'A player joined', peerId)
  }

  function startSession(mode: SessionNotifyMode) {
    clearPending()
    dismissNotifications()
    knownPeers.clear()
    sessionGen++
    activeMode = mode
    startedAt = now()
    initialSynced = mode === 'host'
    worldBaseline = null
  }

  function markWorldReady(currentCount: number) {
    if (activeMode !== 'world') return
    worldBaseline = currentCount
  }

  function updatePeers(peers: ConnectedPeer[]) {
    if (activeMode !== 'host' && activeMode !== 'client') return
    const nextMap = new Map<number, ConnectedPeer>()
    for (const p of peers) nextMap.set(p.peerId, { ...p })

    const synced = initialSynced || now() - startedAt >= clientGraceMs
    if (synced) initialSynced = true

    // Departures first.
    for (const [peerId, prev] of [...knownPeers.entries()]) {
      if (nextMap.has(peerId)) continue
      knownPeers.delete(peerId)
      const pending = pendingJoins.get(peerId)
      if (pending !== undefined) {
        clearTimeout(pending)
        pendingJoins.delete(peerId)
        continue
      }
      if (!synced) continue
      const name = labelForPeer(prev)
      emit('leave', peerTag(peerId), name ? `${name} left` : 'A player left', peerId)
    }

    // Arrivals & identity updates.
    for (const [peerId, peer] of nextMap) {
      const prev = knownPeers.get(peerId)
      if (prev) {
        if (peer.pubkey && peer.pubkey !== prev.pubkey) {
          knownPeers.set(peerId, peer)
          if (pendingJoins.has(peerId) && options.resolveName(peer.pubkey)) {
            flushPendingJoin(peerId, sessionGen)
          }
        }
        continue
      }

      knownPeers.set(peerId, peer)
      if (!synced) continue
      if (isForeground()) continue

      const cachedName = peer.pubkey ? options.resolveName(peer.pubkey) : null
      if (cachedName) {
        emit('join', peerTag(peerId), `${cachedName} joined`, peerId)
      } else if (identityWaitMs <= 0) {
        const name = labelForPeer(peer)
        emit('join', peerTag(peerId), name ? `${name} joined` : 'A player joined', peerId)
      } else {
        const gen = sessionGen
        const timer = setTimeout(() => flushPendingJoin(peerId, gen), identityWaitMs)
        pendingJoins.set(peerId, timer)
      }
    }
  }

  function updateWorldPeerCount(count: number, status: NetSessionStatus) {
    if (activeMode !== 'world') return
    if (status === 'connecting') {
      worldBaseline = null
      return
    }
    if (worldBaseline === null) {
      worldBaseline = count
      return
    }
    const diff = count - worldBaseline
    worldBaseline = count
    if (diff === 0 || isForeground()) return
    const abs = Math.abs(diff)
    const body =
      diff > 0
        ? abs === 1
          ? 'A player joined'
          : `${abs} players joined`
        : abs === 1
          ? 'A player left'
          : `${abs} players left`
    emit('world', `iris-games:mp:${options.gameId}:world`, body)
  }

  function notifySessionEvent(body: string) {
    if (!activeMode || !body) return
    emit('session', `iris-games:mp:${options.gameId}:session`, body)
  }

  function stop() {
    clearPending()
    dismissNotifications()
    knownPeers.clear()
    activeMode = null
    worldBaseline = null
    sessionGen++
  }

  return {
    startSession,
    markWorldReady,
    updatePeers,
    updateWorldPeerCount,
    notifySessionEvent,
    dismissNotifications,
    stop,
  }
}
