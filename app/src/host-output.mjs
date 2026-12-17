const MAX_PENDING = 8 * 1024
const MAX_RECORD = 64 * 1024
const loggerField = /"logger"\s*:\s*"(fastmcp\.(?:middleware\.structured_logging|server\.server))"/u
const objectStart = /\{(?=\s*(?:"|$))/u
const logPrefix = /^[\dT:.+Z-]{10,40} \[(?:engine|main)\] /u
const fields = ['level', 'event', 'method', 'tool', 'resource', 'action', 'payload_type']
const symbol = /^[A-Za-z_][\w.-]{0,79}(?:\/[\w.-]{1,40})?$/u
const errorClass = /^(?:[\w.]+\.)?([A-Za-z_]\w{0,50}(?:Error|Exception|Timeout))(?=$|[\s:(])/u

export function summarizeHostLine(line) {
  const logger = loggerField.exec(line)?.[1]
  if (!logger) return line
  const start = line.search(objectStart)
  if (start < 0) return line
  const prefix = logPrefix.exec(line)?.[0] ?? ''
  const summary = { logger }
  if (line.length - start <= MAX_PENDING) {
    let record
    try { record = JSON.parse(line.slice(start)) } catch { /* keep only the marker for incomplete records */ }
    if (record && record.logger !== logger) {
      if (!['fastmcp.middleware.structured_logging', 'fastmcp.server.server'].includes(record.logger)) return line
      summary.logger = record.logger
    }
    if (typeof record?.timestamp === 'string' && /^[\dT: .+Z-]{10,40}$/u.test(record.timestamp)) summary.timestamp = record.timestamp
    for (const field of fields) {
      const value = record?.[field]
      if (typeof value === 'string' && symbol.test(value)) summary[field] = value
    }
    if (Number.isFinite(record?.duration_ms) && record.duration_ms >= 0) summary.duration_ms = record.duration_ms
    for (const key of ['status', 'status_code']) {
      const value = record?.[key]
      if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value < 600) summary[key] = value
      if (typeof value === 'string' && /^(?:[1-5]\d\d|ok|success|error|failed|pending|timeout)$/iu.test(value)) summary[key] = value
    }
    const error = record?.error_type ?? record?.error?.type ?? record?.error?.name ?? record?.error
    const type = typeof error === 'string' && errorClass.exec(error)?.[1]
    if (type) summary.error_type = type
  }
  summary.details = 'omitted'
  return prefix + JSON.stringify(summary)
}

// A newline can be part of pretty-printed JSON. Track braces outside strings even
// after dropping an oversized record so no following fragment reaches either sink.
function scan(record, text) {
  for (const ch of text) {
    if (record.escaped) record.escaped = false
    else if (record.quoted && ch === '\\') record.escaped = true
    else if (ch === '"') record.quoted = !record.quoted
    else if (!record.quoted && ch === '{') record.depth++
    else if (!record.quoted && ch === '}' && --record.depth === 0) break
  }
}

/** Shared framing for Host pipes and direct log writes. State belongs to a single stream. */
export function splitHostOutput(previous, chunk, flush = false) {
  let rest = previous
  const output = []
  function accept(part, ending) {
    if (typeof rest === 'string') {
      const line = rest + part
      if (!ending && !flush && line.length <= MAX_PENDING) {
        rest = line
        return
      }
      const start = line.search(objectStart)
      if (start < 0) {
        rest = ''
        output.push(line + ending)
        return
      }
      rest = { text: line, depth: 0 }
      scan(rest, line.slice(start))
    } else {
      if (!rest.overflow) rest.text += part
      if (rest.depth) scan(rest, part)
    }
    if (!rest.overflow && rest.text.length > MAX_RECORD && (rest.depth || !ending)) {
      rest.overflow = true
      const summary = summarizeHostLine(rest.text)
      rest.text = summary === rest.text ? '[oversized JSON omitted]' : summary
    }
    // A desktop tail read can interrupt a record before its logger field has arrived.
    if (flush === 'partial' && rest.depth) return
    if (!flush && (rest.depth || !ending)) {
      if (!rest.overflow) rest.text += ending
      return
    }
    let summary = rest.overflow ? rest.text : summarizeHostLine(rest.text)
    if (rest.depth && summary === rest.text && /"(?:payload|response|workspace_slug)"\s*:/u.test(summary)) {
      summary = '[incomplete MCP record omitted]'
    }
    output.push(summary + ending)
    rest = ''
  }
  const lines = chunk.split('\n')
  const last = lines.pop()
  for (const line of lines) accept(line, '\n')
  if (last || flush && rest !== '') accept(last, '')
  return { output, rest }
}

/** Forward Host output before it reaches the console, desktop log, or crash tail. */
export function forwardHostOutput(stream, forward) {
  let rest = ''
  function consume(chunk, flush) {
    const next = splitHostOutput(rest, chunk, flush)
    rest = next.rest
    for (const part of next.output) forward(part)
  }
  stream.on('data', (chunk) => consume(chunk, false))
  stream.once('end', () => consume('', 'end'))
}
