import assert from 'node:assert/strict'
import test from 'node:test'
import { puzzles } from '../src/catalog.js'
import { draw, roundAt, WEEK, weekStart, Weekly } from '../src/weekly.js'
import { ledger } from './ledger.js'

const start = Date.parse('2026-12-28T00:00:00+08:00')
const base = 'https://drand.cloudflare.com/public/'
const randomness = '4fdb9c2a7ea408462fbcf9a74c4c8654170aab65edd4c08c15f6e6bdfefc8740'
const words = (...values) => values.map(v => v.toString(16).padStart(4, '0')).join('').padEnd(64, '0')

test('Monday midnight in Beijing selects a fixed drand round across the year boundary', async () => {
  assert.equal(weekStart(start - 1), start - WEEK)
  assert.equal(weekStart(start), start)
  assert.equal(weekStart(start + WEEK - 1), start)
  assert.equal(weekStart(start + WEEK), start + WEEK)
  assert.equal(roundAt(start), 6765206)
  assert.equal(roundAt(start + WEEK), 6765206 + 20160)
  assert.deepEqual(await draw(randomness, []), { puzzleId: 'P262', order: 'ICGA' })
})

test('each puzzle type has the prescribed permutation, position and trackless weights', async () => {
  const ids = [...puzzles.keys()].sort()
  for (const type of ['normal', 'polymer', 'production']) {
    const id = ids.findIndex(key => puzzles.get(key).type === type)
    const positions = [0, 0, 0, 0]
    const permutations = new Set()
    for (let p = 0; p < 6; p++) {
      for (let i = 0; i < 10; i++) {
        for (let t = 0; t < 5; t++) {
          const seed = type === 'production' ? words(id, p, t) : words(id, p, i, t)
          const { order, puzzleId } = await draw(seed, [])
          assert.equal(puzzleId, ids[id])
          assert.equal(order.startsWith('T'), t === 0)
          const metrics = order.replace(/^T/, '')
          assert.equal([...metrics].sort().join(''), type === 'production' ? 'CGI' : 'ACGI')
          positions[metrics.indexOf('I')]++
          permutations.add(metrics)
        }
      }
    }
    assert.deepEqual(positions, type === 'production' ? [100, 100, 100, 0] : [30, 60, 90, 120])
    assert.equal(permutations.size, type === 'production' ? 6 : 24)
  }
  // Ignore a word in the incomplete bucket, even if it was the first word.
  assert.deepEqual(await draw(words(65535, 0, 0, 9, 1), []), { puzzleId: 'P007', order: 'CGAI' })
  assert.deepEqual(await draw('f'.repeat(64), []), { puzzleId: 'P247', order: 'GCIA' })
})

test('concurrent draws use latest only for the exact round and never redraw after restart', async t => {
  const store = ledger(t)
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ round: 6765206, randomness }))
  const weekly = new Weekly(store, start + WEEK - 1)
  assert.equal(await weekly.get(start - WEEK), null)
  const results = await Promise.all(Array.from({ length: 10 }, () => weekly.get(start)))
  for (const result of results) assert.deepEqual(result, {
    startsAt: start, endsAt: start + WEEK, puzzleId: 'P262', order: 'ICGA', round: 6765206, randomness,
  })
  assert.deepEqual(await new Weekly(store, start + WEEK).get(start), results[0])
  assert.deepEqual(fetch.mock.calls.map(c => c.arguments[0]), [base + 'latest'])
})

test('late triggers fill gaps in order, excluding only the last four draws', async t => {
  const store = ledger(t)
  const weekly = new Weekly(store, start)
  const urls = []
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(url)
    const round = url.endsWith('latest') ? 9000000 : Number(url.split('/').at(-1))
    return Response.json({ round, randomness: words(0) })
  })
  const [current, previous] = await Promise.all([weekly.get(start + 5 * WEEK), weekly.get(start + 4 * WEEK)])
  const ids = [...puzzles.keys()].sort().slice(0, 5)
  assert.equal(current.puzzleId, ids[0])
  assert.equal(previous.puzzleId, ids[4])
  assert.deepEqual(store.rows('SELECT puzzleId FROM weekly ORDER BY startsAt').map(r => r.puzzleId), [...ids, ids[0]])
  assert.deepEqual(urls, Array.from({ length: 6 }, (_, i) =>
    [base + 'latest', base + roundAt(start + i * WEEK)]).flat())
})

test('an unavailable or malformed round never changes the challenge or blocks the previous week', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const store = ledger(t)
  let weekly = new Weekly(store, start)
  const replies = [
    new Response(null, { status: 503 }), Response.json({ round: roundAt(start) + 1, randomness }),
    Response.json({ round: roundAt(start), randomness }),
    Response.json({ round: roundAt(start + WEEK), randomness: 'bad' }), new Response('invalid'),
    null, Response.json({ round: roundAt(start + WEEK), randomness }),
  ]
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    const response = replies.shift()
    if (!response) throw new Error('network error')
    return response
  })
  assert.equal(await weekly.get(start), undefined)
  assert.equal(await weekly.get(start), undefined)
  assert.equal(fetch.mock.callCount(), 2)
  assert.deepEqual(store.rows('SELECT * FROM weekly'), [])
  t.mock.timers.tick(WEEK)
  weekly = new Weekly(store, start + WEEK)
  assert.equal(await weekly.get(start + WEEK), undefined)
  assert.equal((await weekly.get(start)).round, roundAt(start))
  assert.equal(fetch.mock.callCount(), 5)
  t.mock.timers.tick(5000)
  assert.equal((await weekly.get(start + WEEK)).round, roundAt(start + WEEK))
  assert.equal(fetch.mock.callCount(), 7)
})
