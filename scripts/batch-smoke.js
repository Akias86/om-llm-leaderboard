import assert from 'node:assert/strict'
import { mkdtempDisposableSync, readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Isolate both the SQLite stores and the server from any running development worker.
using tmp = mkdtempDisposableSync(join(tmpdir(), 'om-llm-batch-'))
process.env.WRANGLER_LOG_PATH = join(tmp.path, 'wrangler.log')
process.env.WRANGLER_SEND_METRICS = 'false'
process.env.CLOUDFLARE_CF_FETCH_ENABLED = 'false'
for (const key of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY']) delete process.env[key]
const { createTestHarness } = await import('wrangler')
const limit = 4 * 1024 * 1024
const count = 200
const author = 'batch-private-author'
const fixture = readFileSync(new URL('../test/fixtures/P007.solution', import.meta.url))
const score = { C: 143, G: 40, A: 12, I: 6, T: true }

// P007 has five parts and a two-byte v7 title at offset 10. Translate the entire
// machine for each concurrent submission so that each requires a fresh simulation.
function solution(index, length, batch) {
  const bytes = Buffer.from(fixture)
  if (batch) {
    const shift = (batch - 1) * count + index + 1
    for (const name of ['arm1', 'input', 'bonder', 'glyph-calcification', 'out-std']) {
      const offset = bytes.indexOf(name) + name.length + 1
      bytes.writeInt32LE(bytes.readInt32LE(offset) + shift % 40, offset)
      bytes.writeInt32LE(bytes.readInt32LE(offset + 4) + Math.floor(shift / 40), offset + 4)
    }
  }
  const title = Buffer.alloc(length, 65)
  title.write(`batch-${batch}-item-${index}`)
  assert.ok(length >= 16384 && length < 128 * 1024 - bytes.length)
  const prefix = Buffer.of((length & 127) | 128, ((length >> 7) & 127) | 128, length >> 14)
  return Buffer.concat([bytes.subarray(0, 9), prefix, title, bytes.subarray(12)])
}

async function packet(url, { size = 0, batch = 0, n = count, comment } = {}) {
  const data = new FormData()
  const add = (i, bytes) => data.set(`solution[${i}]`, new Blob([bytes]), 'file.solution')
  const encode = () => new Request(url, { method: 'POST', body: data })
  const initial = 20100
  for (let i = 0; i < n; i++) {
    add(i, size ? solution(i, initial, batch) : fixture)
    data.set(`author[${i}]`, author + i)
    if (comment) data.set(`comment[${i}]`, comment)
  }
  // Measure the wire format, then adjust the first legal title so that the
  // complete multipart body, including its closing boundary, hits the limit.
  let first
  if (size) {
    first = solution(0, initial + size - (await encode().arrayBuffer()).byteLength, batch)
    add(0, first)
  }
  const request = encode()
  const body = await request.arrayBuffer()
  if (size) assert.equal(body.byteLength, size)
  else assert.ok(body.byteLength < limit)
  return { body, headers: request.headers, first }
}

async function run(vars, test, delayed = false) {
  const configPath = new URL('../wrangler.jsonc', import.meta.url)
  const worker = delayed
    ? { config: { ...JSON.parse(readFileSync(configPath)), main: 'test/delayed-worker.js' } }
    : { configPath, vars }
  const server = createTestHarness({ workers: [worker] })
  try {
    const { url } = await server.listen()
    assert.equal(url.hostname, '127.0.0.1')
    const endpoint = new URL('/submissions', url)
    const request = (path, init) => fetch(new URL(path, url), {
      redirect: 'error', signal: AbortSignal.timeout(60_000), ...init,
    })
    async function json(response) {
      const text = await response.text()
      assert.ok(!text.includes(author) && !text.includes('"author":'))
      assert.match(response.headers.get('content-type') ?? '', /application\/json/,
        response.status + ' ' + text.slice(0, 180))
      return { status: response.status, ...JSON.parse(text) }
    }
    async function post({ body, headers }) {
      // A 413 can arrive before the entire upload reaches the loopback proxy.
      headers = new Headers(headers)
      headers.set('connection', 'close')
      return json(await request(endpoint, { method: 'POST', body, headers, duplex: 'half' }))
    }
    const history = async () => {
      const result = await json(await request('/records/history?puzzle_id=P007'))
      assert.equal(result.status, 200)
      return result.records
    }
    assert.deepEqual(await history(), [])
    const worker = server.getWorker()
    const db = await worker.getDurableObjectStorage('BOARD', { name: 'official' })
    await test({ endpoint, post, request, history, worker, db })
    const expected = vars.SOLUTIONS_PER_MINUTE === '0' ? [] : [{ author: author + '0' }]
    assert.deepEqual(await db.exec('SELECT author FROM records'), expected)
    for (const name of ['pending', 'pending_parts', 'queue_meta', 'progress', 'timeouts', 'retries']) {
      assert.deepEqual(await db.exec('SELECT COUNT(*) AS n FROM ' + name), [{ n: 0 }], name)
    }
  } catch (error) {
    server.debug()
    throw error
  } finally {
    await server.close()
  }
}

function checkResults(response, id, first = false) {
  assert.equal(response.status, 200, response.error)
  assert.equal(response.results.length, count)
  for (const [i, item] of response.results.entries()) {
    assert.equal(item.status, first && i === 0 ? 'SUCCESS' : 'ALREADY_PRESENT', item.error)
    assert.equal(item.id, id)
    assert.deepEqual(item.score, score)
  }
}

// Leave the body incomplete and read the server response without a client EOF.
async function checkUploadTimeout(endpoint, { body, headers }) {
  const started = performance.now()
  const status = await new Promise((resolve, reject) => {
    const req = httpRequest(endpoint, {
      method: 'POST', agent: false, signal: AbortSignal.timeout(45_000),
      headers: { ...Object.fromEntries(headers), 'content-length': body.byteLength },
    }, res => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.write(new Uint8Array(body, 0, 65536))
  })
  const elapsed = performance.now() - started
  assert.equal(status, 408)
  assert.ok(elapsed >= 29_000, 'premature upload timeout')
  console.log('Incomplete upload returned 408 in', Math.round(elapsed), 'ms.')
}

await run({ SOLUTIONS_PER_MINUTE: '0' }, async ({ endpoint, post, history, db }) => {
  const data = await packet(endpoint, { size: limit })
  assert.equal((await post(data)).error, 'submissions paused')
  assert.equal((await post({ headers: data.headers })).status, 429)
  assert.deepEqual(await history(), [])
  assert.deepEqual(await db.exec('SELECT * FROM sources'), [])
})

await run({ SOLUTIONS_PER_MINUTE: '2000' }, async ({ endpoint, post, request, history, db }) => {
  const oversized = await packet(endpoint, { size: limit + 1 })
  const tooBig = await post(oversized)
  const streamed = await post({ ...oversized, body: new Blob([oversized.body]).stream() })
  const tooMany = await post(await packet(endpoint, { n: count + 1 }))
  for (const result of [tooBig, streamed, tooMany]) {
    assert.equal(result.status, 413)
    assert.equal(result.results, undefined)
  }
  assert.deepEqual(await history(), [])

  const exact = await packet(endpoint, { size: limit })
  const accepted = await post(exact)
  assert.equal(accepted.status, 200, accepted.error)
  const id = accepted.results[0].id
  checkResults(accepted, id, true)

  // Exercise both JSON limits exactly, including the Base64 expansion on disk.
  const budget = limit - count * Buffer.byteLength(author)
  const entries = Array.from({ length: count }, (_, i) => {
    const size = Math.floor(budget / count) + Number(i < budget % count)
    return { solution: solution(i, size - fixture.length, 0).toString('base64'), author }
  })
  const body = JSON.stringify(entries).padEnd(6 * 1024 * 1024)
  checkResults(await post({ body, headers: { 'content-type': 'application/json' } }), id)
  console.log('A 200-item JSON batch passed at 6 MiB on the wire and 4 MiB decoded.')

  // Hold four incomplete uploads until both later batches have finished.
  const packets = []
  for (let i = 1; i <= 6; i++) packets.push(await packet(endpoint, { size: limit, batch: i }))
  const release = Promise.withResolvers()
  const open = Promise.withResolvers()
  let streaming = 0
  async function* stream(body) {
    yield new Uint8Array(body, 0, 65536)
    if (++streaming === 4) open.resolve()
    await release.promise
    yield new Uint8Array(body, 65536)
  }
  const started = performance.now()
  const uploading = packets.slice(0, 4).map(({ headers, body }) => post({ headers, body: stream(body) }))
  const fast = open.promise.then(async () => {
    const completed = await Promise.all(packets.slice(4).map(post))
    for (const response of completed) checkResults(response, id)
  }).finally(release.resolve)
  const [slow] = await Promise.all([Promise.all(uploading), fast])
  const elapsed = performance.now() - started
  for (const response of slow) checkResults(response, id)
  checkResults(await post(packets[0]), id)
  const records = await history()
  assert.deepEqual(records.map(r => r.id), [id])
  const original = await request(records[0].file)
  assert.equal(original.status, 200)
  assert.deepEqual(Buffer.from(await original.arrayBuffer()), exact.first)
  console.log('Six 4 MiB batches passed in', Math.round(elapsed), 'ms (last two finished first).')
  if (process.argv.includes('--slow-upload')) {
    const before = await db.exec('SELECT sum(count) AS n FROM sources')
    await checkUploadTimeout(endpoint, exact)
    assert.deepEqual(await db.exec('SELECT sum(count) AS n FROM sources'), before)
  }
})

// Disconnect a live client only after seeing five committed receipts. The
// remaining clients must wait for its winning score and original attribution.
await run({}, async ({ endpoint, request, history, db }) => {
  const winner = await packet(endpoint, { n: 1, comment: 'first' })
  const copy = await packet(endpoint, { n: 1, comment: 'later' })
  async function waitForReceipts(n) {
    const until = Date.now() + 5000
    while ((await db.exec('SELECT COUNT(*) AS n FROM pending'))[0].n < n) {
      assert.ok(Date.now() < until, 'missing simultaneous receipts: ' + n)
      await delay(5)
    }
  }
  const client = new AbortController()
  const first = request(endpoint, { ...winner, method: 'POST', signal: client.signal })
  await waitForReceipts(1)
  const later = Array.from({ length: 4 }, () => request(endpoint, { ...copy, method: 'POST' }))
  await waitForReceipts(5)
  client.abort()
  await assert.rejects(first, { name: 'AbortError' })
  for (const response of await Promise.all(later)) {
    assert.equal(response.status, 200)
    assert.equal((await response.json()).results[0].status, 'ALREADY_PRESENT')
  }
  assert.deepEqual((await history()).map(row => row.comment), ['first'])
  console.log('Five live receipts passed, including disconnect after durable admission.')
}, true)

// Fresh per-IP quota. Five batches of 40 and one retry with 200 use exactly
// 400 slots. Avoid crossing a minute boundary during the quota assertion.
await run({}, async ({ endpoint, post, history, worker, db }) => {
  const queued = []
  for (let i = 0; i < 5; i++) queued.push(await packet(endpoint, { n: 40, comment: 'queued-' + i }))
  const retry = await packet(endpoint, { comment: 'retry' })
  const excess = await packet(endpoint, { n: 1 })
  const remaining = 60_000 - Date.now() % 60_000
  if (remaining < 5000) await delay(remaining + 10)

  // Stop only the publish transaction, leaving the durable receipts intact.
  await db.exec(`CREATE TRIGGER stop_publish BEFORE DELETE ON pending
    BEGIN SELECT RAISE(ABORT, 'test rollback'); END`)
  for (const body of queued) assert.equal((await post(body)).status, 503)
  assert.deepEqual(await db.exec('SELECT COUNT(*) AS n FROM pending'), [{ n: 5 }])
  assert.deepEqual(await db.exec('SELECT COUNT(*) AS n FROM queue_meta'), [{ n: 5 }])
  assert.deepEqual(await history(), [])
  await db.exec('DROP TRIGGER stop_publish')
  // Move the failed predecessor past its five-minute cooldown.
  assert.deepEqual(await db.exec('SELECT COUNT(*) AS n FROM retries'), [{ n: 1 }])
  await db.exec('UPDATE retries SET retryAt=0')
  await worker.evictDurableObject('BOARD', { name: 'official' })

  // All same-puzzle predecessors must publish in order before the retry.
  const result = await post(retry)
  assert.equal(result.status, 200, result.error)
  const records = await history()
  assert.deepEqual(records.map(r => r.comment), ['queued-0'])
  checkResults(result, records[0].id)
  assert.equal((await post(excess)).status, 429)
  assert.deepEqual(await db.exec('SELECT sum(count) AS n FROM sources'), [{ n: 400 }])
  await db.exec('UPDATE usage SET writes=90000')
  await worker.evictDurableObject('BOARD', { name: 'official' })
  // An empty POST would fail with 400 if readBody ran before the budget check.
  assert.equal((await post({ headers: retry.headers })).status, 429)
  assert.equal((await post(await packet(endpoint, { size: limit }))).status, 429)
  assert.deepEqual(await history(), records)
})
console.log('Local batch test passed (boundaries, receipt order, restart, quota, original, cleanup).')
