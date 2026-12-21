import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isMountedMcpTool } from '../src/host/local-agents/mcp-tool-scope.js'
import { LoopbackMcp } from '../src/host/local-agents/mcp.js'

test('only exact mounted capability namespaces are bridged, subject to denials', () => {
  const prefixes = ['mcp__plane-board__']
  assert.equal(isMountedMcpTool('mcp__plane-board__workitem', prefixes), true)
  assert.equal(isMountedMcpTool('mcp__plane-board-other__workitem', prefixes), false)
  assert.equal(isMountedMcpTool('mcp__other__workitem', prefixes), false)
  assert.equal(isMountedMcpTool('mcp__plane-board__workitem', prefixes, () => true), false)
  assert.equal(isMountedMcpTool('mcp__plane-board__workitem', []), false)
})

test('loopback lists a mounted MCP tool and dispatches its arguments', async () => {
  const calls = []
  const schemas = [{ name: 'mcp__plane-board__workitem', parameters: { type: 'object', properties: { action: { type: 'string' } } } },
    { name: 'mcp__other__secret' }]
  const mcp = new LoopbackMcp(
    () => schemas.filter(tool => isMountedMcpTool(tool.name, ['mcp__plane-board__'])),
    async call => { calls.push(call); return { text: 'fixture result' } },
  )
  await mcp.listen()
  try {
    const post = (method, params = {}) => fetch(mcp.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${mcp.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    const listed = await (await post('tools/list')).json()
    assert.deepEqual(listed.result.tools.map(tool => tool.name), ['mcp__plane-board__workitem'])
    const response = await post('tools/call', { name: 'mcp__plane-board__workitem', arguments: { action: 'show' } })
    assert.match(await response.text(), /fixture result/)
    assert.equal(calls[0].name, 'mcp__plane-board__workitem')
    assert.deepEqual(calls[0].arguments, { action: 'show' })
  } finally {
    mcp.close()
    mcp.server.closeAllConnections()
  }
})
