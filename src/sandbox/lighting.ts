import { customSection } from '../wasm-policy.ts'

export interface GameShaders {
  world: string
  lens: string
  reflection: boolean
  localShadow: boolean
  field: boolean
}

// Only the fixed, read-only rendering ABI is available. Bound work before
// asking the browser to compile. WebGPU validates types, bindings and stages.
function boundedShader(source: unknown): string {
  if (typeof source !== 'string' || !source || source.length > 32768 || source.includes('/*')) throw Error()
  const code = source.replace(/\/\/[^\r\n]*/g, '')
  if (/[^\t\n\r -~]|\b(?:while|loop|enable|requires|alias|override|atomic\w*|ptr|diagnostic|iris\w*)\b|@\s*(?:compute|size|align|workgroup_size)\b/.test(code))
    throw Error()
  // Keep the induction variable immutable in game code. No pointers to
  // counters or user-controlled iteration counts, even with continue.
  let serial = 0
  const guarded = code.replace(/\bfor\s*\(\s*var\s+(\w+)\s*=\s*0u\s*;\s*\1\s*<\s*([1-9]\d?)u\s*;\s*\1\+\+\s*\)\s*\{/g,
    (_, name, limit) => {
      if (+limit > 96 || ++serial > 16) throw Error()
      const i = 'irisIndex' + serial
      return `irisFor(${limit}){let ${name}=${i};`
    })
  if (/\bfor\b/.test(guarded)) throw Error()
  // Allow the runtime array of draw records and short numeric arrays.
  if (/\barray\b/.test(guarded.replace(/\barray\s*<\s*(?:Instance\s*>|(?:vec[234][fiu]|[fiu]32)\s*,\s*(?:[1-9]|[1-9]\d|1\d\d|2[0-4]\d|25[0-6])\s*>)/g, ''))) throw Error()
  const tokens = guarded.match(/\w+|[^\s]/g) ?? []
  const bodies = new Map<string, number>()
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === 'fn') bodies.set(tokens[i+1], i+2)
  }
  if (!bodies.size || bodies.size > 64) throw Error()
  // Count tokens after expanding bounded loops and the call graph. Reject
  // recursion, exponential helper chains and nested, high-cost sampling.
  const costs = new Map<string, number>()
  function cost(name: string): number {
    if (costs.has(name)) return costs.get(name)!
    costs.set(name, Infinity)
    const stack: number[] = []
    let total = 0, factor = 1, next = 1
    for (let i = bodies.get(name)!; i < tokens.length; i++) {
      const t = tokens[i]
      if (t === 'irisFor') next = Number(tokens[i+2])
      if (t === '{') {
        stack.push(factor)
        factor *= next
        next = 1
      }
      if (t === '}') {
        if (!stack.length) throw Error()
        factor = stack.pop()!
        if (!stack.length) {
          costs.set(name, total)
          return total
        }
      }
      total += factor * (bodies.has(t) && tokens[i+1] === '(' ? cost(t) : 1)
      if (total > 60000 || stack.length > 16) throw Error()
    }
    throw Error()
  }
  for (const name of bodies.keys()) cost(name)
  serial = 0
  return guarded.replace(/irisFor\((\d+)\)/g, (_, limit) => {
    const i = 'irisIndex' + ++serial
    return `for(var ${i}=0u;${i}<${limit}u;${i}++)`
  })
}

export function gameShaders(wasm: Uint8Array): GameShaders | undefined {
  try {
    const data = customSection(wasm, 'iris.gpu.v1', 49152)
    if (!data) return
    const config = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data))
    return {
      world: boundedShader(config.world),
      lens: boundedShader(config.lens),
      reflection: config.reflection === true,
      localShadow: config.localShadow === true,
      field: config.field === true,
    }
  } catch {
    // A bad optional renderer must never prevent standard play.
    return undefined
  }
}
