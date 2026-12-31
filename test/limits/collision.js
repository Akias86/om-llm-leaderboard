// Slow default-limit regression. The P020 fixture moves the repeating output
// of jinyou-archive's 165G 49C solution to (40, 50) so its chain keeps growing.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { puzzles } from '../../src/catalog.js'
import { prepare } from '../../src/solution.js'
import { verify } from '../../src/verify.js'

const module = new WebAssembly.Module(readFileSync(new URL('../../src/omsim.wasm', import.meta.url)))
const { puzzleId, canonical } = prepare(readFileSync(new URL('P020.solution', import.meta.url)))
const start = performance.now()
const { error } = verify(module, puzzles.get(puzzleId).bytes, canonical)
assert.match(error, /maximum number of collision checks/)
console.log(puzzleId, error, Math.round(performance.now() - start), 'ms')
