import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createRuntime } from '../index.js'
import { createPlaneBoardClient } from '../src/host/plane-board-client.js'
import { install as installBoard } from '../src/host/plane-board.js'
import { fakeContext } from './fake-ctx.js'

const scope = { kind: 'room', id: 'login-room' }
const projectId = 'login-project'
const apiRoot = `/api/v1/workspaces/testing/projects/${projectId}`
const boardKey = 'mock-plane-api-key'

async function startPlane(t, { legacy = false } = {}) {
  const states = ['unstarted', 'started', 'completed', 'cancelled'].map(id => ({ id, name: id, group: id }))
  const items = new Map(), modules = new Map(), members = new Map(), relations = new Map()
  let next = 0
  const version = () => `version-${++next}`
  const server = createServer(async (request, response) => {
    const send = (data, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(status === 204 ? undefined : JSON.stringify(data))
    }
    try {
      assert.equal(request.headers['x-api-key'], boardKey)
      const url = new URL(request.url, 'http://127.0.0.1')
      const root = url.pathname.match(/^\/api\/(v[12])\/workspaces\/testing\/projects\/login-project\//)
      if (!root) return send({}, 404)
      const [kind, id, child, target] = url.pathname.slice(root[0].length).split('/').filter(Boolean)
      const method = request.method
      let raw = ''
      for await (const chunk of request) raw += chunk.toString()
      const body = raw === '' ? {} : JSON.parse(raw)
      const list = records => send({ results: [...records], next_page_results: false })
      if (kind === 'states' && method === 'GET') return list(states)
      if (root[1] === 'v2' && legacy) return send({}, 404)
      if (kind === 'work-items' || kind === 'issues') {
        if (id === undefined && method === 'GET') return list(items.values())
        if (id === undefined && method === 'POST') {
          const item = { id: `item-${next + 1}`, state: 'unstarted', ...body, updated_at: version(), sequence_id: next }
          items.set(item.id, item)
          return send(item, 201)
        }
        const item = items.get(id)
        if (!item) return send({}, 404)
        if (child === undefined && method === 'GET') return send(item)
        if (child === undefined && method === 'PATCH') return send(Object.assign(item, body, { updated_at: version() }))
        if (child === 'relations' || child === 'dependencies') {
          const blocked = relations.get(id) ?? new Set()
          if (method === 'GET') return send({ blocked_by: [...blocked].map(id => ({ id, project_id: projectId })) })
          if (method === 'POST') {
            assert.equal(body.relation_type, 'blocked_by')
            for (const dependency of body.work_item_ids ?? body.issues) blocked.add(dependency)
            relations.set(id, blocked)
            item.updated_at = version()
            return send({}, 201)
          }
          if (method === 'DELETE') { blocked.delete(target); return send(undefined, 204) }
        }
      }
      if (kind === 'modules') {
        if (id === undefined && method === 'GET') return list(modules.values())
        if (id === undefined && method === 'POST') {
          const module = { id: `module-${next + 1}`, ...body, updated_at: version() }
          modules.set(module.id, module)
          members.set(module.id, new Set())
          return send(module, 201)
        }
        const module = modules.get(id)
        if (!module) return send({}, 404)
        if (child === undefined && method === 'GET') return send(module)
        if (child === undefined && method === 'PATCH') {
          if (typeof body.description === 'string') body.description = body.description.trim()
          Object.assign(module, body, { updated_at: version() })
          if (body.status !== undefined || body.description?.startsWith('[DS Bot cancelled release work items:')) return send(undefined, 204)
          return send(module)
        }
        if (child === 'module-issues' || child === 'work-items') {
          const set = members.get(id)
          if (method === 'GET') return list([...set].map(id => items.get(id)))
          if (method === 'DELETE') { set.delete(target); return send(undefined, 204) }
          if (method === 'POST') {
            for (const itemId of body.issues ?? body.add ?? []) {
              if (child === 'module-issues') for (const other of members.values()) other.delete(itemId)
              set.add(itemId)
            }
            for (const itemId of body.remove ?? []) set.delete(itemId)
            return send({}, 201)
          }
        }
      }
      return send({}, 404)
    } catch {
      return send({}, 500)
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const direct = async (method, route, body) => {
    const response = await fetch(`${baseUrl}${apiRoot}${route}`, {
      method, headers: { 'X-Api-Key': boardKey, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    })
    assert.equal(response.ok, true)
    return response.json()
  }
  return { baseUrl, workspace: 'testing', projectId, token: boardKey, direct, members, states: Object.fromEntries(states.map(state => [state.group, state.id])) }
}

function prepareHome(t, target) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-plane-board-sync-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: [], bots: {}, rooms: { [scope.id]: { id: scope.id, name: 'Login acceptance', members: [] } },
  }))
  const dir = join(home, 'plane-dispatcher')
  mkdirSync(dir)
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ version: 1, baseUrl: target.baseUrl, workspace: target.workspace, enabled: false,
    tokenName: 'TEST_PLANE_VAULT_REFERENCE', boundProjects: [{ id: target.projectId, name: 'Login acceptance', identifier: 'LOGIN', workspace: target.workspace }] }))
  return home
}

function startBoard(home, target) {
  const ctx = fakeContext()
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = options => {
    if (options.path === '/api/bot') route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  rt.secretValue = name => name === 'TEST_PLANE_VAULT_REFERENCE' ? target.token : undefined
  if (target.pace !== undefined) {
    installBoard(rt, { createClient: options => createPlaneBoardClient({ ...options, getToken: async () => {
      await target.pace()
      return options.getToken()
    } }) })
  }
  let sequence = 0
  const raw = async (endpoint, values = {}) => {
    const payload = { scope, ...values }
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const call = async (endpoint, values) => {
    const result = await raw(endpoint, values)
    assert.equal(result.ok, true, JSON.stringify(result.error))
    return result.value
  }
  return {
    raw, call, stop: () => ctx.dispose(), view: () => call('plane-board-view'),
    skip: (count = 1) => { sequence += count },
    command: (type, values) => call('plane-board-command', { type, expectedProjectId: target.projectId, operationId: `operation-${++sequence}`, ...values }),
  }
}

async function loginCase(t, target, legacy) {
  const { direct, members, projectId, states } = target
  const home = prepareHome(t, target)
  let app = startBoard(home, target)
  try {
    assert.deepEqual(await app.call('plane-board-source'), { kind: 'local' })
    await app.call('plane-session-context', { sessionId: scope.id, projectId })
    assert.equal((await app.call('plane-board-source')).project.id, projectId)
    assert.equal((await app.raw('board-list')).error.code, 'bot/refused')
    const create = (title, dependencies = []) => app.command('task-create', { title, dependencies })
    const update = (task, values) => {
      if (Object.entries(values).every(([key, value]) => task[key] === value)) { app.skip(); return task }
      return app.command('task-update', { taskId: task.id, expectedRevision: task.revision, ...values })
    }
    const release = (name, tasks) => app.command('release-create', { name, taskIds: tasks.map(task => task.id) })
    const status = (module, value) => {
      if (module.status === value) { app.skip(); return module }
      return app.command('release-update', { releaseId: module.id, expectedRevision: module.revision, status: value })
    }

    if (target.verifiedV1) app.skip(9)
    else {
      const passwordApi = await create('v1 username and password API /api/login')
      const passwordUi = await create('v1 username and password login UI', [passwordApi.id])
      const test1 = await create('v1 API and UI acceptance test', [passwordApi.id, passwordUi.id])
      const deploy1 = await create('v1 deployment to isolated environment', [test1.id])
      const v1 = await release('v1.0', [passwordApi, passwordUi, test1, deploy1])
      assert.equal((await direct('GET', `/work-items/${passwordApi.id}/`)).name, passwordApi.title)
      assert.equal((await app.raw('plane-board-command', { expectedProjectId: projectId, type: 'release-update', operationId: 'early-v1', releaseId: v1.id, expectedRevision: v1.revision, status: 'completed' })).ok, false)
      await update(passwordApi, { stateId: states.completed })
      await update(passwordUi, { stateId: states.completed })
      await direct('PATCH', `/work-items/${test1.id}/`, { name: 'v1 API and UI acceptance verified in Plane', state: states.completed })
      assert.match((await app.view()).tasks.find(task => task.id === test1.id).title, /verified in Plane/)
      await update(deploy1, { stateId: states.completed })
      assert.equal((await status(v1, 'completed')).status, 'completed')
    }

    if (target.verifiedV2) app.skip(10)
    else {
      const smsApi = await create('v2 mock SMS login API /api/login')
      const smsUi = await create('v2 SMS login UI', [smsApi.id])
      const test2 = await create('v2 password and mock SMS tests', [smsApi.id, smsUi.id])
      const deploy2 = await create('v2 isolated deployment', [test2.id])
      const { tasks } = await app.view()
      for (const task of [smsApi, smsUi, test2, deploy2]) await update(tasks.find(row => row.id === task.id), { stateId: states.completed })
      const v2 = await release('v2.0', [smsApi, smsUi, test2, deploy2])
      assert.equal((await status(v2, 'completed')).status, 'completed')
    }

    let captchaApi, captchaUi, v3
    if (target.verifiedV3) {
      app.skip(6)
      captchaApi = target.verifiedV3.captchaApi
      captchaUi = target.verifiedV3.captchaUi
      v3 = target.verifiedV3.v3
    } else {
      captchaApi = await create('v3 CAPTCHA API upgrade')
      captchaUi = await create('v3 CAPTCHA login UI', [captchaApi.id])
      const beforeCancellation = await app.view()
      captchaApi = await update(beforeCancellation.tasks.find(row => row.id === captchaApi.id), { stateId: states.cancelled })
      captchaUi = await update(beforeCancellation.tasks.find(row => row.id === captchaUi.id), { stateId: states.cancelled })
      v3 = await release('v3', [captchaApi, captchaUi])
      assert.equal((await status(v3, 'cancelled')).status, 'cancelled')
    }
    const beforeRestore = await app.view()
    captchaApi = await update(beforeRestore.tasks.find(row => row.id === captchaApi.id), { stateId: states.unstarted })
    captchaUi = await update(beforeRestore.tasks.find(row => row.id === captchaUi.id), { stateId: states.unstarted })
    const verify4 = await create('v4 CAPTCHA, password and SMS acceptance tests', [captchaApi.id, captchaUi.id])
    const deploy4 = await create('v4 isolated deployment', [verify4.id])
    const v4 = await release('v4', [captchaApi, captchaUi, verify4, deploy4])
    if (members !== undefined) assert.equal(members.get(v3.id).size, legacy ? 0 : 2)
    const beforePublish = await app.view()
    assert.deepEqual(beforePublish.releases.find(entry => entry.id === v3.id).taskIds, [captchaApi.id, captchaUi.id].sort())
    for (const task of [captchaApi, captchaUi, verify4, deploy4]) await update(beforePublish.tasks.find(row => row.id === task.id), { stateId: states.completed })
    const readyRelease = (await app.view()).releases.find(entry => entry.id === v4.id)
    assert.equal((await status(readyRelease, 'completed')).status, 'completed')
    await direct('PATCH', `/modules/${v4.id}/`, { description: 'Published v4 checked in Plane' })

    await app.stop()
    app = startBoard(home, target)
    const fresh = await app.view()
    assert.deepEqual(Object.fromEntries(fresh.releases.map(entry => [entry.name, entry.status])), { 'v1.0': 'completed', 'v2.0': 'completed', v3: 'cancelled', v4: 'completed' })
    assert.match(fresh.releases.find(entry => entry.id === v4.id).description, /checked in Plane/)
    assert.ok(fresh.releases.find(entry => entry.id === v4.id).taskIds.includes(captchaApi.id))
    assert.ok(fresh.releases.find(entry => entry.id === v4.id).taskIds.includes(captchaUi.id))
    assert.equal(fresh.tasks.length, 12)
    assert.equal(existsSync(join(home, 'board-v1', 'tasks.sqlite')), false)
    const rejected = await app.raw('plane-board-command', { type: 'task-create', title: 'Wrong project', operationId: 'stale', expectedProjectId: 'other-project' })
    assert.equal(rejected.error.code, 'bot/refused')
  } finally { await app.stop() }
}

for (const legacy of [false, true]) test(`project-group board publishes login v1, v2 and v4 and preserves cancelled v3 with ${legacy ? 'legacy' : 'additive'} membership`, async t => {
  await loginCase(t, await startPlane(t, { legacy }), legacy)
})

const realPlaneDescriptor = process.env.DS_BOT_ACCEPTANCE_PLANE_FILE
if (realPlaneDescriptor) test('login acceptance against an isolated real Plane project', async t => {
  const descriptor = JSON.parse(readFileSync(realPlaneDescriptor, 'utf8'))
  const token = process.env.DS_BOT_ACCEPTANCE_PLANE_API_KEY
  if (!token) throw new Error('A test credential is required for the disposable Plane project.')
  const url = new URL(descriptor.baseUrl)
  const approval = process.env.DS_BOT_ACCEPTANCE_PLANE_PROJECT_URL
  const projectUrl = `${url.href.replace(/\/+$/, '')}/${encodeURIComponent(descriptor.workspace)}/projects/${encodeURIComponent(descriptor.projectId)}/issues/`
  const local = url.hostname === '127.0.0.1' && url.port !== ''
  const remote = url.protocol === 'https:' && approval === projectUrl
  if ((!local && !remote) || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an isolated Plane instance on loopback or supply the exact HTTPS URL of an approved test project.')
  }
  let nextRequest = 0
  const pace = async () => {
    const slot = Math.max(nextRequest, Date.now())
    nextRequest = slot + 1550
    await delay(Math.max(0, slot - Date.now()))
  }
  const client = createPlaneBoardClient({ ...descriptor, getToken: async () => { await pace(); return token } })
  const [items, modules, rows] = await Promise.all([client.listWorkItems(), client.listModules(), client.listStates()])
  const isAcceptanceRecord = record => record.external_source === 'ds-bot-board' && /^operation-[1-9]\d*$/.test(record.external_id ?? '')
  if ((items.length > 0 || modules.length > 0) && (process.env.DS_BOT_ACCEPTANCE_PLANE_RESUME !== '1'
    || ![...items, ...modules].every(isAcceptanceRecord))) {
    throw new Error('Use an empty test project or explicitly resume a project containing only this acceptance run’s records.')
  }
  const states = Object.fromEntries(rows.map(state => [state.group, state.id]))
  if (!states.unstarted || !states.completed || !states.cancelled) throw new Error('The disposable Plane project must have unstarted, completed and cancelled states.')
  async function publishedCheckpoint(name, releaseOperation, taskOperations) {
    const previous = modules.find(module => module.name === name && module.external_id === `operation-${releaseOperation}` && module.status === 'completed')
    if (previous === undefined) return false
    const members = await client.listModuleWorkItems(previous.id)
    const originals = items.filter(item => taskOperations.includes(item.external_id))
    assert.equal(members.length, 4)
    assert.equal(originals.filter(item => (item.state?.id ?? item.state) === states.completed && members.some(member => member.id === item.id)).length, 4)
    return true
  }
  const verifiedV1 = await publishedCheckpoint('v1.0', 5, ['operation-1', 'operation-2', 'operation-3', 'operation-4'])
  const verifiedV2 = await publishedCheckpoint('v2.0', 18, ['operation-10', 'operation-11', 'operation-12', 'operation-13'])
  if (verifiedV1) assert.match(items.find(item => item.external_id === 'operation-3').name, /verified in Plane/)
  let verifiedV3
  const v3 = modules.find(module => module.name === 'v3' && module.external_id === 'operation-24' && module.status === 'cancelled')
  if (v3 !== undefined) {
    const captchaApi = items.find(item => item.external_id === 'operation-20')
    const captchaUi = items.find(item => item.external_id === 'operation-21')
    assert.ok(captchaApi && captchaUi)
    const members = await client.listModuleWorkItems(v3.id)
    const memberIds = new Set([...members.map(item => item.id), ...((v3.description ?? '').match(/[a-f0-9-]{36}/gi) ?? [])])
    assert.ok(memberIds.has(captchaApi.id) && memberIds.has(captchaUi.id))
    verifiedV3 = { v3, captchaApi, captchaUi }
  }
  const direct = (method, route, body) => {
    const [, resource, id] = route.split('/')
    if (resource === 'modules') return client.updateModule(id, body)
    return method === 'GET' ? client.getWorkItem(id) : client.updateWorkItem(id, body)
  }
  await loginCase(t, { ...descriptor, token, states, direct, pace, verifiedV1, verifiedV2, verifiedV3 })
})
