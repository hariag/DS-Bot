const MAX_PENDING = 8 * 1024
const LOGGER = 'fastmcp.middleware.structured_logging'
const loggerField = /[{,]\s*"logger"\s*:\s*"fastmcp\.middleware\.structured_logging"\s*(?=[,}])/u
const lineStart = /^(?<prefix>(?:\S+ \[(?:engine|main)\] )?\s*)\{/u
const fields = ['timestamp', 'level', 'event', 'method', 'duration_ms', 'tool', 'resource', 'action', 'payload_type']
const symbol = /^[A-Za-z0-9_./:+ -]{1,100}$/u

export function summarizeHostLine(line) {
  const start = lineStart.exec(line)
  if (start === null) return line
  const prefix = start.groups.prefix
  const json = line.slice(prefix.length)
  if (!loggerField.test(json.slice(0, MAX_PENDING))) return line

  const summary = { logger: LOGGER }
  // Some MCP requests are long enough to span pipe chunks and log buffer limits.
  // Keep a marker even if the record is too long or incomplete to parse.
  if (json.length <= MAX_PENDING) {
    let record
    try { record = JSON.parse(json) } catch { /* retain the marker */ }
    if (record !== undefined && record?.logger !== LOGGER) return line
    for (const field of fields) {
      const value = record?.[field]
      if ((typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && symbol.test(value))) summary[field] = value
    }
  }
  summary.details = 'omitted'
  return prefix + JSON.stringify(summary)
}

/** Forward Host output before it reaches the console, desktop log, or crash tail. */
export function forwardHostOutput(stream, forward) {
  let pending = ''
  let overflow

  function accept(part, ending) {
    if (overflow === 'plain') {
      if (part !== '' || ending !== '') forward(part + ending)
    } else if (overflow === undefined) {
      const line = pending + part
      if (ending === '' && line.length <= MAX_PENDING) {
        pending = line
        return
      }
      const summary = summarizeHostLine(line)
      const filtered = summary !== line
      forward(summary + (filtered ? '\n' : ending))
      pending = ''
      if (ending === '') overflow = filtered ? 'filtered' : 'plain'
    }
    if (ending !== '') overflow = undefined
  }

  stream.on('data', (chunk) => {
    const lines = chunk.split('\n')
    const rest = lines.pop()
    for (const line of lines) accept(line, '\n')
    if (rest !== '') accept(rest, '')
  })
  stream.once('end', () => {
    if (pending !== '') forward(summarizeHostLine(pending))
  })
}
