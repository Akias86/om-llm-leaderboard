import { DurableObject } from 'cloudflare:workers'
import wasm from './omsim.wasm'
import { verifierPool, verify } from './verify.js'
import { publicPuzzles, puzzles } from './catalog.js'
import { manifoldsFor } from './rules.js'
import { Ledger } from './ledger.js'
import { Weekly, WEEK, RETRY_SECONDS, weekStart } from './weekly.js'
import { Queue } from './queue.js'
import { reserve } from './usage.js'
import { bodyLimit, parseBatch, readBody, RequestError } from './submission.js'

const json = (data, status = 200) => Response.json(data, {
  status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
})
const fail = (status, error) => json({ error }, status)
const download = (bytes, filename) => new Response(bytes, { headers: {
  'content-type': 'application/octet-stream',
  'content-disposition': `attachment; filename="${filename}"`,
  'x-content-type-options': 'nosniff',
} })
const UPLOAD_MEMORY = 24 * 1024 * 1024

const catalog = publicPuzzles.map(p =>
  ({ ...p, file: `/puzzles/${p.id}/file`, manifolds: manifoldsFor(p.type).map(m => m.id) }))
const rules = [...new Set(publicPuzzles.flatMap(p => manifoldsFor(p.type)))]
const puzzleFile = /^\/puzzles\/([^/]+)\/file$/
const readPuzzle = /^\/puzzles\/(P\d{3}b?)\/(frontier|history)$/
const readRecord = /^\/records\/([1-9]\d*)\/file$/
const readChanges = /^\/records\/changes\/([^/]+)$/
const weeklyPath = '/challenges/weekly'

function syncTime(value) {
  try {
    value = decodeURIComponent(value)
  } catch {
    return null
  }
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|\+00:00)$/.test(value)) return null
  const time = Date.parse(value)
  // Date.parse normalizes invalid dates such as February 30.
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(value.slice(0, 19)) ? time : null
}

export default {
  async scheduled({ scheduledTime }, env) {
    // The beacon can take a few seconds to publish the midnight round.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await scheduler.wait(RETRY_SECONDS * 1000)
      if (await env.BOARD.getByName('official').prepareWeekly(scheduledTime)) return
    }
    throw new Error('weekly challenge unavailable')
  },

  async fetch(request, env) {
    const url = new URL(request.url)
    if (request.method === 'GET') {
      if (url.pathname === '/puzzles') return json({ puzzles: catalog, manifolds: rules })
      const file = puzzleFile.exec(url.pathname)
      if (file) {
        const puzzle = puzzles.get(file[1])
        if (!puzzle) return fail(404, 'unknown puzzle')
        return download(puzzle.bytes, puzzle.id + '.puzzle')
      }
      if (url.pathname !== weeklyPath && url.pathname !== '/champions' &&
          url.pathname !== '/records/history' && !readPuzzle.test(url.pathname) &&
          !readRecord.test(url.pathname) && !readChanges.test(url.pathname))
        return fail(404, 'not found')
    } else if (request.method === 'POST' && url.pathname === '/submissions') {
      if (Number(env.SOLUTIONS_PER_MINUTE) === 0) return fail(429, 'submissions paused')
      const limit = bodyLimit(request.headers.get('content-type'))
      if (!limit) return fail(415, 'expected application/json or multipart/form-data')
      if (Number(request.headers.get('content-length')) > limit) return fail(413, 'batch too large')
      const key = request.headers.get('cf-connecting-ip') ?? 'local'
      if (!(await env.SUBMIT_LIMIT.limit({ key })).success) return fail(429, 'slow down')
    } else return fail(405, 'method not allowed')
    try {
      const board = env.BOARD.getByName('official')
      // Transfer the upload stream only after the board checks its budget.
      if (request.method === 'POST') {
        const { data, status } = await board.upload(Number(request.headers.get('content-length')) || 1, () => request)
        return json(data, status)
      }
      return await board.fetch(request)
    } catch (error) {
      if (request.method === 'POST') {
        console.error('Submission interrupted', error?.name)
        return fail(503, 'service unavailable, submission status unknown')
      }
      return fail(503, 'service unavailable')
    }
  },
}

export class Verifier extends DurableObject {
  simulate(id, canonical) {
    return verify(wasm, puzzles.get(id).bytes, canonical)
  }
}

export class Leaderboard extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.store = new Ledger(ctx.storage)
    this.weekly = new Weekly(this.store, Date.now())
    this.queue = new Queue(this.store, verifierPool(env.VERIFIER, this.store.usage))
    this.uploadBytes = 0
    ctx.blockConcurrencyWhile(async () => {
      await this.queue.restore()
      if (this.queue.jobs.size && await ctx.storage.getAlarm() === null)
        await this.wakeLater(Date.now() + 60_000)
    })
  }

  async prepareWeekly(scheduledTime) {
    const finish = this.store.usage.begin()
    try {
      return Boolean(await this.weekly.get(weekStart(scheduledTime)))
    } finally {
      finish()
      this.store.usage.flushReads()
    }
  }

  async challenge(params) {
    const week = params.get('week') ?? 'current'
    const showAuthor = params.get('showAuthor') ?? 'false'
    if (!['current', 'previous'].includes(week) || !['true', 'false'].includes(showAuthor) ||
        [...params.keys()].some(key => !['week', 'showAuthor'].includes(key) || params.getAll(key).length > 1))
      return fail(400, 'invalid weekly query')
    const start = weekStart(Date.now()) - (week === 'previous' ? WEEK : 0)
    const challenge = await this.weekly.get(start)
    if (challenge === null) return fail(404, 'no previous challenge')
    if (!challenge) {
      const response = fail(503, 'weekly challenge unavailable')
      response.headers.set('Retry-After', String(RETRY_SECONDS))
      return response
    }
    const rankings = this.store.weeklyRankings(challenge, showAuthor === 'true')
    return json({ ...challenge, rankings })
  }

  async wakeLater(at) {
    if (at === undefined) {
      const scheduled = await this.ctx.storage.getAlarm()
      at = Date.now() + 60_000
      if (scheduled !== null && scheduled <= at) return
    }
    await this.ctx.storage.setAlarm(at)
    this.store.usage.update().writes++
  }

  async alarm() {
    const finish = this.store.usage.begin()
    try {
      const minute = Math.floor(Date.now() / 60000)
      this.store.rows('DELETE FROM sources WHERE minute<?', minute)
      const cleanup = this.store.rows('SELECT 1 FROM sources LIMIT 1').length
      // Keep a wake-up scheduled even if the object restarts during a verifier call.
      if (this.queue.jobs.size || cleanup) await this.wakeLater()
      const next = await this.queue.recover()
      if (Number.isFinite(next)) await this.wakeLater(cleanup ? Math.min(next, Date.now() + 60_000) : next)
    } finally {
      finish()
      this.store.usage.save()
    }
  }

  canAdmit(reservation, bytes) {
    const reserved = [...this.queue.jobs.values()].map(job => job.reservation)
    return this.store.usage.allow([...reserved, reservation], bytes)
  }

  async receive(request) {
    let held = 0
    try {
      // Reserve only the buffer actually allocated for each ongoing upload.
      const body = await readBody(request, { onGrow: capacity => {
        if (this.uploadBytes + capacity - held > UPLOAD_MEMORY)
          throw new RequestError('upload memory busy', 429)
        this.uploadBytes += capacity - held
        held = capacity
      } })
      const type = request.headers.get('content-type')
      const ip = request.headers.get('cf-connecting-ip') ?? 'local'
      const minute = Math.floor(Date.now() / 60000)
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(minute + '/' + ip))
      const key = btoa(String.fromCharCode(...new Uint8Array(digest)))
      // Serialize only parsing and durable admission. Neither network reads
      // nor validation RPCs run under the object lock.
      const job = await this.ctx.blockConcurrencyWhile(() => this.admit(type, body, key, minute))
      if (job instanceof RequestError) throw job
      return job
    } finally {
      this.uploadBytes -= held
    }
  }

  async admit(type, body, key, minute) {
    let items
    try {
      items = await parseBatch(body, type, Number(this.env.MAX_BATCH))
    } catch (error) {
      // Exceptions escaping blockConcurrencyWhile reset the entire object.
      if (error instanceof RequestError) return error
      throw error
    }
    const meta = this.store.describe(items, body.byteLength)
    if (!this.canAdmit(meta.reservation, body.byteLength)) return null
    const id = await this.ctx.storage.transaction(async () => {
      if (!this.store.chargeSource(key, minute, items.length, Number(this.env.SOLUTIONS_PER_MINUTE)))
        return null
      await this.wakeLater()
      return this.store.enqueue(type, body, meta)
    })
    return id === null ? null : this.queue.add(id, meta)
  }

  async upload(length, getRequest) {
    const finish = this.store.usage.begin()
    try {
      const unavailable = { status: 429, data: { error: 'submission budget or source limit reached' } }
      if (Number(this.env.SOLUTIONS_PER_MINUTE) === 0 || !this.canAdmit(reserve(1, 0, length), length))
        return unavailable
      const job = await this.receive(await getRequest())
      if (!job) return unavailable
      const result = this.queue.start(job)
      this.ctx.waitUntil(result.catch(() => {}))
      return { data: await result }
    } catch (error) {
      if (error instanceof RequestError) return { status: error.status, data: { error: error.message } }
      throw error
    } finally {
      finish()
      this.store.usage.flushReads()
    }
  }

  async fetch(request) {
    const finish = this.store.usage.begin()
    try {
      const { pathname, searchParams } = new URL(request.url)
      if (pathname === weeklyPath) return await this.challenge(searchParams)
      if (pathname === '/champions') return json(this.store.allChampions())
      const sync = readChanges.exec(pathname)
      if (sync) {
        const since = syncTime(sync[1])
        if (since === null) return fail(400, 'invalid since')
        const { cursor, changes } = this.store.changes(since)
        const response = json(changes)
        response.headers.set('X-Sync-Cursor', new Date(cursor).toISOString())
        return response
      }
      const record = readRecord.exec(pathname)
      if (record) {
        const id = Number(record[1])
        if (!Number.isSafeInteger(id)) return fail(404, 'unknown record')
        const row = this.store.rows('SELECT original FROM records WHERE id=?', id)[0]
        if (!row) return fail(404, 'unknown record')
        return download(row.original, id + '.solution')
      }
      const match = readPuzzle.exec(pathname)
      if (!match && pathname !== '/records/history') return fail(404, 'not found')
      if (match?.[2] === 'frontier')
        return puzzles.has(match[1]) ? json(this.store.standings(match[1])) : fail(404, 'unknown puzzle')
      // The old /puzzles/{id}/history path already supplies the puzzle.
      for (const [key, value] of searchParams) {
        if (searchParams.getAll(key).length !== 1) return fail(400, 'invalid pagination')
        if (key === 'puzzle_id' && !match) continue
        if ((key !== 'limit' && key !== 'before') || !/^[1-9]\d*$/.test(value)) return fail(400, 'invalid pagination')
      }
      const puzzle = match?.[1] ?? searchParams.get('puzzle_id')
      if (puzzle !== null && !puzzles.has(puzzle)) return fail(404, 'unknown puzzle')
      const limit = Number(searchParams.get('limit') ?? 50)
      const before = searchParams.has('before') ? Number(searchParams.get('before')) : null
      if (limit > 100 || (before !== null && !Number.isSafeInteger(before))) return fail(400, 'invalid pagination')
      return json(this.store.history(puzzle, before, limit))
    } catch (error) {
      console.error('Leaderboard operation failed', error.name)
      return fail(503, 'service unavailable')
    } finally {
      finish()
      this.store.usage.flushReads()
    }
  }
}
