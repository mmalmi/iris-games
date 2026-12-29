import { writable } from 'svelte/store'
import type { GameLinearModelState, GameLinearSummary, RankableGame } from './game-linear.ts'
import {
  clearAllPlaytime,
  clearGamePlaytime,
  hasStoredViewerHistory,
  readGamesSettings,
  readViewerHistory,
  recordGameAction,
  recordGameSearch,
  resetTasteHistory,
  viewerKey,
  writeGamesSettings,
  type FriendRequestPolicy,
  type GameHistoryEntry,
  type GameMeta,
  type GamesSettings,
  type MicMode,
  type PresenceStatus,
} from './playtime.ts'
import type { PublisherRelationship } from './publisher-trust.ts'
import { setPreferredMicDeviceId } from './media-devices.ts'

export interface GamePersonalState {
  viewer: string
  history: Record<string, GameHistoryEntry>
  settings: GamesSettings
  summary: GameLinearSummary
  scores: ReadonlyMap<string, number>
  version: number
}

const EMPTY_SUMMARY: GameLinearSummary = Object.freeze({
  stage: 'insufficient-data',
  playedGames: 0,
  totalPlaySeconds: 0,
  engaged: 0,
  trainMs: 0,
  hasData: false,
})

const EMPTY_SCORES: ReadonlyMap<string, number> = new Map()

type LinearModule = typeof import('./game-linear.ts')

let mod: LinearModule | undefined
let modLoading: Promise<LinearModule> | undefined
let currentViewer = 'guest'
let currentGames: readonly RankableGame[] = []
let currentRelationFor: ((author: string) => PublisherRelationship | null) | undefined
let model: GameLinearModelState | undefined
let scores: ReadonlyMap<string, number> = EMPTY_SCORES
let historyMap: Record<string, GameHistoryEntry> = {}
let settingsState: GamesSettings = readGamesSettings()
let version = 0

function makeState(): GamePersonalState {
  return {
    viewer: currentViewer,
    history: historyMap,
    settings: settingsState,
    summary: settingsState.personalizeForYou ? (model?.summary ?? EMPTY_SUMMARY) : EMPTY_SUMMARY,
    scores: settingsState.personalizeForYou ? scores : EMPTY_SCORES,
    version,
  }
}

export const gamePersonal = writable<GamePersonalState>(makeState())

function emit() {
  version++
  gamePersonal.set(makeState())
}

function loadLinear(): Promise<LinearModule> {
  if (mod) return Promise.resolve(mod)
  modLoading ??= import('./game-linear.ts').then((loaded) => {
    mod = loaded
    return loaded
  })
  return modLoading
}

function recomputeSync(): void {
  settingsState = readGamesSettings()
  const bucket = readViewerHistory(currentViewer)
  historyMap = bucket.games
  if (!settingsState.personalizeForYou || !mod) {
    model = undefined
    scores = EMPTY_SCORES
    emit()
    return
  }
  model = mod.trainGameLinearModel({
    viewer: currentViewer,
    history: bucket,
    games: currentGames,
    relationFor: currentRelationFor,
  })
  scores = mod.scoreGameLinear(model, currentGames, currentRelationFor)
  emit()
}

function ensureLinearIfNeeded(vk: string): void {
  if (!settingsState.personalizeForYou || !hasStoredViewerHistory(vk)) return
  if (mod) {
    recomputeSync()
    return
  }
  void loadLinear()
    .then(() => {
      if (currentViewer !== vk) return
      recomputeSync()
    })
    .catch(() => {})
}

/**
 * Sync local gaming history and lazily train/score the Bayesian Ridge model
 * ONLY when stored history exists and personalization is enabled (zero cold-start cost).
 */
export function syncGamePersonal(
  viewerPubkey: string | null | undefined,
  games: readonly RankableGame[],
  relationFor?: (author: string) => PublisherRelationship | null,
): void {
  const vk = viewerKey(viewerPubkey)
  currentViewer = vk
  currentGames = games
  currentRelationFor = relationFor
  settingsState = readGamesSettings()
  const bucket = readViewerHistory(vk)
  historyMap = bucket.games

  if (!settingsState.personalizeForYou) {
    model = undefined
    scores = EMPTY_SCORES
    emit()
    return
  }

  if (mod) {
    recomputeSync()
    return
  }

  emit()
  ensureLinearIfNeeded(vk)
}

export function noteGameAction(
  viewerPubkey: string | null | undefined,
  meta: GameMeta,
  kind: 'open' | 'save' | 'unsave' | 'invite',
): void {
  const vk = viewerKey(viewerPubkey)
  currentViewer = vk
  recordGameAction(vk, meta, kind)
  settingsState = readGamesSettings()
  historyMap = readViewerHistory(vk).games
  if (mod && settingsState.personalizeForYou) {
    recomputeSync()
    return
  }
  emit()
  ensureLinearIfNeeded(vk)
}

export function noteGameSearch(viewerPubkey: string | null | undefined, query: string): void {
  const vk = viewerKey(viewerPubkey)
  if (!recordGameSearch(vk, query)) return
  currentViewer = vk
  settingsState = readGamesSettings()
  if (mod && settingsState.personalizeForYou) {
    recomputeSync()
    return
  }
  ensureLinearIfNeeded(vk)
}

export function clearPersonalTaste(viewerPubkey: string | null | undefined): void {
  const vk = viewerKey(viewerPubkey)
  currentViewer = vk
  resetTasteHistory(vk)
  recomputeSync()
}

export function setPlaytimeTracking(enabled: boolean): void {
  settingsState = writeGamesSettings({ playtimeTracking: enabled })
  emit()
}

export function setPresenceStatus(presenceStatus: PresenceStatus): void {
  settingsState = writeGamesSettings({ presenceStatus })
  emit()
}

export function setShowPlaying(enabled: boolean): void {
  settingsState = writeGamesSettings({ showPlaying: enabled })
  emit()
}

export function setFriendRequestPolicy(friendRequestPolicy: FriendRequestPolicy): void {
  settingsState = writeGamesSettings({ friendRequestPolicy })
  emit()
}

export function setDesktopNotifications(enabled: boolean): void {
  settingsState = writeGamesSettings({ desktopNotifications: enabled })
  emit()
}

export function setP2PSharing(enabled: boolean): void {
  settingsState = writeGamesSettings({ p2pSharing: enabled })
  emit()
}

export function setVoiceListen(enabled: boolean): void {
  settingsState = writeGamesSettings({ voiceListen: enabled })
  emit()
}

export function setAutoMuteOvermuted(enabled: boolean): void {
  settingsState = writeGamesSettings({ autoMuteOvermuted: enabled })
  emit()
}

export function setVoiceSpeak(enabled: boolean): void {
  settingsState = writeGamesSettings({ voiceSpeak: enabled })
  emit()
}

export function setVoiceCompressor(enabled: boolean): void {
  settingsState = writeGamesSettings({ voiceCompressor: enabled })
  emit()
}

export function setMicMode(mode: MicMode): void {
  settingsState = writeGamesSettings({ micMode: mode })
  emit()
}

export function setMicDeviceId(micDeviceId: string): void {
  settingsState = writeGamesSettings({ micDeviceId })
  void setPreferredMicDeviceId(settingsState.micDeviceId)
  emit()
}

export function setHudChat(hudChat: boolean): void {
  settingsState = writeGamesSettings({ hudChat })
  emit()
}

export function setShowOverlayHint(showOverlayHint: boolean): void {
  settingsState = writeGamesSettings({ showOverlayHint })
  emit()
}

export function setShowActivity(showActivity: boolean): void {
  settingsState = writeGamesSettings({ showActivity })
  emit()
}

export function setMouseSensitivity(value: number): void {
  settingsState = writeGamesSettings({ mouseSensitivity: value })
  emit()
}

export function setPersonalizeForYou(enabled: boolean): void {
  settingsState = writeGamesSettings({ personalizeForYou: enabled })
  if (!enabled) {
    model = undefined
    scores = EMPTY_SCORES
    emit()
    return
  }
  if (mod) {
    recomputeSync()
  } else {
    emit()
    ensureLinearIfNeeded(currentViewer)
  }
}

export function removeGamePlaytime(viewerPubkey: string | null | undefined, gameKey: string): void {
  const vk = viewerKey(viewerPubkey)
  currentViewer = vk
  if (!clearGamePlaytime(vk, gameKey)) return
  recomputeSync()
}

export function clearAllViewerPlaytime(viewerPubkey: string | null | undefined): void {
  const vk = viewerKey(viewerPubkey)
  currentViewer = vk
  if (!clearAllPlaytime(vk)) return
  recomputeSync()
}
