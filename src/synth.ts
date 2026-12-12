// Fixed WebAssembly ABI. Only the straight-line f64 instructions emitted below
// vary between worlds. No module bytes, import names or indices come from links.
const f64 = 0x7c
const call = 0x10
const localGet = 0x20
const constant = 0x44
const negate = 0x9a
const vars = new Map([
  ['t', 0],
  ['d', 1],
  ['v', 2],
])
const unary = new Map([
  ['abs', 0x99],
  ['floor', 0x9c],
  ['sqrt', 0x9f],
])
const binary = new Map([
  ['min', 0xa4],
  ['max', 0xa5],
])
const trig = new Map([
  ['sin', 0],
  ['cos', 1],
])
const infix = new Map<string, [precedence: number, opcode: number]>([
  ['+', [1, 0xa0]],
  ['-', [1, 0xa1]],
  ['*', [2, 0xa2]],
  ['/', [2, 0xa3]],
])

// WebAssembly sections and function bodies use unsigned LEB128 lengths.
function sized(bytes: number[]) {
  let n = bytes.length
  const prefix: number[] = []
  while (n >= 128) {
    prefix.push(128 | (n & 127))
    n >>>= 7
  }
  return [...prefix, n, ...bytes]
}

const name = (s: string) => sized([...s].map((c) => c.charCodeAt(0)))
const header = [
  0,
  97,
  115,
  109,
  1,
  0,
  0,
  0,
  // Types 0 and 1 are the trigonometric imports and sample respectively.
  1,
  ...sized([2, 0x60, 1, f64, 1, f64, 0x60, 3, f64, f64, f64, 1, f64]),
  2,
  ...sized([2, ...name('Math'), ...name('sin'), 0, 0, ...name('Math'), ...name('cos'), 0, 0]),
  3,
  ...sized([1, 1]),
  7,
  ...sized([1, ...name('sample'), 0, 2]),
]

export function compileSynth(formula: string): Uint8Array<ArrayBuffer> {
  if (typeof formula !== 'string' || formula.length > 220 || !/^[\x20-\x7e\t\n\r]+$/.test(formula))
    throw new Error('Use 1–220 ASCII characters in the sound formula.')

  // Keep invalid punctuation as tokens so the parser must consume every character.
  const tokens = formula.match(/[A-Za-z]+|\d+(?:\.\d*)?|\.\d+|\S/g) ?? []
  const code: number[] = []
  let index = 0,
    instructions = 0,
    calls = 0

  function emit(op: number, ...args: number[]) {
    if (++instructions > 64) throw new Error('Use at most 64 operations including values.')
    if (op === call && ++calls > 6) throw new Error('Use at most 6 trigonometric calls.')
    code.push(op, ...args)
  }

  function expect(token: string) {
    if (tokens[index++] !== token) throw new Error(`Expected “${token}” in the sound formula.`)
  }

  // Precedence climbing emits operands before their op, in WASM stack order.
  function expression(minimum: number, depth: number) {
    if (depth > 24) throw new Error('Sound formula is nested too deeply.')
    const token = tokens[index++]
    if (token === '-') {
      expression(3, depth + 1)
      emit(negate)
    } else if (token === '(') {
      expression(0, depth + 1)
      expect(')')
    } else if (vars.has(token)) {
      emit(localGet, vars.get(token)!)
    } else if (token === 'pi' || Number.isFinite(Number(token))) {
      const bytes = new Uint8Array(8)
      new DataView(bytes.buffer).setFloat64(0, token === 'pi' ? Math.PI : Number(token), true)
      emit(constant, ...bytes)
    } else if (trig.has(token) || unary.has(token) || binary.has(token)) {
      expect('(')
      expression(0, depth + 1)
      if (binary.has(token)) {
        expect(',')
        expression(0, depth + 1)
        emit(binary.get(token)!)
      } else if (trig.has(token)) emit(call, trig.get(token)!)
      else emit(unary.get(token)!)
      expect(')')
    } else throw new Error('Expected a number, variable or math function in the sound formula.')

    while (true) {
      const op = infix.get(tokens[index])
      if (!op || op[0] < minimum) return
      index++
      expression(op[0] + 1, depth + 1)
      emit(op[1])
    }
  }

  expression(0, 0)
  if (index !== tokens.length) throw new Error('Unexpected text after the sound formula.')
  const body = sized([0, ...code, 0x0b]) // no locals, expression, end
  return new Uint8Array([...header, 10, ...sized([1, ...body])])
}
