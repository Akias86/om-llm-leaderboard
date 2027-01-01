// Positive means minimize. T is true for trackless solutions and is preferred.
const direction = { C: 1, G: 1, A: 1, I: 1, T: -1 }

// Metrics define both the Pareto axes and their default tiebreak order.
// A category can use a metric sequence as shorthand, or declare its own
// label, primary order, sum and trackless requirement independently.
export function defineManifold({ id, types, metrics, categories }) {
  if (!metrics || [...metrics].some(key => !direction[key]) || new Set(metrics).size !== metrics.length) {
    throw new Error(`Invalid metrics for ${id}`)
  }
  const seen = new Set()
  const rules = categories.map(spec => {
    const rule = typeof spec === 'string' ? { id: spec, order: spec } : spec
    const { order = '', sum = '', trackless } = rule
    if (!rule.id || seen.has(rule.id) || [...(order + sum)].some(key => !metrics.includes(key)) ||
        (trackless && !metrics.includes('T')) || sum.includes('T')) {
      throw new Error(`Invalid category ${id}/${rule.id}`)
    }
    seen.add(rule.id)
    const keys = [...new Set(order + metrics)].filter(key => !trackless || key !== 'T')
    return { ...rule, order: keys.join('') }
  })
  return { id, types, metrics, categories: rules }
}

const trackless = order => ({ id: 'T' + order, order, trackless: true })
const manifolds = [
  defineManifold({
    id: '@aV', types: ['normal', 'polymer'], metrics: 'GCAIT',
    categories: [
      'CG', 'GC', 'CA', 'AC', 'GA', 'AG', 'IC', 'IG', 'IA',
      trackless('C'), trackless('G'), trackless('A'), trackless('I'),
      { id: 'Sum', sum: 'CGA' }, { id: 'Sum4', sum: 'CGAI' },
    ],
  }),
  defineManifold({
    id: '@iV', types: ['production'], metrics: 'GCIAT',
    categories: [
      'CG', 'GC', 'IC', 'IG', trackless('C'), trackless('G'), trackless('I'),
      { id: 'Sum', sum: 'CGI' },
    ],
  }),
]

export function manifoldsFor(type) {
  return manifolds.filter(manifold => manifold.types.includes(type))
}

function dominates(metrics, a, b) {
  for (const key of metrics) {
    if ((a[key] - b[key]) * direction[key] > 0) return false
  }
  return true
}

// Incumbents must already be this manifold's frontier. Earlier records win ties.
export function frontier({ metrics }, records, incumbents = []) {
  let current = [...incumbents]
  for (const record of records) {
    if (current.some(other => dominates(metrics, other.score, record.score))) continue
    current = current.filter(other => !dominates(metrics, record.score, other.score))
    current.push(record)
  }
  return current
}

function compare({ sum, order }, a, b) {
  if (sum) {
    let difference = 0
    for (const key of sum) difference += a[key] - b[key]
    if (difference) return difference
  }
  for (const key of order) {
    const difference = (a[key] - b[key]) * direction[key]
    if (difference) return difference
  }
  return 0
}

export function champions({ categories }, records) {
  return Object.fromEntries(categories.map(rule => {
    let best
    for (const record of records) {
      if (rule.trackless && !record.score.T) continue
      if (!best || compare(rule, record.score, best.score) < 0) best = record
    }
    return [rule.id, best?.id ?? null]
  }))
}

export function weeklyRankings(type, order, records) {
  const [manifold] = manifoldsFor(type)
  const category = order.startsWith('T') ? trackless(order.slice(1)) : order
  const [rule] = defineManifold({ ...manifold, categories: [category] }).categories
  return records.filter(row => !rule.trackless || row.score.T)
    .sort((a, b) => compare(rule, a.score, b.score))
    .map((row, i) => ({ rank: i + 1, ...row }))
}
