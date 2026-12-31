// Cross-check the fixtures and optional *trusted* solution directories with
// the unmodified native omsim CLI. Never run uploads through native code.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { puzzles } from '../src/catalog.js'
import { prepare } from '../src/solution.js'
import { verify } from '../src/verify.js'

const module = new WebAssembly.Module(readFileSync('src/omsim.wasm'))
const temp = mkdtempSync(join(tmpdir(), 'om-verify-'))
const cli = join(temp, 'omsim')
const checks = ['cabinet violations', 'track self-overlap', 'overlap']
const scores = ['cycles', 'cost', 'area', 'instructions', 'number of track segments']

function metrics(file, names) {
  const args = ['-f', temp, ...names.flatMap(name => ['-m', name]), '--', file]
  const text = execFileSync(cli, args, { encoding: 'utf8' })
  return text.trimEnd().split('\n').map((line, i) => {
    const [name, value] = line.split(': ')
    assert.equal(name, names[i])
    return Number(value)
  })
}

function native(file) {
  const failed = metrics(file, checks).findIndex(n => n !== 0)
  if (failed >= 0) return { error: checks[failed] }
  const [C, G, A, I, tracks] = metrics(file, scores)
  return { score: { C, G, A, I, T: tracks === 0 } }
}

try {
  execFileSync('scripts/build-wasm.sh', ['--native', cli], { stdio: 'inherit' })
  for (const [id, puzzle] of puzzles) writeFileSync(join(temp, id + '.puzzle'), puzzle.bytes)
  const durations = []
  let rejected = 0
  for (const cwd of ['test/fixtures', ...process.argv.slice(2)]) {
    const samples = globSync('**/*.solution', { cwd })
    assert.ok(samples.length, 'no samples in ' + cwd)
    for (const name of samples) {
      const file = join(cwd, name)
      const bytes = readFileSync(file)
      // Official IDs always have a one-byte v7 length. Skip community puzzles.
      if (!puzzles.has(bytes.subarray(5, 5 + bytes[4]).toString())) continue
      const { puzzleId, canonical } = prepare(bytes)
      const expected = native(file)
      const start = performance.now()
      const actual = verify(module, puzzles.get(puzzleId).bytes, canonical)
      durations.push(performance.now() - start)
      assert.deepEqual(actual, expected, file)
      if (actual.error) rejected++
    }
  }
  durations.sort((a, b) => a - b)
  const times = [50, 95, 99, 100].map(p =>
    durations[Math.ceil(durations.length * p / 100) - 1].toFixed(3))
  console.log(`${durations.length} matched (${rejected} rejected)`)
  console.log('Local Wasm p50/p95/p99/max (ms)', times.join(' / '))
} finally {
  rmSync(temp, { recursive: true, force: true })
}
