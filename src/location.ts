import { clamp, dot, len, mul, norm, sub, type V } from './math.ts'
import { ORBIT_PITCH_LIMIT } from './orbit.ts'
import { parseWorld, type World } from './world.ts'

export const locationKey = 'iris-worlds.location.v1'

const maxBytes = 6144
const maxFragment = 3100
const minPitchLanded = -0.18
const minZoom = 0.77
const maxZoom = 1.52
const allowed = new Set([
  'version',
  'world',
  'landed',
  'flying',
  'spot',
  'heading',
  'facing',
  'pitch',
  'yaw',
  'zoom',
  'fragment',
])

export type PoseState = {
  landed: boolean
  flying?: boolean
  spot?: V
  heading?: V
  facing?: V
  pitch?: number
  yaw?: number
  zoom?: number
}

export type SavedLocation = PoseState & {
  version: 1
  world: World
  fragment?: string
}

type Store = Pick<Storage, 'getItem' | 'setItem'>

function unit(value: unknown, field: string): V {
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    !value.every((n) => typeof n === 'number' && Number.isFinite(n))
  )
    throw new Error(`Invalid ${field}.`)
  const v: V = [value[0], value[1], value[2]]
  const m = len(v)
  if (m <= 0.5 || m >= 1.5) throw new Error(`Invalid ${field}.`)
  return Math.abs(m - 1) <= 1e-12 ? v : norm(v)
}

function tangent(value: unknown, normal: V, field: string): V {
  const v = unit(value, field)
  const projected = sub(v, mul(normal, dot(normal, v)))
  if (len(projected) <= 1e-6) throw new Error(`Invalid ${field}.`)
  return norm(projected)
}

function numberIn(value: unknown, min: number, max: number, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`Invalid ${field}.`)
  return clamp(value, min, max)
}

function normalize(input: SavedLocation, includeFragment: boolean): SavedLocation {
  const world = parseWorld(JSON.stringify(input.world))
  const out: SavedLocation = { version: 1, world, landed: input.landed }
  if (input.landed && input.flying) out.flying = true
  if (input.spot) {
    const spot = unit(input.spot, 'spot')
    out.spot = spot
    if (input.heading) out.heading = tangent(input.heading, spot, 'heading')
    if (input.facing) out.facing = tangent(input.facing, spot, 'facing')
  }
  if (input.pitch !== undefined)
    out.pitch = numberIn(input.pitch, input.landed ? minPitchLanded : -ORBIT_PITCH_LIMIT, ORBIT_PITCH_LIMIT, 'pitch')
  if (!input.landed && input.yaw !== undefined) {
    if (typeof input.yaw !== 'number' || !Number.isFinite(input.yaw) || Math.abs(input.yaw) > 1e6)
      throw new Error('Invalid yaw.')
    out.yaw = input.yaw
  }
  if (input.zoom !== undefined) out.zoom = numberIn(input.zoom, minZoom, maxZoom, 'zoom')
  if (includeFragment && input.fragment !== undefined) {
    if (
      typeof input.fragment !== 'string' ||
      input.fragment.length > maxFragment ||
      (input.fragment !== '' && !input.fragment.startsWith('#nhash1'))
    )
      throw new Error('Invalid fragment.')
    out.fragment = input.fragment
  }
  return out
}

export function parseLocation(raw: string): SavedLocation {
  if (typeof raw !== 'string' || raw.length > maxBytes || new TextEncoder().encode(raw).length > maxBytes)
    throw new Error('Saved location too large.')
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    throw new Error('Invalid location JSON.')
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Expected a location object.')
  const record = data as Record<string, unknown>
  if (Object.keys(record).some((key) => !allowed.has(key))) throw new Error('Unknown location field.')
  if (record.version !== 1) throw new Error('Unsupported location version.')
  if (typeof record.landed !== 'boolean') throw new Error('Invalid location mode.')
  if (record.flying !== undefined && typeof record.flying !== 'boolean') throw new Error('Invalid flight mode.')
  if (
    record.yaw !== undefined &&
    (typeof record.yaw !== 'number' || !Number.isFinite(record.yaw) || Math.abs(record.yaw) > 1e6)
  )
    throw new Error('Invalid yaw.')
  if ((record.heading !== undefined || record.facing !== undefined) && record.spot === undefined)
    throw new Error('Orientation requires a surface spot.')
  return normalize(record as SavedLocation, true)
}

function readFrom(storage: Store | null): SavedLocation | undefined {
  if (!storage) return undefined
  try {
    const raw = storage.getItem(locationKey)
    return raw ? parseLocation(raw) : undefined
  } catch {
    return undefined
  }
}

export function readLocation(
  session: Store | null,
  local: Store | null,
  fragment = '',
): SavedLocation | undefined {
  const tab = readFrom(session)
  if (fragment) {
    return tab && tab.fragment === fragment ? tab : undefined
  }
  if (tab && (tab.fragment ?? '') === '') return tab
  return readFrom(local)
}

export function writeLocation(session: Store | null, local: Store | null, state: SavedLocation) {
  const tab = normalize(state, true)
  const { fragment: _fragment, ...shared } = tab
  if (session) {
    try {
      session.setItem(locationKey, JSON.stringify(tab))
    } catch {
      /* Storage may be unavailable or full. */
    }
  }
  if (local) {
    try {
      local.setItem(locationKey, JSON.stringify(shared))
    } catch {
      /* Storage may be unavailable or full. */
    }
  }
}

function sameVec(a: V | undefined, b: V | undefined, tol: number): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol
}

function sameNum(a: number | undefined, b: number | undefined, tol: number): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return Math.abs(a - b) <= tol
}

export function samePose(a: PoseState | undefined, b: PoseState): boolean {
  if (!a) return false
  return (
    a.landed === b.landed &&
    !!a.flying === !!b.flying &&
    sameVec(a.spot, b.spot, 1e-9) &&
    sameVec(a.heading, b.heading, 1e-5) &&
    sameVec(a.facing, b.facing, 1e-5) &&
    sameNum(a.pitch, b.pitch, 1e-4) &&
    sameNum(a.yaw, b.yaw, 1e-4) &&
    sameNum(a.zoom, b.zoom, 1e-4)
  )
}
