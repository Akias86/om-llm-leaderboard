import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { puzzles } from '../src/catalog.js'
import { manifoldsFor } from '../src/rules.js'
import { draw, roundAt, weekStart } from '../src/weekly.js'
import { parseBatch } from '../src/submission.js'
import spec from '../docs/openapi.json' with { type: 'json' }

test('the English reference covers the public API with resolvable local references', () => {
  assert.equal(spec.openapi, '3.1.0')
  const operations = Object.entries(spec.paths).flatMap(([path, methods]) =>
    Object.keys(methods).map(method => method.toUpperCase() + ' ' + path))
  assert.deepEqual(operations.sort(), [
    'GET /challenges/weekly', 'GET /champions',
    'GET /puzzles', 'GET /puzzles/{id}/file', 'GET /puzzles/{id}/frontier',
    'GET /records/changes/{since}', 'GET /records/history', 'GET /records/{id}/file', 'POST /submissions',
  ])
  const json = JSON.stringify(spec)
  for (const [, ref] of json.matchAll(/"\$ref":"([^"]+)"/g)) {
    assert.ok(ref.startsWith('#/components/'), ref)
    assert.ok(ref.slice(2).split('/').reduce((node, key) => node?.[key], spec), ref)
  }
  for (const file of ['docs/docs.html', 'docs/llms.txt', 'docs/openapi.json'])
    assert.doesNotMatch(readFileSync(new URL('../' + file, import.meta.url), 'utf8'), /\p{Script=Han}/u)
})

test('weekly rankings include retired solutions and make author display optional', async () => {
  const { parameters, responses } = spec.paths['/challenges/weekly'].get
  assert.deepEqual(parameters.map(p => [p.name, p.schema.default]), [['week', 'current'], ['showAuthor', false]])
  const { rankings } = spec.components.schemas.WeeklyChallenge.properties
  assert.ok(!rankings.items.required.includes('author'))
  assert.ok(!('author' in spec.components.schemas.Record.properties))
  const week = responses[200].content['application/json'].example
  assert.equal(weekStart(week.startsAt), week.startsAt)
  assert.equal(roundAt(week.startsAt), week.round)
  assert.deepEqual(await draw(week.randomness, []), { puzzleId: week.puzzleId, order: week.order })
  const { firstPage, lastPage } = spec.paths['/records/history'].get.responses[200].content['application/json'].examples
  const records = [firstPage.value.records[0], lastPage.value.records[0]]
  assert.equal(week.endsAt - week.startsAt, 7 * 86400000)
  for (const [index, record] of records.entries()) {
    assert.equal(week.puzzleId, record.puzzleId)
    assert.ok(week.startsAt <= record.enteredAt && record.enteredAt < week.endsAt)
    const { rank, id, score } = week.rankings[index]
    assert.deepEqual([rank, id, score], [index + 1, record.id, record.score])
  }
})

test('history accepts an optional puzzle filter and returns a nullable puzzle ID', () => {
  const { parameters, responses } = spec.paths['/records/history'].get
  const puzzleId = parameters.find(p => p.name === 'puzzle_id')
  assert.equal(puzzleId.in, 'query')
  assert.equal(puzzleId.required, false)
  assert.equal(puzzleId.schema.default, undefined)
  assert.deepEqual(spec.components.schemas.History.properties.puzzle.type, ['string', 'null'])
  const { firstPage, lastPage } = responses[200].content['application/json'].examples
  assert.equal(firstPage.value.puzzle, null)
  assert.equal(firstPage.value.nextBefore, firstPage.value.records.at(-1).id)
  assert.equal(lastPage.value.nextBefore, null)
})

test('the sync example matches the history records and cursor interval', () => {
  const { parameters, responses } = spec.paths['/records/changes/{since}'].get
  const { headers, content } = responses[200]
  const changes = content['application/json'].example
  const { firstPage, lastPage } = spec.paths['/records/history'].get.responses[200].content['application/json'].examples
  const [added] = firstPage.value.records
  const [removed] = lastPage.value.records
  assert.deepEqual(changes.find(c => c.type === 'ADD').record, added)
  assert.deepEqual(changes.find(c => c.type === 'REMOVE').record, removed)
  assert.equal(Date.parse(parameters[0].example), removed.enteredAt)
  assert.equal(Date.parse(headers['X-Sync-Cursor'].example), added.enteredAt)
})

test('the English README links to 简体中文 and the Chinese README links back', () => {
  const english = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  const chinese = readFileSync(new URL('../README.zh.md', import.meta.url), 'utf8')
  const link = '[简体中文](README.zh.md)'
  assert.ok(english.includes(link))
  assert.doesNotMatch(english.replace(link, ''), /\p{Script=Han}/u)
  assert.ok(chinese.includes('[English](README.md)'))
})

test('submission examples default to JSON and contain complete fixture files', () => {
  const { content } = spec.paths['/submissions'].post.requestBody
  assert.deepEqual(Object.keys(content), ['application/json', 'multipart/form-data'])
  const [single, batch] = content['application/json'].schema.oneOf
  const fixture = id => readFileSync(new URL(`./fixtures/${id}.solution`, import.meta.url), 'base64')
  assert.equal(single.$ref, '#/components/schemas/Submission')
  assert.equal(spec.components.schemas.Submission.example.solution, fixture('P007'))
  assert.deepEqual(batch.example.map(entry => entry.solution), [fixture('P007'), fixture('P204')])
})

test('interactive samples require the user to supply an author for each entry', async () => {
  const { content } = spec.paths['/submissions'].post.requestBody
  const { Submission, Author } = spec.components.schemas
  const batch = content['application/json'].schema.oneOf[1].example
  for (const sample of [Submission.example, batch]) {
    const items = await parseBatch(Buffer.from(JSON.stringify(sample)), 'application/json')
    assert.ok(items.every(item => item.error === 'invalid author'))
  }
  const file = new Blob([Buffer.from(Submission.example.solution, 'base64')])
  for (const { properties } of content['multipart/form-data'].schema.oneOf) {
    const form = new FormData()
    for (const [key, field] of Object.entries(properties)) {
      if (key.startsWith('solution')) form.set(key, file)
      if (key.startsWith('author')) {
        assert.equal(field.$ref, '#/components/schemas/Author')
        form.set(key, Author.examples[0])
      }
    }
    const request = new Response(form)
    const items = await parseBatch(await request.arrayBuffer(), request.headers.get('content-type'))
    assert.ok(items.every(item => item.error === 'invalid author'))
  }
})

test('published puzzle and scoring examples match the bundled rules', () => {
  const example = spec.paths['/puzzles'].get.responses[200].content['application/json'].example
  for (const puzzle of example.puzzles) {
    const { bytes, ...metadata } = puzzles.get(puzzle.id)
    assert.deepEqual(puzzle, {
      ...metadata, manifolds: manifoldsFor(metadata.type).map(m => m.id), file: `/puzzles/${metadata.id}/file`,
    })
  }
  for (const manifold of example.manifolds)
    assert.deepEqual(manifold, manifoldsFor(manifold.types[0]).find(m => m.id === manifold.id))
})
