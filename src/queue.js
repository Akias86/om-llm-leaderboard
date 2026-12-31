import { recoveryCost, SEGMENT } from './usage.js'
import { parseBatch } from './submission.js'
import { equalBytes, fingerprint } from './solution.js'
import { CYCLE_LIMIT, COLLISION_CHECK_LIMIT, CPU_LIMIT_MS, CPU_TIMEOUT, VERIFIER_COUNT } from './verify.js'

// Pinned Wasm, scoring defaults and bundled puzzles. Changing any simulation
// input must invalidate archived results. The version is checked in tests.
export const VERSION = `v1:8396d5d71e4f31b8:848a4449ecffeb6b:${CYCLE_LIMIT}:${COLLISION_CHECK_LIMIT}:${CPU_LIMIT_MS}`

// Keep only order, resource reservations and live waiters for queued receipts.
export class Queue {
  constructor(ledger, simulate) {
    this.ledger = ledger
    this.simulate = simulate
    this.jobs = new Map()
    this.byPuzzle = new Map()
    this.running = new Map()
    this.staged = new Map()
    this.available = VERIFIER_COUNT
    this.waiting = []
  }

  async restore() {
    const rows = this.ledger.rows(`SELECT id, puzzles, reservation, retryAt FROM pending
      LEFT JOIN queue_meta ON queue_meta.batch=id LEFT JOIN retries ON retries.batch=id ORDER BY id`)
    for (const row of rows) {
      if (row.puzzles !== null) {
        this.add(row.id, { puzzles: JSON.parse(row.puzzles), reservation: JSON.parse(row.reservation) })
      } else {
        // Only old receipts lack metadata. Upgrade one at a time.
        const { body, contentType } = this.ledger.pending(row.id)
        const meta = this.ledger.describe(await parseBatch(body, contentType, Infinity), body.byteLength)
        this.ledger.saveMeta(row.id, meta)
        this.add(row.id, meta)
      }
      if (row.retryAt) this.jobs.get(row.id).retryAt = row.retryAt
    }
    // Rebuild the duplicate index without reading any solution files.
    for (const { batch, position, hash } of this.ledger.rows(`SELECT batch, e.key AS position,
      json_extract(e.value, '$.hash') AS hash FROM progress, json_each(results) AS e
      WHERE version=? AND hash IS NOT NULL`, VERSION))
      this.stage(hash, batch, position)
  }

  stage(hash, id, index) {
    // Matching receipts share a puzzle, so the latest one is cleaned up last.
    if ((this.staged.get(hash)?.id ?? 0) < id) this.staged.set(hash, { id, index })
  }

  add(id, { puzzles, reservation }) {
    const job = { id, puzzles, reservation, retryAt: 0 }
    this.jobs.set(id, job)
    for (const puzzle of puzzles) {
      if (!this.byPuzzle.has(puzzle)) this.byPuzzle.set(puzzle, new Set())
      this.byPuzzle.get(puzzle).add(job)
    }
    return job
  }

  // A cross-puzzle batch must be the oldest receipt on every affected board.
  previous(job) {
    for (const puzzle of job.puzzles) {
      const head = this.byPuzzle.get(puzzle).values().next().value
      if (head !== job) return head
    }
  }

  remove(job) {
    this.jobs.delete(job.id)
    for (const [hash, entry] of this.staged) {
      if (entry.id === job.id) this.staged.delete(hash)
    }
    for (const puzzle of job.puzzles) {
      const pending = this.byPuzzle.get(puzzle)
      pending.delete(job)
      if (!pending.size) this.byPuzzle.delete(puzzle)
    }
  }

  async load(id) {
    const { body, contentType } = this.ledger.pending(id)
    return parseBatch(body, contentType, Infinity)
  }

  // Decode at most one extra batch to confirm the bytes behind a saved digest.
  async stagedResult(hash, canonical) {
    let entry = this.staged.get(hash)
    while (entry && this.comparing && this.comparing.id !== entry.id) {
      await this.comparing.items
      entry = this.staged.get(hash)
    }
    if (!entry) return
    const batch = this.comparing ??= {
      id: entry.id, items: this.load(entry.id), results: this.saved(entry.id),
    }
    try {
      const items = await batch.items
      if (equalBytes(items[entry.index].canonical, canonical)) return batch.results[entry.index]
    } finally {
      if (this.comparing === batch) this.comparing = null
    }
  }

  saved(id) {
    const saved = this.ledger.rows('SELECT results FROM progress WHERE batch=? AND version=?', id, VERSION)[0]
    return saved ? JSON.parse(saved.results) : []
  }

  async check(batch, index, handles) {
    const item = batch.items[index]
    if (item.error) return { error: item.error }
    const hash = await fingerprint(item.canonical, VERSION)
    if (!this.running.has(hash)) {
      const saved = batch.results.find((r, i) =>
        r?.hash === hash && equalBytes(batch.items[i].canonical, item.canonical))
      if (saved) return saved
      if (this.staged.has(hash)) {
        const staged = await this.stagedResult(hash, item.canonical)
        if (staged) return staged
      }
    }
    // A concurrent check can start while a checkpoint is being decoded.
    const matching = this.running.get(hash) ?? new Set()
    const match = Array.from(matching).find(t => equalBytes(t.canonical, item.canonical))
    if (match) {
      // A queue of duplicates must not monopolize every decode permit while
      // one verifier works. Wait for borrowed results after unloading the files.
      const copy = this.verdict(batch.id, index, match)
      if (match.owner === batch.id) batch.follow(index, copy)
      else batch.copies.push(copy.then(result => ({ index, result }), error => ({ error })))
      return
    }
    const archived = this.ledger.previous(hash, item.canonical)
    if (archived) return { hash, ...archived }
    const promise = this.simulate(item.puzzleId, item.canonical)
    const task = { hash, canonical: item.canonical, promise, owner: batch.id }
    matching.add(task)
    this.running.set(hash, matching)
    handles.push(task)
    return this.verdict(batch.id, index, task)
  }

  async verdict(id, index, { promise, hash }) {
    const result = await promise
    if (result.error === CPU_TIMEOUT)
      this.ledger.rows('INSERT INTO timeouts VALUES (?, ?)', id, index)
    return { hash, ...result }
  }

  async verify(batch, handles, once) {
    const { id, items, results } = batch
    const pending = items.map((_, i) => i).filter(i => !results[i])
    let next = 0, completed = 0, failure
    let limit = once ? Math.min(SEGMENT, pending.length) : pending.length
    const record = (i, result) => {
      results[i] = result
      if (++completed % SEGMENT === 0 && completed < pending.length)
        this.saveProgress(id, results)
    }
    const failed = error => {
      failure ??= error
      limit = Math.min(limit, Math.ceil(next / SEGMENT) * SEGMENT)
    }
    const copies = []
    batch.follow = (i, promise) => copies.push(promise.then(result => record(i, result)).catch(failed))
    // Refill as individual checks finish. A checkpoint is not a barrier for slow inputs.
    const run = async () => {
      while (next < limit) {
        const i = pending[next++]
        try {
          const result = await this.check(batch, i, handles)
          if (result) record(i, result)
        } catch (error) {
          failed(error)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(SEGMENT, limit) }, run))
    await Promise.all(copies)
    return { complete: limit === pending.length, failure }
  }

  saveProgress(id, results, complete = false) {
    this.ledger.checkpoint(id, VERSION, results)
    if (complete) this.jobs.get(id).verified = true
    if (this.comparing?.id === id) this.comparing.results = results.slice()
    for (const [index, result] of results.entries()) {
      if (result?.hash) this.stage(result.hash, id, index)
    }
  }

  async process(job, once) {
    const { id } = job
    const items = await this.load(id)
    for (const { position } of this.ledger.rows('SELECT position FROM timeouts WHERE batch=?', id))
      items[position].error = CPU_TIMEOUT
    const results = this.saved(id)
    const handles = [], copies = []
    try {
      const { complete, failure } = await this.verify({ id, items, results, copies }, handles, once)
      if (copies.length) return { copies, results, complete, failure }
      if (failure) {
        this.saveProgress(id, results)
        throw failure
      }
      if (!complete) return
      if (this.previous(job)) {
        this.saveProgress(id, results, true)
        return
      }
      const response = this.ledger.publish(id, items.map((item, i) => ({ ...item, ...results[i] })))
      this.remove(job)
      return response
    } finally {
      for (const task of handles) {
        const set = this.running.get(task.hash)
        set.delete(task)
        if (!set.size) this.running.delete(task.hash)
      }
    }
  }

  // Limit decoded files in memory, never durable admissions. Release the files
  // and the permit before waiting for an earlier receipt to publish.
  async work(job, once) {
    if (this.available) this.available--
    else await new Promise(resolve => this.waiting.push(resolve))
    let output
    try {
      output = await this.process(job, once)
    } finally {
      if (this.waiting.length) this.waiting.shift()()
      else this.available++
    }
    if (!output?.copies) return output
    const { results, complete, copies } = output
    let { failure } = output
    for (const copy of await Promise.all(copies)) {
      if (copy.error) failure ??= copy.error
      else results[copy.index] = copy.result
    }
    this.saveProgress(job.id, results, complete && !failure)
    if (failure) throw failure
    if (complete && !this.previous(job)) return this.work(job, once)
  }

  async execute(job, once) {
    const response = await this.work(job, once)
    if (response || once) return response
    // Help orphaned predecessors after a restart. Bound each HTTP request's
    // additional RPCs; the durable alarm continues a longer backlog.
    let help = 32
    for (;;) {
      let previous = this.previous(job)
      if (!previous) return this.work(job, false)
      for (let head; (head = this.previous(previous));) previous = head
      if (previous.promise) {
        await previous.promise
        continue
      }
      // Release this request's reservation if keeping it would block recovery.
      if (previous.retryAt > Date.now() ||
          !this.ledger.usage.dailyBudget([...this.runningCosts(), recoveryCost(previous.reservation)]))
        throw new Error('Earlier receipt awaiting recovery')
      if (help-- > 0) await this.start(previous, true)
      else {
        previous.wakeup ??= Promise.withResolvers()
        await previous.wakeup.promise
      }
    }
  }

  start(job, once = false) {
    if (job.promise) return once ? job.promise : job.promise.then(done => done ?? this.start(job))
    job.cost = once ? recoveryCost(job.reservation) : job.reservation
    job.promise = this.execute(job, once).catch(error => {
      if (once) {
        job.retryAt = Date.now() + 5 * 60_000
        this.ledger.rows('INSERT OR REPLACE INTO retries VALUES (?, ?)', job.id, job.retryAt)
        console.warn('Recovery delayed for receipt', job.id, error?.name)
      }
      throw error
    }).finally(() => {
      job.promise = null
      job.wakeup?.resolve()
      job.wakeup = null
    })
    return job.promise
  }

  runningCosts() {
    return [...this.jobs.values()].filter(job => job.promise).map(job => job.cost)
  }

  recoveryPlan() {
    const now = Date.now()
    const reserved = this.runningCosts()
    const ready = []
    let next = reserved.length ? now + 60_000 : Infinity
    for (const job of this.jobs.values()) {
      if (ready.length === this.available) break
      if (job.promise || (job.verified && this.previous(job))) continue
      if (job.retryAt > now) {
        next = Math.min(next, job.retryAt)
        continue
      }
      const cost = recoveryCost(job.reservation)
      if (!this.ledger.usage.dailyBudget([...reserved, cost])) {
        next = Math.min(next, (Math.floor(now / 86_400_000) + 1) * 86_400_000)
        continue
      }
      reserved.push(cost)
      ready.push(job)
    }
    return { ready, next: ready.length ? now + 1000 : next }
  }

  async recover() {
    const { ready, next } = this.recoveryPlan()
    if (!ready.length) return next
    // Rotate recovery work only. The byPuzzle sets retain receipt order.
    for (const job of ready) {
      this.jobs.delete(job.id)
      this.jobs.set(job.id, job)
    }
    await Promise.allSettled(ready.map(job => this.start(job, true)))
    return this.recoveryPlan().next
  }
}
