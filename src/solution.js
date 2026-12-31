// Strict v7 reader in front of omsim (parse.c treats short reads as zeros).
// Bound the upload, hex coordinates and sparse tapes before Wasm allocation.
// Puzzle-specific legality and the simulation limits are checked by the verifier.
export const MAX_SOLUTION_BYTES = 128 * 1024

const arms = new Set(['arm1', 'arm2', 'arm3', 'arm6', 'piston', 'baron', 'ravari'])
const parts = new Set([
  ...arms, 'input', 'out-std', 'out-rep', 'track', 'pipe',
  'bonder', 'unbonder', 'bonder-prisma', 'bonder-speed',
  'glyph-calcification', 'glyph-life-and-death', 'glyph-projection',
  'glyph-dispersion', 'glyph-purification', 'glyph-duplication',
  'glyph-unification', 'glyph-disposal', 'glyph-marker', 'glyph-rejection',
  'glyph-division', 'glyph-proliferation',
])
const instructions = new Set(new TextEncoder().encode('RrEeGgPpAaCXBO '))
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function check(valid, reason) {
  if (!valid) throw new Error(reason)
}

export function prepare(bytes) {
  check(bytes instanceof Uint8Array && bytes.length <= MAX_SOLUTION_BYTES, 'invalid solution size')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 0
  function take(n) {
    const start = offset
    offset += n
    check(offset <= bytes.length, 'truncated solution')
    return start
  }
  const byte = () => bytes[take(1)]
  const u32 = () => view.getUint32(take(4), true)
  const i32 = () => view.getInt32(take(4), true)
  function string(maxBytes) {
    // A valid length within the upload cap needs at most three 7-bit groups.
    let length = 0
    for (let shift = 0; shift <= 14; shift += 7) {
      const group = byte()
      length += (group & 127) << shift
      if (group < 128) {
        check((shift === 0 || group !== 0) && length <= maxBytes, 'invalid string length')
        const start = take(length)
        return decoder.decode(bytes.subarray(start, offset))
      }
    }
    throw new Error('invalid string length')
  }
  function hex() {
    const x = i32(), y = i32()
    check(Math.max(Math.abs(x), Math.abs(y), Math.abs(x + y)) < 16384, 'coordinate out of range')
    return [x, y]
  }
  function path(track) {
    const count = u32()
    check(count > 0 && count <= 9999, 'invalid path length')
    const seen = new Set()
    let lastX, lastY
    for (let i = 0; i < count; i++) {
      const [x, y] = hex()
      const key = x * 32768 + y
      check(!seen.has(key), 'repeated path hex')
      seen.add(key)
      if (track && i > 0) {
        const dx = x - lastX, dy = y - lastY
        check(dx * dx + dx * dy + dy * dy === 1, 'non-adjacent track hexes')
      }
      lastX = x
      lastY = y
    }
  }

  check(u32() === 7, 'unsupported solution version')
  const puzzleId = string(64)
  check(puzzleId.length, 'missing puzzle id')
  const headerEnd = offset
  string(MAX_SOLUTION_BYTES) // title
  const metrics = u32()
  check(metrics === 0 || metrics === 4, 'invalid stored score count')
  for (let i = 0; i < metrics; i++) {
    check(u32() === i, 'invalid stored score tag')
    u32()
  }

  const bodyStart = offset
  const count = u32()
  check(count > 0 && count <= 9999, 'invalid part count')
  const inputs = new Set(), outputs = new Set(), pipes = new Map()
  let tapeCells = 0
  for (let i = 0; i < count; i++) {
    const type = string(32)
    check(parts.has(type) && byte() === 1, 'invalid part type or version')
    hex()
    const size = u32()
    if (arms.has(type)) check(size >= 1 && size <= 3, 'invalid arm length')
    i32() // rotation
    const io = u32()
    if (type === 'input' || type === 'out-std' || type === 'out-rep') {
      const seen = type === 'input' ? inputs : outputs
      check(!seen.has(io), 'duplicate input or output')
      seen.add(io)
    }
    const n = u32()
    check(n <= 99999 && (!n || arms.has(type)), 'invalid instruction count')
    if (n) {
      let first = Infinity, last = -Infinity
      const ticks = new Set()
      for (let j = 0; j < n; j++) {
        const tick = i32()
        check(tick !== -2147483648 && !ticks.has(tick), 'invalid instruction index')
        ticks.add(tick)
        check(instructions.has(byte()), 'unknown instruction')
        first = Math.min(first, tick)
        last = Math.max(last, tick)
      }
      const span = last - first + 1
      check(span <= 100000 && first + 2 * span <= 2147483647, 'invalid instruction span')
      // decode.c reserves twice each span, even for a tape with just two instructions.
      tapeCells += 2 * span
      check(tapeCells <= 8 * 1024 * 1024, 'instruction tapes too large')
    }
    if (type === 'track') path(true)
    u32() // arm number
    if (type === 'pipe') {
      const id = u32()
      pipes.set(id, (pipes.get(id) ?? 0) + 1)
      path(false)
    }
  }
  for (const n of pipes.values()) check(n === 2, 'unpaired pipe')
  check(offset === bytes.length, 'trailing solution data')

  // Empty title (1 byte) and no stored scores (4 bytes), including no area hint.
  // Preserve the entire machine verbatim and never mutate the submitted file.
  const canonical = new Uint8Array(headerEnd + 5 + bytes.length - bodyStart)
  canonical.set(bytes.subarray(0, headerEnd))
  canonical.set(bytes.subarray(bodyStart), headerEnd + 5)
  return { puzzleId, canonical }
}

export async function fingerprint(canonical, version) {
  const prefix = new TextEncoder().encode(version)
  const data = new Uint8Array(4 + prefix.length + canonical.length)
  new DataView(data.buffer).setUint32(0, prefix.length, true)
  data.set(prefix, 4)
  data.set(canonical, 4 + prefix.length)
  const hash = await crypto.subtle.digest('SHA-256', data)
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')
}

export function equalBytes(a, b) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}
