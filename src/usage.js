import { CPU_LIMIT_MS, VERIFIER_COUNT } from './verify.js'

// One leaderboard object owns all admissions. Leave headroom for traffic
// outside it (edge-only requests, other Workers, retries and analytics lag).
export const SEGMENT = 16
export const PART_BYTES = 1024 * 1024
export const LIMITS = {
  requests: 80_000, reads: 4_000_000, writes: 90_000,
  activeMs: 11_700 * 1000 / 0.128, storage: 950_000_000,
}

const day = now => Math.floor(now / 86_400_000)
const empty = now => ({ day: day(now), requests: 0, reads: 0, writes: 0, activeMs: 0 })

export class Usage {
  constructor(sql) {
    this.sql = sql
    this.last = Date.now()
    this.boards = this.verifiers = this.unsaved = 0
    this.totals = sql.exec('SELECT day, requests, reads, writes, activeMs FROM usage').toArray()[0]
      ?? empty(this.last)
    this.update()
  }

  // Concurrent fetches share the board's active time. Each verifier has
  // its own clock. Include I/O time while an invocation is in flight.
  update(now = Date.now()) {
    if (this.totals.day !== day(now)) {
      this.totals = empty(now)
      this.last = day(now) * 86_400_000
    }
    this.totals.activeMs += Math.max(0, now - this.last) * (Number(this.boards > 0) + this.verifiers)
    this.last = now
    return this.totals
  }

  begin(verifier = false) {
    this.update().requests++
    this.unsaved++
    const field = verifier ? 'verifiers' : 'boards'
    this[field]++
    return () => {
      this.update()
      this[field]--
    }
  }

  save() {
    const t = this.update()
    // Count the counter write itself, without recursively metering it.
    this.sql.exec('INSERT OR REPLACE INTO usage VALUES (1, ?, ?, ?, ?, ?)',
      t.day, t.requests, t.reads, ++t.writes, Math.ceil(t.activeMs))
    this.unsaved = 0
  }

  // Flush read traffic in groups. Reads must still work when writes are suspended.
  flushReads() {
    if (this.unsaved < 64 || this.totals.writes >= LIMITS.writes) return
    try {
      this.save()
    } catch (error) {
      // A failed counter write must not turn a successful query into a 503.
      this.unsaved = 0
      console.error('Usage checkpoint failed', error.name)
    }
  }

  allow(reservations, staging = 0) {
    // Existing uploads already count in databaseSize. Leave space for records,
    // indexes and checkpoints even when every queued solution wins.
    const future = reservations.reduce((bytes, r) => bytes + r.storage, staging)
    return this.sql.databaseSize + future < LIMITS.storage && this.dailyBudget(reservations)
  }

  dailyBudget(reservations) {
    const need = { ...this.update() }
    for (const r of reservations) {
      need.requests += r.requests
      need.reads += r.reads
      need.writes += r.writes
      need.activeMs += r.activeMs
    }
    return need.requests <= LIMITS.requests && need.reads <= LIMITS.reads &&
      need.writes <= LIMITS.writes && need.activeMs <= LIMITS.activeMs
  }
}

// Reserve before acceptance, settle from actual SQL counters and RPC calls.
// A new point may retire the entire current frontier for its puzzle.
export function reserve(count, active, bodyBytes) {
  const segments = Math.ceil(count / SEGMENT)
  return {
    // A retired record ID has up to 16 decimal digits and one JSON separator.
    storage: bodyBytes + 1024 * count + 17 * active + 8192,
    requests: count + segments + 1,
    reads: 33 + 4 * count + 2 * active + segments * 10,
    // One publication, records and indexes, old frontier edits, progress and two-way staging.
    writes: 17 + 4 * count + 2 * active + 4 * segments + 4 * Math.ceil(bodyBytes / PART_BYTES),
    activeMs: 1000 + (count + Math.ceil(count / VERIFIER_COUNT)) * CPU_LIMIT_MS,
  }
}

// A recovery pass can publish the entire receipt, even if it simulates
// only one segment. Keep the original SQL and storage reservations.
const segment = reserve(SEGMENT, 0, 0)
export function recoveryCost(reservation) {
  return {
    ...reservation,
    requests: Math.min(reservation.requests, segment.requests),
    activeMs: Math.min(reservation.activeMs, segment.activeMs),
  }
}
