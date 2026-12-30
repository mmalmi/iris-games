import { memoryLimitMiB, sandboxLimits } from './sandbox/spec.ts'

// Numeric core Wasm only, plus bounded funcref dispatch for Rust. This policy
// constrains storage and the ABI. Execution still needs a killable worker.
const game = { memory: 'memory', init: 'ii>i', step: 'f>i' }
const optionalGame = {
  load_save: 'i>i',
  write_save: '>i',
  alloc_asset: 'i>i',
  load_asset: 'iii>i',
  alloc_job: 'i>i',
  run_job: 'iii>i',
}

function check(ok: boolean, what = 'malformed module'): asserts ok {
  if (!ok) throw new Error('Wasm policy: ' + what)
}

// A bounded view per section/body. Never allocate using unchecked vector sizes.
class Reader {
  data: Uint8Array
  pos = 0

  constructor(data: Uint8Array) {
    this.data = data
  }

  get done() {
    return this.pos === this.data.length
  }

  byte() {
    check(!this.done)
    return this.data[this.pos++]
  }

  uint(max = 0xffffffff) {
    let n = 0
    for (let shift = 0; shift <= 28; shift += 7) {
      const b = this.byte()
      n += (b & 127) * 2 ** shift
      if (b < 128) {
        check(n <= max, 'integer or resource limit exceeded')
        return n
      }
    }
    throw new Error('Wasm policy: invalid integer')
  }

  take(n = this.uint()) {
    const start = this.pos
    this.pos += n
    check(this.pos <= this.data.length)
    return this.data.subarray(start, this.pos)
  }

  vector(max: number, entry: () => void) {
    for (let n = this.uint(max); n; n--) entry()
  }

  numeric() {
    const type = 'ilfdv'[0x7f - this.byte()]
    check(!!type, 'expected numeric type')
    return type
  }

  // Consume the immediate of a scalar or v128 constant. Native validation checks
  // signed LEB128 widths and the type of the initializer.
  constant(op = this.byte()) {
    if (op === 0x41 || op === 0x42) {
      for (let n = 0; n < 10; n++) if (this.byte() < 128) return
      throw new Error('Wasm policy: invalid constant')
    } else if (op === 0x43 || op === 0x44) this.take(op === 0x43 ? 4 : 8)
    else if (op === 0xfd && this.uint(0x0c) === 0x0c) this.take(16)
    else throw new Error('Wasm policy: unsupported initializer')
  }

  offset() {
    check(this.byte() === 0x41)
    this.constant(0x41)
    check(this.byte() === 0x0b)
  }
}

// Skip numeric instruction immediates, rejecting extensions (including GC
// and reference instructions) even in unexported code. Leave typing, nesting,
// section ordering and index validity to WebAssembly.validate.
function body(r: Reader) {
  let locals = 0
  for (let n = r.uint(8192); n; n--) {
    locals += r.uint()
    check(locals <= 16384, 'too many locals')
    r.numeric()
  }
  while (!r.done) {
    const op = r.byte()
    if (op <= 1 || op === 5 || op === 0x0b || op === 0x0f || op === 0x1a || op === 0x1b) continue
    if (op >= 0x45 && op <= 0xc4) continue // Numeric operators.
    if (op >= 2 && op <= 4) {
      const type = r.byte()
      check(type === 0x40 || (type >= 0x7b && type <= 0x7f), 'unsupported block type')
    } else if (op === 0x0c || op === 0x0d || op === 0x10 || (op >= 0x20 && op <= 0x24)) {
      r.uint() // branch, call, local or global index
    } else if (op === 0x0e) {
      for (let n = r.uint(65536) + 1; n; n--) r.uint()
    } else if (op === 0x11) {
      r.uint() // call_indirect type and table
      r.uint(0)
    } else if (op >= 0x28 && op <= 0x3e) {
      r.uint(3) // alignment only, no multi-memory index
      r.uint()
    } else if (op === 0x3f || op === 0x40) {
      r.uint(0)
    } else if (op >= 0x41 && op <= 0x44) r.constant(op)
    else if (op === 0xfc) {
      // Saturating conversions, memory.init/drop/copy/fill.
      const sub = r.uint(11)
      if (sub >= 8) r.uint()
      if (sub === 8 || sub === 10) r.uint()
    } else if (op === 0xfd) {
      // Deterministic Wasm SIMD128 (0x00..0xff); relaxed SIMD (>=0x100) rejected.
      const sub = r.uint(0xff)
      if (sub <= 0x0b) {
        r.uint(4) // alignment only, no multi-memory index
        r.uint()
      } else if (sub === 0x0c || sub === 0x0d) {
        r.take(16)
      } else if (sub >= 0x15 && sub <= 0x22) {
        r.byte()
      } else if (sub >= 0x54 && sub <= 0x5b) {
        r.uint(3)
        r.uint()
        r.byte()
      } else if (sub === 0x5c || sub === 0x5d) {
        r.uint(3)
        r.uint()
      }
    } else throw new Error('Wasm policy: unsupported instruction')
  }
}

export function checkModule(
  bytes: Uint8Array,
  role: 'game' = 'game',
  memoryMiB?: number,
  options?: { skipCode?: boolean },
): void {
  const skipCode = Boolean(options?.skipCode)
  const maxPages = memoryLimitMiB(memoryMiB) * 16 // WebAssembly pages are 64 KiB.
  const maxBytes = sandboxLimits['game.wasm']
  check(bytes.length <= maxBytes, 'module too large')
  check(bytes.buffer instanceof ArrayBuffer, 'shared module bytes')
  const input = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const file = new Reader(input)
  file.take(8) // Magic and version checked by native validation.
  const types: string[] = [],
    functions: string[] = []
  const exports = new Map<string, string>()
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let sections = 0
  const maxTypes = 32768
  const maxFuncs = 131072
  const maxTable = 65536
  const maxGlobals = 16384
  const maxData = 32768
  const maxBody = 4 * 1024 * 1024
  while (!file.done) {
    check(++sections <= 256, 'too many sections')
    const id = file.byte()
    const r = new Reader(file.take())
    if (id === 0) continue
    check(id !== 8, 'start function forbidden')
    if (id === 1)
      r.vector(maxTypes, () => {
        check(r.byte() === 0x60, 'unsupported type')
        const params = Array.from({ length: r.uint(128) }, () => r.numeric()).join('')
        types.push(params + '>' + (r.uint(1) ? r.numeric() : ''))
      })
    else if (id === 2) check(r.uint() === 0, 'imports forbidden')
    else if (id === 3) r.vector(maxFuncs, () => functions.push(types[r.uint()]))
    else if (id === 4 || id === 5)
      r.vector(1, () => {
        if (id === 4) check(r.byte() === 0x70, 'expected funcref table')
        check(r.byte() === 1, 'expected bounded unshared 32-bit memory or table')
        const min = r.uint(),
          max = r.uint()
        const limit = id === 4 ? maxTable : maxPages
        check(min <= max && max <= limit, 'memory or table limit exceeded')
      })
    else if (id === 6)
      r.vector(maxGlobals, () => {
        r.numeric()
        r.byte() // mutability
        r.constant()
        check(r.byte() === 0x0b)
      })
    else if (id === 7)
      r.vector(512, () => {
        const name = decoder.decode(r.take(r.uint(128)))
        const kind = r.byte(),
          index = r.uint()
        exports.set(name, kind === 0 ? functions[index] : kind === 2 ? 'memory' : 'other')
      })
    else if (id === 9)
      r.vector(1024, () => {
        check(r.uint() === 0, 'expected active function indices')
        r.offset()
        r.vector(maxTable, () => r.uint())
      })
    else if (id === 10) {
      if (skipCode) r.take(r.data.length - r.pos)
      else r.vector(maxFuncs, () => body(new Reader(r.take(r.uint(maxBody)))))
    } else if (id === 11)
      r.vector(maxData, () => {
        if (r.uint(1) === 0) r.offset()
        r.take()
      })
    else check(id === 12 && r.uint() <= maxData, 'unsupported section')
    check(r.done)
  }
  if (!skipCode) check(WebAssembly.validate(input), 'invalid module')
  for (const [name, type] of Object.entries(game))
    check(exports.get(name) === type, 'expected ' + role + ' export ' + name)
  for (const [name, type] of Object.entries(optionalGame))
    check(!exports.has(name) || exports.get(name) === type, 'invalid ' + name + ' export')
}

// Inspect optional metadata without compiling the game on the UI thread.
// The worker still applies the full policy before instantiating the module.
export function customSection(bytes: Uint8Array, name: string, limit: number) {
  const file = new Reader(bytes)
  file.take(8)
  const expected = new TextEncoder().encode(name)
  let found: Uint8Array | undefined
  for (let i = 0; !file.done && i < 256; i++) {
    const id = file.byte()
    const section = new Reader(file.take())
    if (id !== 0) continue
    const key = section.take()
    if (key.length !== expected.length || !expected.every((v, k) => key[k] === v)) continue
    const size = section.data.length - section.pos
    if (found || size > limit) return
    found = section.take(size)
  }
  if (file.done) return found
}
