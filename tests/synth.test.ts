import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { compileSynth } from '../src/synth.ts'

function sample(formula: string) {
  const bytes = compileSynth(formula)
  assert.ok(WebAssembly.validate(bytes))
  const module = new WebAssembly.Module(bytes)
  assert.deepEqual(WebAssembly.Module.imports(module), [
    { module: 'Math', name: 'sin', kind: 'function' },
    { module: 'Math', name: 'cos', kind: 'function' },
  ])
  assert.deepEqual(WebAssembly.Module.exports(module), [{ name: 'sample', kind: 'function' }])
  const instance = new WebAssembly.Instance(module, { Math: { sin: Math.sin, cos: Math.cos } })
  return instance.exports.sample as (t: number, d: number, v: number) => number
}

test('synth compiles deterministic f64 expressions with precedence and bounded math imports', () => {
  const flute = 'sin(t*440*2*pi) / (1 + d) + .5 * cos(v)'
  assert.deepEqual(compileSynth(flute), compileSynth(flute))
  const play = sample(flute)
  for (const t of [0, 0.0001, 0.003, 1, 1000]) {
    assert.equal(play(t, 3, 5), Math.sin(t * 440 * 2 * Math.PI) / 4 + 0.5 * Math.cos(5))
  }
  assert.equal(sample('min(7, max(abs(-t), sqrt(d))) + floor(v)')(2, 9, -1.5), 1)
  assert.equal(sample('-(2 + 3) * -2 - 8 / 2 / 2 - 3')(0, 0, 0), 5)
  assert.equal(sample('1 - 2 - 3')(0, 0, 0), -4)
})

test('synth enforces limits even with nested calls, long literals and multibyte section lengths', () => {
  const six = Array(6).fill('sin(t)').join('+')
  assert.equal(sample(six)(0, 0, 0), 0)
  assert.throws(() => compileSynth(six + '+cos(v)'), /trig/)
  const full = '-' + Array(32).fill('1').join('+')
  assert.equal(sample(full)(0, 0, 0), 30)
  assert.throws(() => compileSynth('-' + full), /64/)
  assert.throws(() => compileSynth('('.repeat(40) + '1' + ')'.repeat(40)), /nest/)
  assert.throws(() => compileSynth('1'.repeat(221)))
  assert.equal(sample(' '.repeat(219) + 'd')(0, 11, 0), 11)
})

test('incomplete expressions, unknown identifiers and non-math syntax fail closed', () => {
  for (const malformed of [
    '',
    ' ',
    '.',
    '.2.3',
    '1e10',
    '++3',
    't v',
    '(t',
    ')',
    'sin',
    'min(t)',
    'cos(t,d)',
    'floor()',
    '(1,2)',
    'v/',
    'foo(t)',
    't;',
    'Math.sin(t)',
    'sin(t) /* hi */',
    'fetch("x")',
    'constructor',
    '__proto__',
    'toString',
    'this',
    '🌍',
    '\0',
    't\u00a0+1',
    'Infinity',
  ])
    assert.throws(() => compileSynth(malformed), JSON.stringify(malformed))
})
