import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { MAX_SOLUTION_BYTES } from '../src/solution.js'
import { MAX_BODY, parseBatch, readBody } from '../src/submission.js'

const fixture = readFileSync(new URL('./fixtures/P007.solution', import.meta.url))
const file = new Blob([fixture])
const jsonType = 'Application/JSON; charset=UTF-8'
const submitJson = (data, limit) => parseBatch(Buffer.from(JSON.stringify(data)), jsonType, limit)

async function parse(fields, limit = 8) {
  const form = new FormData()
  for (const [key, value] of fields) form.append(key, value)
  const response = new Response(form)
  return parseBatch(await response.arrayBuffer(), response.headers.get('content-type'), limit)
}

test('stream size is enforced even without a reliable content length', async () => {
  assert.equal(MAX_BODY, 4 * 1024 * 1024)
  const body = new Uint8Array(MAX_BODY)
  assert.equal((await readBody({ body: ReadableStream.from([body]) })).byteLength, MAX_BODY)
  const headers = new Headers({ 'content-length': '1' })
  const tooLarge = ReadableStream.from([body, Uint8Array.of(1)])
  await assert.rejects(readBody({ headers, body: tooLarge }), { status: 413 })
  headers.set('content-length', String(MAX_BODY + 1))
  await assert.rejects(readBody({ headers, body: ReadableStream.from([]) }), { status: 413 })
  await assert.rejects(readBody({ body: null }), { status: 400 })
  await assert.rejects(readBody({ body: ReadableStream.from([]) }), { status: 400 })
})

test('streamed chunks are copied before reuse and returned without padding', async () => {
  function *chunks() {
    const reused = new Uint8Array(1)
    for (let i = 1; i <= 5; i++) {
      reused[0] = i
      yield reused
    }
  }
  const body = ReadableStream.from(chunks())
  assert.deepEqual(new Uint8Array(await readBody({ body })), Uint8Array.of(1, 2, 3, 4, 5))
  assert.equal(body.locked, false)
})

test('a partial upload is cancelled at the original 30-second deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let source, cancelled
  const body = new ReadableStream({
    start(controller) { source = controller },
    cancel(reason) {
      cancelled = reason
      return new Promise(() => {}) // A stalled source cannot delay the 408.
    },
  })
  const result = readBody({ body })
  t.mock.timers.tick(29_999)
  source.enqueue(Uint8Array.of(1))
  await Promise.resolve()
  assert.equal(cancelled, undefined)
  t.mock.timers.tick(1)
  await assert.rejects(result, { status: 408, message: 'upload timed out' })
  assert.equal(cancelled.status, 408)
  assert.equal(body.locked, false)
})

test('upload timeout also covers the first byte', async () => {
  const body = new ReadableStream()
  await assert.rejects(readBody({ body }, { timeoutMs: 5 }), { status: 408 })
  assert.equal(body.locked, false)
})

test('accept 200 complete items, reject a 201st even with only one field per item', async () => {
  const fields = Array.from({ length: 200 }, (_, i) => [
    [`solution[${i}]`, file], [`author[${i}]`, 'a'], [`comment[${i}]`, String(i)],
  ])
  const items = await parse(fields.flat(), 200)
  assert.equal(items.length, 200)
  assert.ok(items.every((item, i) => item.puzzleId === 'P007' && item.comment === String(i)))
  await assert.rejects(parse([...fields.flat(), ['author[200]', 'a']], 200), { status: 413 })
  await assert.rejects(parse(Array.from({ length: 201 }, (_, i) => [`author[${i}]`, 'a']), 200),
    { status: 413 })
})

test('4 MiB includes multipart overhead and a bad file does not alter its sibling', async () => {
  const type = 'multipart/form-data; boundary="batch"'
  const start = Buffer.from('--batch\r\nContent-Disposition: form-data; name="solution[0]"; filename="bad"\r\n\r\n')
  const end = Buffer.concat([
    Buffer.from('\r\n--batch\r\nContent-Disposition: form-data; name="solution[1]"; filename="ok"\r\n\r\n'),
    Buffer.from(await file.arrayBuffer()),
    Buffer.from('\r\n--batch\r\nContent-Disposition: form-data; name="author[1]"\r\n\r\na\r\n--batch--\r\n'),
  ])
  const body = Buffer.concat([start, Buffer.alloc(MAX_BODY - start.length - end.length), end])
  const [invalid, valid] = await parseBatch(body, type, 200)
  assert.equal(invalid.error, 'solution too large')
  assert.equal(valid.puzzleId, 'P007')
  assert.deepEqual(valid.original.buffer, await file.arrayBuffer())
  await assert.rejects(parseBatch(Buffer.concat([body, Buffer.of(0)]), type, 200), { status: 413 })
})

test('128 KiB solution is preserved byte for byte at the single-file limit', async () => {
  assert.equal(MAX_SOLUTION_BYTES, 128 * 1024)
  const original = Buffer.from(await file.arrayBuffer())
  // Replace P007's original three-byte title field with a long title.
  const n = MAX_SOLUTION_BYTES - original.length
  const title = Buffer.of((n & 127) | 128, ((n >> 7) & 127) | 128, n >> 14)
  const exact = new Blob([original.subarray(0, 9), title, Buffer.alloc(n, 65), original.subarray(12)])
  const [item] = await parse([['solution', exact], ['author', 'test']])
  assert.equal(item.original.byteLength, MAX_SOLUTION_BYTES)
  assert.deepEqual(item.original.buffer, await exact.arrayBuffer())
  const solution = Buffer.from(await exact.arrayBuffer()).toString('base64')
  assert.deepEqual(await submitJson({ solution, author: 'test' }), [item])
})

test('malformed batches never consume a slot', async () => {
  for (const fields of [
    [], [['puzzle', 'P007']], [['solution[1]', file]], [['solution[01]', file]],
    [['solution', file], ['author[0]', 'name']], [['author', 'a'], ['author', 'b']],
  ]) await assert.rejects(parse(fields), { status: 400 })
  await assert.rejects(parse([['solution[8]', file]]), { status: 413 })
  await assert.rejects(parseBatch('garbage', 'multipart/form-data', 8), { status: 400 })
})

test('independent field errors preserve valid submissions in index order', async () => {
  const unknown = new Uint8Array(await file.arrayBuffer())
  unknown.set(new TextEncoder().encode('P999'), 5)
  const items = await parse([
    ['author[4]', 'Mary'], ['solution[4]', file], ['solution[0]', file], ['author[0]', ' '],
    ['solution[1]', new Blob([new Uint8Array(MAX_SOLUTION_BYTES + 1)])],
    ['solution[2]', file], ['author[2]', 'John'], ['comment[2]', 'a'.repeat(2049)],
    ['solution[3]', new Blob([unknown])], ['author[3]', 'Bob'],
  ])
  assert.deepEqual(items.map(i => i.error ?? i.puzzleId),
    ['invalid author', 'solution too large', 'invalid comment', 'unknown official puzzle', 'P007'])
  assert.equal(items[4].comment, '')
})

test('upload memory is charged as the stream grows, and refusal cancels the upload', async () => {
  const allocations = []
  let cancelled
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(256))
      controller.enqueue(new Uint8Array(128))
    },
    cancel(reason) { cancelled = reason },
  })
  const headers = new Headers({ 'content-length': String(MAX_BODY) })
  const onGrow = bytes => {
    allocations.push(bytes)
    if (bytes > 256) throw new Error('busy')
  }
  await assert.rejects(readBody({ headers, body }, { onGrow }), /busy/)
  assert.deepEqual(allocations, [256, 512])
  assert.equal(cancelled.message, 'busy')
  assert.equal(body.locked, false)
})

const entry = { solution: fixture.toString('base64'), author: ' A ', comment: '":\\[]{}' }

test('JSON objects and arrays preserve the same files and metadata as multipart', async () => {
  const expected = await parse([['solution', file], ['author', entry.author], ['comment', entry.comment]])
  assert.deepEqual(await submitJson(entry), expected)
  assert.deepEqual(await submitJson([entry]), expected)
  const batch = Array(200).fill(entry)
  batch[1] = { ...entry, comment: [] }
  const items = await submitJson(batch)
  assert.equal(items.length, 200)
  assert.equal(items[1].error, 'invalid comment')
  assert.equal(items.filter(item => item.puzzleId === 'P007').length, 199)
  await assert.rejects(submitJson(batch, 199), { status: 413 })
  await assert.rejects(submitJson([...batch, entry]), { status: 413 })
})

test('invalid JSON structure, duplicate keys and excessive nesting fail before receipt', async () => {
  for (const text of ['{', 'null', '{}{}', '[]', '[null]', '[[]]', '[1]', '{"extra":1}',
    '{"author":"a","\\u0061uthor":"b"}', '[{"solution":"a","solution":"b"}]', '{"__proto__":{}}'])
    await assert.rejects(parseBatch(Buffer.from(text), jsonType), { status: 400 })
  await assert.rejects(parseBatch(Buffer.from([123, 34, 255, 34, 58, 48, 125]), jsonType), { status: 400 })
  await assert.rejects(parseBatch(Buffer.from('['.repeat(5000) + ']'.repeat(5000)), jsonType), { status: 413 })
})

test('noncanonical Base64, wrong types and oversized files only fail their own items', async () => {
  const invalid = ['??', 'YQ', 'YR==', 'Y Q==', 'data:;base64,YQ==', '-_==']
  const items = await submitJson([
    ...invalid.map(solution => ({ ...entry, solution })),
    {}, { ...entry, solution: 1 }, { ...entry, author: null }, { ...entry, comment: '\ud800' },
    { ...entry, solution: Buffer.alloc(MAX_SOLUTION_BYTES + 1).toString('base64') }, entry,
  ])
  assert.deepEqual(items.map(item => item.error ?? item.puzzleId), [
    ...invalid.map(() => 'invalid base64 solution'), 'solution file required', 'solution file required',
    'invalid author', 'invalid comment', 'solution too large', 'P007',
  ])
})

test('JSON enforces the 6 MiB wire limit and 4 MiB decoded limit including UTF-8 credits', async () => {
  const limit = 6 * 1024 * 1024
  const headers = new Headers({ 'content-type': jsonType, 'content-length': '1' })
  const exact = Buffer.from(JSON.stringify(entry).padEnd(limit))
  const body = await readBody({ headers, body: ReadableStream.from([exact]) })
  assert.equal((await parseBatch(body, jsonType))[0].puzzleId, 'P007')
  await assert.rejects(readBody({ headers, body: ReadableStream.from([exact, Buffer.of(32)]) }), { status: 413 })
  headers.set('content-length', String(limit + 1))
  await assert.rejects(readBody({ headers, body: ReadableStream.from([]) }), { status: 413 })
  const large = { author: 'é', comment: '€', solution: Buffer.alloc(MAX_BODY - 5).toString('base64') }
  assert.equal((await submitJson(large))[0].error, 'solution too large')
  await assert.rejects(submitJson({ ...large, comment: '€!' }), { status: 413 })
})
