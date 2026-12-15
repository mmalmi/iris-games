import { writable } from 'svelte/store'
import type { MicMode } from './playtime.ts'

export type MediaConsumer = 'stream' | 'voice' | 'call'
export type MediaPermissionState = 'granted' | 'denied' | 'prompt' | 'unsupported'

export interface MediaIndicatorState {
  micActive: boolean
  camActive: boolean
  pttHeld: boolean
  micSources: ReadonlySet<MediaConsumer>
  camSources: ReadonlySet<MediaConsumer>
  /** True when at least one active mic consumer is currently unmuted / transmitting. */
  transmitting: boolean
}

const micOwners = new Map<MediaConsumer, { muted: boolean; onEnded?: () => void }>()
const camOwners = new Set<MediaConsumer>()
let sharedMic: MediaStream | undefined
let pendingMic: Promise<MediaStream> | undefined
let pttHeld = false
let currentMicMode: MicMode = 'ptt'

function makeIndicator(): MediaIndicatorState {
  const micSources = new Set(micOwners.keys())
  const camSources = new Set(camOwners)
  const micActive = micSources.size > 0
  let transmitting = false
  if (micActive) {
    const anyUnmuted = [...micOwners.values()].some((o) => !o.muted)
    transmitting = anyUnmuted && (currentMicMode === 'open' || pttHeld)
  }
  return {
    micActive,
    camActive: camSources.size > 0,
    pttHeld,
    micSources,
    camSources,
    transmitting,
  }
}

const indicatorStore = writable<MediaIndicatorState>(makeIndicator())

export const mediaIndicator = {
  subscribe: indicatorStore.subscribe,
}

function emitIndicator() {
  indicatorStore.set(makeIndicator())
}

export function syncIndicatorMicMode(mode: MicMode) {
  if (currentMicMode === mode) return
  currentMicMode = mode
  emitIndicator()
}

export function setPttHeld(held: boolean) {
  if (pttHeld === held) return
  pttHeld = held
  emitIndicator()
}

export function isPttHeld(): boolean {
  return pttHeld
}

export function isMicTransmitting(mode: MicMode, muted = false): boolean {
  if (muted) return false
  return mode === 'open' || pttHeld
}

export function setMicConsumerMuted(consumer: MediaConsumer, muted: boolean) {
  const entry = micOwners.get(consumer)
  if (!entry || entry.muted === muted) return
  entry.muted = muted
  emitIndicator()
}

export function formatMediaError(error: unknown, kind: 'microphone' | 'camera'): string {
  const label = kind === 'microphone' ? 'microphone' : 'camera'
  const cap = kind === 'microphone' ? 'Microphone' : 'Camera'
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    return `${cap} capture isn’t supported in this browser.`
  }
  const name = error instanceof Error ? error.name : ''
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return `Allow ${label} access in your browser to turn it on.`
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return `No ${label} found on this device.`
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return `${cap} is busy in another app.`
  }
  if (name === 'OverconstrainedError') {
    return `Couldn’t start the ${label} with requested settings.`
  }
  return `Couldn’t access your ${label}.`
}

export async function queryMediaPermission(
  name: 'microphone' | 'camera',
): Promise<MediaPermissionState> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    return 'unsupported'
  }
  try {
    if (!navigator.permissions?.query) return 'prompt'
    const status = await navigator.permissions.query({ name: name as PermissionName })
    if (status.state === 'granted' || status.state === 'denied' || status.state === 'prompt') {
      return status.state
    }
    return 'prompt'
  } catch {
    return 'prompt'
  }
}

function stopStreamTracks(stream: MediaStream | undefined) {
  if (!stream) return
  for (const track of stream.getTracks()) {
    try {
      track.stop()
    } catch {
      /* Ignore already-stopped track errors. */
    }
  }
}

function hasLiveAudioTrack(stream: MediaStream | undefined): stream is MediaStream {
  return Boolean(stream?.getAudioTracks().some((t) => t.readyState === 'live'))
}

function handleSharedMicEnded() {
  if (hasLiveAudioTrack(sharedMic)) return
  sharedMic = undefined
  const listeners = [...micOwners.values()].map((o) => o.onEnded)
  micOwners.clear()
  emitIndicator()
  for (const cb of listeners) {
    try {
      cb?.()
    } catch {
      /* Ignore consumer cleanup errors. */
    }
  }
}

/**
 * Acquire a shared, reference-counted microphone stream for `consumer`.
 * Stops the underlying hardware track immediately when the last consumer releases.
 */
export async function acquireMic(
  consumer: MediaConsumer,
  options?: { muted?: boolean; onEnded?: () => void },
): Promise<MediaStream> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    throw new Error(formatMediaError(undefined, 'microphone'))
  }
  if (hasLiveAudioTrack(sharedMic)) {
    micOwners.set(consumer, { muted: options?.muted ?? false, onEnded: options?.onEnded })
    emitIndicator()
    return sharedMic
  }
  if (!pendingMic) {
    pendingMic = navigator.mediaDevices
      .getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: { ideal: 1 },
          sampleRate: { ideal: 48000 },
        },
        video: false,
      })
      .then((stream) => {
        for (const track of stream.getAudioTracks()) {
          track.addEventListener('ended', handleSharedMicEnded, { once: true })
        }
        sharedMic = stream
        return stream
      })
      .finally(() => {
        pendingMic = undefined
      })
  }
  const stream = await pendingMic
  if (!hasLiveAudioTrack(stream)) {
    throw new Error('Microphone track ended immediately.')
  }
  micOwners.set(consumer, { muted: options?.muted ?? false, onEnded: options?.onEnded })
  emitIndicator()
  return stream
}

export function releaseMic(consumer: MediaConsumer) {
  if (!micOwners.delete(consumer)) return
  if (micOwners.size === 0 && sharedMic) {
    const stream = sharedMic
    sharedMic = undefined
    stopStreamTracks(stream)
  }
  emitIndicator()
}

export function stopAllMic() {
  micOwners.clear()
  const stream = sharedMic
  sharedMic = undefined
  stopStreamTracks(stream)
  emitIndicator()
}

/**
 * Acquire a resolution- and framerate-constrained camera stream optimized for
 * PiP stream overlays (320×240 @ 20 fps) or 1-on-1 FIPS video calls (480×360 @ 20 fps).
 */
export async function acquireCamera(
  consumer: MediaConsumer,
  preset: 'pip' | 'call' = 'pip',
  onEnded?: () => void,
): Promise<{ stream: MediaStream; stop: () => void }> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    throw new Error(formatMediaError(undefined, 'camera'))
  }
  const constraints: MediaTrackConstraints =
    preset === 'pip'
      ? {
          width: { ideal: 320, max: 480 },
          height: { ideal: 240, max: 360 },
          frameRate: { ideal: 20, max: 24 },
          facingMode: 'user',
        }
      : {
          width: { ideal: 480, max: 640 },
          height: { ideal: 360, max: 480 },
          frameRate: { ideal: 20, max: 24 },
          facingMode: 'user',
        }
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: constraints, audio: false })
  } catch (err) {
    // Fallback if a device rejects max/facingMode constraints (e.g. virtual cameras).
    if (err instanceof Error && err.name === 'OverconstrainedError') {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: preset === 'pip' ? 320 : 480 }, frameRate: { ideal: 20 } },
        audio: false,
      })
    } else {
      throw err
    }
  }
  let stopped = false
  camOwners.add(consumer)
  emitIndicator()
  const stop = () => {
    if (stopped) return
    stopped = true
    camOwners.delete(consumer)
    stopStreamTracks(stream)
    emitIndicator()
  }
  for (const track of stream.getVideoTracks()) {
    track.addEventListener(
      'ended',
      () => {
        if (stopped) return
        stopped = true
        camOwners.delete(consumer)
        emitIndicator()
        onEnded?.()
      },
      { once: true },
    )
  }
  return { stream, stop }
}
