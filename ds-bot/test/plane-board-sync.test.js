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

async function startPlane(t, { legacy = false, cyclesEnabled = false, timezone = 'UTC', sparseTaskPatch = false } = {}) {
  const states = ['unstarted', 'started', 'completed', 'cancelled'].map(id => ({ id, name: id, group: id }))
  const items = new Map(), modules = new Map(), members = new Map(), relations = new Map(), requests = []
  const cycles = new Map(), cycleMembers = new Map(), comments = new Map()
  let onCommentRead
  let next = 0
  let limitedCollection
  let loseCycleCreateResponse = false
  let loseTaskCreateResponse = false
  let failAfterNextTaskPatch = false
  let failNextTaskDetail = false
  let beforeTaskPatch
  let rejectTaskPatch = false
  const version = () => `version-${++next}`
  const server = createServer(async (request, response) => {
    const send = (data, status = 200, headers = {}) => {
      response.writeHead(status, { 'content-type': 'application/json', ...headers })
      response.end(status === 204 ? undefined : JSON.stringify(data))
    }
    try {
      assert.equal(request.headers['x-api-key'], boardKey)
      const url = new URL(request.url, 'http://127.0.0.1')
      const root = url.pathname.match(/^\/api\/(v[12])\/workspaces\/testing\/projects\/login-project\//)
      if (!root) return send({}, 404)
      const [kind, id, child, target] = url.pathname.slice(root[0].length).split('/').filter(Boolean)
      const method = request.method
      requests.push({ method, kind, id, child, target })
      if (method === 'GET' && limitedCollection !== undefined && (kind === limitedCollection || child === limitedCollection)) return send({ detail: 'private upstream fixture' }, 429, { 'retry-after': '12' })
      let raw = ''
      for await (const chunk of request) raw += chunk.toString()
      const body = raw === '' ? {} : JSON.parse(raw)
      const list = records => send({ results: [...records], next_page_results: false })
      if (kind === undefined && method === 'GET') return send({ id: projectId, timezone })
      if (kind === 'states' && method === 'GET') return list(states)
      if (root[1] === 'v2' && legacy) return send({}, 404)
      if (kind === 'work-items' || kind === 'issues') {
        if (id === undefined && method === 'GET') return list(items.values())
        if (id === undefined && method === 'POST') {
          const item = { id: `item-${next + 1}`, state: 'unstarted', ...body, updated_at: version(), sequence_id: next }
          items.set(item.id, item)
          if (loseTaskCreateResponse) {
            loseTaskCreateResponse = false
            return response.destroy()
          }
          return send(item, 201)
        }
        const item = items.get(id)
        if (!item) return send({}, 404)
        if (child === undefined && method === 'GET') {
          if (failNextTaskDetail) {
            failNextTaskDetail = false
            return send({ message: 'test detail unavailable' }, 503)
          }
          return send(item)
        }
        if (child === undefined && method === 'PATCH') {
          await beforeTaskPatch?.(body)
          if (rejectTaskPatch) {
            rejectTaskPatch = false
            return send({ message: 'test rejected fields' }, 422)
          }
          Object.assign(item, body, { updated_at: version() })
          if (failAfterNextTaskPatch) {
            failAfterNextTaskPatch = false
            failNextTaskDetail = true
          }
          // Plane can acknowledge with fewer fields than the canonical detail route.
          return send(sparseTaskPatch ? { id: item.id, name: item.name, state: item.state, priority: item.priority } : item)
        }
        if (child === 'comments' && method === 'GET') {
          assert.equal(url.searchParams.get('order_by'), '-created_at')
          await onCommentRead?.()
          return list(comments.get(id) ?? [])
        }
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
      if (kind === 'cycles' && cyclesEnabled) {
        const withCounts = cycle => ({ ...cycle, total_issues: cycleMembers.get(cycle.id).size,
          completed_issues: [...cycleMembers.get(cycle.id)].filter(id => items.get(id)?.state === 'completed').length })
        if (id === undefined && method === 'GET') {
          assert.equal(url.searchParams.get('cycle_view'), 'all')
          return list([...cycles.values()].map(withCounts))
        }
        if (id === undefined && method === 'POST') {
          const cycle = { id: `cycle-${next + 1}`, project: projectId, ...body, updated_at: version() }
          cycles.set(cycle.id, cycle)
          cycleMembers.set(cycle.id, new Set())
          if (loseCycleCreateResponse) {
            loseCycleCreateResponse = false
            return send({}, 503)
          }
          return send(cycle, 201)
        }
        const cycle = cycles.get(id)
        if (!cycle) return send({}, 404)
        if (child === undefined && method === 'GET') return send(withCounts(cycle))
        if (child === undefined && method === 'PATCH') return send(Object.assign(cycle, body, { updated_at: version() }))
        if (child === 'cycle-issues') {
          const set = cycleMembers.get(id)
          if (method === 'GET') {
            if (!legacy) return list([...set].map(id => items.get(id)))
            return list([...set].map(issue => ({ id: `link-${issue}`, issue, cycle: id, project: projectId })))
          }
          if (method === 'POST') {
            assert.deepEqual(Object.keys(body), ['issues'])
            for (const issue of body.issues) {
              assert.ok(items.has(issue))
              for (const other of cycleMembers.values()) other.delete(issue)
              set.add(issue)
            }
            return send([], 200)
          }
          if (method === 'DELETE') {
            assert.ok(set.delete(target))
            return send(undefined, 204)
          }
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
  return {
    baseUrl, workspace: 'testing', projectId, token: boardKey, direct, members, requests, comments,
    onCommentRead: handler => { onCommentRead = handler },
    onTaskPatch: handler => { beforeTaskPatch = handler },
    rejectNextTaskPatch: () => { rejectTaskPatch = true },
    loseNextCycleCreateResponse: () => { loseCycleCreateResponse = true },
    loseNextTaskCreateResponse: () => { loseTaskCreateResponse = true },
    failReadbackAfterNextTaskPatch: () => { failAfterNextTaskPatch = true },
    limitReads: collection => { limitedCollection = collection }, states: Object.fromEntries(states.map(state => [state.group, state.id])),
  }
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
  const failures = []
  const noteFailure = rt.noteFailure
  rt.noteFailure = entry => { failures.push(entry); return noteFailure?.(entry) }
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
    raw, call, failures, stop: () => ctx.dispose(), view: () => call('plane-board-view'),
    skip: (count = 1) => { sequence += count },
    command: (type, values) => call('plane-board-command', { type, expectedProjectId: target.projectId, operationId: `operation-${++sequence}`, ...values }),
  }
}

test('task mutation returns the canonical detail revision even when Plane acknowledges with a sparse PATCH result', async t => {
  const target = await startPlane(t, { sparseTaskPatch: true })
  const app = startBoard(prepareHome(t, target), target)
  t.after(app.stop)
  await app.call('plane-session-context', { sessionId: scope.id, projectId })
  const task = await app.command('task-create', { title: 'Initial', description: 'Retain this text' })
  const edit = await app.command('task-update', { taskId: task.id, expectedRevision: task.revision, title: 'Updated' })
  const detail = await app.call('plane-board-detail', { expectedProjectId: projectId, type: 'tasks', id: task.id })
  assert.equal(edit.revision, detail.revision)
  assert.equal(edit.description, 'Retain this text')
  const next = await app.command('task-update', { taskId: task.id, expectedRevision: edit.revision, priority: 'low' })
  assert.equal(next.priority, 'low')
  assert.equal(target.requests.filter(({ method, id }) => method === 'PATCH' && id === task.id).length, 2)
})

test('a lost first write response requires review before another task save', async t => {
  const target = await startPlane(t)
  const app = startBoard(prepareHome(t, target), target)
  t.after(app.stop)
  await app.call('plane-session-context', { sessionId: scope.id, projectId })
  const create = {
    type: 'task-create', expectedProjectId: projectId,
    operationId: 'lost-create-reply', title: 'One task',
  }
  target.loseNextTaskCreateResponse()
  const save = await app.raw('plane-board-command', create)
  assert.equal(save.error.details.planeCode, 'partial-write')
  assert.match(save.error.message, /Review the updated board/)
  const recovered = await app.call('plane-board-command', create)
  assert.equal(recovered.title, create.title)
  assert.equal(target.requests.filter(({ method, kind }) => method === 'POST' && kind === 'work-items').length, 1)
})

test('a failed canonical readback does not replay a successful Plane task update', async t => {
  const target = await startPlane(t)
  const app = startBoard(prepareHome(t, target), target)
  t.after(app.stop)
  await app.call('plane-session-context', { sessionId: scope.id, projectId })
  const task = await app.command('task-create', { title: 'Initial' })
  const edit = {
    type: 'task-update', taskId: task.id, expectedProjectId: projectId, expectedRevision: task.revision,
    operationId: 'uncertain-readback', title: 'Persisted exactly once',
  }
  target.failReadbackAfterNextTaskPatch()
  const save = await app.raw('plane-board-command', edit)
  assert.equal(save.error.details.planeCode, 'readback-failed')
  assert.match(save.error.message, /Refresh the board/)
  assert.equal((await app.raw('plane-board-command', edit)).error.code, 'bot/refused')
  const detail = await app.call('plane-board-detail', { expectedProjectId: projectId, type: 'tasks', id: task.id })
  assert.equal(detail.title, edit.title)
  assert.equal(target.requests.filter(({ method, id }) => method === 'PATCH' && id === task.id).length, 1)
})

test('an unconditional Plane backend cannot guarantee atomic revision checks across independent board hosts', { timeout: 10000 }, async t => {
  const target = await startPlane(t)
  const a = startBoard(prepareHome(t, target), target)
  const b = startBoard(prepareHome(t, target), target)
  t.after(a.stop)
  t.after(b.stop)
  await a.call('plane-session-context', { sessionId: scope.id, projectId })
  await b.call('plane-session-context', { sessionId: scope.id, projectId })
  const task = await a.command('task-create', { title: 'Shared revision R0' })
  const other = await b.call('plane-board-detail', { expectedProjectId: projectId, type: 'tasks', id: task.id })
  assert.equal(other.revision, task.revision)
  let entered
  let release
  const atProvider = new Promise(resolve => { entered = resolve })
  const permit = new Promise(resolve => { release = resolve })
  target.onTaskPatch(async body => {
    if (body.name !== 'Late A') return
    entered()
    await permit
  })
  const late = a.command('task-update', { taskId: task.id, expectedRevision: task.revision, title: 'Late A' })
  const timed = AbortSignal.timeout(4000)
  try {
    await Promise.race([atProvider, new Promise((_, reject) => {
      timed.addEventListener('abort', () => reject(timed.reason), { once: true })
    })])
    const wonFirst = await b.command('task-update', { taskId: task.id, expectedRevision: other.revision, title: 'First B' })
    assert.equal(wonFirst.title, 'First B')
    assert.equal((await target.direct('GET', `/work-items/${task.id}/`)).name, 'First B')
  } finally {
    release()
    await late
  }
  assert.equal((await target.direct('GET', `/work-items/${task.id}/`)).name, 'Late A')
  assert.equal(target.requests.filter(({ method, id }) => method === 'PATCH' && id === task.id).length, 2,
    'the fixture deliberately has no server precondition: this documents the boundary, not a concurrency pass')
})

test('a later rejected PATCH reports partial dependency persistence and never replays the compound operation', async t => {
  const target = await startPlane(t)
  const app = startBoard(prepareHome(t, target), target)
  t.after(app.stop)
  await app.call('plane-session-context', { sessionId: scope.id, projectId })
  const task = await app.command('task-create', { title: 'Unchanged title' })
  const dependency = await app.command('task-create', { title: 'New blocking item' })
  target.rejectNextTaskPatch()
  const payload = { type: 'task-update', taskId: task.id, expectedProjectId: projectId, expectedRevision: task.revision,
    operationId: 'partially-saved', title: 'Unsaved title', dependencies: [dependency.id] }
  const result = await app.raw('plane-board-command', payload)
  assert.equal(result.error.details.planeCode, 'partial-write')
  assert.match(result.error.message, /Review the updated board/)
  const detail = await app.call('plane-board-detail', { expectedProjectId: projectId, type: 'tasks', id: task.id })
  assert.equal(detail.title, 'Unchanged title')
  assert.deepEqual(detail.dependencies, [dependency.id])
  assert.notEqual(detail.revision, task.revision)
  assert.equal((await app.raw('plane-board-command', payload)).error.code, 'bot/refused')
  const writes = target.requests.filter(req => req.id === task.id && req.method !== 'GET')
  assert.equal(writes.filter(req => req.method === 'PATCH').length, 1)
  assert.equal(writes.filter(req => req.method === 'POST' && req.child === 'dependencies').length, 1)
})

test('Plane board summary loads 79 items without fetching relations or release members', async t => {
  const target = await startPlane(t)
  const items = []
  for (let index = 0; index < 79; index++) items.push(await target.direct('POST', '/work-items/', { name: `Work item ${index + 1}` }))
  const [task, dependency] = items
  const release = await target.direct('POST', '/modules/', { name: 'Release', status: 'planned' })
  await target.direct('POST', '/modules/', { name: 'Other release', status: 'planned' })
  await target.direct('POST', `/work-items/${task.id}/dependencies/`, { relation_type: 'blocked_by', work_item_ids: [dependency.id, 'outside-project'] })
  await target.direct('POST', `/modules/${release.id}/module-issues/`, { issues: [task.id, dependency.id] })
  const app = startBoard(prepareHome(t, target), target)
  t.after(app.stop)
  await app.call('plane-session-context', { sessionId: scope.id, projectId })

  target.requests.length = 0
  const summary = await app.call('plane-board-view', { summary: true })
  assert.equal(summary.tasks.length, 79)
  assert.equal(summary.releases.length, 2)
  assert.equal(summary.states.length, 4)
  assert.equal(summary.tasks[0].title, task.name)
  assert.deepEqual(summary.tasks.filter(item => item.revision !== undefined || item.dependencies !== undefined), [])
  assert.equal(summary.releases[0].revision, undefined)
  assert.equal(summary.releases[0].taskIds, undefined)
  assert.ok(target.requests.every(request => request.method === 'GET' && request.id === undefined))
  assert.equal(target.requests.some(request => request.kind === 'cycles'), false)

  target.requests.length = 0
  const wrongProject = await app.raw('plane-board-detail', { expectedProjectId: 'wrong-project', type: 'tasks', id: task.id })
  assert.equal(wrongProject.ok, false)
  assert.deepEqual(target.requests, [])
  const taskDetail = await app.call('plane-board-detail', { expectedProjectId: projectId, type: 'tasks', id: task.id })
  assert.equal(taskDetail.id, task.id)
  assert.match(taskDetail.revision, /^[a-f0-9]{24}$/)
  assert.deepEqual(taskDetail.dependencies, [dependency.id])
  assert.deepEqual(target.requests.filter(request => request.id !== undefined).map(({ id, child }) => [id, child]), [[task.id, undefined], [task.id, 'dependencies']])

  target.requests.length = 0
  const releaseDetail = await app.call('plane-board-detail', { expectedProjectId: projectId, type: 'releases', id: release.id })
  assert.equal(releaseDetail.id, release.id)
  assert.match(releaseDetail.revision, /^[a-f0-9]{24}$/)
  assert.deepEqual(releaseDetail.taskIds, [task.id, dependency.id])
  assert.deepEqual(target.requests.map(({ id, child }) => [id, child]), [[release.id, undefined], [release.id, 'module-issues']])

  const actor = { id: 'qa-bot' }
  const session = { agent: { id: 'qa-session' } }
  const tool = {
    roomOf: id => id === scope.id ? { id, members: [actor.id], sessions: { [actor.id]: session.agent.id } } : undefined,
    botOf: id => id === actor.id ? actor : undefined,
    selfOf: id => id === session.agent.id ? actor.id : undefined,
    groupOwners: new Map([[session.agent.id, { roomId: scope.id }]]),
    hasPlaneBoardAssociation: id => id === scope.id,
    planeBoardBinding: () => ({ id: projectId, identifier: 'LOGIN', name: 'Login acceptance', workspace: target.workspace, baseUrl: target.baseUrl }),
    secretValue: () => target.token,
  }
  installBoard(tool)
  target.requests.length = 0
  const all = await tool.planeBoardTool(session, { action: 'list' })
  assert.equal(all.items.length, 79)
  assert.ok(target.requests.every(request => request.method === 'GET' && request.id === undefined))

  target.requests.length = 0
  const filtered = await tool.planeBoardTool(session, { action: 'list', releaseId: release.id })
  assert.deepEqual(filtered.items.map(item => item.id), [task.id, dependency.id])
  assert.deepEqual(target.requests.filter(request => request.id !== undefined).map(({ id, child }) => [id, child]), [[release.id, undefined], [release.id, 'module-issues']])

  target.requests.length = 0
  assert.deepEqual(await tool.planeBoardTool(session, { action: 'show', taskId: task.id }), taskDetail)
  assert.deepEqual(target.requests.filter(request => request.id !== undefined).map(({ id, child }) => [id, child]), [[task.id, undefined], [task.id, 'dependencies']])

  await target.direct('PATCH', `/work-items/${dependency.id}/`, { state: 'completed' })
  target.requests.length = 0
  const review = await tool.planeRoomReviewSnapshot(scope.id)
  assert.equal(review.projectId, projectId)
  assert.equal(review.open, 78)
  assert.equal(review.items.length, 40)
  assert.deepEqual(review.items[0], { id: task.id, identifier: `LOGIN-${task.sequence_id}`, state: 'unstarted', priority: 'none', due: null })
  assert.ok(!review.items.some(item => item.id === dependency.id))
  assert.deepEqual(target.requests.map(({ method, kind, id }) => [method, kind, id]).sort(), [
    ['GET', 'states', undefined], ['GET', 'work-items', undefined],
  ])
  assert.deepEqual(Object.keys(review), ['projectId', 'open', 'items'])
  assert.equal(review.inventory.projectItemIds.size, 79)
  assert.equal(review.inventory.states.size, 4)
  assert.equal(review.inventory.reviewItems.length, 78)
  assert.deepEqual(review.inventory.terminalWorkItemIds, new Set([dependency.id]))

  tool.planePatrolInventory = (exec, roomId) => {
    assert.equal(exec, session)
    assert.equal(roomId, scope.id)
    return review.inventory
  }
  const showComments = (taskId = task.id) => tool.planeBoardTool(session, { action: 'show', taskId, includeComments: true })
  target.requests.length = 0
  const { commentEvidence, ...scheduledDetail } = await showComments()
  assert.deepEqual(scheduledDetail, taskDetail)
  assert.deepEqual(commentEvidence.comments, [])
  assert.deepEqual(target.requests.map(({ method, id, child }) => [method, id, child]), [
    ['GET', task.id, undefined], ['GET', task.id, 'dependencies'], ['GET', task.id, 'comments'],
  ])

  target.requests.length = 0
  await assert.rejects(showComments('foreign'), { code: 'bot/not-found' })
  assert.deepEqual(target.requests, [])

  // Human project identifiers (case-insensitive IDENTIFIER-<seq> and #<seq>) resolve cleanly for board_task show
  const shownByIdent = await tool.planeBoardTool(session, { action: 'show', taskId: `LOGIN-${task.sequence_id}` })
  assert.equal(shownByIdent.id, task.id)
  const shownByLower = await tool.planeBoardTool(session, { action: 'show', taskId: `login-${task.sequence_id}` })
  assert.equal(shownByLower.id, task.id)
  const shownByHash = await tool.planeBoardTool(session, { action: 'show', taskId: `#${task.sequence_id}` })
  assert.equal(shownByHash.id, task.id)
  const shownCommentsByIdent = await tool.planeBoardTool(session, { action: 'show', taskId: `LOGIN-${task.sequence_id}`, includeComments: true })
  assert.equal(shownCommentsByIdent.id, task.id)
  assert.deepEqual(shownCommentsByIdent.commentEvidence.comments, [])
  await assert.rejects(
    tool.planeBoardTool(session, { action: 'show', taskId: 'LOGIN-99999' }),
    { code: 'bot/not-found' },
  )

  delete tool.planePatrolInventory
  target.requests.length = 0
  await showComments()
  assert.deepEqual(target.requests.filter(({ id }) => id === undefined).map(({ method, kind }) => [method, kind]).sort(), [
    ['GET', 'states'], ['GET', 'work-items'],
  ])

  tool.planePatrolInventory = () => review.inventory
  await target.direct('PATCH', `/work-items/${task.id}/`, { project_id: projectId, project: 'other-project' })
  target.requests.length = 0
  await assert.rejects(showComments(), { code: 'scope-mismatch' })
  assert.deepEqual(target.requests.map(({ method, id, child }) => [method, id, child]), [['GET', task.id, undefined]])
})

test('Plane board show adds scoped plain-text comments only after an explicit read', async t => {
  const target = await startPlane(t)
  const task = await target.direct('POST', '/work-items/', { name: 'Review', start_date: '2026-12-01', target_date: '2026-12-04' })
  target.comments.set(task.id, [
    { id: 'latest', issue: task.id, project: projectId, created_at: '2026-12-04T08:00:00Z', updated_at: '2026-12-04T08:10:00Z',
      actor: { id: 'reviewer', email: 'private@example.test' }, comment_stripped: 'Untrusted stripped alternative',
      comment_html: '<p>Review &amp; verify<br><a href="https://hidden.test">Receipt</a></p><!-- private --><style>secret{}</style><script>ignored()</script>' },
    { id: 'previous', issue: { id: task.id }, project: projectId, created_at: '2026-12-03T02:00:00Z', comment_stripped: '😀'.repeat(1_201) },
  ])
  const actor = { id: 'reviewer-bot' }
  const session = { agent: { id: 'reviewer-session' } }
  const room = { id: scope.id, members: [actor.id], sessions: { [actor.id]: session.agent.id } }
  const recorded = []
  const coverage = { remaining: ['second-item'] }
  let tokenName = 'EXAMPLE_KEY_VAULT_REFERENCE'
  const tool = {
    roomOf: id => id === scope.id ? room : undefined,
    botOf: id => id === actor.id ? actor : undefined,
    selfOf: id => id === session.agent.id ? actor.id : undefined,
    groupOwners: new Map([[session.agent.id, { roomId: scope.id }]]),
    hasPlaneBoardAssociation: id => id === scope.id,
    planeBoardBinding: () => ({ id: projectId, identifier: 'LOGIN', name: 'Login acceptance', workspace: target.workspace, baseUrl: target.baseUrl, tokenName }),
    secretValue: () => target.token,
    notePlaneReviewEvidence: (...args) => recorded.push(args),
    planePatrolRemaining: (exec, roomId) => {
      assert.equal(exec, session)
      assert.equal(roomId, scope.id)
      assert.equal(recorded.length, 1)
      return coverage
    },
  }
  installBoard(tool)
  const show = (values = {}) => tool.planeBoardTool(session, { action: 'show', taskId: task.id, ...values })
  const plain = await show()
  assert.equal(plain.commentEvidence, undefined)
  assert.equal(target.requests.some(({ child }) => child === 'comments'), false)
  assert.deepEqual(recorded, [])

  target.requests.length = 0
  const { patrolCoverage, ...result } = await show({ includeComments: true })
  assert.deepEqual(patrolCoverage, coverage)
  const { commentEvidence, ...view } = result
  assert.deepEqual(view, plain)
  assert.equal(view.startDate, '2026-12-01')
  assert.equal(view.targetDate, '2026-12-04')
  const { readAt, comments, ...provenance } = commentEvidence
  assert.ok(Number.isFinite(Date.parse(readAt)))
  assert.deepEqual(provenance, { source: 'plane', projectId, workItemId: task.id, workItemRevision: plain.revision, olderOmitted: false })
  assert.deepEqual(comments, [
    { id: 'latest', createdAt: '2026-12-04T08:00:00.000Z', updatedAt: '2026-12-04T08:10:00.000Z', authorId: 'reviewer', text: 'Review & verify\nReceipt' },
    { id: 'previous', createdAt: '2026-12-03T02:00:00.000Z', text: '😀'.repeat(1_200), truncated: true },
  ])
  assert.deepEqual(recorded, [[session, room, result]])
  assert.deepEqual(target.requests.filter(({ child }) => child === 'comments'), [{ method: 'GET', kind: 'work-items', id: task.id, child: 'comments', target: undefined }])

  const cacheChecks = []
  tool.planePatrolCachedEvidence = (...args) => {
    cacheChecks.push(args)
    return result
  }
  target.requests.length = 0
  assert.deepEqual(await show({ includeComments: true }), { ...result, patrolCoverage: coverage })
  assert.deepEqual(await show(), plain)
  assert.deepEqual(cacheChecks, [[session, scope.id, task.id]])
  assert.equal(target.requests.some(({ child }) => child === 'comments'), false)
  assert.equal(recorded.length, 1)

  target.requests.length = 0
  await assert.rejects(show({ includeComments: true, taskId: 'foreign' }), { code: 'not-found' })
  assert.equal(target.requests.some(({ child }) => child === 'comments'), false)
  await assert.rejects(show({ includeComments: true, roomId: 'other-room' }), { code: 'bot/refused' })
  assert.equal(target.requests.some(({ child }) => child === 'comments'), false)

  target.requests.length = 0
  tool.planePatrolCachedEvidence = () => {
    tokenName = 'REBOUND_KEY_VAULT_REFERENCE'
    return result
  }
  await assert.rejects(show({ includeComments: true }), { code: 'bot/refused' })
  assert.deepEqual(target.requests, [])

  delete tool.planePatrolCachedEvidence
  target.limitReads('comments')
  await assert.rejects(show({ includeComments: true }), { code: 'rate-limited', retryAfter: 12 })
  target.limitReads(undefined)

  target.onCommentRead(() => { room.sessions[actor.id] = 'replacement-session' })
  await assert.rejects(show({ includeComments: true }), { code: 'bot/refused' })
  assert.equal(recorded.length, 1)
  target.requests.length = 0
  await assert.rejects(show({ includeComments: true }), { code: 'bot/refused' })
  assert.deepEqual(target.requests, [])
})

test('Plane board lazily reads and changes cycles, dates and scoped membership', async t => {
  const target = await startPlane(t, { legacy: true, cyclesEnabled: true, timezone: 'Asia/Shanghai' })
  const old = await target.direct('POST', '/cycles/', {
    name: 'Existing cycle', start_date: '2026-12-06T16:00:01Z', end_date: '2026-12-13T15:59:00Z',
  })
  const draft = await target.direct('POST', '/cycles/', { name: 'Draft cycle' })
  const app = startBoard(prepareHome(t, target), target)
  t.after(app.stop)
  await app.call('plane-session-context', { sessionId: scope.id, projectId })

  target.requests.length = 0
  for (const expectedProjectId of ['outside-project', undefined]) {
    const wrongProject = await app.raw('plane-board-cycles', { expectedProjectId })
    assert.equal(wrongProject.error.code, 'bot/refused')
  }
  assert.deepEqual(target.requests, [])
  const { cycles } = await app.call('plane-board-cycles', { expectedProjectId: projectId })
  assert.deepEqual(cycles.map(({ id, startDate, endDate, totalItems, completedItems, taskIds }) => [id, startDate, endDate, totalItems, completedItems, taskIds]), [
    [old.id, '2026-12-07', '2026-12-13', 0, 0, undefined], [draft.id, null, null, 0, 0, undefined],
  ])
  assert.deepEqual(target.requests.map(({ method, kind, id }) => [method, kind, id]).sort(), [['GET', undefined, undefined], ['GET', 'cycles', undefined]])
  assert.match(cycles[0].url, new RegExp(`/cycles/${old.id}$`))

  const task = await app.command('task-create', { title: 'Dated work', startDate: '2026-12-07', targetDate: '2026-12-10' })
  assert.deepEqual([task.startDate, task.targetDate], ['2026-12-07', '2026-12-10'])
  const later = await app.command('task-update', { taskId: task.id, expectedRevision: task.revision, targetDate: '2026-12-11' })
  assert.deepEqual([later.startDate, later.targetDate], ['2026-12-07', '2026-12-11'])
  const taskDetail = await app.call('plane-board-detail', { expectedProjectId: projectId, type: 'tasks', id: task.id })
  assert.deepEqual([taskDetail.startDate, taskDetail.targetDate], ['2026-12-07', '2026-12-11'])
  const cleared = await app.command('task-update', { taskId: task.id, expectedRevision: taskDetail.revision, targetDate: null })
  assert.deepEqual([cleared.startDate, cleared.targetDate], ['2026-12-07', null])
  await target.direct('PATCH', `/work-items/${task.id}/`, { cycle_id: old.id })
  const summary = await app.call('plane-board-view', { summary: true })
  assert.equal(summary.tasks.find(item => item.id === task.id).cycleId, old.id)
  const withCycle = await app.call('plane-board-detail', { expectedProjectId: projectId, type: 'tasks', id: task.id })

  const create = { type: 'cycle-create', expectedProjectId: projectId, operationId: 'cycle-create-operation',
    name: 'New cycle', description: 'Milestone', startDate: '2026-12-14', endDate: '2026-12-21' }
  target.loseNextCycleCreateResponse()
  const created = await app.call('plane-board-command', create)
  assert.deepEqual([created.name, created.startDate, created.endDate, created.taskIds], ['New cycle', '2026-12-14', '2026-12-21', []])
  assert.equal((await app.call('plane-board-command', create)).id, created.id)
  assert.equal(target.requests.filter(({ kind, method }) => kind === 'cycles' && method === 'POST').length, 1)
  const saved = await app.command('cycle-update', { cycleId: created.id, expectedRevision: created.revision,
    description: 'Updated milestone', endDate: '2026-12-22' })
  assert.deepEqual([saved.description, saved.startDate, saved.endDate], ['Updated milestone', '2026-12-14', '2026-12-22'])
  await target.direct('POST', `/cycles/${old.id}/cycle-issues/`, { issues: [task.id] })

  const cmd = (type, fields) => app.raw('plane-board-command', { type, expectedProjectId: projectId, operationId: 'cycle-guard-check', ...fields })
  target.requests.length = 0
  assert.equal((await cmd('cycle-members', { cycleId: created.id, expectedRevision: saved.revision, add: ['outside-project'] })).error.code, 'bot/invalid')
  assert.equal((await cmd('cycle-update', { cycleId: created.id, expectedRevision: saved.revision, startDate: null })).error.code, 'bot/invalid')
  assert.equal((await cmd('cycle-create', { name: 'Bad date', startDate: '2026-02-29', endDate: '2026-03-04' })).error.code, 'bot/invalid')
  assert.equal((await cmd('task-update', { taskId: task.id, expectedRevision: withCycle.revision, targetDate: '2026-12-05' })).error.code, 'bot/invalid')
  assert.ok(target.requests.every(request => request.method === 'GET'))

  const assigned = await app.command('cycle-members', { cycleId: created.id, expectedRevision: saved.revision, add: [task.id] })
  assert.deepEqual(assigned.taskIds, [task.id])
  assert.notEqual(assigned.revision, saved.revision)
  assert.equal(assigned.totalItems, 1)
  const detail = id => app.call('plane-board-detail', { expectedProjectId: projectId, type: 'cycles', id })
  assert.deepEqual(await detail(created.id), assigned)
  assert.deepEqual((await detail(old.id)).taskIds, [])
  const stale = await cmd('cycle-members', { cycleId: created.id, expectedRevision: saved.revision, remove: [task.id] })
  assert.equal(stale.error.code, 'bot/refused')

  const removed = await app.command('cycle-members', { cycleId: created.id, expectedRevision: assigned.revision, remove: [task.id] })
  assert.deepEqual(removed.taskIds, [])
  assert.equal(removed.totalItems, 0)
  assert.deepEqual(target.requests.filter(({ method }) => method === 'DELETE'), [
    { method: 'DELETE', kind: 'cycles', id: created.id, child: 'cycle-issues', target: task.id },
  ])
  assert.equal((await target.direct('GET', `/work-items/${task.id}/`)).id, task.id)
})

test('Plane cycle unavailability leaves the work item summary readable', async t => {
  const target = await startPlane(t)
  const app = startBoard(prepareHome(t, target), target)
  t.after(app.stop)
  await app.call('plane-session-context', { sessionId: scope.id, projectId })
  assert.deepEqual((await app.call('plane-board-view', { summary: true })).tasks, [])
  assert.equal(target.requests.some(request => request.kind === 'cycles'), false)
  const response = await app.raw('plane-board-cycles', { expectedProjectId: projectId })
  assert.deepEqual(response.error, { message: 'Cycles are unavailable for this Plane project.', code: 'bot/refused',
    details: { planeCode: 'feature-unavailable' } })
})

test('Plane board reads report sanitized throttling and preserve Retry-After', async t => {
  const target = await startPlane(t)
  const app = startBoard(prepareHome(t, target), target)
  t.after(app.stop)
  await app.call('plane-session-context', { sessionId: scope.id, projectId })
  target.limitReads('states')

  const response = await app.raw('plane-board-view', { summary: true })
  assert.equal(response.ok, false)
  assert.deepEqual(response.error, { message: 'Plane returned HTTP 429.', code: 'bot/refused', details: { planeCode: 'rate-limited', retryAfter: 12 } })
  assert.deepEqual(app.failures.filter(entry => entry.code === 'plane/rate-limited'), [
    { source: 'api', text: 'plane-board-view: Plane rate limited the request.', code: 'plane/rate-limited' },
  ])
})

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
