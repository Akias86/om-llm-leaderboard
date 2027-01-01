import assert from 'node:assert/strict'
import { mkdtempDisposableSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { puzzles } from '../src/catalog.js'
import { roundAt, WEEK, weekStart } from '../src/weekly.js'

// The Wrangler harness starts a fresh loopback server with non-persistent DOs.
// Avoid the developer's running server, proxy and telemetry.
using tmp = mkdtempDisposableSync(join(tmpdir(), 'om-llm-smoke-'))
process.env.WRANGLER_LOG_PATH = join(tmp.path, 'wrangler.log')
process.env.WRANGLER_SEND_METRICS = 'false'
process.env.CLOUDFLARE_CF_FETCH_ENABLED = 'false'
for (const key of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY']) delete process.env[key]
const { createTestHarness } = await import('wrangler')
const config = JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url)))
const server = createTestHarness({
  workers: [{ config: { ...config, main: 'test/weekly-worker.js' } }],
})

const author = 'private-smoke-author'
const fixture = name => readFileSync(new URL(`../test/fixtures/${name}.solution`, import.meta.url))
function form(...files) {
  const data = new FormData()
  files.forEach((bytes, i) => {
    const suffix = files.length === 1 ? '' : `[${i}]`
    data.set('solution' + suffix, new Blob([bytes]), author + '.solution')
    data.set('author' + suffix, author + i)
    data.set('comment' + suffix, '公开评论' + i)
  })
  return data
}

try {
  const { url } = await server.listen()
  assert.equal(url.hostname, '127.0.0.1')
  const request = (path, options) => fetch(new URL(path, url), {
    redirect: 'error', signal: AbortSignal.timeout(15_000), ...options,
  })
  async function json(path, status = 200, options) {
    const response = await request(path, options)
    const body = await response.text()
    assert.equal(response.status, status, path + ' ' + body.slice(0, 180))
    assert.ok(!body.includes(author) && !body.includes('"author":'), 'private author exposed')
    return JSON.parse(body)
  }
  const post = (body, status) => json('/submissions', status, { method: 'POST', body })
  const postJson = (data, status) => json('/submissions', status, {
    method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(data),
  })
  const entry = (file, i = 0) => ({ solution: file.toString('base64'), author: author + i, comment: '公开评论' + i })
  const read = async id => (await json('/puzzles/' + id + '/frontier')).manifolds[0]
  const epoch = '1970-01-01T00:00:00Z'
  async function sync(since = epoch) {
    const response = await request('/records/changes/' + encodeURIComponent(since))
    assert.equal(response.status, 200)
    const cursor = response.headers.get('x-sync-cursor')
    assert.equal(new Date(cursor).toISOString(), cursor)
    return { cursor, changes: await response.json() }
  }
  const root = await request('/', { redirect: 'manual' })
  assert.equal(root.status, 302)
  assert.equal(new URL(root.headers.get('location'), url).href, new URL('/docs', url).href)
  async function asset(path, type) {
    const response = await request(path)
    assert.equal(response.status, 200, path)
    assert.match(response.headers.get('content-type'), type)
    return response.text()
  }
  const docs = await asset('/docs', /text\/html/)
  assert.ok(docs.includes("url: '/openapi.json'") && docs.includes("showDeveloperTools: 'always'"))
  assert.ok(docs.includes('hideTestRequestButton: false') && docs.includes('hideClientButton: false'))
  assert.ok((await asset('/scalar.js', /javascript/)).includes('createApiReference'))
  const guide = await asset('/llms.txt', /text\/plain/)
  const reference = await asset('/llms-full.txt', /text\/plain/)
  const spec = JSON.parse(await asset('/openapi.json', /application\/json/))
  assert.ok(guide.includes('POST /submissions') && reference.startsWith(guide))
  assert.ok(guide.includes('Prefer `multipart/form-data`') && guide.includes('application/json'))
  for (const text of [guide, spec.paths['/submissions'].post.description]) {
    assert.match(text, /verify.*locally/i)
    assert.ok(text.includes('Pareto frontier') && text.includes('GET /puzzles/{id}/frontier'))
  }
  assert.ok(reference.includes(fixture('P007').toString('base64')))
  for (const path of Object.keys(spec.paths)) assert.ok(reference.includes(path), path)
  assert.ok(reference.includes('solution[0]') && reference.includes('ALREADY_PRESENT'))
  const catalog = await json('/puzzles')
  assert.equal(catalog.puzzles.length, 183)
  const empty = await json('/champions')
  assert.deepEqual(empty.puzzles.map(p => p.group), catalog.puzzles.map(p => p.group))
  assert.deepEqual(empty.puzzles.map(p => p.polymerType), catalog.puzzles.map(p => p.polymerType))
  assert.equal(catalog.puzzles.find(p => p.id === 'P310').polymerType, 'POLYMER_SKEW')
  assert.ok(empty.puzzles.every(p => p.records.length === 0 &&
    p.manifolds.every(m => Object.values(m.champions).every(id => id === null))))
  await json('/champions', 405, { method: 'POST' })
  assert.ok(guide.includes('GET /puzzles/{id}/file'))
  for (const { id, file } of catalog.puzzles) {
    assert.equal(file, `/puzzles/${id}/file`)
    const response = await request(file)
    assert.equal(response.status, 200, file)
    assert.equal(response.headers.get('content-type'), 'application/octet-stream')
    assert.equal(response.headers.get('content-disposition'), `attachment; filename="${id}.puzzle"`)
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), puzzles.get(id).bytes, id)
  }
  for (const id of ['P030', 'P999', 'w1611998067'])
    assert.equal((await json(`/puzzles/${id}/file`, 404)).error, 'unknown puzzle')
  assert.deepEqual((await read('P007')).records, [])
  await json('/puzzles/P999/frontier', 404)
  await json('/history', 404)
  await json('/puzzles/P007/history?limit=0', 400)
  await json('/puzzles/P007/history?puzzle_id=P204', 400)
  assert.deepEqual(await json('/records/history'), { puzzle: null, records: [], nextBefore: null })
  assert.deepEqual(await json('/records/history?puzzle_id=P030b'), { puzzle: 'P030b', records: [], nextBefore: null })
  for (const id of ['', 'P030', 'P999']) await json('/records/history?puzzle_id=' + id, 404)
  for (const query of ['puzzle_id=P007&puzzle_id=P204', 'puzzle_id=P999&puzzle_id=P007', 'id=P007',
    'puzzle=P007', 'before=0', 'before=9007199254740992',
    'before=1&before=2', 'limit=0', 'limit=101', 'limit=1.2', 'limit=1&limit=2'])
    await json('/records/history?' + query, 400)
  await json('/records/history', 405, { method: 'POST' })
  assert.deepEqual(await sync(), { cursor: new Date(0).toISOString(), changes: [] })
  for (const invalid of ['0', '2026-01-01', '2026-02-30T00:00:00Z', '2026-01-01T00:00:00', '%zz'])
    assert.deepEqual(await json('/records/changes/' + invalid, 400), { error: 'invalid since' })
  await json('/records/changes/' + epoch, 405, { method: 'POST' })
  await json('/records/1/file', 404)
  assert.equal((await post('invalid', 415)).error, 'expected application/json or multipart/form-data')
  await postJson([], 400)
  await postJson(Array(201).fill({}), 413)

  const old = fixture('P007-dominated')
  const best = fixture('P007')
  const renamed = Buffer.from(best)
  renamed.write('XX', 10)
  renamed.writeUInt32LE(1, 20) // forged cycle count
  const bad = form(best)
  bad.append('author', author)
  await post(bad, 400)
  await post(form(...Array(201).fill(best)), 413)

  const [first] = (await postJson(entry(old))).results
  assert.equal(first.status, 'SUCCESS')
  const initial = await sync()
  assert.deepEqual(initial.changes, [{ type: 'ADD', record: (await read('P007')).records[0] }])
  assert.equal((await read('P007')).champions.TI, null)
  assert.deepEqual((await json('/champions')).puzzles[0],
    spec.paths['/champions'].get.responses[200].content['application/json'].example.puzzles[0])
  await server.getWorker().evictDurableObject('BOARD', { name: 'official' })
  const mixed = await postJson([entry(best), { solution: 'bad!', author },
    entry(fixture('P204'), 2), entry(renamed), entry(fixture('P007-overlap')), entry(best.subarray(0, 11))])
  assert.deepEqual(mixed.results.map(item => item.status),
    ['SUCCESS', 'FAILURE', 'SUCCESS', 'ALREADY_PRESENT', 'FAILURE', 'FAILURE'])
  const [winner, invalid, production, duplicate, overlap] = mixed.results
  assert.equal(invalid.error, 'invalid base64 solution')
  assert.equal(overlap.error, 'overlap')
  assert.equal(duplicate.id, winner.id)
  assert.equal((await post(form(old))).results[0].status, 'NOTHING_BEATEN')
  assert.equal((await post(form(renamed))).results[0].id, winner.id)

  const current = await read('P007')
  assert.deepEqual(current.records.map(r => r.id), [winner.id])
  assert.equal(current.records[0].comment, '公开评论0')
  assert.equal(current.records[0].score.C, 143)
  assert.equal(current.champions.TI, winner.id)
  const prod = await read('P204')
  assert.equal(prod.id, '@iV')
  assert.equal(prod.champions.Sum, production.id)
  assert.equal(Object.keys(prod.champions).length, 8)
  const summary = await json('/champions')
  for (const [puzzle, { id, champions, records }] of [['P007', current], ['P204', prod]]) {
    const row = summary.puzzles.find(p => p.id === puzzle)
    assert.deepEqual(row.manifolds, [{ id, champions }])
    assert.deepEqual(row.records, records.map(({ id, score }) => ({ id, score })))
  }

  const page = await json('/records/history?puzzle_id=P007&limit=1')
  assert.deepEqual(await json('/puzzles/P007/history?limit=1'), page)
  assert.equal(page.puzzle, 'P007')
  assert.equal(page.records[0].id, winner.id)
  assert.equal(page.records[0].active, true)
  const history = await json('/records/history?puzzle_id=P007&limit=1&before=' + page.nextBefore)
  assert.equal(history.nextBefore, null)
  assert.equal(history.records[0].id, first.id)
  assert.equal(history.records[0].active, false)
  const allPuzzles = await json('/records/history?limit=2')
  assert.deepEqual(allPuzzles, { puzzle: null, records: [prod.records[0], current.records[0]], nextBefore: winner.id })
  assert.deepEqual(await json('/records/history?before=' + allPuzzles.nextBefore), { ...history, puzzle: null })
  const adds = [current, prod].map(({ records }) => ({ type: 'ADD', record: records[0] }))
  const delta = await sync(initial.cursor)
  assert.deepEqual(delta.changes, [{ type: 'REMOVE', record: history.records[0] }, ...adds])
  assert.deepEqual(await sync(), { cursor: delta.cursor, changes: adds })
  assert.deepEqual(await sync(delta.cursor), { cursor: delta.cursor, changes: [] })
  for (const [record, bytes] of [[history.records[0], old], [page.records[0], best]]) {
    assert.equal(record.file, '/records/' + record.id + '/file')
    const file = await request(record.file)
    assert.equal(file.status, 200)
    assert.equal(file.headers.get('content-disposition'), `attachment; filename="${record.id}.solution"`)
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes)
  }
  // Only admitted solutions retain their attribution.
  const db = await server.getWorker().getDurableObjectStorage('BOARD', { name: 'official' })
  assert.deepEqual(await db.exec('SELECT author FROM records ORDER BY id'), [
    { author: author + 0 }, { author: author + 0 }, { author: author + 2 },
  ])
  assert.deepEqual(await db.exec('SELECT id FROM pending'), [])

  // Start without a saved draw to exercise the scheduled fetch in workerd.
  const weekly = '/challenges/weekly'
  const { randomness } = spec.paths[weekly].get.responses[200].content['application/json'].example
  const start = weekStart(Date.now())
  await json(weekly + '?week=previous', 404)
  await json(weekly, 405, { method: 'POST' })
  for (const query of ['week=', 'week=2', 'week=previous&week=current', 'showAuthor=1', 'showAuthor=false&showAuthor=true',
    'author=solver', 'startsAt=1']) await json(weekly + '?' + query, 400)
  const scheduled = await server.getWorker().scheduled({ scheduledTime: new Date(start), cron: '0 16 * * SUN' })
  assert.equal(scheduled.outcome, 'ok')
  assert.deepEqual(await db.exec('SELECT startsAt FROM weekly'), [{ startsAt: start }])
  const challenge = await json(weekly)
  assert.deepEqual(challenge, {
    puzzleId: 'P007', order: 'CGAI', startsAt: start, endsAt: start + WEEK, round: roundAt(start), randomness,
    rankings: [winner, first].map(({ id, score }, i) => ({ rank: i + 1, id, score })),
  })
  const named = await request(weekly + '?week=current&showAuthor=true')
  assert.equal(named.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await named.json(), {
    ...challenge, rankings: challenge.rankings.map(row => ({ ...row, author: author + 0 })),
  })
  assert.deepEqual(await json(weekly + '?showAuthor=false'), challenge)
  assert.deepEqual(await json('/records/history?limit=2'), allPuzzles)

  // Fail after durable receipt. The next request after a restart must publish
  // the original first, even when both are identical.
  await db.exec(`CREATE TRIGGER stop_insert BEFORE INSERT ON records
    BEGIN SELECT RAISE(ABORT, 'test rollback'); END`)
  // A 64 KiB title per copy forces both multi-row storage and two checkpoints.
  const p296 = fixture('P296')
  const padded = Buffer.concat([p296.subarray(0, 9), Buffer.of(128, 128, 4),
    Buffer.alloc(65536, 65), p296.subarray(10 + p296[9])])
  const interrupted = Array(33).fill(entry(padded))
  interrupted[0] = { ...interrupted[0], comment: 'before restart' }
  await postJson(interrupted, 503)
  assert.deepEqual(await sync(delta.cursor), { cursor: delta.cursor, changes: [] })
  assert.deepEqual(await json('/champions'), summary)
  assert.equal((await db.exec('SELECT id FROM pending')).length, 1)
  assert.deepEqual(await db.exec('SELECT COUNT(*) AS n FROM pending_parts'), [{ n: 2 }])
  // Out-of-order completions can leave an empty position before the last index.
  const progress = JSON.parse((await db.exec('SELECT results FROM progress'))[0].results)
  assert.equal(progress.filter(Boolean).length, 32)
  assert.deepEqual((await read('P296')).records, [])
  await db.exec('DROP TRIGGER stop_insert')
  await server.getWorker().evictDurableObject('BOARD', { name: 'official' })
  const same = (await post(form(fixture('P296')))).results[0]
  assert.equal(same.status, 'ALREADY_PRESENT')
  assert.deepEqual(await json(weekly), challenge)
  assert.equal((await json('/champions')).puzzles.find(p => p.id === 'P296').records[0].id, same.id)
  assert.deepEqual(await db.exec('SELECT * FROM pending_parts'), [])
  const [usage] = await db.exec('SELECT * FROM usage')
  assert.ok(usage.requests > 10 && usage.reads > 10 && usage.writes > 10)
  const file = await request('/records/' + same.id + '/file')
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), padded)
  // Simulate an exhausted write budget and ensure no receipt or source debit.
  await db.exec('UPDATE usage SET writes=90000')
  await server.getWorker().evictDurableObject('BOARD', { name: 'official' })
  const before = await db.exec('SELECT sum(count) AS n FROM sources')
  await post(form(best), 429)
  assert.deepEqual(await db.exec('SELECT sum(count) AS n FROM sources'), before)
  assert.deepEqual(await db.exec('SELECT * FROM progress'), [])
  const after = (await json('/records/history?puzzle_id=P296')).records
  assert.deepEqual(after.map(r => [r.id, r.comment]), [[same.id, 'before restart']])
  assert.deepEqual((await sync(delta.cursor)).changes, [{ type: 'ADD', record: after[0] }])
  assert.deepEqual(await db.exec('SELECT id FROM pending'), [])
  await db.exec(`UPDATE records SET id=9007199254740991 WHERE puzzleId='P007' AND active=1`)
  const latest = await json('/records/history?puzzle_id=P007&limit=1')
  assert.equal(latest.records[0].id, Number.MAX_SAFE_INTEGER)
  assert.deepEqual(await json('/records/history?limit=1'), { ...latest, puzzle: null })
  const previous = await json('/records/history?puzzle_id=P007&limit=1&before=' + latest.nextBefore)
  assert.equal(previous.records[0].id, first.id)
  await json('/records/history?puzzle_id=P007&before=9007199254740992', 400)
  console.log('Local Worker smoke test passed (JSON, multipart, rollback, restart, Wasm, history, sync, weekly, downloads, quotas).')
} catch (error) {
  server.debug()
  throw error
} finally {
  await server.close()
}
