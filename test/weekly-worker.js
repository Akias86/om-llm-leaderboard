import { roundAt, weekStart } from '../src/weekly.js'
export { default, Leaderboard, Verifier } from '../src/worker.js'

// Let workerd validate the actual request options before substituting the relay response.
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init)
  const round = roundAt(weekStart(Date.now()))
  const base = 'https://drand.cloudflare.com/public/'
  if (request.redirect !== 'manual') throw new Error('unexpected redirect policy')
  if (request.url === base + 'latest') return Response.redirect(base + (round + 1))
  if (request.url !== base + round) throw new Error('unexpected beacon URL')
  return Response.json({ round, randomness: '0000000000090001'.padEnd(64, '0') })
}
