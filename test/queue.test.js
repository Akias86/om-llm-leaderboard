import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { ledger } from './ledger.js'
import { puzzles } from '../src/catalog.js'
import { Ledger } from '../src/ledger.js'
import { LIMITS, reserve, SEGMENT } from '../src/usage.js'
import { Queue } from '../src/queue.js'
import { prepare } from '../src/solution.js'
import { parseBatch } from '../src/submission.js'
import { CPU_TIMEOUT, verifierPool, verify } from '../src/verify.js'

const wasm = new WebAssembly.Module(readFileSync(new URL('../src/omsim.wasm', import.meta.url)))
const simulate = (id, bytes) => verify(wasm, puzzles.get(id).bytes, bytes)
const fixture = name => readFileSync(new URL(`./fixtures/${name}.solution`, import.meta.url))
const statuses = batch => batch.results.map(item => item.status)
const pending = store => store.rows('SELECT id FROM pending ORDER BY id').map(row => row.id)

async function receive(queue, ...files) {
  const form = new FormData()
  for (const [index, file] of files.entries()) {
    const bytes = typeof file === 'string' ? fixture(file) : file
    form.append(`solution[${index}]`, new Blob([bytes]), 'upload.solution')
    form.append(`author[${index}]`, `private-${index}`)
    form.append(`comment[${index}]`, `comment-${index}`)
  }
  const request = new Request('https://test/submissions', { method: 'POST', body: form })
  const type = request.headers.get('content-type')
  const body = await request.arrayBuffer()
  const items = await parseBatch(body, type, files.length)
  const meta = queue.ledger.describe(items, body.byteLength)
  return queue.add(queue.ledger.enqueue(type, body, meta), meta)
}

test('concurrent copies share one simulation, even across batches and after retirement', async t => {
  const store = ledger(t)
  const copy = prepare(fixture('P007-dominated')).canonical
  const gate = Promise.withResolvers()
  let calls = 0, waiters = 0
  const queue = new Queue(store, (id, bytes) => {
    calls++
    const result = simulate(id, bytes)
    // Hold the RPC until all three consumers have joined, regardless of digest order.
    return { then(resolve, reject) {
      if (++waiters === 3) gate.resolve()
      gate.promise.then(() => resolve(result), reject)
    } }
  })
  const first = await receive(queue, 'P007-dominated', copy)
  const second = await receive(queue, copy)
  const [a, b] = await Promise.all([queue.start(first), queue.start(second)])
  assert.equal(calls, 1)
  assert.deepEqual(statuses(a), ['SUCCESS', 'ALREADY_PRESENT'])
  assert.deepEqual(b.results, [a.results[1]])
  assert.equal(b.results[0].id, a.results[0].id)
  assert.equal(queue.running.size, 0)

  const next = new Queue(store, (id, bytes) => { calls++; return simulate(id, bytes) })
  assert.deepEqual(statuses(await next.start(await receive(next, copy))), ['ALREADY_PRESENT'])
  assert.deepEqual(statuses(await next.start(await receive(next, 'P007'))), ['SUCCESS'])
  assert.deepEqual(statuses(await next.start(await receive(next, copy))), ['NOTHING_BEATEN'])
  assert.equal(calls, 2)
  const original = store.rows('SELECT * FROM records WHERE id=?', a.results[0].id)[0]
  assert.equal(original.active, 0)
  assert.equal(original.author, 'private-0')
  assert.deepEqual(Buffer.from(original.original), fixture('P007-dominated'))
})

test('a slow cross-puzzle batch blocks later improvements only on shared puzzles', async t => {
  const store = ledger(t)
  const slow = Promise.withResolvers(), fast = Promise.withResolvers()
  const queue = new Queue(store, async (id, bytes) => {
    if (id === 'P204') await slow.promise
    const result = simulate(id, bytes)
    if (id === 'P007' && result.score.C === 143) fast.resolve()
    return result
  })
  const first = await receive(queue, 'P007-dominated', 'P204')
  const later = await receive(queue, 'P007')
  const result = queue.start(later)
  await fast.promise
  assert.deepEqual(statuses(await queue.start(await receive(queue, 'P296'))), ['SUCCESS'])
  assert.deepEqual(pending(store), [first.id, later.id])
  assert.deepEqual(store.current('P007'), [])
  assert.deepEqual(store.current('P204'), [])
  slow.resolve()
  assert.deepEqual(statuses(await result), ['SUCCESS'])
  assert.deepEqual(pending(store), [])
  assert.equal(store.current('P204').length, 1)
  const page = store.history('P007', Number.MAX_SAFE_INTEGER, 1)
  const older = store.history('P007', page.nextBefore, 1)
  assert.deepEqual([...page.records, ...older.records].map(r => [r.score.C, r.active]),
    [[143, true], [163, false]])
  assert.equal(older.nextBefore, null)
  assert.ok(!('author' in older.records[0]))
})

test('unfiltered history pages across puzzles, including retired but never rejected submissions', async t => {
  const store = ledger(t)
  const queue = new Queue(store, simulate)
  const publish = async (...files) => queue.start(await receive(queue, ...files))
  await publish('P007-dominated')
  const mixed = await publish('P007', 'P204', 'P007-overlap')
  assert.deepEqual(statuses(mixed), ['SUCCESS', 'SUCCESS', 'FAILURE'])
  const page = store.history(null, null, 2)
  assert.equal(page.puzzle, null)
  assert.deepEqual(page.records.map(r => [r.puzzleId, r.id, r.active]), [['P204', 3, true], ['P007', 2, true]])
  assert.equal(page.nextBefore, 2)
  await publish('P296')
  const older = store.history(null, page.nextBefore, 2)
  assert.equal(older.nextBefore, null)
  assert.deepEqual(older.records.map(r => [r.puzzleId, r.id, r.active]), [['P007', 1, false]])
  assert.deepEqual(Object.keys(older.records[0]).sort(), ['active', 'comment', 'enteredAt', 'file', 'id', 'puzzleId', 'score'])
  assert.deepEqual(store.history('P007', null, 2).records, [page.records[1], older.records[0]])
})

test('weekly rankings use successful publications, including retired records, with optional authors', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const store = ledger(t)
  const queue = new Queue(store, simulate)
  const week = { puzzleId: 'P007', order: 'CGAI', startsAt: 1000, endsAt: 1002 }
  const first = await queue.start(await receive(queue, 'P007-dominated', 'P204', 'P007-overlap'))
  assert.deepEqual(statuses(first), ['SUCCESS', 'SUCCESS', 'FAILURE'])
  const second = await queue.start(await receive(queue, 'P007', 'P007'))
  assert.deepEqual(statuses(second), ['SUCCESS', 'ALREADY_PRESENT'])
  const best = { rank: 1, id: 3, score: second.results[0].score }
  const older = { rank: 2, id: 1, score: first.results[0].score }
  assert.deepEqual(store.weeklyRankings(week, true), [best, older].map(r => ({ ...r, author: 'private-0' })))
  assert.deepEqual(store.weeklyRankings(week), [best, older])
  assert.deepEqual(store.weeklyRankings({ ...week, order: 'TCGAI' }), [best])
  assert.deepEqual(store.weeklyRankings({ ...week, endsAt: 1001 }), [{ ...older, rank: 1 }])
  assert.deepEqual(store.weeklyRankings({ ...week, startsAt: 1001 }), [best])
  assert.deepEqual(store.weeklyRankings({ ...week, startsAt: 1002, endsAt: 1004 }), [])
  assert.ok(store.history(null, null, 10).records.every(r => !('author' in r)))
  assert.ok(store.changes(0).changes.every(change => !('author' in change.record)))
  store.sql.exec('DROP TABLE publications')
  assert.deepEqual(new Ledger(store.storage).weeklyRankings({ ...week, startsAt: 1001 }), [best])
})

test('simulation failure preserves both pending requests and restart honors original order', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const store = ledger(t)
  const queue = new Queue(store, async (id, bytes) => {
    if (id === 'P204') throw new Error('RPC interrupted')
    return simulate(id, bytes)
  })
  const first = await receive(queue, 'P007-dominated', 'P204')
  const later = await receive(queue, 'P007')
  await assert.rejects(queue.start(later), /RPC interrupted/)
  assert.deepEqual(pending(store), [first.id, later.id])
  assert.equal(store.rows('SELECT * FROM records').length, 0)
  assert.equal(queue.running.size, 0)

  const restored = new Queue(new Ledger(store.storage), simulate)
  await restored.restore()
  await assert.rejects(restored.start(restored.jobs.get(later.id)), /awaiting recovery/)
  assert.equal(restored.jobs.get(first.id).retryAt, 301000)
  t.mock.timers.tick(300000)
  await restored.start(restored.jobs.get(later.id))
  assert.deepEqual(store.rows('SELECT puzzleId FROM records ORDER BY id').map(r => r.puzzleId),
    ['P007', 'P204', 'P007'])
  assert.deepEqual(pending(store), [])
})

test('a failed second insert rolls back first-puzzle edits and cleanup, then retries once', async t => {
  const store = ledger(t)
  const queue = new Queue(store, simulate)
  await queue.start(await receive(queue, 'P007-dominated'))
  const old = store.current('P007')
  const summary = store.allChampions()
  const batch = await receive(queue, 'P007', 'P204')
  store.sql.exec(`CREATE TRIGGER conflict BEFORE INSERT ON records WHEN NEW.puzzleId='P204'
    BEGIN SELECT RAISE(ABORT, 'injected conflict'); END`)
  await assert.rejects(queue.start(batch), /injected conflict/)
  assert.equal(store.allChampions(), summary)
  assert.deepEqual(store.changes(old[0].enteredAt), { cursor: old[0].enteredAt, changes: [] })
  assert.deepEqual(store.current('P007'), old)
  assert.equal(store.rows('SELECT * FROM records').length, 1)
  assert.deepEqual(pending(store), [batch.id])
  store.sql.exec('DROP TRIGGER conflict')
  assert.deepEqual(statuses(await queue.start(batch)), ['SUCCESS', 'SUCCESS'])
  const updated = store.allChampions()
  for (const id of ['P007', 'P204']) {
    const [{ id: winner, score }] = store.current(id)
    assert.deepEqual(updated.puzzles.find(p => p.id === id).records, [{ id: winner, score }])
  }
  assert.deepEqual(pending(store), [])
  assert.throws(() => store.publish(batch.id, []), /no longer pending/)
  assert.equal(store.rows('SELECT * FROM records').length, 3)
})

test('frontier sync uses a durable cursor per publication and cancels intermediate changes', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const store = ledger(t)
  const queue = new Queue(store, simulate)
  assert.deepEqual(store.changes(0), { cursor: 0, changes: [] })
  await queue.start(await receive(queue, 'P296'))
  const { cursor: start, changes: initial } = store.changes(0)
  await queue.start(await receive(queue, 'P007-dominated'))
  const old = store.changes(start)
  assert.deepEqual(old.changes, [{ type: 'ADD', record: store.current('P007')[0] }])
  assert.ok(old.cursor > start)

  const restored = new Ledger(store.storage)
  const next = new Queue(restored, simulate)
  await next.start(await receive(next, 'P007', 'P204'))
  const delta = restored.changes(old.cursor)
  const { cursor } = delta
  assert.ok(cursor > old.cursor)
  const adds = ['P007', 'P204'].map(p => ({ type: 'ADD', record: restored.current(p)[0] }))
  assert.ok(adds.every(({ record }) => record.enteredAt === cursor))
  assert.deepEqual(delta.changes, [
    { type: 'REMOVE', record: { ...old.changes[0].record, active: false } }, ...adds,
  ])
  assert.deepEqual(restored.changes(start), { cursor, changes: adds })
  await next.start(await receive(next, 'P007', 'P007-dominated', 'P007-overlap'))
  assert.deepEqual(restored.changes(cursor), { cursor, changes: [] })
  assert.deepEqual(restored.changes(old.cursor), delta)

  // A pre-upgrade database has all published records but no retirement journal.
  restored.sql.exec('DROP TABLE publications')
  const upgraded = new Ledger(store.storage)
  assert.deepEqual(upgraded.changes(old.cursor), delta)
  assert.deepEqual(upgraded.changes(start), { cursor, changes: adds })
  assert.deepEqual(upgraded.changes(0), { cursor, changes: [...initial, ...adds] })
})

test('champion summaries include every category, with only unique winning scores in ID order', t => {
  const store = ledger(t)
  const item = (C, G, A, I) => ({
    puzzleId: 'P007', score: { C, G, A, I, T: false },
    comment: 'public', author: 'private', hash: 'hash', original: new Uint8Array(1),
  })
  const submit = (...items) => store.publish(store.enqueue('test', new ArrayBuffer(1)), items)
  const first = item(80, 150, 40, 16)
  submit(first, item(100, 130, 45, 18), item(120, 110, 50, 20))
  const summary = store.allChampions()
  assert.deepEqual(summary.puzzles.map(p => p.id), [...puzzles.keys()])
  assert.equal(new Set(summary.puzzles.map(p => p.group)).size, 33)
  let positions = 0
  for (const puzzle of summary.puzzles) {
    const { id, name, type, collection, group, polymerType } = puzzles.get(puzzle.id)
    assert.ok(group)
    const { manifolds } = store.standings(id)
    const winners = new Set(manifolds.flatMap(m => Object.values(m.champions)))
    const records = store.current(id).filter(r => winners.has(r.id)).map(({ id, score }) => ({ id, score }))
    assert.deepEqual(puzzle, {
      id, name, type, collection, group, ...(type === 'polymer' && { polymerType }), records,
      manifolds: manifolds.map(({ id, champions }) => ({ id, champions })),
    })
    for (const m of puzzle.manifolds) positions += Object.keys(m.champions).length
  }
  assert.equal(positions, 2549)
  const water = summary.puzzles.find(p => p.id === 'P007')
  assert.equal(store.current('P007').length, 3)
  assert.deepEqual(water.records.map(r => r.id), [1, 3])
  assert.equal(water.manifolds[0].champions.TC, null)
  assert.deepEqual(statuses(submit(first)), ['ALREADY_PRESENT'])
  const reads = store.usage.totals.reads
  assert.equal(store.allChampions(), summary)
  assert.equal(store.usage.totals.reads, reads)
})

test('losers and errors are removed, including all-rejected batches', async t => {
  const store = ledger(t)
  let calls = 0
  const queue = new Queue(store, (id, bytes) => { calls++; return simulate(id, bytes) })
  const losers = ['P007-dominated', 'P007-overlap', new Uint8Array()]
  const batch = await receive(queue, ...losers, 'P007')
  assert.deepEqual(statuses(await queue.start(batch)), ['NOTHING_BEATEN', 'FAILURE', 'FAILURE', 'SUCCESS'])
  assert.deepEqual(statuses(await queue.start(await receive(queue, ...losers))),
    ['NOTHING_BEATEN', 'FAILURE', 'FAILURE'])
  assert.equal(calls, 5)
  assert.deepEqual(pending(store), [])
  assert.equal(queue.jobs.size, 0)
  assert.equal(queue.running.size, 0)
  const rows = store.rows('SELECT author, comment, original FROM records')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].author, 'private-3')
  assert.equal(rows[0].comment, 'comment-3')
  assert.deepEqual(Buffer.from(rows[0].original), fixture('P007'))
})

test('a digest hit still checks the original machine and verifier version', async t => {
  const store = ledger(t)
  let calls = 0
  const queue = new Queue(store, (id, bytes) => { calls++; return simulate(id, bytes) })
  const submit = async file => (await queue.start(await receive(queue, file))).results[0]
  const first = await submit('P007-dominated')
  const { fingerprint } = store.rows('SELECT fingerprint FROM records')[0]
  const other = prepare(fixture('P007')).canonical
  assert.equal(store.previous(fingerprint, other), undefined)
  store.sql.exec("UPDATE records SET fingerprint='old-version'")
  assert.equal((await submit('P007-dominated')).id, first.id)
  assert.equal(calls, 2)
  const simple = fixture('P007')
  assert.equal((await submit(simple)).status, 'SUCCESS')
  simple[91] = 'p'.charCodeAt(0)
  assert.equal((await submit(simple)).status, 'FAILURE')
  assert.equal(calls, 4)
})

test('admission stops before storage or daily limits, without blocking recovery or reads', async t => {
  const store = ledger(t)
  const queue = new Queue(store, simulate)
  const job = await receive(queue, 'P007')
  const incoming = reserve(200, 50, 4 * 1024 * 1024)
  for (const key of ['requests', 'reads', 'writes', 'activeMs']) {
    const used = store.usage.totals[key]
    store.usage.totals[key] = LIMITS[key] - incoming[key]
    assert.ok(store.usage.allow([incoming]))
    assert.equal(store.usage.allow([job.reservation, incoming]), false)
    store.usage.totals[key] = used
  }
  store.sql.databaseSize = 950_000_000
  assert.equal(store.usage.allow([incoming]), false)
  assert.equal(store.usage.dailyBudget([incoming]), true)
  assert.deepEqual(pending(store), [job.id])
  assert.deepEqual(statuses(await queue.start(job)), ['SUCCESS'])
  assert.equal(store.history('P007', Number.MAX_SAFE_INTEGER, 10).records.length, 1)
  assert.deepEqual(pending(store), [])
  assert.equal(store.rows('SELECT count(*) AS n FROM records')[0].n, 1)
})

const cpuReset = () => Object.assign(new Error('Durable Object exceeded its CPU time limit and was reset.'),
  { overloaded: true, durableObjectReset: true })

test('CPU reset rejects only matching submissions, releases their slot and unblocks later batches', async t => {
  const store = ledger(t)
  const gate = Promise.withResolvers()
  let slowCalls = 0
  const queue = new Queue(store, verifierPool({
    getByName: () => ({
      async simulate(id, bytes) {
        if (id !== 'P007') return simulate(id, bytes)
        slowCalls++
        await gate.promise
        throw cpuReset()
      },
    }),
  }))
  const batch = await receive(queue, 'P007', 'P204', 'P007')
  const result = queue.start(batch)
  const later = queue.start(await receive(queue, 'P204'))
  assert.deepEqual(statuses(await queue.start(await receive(queue, 'P296'))), ['SUCCESS'])
  gate.resolve()
  const response = await result
  assert.deepEqual(statuses(response), ['FAILURE', 'SUCCESS', 'FAILURE'])
  assert.deepEqual(response.results[0], { status: 'FAILURE', error: 'simulation exceeded 30s CPU limit' })
  assert.deepEqual(response.results[2], response.results[0])
  assert.equal(slowCalls, 1)
  assert.deepEqual(statuses(await later), ['ALREADY_PRESENT'])
  assert.deepEqual(store.current('P007'), [])
  assert.deepEqual(pending(store), [])
  assert.deepEqual(store.rows('SELECT * FROM timeouts'), [])
})

test('timeout survives sibling overload and restart until atomic cleanup', async t => {
  const store = ledger(t)
  const busy = Object.assign(new Error('Durable Object is overloaded.'), { overloaded: true })
  const queue = new Queue(store, verifierPool({
    getByName: () => ({ simulate(id) { throw id === 'P007' ? cpuReset() : busy } }),
  }))
  const batch = await receive(queue, 'P007', 'P204')
  await assert.rejects(queue.start(batch), busy)
  assert.deepEqual(pending(store), [batch.id])
  const restored = new Queue(new Ledger(store.storage), (id, bytes) => {
    assert.equal(id, 'P204')
    return simulate(id, bytes)
  })
  await restored.restore()
  const output = await restored.start(restored.jobs.get(batch.id))
  assert.deepEqual(statuses(output), ['FAILURE', 'SUCCESS'])
  assert.equal(output.results[0].error, CPU_TIMEOUT)
  assert.deepEqual(store.rows('SELECT * FROM timeouts'), [])
})

test('a queued solution uses a free verifier while a separate simulation times out', async () => {
  const gate = Promise.withResolvers()
  const slots = []
  const run = verifierPool({
    getByName(slot) {
      slots.push(slot)
      return { async simulate(id) {
        if (id === 'slow') await gate.promise
        return { score: id }
      } }
    },
  })
  const first = run('slow')
  const other = [run(1), run(2), run(3)]
  const queued = run(4)
  assert.equal(new Set(slots).size, 4)
  assert.equal(slots.length, 4)
  assert.deepEqual(await queued, { score: 4 })
  assert.notEqual(slots[4], slots[0])
  gate.reject(cpuReset())
  assert.deepEqual(await first, { error: CPU_TIMEOUT })
  assert.deepEqual(await Promise.all(other), [{ score: 1 }, { score: 2 }, { score: 3 }])
})

function machines(n) {
  return Array.from({ length: n }, (_, i) => {
    const b = fixture('P007')
    b.writeUInt32LE(i + 1, 112) // arm serial, distinct inputs with identical scores
    return b
  })
}

async function restart(store, simulate) {
  const queue = new Queue(new Ledger(store.storage), simulate)
  await queue.restore()
  return queue
}

test('one alarm runs one segment, restart skips it and same-puzzle arrivals wait for publication', async t => {
  const store = ledger(t)
  let calls = 0
  const check = (id, bytes) => { calls++; return simulate(id, bytes) }
  const queue = new Queue(store, check)
  const files = machines(SEGMENT * 2 + 1)
  const first = await receive(queue, ...files, files[0], 'P204')
  const later = await receive(queue, 'P204')
  assert.ok(Number.isFinite(await queue.recover()))
  assert.equal(calls, SEGMENT + 1) // later P204 verifies alongside the first segment
  assert.deepEqual(queue.recoveryPlan().ready.map(job => job.id), [first.id])
  assert.deepEqual(pending(store), [first.id, later.id])
  assert.deepEqual(store.current('P007'), [])
  const restored = await restart(store, check)
  const recovery = restored.recover()
  const same = await restored.start(restored.jobs.get(later.id))
  await recovery
  assert.deepEqual(statuses(same), ['ALREADY_PRESENT'])
  assert.equal(calls, files.length + 1)
  assert.equal(store.current('P007').length, 1)
  assert.equal(store.current('P204').length, 1)
  assert.deepEqual(pending(store), [])
  assert.deepEqual(store.rows('SELECT * FROM progress'), [])
})

test('failed recoveries back off independently across restarts without starving other puzzles', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const store = ledger(t)
  const initial = new Queue(store, simulate)
  for (const bytes of machines(4)) await receive(initial, bytes)
  await receive(initial, 'P204')
  const failed = await restart(store, () => { throw new Error('unavailable') })
  assert.equal(await failed.recover(), 2000)
  assert.deepEqual(pending(store), [1, 2, 3, 4, 5])
  const queue = await restart(store, simulate)
  assert.deepEqual(queue.recoveryPlan().ready.map(job => job.id), [5])
  assert.equal(await queue.recover(), 301000)
  assert.equal(store.current('P204').length, 1)
  assert.deepEqual(pending(store), [1, 2, 3, 4])
  assert.deepEqual(queue.recoveryPlan().ready, [])
  t.mock.timers.tick(300000)
  for (let i = 0; i < 4 && queue.jobs.size; i++) await queue.recover()
  assert.deepEqual(pending(store), [])
  assert.deepEqual(store.rows('SELECT * FROM retries'), [])
  assert.equal(store.current('P007').length, 1)
  assert.deepEqual(Buffer.from(store.rows('SELECT original FROM records WHERE puzzleId=?', 'P007')[0].original), machines(1)[0])
})

test('recovery rotates long batches but preserves publication order per puzzle', async t => {
  const store = ledger(t)
  const queue = new Queue(store, simulate)
  const files = machines(4 * (SEGMENT + 1))
  for (let i = 0; i < files.length; i += SEGMENT + 1)
    await receive(queue, ...files.slice(i, i + SEGMENT + 1))
  await receive(queue, 'P204')
  await queue.recover()
  assert.deepEqual(queue.recoveryPlan().ready.map(job => job.id), [5, 1, 2, 3])
  await queue.recover()
  assert.equal(store.current('P204').length, 1)
  for (let i = 0; i < 4 && queue.jobs.size; i++) await queue.recover()
  assert.deepEqual(pending(store), [])
  assert.deepEqual(Buffer.from(store.rows('SELECT original FROM records WHERE puzzleId=?', 'P007')[0].original), files[0])
})

test('recovery reuses a completed segment in a later batch without restarting', async t => {
  const store = ledger(t)
  let calls = 0
  const queue = new Queue(store, (id, bytes) => { calls++; return simulate(id, bytes) })
  const files = machines(4 * (SEGMENT + 1))
  for (let i = 0; i < files.length; i += SEGMENT + 1)
    await receive(queue, ...files.slice(i, i + SEGMENT + 1))
  await receive(queue, prepare(files[0]).canonical)
  await queue.recover()
  assert.equal(calls, 4 * SEGMENT)
  assert.deepEqual(store.current('P007'), [])
  for (let i = 0; i < 6 && queue.jobs.size; i++) await queue.recover()
  assert.equal(calls, files.length)
  assert.deepEqual(pending(store), [])
  assert.equal(queue.staged.size, 0)
  assert.deepEqual(store.rows('SELECT original FROM records').map(r => Buffer.from(r.original)), [files[0]])
})

test('an older checkpoint cannot displace a duplicate still held by a later receipt', async t => {
  const store = ledger(t)
  let calls = 0
  const queue = new Queue(store, (id, bytes) => { calls++; return simulate(id, bytes) })
  const files = machines(2 * SEGMENT)
  const first = await receive(queue, 'P007-overlap', ...files)
  const later = await receive(queue, 'P007-overlap')
  await queue.start(first, true)
  await queue.start(later, true)
  await queue.start(first)
  assert.deepEqual(pending(store), [later.id])
  const last = await queue.start(await receive(queue, 'P007-overlap'))
  assert.deepEqual(last.results, [{ status: 'FAILURE', error: 'overlap' }])
  assert.equal(calls, files.length + 1)
  assert.equal(queue.staged.size, 0)
})

test('a comparison sees progress saved while its batch is decoding', async t => {
  const queue = new Queue(ledger(t), simulate)
  const job = await receive(queue, 'P007', 'P204')
  const [a, b] = ['P007', 'P204'].map(id => prepare(fixture(id)).canonical)
  const first = { hash: 'a', ...simulate('P007', a) }
  const second = { hash: 'b', ...simulate('P204', b) }
  queue.saveProgress(job.id, [first])
  const comparing = queue.stagedResult('a', a)
  queue.saveProgress(job.id, [first, second])
  assert.deepEqual(await queue.stagedResult('b', b), second)
  assert.deepEqual(await comparing, first)
  assert.equal(await queue.stagedResult('a', b), undefined)
})

test('concurrent lookups share one simulation if their checkpoint is removed', async t => {
  const store = ledger(t)
  let calls = 0
  const queue = new Queue(store, (id, bytes) => { calls++; return simulate(id, bytes) })
  const first = await receive(queue, 'P007-overlap', ...machines(SEGMENT))
  await queue.start(first, true)
  const waiting = Promise.withResolvers(), resume = Promise.withResolvers()
  const lookup = queue.stagedResult.bind(queue)
  let lookups = 0
  t.mock.method(queue, 'stagedResult', async (...args) => {
    if (++lookups === 2) waiting.resolve()
    await resume.promise
    return lookup(...args)
  })
  const a = queue.start(await receive(queue, 'P007-overlap'))
  const b = queue.start(await receive(queue, 'P007-overlap'))
  await waiting.promise
  await queue.start(first)
  resume.resolve()
  for (const result of await Promise.all([a, b])) assert.deepEqual(statuses(result), ['FAILURE'])
  assert.equal(calls, SEGMENT + 2)
  assert.deepEqual(pending(store), [])
  assert.equal(queue.running.size, 0)
})

test('recovery budgets segments together, allows smaller jobs and reserves whole publication costs', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 5000 })
  const store = ledger(t)
  const queue = new Queue(store, simulate)
  const big = await receive(queue, ...machines(SEGMENT + 1))
  const small = await receive(queue, 'P204')
  const costs = reserve(SEGMENT, 0, 1)
  const usage = store.usage.totals
  for (const key of ['requests', 'activeMs']) {
    usage[key] = LIMITS[key] - costs[key]
    assert.deepEqual(queue.recoveryPlan().ready, [big])
    usage[key]++
    assert.deepEqual(queue.recoveryPlan().ready, [small])
    usage[key] = 0
  }
  for (const key of ['writes', 'reads']) {
    usage[key] = LIMITS[key] - big.reservation[key] + 1
    assert.deepEqual(queue.recoveryPlan().ready, [small])
    usage[key] = 0
  }
  usage.requests = LIMITS.requests - 1
  assert.equal(await queue.recover(), 86_400_000)
  assert.deepEqual(pending(store), [big.id, small.id])
  t.mock.timers.tick(86_400_000)
  assert.deepEqual(queue.recoveryPlan().ready, [big, small])
})

test('a waiting request releases its reservation when it would block the earlier receipt', async t => {
  const store = ledger(t)
  const queue = new Queue(store, (id, bytes) => {
    store.usage.begin(true)()
    return simulate(id, bytes)
  })
  const earlier = await receive(queue, 'P007-dominated')
  const later = await receive(queue, 'P007')
  store.usage.totals.requests = LIMITS.requests - earlier.reservation.requests - later.reservation.requests
  await assert.rejects(queue.start(later), /awaiting recovery/)
  assert.deepEqual(pending(store), [earlier.id, later.id])
  assert.deepEqual(queue.recoveryPlan().ready, [earlier])
  await queue.recover()
  await queue.recover()
  assert.deepEqual(pending(store), [])
  assert.deepEqual(store.history('P007', 100, 2).records.map(r => r.active), [true, false])
})

test('the alarm leaves room for live work and resumes after it finishes', async t => {
  const store = ledger(t)
  const gate = Promise.withResolvers()
  const queue = new Queue(store, async (id, bytes) => {
    await gate.promise
    return simulate(id, bytes)
  })
  const live = await receive(queue, 'P007')
  const waiting = await receive(queue, 'P204')
  store.usage.totals.requests = LIMITS.requests - live.reservation.requests
  const result = queue.start(live)
  assert.deepEqual(queue.recoveryPlan().ready, [])
  gate.resolve()
  await result
  assert.deepEqual(queue.recoveryPlan().ready, [waiting])
})

test('interrupted segment persists successful siblings but discards stale versions', async t => {
  const store = ledger(t)
  let calls = 0
  const check = (id, bytes) => {
    if (++calls === 2) throw new Error('interrupted')
    return simulate(id, bytes)
  }
  const queue = new Queue(store, check)
  const batch = await receive(queue, ...machines(SEGMENT + 1))
  await assert.rejects(queue.start(batch), /interrupted/)
  // A free lane may already have picked up the last input when the RPC failed.
  assert.ok(calls === SEGMENT || calls === SEGMENT + 1)
  const saved = JSON.parse(store.rows('SELECT results FROM progress')[0].results)
  assert.equal(saved.filter(Boolean).length, calls - 1)
  assert.equal(queue.staged.size, calls - 1)
  const restored = await restart(store, check)
  await restored.start(restored.jobs.get(batch.id))
  assert.equal(calls, SEGMENT + 2)
  const next = await receive(restored, 'P296')
  store.checkpoint(next.id, 'old', [{ error: 'stale' }])
  const upgraded = await restart(store, check)
  assert.deepEqual(statuses(await upgraded.start(upgraded.jobs.get(next.id))), ['SUCCESS'])
})

test('a full 4 MiB upload reassembles byte for byte and is deleted on publication', t => {
  const store = ledger(t)
  const body = new Uint8Array(4 * 1024 * 1024)
  for (let i = 0; i < body.length; i += 257) body[i] = (i % 251) + 1
  const id = store.enqueue('test', body.buffer)
  assert.equal(store.rows('SELECT * FROM pending_parts').length, 3)
  assert.deepEqual(new Uint8Array(store.pending(id).body), body)
  store.publish(id, [{ error: 'rejected' }])
  assert.deepEqual(store.rows('SELECT * FROM pending_parts'), [])
})

test('source allowance counts solutions per minute across restarts', t => {
  const store = ledger(t)
  assert.ok(store.chargeSource('a', 1, 200, 400))
  const restored = new Ledger(store.storage)
  assert.ok(restored.chargeSource('a', 1, 200, 400))
  assert.equal(restored.chargeSource('a', 1, 1, 400), false)
  assert.ok(restored.chargeSource('b', 1, 200, 400))
  assert.ok(restored.chargeSource('a', 2, 200, 400))
})

test('a failed metering write does not prevent reads or trigger a write per query', t => {
  const store = ledger(t)
  store.sql.exec(`CREATE TRIGGER full BEFORE INSERT ON usage
    BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
  const log = t.mock.method(console, 'error', () => {})
  for (let i = 0; i < 65; i++) {
    store.usage.begin()()
    store.usage.flushReads()
  }
  assert.equal(store.usage.totals.requests, 65)
  assert.equal(log.mock.callCount(), 1)
})

test('daily counters cover shared board time, concurrent verifiers, persistence and UTC reset', t => {
  const store = ledger(t)
  const usage = store.usage
  const now = t.mock.method(Date, 'now', () => 1000)
  const first = usage.begin(), second = usage.begin(), verifier = usage.begin(true)
  now.mock.mockImplementation(() => 1200)
  first()
  verifier()
  now.mock.mockImplementation(() => 1300)
  second()
  usage.save()
  const restored = new Ledger(store.storage).usage
  assert.equal(restored.totals.activeMs, 500)
  assert.equal(restored.totals.requests, 3)
  assert.equal(restored.totals.writes, 1)
  const finish = restored.begin()
  now.mock.mockImplementation(() => 86400100)
  finish()
  assert.equal(restored.totals.activeMs, 100)
  assert.equal(restored.totals.writes, 0)
  assert.ok(restored.allow([reserve(200, 10, 4194304)]))
})

test('twelve receipts can queue before validation, with only four simulations active', async t => {
  const store = ledger(t)
  const gate = Promise.withResolvers(), full = Promise.withResolvers()
  let active = 0, peak = 0
  const queue = new Queue(store, verifierPool({
    getByName: () => ({ async simulate(id, bytes) {
      peak = Math.max(peak, ++active)
      if (active === 4) full.resolve()
      await gate.promise
      active--
      return simulate(id, bytes)
    } }),
  }))
  const jobs = []
  for (const machine of machines(12)) jobs.push(await receive(queue, machine))
  const load = t.mock.method(store, 'pending')
  const responses = jobs.map(job => queue.start(job))
  await full.promise
  assert.equal(load.mock.callCount(), 4)
  assert.deepEqual(queue.recoveryPlan().ready, [])
  assert.equal(pending(store).length, 12)
  assert.ok(jobs.every(job => !('items' in job) && !('results' in job)))
  assert.equal(store.current('P007').length, 0)
  gate.resolve()
  const results = await Promise.all(responses)
  assert.equal(peak, 4)
  assert.deepEqual(results.map(r => r.results[0].status), ['SUCCESS', ...Array(11).fill('ALREADY_PRESENT')])
  assert.equal(queue.jobs.size, 0)
  assert.equal(queue.byPuzzle.size, 0)
  assert.equal(queue.staged.size, 0)
  assert.deepEqual(store.rows('SELECT * FROM queue_meta'), [])
})

test('a slow input does not stall the next checkpoint or leave free verifiers idle', async t => {
  const store = ledger(t)
  const gate = Promise.withResolvers(), advanced = Promise.withResolvers()
  let calls = 0
  const queue = new Queue(store, verifierPool({
    getByName: () => ({ async simulate(id, bytes) {
      const n = ++calls
      if (n === 1) await gate.promise
      if (n === SEGMENT + 1) advanced.resolve()
      return simulate(id, bytes)
    } }),
  }))
  const batch = await receive(queue, ...machines(SEGMENT + 1))
  const response = queue.start(batch)
  await advanced.promise
  assert.deepEqual(store.current('P007'), [])
  gate.resolve()
  assert.equal((await response).results.length, SEGMENT + 1)
})

test('the A, A+B, B chain publishes in order while a disjoint C commits immediately', async t => {
  const store = ledger(t)
  const gate = Promise.withResolvers(), verified = Promise.withResolvers()
  const queue = new Queue(store, async (id, bytes) => {
    const result = simulate(id, bytes)
    if (id === 'P007' && result.score.C === 163) await gate.promise
    if (id === 'P204') verified.resolve()
    return result
  })
  const first = queue.start(await receive(queue, 'P007-dominated'))
  const both = queue.start(await receive(queue, 'P007', 'P204'))
  const last = queue.start(await receive(queue, 'P204'))
  await verified.promise
  const other = await queue.start(await receive(queue, 'P296'))
  assert.deepEqual(statuses(other), ['SUCCESS'])
  assert.deepEqual(store.current('P007'), [])
  assert.deepEqual(store.current('P204'), [])
  gate.resolve()
  assert.deepEqual(statuses(await first), ['SUCCESS'])
  assert.deepEqual(statuses(await both), ['SUCCESS', 'SUCCESS'])
  assert.deepEqual(statuses(await last), ['ALREADY_PRESENT'])
  assert.deepEqual(store.rows('SELECT puzzleId FROM records ORDER BY id').map(r => r.puzzleId),
    ['P296', 'P007', 'P007', 'P204'])
})

test('cold start reads only metadata, upgrading only missing legacy rows', async t => {
  const store = ledger(t)
  const original = new Queue(store, simulate)
  for (let i = 0; i < 10; i++) await receive(original, 'P007')
  store.rows('DELETE FROM queue_meta WHERE batch=3')
  const load = t.mock.method(store, 'pending')
  const upgraded = new Queue(store, simulate)
  await upgraded.restore()
  assert.deepEqual(load.mock.calls.map(c => c.arguments[0]), [3])
  const restored = new Queue(store, simulate)
  await restored.restore()
  assert.equal(load.mock.callCount(), 1)
  assert.deepEqual([...restored.jobs.keys()], pending(store))
  assert.deepEqual(restored.jobs.get(3).reservation, original.jobs.get(3).reservation)
  assert.deepEqual(statuses(await restored.start(restored.jobs.get(10))), ['ALREADY_PRESENT'])
  assert.deepEqual(pending(store), [])
})

test('reserve space for both new uploads and queued publications', t => {
  const store = ledger(t)
  const size = 4 * 1024 * 1024
  const batch = reserve(200, 0, size)
  store.sql.databaseSize = LIMITS.storage - batch.storage - size - 1
  assert.ok(store.usage.allow([batch], size))
  assert.equal(store.usage.allow([batch, batch], size), false)
  assert.equal(store.usage.allow([batch], size + 1), false)
})

test('many copies waiting for the same slow machine leave other verifiers usable', async t => {
  const store = ledger(t)
  const gate = Promise.withResolvers()
  let slowCalls = 0
  const queue = new Queue(store, async (id, bytes) => {
    if (id === 'P007') {
      slowCalls++
      await gate.promise
    }
    return simulate(id, bytes)
  })
  const copies = []
  for (let i = 0; i < 8; i++) copies.push(queue.start(await receive(queue, 'P007')))
  const other = await queue.start(await receive(queue, 'P204'))
  assert.deepEqual(statuses(other), ['SUCCESS'])
  assert.equal(slowCalls, 1)
  assert.equal(pending(store).length, 8)
  gate.resolve()
  const replies = await Promise.all(copies)
  assert.deepEqual(replies.map(r => r.results[0].status), ['SUCCESS', ...Array(7).fill('ALREADY_PRESENT')])
  assert.deepEqual(pending(store), [])
  assert.equal(queue.staged.size, 0)
})

test('a run of identical slow submissions cannot block later distinct work in the batch', async t => {
  const store = ledger(t)
  const gate = Promise.withResolvers(), other = Promise.withResolvers()
  let slowCalls = 0
  const queue = new Queue(store, async (id, bytes) => {
    if (id === 'P007') {
      slowCalls++
      await gate.promise
    } else other.resolve()
    return simulate(id, bytes)
  })
  const job = await receive(queue, ...Array(SEGMENT * 2).fill('P007'), 'P204')
  const response = queue.start(job)
  await other.promise
  assert.equal(slowCalls, 1)
  assert.deepEqual(store.current('P204'), [])
  gate.resolve()
  assert.equal((await response).results.at(-1).status, 'SUCCESS')
})
