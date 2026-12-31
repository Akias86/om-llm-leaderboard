import { puzzles } from './catalog.js'
import { prepare, MAX_SOLUTION_BYTES } from './solution.js'

export const MAX_BODY = 4 * 1024 * 1024
const MAX_JSON_BODY = 6 * 1024 * 1024
const MAX_BATCH = 200
const jsonType = /^application\/json\s*(?:;|$)/i

export function bodyLimit(type) {
  if (jsonType.test(type)) return MAX_JSON_BODY
  if (/^multipart\/form-data\s*;/i.test(type)) return MAX_BODY
  return 0
}

export class RequestError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

// One deadline for the entire upload. It ends before parsing or accepting a batch.
export async function readBody(request, { timeoutMs = 30_000, onGrow } = {}) {
  if (!request.body) throw new RequestError('empty request')
  const limit = bodyLimit(request.headers?.get('content-type')) || MAX_BODY
  const length = Number(request.headers?.get('content-length'))
  if (length > limit) throw new RequestError('batch too large', 413)
  const reader = request.body.getReader()
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new RequestError('upload timed out', 408)), timeoutMs)
  })
  try {
    return await Promise.race([readChunks(reader, length, limit, onGrow), deadline])
  } catch (error) {
    // Stop the pending read without waiting for a stalled sender to finish cleanup.
    reader.cancel(error).catch(() => {})
    throw error
  } finally {
    clearTimeout(timer)
    reader.releaseLock()
  }
}

// Grow only as data arrives. A declared length alone must not reserve memory.
async function readChunks(reader, length, limit, onGrow) {
  let bytes = new Uint8Array(0)
  let size = 0
  while (true) {
    const { value: chunk, done } = await reader.read()
    if (done) break
    const end = size + chunk.byteLength
    if (end > limit) throw new RequestError('batch too large', 413)
    if (end > bytes.length) {
      const capacity = length >= end ? length : limit
      const allocated = Math.min(capacity, Math.max(end, 2 * bytes.length))
      onGrow?.(allocated)
      const next = new Uint8Array(allocated)
      next.set(bytes)
      bytes = next
    }
    bytes.set(chunk, size)
    size = end
  }
  if (!size) throw new RequestError('empty request')
  return size === bytes.length ? bytes.buffer : bytes.buffer.slice(0, size)
}

function item({ author, comment = '' }, original) {
  if (typeof author !== 'string' || author.length > 128 || !author.trim() || author.includes('\0') || !author.isWellFormed())
    return { error: 'invalid author' }
  if (typeof comment !== 'string' || comment.length > 2048 || comment.includes('\0') || !comment.isWellFormed())
    return { error: 'invalid comment' }
  let parsed
  try {
    parsed = prepare(original)
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return { error: error.message }
  }
  if (!puzzles.has(parsed.puzzleId)) return { error: 'unknown official puzzle' }
  return { ...parsed, original, author: author.trim(), comment }
}

// Bound allocations before JSON.parse. Count entry keys outside strings so
// duplicate names (even escaped ones) cannot silently overwrite a value.
function countFields(text) {
  let quoted = false, objects = 0, fields = 0, tokens = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted && c === '\\') i++
    else if (c === '"') quoted = !quoted
    else if (!quoted) {
      if (c === '{') objects++
      if (c === '}') objects--
      if (c === ':' && objects === 1) fields++
      // A full batch uses 800 tokens. Leave room for malformed field values.
      if ((c === '[' || c === '{' || c === ',') && ++tokens > 8 * MAX_BATCH)
        throw new RequestError('too many fields', 413)
    }
  }
  return fields
}

function parseJson(body, limit) {
  let fields, data
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(body)
    fields = countFields(text)
    data = JSON.parse(text)
  } catch (error) {
    if (error instanceof RequestError) throw error
    throw new RequestError('malformed JSON request')
  }
  const entries = Array.isArray(data) ? data : [data]
  if (!entries.length) throw new RequestError('empty batch')
  if (entries.length > limit) throw new RequestError('too many submissions', 413)
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      throw new RequestError('expected submission object')
    for (const key of Object.keys(entry)) {
      if (key !== 'solution' && key !== 'author' && key !== 'comment')
        throw new RequestError('unexpected field')
      fields--
    }
  }
  if (fields) throw new RequestError('duplicate field')

  const encoder = new TextEncoder()
  let bytes = 0
  return entries.map(entry => {
    const { solution, author, comment } = entry
    if (typeof author === 'string') bytes += encoder.encode(author).length
    if (typeof comment === 'string') bytes += encoder.encode(comment).length
    if (bytes > MAX_BODY) throw new RequestError('batch too large', 413)
    if (typeof solution !== 'string' || !solution) return { error: 'solution file required' }
    let binary
    try {
      binary = atob(solution)
    } catch {
      return { error: 'invalid base64 solution' }
    }
    // atob also accepts whitespace, missing padding and non-zero padding bits.
    if (btoa(binary) !== solution) return { error: 'invalid base64 solution' }
    bytes += binary.length
    if (bytes > MAX_BODY) throw new RequestError('batch too large', 413)
    if (binary.length > MAX_SOLUTION_BYTES) return { error: 'solution too large' }
    const original = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) original[i] = binary.charCodeAt(i)
    return item(entry, original)
  })
}

// Bound the number of parts before formData() constructs strings and Files
// for every field. Leave decoding multipart headers and binary data to it.
function checkMultipart(body, type) {
  const match = /;\s*boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(type)
  const token = match?.[1] ?? match?.[2]
  if (!token || token.length > 70)
    throw new RequestError('malformed multipart request')
  const marker = new TextEncoder().encode('--' + token)
  const bytes = body instanceof Uint8Array ? body : new Uint8Array(body)
  let fields = 0
  let start = 0
  while (start < bytes.length) {
    // Opening delimiters are "--boundary\r\n", unlike the final "--boundary--".
    if (bytes[start] === 45 && bytes[start + marker.length] === 13 &&
        marker.every((b, j) => bytes[start + j] === b)) {
      if (++fields > 3 * MAX_BATCH) throw new RequestError('too many fields', 413)
    }
    const lf = bytes.indexOf(10, start)
    if (lf < 0) break
    start = lf + 1
  }
}

export async function parseBatch(body, type, limit = MAX_BATCH) {
  const max = bodyLimit(type)
  if (!max) throw new RequestError('malformed submission request')
  if (body.byteLength > max) throw new RequestError('batch too large', 413)
  if (limit !== Infinity) limit = Math.min(limit, MAX_BATCH)
  if (jsonType.test(type)) return parseJson(body, limit)
  checkMultipart(body, type)
  let form
  try {
    form = await new Response(body, { headers: { 'content-type': type } }).formData()
  } catch {
    throw new RequestError('malformed multipart request')
  }
  const groups = new Map()
  let indexed
  for (const [key, value] of form) {
    const match = /^(solution|author|comment)(?:\[(0|[1-9]\d*)\])?$/.exec(key)
    if (!match) throw new RequestError('unexpected field')
    const [, field, index] = match
    indexed ??= index !== undefined
    if (indexed !== (index !== undefined)) throw new RequestError('mixed indexing')
    const position = Number(index ?? 0)
    if (!Number.isSafeInteger(position) || position >= limit)
      throw new RequestError('too many submissions', 413)
    if (!groups.has(position)) groups.set(position, {})
    const group = groups.get(position)
    if (Object.hasOwn(group, field)) throw new RequestError('duplicate field')
    group[field] = value
  }
  if (!groups.size) throw new RequestError('empty batch')
  const entries = Array.from({ length: groups.size }, (_, i) => groups.get(i))
  if (entries.includes(undefined)) throw new RequestError('non-contiguous batch')
  // Copy one file at a time. Keep its exact bytes apart from the canonical
  // simulation input, without keeping all File.arrayBuffer() calls in flight.
  const result = []
  for (const entry of entries) {
    const file = entry.solution
    if (!(file instanceof File)) result.push({ error: 'solution file required' })
    else if (file.size > MAX_SOLUTION_BYTES) result.push({ error: 'solution too large' })
    else result.push(item(entry, new Uint8Array(await file.arrayBuffer())))
  }
  return result
}
