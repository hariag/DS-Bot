import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createGateway } from '../src/host/connectors/gateway.js'

// A disposable Plane-shaped MCP endpoint. This exercises the actual client
// protocol and DS Bot gateway, not the live Plane service or a production key.
test('the Plane custom MCP path can discover tools, update a fixture item and read it back', async t => {
  const fixtureKey = 'only-for-this-loopback-test'
  const calls = []
  let title = 'Original title'
  const inputSchema = {
    type: 'object',
    properties: { id: { type: 'string' }, title: { type: 'string' } },
    required: ['id'],
  }
  const upstream = createServer(async (req, res) => {
    if (req.url !== '/mcp' || req.headers.authorization !== `Bearer ${fixtureKey}`) {
      res.writeHead(401).end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const rpc = JSON.parse(Buffer.concat(chunks))
    let result
    switch (rpc.method) {
      case 'initialize':
        result = { protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'plane-test', version: '1.0.0' } }
        break
      case 'notifications/initialized':
        res.writeHead(202).end()
        return
      case 'tools/list':
        result = { tools: [
          { name: 'get_work_item', inputSchema, annotations: { readOnlyHint: true } },
          { name: 'update_work_item', inputSchema, annotations: { readOnlyHint: false } },
        ] }
        break
      case 'tools/call': {
        const { name, arguments: input } = rpc.params
        calls.push([name, input.id])
        if (input.id !== 'sandbox-1') {
          res.writeHead(400).end()
          return
        }
        if (name === 'update_work_item') title = input.title
        result = { content: [{ type: 'text', text: title }] }
        break
      }
      default:
        res.writeHead(400).end()
        return
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }))
  })
  await new Promise((resolve, reject) => {
    upstream.once('error', reject)
    upstream.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => { upstream.closeAllConnections(); return new Promise(resolve => upstream.close(resolve)) })

  const gateway = createGateway({
    credential: id => id === 'plane' ? { url: `http://127.0.0.1:${upstream.address().port}/mcp`, headers: { Authorization: `Bearer ${fixtureKey}` } } : undefined,
    readOnly: () => false,
    onUnauthorized: async () => false,
  })
  t.after(() => gateway.close())
  await gateway.listen()
  const transport = new StreamableHTTPClientTransport(new URL(gateway.urlFor('plane')), { requestInit: { headers: gateway.headers() } })
  const client = new Client({ name: 'ds-bot-fork-regressions', version: '1.0.0' })
  t.after(() => client.close())
  await client.connect(transport)
  const list = await client.listTools()
  assert.deepEqual(list.tools.map(tool => tool.name), ['get_work_item', 'update_work_item'])
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: { id: 'sandbox-1', ...args } })
    assert.notEqual(result.isError, true)
    return result.content[0].text
  }
  assert.equal(await call('get_work_item'), 'Original title')
  assert.equal(await call('update_work_item', { title: 'Updated only in fixture' }), 'Updated only in fixture')
  assert.equal(await call('get_work_item'), 'Updated only in fixture')
  assert.deepEqual(calls, [['get_work_item', 'sandbox-1'], ['update_work_item', 'sandbox-1'], ['get_work_item', 'sandbox-1']])
})
