import assert from 'node:assert/strict'
import test from 'node:test'
import { puzzles } from '../src/catalog.js'
import { champions, defineManifold, frontier, manifoldsFor, weeklyRankings } from '../src/rules.js'

const [normal] = manifoldsFor('normal')
const [production] = manifoldsFor('production')
const record = (id, C, G, A, I, T = true) => ({ id, score: { C, G, A, I, T } })

test('catalog contains only canonical official puzzles, including suffixed IDs', () => {
  assert.equal(puzzles.size, 183)
  const counts = {}
  const polymers = {}
  let total = 0
  const decoder = new TextDecoder()
  for (const [id, puzzle] of puzzles) {
    const { name, bytes, collection, type } = puzzle
    assert.equal(id, puzzle.id)
    assert.match(id, /^P\d{3}b?$/)
    assert.ok(bytes instanceof Uint8Array)
    assert.deepEqual([...bytes.subarray(0, 4)], [3, 0, 0, 0])
    assert.equal(decoder.decode(bytes.subarray(5, 5 + bytes[4])).toLowerCase(), name.toLowerCase())
    total += bytes.length
    const byType = counts[collection] ??= [0, 0, 0]
    byType[['normal', 'polymer', 'production'].indexOf(type)]++
    if (type === 'polymer') polymers[puzzle.polymerType] = (polymers[puzzle.polymerType] ?? 0) + 1
    else assert.ok(!('polymerType' in puzzle))
  }
  assert.deepEqual(polymers, { POLYMER_HEIGHT: 25, POLYMER_WIDTH: 5, POLYMER_SKEW: 1 })
  assert.equal(total, 31132)
  assert.deepEqual(counts, {
    Campaign: [30, 6, 11],
    'De Re Metallica': [14, 1, 2],
    'Journal XCIX': [41, 10, 8],
    'Journal CVIII': [39, 14, 7],
  })
  for (const id of ['P030', 'P031', 'P091']) {
    assert.ok(puzzles.has(id + 'b'))
    assert.ok(!puzzles.has(id))
  }
  assert.ok(!puzzles.has('w1611998067') && !puzzles.has('week1'))
})

test('catalog rules expose exactly the two manifolds and their completed sort orders', () => {
  assert.deepEqual(manifoldsFor('polymer'), [normal])
  assert.deepEqual(manifoldsFor('normal').map(m => m.id), ['@aV'])
  assert.deepEqual(manifoldsFor('production').map(m => m.id), ['@iV'])
  assert.deepEqual(manifoldsFor('unknown'), [])
  const orders = m => Object.fromEntries(m.categories.map(c => [c.id, c.order]))
  assert.deepEqual(orders(normal), {
    CG: 'CGAIT', GC: 'GCAIT', CA: 'CAGIT', AC: 'ACGIT', GA: 'GACIT', AG: 'AGCIT',
    IC: 'ICGAT', IG: 'IGCAT', IA: 'IAGCT', TC: 'CGAI', TG: 'GCAI', TA: 'AGCI',
    TI: 'IGCA', Sum: 'GCAIT', Sum4: 'GCAIT',
  })
  assert.deepEqual(orders(production), {
    CG: 'CGIAT', GC: 'GCIAT', IC: 'ICGAT', IG: 'IGCAT',
    TC: 'CGIA', TG: 'GCIA', TI: 'IGCA', Sum: 'GCIAT',
  })
})

test('receipt order breaks ties, and frontier retains records with no category wins', () => {
  const a = record('a', 80, 150, 40, 16)
  const b = record('b', 100, 130, 45, 18)
  const c = record('c', 120, 110, 50, 20)
  const duplicate = { ...b, id: 'duplicate' }
  const all = Object.freeze([a, b, duplicate, c])
  const winners = frontier(normal, all)
  assert.deepEqual(winners, [a, b, c])
  assert.equal(winners[1], b)
  assert.ok(!Object.values(champions(normal, winners)).includes(b.id))
  assert.deepEqual(frontier(normal, [duplicate, b]), [duplicate])
  assert.deepEqual(frontier(normal, [...all, record('d', 80, 110, 40, 16)]).map(r => r.id), ['d'])
})

test('incremental updates match a full frontier and preserve the original records', () => {
  const old = Object.freeze([record('a', 80, 150, 40, 16), record('b', 100, 130, 45, 18)])
  const batch = [{ ...old[0], id: 'tie' }, record('c', 90, 130, 45, 18)]
  const result = frontier(normal, batch, old)
  assert.deepEqual(result, frontier(normal, [...old, ...batch]))
  assert.equal(result[0], old[0])
  assert.equal(result[1], batch[1])
  assert.notEqual(frontier(normal, [], old), old)
})

test('production retains area and both manifolds favor trackless solutions', () => {
  const small = record('small', 100, 110, 74, 10)
  const large = record('large', 100, 110, 75, 10)
  const tracked = record('tracked', 100, 110, 74, 10, false)
  for (const m of [normal, production]) {
    assert.deepEqual(frontier(m, [large, tracked, small]), [small])
    assert.equal(champions(m, [tracked, small]).CG, small.id)
    assert.ok(Object.values(champions(m, [])).every(id => id === null))
    for (const [category, id] of Object.entries(champions(m, [tracked]))) {
      assert.equal(id, category.startsWith('T') ? null : tracked.id)
    }
  }
})

test('weekly orders use category tiebreaks and a leading T requires trackless solutions', () => {
  const records = [
    record('large', 100, 110, 75, 10),
    record('tracked', 100, 110, 74, 10, false),
    record('small', 100, 110, 74, 10),
    record('fast', 80, 120, 75, 8),
  ]
  const ids = (type, order) => weeklyRankings(type, order, records).map(r => r.id)
  assert.deepEqual(ids('production', 'GCI'), ['small', 'tracked', 'large', 'fast'])
  assert.deepEqual(ids('production', 'TGCI'), ['small', 'large', 'fast'])
  for (const type of ['normal', 'polymer']) {
    assert.deepEqual(ids(type, 'CGAI'), ['fast', 'small', 'tracked', 'large'])
    assert.deepEqual(ids(type, 'TCGAI'), ['fast', 'small', 'large'])
  }
})

test('sums use manifold-specific metrics and TI breaks ties by cost before cycles', () => {
  const records = [record('a', 50, 40, 2, 50), record('b', 60, 40, 20, 5)]
  assert.equal(champions(normal, records).Sum, 'a')
  assert.equal(champions(normal, records).Sum4, 'b')
  assert.equal(champions(production, records).Sum, 'b')
  const tied = [record('fast', 60, 90, 50, 10), record('cheap', 70, 80, 50, 10)]
  for (const m of [normal, production]) {
    assert.equal(champions(m, tied).Sum, 'cheap')
    const result = champions(m, [...tied, record('tracked', 40, 50, 50, 5, false)])
    assert.equal(result.CG, 'tracked')
    assert.equal(result.TC, 'fast')
    assert.equal(result.TI, 'cheap')
  }
})

test('a new category or manifold needs no changes to comparison or catalog serialization', () => {
  const extra = defineManifold({ ...normal, categories: [...normal.categories, 'CI'] })
  const alternate = defineManifold({
    id: '@test', types: ['normal'], metrics: 'CGI',
    categories: [{ id: 'custom', sum: 'GI' }],
  })
  const records = [record(1, 60, 90, 50, 20), record(2, 60, 80, 60, 10)]
  assert.deepEqual(frontier(extra, records), records)
  assert.equal(extra.categories.at(-1).order, 'CIGAT')
  assert.equal(champions(JSON.parse(JSON.stringify(extra)), records).CI, 2)
  assert.deepEqual(frontier(alternate, records), [records[1]])
  assert.deepEqual(champions(alternate, records), { custom: 2 })
  assert.equal(normal.categories.length, 15)
  assert.throws(() => defineManifold({ ...normal, categories: ['CG', 'CG'] }))
  assert.throws(() => defineManifold({ ...normal, categories: ['CX'] }))
})
