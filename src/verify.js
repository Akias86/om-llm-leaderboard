const memoryLimit = new Error('simulation memory limit')
const imports = {
  env: {
    out_of_memory() { throw memoryLimit },
    emscripten_notify_memory_growth() {},
  },
}
const decoder = new TextDecoder()
export const CYCLE_LIMIT = 150_000
export const COLLISION_CHECK_LIMIT = 20_000_000_000n
export const CPU_LIMIT_MS = 30_000
export const CPU_TIMEOUT = `simulation exceeded ${CPU_LIMIT_MS / 1000}s CPU limit`
export const VERIFIER_COUNT = 4

// Workers Free enforces 30s of CPU per DO invocation. Keep other requests
// outside a busy object so a CPU reset can only affect its own solution.
export function verifierPool(namespace, usage) {
  const idle = Array.from({ length: VERIFIER_COUNT }, (_, i) => String(i))
  const waiting = []
  return async (id, canonical) => {
    const slot = idle.pop() ?? await new Promise(resolve => waiting.push(resolve))
    const finish = usage?.begin(true)
    try {
      return await namespace.getByName(slot).simulate(id, canonical)
    } catch (error) {
      // The CPU reset also has overloaded=true. Generic overloads are not verdicts.
      if (error?.message === 'Durable Object exceeded its CPU time limit and was reset.')
        return { error: CPU_TIMEOUT }
      throw error
    } finally {
      finish?.()
      if (waiting.length) waiting.shift()(slot)
      else idle.push(slot)
    }
  }
}

// Call only after validating the file structure and matching the official puzzle.
// Reject explicit allocation failures. Let any unexpected trap surface as a
// service failure, never as a verdict about the solution.
export function verify(module, puzzle, solution, options) {
  try {
    // Local workerd advances this clock during Wasm. In production it is
    // frozen until I/O and the DO CPU reset above enforces the limit.
    const start = performance.now()
    const result = simulate(module, puzzle, solution, options)
    return performance.now() - start > CPU_LIMIT_MS ? { error: CPU_TIMEOUT } : result
  } catch (error) {
    if (error === memoryLimit) return { error: memoryLimit.message }
    throw error
  }
}

function simulate(module, puzzle, solution, {
  cycleLimit = CYCLE_LIMIT, collisionCheckLimit = COLLISION_CHECK_LIMIT,
} = {}) {
  const wasm = new WebAssembly.Instance(module, imports).exports
  wasm._initialize()
  const result = wasm.__wrap_malloc(20 + puzzle.length + solution.length)
  const start = result + 20
  const input = new Uint8Array(wasm.memory.buffer)
  input.set(puzzle, start)
  input.set(solution, start + puzzle.length)
  const error = wasm.verify(start, puzzle.length, start + puzzle.length,
    solution.length, cycleLimit, collisionCheckLimit, result)

  // Memory growth during simulation invalidates the input view.
  if (error) {
    const bytes = new Uint8Array(wasm.memory.buffer, error, 256)
    const end = bytes.indexOf(0)
    if (end < 0) throw new Error('invalid omsim diagnostic')
    return { error: decoder.decode(bytes.subarray(0, end)) }
  }
  const [C, G, A, I, trackless] = new Uint32Array(wasm.memory.buffer, result, 5)
  return { score: { C, G, A, I, T: Boolean(trackless) } }
}
