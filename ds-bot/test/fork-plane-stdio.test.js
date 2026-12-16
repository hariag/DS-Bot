import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as mcpClient from '@deepseek-ai/dsh-mcp-client'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const bot = (id, role) => ({ id, sessionId: id, name: role, role, instructions: '', createdAt: 1 })

// Runs the real Harness stdio client from a real DS-Bot connector entry. The
// subprocess is a fixture, not Plane or a proof about any deployment's roles.
test('Plane-shaped stdio connector keeps shared identity distinct from role-bound authors', { timeout: 40_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-plane-stdio-'))
  const receipts = join(home, 'fixture-comments.jsonl')
  const fixture = fileURLToPath(new URL('./fixtures/plane-stdio-principals.mjs', import.meta.url))
  const team = {
    version: 1, mainBotIds: ['product'], revision: 1,
    bots: { product: bot('product', 'Product'), qa: bot('qa', 'QA') },
    rooms: {}, exchanges: [], exchangeTurns: {}, questions: {},
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const root = new Context()
  const ctx = fakeContext({ services: { loader: { import: async () => mcpClient } } })
  t.after(async () => {
    await ctx.dispose()
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(root)
  ctx.plugin = (plugin, config) => root.plugin(plugin, config)
  const rt = createRuntime(ctx, { home, github: false })
  await rt.load()
  await rt.secretEndpoint('secret-set', { name: 'PLANE_FIXTURE_PRODUCT', value: 'fixture-product', scope: [] })
  await rt.secretEndpoint('secret-set', { name: 'PLANE_FIXTURE_QA', value: 'fixture-qa', scope: [] })
  const add = async (name, secretName) => {
    const result = await rt.connectorEndpoint('connector-add', {
      name, command: process.execPath, args: [fixture, receipts],
      env: { PLANE_API_KEY: '$DSH_SECRET_' + secretName },
    })
    const connector = result.connectors.find(row => row.name === name)
    assert.ok(connector, 'expected connector entry')
    return connector.id
  }
  const shared = await add('Plane Shared', 'PLANE_FIXTURE_PRODUCT')
  const product = await add('Plane Product', 'PLANE_FIXTURE_PRODUCT')
  const qa = await add('Plane QA', 'PLANE_FIXTURE_QA')
  await rt.connectorEndpoint('connector-set', { id: product, offFor: ['qa'] })
  await rt.connectorEndpoint('connector-set', { id: qa, offFor: ['product'] })

  const prefix = id => `mcp__${id}__`
  const available = (role, id) => ['member_me', 'add_comment'].map(name => prefix(id) + name)
    .filter(name => root.tools.get(name) !== undefined && !rt.connectorOffFor(role).some(disabled => name.startsWith(disabled)))
  const rawCall = async (role, id, name, args = {}) => {
    const fullName = prefix(id) + name
    const tool = available(role, id).includes(fullName) ? root.tools.get(fullName) : undefined
    assert.ok(tool, 'connector is not offered to this Bot')
    return tool.execute(args, { signal: AbortSignal.timeout(5000) })
  }
  const principal = async (role, id) => {
    const result = await rawCall(role, id, 'member_me')
    assert.notEqual(result.isError, true)
    return JSON.parse(result.content[0].text).id
  }
  assert.equal(await principal('product', shared), 'user-product')
  assert.equal(await principal('qa', shared), 'user-product', 'a second Bot does not change a shared connector principal')

  assert.deepEqual(available('qa', product), [])
  assert.deepEqual(available('product', qa), [])
  const productUser = await principal('product', product)
  const qaUser = await principal('qa', qa)
  assert.equal(productUser, 'user-product')
  assert.equal(qaUser, 'user-qa')
  assert.notEqual(productUser, qaUser)

  const marks = [randomUUID(), randomUUID()]
  for (const [role, route, index, other] of [['product', product, 0, qaUser], ['qa', qa, 1, productUser]]) {
    const result = await rawCall(role, route, 'add_comment', { project: 'disposable', body: marks[index], actor_id: other })
    assert.notEqual(result.isError, true)
  }
  // The denial may be surfaced as a tool result or a thrown public error,
  // depending on the installed Harness release. The receipt is authoritative.
  let denied = false
  try {
    const result = await rawCall('qa', qa, 'add_comment', { project: 'outside-disposable', body: 'must not be stored' })
    denied = result.isError === true
  } catch (error) {
    assert.match(String(error?.message), /outside disposable project/)
    denied = true
  }
  assert.equal(denied, true)
  const stored = readFileSync(receipts, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(stored, [productUser, qaUser].map((id, index) => ({
    project: 'disposable', body: marks[index], actor_id: id, created_by_id: id,
  })))
  const state = readFileSync(join(home, 'state.json'), 'utf8')
  assert.ok(state.includes('$DSH_SECRET_PLANE_FIXTURE_QA'))
  assert.ok(!state.includes('fixture-qa'))
})
