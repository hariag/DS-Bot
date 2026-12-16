import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const principals = { 'fixture-product': 'user-product', 'fixture-qa': 'user-qa' }
const principal = principals[process.env.PLANE_API_KEY]
const receiptFile = process.argv[2]
const schema = { type: 'object', properties: { project: { type: 'string' }, body: { type: 'string' }, actor_id: { type: 'string' } } }
const reply = (id, payload) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\n')
const output = (value, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError ? { isError } : {}) })

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  let result
  switch (method) {
    case 'initialize':
      result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'disposable-plane-shape', version: '1.0.0' } }
      break
    case 'tools/list':
      result = { tools: [
        { name: 'member_me', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
        { name: 'add_comment', inputSchema: schema, annotations: { readOnlyHint: false } },
      ] }
      break
    case 'tools/call': {
      const input = params.arguments ?? {}
      if (!principal) {
        result = output({ error: 'missing fixture identity' }, true)
      } else if (params.name === 'member_me') {
        result = output({ id: principal })
      } else if (params.name !== 'add_comment' || input.project !== 'disposable' || typeof input.body !== 'string') {
        result = output({ error: 'outside disposable project' }, true)
      } else {
        const row = { project: input.project, body: input.body, actor_id: principal, created_by_id: principal }
        appendFileSync(receiptFile, JSON.stringify(row) + '\n')
        result = output({ created: true })
      }
      break
    }
    default:
      reply(id, { error: { code: -32601, message: 'Not implemented' } })
      continue
  }
  reply(id, { result })
}
