// Regenerate the bundled catalog from the sibling ZLBB checkout (3fa1b713).
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'

const root = new URL('../../reference/zachtronics-leaderboard-bot/src/main/', import.meta.url)
const model = name => readFileSync(new URL(`kotlin/com/faendir/zachtronics/bot/om/model/${name}.kt`, root), 'utf8')
const collections = new Map([
  ['CAMPAIGN', 'Campaign'],
  ['DRM', 'De Re Metallica'],
  ['JOURNAL_XCIX', 'Journal XCIX'],
  ['JOURNAL_CVIII', 'Journal CVIII'],
])
const groups = new Map()
for (const [, group, collection, name] of model('OmGroup').matchAll(/^\s+(\w+)\((\w+), "([^"]+)"/gm)) {
  if (collections.has(collection)) groups.set(group, { collection: collections.get(collection), name })
}

const rows = []
const display = []
for (const [, group, kind, name, id] of model('OmPuzzle').matchAll(/^\s+\w+\((\w+), (\w+), "([^"]+)", "([^"]+)"/gm)) {
  if (!groups.has(group)) continue
  assert.match(id, /^P\d{3}b?$/)
  assert.match(kind, /^(NORMAL|POLYMER_(HEIGHT|WIDTH|SKEW)|PRODUCTION)$/)
  const type = kind.split('_')[0].toLowerCase()
  const bytes = readFileSync(new URL(`resources/om/puzzle/${id}.puzzle`, root))
  rows.push([id, name, type, groups.get(group).collection, bytes.toString('base64')])
  const metadata = { group: groups.get(group).name }
  if (type === 'polymer') metadata.polymerType = kind
  display.push('  ' + JSON.stringify(id) + ': ' + JSON.stringify(metadata))
}
assert.equal(rows.length, 183)
assert.equal(new Set(rows.map(([id]) => id)).size, rows.length)
const json = rows.map(row => JSON.stringify(row)).join(',\n')
writeFileSync(new URL('../src/puzzles.json', import.meta.url), `[\n${json}\n]\n`)
// Keep display metadata out of the verifier's puzzle fingerprint.
writeFileSync(new URL('../src/groups.json', import.meta.url), '{\n' + display.join(',\n') + '\n}\n')
