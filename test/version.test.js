import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { VERSION } from '../src/queue.js'

test('fingerprint version tracks verifier and official puzzle bytes', () => {
  const hash = file => createHash('sha256').update(readFileSync(new URL('../src/' + file, import.meta.url)))
    .digest('hex').slice(0, 16)
  assert.equal(VERSION, 'v1:' + hash('omsim.wasm') + ':' + hash('puzzles.json') + ':150000:20000000000:30000')
})
