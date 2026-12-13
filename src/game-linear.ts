/**
 * Resource-optimized local Non-Negative Bayesian Ridge personalization model
 * for Iris Games' `For you` feed, trained strictly on-device from the player's
 * gaming history (active playtime, play sessions, saves, invites, opens, and
 * explicit searches).
 *
 * Pure TypeScript with zero DOM or Svelte dependencies. Uses flat Float64Array
 * normal equations, WeakMap-cached game feature extraction, leave-one-game-out
 * causal training + anti-echo scoring, and zero-allocation candidate scoring.
 */
import type { GameHistoryEntry, ViewerHistoryBucket } from './playtime.ts'
import type { PublisherRelationship } from './publisher-trust.ts'

export type GameLinearStage = 'insufficient-data' | 'prior' | 'personalized'

export const GAME_LINEAR_VERSION = 1
export const GAME_LINEAR_FEATURE_NAMES = [
  'publisherPlaytime',
  'publisherSessions',
  'publisherEngRate',
  'genreAffinity',
  'modeAffinity',
  'keywordAffinity',
  'searchAffinity',
  'socialTrust',
] as const
export const GAME_LINEAR_FEATURE_COUNT = GAME_LINEAR_FEATURE_NAMES.length

export const MIN_WEIGHT_FOR_PRIOR = 1.6
export const MIN_TRAIN_POSITIVES = 4
export const MIN_TRAIN_NEGATIVES = 4

const MAX_TRAIN_POSITIVES = 48
const MAX_TRAIN_NEGATIVES = 128
const DEFAULT_LAMBDA = 16
const COORDINATE_DESCENT_SWEEPS = 60
const PLAY_HALF_LIFE_DAYS = 45
const KEYWORD_HALF_LIFE_DAYS = 21
const SEARCH_HALF_LIFE_DAYS = 14
const REVISIT_DISCOUNT = 0.65

/**
 * Calibrated non-negative prior over the 8 game-store features:
 * [publisherPlaytime, publisherSessions, publisherEngRate,
 *  genreAffinity, modeAffinity, keywordAffinity, searchAffinity, socialTrust]
 */
export const GAME_LINEAR_PRIOR = Object.freeze({
  intercept: 0.22,
  weights: Object.freeze([
    0.095, // publisherPlaytime
    0.045, // publisherSessions
    0.055, // publisherEngRate
    0.145, // genreAffinity
    0.085, // modeAffinity
    0.12, // keywordAffinity
    0.075, // searchAffinity
    0.015, // socialTrust
  ] as readonly number[]),
  means: Object.freeze([0.2, 0.18, 0.16, 0.35, 0.3, 0.24, 0.14, 0.5] as readonly number[]),
  stds: Object.freeze([0.45, 0.36, 0.28, 0.5, 0.45, 0.4, 0.3, 0.6] as readonly number[]),
})

export interface RankableGame {
  key: string
  packageName: string
  name: string
  author: string
  genre: string
  mode: string
  description: string
  updatedAt?: number
}

export interface PublisherAffinity {
  /** Decayed active-playtime engagement weight. */
  pt: number
  /** Decayed session + save + invite intent weight. */
  sess: number
  /** Total decayed engagement weight. */
  w: number
  /** Distinct catalog games seen by this publisher. */
  n: number
}

export interface GameSelfContribution {
  author: string
  pt: number
  sess: number
  w: number
  genreStep: number
  modeStep: number
  kwStep: number
  genres: readonly string[]
  modes: readonly string[]
  keywords: readonly string[]
}

export interface GameLinearSummary {
  stage: GameLinearStage
  playedGames: number
  totalPlaySeconds: number
  engaged: number
  trainMs: number
  hasData: boolean
}

export interface GameLinearModelState {
  v: number
  viewer: string
  stage: GameLinearStage
  updatedAt: number
  intercept: number
  weights: number[]
  means: number[]
  stds: number[]
  publishers: Record<string, PublisherAffinity>
  genres: Record<string, number>
  modes: Record<string, number>
  keywords: Record<string, number>
  searchTerms: Record<string, number>
  selfContrib: Record<string, GameSelfContribution>
  summary: GameLinearSummary
}

export interface LinearExample {
  features: Float64Array
  isPositive: boolean
  target: number
  sampleWeight: number
}

export interface TrainGameLinearInput {
  viewer: string
  history: ViewerHistoryBucket
  games: readonly RankableGame[]
  relationFor?: (author: string) => PublisherRelationship | null
  now?: number
  lambda?: number
}

const ASCII_WORD_RE = /^[a-z0-9]+$/
const PURE_NUM_RE = /^\d+$/
const NON_WORD_RE = /[^\p{L}\p{N}]+/gu

const STOPWORDS = new Set(
  'the and for are but not you all can had her was one our out day get has him his how its may new now old see two way who did let put say she too use this that with from have your about just more what when where which their there they them then than been were will would could should into onto over under some such only very also here even most much many make made like time know take year good come back after first well work want give look think really still being going doing these those because through before while without every always never today game games play playing player iris haps browser open free latest release version'.split(
    ' ',
  ),
)

export function stemGameWord(word: string): string {
  if (!ASCII_WORD_RE.test(word)) return word
  if (word.length > 4 && word.endsWith('ies')) return word.slice(0, -3) + 'y'
  if (word.length > 4 && /(?:ch|sh|x|z|ss|o)es$/.test(word)) return word.slice(0, -2)
  if (word.length > 3 && word.endsWith('s') && !/(?:ss|us|is)$/.test(word)) return word.slice(0, -1)
  return word
}

function normalizeWords(text: string, maxChars: number): string[] {
  if (!text) return []
  const cleaned = text.slice(0, maxChars).normalize('NFKC').toLowerCase().replace(NON_WORD_RE, ' ').trim()
  return cleaned ? cleaned.split(' ') : []
}

export interface GameTextFeatures {
  genres: readonly string[]
  modes: readonly string[]
  keywords: readonly string[]
  searchMatchTerms: readonly string[]
}

const featureCache = new WeakMap<RankableGame, GameTextFeatures>()

function extractTextTokens(
  input: { name: string; packageName?: string; genre: string; mode: string; description: string },
): GameTextFeatures {
  const genres: string[] = []
  const gSlug = input.genre.trim().toLowerCase()
  if (gSlug && gSlug !== 'game') genres.push(gSlug)

  const modes: string[] = []
  const mSlug = input.mode.trim().toLowerCase()
  if (mSlug && !/^v\d/.test(mSlug)) modes.push(mSlug)

  const keywords: string[] = []
  const seenKw = new Set<string>()
  const addKw = (text: string, maxChars: number, limit: number) => {
    let added = 0
    for (const part of normalizeWords(text, maxChars)) {
      if (part.length < 3 || part.length > 24 || PURE_NUM_RE.test(part)) continue
      const stemmed = stemGameWord(part)
      if (STOPWORDS.has(part) || STOPWORDS.has(stemmed) || seenKw.has(stemmed)) continue
      seenKw.add(stemmed)
      keywords.push(stemmed)
      if (++added >= limit || keywords.length >= 10) break
    }
  }
  addKw(input.name + ' ' + (input.packageName ?? '').replaceAll('-', ' '), 160, 5)
  if (keywords.length < 10) addKw(input.description, 320, 10 - keywords.length)

  const searchSet = new Set<string>(keywords)
  for (const g of genres) {
    searchSet.add(g)
    for (const piece of normalizeWords(g, 40)) searchSet.add(stemGameWord(piece))
  }
  for (const m of modes) {
    searchSet.add(m)
    for (const piece of normalizeWords(m, 40)) searchSet.add(stemGameWord(piece))
  }
  return { genres, modes, keywords, searchMatchTerms: [...searchSet] }
}

export function extractGameFeatures(game: RankableGame): GameTextFeatures {
  const cached = featureCache.get(game)
  if (cached) return cached
  const features = extractTextTokens(game)
  featureCache.set(game, features)
  return features
}

export function extractSearchTerms(query: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of normalizeWords(query, 120)) {
    if (part.length < 2 || part.length > 24 || PURE_NUM_RE.test(part)) continue
    const stemmed = stemGameWord(part)
    if (STOPWORDS.has(part) || STOPWORDS.has(stemmed) || seen.has(stemmed)) continue
    seen.add(stemmed)
    out.push(stemmed)
    if (out.length >= 6) break
  }
  return out
}

/**
 * Logarithmic playtime strength curve (diminishing returns past ~10h so one
 * obsessive game doesn't drown out all other played games).
 */
export function playtimeMultiplier(playSeconds: number): number {
  if (!Number.isFinite(playSeconds) || playSeconds <= 0) return 0
  if (playSeconds < 15) return 0.55
  const ratio = Math.min(1, Math.log1p(playSeconds / 120) / Math.log1p(36_000 / 120))
  return 1 + 2.2 * ratio
}

export function historyEngagement(entry: GameHistoryEntry, tasteResetAt = 0): {
  ptWeight: number
  sessWeight: number
  totalWeight: number
  target: number
  latestAt: number
} {
  const playActive = entry.lastPlayedAt > tasteResetAt && (entry.playSeconds > 0 || entry.sessions > 0)
  const saveActive = (entry.savedAt ?? 0) > tasteResetAt
  const inviteActive = (entry.invitedAt ?? 0) > tasteResetAt
  const openActive = (entry.openedAt ?? 0) > tasteResetAt

  const ptWeight = playActive
    ? 2.2 * (entry.playSeconds > 0 ? playtimeMultiplier(entry.playSeconds) : 0.65)
    : 0
  const sessionBonus =
    playActive && entry.sessions > 1 ? Math.min(0.9, 0.3 * Math.log1p(entry.sessions - 1)) : 0
  const saveWeight = saveActive ? 2.6 : 0
  const inviteWeight = inviteActive ? 3.0 : 0
  const openWeight = openActive ? 0.7 : 0

  const sessWeight = sessionBonus + saveWeight + inviteWeight + openWeight
  const totalWeight = Math.max(ptWeight + sessionBonus, saveWeight, inviteWeight, openWeight)
  if (totalWeight <= 0) return { ptWeight: 0, sessWeight: 0, totalWeight: 0, target: 0, latestAt: 0 }

  let target = 0
  if (playActive) {
    const playTarget =
      entry.playSeconds >= 15
        ? 0.55 + 0.45 * Math.min(1, Math.log1p(entry.playSeconds / 180) / Math.log1p(10_800 / 180))
        : 0.45
    target = Math.max(target, playTarget)
  }
  if (inviteActive) target = Math.max(target, 0.88)
  if (saveActive) target = Math.max(target, 0.8)
  if (openActive) target = Math.max(target, 0.34)

  const latestAt = Math.max(
    playActive ? entry.lastPlayedAt : 0,
    saveActive ? entry.savedAt ?? 0 : 0,
    inviteActive ? entry.invitedAt ?? 0 : 0,
    openActive ? entry.openedAt ?? 0 : 0,
  )
  return { ptWeight, sessWeight, totalWeight, target, latestAt }
}

function recencyDecay(at: number, now: number, halfLifeDays: number): number {
  const ageDays = Math.max(0, (now - at) / 86_400)
  return Math.pow(0.5, ageDays / halfLifeDays)
}

function graphTrustScore(rel: PublisherRelationship | null | undefined): number {
  if (!rel) return 0
  if (!rel.self && !rel.isRoot && (rel.muted || rel.overmuted)) return 0
  const steps = rel.self ? 0 : rel.follows ? 1 : rel.distance
  const base = steps === 0 || steps === 1 ? 2.5 : steps === 2 ? 1.4 : steps === 3 ? 0.6 : 0
  return base + Math.min(1.25, Math.log2(1 + Math.max(0, rel.friendsCount)) / 4)
}

function topKMean(values: readonly string[], lookup: (key: string) => number, k: number): number {
  if (!values.length) return 0
  let s0 = 0
  let s1 = 0
  let s2 = 0
  for (let i = 0; i < values.length; i++) {
    const v = lookup(values[i])
    if (v <= 0) continue
    if (v >= s0) {
      s2 = s1
      s1 = s0
      s0 = v
    } else if (v >= s1) {
      s2 = s1
      s1 = v
    } else if (v > s2) {
      s2 = v
    }
  }
  if (s0 <= 0) return 0
  if (k <= 1 || s1 <= 0) return s0
  if (k === 2 || s2 <= 0) return (s0 + s1) / 2
  return (s0 + s1 + s2) / 3
}

function round3(value: number): number {
  return Math.round(value * 1_000) / 1_000
}

function clamp01(value: number): number {
  return value <= 0 ? 0 : value >= 1 ? 1 : value
}

/**
 * Exact Non-Negative Bayesian Ridge Regression via cyclic coordinate descent on
 * a flat Float64Array (d+1)x(d+1) normal equations matrix.
 */
export function fitNonNegativeBayesianRidge(
  examples: readonly LinearExample[],
  options: { lambda?: number; priorWeights?: readonly number[] } = {},
): { intercept: number; weights: number[]; means: number[]; stds: number[] } {
  const d = GAME_LINEAR_FEATURE_COUNT
  const n = examples.length
  const lambda = options.lambda ?? DEFAULT_LAMBDA
  const priorWeights = options.priorWeights ?? GAME_LINEAR_PRIOR.weights

  const means = new Float64Array(d)
  const stds = new Float64Array(d)
  stds.fill(1)
  if (n > 0) {
    for (let j = 0; j < d; j++) {
      let sum = 0
      for (let i = 0; i < n; i++) sum += examples[i].features[j]
      const mean = sum / n
      means[j] = mean
      let variance = 0
      for (let i = 0; i < n; i++) {
        const diff = examples[i].features[j] - mean
        variance += diff * diff
      }
      const std = Math.sqrt(variance / n)
      stds[j] = std > 1e-6 ? std : 1
    }
  }

  const p = d + 1
  const prior = new Float64Array(p)
  for (let j = 0; j < d; j++) prior[j + 1] = Math.max(0, priorWeights[j] ?? 0)

  let posWeightSum = 0
  let negWeightSum = 0
  for (let i = 0; i < n; i++) {
    if (examples[i].isPositive) posWeightSum += examples[i].sampleWeight
    else negWeightSum += examples[i].sampleWeight
  }
  const negScale = posWeightSum > 0 && negWeightSum > 0 ? posWeightSum / negWeightSum : 1

  const G = new Float64Array(p * p)
  const rhs = new Float64Array(p)
  G[0] = 1e-4
  for (let j = 1; j < p; j++) {
    G[j * p + j] = lambda
    rhs[j] = lambda * prior[j]
  }

  const z = new Float64Array(p)
  z[0] = 1
  for (let i = 0; i < n; i++) {
    const ex = examples[i]
    const sw = ex.isPositive ? ex.sampleWeight : ex.sampleWeight * negScale
    for (let j = 0; j < d; j++) z[j + 1] = (ex.features[j] - means[j]) / stds[j]
    for (let r = 0; r < p; r++) {
      const zr = z[r] * sw
      rhs[r] += zr * ex.target
      const rowOffset = r * p
      for (let c = r; c < p; c++) G[rowOffset + c] += zr * z[c]
    }
  }
  for (let r = 0; r < p; r++) {
    for (let c = 0; c < r; c++) G[r * p + c] = G[c * p + r]
  }

  const theta = new Float64Array(prior)
  theta[0] = GAME_LINEAR_PRIOR.intercept
  for (let sweep = 0; sweep < COORDINATE_DESCENT_SWEEPS; sweep++) {
    let maxDelta = 0
    for (let j = 0; j < p; j++) {
      let acc = rhs[j]
      const rowOffset = j * p
      for (let k = 0; k < p; k++) {
        if (k !== j) acc -= G[rowOffset + k] * theta[k]
      }
      let next = acc / G[rowOffset + j]
      if (j > 0 && next < 0) next = 0
      const delta = Math.abs(next - theta[j])
      if (delta > maxDelta) maxDelta = delta
      theta[j] = next
    }
    if (maxDelta < 1e-9) break
  }

  return {
    intercept: theta[0],
    weights: Array.from(theta.subarray(1)),
    means: Array.from(means),
    stds: Array.from(stds),
  }
}

export function isGameLinearActive(model: GameLinearModelState | null | undefined): model is GameLinearModelState {
  return Boolean(
    model &&
      model.v === GAME_LINEAR_VERSION &&
      model.stage !== 'insufficient-data' &&
      model.weights.length === GAME_LINEAR_FEATURE_COUNT,
  )
}

export function trainGameLinearModel(input: TrainGameLinearInput): GameLinearModelState {
  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
  const viewer = input.viewer || 'guest'
  const now = input.now ?? Math.floor(Date.now() / 1_000)
  const tasteResetAt = input.history.tasteResetAt ?? 0

  const byKey = new Map<string, RankableGame>()
  for (const game of input.games) byKey.set(game.key, game)

  const pubMap = new Map<string, PublisherAffinity>()
  const genreMap = new Map<string, number>()
  const modeMap = new Map<string, number>()
  const kwMap = new Map<string, number>()
  const selfContrib: Record<string, GameSelfContribution> = {}

  let playedGames = 0
  let totalPlaySeconds = 0
  let engaged = 0
  let totalRawWeight = 0

  const engagedByKey = new Map<string, { target: number; weight: number }>()

  for (const entry of Object.values(input.history.games)) {
    const live = byKey.get(entry.key)
    const { ptWeight, sessWeight, totalWeight, target, latestAt } = historyEngagement(entry, tasteResetAt)
    if (totalWeight <= 0) continue

    engaged++
    totalRawWeight += totalWeight
    if (entry.lastPlayedAt > tasteResetAt && (entry.playSeconds > 0 || entry.sessions > 0)) {
      playedGames++
      totalPlaySeconds += entry.playSeconds
    }
    engagedByKey.set(entry.key, { target, weight: totalWeight })

    const dec = recencyDecay(latestAt, now, PLAY_HALF_LIFE_DAYS)
    const decKw = recencyDecay(latestAt, now, KEYWORD_HALF_LIFE_DAYS)
    const ptC = dec * ptWeight
    const sessC = dec * sessWeight
    const wC = dec * totalWeight

    let pub = pubMap.get(entry.author)
    if (!pub) {
      pub = { pt: 0, sess: 0, w: 0, n: 0 }
      pubMap.set(entry.author, pub)
    }
    pub.pt += ptC
    pub.sess += sessC
    pub.w += wC

    const textFeat = live
      ? extractGameFeatures(live)
      : extractTextTokens({
          name: entry.name,
          packageName: entry.key.split('/').pop(),
          genre: entry.genre,
          mode: entry.mode,
          description: entry.description,
        })

    const genreStep = Math.min(3.5, wC)
    for (const g of textFeat.genres) genreMap.set(g, (genreMap.get(g) ?? 0) + genreStep)

    const modeStep = Math.min(3.0, wC) * 0.85
    for (const m of textFeat.modes) modeMap.set(m, (modeMap.get(m) ?? 0) + modeStep)

    const kwStep = Math.min(2.5, decKw * totalWeight) * 0.75
    for (const kw of textFeat.keywords) kwMap.set(kw, (kwMap.get(kw) ?? 0) + kwStep)

    selfContrib[entry.key] = {
      author: entry.author,
      pt: round3(ptC),
      sess: round3(sessC),
      w: round3(wC),
      genreStep: round3(genreStep),
      modeStep: round3(modeStep),
      kwStep: round3(kwStep),
      genres: textFeat.genres,
      modes: textFeat.modes,
      keywords: textFeat.keywords,
    }
  }

  // Recent submitted searches feed searchAffinity with fast 14-day decay.
  const searchMap = new Map<string, number>()
  let activeSearchWeight = 0
  for (const item of input.history.searches) {
    if (item.at <= tasteResetAt) continue
    const decS = recencyDecay(item.at, now, SEARCH_HALF_LIFE_DAYS)
    const step = decS * 1.1
    if (step <= 0.02) continue
    const terms = extractSearchTerms(item.query)
    if (!terms.length) continue
    activeSearchWeight += step
    for (const term of terms) {
      searchMap.set(term, Math.min(3.0, (searchMap.get(term) ?? 0) + step))
    }
  }

  const seenByPub = new Map<string, number>()
  for (const game of input.games) seenByPub.set(game.author, (seenByPub.get(game.author) ?? 0) + 1)
  for (const [author, aff] of pubMap) aff.n = seenByPub.get(author) ?? 0

  const relCache = new Map<string, number>()
  const getGraph = (author: string): number => {
    let val = relCache.get(author)
    if (val === undefined) {
      try {
        val = graphTrustScore(input.relationFor?.(author))
      } catch {
        val = 0
      }
      relCache.set(author, val)
    }
    return val
  }

  // Build leave-one-game-out training examples.
  const positives: { game: RankableGame; target: number; weight: number }[] = []
  const negatives: RankableGame[] = []
  for (const game of input.games) {
    const pos = engagedByKey.get(game.key)
    if (pos) positives.push({ game, target: pos.target, weight: pos.weight })
    else negatives.push(game)
  }
  const selectedPos = positives.slice(0, MAX_TRAIN_POSITIVES)
  const selectedNeg = negatives.slice(0, MAX_TRAIN_NEGATIVES)

  const buildExampleFeatures = (game: RankableGame): Float64Array => {
    const f = new Float64Array(GAME_LINEAR_FEATURE_COUNT)
    const aff = pubMap.get(game.author)
    const loo = selfContrib[game.key]
    const sPt = Math.max(0, (aff?.pt ?? 0) - (loo?.pt ?? 0))
    const sSess = Math.max(0, (aff?.sess ?? 0) - (loo?.sess ?? 0))
    const sW = Math.max(0, (aff?.w ?? 0) - (loo?.w ?? 0))
    const engRate = sW / (Math.max(0, (seenByPub.get(game.author) ?? 0) - (loo ? 1 : 0)) + 3)

    const feat = extractGameFeatures(game)
    const gStep = loo?.genreStep ?? 0
    const mStep = loo?.modeStep ?? 0
    const kStep = loo?.kwStep ?? 0

    const genreScore = topKMean(feat.genres, (g) => Math.max(0, (genreMap.get(g) ?? 0) - gStep), 2)
    const modeScore = topKMean(feat.modes, (m) => Math.max(0, (modeMap.get(m) ?? 0) - mStep), 1)
    const kwScore = topKMean(feat.keywords, (k) => Math.max(0, (kwMap.get(k) ?? 0) - kStep), 3)
    const searchScore = topKMean(feat.searchMatchTerms, (t) => searchMap.get(t) ?? 0, 2)
    const graph = getGraph(game.author)

    f[0] = Math.log1p(sPt)
    f[1] = Math.log1p(sSess)
    f[2] = Math.log1p(engRate)
    f[3] = Math.log1p(genreScore)
    f[4] = Math.log1p(modeScore)
    f[5] = Math.log1p(kwScore)
    f[6] = Math.log1p(searchScore)
    f[7] = Math.log1p(graph)
    return f
  }

  const readyForPrior = totalRawWeight + activeSearchWeight >= MIN_WEIGHT_FOR_PRIOR
  let stage: GameLinearStage = 'insufficient-data'
  let intercept: number = GAME_LINEAR_PRIOR.intercept
  let weights = [...GAME_LINEAR_PRIOR.weights]
  let means = [...GAME_LINEAR_PRIOR.means]
  let stds = [...GAME_LINEAR_PRIOR.stds]

  if (readyForPrior && selectedPos.length >= MIN_TRAIN_POSITIVES && selectedNeg.length >= MIN_TRAIN_NEGATIVES) {
    const examples: LinearExample[] = [
      ...selectedPos.map(({ game, target, weight }) => ({
        features: buildExampleFeatures(game),
        isPositive: true,
        target,
        sampleWeight: Math.min(5, weight),
      })),
      ...selectedNeg.map((game) => ({
        features: buildExampleFeatures(game),
        isPositive: false,
        target: 0,
        sampleWeight: 1,
      })),
    ]
    const fitted = fitNonNegativeBayesianRidge(examples, {
      lambda: input.lambda,
      priorWeights: GAME_LINEAR_PRIOR.weights,
    })
    if (fitted.weights.reduce((sum, w) => sum + w, 0) > 1e-4) {
      stage = 'personalized'
      intercept = fitted.intercept
      weights = fitted.weights
      means = fitted.means
      stds = fitted.stds
    } else {
      stage = 'prior'
    }
  } else if (readyForPrior) {
    stage = 'prior'
  }

  const endedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
  const publishers: Record<string, PublisherAffinity> = {}
  for (const [k, v] of pubMap) {
    publishers[k] = { pt: round3(v.pt), sess: round3(v.sess), w: round3(v.w), n: v.n }
  }
  const genres: Record<string, number> = {}
  for (const [k, v] of genreMap) genres[k] = round3(v)
  const modes: Record<string, number> = {}
  for (const [k, v] of modeMap) modes[k] = round3(v)
  const keywords: Record<string, number> = {}
  for (const [k, v] of kwMap) keywords[k] = round3(v)
  const searchTerms: Record<string, number> = {}
  for (const [k, v] of searchMap) searchTerms[k] = round3(v)

  return {
    v: GAME_LINEAR_VERSION,
    viewer,
    stage,
    updatedAt: now,
    intercept: round3(intercept),
    weights: weights.map(round3),
    means: means.map(round3),
    stds: stds.map((s) => round3(s > 1e-6 ? s : 1)),
    publishers,
    genres,
    modes,
    keywords,
    searchTerms,
    selfContrib,
    summary: {
      stage,
      playedGames,
      totalPlaySeconds,
      engaged,
      trainMs: Math.round((endedAt - startedAt) * 100) / 100,
      hasData: engaged > 0 || activeSearchWeight > 0,
    },
  }
}

const scoreScratch = new Float64Array(GAME_LINEAR_FEATURE_COUNT)
const scaledWeightsScratch = new Float64Array(GAME_LINEAR_FEATURE_COUNT)

/**
 * Score candidate games against a trained GameLinearModelState, returning
 * non-negative personalized lift values in (0, 1] relative to zero-feature baseline.
 *
 * Uses leave-one-game-out self subtraction + `REVISIT_DISCOUNT` so unseen games
 * matching your played genres, publishers, modes and keywords lead naturally
 * without erasing games you replay.
 */
export function scoreGameLinear(
  model: GameLinearModelState,
  games: readonly RankableGame[],
  relationFor?: (author: string) => PublisherRelationship | null,
): Map<string, number> {
  const out = new Map<string, number>()
  if (!isGameLinearActive(model) || !games.length) return out

  const { weights, means, stds, intercept, publishers, genres, modes, keywords, searchTerms, selfContrib } = model

  let baseline = intercept
  for (let j = 0; j < GAME_LINEAR_FEATURE_COUNT; j++) {
    const std = stds[j] > 1e-6 ? stds[j] : 1
    const sw = weights[j] / std
    scaledWeightsScratch[j] = sw
    baseline -= sw * means[j]
  }
  const denom = Math.max(0.25, 1 - baseline)
  const useGraph = scaledWeightsScratch[7] > 1e-9
  const graphCache = useGraph ? new Map<string, number>() : null
  const getGraph = (author: string): number => {
    if (!graphCache) return 0
    let val = graphCache.get(author)
    if (val === undefined) {
      try {
        val = graphTrustScore(relationFor?.(author))
      } catch {
        val = 0
      }
      graphCache.set(author, val)
    }
    return val
  }

  for (let i = 0; i < games.length; i++) {
    const game = games[i]
    const aff = publishers[game.author]
    const self = selfContrib[game.key]
    const sPt = aff ? Math.max(0, aff.pt - (self?.pt ?? 0)) : 0
    const sSess = aff ? Math.max(0, aff.sess - (self?.sess ?? 0)) : 0
    const sW = aff ? Math.max(0, aff.w - (self?.w ?? 0)) : 0
    const engRate = aff ? sW / (Math.max(0, aff.n - (self ? 1 : 0)) + 3) : 0

    const feat = extractGameFeatures(game)
    const gStep = self?.genreStep ?? 0
    const mStep = self?.modeStep ?? 0
    const kStep = self?.kwStep ?? 0

    const genreScore = topKMean(feat.genres, (g) => Math.max(0, (genres[g] ?? 0) - gStep), 2)
    const modeScore = topKMean(feat.modes, (m) => Math.max(0, (modes[m] ?? 0) - mStep), 1)
    const kwScore = topKMean(feat.keywords, (k) => Math.max(0, (keywords[k] ?? 0) - kStep), 3)
    const searchScore = topKMean(feat.searchMatchTerms, (t) => searchTerms[t] ?? 0, 2)

    const hasPersonal = sW > 0 || genreScore > 0 || modeScore > 0 || kwScore > 0 || searchScore > 0
    if (!hasPersonal && model.stage === 'prior') continue

    const graph = useGraph ? getGraph(game.author) : 0
    scoreScratch[0] = sPt ? Math.log1p(sPt) : 0
    scoreScratch[1] = sSess ? Math.log1p(sSess) : 0
    scoreScratch[2] = engRate ? Math.log1p(engRate) : 0
    scoreScratch[3] = genreScore ? Math.log1p(genreScore) : 0
    scoreScratch[4] = modeScore ? Math.log1p(modeScore) : 0
    scoreScratch[5] = kwScore ? Math.log1p(kwScore) : 0
    scoreScratch[6] = searchScore ? Math.log1p(searchScore) : 0
    scoreScratch[7] = graph ? Math.log1p(graph) : 0

    let delta = 0
    for (let j = 0; j < GAME_LINEAR_FEATURE_COUNT; j++) {
      const f = scoreScratch[j]
      if (f > 0) delta += scaledWeightsScratch[j] * f
    }
    let lift = clamp01(delta / denom)
    if (self) lift *= REVISIT_DISCOUNT
    if (lift > 0.005) out.set(game.key, lift)
  }
  return out
}
