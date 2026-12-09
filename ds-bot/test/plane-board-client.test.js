import assert from 'node:assert/strict'
import test from 'node:test'
import { createPlaneBoardClient, PlaneBoardError } from '../src/host/plane-board-client.js'

const PROJECT = 'project-a'
const base = version => `/server/api/${version}/workspaces/team/projects/${PROJECT}`
const empty = { results: [], next_page_results: false }
const row = (id, extra = {}) => ({ id, project: PROJECT, ...extra })
const response = (value, status = 200, headers) => new Response(status === 204 ? null : JSON.stringify(value), { status, headers })

function clientWith(handle, over = {}) {
  const calls = []
  const client = createPlaneBoardClient({
    baseUrl: 'https://plane.test/server/', workspace: 'team', projectId: PROJECT, getToken: () => 'fixture-credential',
    fetch: async (url, options) => {
      assert.equal(url.origin, 'https://plane.test')
      assert.equal(options.redirect, 'error')
      assert.equal(options.headers['X-API-Key'], 'fixture-credential')
      const call = { path: url.pathname, query: Object.fromEntries(url.searchParams), method: options.method, fields: options.body === undefined ? undefined : JSON.parse(options.body) }
      calls.push(call)
      return handle(call)
    },
    ...over,
  })
  return { client, calls }
}

test('reads bounded latest comments across pages on the same project-scoped v1 route', async () => {
  const route = base('v1')
  const comment = (index, extra) => row(`comment-${index}`, {
    issue: 'task', created_at: new Date(Date.UTC(2026, 11, 1, 0, 0, index)).toISOString(), comment_html: '<p>Evidence</p>', ...extra,
  })
  const { client, calls } = clientWith(({ path, query, method }) => {
    assert.equal(method, 'GET')
    if (path === `${route}/work-items/`) return response(empty)
    assert.equal(query.order_by, '-created_at')
    assert.equal(query.per_page, '25')
    if (path === `${route}/work-items/task/comments/`) return response({}, 404)
    assert.equal(path, `${route}/issues/task/comments/`)
    if (query.cursor === undefined) {
      return response({ results: [comment(25, { deleted_at: '2026-12-03T00:00:00Z' }), comment(24, { hidden_at: '2026-12-03T00:00:00Z' }), comment(23)],
        next_page_results: true, next_cursor: '25:1:0' })
    }
    assert.equal(query.cursor, '25:1:0')
    return response({ results: Array.from({ length: 12 }, (_, offset) => comment(22 - offset)), next_page_results: true, next_cursor: '25:2:0' })
  })
  const result = await client.listWorkItemComments('task')
  assert.deepEqual(result.comments.map(({ id }) => id), Array.from({ length: 10 }, (_, offset) => `comment-${23 - offset}`))
  assert.equal(result.olderOmitted, true)
  assert.deepEqual(calls.filter(({ path }) => path.endsWith('/comments/')).map(({ path, query }) => [path, query.cursor]), [
    [`${route}/work-items/task/comments/`, undefined], [`${route}/issues/task/comments/`, undefined], [`${route}/issues/task/comments/`, '25:1:0'],
  ])
})

test('surfaces unavailable or invalid comment evidence without switching a working route', async () => {
  const route = base('v1')
  const comment = row('comment', { issue: 'task', created_at: '2026-12-01T00:00:00Z', comment_stripped: 'Evidence' })
  const pending = { results: [comment], next_page_results: true, next_cursor: '25:1:0' }
  const cases = [
    { code: 'forbidden', pages: [response({}, 403)] },
    { code: 'rate-limited', retryAfter: 12, pages: [response({}, 429, { 'retry-after': '12' })] },
    { code: 'scope-mismatch', pages: [response([{ ...comment, issue: 'other-work-item' }])] },
    { code: 'scope-mismatch', pages: [response([{ ...comment, project_id: 'other-project' }])] },
    { code: 'invalid-response', pages: [response({ results: [] })] },
    { code: 'invalid-response', pages: [response(pending), response(pending)] },
    { code: 'not-found', pages: [response(pending), response({}, 404)] },
    { code: 'incomplete-list', pages: Array.from({ length: 5 }, (_, index) => response({ ...pending, next_cursor: `25:${index + 1}:0` })) },
  ]
  for (const { code, pages, retryAfter } of cases) {
    let requested = 0
    const { client, calls } = clientWith(({ path }) => {
      if (path === `${route}/work-items/`) return response(empty)
      assert.equal(path, `${route}/work-items/task/comments/`)
      return pages[requested++]
    })
    await assert.rejects(client.listWorkItemComments('task'), { code, retryAfter })
    assert.equal(requested, pages.length, code)
    assert.equal(calls.length, pages.length + 1, code)
  }
})

test('uses complete project-scoped v1 paging and partial Work Item writes', async () => {
  const route = `${base('v1')}/work-items/`
  const { client, calls } = clientWith(({ path, query, method }) => {
    if (method === 'GET' && path === route && query.per_page === '1') return response(empty)
    if (method === 'GET' && path === route) {
      assert.equal(query.external_source, 'ds-bot')
      return response(query.cursor === undefined
        ? { results: [row('one')], next_page_results: true, next_cursor: '100:1:0' }
        : { results: [row('two')], next_page_results: false })
    }
    if (method === 'POST') return response(row('created'), 201)
    if (method === 'PATCH') return response(row('created', { state: 'verified' }))
    if (method === 'DELETE') return response(null, 204)
    assert.fail(`Unexpected ${method} ${path}`)
  })
  assert.deepEqual((await client.listWorkItems({ external_source: 'ds-bot' })).map(item => item.id), ['one', 'two'])
  await client.createWorkItem({ name: 'Ready', description_html: '<p>Details</p>' })
  await client.updateWorkItem('created', { state: 'verified' })
  await client.deleteWorkItem('created')
  assert.deepEqual(calls.filter(call => call.method !== 'GET').map(({ method, path, fields }) => [method, path, fields]), [
    ['POST', route, { name: 'Ready', description_html: '<p>Details</p>' }],
    ['PATCH', `${route}created/`, { state: 'verified' }],
    ['DELETE', `${route}created/`, undefined],
  ])
})

test('normalizes paginated cycle work item IDs and scopes the exact membership writes', async () => {
  const project = `${base('v1')}/`
  const members = `${project}cycles/cycle/cycle-issues/`
  const { client, calls } = clientWith(({ path, query, method }) => {
    if (path === project) return response({ id: PROJECT, timezone: 'Asia/Shanghai' })
    if (method === 'GET' && path === members) return response(query.cursor === undefined
      ? { results: [row('current', { bridge_id: 'link-a' })], next_page_results: true, next_cursor: 'more' }
      : { results: [row('link-b', { issue: 'legacy', cycle: 'cycle' }), row('link-c', { issue: row('expanded'), cycle: 'cycle' })] })
    if (method === 'GET' && path.includes('/wrong-project/')) {
      return response({ results: [row('link-d', { issue: { id: 'foreign-item', project: 'outside-project' } })] })
    }
    if (method === 'POST' && path === members) return response([])
    if (method === 'DELETE' && path === `${members}legacy/`) return response(null, 204)
    assert.fail(`Unexpected ${method} ${path}`)
  })
  assert.equal((await client.getProject()).timezone, 'Asia/Shanghai')
  assert.deepEqual((await client.listCycleWorkItems('cycle')).map(item => item.id), ['current', 'legacy', 'expanded'])
  await assert.rejects(client.listCycleWorkItems('wrong-project'), { code: 'scope-mismatch' })
  await client.addCycleWorkItems('cycle', ['added', 'added'])
  await client.removeCycleWorkItem('cycle', 'legacy')
  assert.deepEqual(calls.filter(call => call.method !== 'GET').map(({ method, path, fields }) => [method, path, fields]), [
    ['POST', members, { issues: ['added'] }], ['DELETE', `${members}legacy/`, undefined],
  ])
})

test('probes a legacy Work Item route with GET and never retries a write after uncertain failure', async () => {
  const { client, calls } = clientWith(({ path, method }) => {
    if (path.endsWith('/work-items/')) return response({}, 404)
    if (method === 'GET') return response(empty)
    throw new Error('fixture-credential appeared in the transport detail')
  })
  await assert.rejects(client.createWorkItem({ name: 'Local-login' }), error => {
    assert.ok(error instanceof PlaneBoardError)
    assert.equal(error.code, 'request-failed')
    assert.equal(error.uncertain, true)
    assert.doesNotMatch(String(error.stack), /fixture-credential/)
    return true
  })
  assert.deepEqual(calls.map(({ method, path }) => [method, path]), [
    ['GET', `${base('v1')}/work-items/`], ['GET', `${base('v1')}/issues/`], ['POST', `${base('v1')}/issues/`],
  ])
})

test('looks up external correlation exactly and refuses ambiguous matches', async () => {
  let duplicate = false
  const { client } = clientWith(({ path, query }) => {
    if (query.per_page === '1') return response(empty)
    assert.ok(path.endsWith('/work-items/'))
    assert.equal(query.external_source, 'ds-bot')
    assert.equal(query.external_id, 'operation-1')
    const rows = [row('wrong', { external_source: 'other', external_id: 'operation-1' }), row('right', { external_source: 'ds-bot', external_id: 'operation-1' })]
    if (duplicate) rows.push(row('duplicate', { external_source: 'ds-bot', external_id: 'operation-1' }))
    return response({ results: rows, next_page_results: false })
  })
  assert.equal((await client.findWorkItemByExternalId('ds-bot', 'operation-1')).id, 'right')
  duplicate = true
  await assert.rejects(client.findWorkItemByExternalId('ds-bot', 'operation-1'), { code: 'conflict' })
})

test('keeps a cancelled module while adding the exact same work item to a new module', async () => {
  const modules = new Map([['v3', row('v3', { name: 'v3', status: 'in-progress' })]])
  const membership = new Map([['v3', new Set(['captcha'])]])
  const { client, calls } = clientWith(({ path, method, fields }) => {
    if (path.endsWith('/states/')) return response([row('closed', { group: 'cancelled' })])
    if (path === `${base('v1')}/work-items/`) return response(empty)
    if (path.endsWith('/work-items/captcha/')) return response(row('captcha'))
    if (path.endsWith('/modules/') && method === 'GET') return response([...modules.values()])
    if (path.endsWith('/modules/') && method === 'POST') {
      modules.set('v4', row('v4', fields))
      membership.set('v4', new Set())
      return response(modules.get('v4'), 201)
    }
    if (path.endsWith('/modules/v3/') && method === 'PATCH') {
      Object.assign(modules.get('v3'), fields)
      return response(modules.get('v3'))
    }
    if (path.endsWith('/modules/v4/') && method === 'GET') return response(modules.get('v4'))
    if (path.endsWith('/modules/v4/module-issues/') && method === 'GET') return response([...membership.get('v4')].map(id => row(id)))
    if (path === `${base('v2')}/modules/v4/work-items/` && method === 'POST') {
      for (const id of fields.add) membership.get('v4').add(id)
      return response({ added: fields.add, removed: [] })
    }
    if (path.endsWith('/modules/v4/module-issues/captcha/') && method === 'DELETE') {
      membership.get('v4').delete('captcha')
      return response(null, 204)
    }
    assert.fail(`Unexpected ${method} ${path}`)
  })
  assert.equal((await client.listStates())[0].group, 'cancelled')
  await client.updateModule('v3', { status: 'cancelled', description: 'Cancelled before launch' })
  await client.createModule({ name: 'v4', status: 'planned' })
  await client.addModuleWorkItems('v4', ['captcha', 'captcha'])
  await client.addModuleWorkItems('v4', ['captcha'])
  assert.deepEqual((await client.listModules()).map(item => item.status), ['cancelled', 'planned'])
  assert.deepEqual([...membership.get('v3')], ['captcha'])
  assert.deepEqual([...membership.get('v4')], ['captcha'])
  assert.equal(calls.filter(call => call.path.endsWith('/modules/v4/work-items/') && call.method === 'POST').length, 1)
  await client.removeModuleWorkItem('v4', 'captcha')
  assert.deepEqual([...membership.get('v3')], ['captcha'])
  assert.equal(membership.get('v4').size, 0)
})

test('a legacy server never moves an item unless the integration explicitly allows it', async () => {
  const { client, calls } = clientWith(({ path, method }) => {
    if (path === `${base('v2')}/modules/v4/`) return response({}, 404)
    if (path.endsWith('/work-items/captcha/')) return response(row('captcha'))
    return response(method === 'GET' ? empty : [])
  })
  await assert.rejects(client.addModuleWorkItems('v4', ['captcha']), { code: 'additive-membership-unavailable' })
  assert.equal(calls.some(call => call.method === 'POST'), false)
  await client.addModuleWorkItems('v4', ['captcha'], { preserveExisting: false })
  const changes = calls.filter(call => call.method === 'POST')
  assert.deepEqual(changes.map(({ path, fields }) => [path, fields]), [[`${base('v1')}/modules/v4/module-issues/`, { issues: ['captcha'] }]])
})

test('scopes legacy relation reads and rejects off-project dependency writes', async () => {
  const { client, calls } = clientWith(({ path, method }) => {
    if (path.startsWith(base('v2'))) return response({}, 404)
    if (path.endsWith('/work-items/')) return response(empty)
    if (path.endsWith('/work-items/foreign/')) return response({}, 404)
    if (path.endsWith('/work-items/local/')) return response(row('local'))
    if (path.endsWith('/work-items/old/')) return response(row('old'))
    if (path.endsWith('/dependencies/')) return response({}, 404)
    if (method === 'GET' && path.endsWith('/relations/')) {
      return response({ blocked_by: [{ project_id: PROJECT, issue_id: 'old' }, { project_id: 'other-project', issue_id: 'foreign' }] })
    }
    if (method === 'POST' && (path.endsWith('/relations/') || path.endsWith('/relations/remove/'))) return response([], 201)
    assert.fail(`Unexpected ${method} ${path}`)
  })
  assert.deepEqual(await client.listWorkItemRelations('task'), { blocked_by: ['old'] })
  await assert.rejects(client.addWorkItemRelations('task', 'blocked_by', ['foreign']), { status: 404 })
  assert.equal(calls.some(call => call.method === 'POST'), false)
  await client.addWorkItemRelations('task', 'blocked_by', ['local'])
  assert.deepEqual(calls.at(-1)?.fields, { relation_type: 'blocked_by', issues: ['local'] })
  await client.removeWorkItemRelation('task', 'old')
  assert.deepEqual(calls.at(-1)?.fields, { related_issue: 'old' })
  assert.match(calls.at(-1)?.path, /\/relations\/remove\/$/)
})

test('checks the project inventory when legacy external correlation returns 404', async () => {
  const existing = { ...row('already-created'), external_source: 'ds-bot-board', external_id: 'login-api' }
  const { client } = clientWith(({ path, query }) => {
    assert.match(path, /\/work-items\/$/)
    return query.external_id === undefined ? response({ results: [existing] }) : response({}, 404)
  })
  assert.equal((await client.findWorkItemByExternalId('ds-bot-board', 'login-api')).id, existing.id)
})

test('uses v1 native dependencies before the deprecated routes', async () => {
  const { client, calls } = clientWith(({ path, method }) => {
    if (path.startsWith(base('v2'))) return response({}, 404)
    if (path.endsWith('/work-items/')) return response(empty)
    if (path.endsWith('/work-items/prerequisite/')) return response(row('prerequisite'))
    if (path.endsWith('/dependencies/')) return method === 'GET'
      ? response({ blocked_by: [{ id: 'old', project_id: PROJECT }, { id: 'foreign' }] }) : response([], 201)
    if (path.endsWith('/work-items/old/')) return response(row('old'))
    if (path.endsWith('/dependencies/old/') && method === 'DELETE') return new Response(null, { status: 204 })
    assert.fail(`Unexpected ${method} ${path}`)
  })
  assert.deepEqual(await client.listWorkItemRelations('task', { projectItemIds: ['old'] }), { blocked_by: ['old'] })
  await client.addWorkItemRelations('task', 'blocked_by', ['prerequisite'])
  assert.deepEqual(calls.at(-1)?.fields, { relation_type: 'blocked_by', work_item_ids: ['prerequisite'] })
  await client.removeWorkItemRelation('task', 'old')
  assert.equal(calls.at(-1)?.path, `${base('v1')}/work-items/task/dependencies/old/`)
})

test('fails safely on credential, pagination, routing, and rate-limit errors', async () => {
  const missing = clientWith(() => assert.fail('No request without a credential'), { getToken: () => undefined }).client
  await assert.rejects(missing.listStates(), { code: 'credential-unavailable' })
  assert.throws(() => clientWith(() => {}, { baseUrl: 'https://user:secret@plane.test' }), { code: 'invalid-request' })
  const { client, calls } = clientWith(({ path }) => path.endsWith('/states/')
    ? response({ results: [row('pending')], next_page_results: true, next_cursor: 'repeat' })
    : response({ error: 'private diagnostic from the server' }, 429, { 'Retry-After': '12' }))
  await assert.rejects(client.listStates(), { code: 'invalid-response' })
  await assert.rejects(client.getWorkItem('../different-project'), { code: 'invalid-request' })
  await assert.rejects(client.listWorkItems(), { code: 'rate-limited', status: 429, retryAfter: 12, uncertain: false })
  assert.equal(calls.length, 3)
})

test('authoritative blocker reads preserve foreign references and use the legacy scoped GET route', async () => {
  const { client, calls } = clientWith(({ path, method }) => {
    assert.equal(method, 'GET')
    if (path.endsWith('/issues/task/relations/')) return response({ blocked_by: [
      { issue_id: 'local', project_id: PROJECT }, { id: 'foreign', project: { id: 'different' } }, 'unclassified',
    ], blocking: [{ id: 'successor' }] })
    if (path.endsWith('/dependencies/') || path.endsWith('/work-items/task/relations/')) return response({}, 404)
    assert.fail('Do not request any referenced item directly')
  })
  assert.deepEqual(await client.listWorkItemBlockers('task'), [
    { id: 'local', projectId: PROJECT }, { id: 'foreign', projectId: 'different' }, { id: 'unclassified' },
  ])
  await client.listWorkItemBlockers('task')
  assert.equal(calls.length, 5)
  assert.equal(calls.at(-1).path, base('v1') + '/issues/task/relations/')
})

test('authoritative blocker reads do not treat unavailable routes or malformed responses as ready', async () => {
  const missing = clientWith(() => response({}, 405)).client
  await assert.rejects(missing.listWorkItemBlockers('task'), { code: 'relation-route-unavailable', status: 405 })
  const malformed = clientWith(() => response({ results: [] })).client
  await assert.rejects(malformed.listWorkItemBlockers('task'), { code: 'invalid-response' })
})

test('authoritative blocker reads accept duplicate and relates_to keys returned by v1 relations', async () => {
  const { client } = clientWith(({ path }) => {
    if (path.endsWith('/dependencies/')) return response({}, 404)
    if (path.endsWith('/work-items/task/relations/')) {
      return response({
        blocking: [{ project_id: PROJECT, issue_id: 'child' }],
        blocked_by: [{ project_id: PROJECT, issue_id: 'parent' }],
        duplicate: [],
        relates_to: [],
        start_after: [],
        start_before: [],
        finish_after: [],
        finish_before: [],
      })
    }
    assert.fail(`unexpected path: ${path}`)
  })
  assert.deepEqual(await client.listWorkItemBlockers('task'), [
    { id: 'parent', projectId: PROJECT },
  ])
})

test('read-only GET retries once on transient ECONNRESET while POST writes never retry', async () => {
  let getCalls = 0
  const getClient = clientWith(({ path }) => {
    if (path.endsWith('/dependencies/')) {
      getCalls += 1
      if (getCalls === 1) {
        throw Object.assign(new Error('fetch failed'), {
          cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
        })
      }
      return response({}, 404)
    }
    if (path.endsWith('/work-items/task/relations/')) {
      return response({ blocking: [], blocked_by: [{ project_id: PROJECT, issue_id: 'blocker-1' }] })
    }
    assert.fail(`unexpected path: ${path}`)
  })
  assert.deepEqual(await getClient.client.listWorkItemBlockers('task'), [
    { id: 'blocker-1', projectId: PROJECT },
  ])
  // v2 /dependencies/ (ECONNRESET retried -> 404) + v1 /dependencies/ (404)
  assert.equal(getCalls, 3)

  let postCalls = 0
  const postClient = clientWith(() => {
    postCalls += 1
    throw Object.assign(new Error('fetch failed'), {
      cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
    })
  })
  await assert.rejects(postClient.client.createModule({ name: 'test-module' }), {
    code: 'request-failed',
    uncertain: true,
  })
  assert.equal(postCalls, 1)
})

test('aborted or timed-out response.json() reports cancelled or request-failed instead of invalid-response', async () => {
  const ac = new AbortController()
  const abortedClient = clientWith(() => ({
    ok: true,
    status: 200,
    json: async () => {
      ac.abort()
      throw new DOMException('The operation was aborted', 'AbortError')
    },
  }))
  await assert.rejects(abortedClient.client.listWorkItemBlockers('task', { signal: ac.signal }), {
    code: 'cancelled',
  })

  const timedOutClient = clientWith(() => ({
    ok: true,
    status: 200,
    json: async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    },
  }))
  await assert.rejects(timedOutClient.client.listWorkItemBlockers('task'), {
    code: 'request-failed',
  })

  const badJsonClient = clientWith(() => ({
    ok: true,
    status: 200,
    json: async () => { throw new SyntaxError('Unexpected token <') },
  }))
  await assert.rejects(badJsonClient.client.listWorkItemBlockers('task'), {
    code: 'invalid-response',
  })
})

test('read-only GET retries transient UND_ERR_CONNECT_TIMEOUT and ETIMEDOUT up to twice while POST never retries', async () => {
  let getCalls = 0
  const getClient = clientWith(({ path }) => {
    assert.equal(path, `${base('v1')}/states/`)
    getCalls += 1
    if (getCalls === 1) {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
      })
    }
    if (getCalls === 2) {
      throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' })
    }
    return response({ results: [{ id: 'st-1', name: 'Todo', group: 'unstarted' }] })
  })
  const states = await getClient.client.listStates()
  assert.equal(getCalls, 3)
  assert.equal(states.length, 1)

  let postCalls = 0
  const postClient = clientWith(() => {
    postCalls += 1
    throw new TypeError('fetch failed', {
      cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
    })
  })
  await assert.rejects(postClient.client.createModule({ name: 'no-retry-post' }), {
    code: 'request-failed',
    uncertain: true,
  })
  assert.equal(postCalls, 1)
})
