import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { puzzles } from '../src/catalog.js'
import { prepare } from '../src/solution.js'
import { verify } from '../src/verify.js'

const module = new WebAssembly.Module(readFileSync(new URL('../src/omsim.wasm', import.meta.url)))
const fixture = name => readFileSync(new URL(`./fixtures/${name}.solution`, import.meta.url))
function run(bytes, options) {
  const { puzzleId, canonical } = prepare(bytes)
  return verify(module, puzzles.get(puzzleId).bytes, canonical, options)
}

// P007 and P296 are om-record-analyzer's looping and post-win-collision samples.
// The tracked and overlapping P007s come from omsim/test/solution/jinyou-archive.
// P204 is a new 3-arm production fixture recycling lead on a rejection glyph.
for (const [name, score] of [
  ['P007', { C: 143, G: 40, A: 12, I: 6, T: true }],
  ['P007-dominated', { C: 163, G: 230, A: 726, I: 22, T: false }],
  ['P204', { C: 151, G: 100, A: 34, I: 258, T: true }],
  ['P296', { C: 29, G: 470, A: 235, I: 109, T: true }],
]) {
  test(`${name}: compute CGAIT at first victory even with a forged saved score`, () => {
    const original = fixture(name)
    assert.deepEqual(run(original), { score })
    const tampered = Buffer.from(original)
    const start = 10 + original[9] + 4 // v7 short title and four stored metrics
    for (let i = 0; i < 4; i++) tampered.writeUInt32LE(0xffffffff, start + 8 * i + 4)
    assert.deepEqual(run(tampered), { score })
  })
}

test('victory at 29 takes precedence over a later collision at 39, limits are inclusive', () => {
  const input = fixture('P296')
  assert.equal(run(input, { cycleLimit: 29, collisionCheckLimit: 934382n }).score.C, 29)
  assert.match(run(input, { cycleLimit: 28 }).error, /cycle limit/)
  assert.match(run(input, { collisionCheckLimit: 934381n }).error, /collision checks/)
})

test('the default limit accepts victory on cycle 150000 and rejects 150001', () => {
  const input = fixture('P007')
  input.writeUInt32LE(6520, 107) // 23 complete periods of 6521 cycles
  input.writeUInt32LE(16, 102)
  assert.equal(run(input).score.C, 150000)
  input.writeUInt32LE(17, 102)
  assert.match(run(input).error, /cycle limit/)
  assert.equal(run(input, { cycleLimit: 150001 }).score.C, 150001)
})

test('reject initial overlap, collisions before victory, and production cabinet violations', () => {
  assert.equal(run(fixture('P007-overlap'), { cycleLimit: 1 }).error, 'overlap')
  const collision = fixture('P007')
  collision[91] = 'p'.charCodeAt(0) // reverse the first pivot
  assert.match(run(collision).error, /collision during motion/)
  const outside = fixture('P204')
  outside.writeInt32LE(10, outside.indexOf('input') + 6)
  assert.equal(run(outside).error, 'cabinet violations')
})

test('Wasm has no I/O imports and its linear memory is bounded', () => {
  assert.deepEqual(WebAssembly.Module.imports(module), [
    { module: 'env', name: 'out_of_memory', kind: 'function' },
    { module: 'env', name: 'emscripten_notify_memory_growth', kind: 'function' },
  ])
  const wasm = new WebAssembly.Instance(module, {
    env: { emscripten_notify_memory_growth() {}, out_of_memory() {} },
  })
  assert.throws(() => wasm.exports.memory.grow(48 * 16), RangeError)
  const oversized = new Uint8Array(49 * 1024 * 1024)
  assert.deepEqual(verify(module, puzzles.get('P007').bytes, oversized),
    { error: 'simulation memory limit' })
  assert.throws(() => verify(null, puzzles.get('P007').bytes, fixture('P007')), TypeError)
})

test('local synchronous simulation accepts 30 seconds exactly, but not a millisecond more', t => {
  const times = [0, 30000, 40000, 70001]
  t.mock.method(performance, 'now', () => times.shift())
  assert.equal(run(fixture('P007')).score.C, 143)
  assert.equal(run(fixture('P007')).error, 'simulation exceeded 30s CPU limit')
})
