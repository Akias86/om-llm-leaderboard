// Local workerd runs synchronous Wasm on the same thread as the HTTP harness.
// Leave time to observe committed receipts before the first simulation finishes.
import { Verifier as BaseVerifier } from '../src/worker.js'
export { default, Leaderboard } from '../src/worker.js'

export class Verifier extends BaseVerifier {
  async simulate(id, canonical) {
    await scheduler.wait(1000)
    return super.simulate(id, canonical)
  }
}
