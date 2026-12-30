import { customSection } from '../wasm-policy.ts'
import {
  DEFAULT_GPU_LIGHTS,
  DEFAULT_GPU_UNIFORMS,
  MAX_GPU_LIGHTS,
  MAX_GPU_UNIFORMS,
  MAX_MATERIAL_SHADERS,
} from './abi.ts'
import { sandboxLimits } from './spec.ts'

export type MaterialStage = 'solid' | 'cutout' | 'mist'

export interface MaterialShader {
  name: string
  stage: MaterialStage
  fragment: string
  vertex?: string
  skinVertex?: string
  wgsl?: string
  lean?: boolean
  tierVariants?: boolean
  tangent?: boolean
}

export interface GameShaders {
  world: string
  lens: string
  reflection: boolean
  localShadow: boolean
  cutoutShadow: boolean
  field: boolean
  skinning: boolean
  auxTexture: boolean
  gbuffer: boolean
  postScene: boolean
  lights: boolean
  lampShadow: boolean
  /** How many lamps cast shadows, 1 to 4. */
  lamps?: number
  /** Game uniform payload bytes before lights/palette (multiple of 16, 16..=65456, default 4096). */
  uniformBytes?: number
  /** Dynamic lights storage payload bytes before palette (multiple of 16, 16..=65536, default 1024). */
  lightsBytes?: number
  temporal: boolean
  giHalf: boolean
  cloudHalf?: boolean
  skyWgsl?: string
  cutoutPrepassWgsl?: string
  lampCull: boolean
  cutoutSolid: boolean
  cutoutPrepass?: boolean
  splitSolid?: boolean
  leanVariants?: boolean
  tierVariants?: boolean
  /** Optional named per-surface shader pipelines (slots 1..=15). */
  materials?: MaterialShader[]
}

const MATERIAL_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/
const WGSL_ENTRY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

function parseMaterials(raw: unknown, defaultTierVariants: boolean): MaterialShader[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > MAX_MATERIAL_SHADERS) throw Error()
  const out: MaterialShader[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw Error()
    const m = item as Record<string, unknown>
    if (typeof m.name !== 'string' || !MATERIAL_NAME_RE.test(m.name)) throw Error()
    if (m.stage !== 'solid' && m.stage !== 'cutout' && m.stage !== 'mist') throw Error()
    if (typeof m.fragment !== 'string' || !WGSL_ENTRY_RE.test(m.fragment)) throw Error()
    let vertex: string | undefined
    if (m.vertex !== undefined) {
      if (typeof m.vertex !== 'string' || !WGSL_ENTRY_RE.test(m.vertex)) throw Error()
      vertex = m.vertex
    }
    let skinVertex: string | undefined
    if (m.skinVertex !== undefined) {
      if (typeof m.skinVertex !== 'string' || !WGSL_ENTRY_RE.test(m.skinVertex)) throw Error()
      skinVertex = m.skinVertex
    }
    const wgsl = m.wgsl === undefined ? undefined : boundedShader(m.wgsl)
    out.push({
      name: m.name,
      stage: m.stage,
      fragment: m.fragment,
      vertex,
      skinVertex,
      wgsl,
      lean: m.lean === true,
      tierVariants: m.tierVariants === undefined ? defaultTierVariants : m.tierVariants === true,
      tangent: m.tangent === true,
    })
  }
  return out.length ? out : undefined
}

// Only the fixed, read-only rendering ABI is available. WebGPU validates
// types, bindings and stages; reject compute/unbounded loop syntax up front.
function boundedShader(source: unknown): string {
  if (typeof source !== 'string' || !source) throw Error()
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, '')
  if (/\b(?:while|loop|enable|requires|atomic\w*)\b|@\s*(?:compute|workgroup_size)\b/.test(code))
    throw Error()
  return source
}

export function gameShaders(wasm: Uint8Array): GameShaders | undefined {
  try {
    const data = customSection(wasm, 'iris.gpu.v1', sandboxLimits['game.wasm'])
    if (!data) return
    const config = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data))
    let uniformBytes = DEFAULT_GPU_UNIFORMS
    if (config.uniformBytes !== undefined) {
      if (
        typeof config.uniformBytes !== 'number' ||
        !Number.isInteger(config.uniformBytes) ||
        config.uniformBytes < 16 ||
        config.uniformBytes > MAX_GPU_UNIFORMS ||
        config.uniformBytes % 16 !== 0
      ) {
        throw Error()
      }
      uniformBytes = config.uniformBytes
    }
    let lightsBytes = DEFAULT_GPU_LIGHTS
    if (config.lightsBytes !== undefined) {
      if (
        typeof config.lightsBytes !== 'number' ||
        !Number.isInteger(config.lightsBytes) ||
        config.lightsBytes < 16 ||
        config.lightsBytes > MAX_GPU_LIGHTS ||
        config.lightsBytes % 16 !== 0
      ) {
        throw Error()
      }
      lightsBytes = config.lightsBytes
    }
    return {
      world: boundedShader(config.world),
      lens: boundedShader(config.lens),
      reflection: config.reflection === true,
      localShadow: config.localShadow === true,
      cutoutShadow: config.cutoutShadow === true,
      field: config.field === true,
      skinning: config.skinning === true,
      auxTexture: config.auxTexture === true,
      gbuffer: config.gbuffer === true,
      postScene: config.postScene === true,
      lights: config.lights === true,
      lampShadow: config.lampShadow === true,
      lamps: Math.min(4, Math.max(1, Math.trunc(Number(config.lamps) || 1))),
      uniformBytes,
      lightsBytes,
      temporal: config.temporal === true,
      giHalf: config.giHalf === true,
      cloudHalf: config.cloudHalf === true,
      skyWgsl: config.skyWgsl === undefined ? undefined : boundedShader(config.skyWgsl),
      cutoutPrepassWgsl: config.cutoutPrepassWgsl === undefined ? undefined : boundedShader(config.cutoutPrepassWgsl),
      lampCull: config.lampCull === true,
      cutoutSolid: config.cutoutSolid === true,
      cutoutPrepass: config.cutoutPrepass === true && config.cutoutSolid === true,
      splitSolid: config.splitSolid === true,
      leanVariants: config.leanVariants === true,
      tierVariants: config.tierVariants === true,
      materials: parseMaterials(config.materials, config.tierVariants === true),
    }
  } catch {
    // A bad optional renderer must never prevent standard play.
    return undefined
  }
}
