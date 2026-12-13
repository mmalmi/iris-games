import { writable } from 'svelte/store'
import type { GameLinearModelState, GameLinearSummary, RankableGame } from './game-linear.ts'
import {
  hasStoredViewerHistory,
  readViewerHistory,
  recordGameAction,
  recordGameSearch,
  resetTasteHistory,
  viewerKey,
  type GameHistoryEntry,
  type GameMeta,
} from './playtime.ts'
import type { PublisherRelationship } from './publisher-trust.ts'

export interface GamePersonalState {
  viewer: string
  history: Record<string, GameHistoryEntry>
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
let version = 0

function makeState(): GamePersonalState {
  return {
    viewer: currentViewer,
    history: historyMap,
    summary: model?.summary ?? EMPTY_SUMMARY,
    scores,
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
  const bucket = readViewerHistory(currentViewer)
  historyMap = bucket.games
  if (!mod) {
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

/**
 * Sync local gaming history and lazily train/score the Bayesian Ridge model
 * ONLY when stored history exists (zero cold-start cost for fresh visitors).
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
  const bucket = readViewerHistory(vk)
  historyMap = bucket.games

  if (mod) {
    recomputeSync()
    return
  }

  emit()
  if (!hasStoredViewerHistory(vk)) return
  void loadLinear()
    .then(() => {
      if (currentViewer !== vk) return
      recomputeSync()
    })
    .catch(() => {})
}

export function noteGameAction(
  viewerPubkey: string | null | undefined,
  meta: GameMeta,
  kind: 'open' | 'save' | 'unsave' | 'invite',
): void {
  const vk = viewerKey(viewerPubkey)
  currentViewer = vk
  recordGameAction(vk, meta, kind)
  if (mod) {
    recomputeSync()
    return
  }
  historyMap = readViewerHistory(vk).games
  emit()
  if (!hasStoredViewerHistory(vk)) return
  void loadLinear()
    .then(() => {
      if (currentViewer !== vk) return
      recomputeSync()
    })
    .catch(() => {})
}

export function noteGameSearch(viewerPubkey: string | null | undefined, query: string): void {
  const vk = viewerKey(viewerPubkey)
  if (!recordGameSearch(vk, query)) return
  currentViewer = vk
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

export function clearPersonalTaste(viewerPubkey: string | null | undefined): void {
  const vk = viewerKey(viewerPubkey)
  currentViewer = vk
  resetTasteHistory(vk)
  recomputeSync()
}
