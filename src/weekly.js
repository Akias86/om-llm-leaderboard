import { puzzles } from './catalog.js'

export const WEEK = 7 * 86_400_000
export const RETRY_SECONDS = 5
const monday = Date.UTC(1970, 0, 4, 16) // Monday 00:00 in UTC+8
const puzzleIds = [...puzzles.keys()].sort()
const ordinary = ['CGA', 'CAG', 'GCA', 'GAC', 'ACG', 'AGC']
const production = ['CGI', 'CIG', 'GCI', 'GIC', 'ICG', 'IGC']

export function weekStart(time) {
  return monday + Math.floor((time - monday) / WEEK) * WEEK
}

// Round 1 and period of the default chain at https://drand.cloudflare.com/info.
export function roundAt(startsAt) {
  return (startsAt / 1000 - 1595431050) / 30 + 1
}

async function beacon(round) {
  for (const path of ['latest', round]) {
    try {
      const response = await fetch('https://drand.cloudflare.com/public/' + path, {
        signal: AbortSignal.timeout(5000), redirect: 'manual',
      })
      if (!response.ok) {
        await response.body?.cancel()
        continue
      }
      const data = await response.json()
      if (data.round === round && typeof data.randomness === 'string' && /^[0-9a-f]{64}$/.test(data.randomness))
        return data.randomness
    } catch {
      // A slow or unavailable relay must never change the selected round.
    }
  }
}

export async function draw(randomness, excluded) {
  const candidates = puzzleIds.filter(id => !excluded.includes(id))
  let bytes = Uint8Array.from(randomness.match(/../g), pair => parseInt(pair, 16))
  let offset = 0
  // Read big-endian words, rejecting the incomplete last group to avoid modulo bias.
  async function pick(count) {
    for (;;) {
      if (offset === bytes.length) {
        bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
        offset = 0
      }
      const word = bytes[offset++] * 256 + bytes[offset++]
      if (word < 65536 - 65536 % count) return word % count
    }
  }

  const puzzleId = candidates[await pick(candidates.length)]
  const permutation = await pick(6)
  let order
  if (puzzles.get(puzzleId).type === 'production') {
    order = production[permutation]
  } else {
    const index = [0, 1, 1, 2, 2, 2, 3, 3, 3, 3][await pick(10)]
    const base = ordinary[permutation]
    order = base.slice(0, index) + 'I' + base.slice(index)
  }
  if (await pick(5) === 0) order = 'T' + order
  return { puzzleId, order }
}

export class Weekly {
  constructor(store, activatedAt) {
    this.store = store
    this.retryAt = 0
    // Pin the first live week, not the build date. Uploads can precede activation.
    const { kv } = store.storage
    this.first = kv.get('weeklyStart')
    store.usage.update().reads++
    if (this.first === undefined) {
      this.first = weekStart(activatedAt)
      kv.put('weeklyStart', this.first)
      store.usage.update().writes++
    }
  }

  async get(startsAt) {
    if (startsAt < this.first) return null
    const saved = this.store.rows('SELECT startsAt, puzzleId, "order", round, randomness FROM weekly WHERE startsAt=?',
      startsAt)[0]
    if (saved) return { ...saved, endsAt: startsAt + WEEK }

    // A long outage may take several calls to repair. Each step uses at most two fetches.
    for (let i = 0; i < 12 && Date.now() >= this.retryAt; i++) {
      this.pending ??= this.next().finally(() => { this.pending = null })
      const challenge = await this.pending
      if (!challenge || challenge.startsAt === startsAt) return challenge
    }
  }

  async next() {
    const recent = this.store.rows('SELECT startsAt, puzzleId FROM weekly ORDER BY startsAt DESC LIMIT 4')
    const startsAt = recent.length ? recent[0].startsAt + WEEK : this.first
    const round = roundAt(startsAt)
    const randomness = await beacon(round)
    if (!randomness) {
      this.retryAt = Date.now() + RETRY_SECONDS * 1000
      return
    }
    const { puzzleId, order } = await draw(randomness, recent.map(row => row.puzzleId))
    this.store.rows('INSERT INTO weekly (startsAt, puzzleId, "order", round, randomness) VALUES (?, ?, ?, ?, ?)',
      startsAt, puzzleId, order, round, randomness)
    return { startsAt, endsAt: startsAt + WEEK, puzzleId, order, round, randomness }
  }
}
