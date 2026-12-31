import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { MAX_SOLUTION_BYTES, prepare, fingerprint, equalBytes } from '../src/solution.js'

const original = readFileSync(new URL('./fixtures/P007.solution', import.meta.url))
// P007 has a two-byte title, four scores and an arm at byte 52.
const arm = original.subarray(52, 116)
const machine = original.subarray(48)
function edit(offset, value, length = 4) {
  const copy = Buffer.from(original)
  copy.writeUIntLE(value, offset, length)
  return copy
}

test('canonical v7 leaves the original intact and strips only title and stored scores', async () => {
  const saved = Buffer.from(original)
  const { puzzleId, canonical } = prepare(original)
  assert.equal(puzzleId, 'P007')
  assert.deepEqual(original, saved)
  assert.deepEqual(canonical, new Uint8Array(Buffer.concat([original.subarray(0, 9), Buffer.alloc(5), machine])))
  const renamed = Buffer.concat([
    original.subarray(0, 9), Buffer.from([0x80, 1]), Buffer.alloc(128, 65), original.subarray(12),
  ])
  const hash = await fingerprint(canonical, 'rules1')
  assert.match(hash, /^[a-f0-9]{64}$/)
  for (const other of [renamed, edit(20, 0), edit(36, 0xffffffff), canonical]) {
    const normalized = prepare(other).canonical
    assert.ok(equalBytes(canonical, normalized))
    assert.equal(await fingerprint(normalized, 'rules1'), hash)
  }
  assert.notEqual(await fingerprint(canonical, 'rules2'), hash)
})

test('puzzle, position, instruction time and opcode distinguish simulations', async () => {
  const { canonical } = prepare(original)
  for (const changed of [edit(8, 56, 1), edit(58, 1), edit(82, 6), edit(86, 114, 1)]) {
    const other = prepare(changed).canonical
    assert.ok(!equalBytes(canonical, other))
    assert.notEqual(await fingerprint(canonical, 'v'), await fingerprint(other, 'v'))
  }
  assert.ok(!equalBytes(canonical, canonical.subarray(1)))
})

test('reject all truncations and malformed headers before simulation', () => {
  for (let n = 0; n < original.length; n++) assert.throws(() => prepare(original.subarray(0, n)))
  assert.throws(() => prepare(new Uint8Array(MAX_SOLUTION_BYTES + 1)), /size/)
  assert.throws(() => prepare(Buffer.concat([original, Buffer.of(0)])), /trailing/)
  assert.throws(() => prepare(edit(0, 6)), /version/)
  assert.throws(() => prepare(edit(9, 0xffffffff)), /string length/)
  assert.throws(() => prepare(edit(12, 3)), /score count/)
  assert.throws(() => prepare(edit(16, 2)), /score tag/)
  assert.throws(() => prepare(edit(48, 10000)), /part count/)
})

test('validate parts, offsets and instruction tapes even if scores claim success', () => {
  assert.throws(() => prepare(edit(53, 0)), /part type/)
  assert.throws(() => prepare(edit(57, 0, 1)), /part type/)
  assert.throws(() => prepare(edit(58, 16383)), /coordinate/) // y=1, z=-16384
  assert.throws(() => prepare(edit(66, 4)), /arm length/)
  assert.throws(() => prepare(edit(78, 100000)), /instruction count/)
  assert.throws(() => prepare(edit(82, 1)), /instruction index/)
  assert.throws(() => prepare(edit(86, 0, 1)), /unknown instruction/)
  assert.throws(() => prepare(edit(107, 100000)), /instruction span/)
  const sparse = Buffer.from(arm)
  sparse.writeUInt32LE(99999, 107 - 52)
  const header = edit(48, 42).subarray(0, 52)
  assert.throws(() => prepare(Buffer.concat([header, ...Array(42).fill(sparse)])), /tapes too large/)
})

test('reject duplicate inputs, disconnected tracks and unpaired pipes', () => {
  const header = edit(48, 6)
  const added = part => Buffer.concat([header, part])
  assert.throws(() => prepare(added(original.subarray(116, 151))), /duplicate input/)
  const part = Buffer.concat([Buffer.from('\x05track\x01'), Buffer.alloc(24)])
  const path = Buffer.alloc(24)
  path.writeUInt32LE(2)
  assert.throws(() => prepare(added(Buffer.concat([part, path]))), /repeated path hex/)
  path.writeUInt32LE(2, 12)
  assert.throws(() => prepare(added(Buffer.concat([part, path]))), /non-adjacent/)
  path.writeUInt32LE(1, 12)
  assert.equal(prepare(added(Buffer.concat([part, path]))).puzzleId, 'P007')
  const pipe = Buffer.concat([Buffer.from('\x04pipe\x01'), Buffer.alloc(32), path.subarray(0, 20)])
  assert.throws(() => prepare(added(pipe)), /unpaired pipe/)
})
