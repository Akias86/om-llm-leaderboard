import { publicPuzzles, puzzles } from './catalog.js'
import { champions, frontier, manifoldsFor, weeklyRankings } from './rules.js'
import { equalBytes, prepare } from './solution.js'
import { PART_BYTES, reserve, Usage } from './usage.js'

// Standard record queries omit author, original bytes and fingerprints.
const columns = 'id, puzzleId, score, comment, enteredAt, active'
function publicRecord(row) {
  return {
    ...row, score: JSON.parse(row.score), active: Boolean(row.active),
    file: '/records/' + row.id + '/file',
  }
}

function rankManifolds(type, active) {
  const rules = manifoldsFor(type)
  return rules.map(rule => {
    const records = rules.length === 1 ? active : frontier(rule, active)
    return { id: rule.id, records, champions: champions(rule, records) }
  })
}

export class Ledger {
  constructor(storage) {
    this.storage = storage
    this.sql = storage.sql
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS pending(
        id INTEGER PRIMARY KEY AUTOINCREMENT, contentType TEXT NOT NULL, body BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS timeouts(
        batch INTEGER REFERENCES pending(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, PRIMARY KEY(batch, position)
      );
      CREATE TABLE IF NOT EXISTS sources(
        key TEXT PRIMARY KEY, minute INTEGER NOT NULL, count INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS usage(
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), day INTEGER, requests INTEGER,
        reads INTEGER, writes INTEGER, activeMs INTEGER
      );
      CREATE TABLE IF NOT EXISTS pending_parts(
        batch INTEGER REFERENCES pending(id) ON DELETE CASCADE, part INTEGER, data BLOB NOT NULL,
        PRIMARY KEY(batch, part)
      );
      CREATE TABLE IF NOT EXISTS queue_meta(
        batch INTEGER PRIMARY KEY REFERENCES pending(id) ON DELETE CASCADE,
        puzzles TEXT NOT NULL, reservation TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS retries(
        batch INTEGER PRIMARY KEY REFERENCES pending(id) ON DELETE CASCADE,
        retryAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS progress(
        batch INTEGER PRIMARY KEY REFERENCES pending(id) ON DELETE CASCADE,
        version TEXT NOT NULL, results TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS records(
        id INTEGER PRIMARY KEY, puzzleId TEXT NOT NULL, score TEXT NOT NULL,
        enteredAt INTEGER NOT NULL, active INTEGER NOT NULL,
        author TEXT NOT NULL, comment TEXT NOT NULL, fingerprint TEXT NOT NULL, original BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS history ON records(puzzleId, id);
      CREATE INDEX IF NOT EXISTS current ON records(puzzleId) WHERE active=1;
      CREATE INDEX IF NOT EXISTS lookup ON records(fingerprint);
      CREATE TABLE IF NOT EXISTS publications(
        at INTEGER PRIMARY KEY, lastId INTEGER NOT NULL, retired TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS weekly(
        startsAt INTEGER PRIMARY KEY, puzzleId TEXT NOT NULL, "order" TEXT NOT NULL,
        round INTEGER NOT NULL, randomness TEXT NOT NULL
      );
    `)
    this.usage = new Usage(this.sql)
  }

  rows(sql, ...params) {
    const cursor = this.sql.exec(sql, ...params)
    const rows = cursor.toArray()
    const totals = this.usage.update()
    totals.reads += cursor.rowsRead ?? rows.length
    totals.writes += cursor.rowsWritten ?? 0
    return rows
  }

  describe(items, bytes) {
    const ids = [...new Set(items.map(item => item.puzzleId).filter(Boolean))]
    const active = ids.length ? this.rows(`SELECT count(*) AS n FROM records WHERE active=1
      AND puzzleId IN (SELECT value FROM json_each(?))`, JSON.stringify(ids))[0].n : 0
    return { puzzles: ids, reservation: reserve(items.length, active, bytes) }
  }

  // Only admitted batches consume the minute allowance. Never store the IP.
  chargeSource(key, minute, count, limit) {
    const used = this.rows('SELECT count FROM sources WHERE key=? AND minute=?', key, minute)[0]?.count ?? 0
    if (used + count > limit) return false
    this.rows('INSERT OR REPLACE INTO sources VALUES (?, ?, ?)', key, minute, used + count)
    return true
  }

  // First MiB stays in the original pending row, so legacy requests still load.
  enqueue(contentType, body, meta) {
    const id = this.rows('INSERT INTO pending(contentType, body) VALUES (?, ?) RETURNING id',
      contentType, body.byteLength <= PART_BYTES ? body : body.slice(0, PART_BYTES))[0].id
    for (let offset = PART_BYTES; offset < body.byteLength; offset += PART_BYTES)
      this.rows('INSERT INTO pending_parts VALUES (?, ?, ?)', id, offset / PART_BYTES,
        body.slice(offset, offset + PART_BYTES))
    if (meta) this.saveMeta(id, meta)
    this.usage.save()
    return id
  }

  saveMeta(id, { puzzles, reservation }) {
    this.rows('INSERT INTO queue_meta VALUES (?, ?, ?)', id,
      JSON.stringify(puzzles), JSON.stringify(reservation))
  }

  pending(id) {
    const row = this.rows('SELECT contentType, body FROM pending WHERE id=?', id)[0]
    const rest = this.rows('SELECT data FROM pending_parts WHERE batch=? ORDER BY part', id)
    if (rest.length) {
      const data = new Uint8Array(PART_BYTES * rest.length + rest.at(-1).data.byteLength)
      data.set(new Uint8Array(row.body))
      for (const [i, part] of rest.entries()) data.set(new Uint8Array(part.data), (i + 1) * PART_BYTES)
      row.body = data.buffer
    }
    return row
  }

  checkpoint(id, version, results) {
    this.rows('INSERT OR REPLACE INTO progress VALUES (?, ?, ?)', id, version, JSON.stringify(results))
    this.usage.save()
  }

  previous(hash, canonical) {
    for (const row of this.rows('SELECT original, score FROM records WHERE fingerprint=?', hash)) {
      if (equalBytes(prepare(new Uint8Array(row.original)).canonical, canonical))
        return { score: JSON.parse(row.score) }
    }
  }

  current(puzzle) {
    return this.rows('SELECT ' + columns + ' FROM records WHERE puzzleId=? AND active=1 ORDER BY id',
      puzzle).map(publicRecord)
  }

  standings(puzzle) {
    return { puzzle, manifolds: rankManifolds(puzzles.get(puzzle).type, this.current(puzzle)) }
  }

  weeklyRankings({ puzzleId, order, startsAt, endsAt }, showAuthor = false) {
    // Bound the history index scan by publication IDs, including legacy rows without a publication log.
    const rows = this.rows(`SELECT id, score${showAuthor ? ', author' : ''} FROM records
      WHERE puzzleId=? AND id>COALESCE((SELECT lastId FROM publications WHERE at<? ORDER BY at DESC LIMIT 1), 0)
      AND id<=COALESCE((SELECT lastId FROM publications WHERE at<? ORDER BY at DESC LIMIT 1), ?)
      AND enteredAt>=? AND enteredAt<?`, puzzleId, startsAt, endsAt, Number.MAX_SAFE_INTEGER, startsAt, endsAt)
    for (const row of rows) row.score = JSON.parse(row.score)
    return weeklyRankings(puzzles.get(puzzleId).type, order, rows)
  }

  allChampions() {
    if (this.championSummary) return this.championSummary
    const rows = this.rows('SELECT puzzleId, id, score FROM records WHERE active=1 ORDER BY puzzleId, id')
    const byPuzzle = Map.groupBy(rows, row => row.puzzleId)
    this.championSummary = { puzzles: publicPuzzles.map(puzzle => {
      const active = (byPuzzle.get(puzzle.id) ?? []).map(row => ({ id: row.id, score: JSON.parse(row.score) }))
      const manifolds = rankManifolds(puzzle.type, active).map(({ id, champions }) => ({ id, champions }))
      const winners = new Set(manifolds.flatMap(m => Object.values(m.champions)))
      const records = active.filter(record => winners.has(record.id))
      return { ...puzzle, manifolds, records }
    }) }
    return this.championSummary
  }

  history(puzzle, before, limit) {
    const lastId = before === null ? Number.MAX_SAFE_INTEGER : before - 1
    const rows = puzzle === null
      ? this.rows(`SELECT ${columns} FROM records WHERE id<=? ORDER BY id DESC LIMIT ?`, lastId, limit + 1)
      : this.rows(`SELECT ${columns} FROM records WHERE puzzleId=? AND id<=? ORDER BY id DESC LIMIT ?`,
        puzzle, lastId, limit + 1)
    const records = rows.slice(0, limit).map(publicRecord)
    return { puzzle, records, nextBefore: rows.length > limit ? records.at(-1).id : null }
  }

  lastPublication() {
    return this.rows('SELECT enteredAt FROM records ORDER BY id DESC LIMIT 1')[0]?.enteredAt ?? 0
  }

  changes(since) {
    const cursor = this.lastPublication()
    if (since >= cursor) return { cursor, changes: [] }

    const lastId = since <= 0 ? 0 : this.rows(
      'SELECT lastId FROM publications WHERE at<=? ORDER BY at DESC LIMIT 1', since)[0]?.lastId
    let added, removed = []
    if (lastId !== undefined) {
      added = this.rows('SELECT ' + columns + ' FROM records WHERE id>? AND active=1 ORDER BY id', lastId)
      // A record added and retired in the same interval belongs to neither snapshot.
      if (lastId) removed = this.rows(`SELECT ${columns} FROM records WHERE id IN (
        SELECT value FROM publications, json_each(retired) WHERE at>? AND value<=?
      ) ORDER BY id`, since, lastId).map(publicRecord)
    } else {
      // Older databases have no retirement times. Reconstruct only the affected puzzles.
      added = this.rows('SELECT ' + columns + ' FROM records WHERE active=1 AND enteredAt>? ORDER BY id', since)
      for (const puzzle of new Set(added.map(row => row.puzzleId))) {
        const old = this.rows('SELECT ' + columns + ' FROM records WHERE puzzleId=? AND enteredAt<=? ORDER BY id',
          puzzle, since).map(publicRecord)
        const rules = manifoldsFor(puzzles.get(puzzle).type)
        const previous = new Set(rules.flatMap(rule => frontier(rule, old)))
        for (const record of previous) if (!record.active) removed.push(record)
      }
    }
    return { cursor, changes: [
      ...removed.map(record => ({ type: 'REMOVE', record })),
      ...added.map(row => ({ type: 'ADD', record: publicRecord(row) })),
    ] }
  }

  publish(batchId, items) {
    const batch = this.storage.transactionSync(() => {
      if (!this.rows('DELETE FROM pending WHERE id=? RETURNING id', batchId).length)
        throw new Error('batch no longer pending')
      // Give batches distinct sync cursors even within one clock tick or after a restart.
      const enteredAt = Math.max(Date.now(), this.lastPublication() + 1)
      const retired = []
      let lastId
      const results = items.map(({ error }) => error ? { status: 'FAILURE', error } : null)
      const groups = new Map()
      for (const [index, item] of items.entries()) {
        if (item.error) continue
        if (!groups.has(item.puzzleId)) groups.set(item.puzzleId, [])
        groups.get(item.puzzleId).push({ ...item, index })
      }
      for (const [puzzle, candidates] of groups) {
        const old = this.current(puzzle)
        const rules = manifoldsFor(puzzles.get(puzzle).type)
        const keep = new Set(rules.flatMap(rule =>
          frontier(rule, candidates, rules.length === 1 ? old : frontier(rule, old))))
        for (const row of old) {
          if (keep.has(row)) continue
          this.rows('UPDATE records SET active=0 WHERE id=?', row.id)
          retired.push(row.id)
        }
        for (const row of candidates) {
          if (!keep.has(row)) continue
          row.id = this.rows(`INSERT INTO records
            (puzzleId, score, enteredAt, active, author, comment, fingerprint, original)
            VALUES (?, ?, ?, 1, ?, ?, ?, ?) RETURNING id`,
            puzzle, JSON.stringify(row.score), enteredAt, row.author, row.comment,
            row.hash, row.original.buffer)[0].id
          lastId = row.id
          results[row.index] = { status: 'SUCCESS', id: row.id, score: row.score }
        }
        for (const row of candidates) {
          if (keep.has(row)) continue
          const same = [...keep].find(other =>
            Array.from('CGAIT').every(key => row.score[key] === other.score[key]))
          results[row.index] = same
            ? { status: 'ALREADY_PRESENT', id: same.id, score: row.score }
            : { status: 'NOTHING_BEATEN', score: row.score }
        }
      }
      if (lastId) this.rows('INSERT INTO publications VALUES (?, ?, ?)', enteredAt, lastId, JSON.stringify(retired))
      this.usage.save()
      return { results }
    })
    if (batch.results.some(item => item.status === 'SUCCESS')) this.championSummary = null
    return batch
  }
}
