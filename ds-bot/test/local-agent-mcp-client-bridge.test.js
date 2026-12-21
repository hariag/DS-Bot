import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as mcpClient from '@deepseek-ai/dsh-mcp-client'
import { isMountedMcpTool } from '../src/host/local-agents/mcp-tool-scope.js'
import { LoopbackMcp } from '../src/host/local-agents/mcp.js'

test('a real MCP client registers a Plane namespace that the local bridge can serve', async t => {
  const upstream = new LoopbackMcp(
    () => [{ name: 'workitem', parameters: { type: 'object', properties: { action: { type: 'string' } } } }],
    async ({ name, arguments: args }) => ({ text: `${name}:${args.action}` }),
  )
  await upstream.listen()
  const root = new Context()
  t.after(async () => {
    await root.fiber.dispose()
    upstream.close()
    upstream.server.closeAllConnections()
  })
  await mountAgentLoopTestDependencies(root)
  await root.plugin(mcpClient, {
    transport: 'streamable-http', serverName: 'plane-board', url: upstream.url,
    headers: { authorization: `Bearer ${upstream.token}` }, failOnStartupError: true,
  }).await()
  const name = 'mcp__plane-board__workitem'
  assert.ok(root.tools.get(name), 'DSH must register the expected namespace')
  assert.equal(isMountedMcpTool(name, ['mcp__plane-board__']), true)
  const result = await root.tools.get(name).execute({ action: 'show' }, { signal: AbortSignal.timeout(5000) })
  assert.notEqual(result.isError, true)
  assert.match(JSON.stringify(result), /workitem:show/)
})
