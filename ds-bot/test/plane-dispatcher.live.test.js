import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { install as installScheduler } from '../src/host/dsh-adapter.js'
import { install as installPlane } from '../src/host/plane-dispatcher.js'
import { resolveLogicalSession } from '../src/host/threads.js'
import { fakeContext } from './fake-ctx.js'

const card = (over = {}) => ({
  id: 'card1', identifier: 'DEMO-1', name: 'Verify the report', state: 'todo', priority: 'high', revision: 4,
  description_html: '<p>负责人: Developer</p><p>Acceptance criterion: verify the report totals.</p>',
  ...over,
})
const workId = 'plane-card1-r4'

function createDispatcher(t, { items = [card()], maxDispatchPerMin = 3, ...over } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'plane-dispatch-live-'))
  const dir = join(home, 'plane-dispatcher')
  mkdirSync(dir)
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    enabled: true,
    mode: 'live',
    tickMs: 10_000_000,
    planePollMs: 1,
    baseUrl: 'https://fake',
    workspace: 'workspace',
    projectId: 'project',
    tokenName: 'MOCK_ONLY',
    roles: { Developer: 'Builder', Ops: 'Operator' },
    followup: { enabled: false },
    maxDispatchPerMin,
  }))
  const originalFetch = globalThis.fetch
  globalThis.fetch = async url => ({
    ok: true,
    json: async () => ({
      results: String(url).includes('/states/') ? [{ id: 'todo', group: 'unstarted' }] : items,
      next_page_results: false,
    }),
  })
  const db = openCoordinationDb({ home })
  const bot = { id: 'builder', name: 'Builder', sessionId: 'builder-session' }
  const received = []
  const drains = []
  const ctx = fakeContext()
  const rt = {
    ctx, home, coordDb: db, state: { bots: { [bot.id]: bot } },
    secretValue: () => 'test-value',
    findBot: target => target === bot.name ? bot : undefined,
    chatOf: botId => botId === bot.id ? bot.sessionId : undefined,
    workView: () => ({}),
    onHomeDrain: stop => drains.push(stop),
    resolveAgent: async sessionId => {
      assert.equal(sessionId, bot.sessionId)
      return { session: { id: sessionId }, followup: message => received.push(message) }
    },
    resolveLogicalSession: address => resolveLogicalSession(rt, address),
    ...over,
  }
  t.after(async () => {
    for (const stop of drains.reverse()) await stop()
    await ctx.dispose()
    db.close()
    globalThis.fetch = originalFetch
    rmSync(home, { recursive: true, force: true })
  })
  const logs = () => readFileSync(join(dir, 'dispatcher.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  return { db, rt, bot, received, logs, log: () => logs().at(-1) }
}

test('Plane live delivers one durable request with card context to the Bot current session', async t => {
  const { db, rt, received, log } = createDispatcher(t)
  installScheduler(rt)
  installPlane(rt)
  await rt.planeDispatcherTick()
  const rows = db.listInbox(workId)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'request')
  assert.equal(rows[0].dedupKey, 'plane:card1:4:request')
  assert.equal(db.getWork(workId).sessionId, 'builder-session')
  assert.equal(db.getWork(workId).priority, 'interactive')
  assert.equal(received.length, 1)
  assert.match(received[0].content[0].text, /DEMO-1 Verify the report/)
  assert.match(received[0].content[0].text, /Acceptance criterion: verify the report totals\./)
  assert.equal(received[0].source.coordWorkId, workId)
  assert.equal(rt.planeDispatcherStatus().dispatched, 1)
  const [attempt] = log().ready
  assert.equal(attempt.outcome, 'queued')
  assert.equal(attempt.inboxSeq, rows[0].seq)
  assert.equal(attempt.readyEnqueued, true)
  assert.equal(attempt.scheduler, 'kick-requested')
  assert.equal(attempt.afterKick.workStatus, 'running')
  assert.equal(attempt.afterKick.attemptedThroughSeq, rows[0].seq)
  assert.equal(attempt.afterKick.consumed, false)
  assert.doesNotMatch(JSON.stringify(log()), /verify the report totals|test-value/)

  db.ackInbox(workId, rows[0].seq, { claimToken: db.getWork(workId).claimToken })
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'deduplicated')
  assert.equal(log().ready[0].inboxSeq, rows[0].seq)
  assert.equal(log().ready[0].lastConsumedSeq, rows[0].seq)
  assert.equal(log().ready[0].consumed, true)
  rt.workView = () => ({ builder: { since: 100 } })
  await rt.planeDispatcherTick()
  const [busyAttempt] = log().ready
  assert.equal(busyAttempt.outcome, 'already-admitted')
  assert.equal(busyAttempt.workId, workId)
  assert.equal(busyAttempt.workStatus, 'running')
  assert.equal(busyAttempt.inboxSeq, rows[0].seq)
  assert.equal(busyAttempt.consumed, true)
  assert.equal(busyAttempt.readyEnqueued, undefined)
  assert.equal(busyAttempt.scheduler, undefined)
  assert.equal(rt.planeDispatcherStatus().dispatched, 1)
  assert.equal(db.listInbox(workId).length, 1)
  assert.equal(received.length, 1)
})

test('a busy owner without a matching durable Plane request keeps the dispatch deferred', async t => {
  const { rt, db, bot, log } = createDispatcher(t)
  db.createWork({ workId, botId: bot.id, kind: 'task', status: 'idle',
    apiIdempotencyKey: 'plane:card1:4', meta: { plane: { cardId: 'card1', revision: 4 } } })
  rt.workView = () => ({ builder: { roomId: 'example-room' } })
  installPlane(rt)
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'busy-bot')
  assert.equal(log().ready[0].busy.kind, 'group-work')
  assert.equal(rt.planeDispatcherStatus().dispatched, 0)
  assert.deepEqual(db.listInbox(workId), [])
})

test('Plane live recovers only a matching old empty work without creating duplicate requests', async t => {
  const other = card({ id: 'card2', identifier: 'DEMO-2', revision: 9 })
  const otherId = 'plane-card2-r9'
  const { db, rt, bot, log } = createDispatcher(t, { items: [card(), other] })
  for (const [item, id] of [[card(), workId], [other, otherId]]) {
    db.createWork({
      workId: id, botId: bot.id, kind: 'task', status: 'idle',
      apiIdempotencyKey: `plane:${item.id}:${item.revision}`,
      meta: { plane: { cardId: item.id, revision: item.revision } },
    })
  }
  db.receiveMessage({ workId: otherId, kind: 'note', payload: { text: 'Existing context' } })
  installPlane(rt)
  await rt.planeDispatcherTick()
  assert.deepEqual(log().ready.map(row => row.outcome), ['recovered', 'deduplicated'])
  assert.equal(db.getWork(workId).sessionId, bot.sessionId)
  assert.equal(db.getWork(workId).status, 'queued')
  assert.equal(db.getWork(otherId).status, 'idle')
  assert.equal(db.listInbox(otherId)[0].kind, 'note')
  assert.equal(rt.planeDispatcherStatus().dispatched, 1)

  await rt.planeDispatcherTick()
  assert.deepEqual(log().ready.map(row => row.outcome), ['deduplicated', 'deduplicated'])
  assert.equal(db.listInbox(workId).length, 1)
  assert.equal(db.listInbox(otherId).length, 1)
  assert.equal(rt.planeDispatcherStatus().dispatched, 1)
})

test('Plane live rolls back a failed admission, and a failing kick leaves the next admission durable', async t => {
  const { db, rt, log } = createDispatcher(t)
  const receive = db.receiveMessage
  db.receiveMessage = () => {
    throw Object.assign(new Error('mock inbox failure with sensitive context'), { code: 'ERR_SQLITE_ERROR' })
  }
  const kicks = []
  rt.kickScheduler = async options => {
    kicks.push(options)
    throw Object.assign(new Error('mock scheduler failure with sensitive context'), { code: 'sensitive-context' })
  }
  installPlane(rt)
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'admission-error')
  assert.equal(log().ready[0].errorCode, 'ERR_SQLITE_ERROR')
  assert.equal(db.getWork(workId), undefined)
  assert.equal(db.peekReady().length, 0)
  assert.equal(rt.planeDispatcherStatus().dispatched, 0)

  db.receiveMessage = receive
  await rt.planeDispatcherTick()
  const [attempt] = log().ready
  assert.equal(attempt.outcome, 'queued')
  assert.equal(attempt.scheduler, 'kick-error')
  assert.equal(attempt.schedulerErrorCode, 'unexpected')
  assert.equal(attempt.afterKick.workStatus, 'queued')
  assert.equal(attempt.afterKick.deliveryAttempt, 0)
  assert.doesNotMatch(JSON.stringify(log()), /sensitive[- ]context/)
  assert.equal(db.peekReady()[0].workId, workId)
  assert.equal(db.listInbox(workId).length, 1)
  assert.equal(rt.planeDispatcherStatus().dispatched, 1)
  assert.deepEqual(kicks, [{ botId: 'builder', workId, throwOnError: true }])
})

test('Plane records when a scheduler error occurred after the DSH inbox accepted the request', async t => {
  const { rt, received, log } = createDispatcher(t)
  rt.ctx.sessions = { flush: async () => { throw new Error('mock flush failed after enqueue') } }
  installScheduler(rt)
  installPlane(rt)
  await rt.planeDispatcherTick()
  assert.equal(received.length, 1)
  const [attempt] = log().ready
  assert.equal(attempt.outcome, 'queued')
  assert.equal(attempt.scheduler, 'kick-error')
  assert.equal(attempt.enqueuedBeforeKickError, true)
  assert.equal(attempt.afterKick.consumed, false)
  assert.doesNotMatch(JSON.stringify(log()), /mock flush failed/)
})

test('Plane live logs blocked admission stages for every eligible card', async t => {
  const items = [
    card({ id: 'unknown-bot', priority: 'urgent', description_html: '负责人: Ops' }),
    card({ id: 'card1', priority: 'high' }),
    card({ id: 'rate-capped', priority: 'medium' }),
  ]
  const { rt, db, log } = createDispatcher(t, { items, maxDispatchPerMin: 1 })
  const chatOf = rt.chatOf
  rt.chatOf = () => undefined
  installPlane(rt)
  await rt.planeDispatcherTick()
  assert.deepEqual(log().ready.map(row => row.outcome), ['missing-bot', 'missing-session', 'missing-session'])
  assert.equal(db.peekReady().length, 0)

  rt.chatOf = chatOf
  rt.workView = () => ({ builder: { roomId: 'room', since: 123 } })
  await rt.planeDispatcherTick()
  assert.deepEqual(log().ready.map(row => row.outcome), ['missing-bot', 'busy-bot', 'busy-bot'])
  assert.deepEqual(log().ready[1].busy, { kind: 'group-work', since: 123 })
  assert.equal(db.peekReady().length, 0)

  rt.workView = () => ({})
  await rt.planeDispatcherTick()
  assert.deepEqual(log().ready.map(row => row.outcome), ['missing-bot', 'queued', 'rate-limit'])
  assert.equal(log().ready[2].retryAfterSeconds, 60)
  assert.equal(db.peekReady().length, 1)
})

const boundProject = (projectId, projectIdentifier, tokenName) => ({
  id: projectId, projectId, projectIdentifier, tokenName, workspace: 'workspace', baseUrl: 'https://plane.test',
  followup: { enabled: false },
})

test('default live dispatcher does not poll until a binding and credential exist', async t => {
  const projects = []
  const { rt, log, db } = createDispatcher(t, {
    planeSettings: { runtimeConfig: () => ({ projects }) },
    secretValue: () => undefined,
  })
  let requests = 0
  globalThis.fetch = async () => { requests++; throw new Error('unconfigured dispatcher must not poll') }
  installPlane(rt)

  await rt.planeDispatcherTick()
  assert.equal(rt.planeDispatcherStatus().enabled, true)
  assert.equal(rt.planeDispatcherStatus().mode, 'live')
  assert.equal(log().decision, 'waiting-for-bindings')
  projects.push(boundProject('one', 'ONE', 'UNCONFIGURED'))
  await rt.planeDispatcherTick()
  assert.equal(log().stage, 'plane-credential')
  assert.equal(rt.planeDispatcherStatus().projects[0].projectId, 'one')
  assert.equal(requests, 0)
  assert.equal(db.listWorks().length, 0)
})

test('Plane polls each bound project independently and namespaces duplicate card IDs', async t => {
  const projects = [boundProject('one', 'ONE', 'TOKEN_ONE'), boundProject('two', 'TWO', 'TOKEN_TWO')]
  const requests = []
  let unavailable = true
  let sessionSuffix = ''
  const { rt, db, logs } = createDispatcher(t, {
    planeSettings: { runtimeConfig: () => ({ projects, planePollMs: 0 }) },
    secretValue: key => projects.some(project => project.tokenName === key) ? key : undefined,
    resolvePlaneDispatchTarget(project, candidate) {
      assert.equal(candidate.role, 'Developer')
      assert.equal(candidate.target, 'Developer')
      return { bot: { id: `bot-${project.projectId}` }, sessionId: `session-${project.projectId}${sessionSuffix}` }
    },
  })
  globalThis.fetch = async (request, options) => {
    const url = new URL(request)
    const [, projectId, endpoint] = /\/projects\/([^/]+)\/(states|issues|work-items)\//.exec(url.pathname)
    const paged = url.searchParams.has('cursor')
    const project = projects.find(item => item.projectId === projectId)
    assert.equal(options.headers['X-API-Key'], project.tokenName)
    assert.equal(options.redirect, 'error')
    const relations = url.pathname.endsWith('/dependencies/')
    requests.push({ projectId, endpoint: relations ? 'dependencies' : endpoint, paged })
    if (projectId === 'two' && unavailable) return { ok: false, status: 503 }
    if (relations) return { ok: true, json: async () => ({ blocked_by: [{ id: 'dependency', project_id: projectId }] }) }
    if (projectId === 'two' && endpoint === 'work-items') return { ok: false, status: 404 }
    let results = endpoint === 'states'
      ? paged ? [{ id: 'done', group: 'completed' }] : [{ id: 'todo', group: 'unstarted' }]
      : paged ? [card({ id: 'dependency', state: 'done', identifier: `${project.projectIdentifier}-2`, sequence_id: 2 })] : [card({ identifier: `${project.projectIdentifier}-1`, sequence_id: 1, description_html: `<p>负责人: Developer</p><p>依赖 ${project.projectIdentifier}-2</p>` })]
    if (endpoint === 'work-items') results = results.map(({ state, description_html, ...item }) => ({ ...item, state: { id: state }, description: description_html }))
    return { ok: true, json: async () => ({ results, next_page_results: !paged, next_cursor: 'next' }) }
  }
  installPlane(rt)
  await rt.planeDispatcherTick()
  const first = rt.planeDispatcherStatus()
  assert.deepEqual(first.projects.map(project => [project.projectId, project.ready, project.lastError]), [['one', 1, null], ['two', 0, 'Plane HTTP 503']])
  assert.equal(first.dispatched, 1)
  assert.equal(logs()[0].plane.pages, 2)
  assert.equal(logs()[0].plane.statePages, 2)
  assert.equal(logs()[1].project.projectId, 'two')

  unavailable = false
  await rt.planeDispatcherTick()
  const works = db.listWorks().sort((a, b) => a.meta.plane.projectId.localeCompare(b.meta.plane.projectId))
  assert.equal(works.length, 2)
  assert.notEqual(works[0].workId, works[1].workId)
  assert.notEqual(works[0].apiIdempotencyKey, works[1].apiIdempotencyKey)
  for (const [index, work] of works.entries()) {
    const project = projects[index]
    assert.equal(work.meta.plane.projectId, project.projectId)
    assert.equal(work.sessionId, `session-${project.projectId}`)
    const messages = db.listInbox(work.workId)
    assert.equal(messages.length, 1)
    assert.ok(messages[0].payload.text.includes(`Project ${project.projectIdentifier} in workspace workspace`))
  }
  assert.equal(rt.planeDispatcherStatus().lastError, null)
  assert.ok(requests.some(request => request.projectId === 'two' && request.endpoint === 'issues' && request.paged))
  assert.ok(requests.some(request => request.projectId === 'one' && request.endpoint === 'work-items' && request.paged))

  sessionSuffix = '-next-part'
  await rt.planeDispatcherTick()
  assert.ok(logs().slice(-2).every(entry => entry.ready[0].outcome === 'deduplicated'))
  assert.equal(db.listWorks().length, 2)
  assert.ok(works.every(work => db.listInbox(work.workId).length === 1))
  assert.equal(requests.filter(request => request.projectId === 'two' && request.endpoint === 'work-items').length, 1)
  assert.doesNotMatch(JSON.stringify(logs()), /TOKEN_ONE|TOKEN_TWO/)
})

test('Plane defers a project mismatch and an unbound project before queueing', async t => {
  const projects = [boundProject('one', 'ONE', 'TOKEN_ONE')]
  const { rt, log, db } = createDispatcher(t, {
    planeSettings: { runtimeConfig: () => ({ projects, planePollMs: 0 }) },
    resolvePlaneDispatchTarget: () => ({ reason: 'session-project-mismatch' }),
  })
  installPlane(rt)
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'session-project-mismatch')
  assert.equal(db.listWorks().length, 0)

  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    const response = await originalFetch(url, options)
    if (url.includes('/work-items/')) projects.pop()
    return response
  }
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'binding-changed')
  assert.equal(db.listWorks().length, 0)
})

test('managed dispatch checks native blockers and never interprets description dates or foreign records as local work', async t => {
  const projects = [boundProject('one', 'ONE', 'MOCK_ONLY')]
  const seenBlockers = []
  let state = 'doing'
  let unavailable = true
  const { rt, db, log } = createDispatcher(t, {
    planeSettings: { runtimeConfig: () => ({ projects, planePollMs: 0 }) },
    resolvePlaneDispatchTarget: () => ({ bot: { id: 'builder' }, sessionId: 'session-one' }),
  })
  const cards = [
    card({ identifier: 'ONE-1', start_date: '2099-10-07', target_date: '2099-10-14' }),
    card({ id: 'foreign', identifier: 'ONE-2' }),
    card({ id: 'unknown', identifier: 'ONE-3' }),
    card({ id: 'no-native-blocker', identifier: 'ONE-4', description_html: '<p>负责人: Developer</p><p>依赖 OTHER-42, 2026-12-07 18:00</p>' }),
    card({ id: 'unavailable', identifier: 'ONE-5' }),
  ]
  globalThis.fetch = async (request, options) => {
    const { pathname } = new URL(request)
    assert.ok(pathname.includes('/workspaces/workspace/projects/one/'))
    assert.ok(options.method === 'GET' || options.method === undefined)
    if (pathname.endsWith('/states/')) return Response.json({ results: [
      { id: 'todo', group: 'unstarted' }, { id: 'doing', group: 'started' }, { id: 'done', group: 'completed' },
    ] })
    if (pathname.endsWith('/work-items/')) return Response.json({ results: [
      ...cards, card({ id: 'blocker', identifier: 'ONE-6', state }),
    ] })
    const id = pathname.match(/\/work-items\/([^/]+)\/dependencies\/$/)?.[1]
    assert.ok(id, 'Only the candidate’s scoped relations are queried')
    seenBlockers.push(id)
    if (id === 'unavailable' && unavailable) return new Response('not ready', { status: 503 })
    const blocked_by = {
      card1: [{ id: 'blocker', project_id: 'one' }],
      foreign: [{ id: 'blocker', project_id: 'other-project' }],
      unknown: [{ id: 'not-in-this-inventory' }],
      'no-native-blocker': [],
      unavailable: [],
    }[id]
    return Response.json({ blocked_by })
  }
  installPlane(rt)
  await rt.planeDispatcherTick()
  assert.deepEqual(log().ready.map(row => [row.id, row.outcome]), [
    ['ONE-1', 'deps-pending'], ['ONE-2', 'external-dependency'], ['ONE-3', 'dependency-lookup-unavailable'],
    ['ONE-4', 'queued'], ['ONE-5', 'dependency-lookup-unavailable'],
  ])
  assert.deepEqual(db.listWorks().map(work => work.meta.plane.identifier), ['ONE-4'])
  assert.equal(log().ready.find(row => row.id === 'ONE-5').reason, 'http-error')
  assert.deepEqual(seenBlockers, cards.map(item => item.id))

  state = 'done'
  unavailable = false
  await rt.planeDispatcherTick()
  assert.deepEqual(log().ready.map(row => [row.id, row.outcome]), [
    ['ONE-1', 'queued'], ['ONE-2', 'external-dependency'], ['ONE-3', 'dependency-lookup-unavailable'],
    ['ONE-4', 'deduplicated'], ['ONE-5', 'queued'],
  ])
  assert.deepEqual(db.listWorks().map(work => work.meta.plane.identifier).sort(), ['ONE-1', 'ONE-4', 'ONE-5'])
  assert.equal(seenBlockers.filter(id => id === 'no-native-blocker').length, 1)
})

test('managed dispatch respects dependency rate limits and revalidates the binding after a read', async t => {
  const projects = [boundProject('one', 'ONE', 'MOCK_ONLY')]
  const { rt, db, log } = createDispatcher(t, {
    planeSettings: { runtimeConfig: () => ({ projects }) },
    resolvePlaneDispatchTarget: () => ({ bot: { id: 'builder' }, sessionId: 'session-one' }),
  })
  let relationCalls = 0
  globalThis.fetch = async request => {
    const { pathname } = new URL(request)
    if (pathname.endsWith('/states/')) return Response.json({ results: [{ id: 'todo', group: 'unstarted' }] })
    if (pathname.endsWith('/work-items/')) return Response.json({ results: [card(), card({ id: 'card2', identifier: 'DEMO-2' })] })
    assert.ok(pathname.endsWith('/dependencies/'))
    relationCalls++
    return new Response(null, { status: 429, headers: { 'Retry-After': '180' } })
  }
  installPlane(rt)
  await rt.planeDispatcherTick()
  await rt.planeDispatcherTick()
  assert.equal(relationCalls, 1)
  assert.ok(log().ready.every(row => row.reason === 'rate-limited' && row.retryAfterSeconds > 0))
  assert.equal(db.listWorks().length, 0)

  const next = { ...projects[0], tokenName: 'NEW_TEST_CREDENTIAL' }
  projects[0] = next
  rt.secretValue = key => key
  const rateLimitedFetch = globalThis.fetch
  globalThis.fetch = async request => {
    if (!new URL(request).pathname.endsWith('/dependencies/')) return rateLimitedFetch(request)
    projects.pop()
    return Response.json({ blocked_by: [] })
  }
  await rt.planeDispatcherTick()
  assert.ok(log().ready.every(row => row.outcome === 'binding-changed'))
  assert.equal(db.listWorks().length, 0)
})

test('managed checks are bounded and rotate past temporarily blocked higher-priority cards', async t => {
  const project = boundProject('one', 'ONE', 'MOCK_ONLY')
  const { rt, db, log } = createDispatcher(t, {
    planeSettings: { runtimeConfig: () => ({ projects: [project] }) },
    resolvePlaneDispatchTarget: () => ({ bot: { id: 'builder' }, sessionId: 'session-one' }),
  })
  const checked = []
  const candidates = Array.from({ length: 13 }, (_, i) => card({ id: 'candidate-' + i, identifier: 'ONE-' + (i + 1) }))
  globalThis.fetch = async request => {
    const { pathname } = new URL(request)
    if (pathname.endsWith('/states/')) return Response.json({ results: [
      { id: 'todo', group: 'unstarted' }, { id: 'cancelled', group: 'cancelled' },
    ] })
    if (pathname.endsWith('/work-items/')) return Response.json({ results: [
      ...candidates, card({ id: 'blocker', identifier: 'ONE-14', state: 'cancelled' }),
    ] })
    assert.ok(pathname.endsWith('/dependencies/'))
    const id = pathname.split('/').at(-3)
    checked.push(id)
    return Response.json({ blocked_by: id === 'candidate-12' ? [] : [{ id: 'blocker' }] })
  }
  installPlane(rt)
  await rt.planeDispatcherTick()
  assert.equal(checked.length, 12)
  assert.equal(log().ready[0].outcome, 'deps-pending')
  assert.equal(log().ready.at(-1).reason, 'check-deferred')
  assert.equal(db.listWorks().length, 0)

  await rt.planeDispatcherTick()
  assert.equal(checked.length, 24)
  assert.equal(checked[12], 'candidate-12')
  assert.equal(log().ready.at(-1).outcome, 'queued')
  assert.equal(db.listWorks()[0].meta.plane.identifier, 'ONE-13')
})

test('only a fresh successful live project inventory wakes a remembered active preparation', async t => {
  const project = boundProject('one', 'ONE', 'MOCK_ONLY')
  let mode = 'shadow'
  let pollMs = 10_000_000
  let failed = false
  let parent = 'done'
  const wakes = []
  const { rt, db } = createDispatcher(t, {
    planeSettings: { runtimeConfig: () => ({ projects: [project], mode, planePollMs: pollMs }) },
    resolvePlaneBlockerWaitScope: ({ roomId, projectKey }) => roomId === 'room' && projectKey === 'raw-scope' ? project : undefined,
    requestPlaneReviewWake: async request => { wakes.push(request); return { status: 'scheduled' } },
  })
  globalThis.fetch = async request => {
    if (failed) return new Response(null, { status: 503 })
    const { pathname } = new URL(request)
    if (pathname.endsWith('/states/')) return Response.json({ results: [
      { id: 'doing', group: 'started' }, { id: 'done', group: 'completed' },
    ] })
    assert.ok(pathname.endsWith('/work-items/'))
    return Response.json({ results: [card({ state: 'doing' }), card({ id: 'parent', state: parent })] })
  }
  installPlane(rt)
  const wait = { roomId: 'room', projectKey: 'raw-scope', taskId: 'card1', actionKey: 'step', taskRevision: 'r1', evidenceKey: 'e1' }
  rt.rememberPlaneBlockerWait({ ...wait, blockers: ['parent'] })
  await rt.planeDispatcherTick()
  mode = 'live'
  await rt.planeDispatcherTick()
  assert.deepEqual(wakes, [], 'shadow and a live tick using its cached inventory cannot wake')
  pollMs = 0
  failed = true
  await rt.planeDispatcherTick()
  assert.deepEqual(wakes, [], 'a failed inventory cannot wake based on its last success')
  failed = false
  parent = 'doing'
  await rt.planeDispatcherTick()
  assert.deepEqual(wakes, [])
  parent = 'done'
  await rt.planeDispatcherTick()
  await rt.planeDispatcherTick()
  assert.equal(wakes.length, 1)
  const { notBefore, ...actual } = wakes[0]
  assert.deepEqual(actual, wait)
  assert.ok(Number.isSafeInteger(notBefore) && notBefore <= Date.now() + 1_000)
  assert.equal(db.listWorks().length, 0, 'the observer requests a review rather than executing work')
})

test('managed dispatch resolves roles via Plane module membership and re-dispatches cards updated after terminal work', async t => {
  const baseMs = Date.parse('2026-01-01T01:00:00.000Z')
  t.mock.timers.enable({ apis: ['Date'], now: baseMs })
  const project = boundProject('one', 'ONE', 'MOCK_ONLY')
  let cardUpdatedAt = '2026-01-01T00:00:00.000Z'
  const { rt, db, log } = createDispatcher(t, {
    planeSettings: { runtimeConfig: () => ({ projects: [project], planePollMs: 0 }) },
    resolvePlaneDispatchTarget: (_project, candidate) => ({ bot: { id: 'builder', name: candidate.target }, sessionId: 'session-one' }),
  })
  globalThis.fetch = async request => {
    const { pathname } = new URL(request)
    if (pathname.endsWith('/states/')) return Response.json({ results: [{ id: 'todo', group: 'unstarted' }] })
    if (pathname.endsWith('/work-items/')) return Response.json({ results: [
      { id: 'mod-card', identifier: 'ONE-99', name: 'Module-assigned task', state: 'todo', priority: 'high', revision: 1, updated_at: cardUpdatedAt, description_html: '<p>无负责人段落</p>' },
    ] })
    if (pathname.endsWith('/modules/')) return Response.json({ results: [
      { id: 'mod-be', name: 'BE｜平台后端' },
    ] })
    if (pathname.endsWith('/modules/mod-be/module-issues/')) return Response.json({ results: [{ id: 'mod-card' }] })
    if (pathname.endsWith('/dependencies/')) return Response.json({ blocked_by: [] })
    return new Response(null, { status: 404 })
  }
  installPlane(rt)
  await rt.planeDispatcherTick()
  assert.deepEqual(log().ready, [], 'the first tick never waits for the module refresh')
  assert.equal(log().roleViolations[0].reason, 'no-role')
  await new Promise(resolve => setTimeout(resolve, 200))
  await rt.planeDispatcherTick()
  assert.equal(log().ready.length, 1)
  assert.equal(log().ready[0].outcome, 'queued')
  assert.equal(log().roleViolations.length, 0)
  const firstWorkId = log().ready[0].workId
  assert.match(firstWorkId, /^plane-[0-9a-f]{24}-mod-card-r1$/)

  // Unchanged updated_at stays deduplicated even after the work finishes.
  db.settleWork({ workId: firstWorkId, outcome: 'done', force: true, summary: 'completed' })
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'deduplicated')
  assert.equal(db.listWorks().length, 1)

  // Advancing updated_at > 60s past finishedAt dispatches once under -u<sec>, then deduplicates again.
  const settledAt = db.getWork(firstWorkId).finishedAt
  t.mock.timers.tick(130_000)
  cardUpdatedAt = new Date(settledAt + 120_000).toISOString()
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'queued')
  const secondWorkId = log().ready[0].workId
  assert.equal(db.listWorks().length, 2)
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'deduplicated')
  assert.equal(db.listWorks().length, 2)

  // Updating the card while -u<sec> is still running stays deduplicated, and finishing later never re-triggers from that in-flight comment.
  t.mock.timers.tick(60_000)
  cardUpdatedAt = new Date(settledAt + 180_000).toISOString()
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'deduplicated')
  assert.equal(db.listWorks().length, 2)

  t.mock.timers.tick(110_000)
  db.settleWork({ workId: secondWorkId, outcome: 'done', force: true, summary: 'completed u1' })
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'deduplicated')
  assert.equal(db.listWorks().length, 2)

  // Advancing cardUpdatedAt > 60s past secondWork.finishedAt dispatches a 3rd work cleanly.
  const secondSettledAt = db.getWork(secondWorkId).finishedAt
  t.mock.timers.tick(130_000)
  cardUpdatedAt = new Date(secondSettledAt + 120_000).toISOString()
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'queued')
  assert.equal(db.listWorks().length, 3)
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'deduplicated')
  assert.equal(db.listWorks().length, 3)
})

test('a failed module refresh keeps the last roles, backs off, and a role gap is announced once per cooldown', async t => {
  const project = { ...boundProject('one', 'ONE', 'MOCK_ONLY'), followup: { enabled: true, cooldownMinutes: 120, idleMinutes: 10, roomName: 'Room', sender: 'PM' } }
  const posts = []
  const { rt } = createDispatcher(t, {
    planeSettings: { runtimeConfig: () => ({ projects: [project], planePollMs: 0 }) },
    resolvePlaneDispatchTarget: () => ({ bot: { id: 'builder' }, sessionId: 'session-one' }),
  })
  rt.state.rooms = { r1: { id: 'r1', name: 'Room', members: ['pm', 'builder'], admin: 'pm' } }
  rt.findBot = name => (name === 'PM' ? { id: 'pm', name: 'PM' } : undefined)
  rt.postToRoom = async (room, sender, text, extra) => { posts.push({ room: room.id, sender: sender.id, text, extra }); return { seq: posts.length } }
  let moduleCalls = 0
  globalThis.fetch = async request => {
    const { pathname } = new URL(request)
    if (pathname.endsWith('/states/')) return Response.json({ results: [{ id: 'todo', group: 'unstarted' }] })
    if (pathname.endsWith('/work-items/')) return Response.json({ results: [
      { id: 'parent', identifier: 'ONE-1', name: 'Parent', state: 'todo', description_html: '<p>无角色</p>' },
      { id: 'child', identifier: 'ONE-2', name: 'Child', parent: 'parent', state: 'todo', description_html: '<p>负责人：Developer</p>' },
    ] })
    if (pathname.endsWith('/modules/')) { moduleCalls++; return new Response(null, { status: 503 }) }
    if (pathname.endsWith('/dependencies/')) return Response.json({ blocked_by: [] })
    return new Response(null, { status: 404 })
  }
  installPlane(rt)
  await rt.planeDispatcherTick()
  await new Promise(resolve => setTimeout(resolve, 100))
  await rt.planeDispatcherTick()
  await rt.planeDispatcherTick()
  assert.equal(moduleCalls, 1, 'a failed refresh backs off instead of retrying on every tick')
  assert.equal(posts.length, 1, 'the role gap is announced once per cooldown')
  assert.equal(posts[0].extra.quiet, true)
  assert.match(posts[0].text, /ONE-1/)
  assert.doesNotMatch(posts[0].text, /ONE-2/)
  assert.equal(rt.planeDispatcherStatus().projects[0].roleViolations, 1)
})

test('managed assignee routing uses the project roster even when the module feed is unavailable', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 2_000_000_000_000 })
  const project = boundProject('one', 'ONE', 'MOCK_ONLY')
  let rosterReads = 0
  let rosterAvailable = true
  let cardId = 'member-card'
  const { rt, db, log } = createDispatcher(t, {
    planeSettings: { runtimeConfig: () => ({ projects: [project], planePollMs: 0 }) },
    resolvePlaneDispatchTarget: (_project, candidate) => ({ bot: { id: 'builder', name: candidate.target }, sessionId: 'session-one' }),
  })
  globalThis.fetch = async (request, options) => {
    const { pathname } = new URL(request)
    if (pathname.endsWith('/states/')) return Response.json({ results: [{ id: 'todo', group: 'unstarted' }] })
    if (pathname.endsWith('/work-items/')) return Response.json({ results: [
      card({ id: cardId, identifier: 'ONE-10', description_html: '<p>Review report.</p>', assignees: ['user-fe'] }),
    ] })
    if (pathname.endsWith('/modules/')) return new Response(null, { status: 503 })
    if (pathname.endsWith('/project-members/')) {
      assert.strictEqual(pathname, '/api/v1/workspaces/workspace/projects/one/project-members/')
      assert.strictEqual(options.headers['X-API-Key'], 'test-value')
      rosterReads++
      if (!rosterAvailable) return new Response(null, { status: 503 })
      return Response.json([{ id: 'user-fe', display_name: 'FRONTEND' }])
    }
    if (pathname.endsWith('/dependencies/')) return Response.json({ blocked_by: [] })
    return new Response(null, { status: 404 })
  }
  installPlane(rt)
  await rt.planeDispatcherTick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(rosterReads, 1, 'the project roster must not depend on the module service')
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0]?.outcome, 'queued')
  assert.equal(log().roleViolations.length, 0)
  const work = db.getWork(log().ready[0].workId)
  assert.equal(work.sessionId, 'session-one')
  await rt.planeDispatcherTick()
  assert.equal(db.listWorks().length, 1, 'same card revision must not be admitted again')

  rosterAvailable = false
  cardId = 'fresh-card'
  t.mock.timers.tick(305_000)
  await rt.planeDispatcherTick()
  await new Promise(resolve => setImmediate(resolve))
  await rt.planeDispatcherTick()
  assert.equal(rosterReads, 2)
  assert.equal(rt.planeDispatcherStatus().projects[0].memberRolesError, 'unavailable')
  assert.equal(log().roleViolations[0]?.reason, 'no-role')
  assert.equal(db.listWorks().length, 1, 'an expired roster cannot route a new card')
})

test('reassigned Plane card whose previous bot work is terminal or idle dispatches under a bot-scoped work ID and supports -u redispatch', async t => {
  const baseMs = Date.parse('2026-01-01T01:00:00.000Z')
  t.mock.timers.enable({ apis: ['Date'], now: baseMs })
  const project = boundProject('one', 'ONE', 'MOCK_ONLY')
  let cardUpdatedAt = '2026-01-01T00:00:00.000Z'
  let currentBot = { id: 'old-chief', name: 'Chief', sessionId: 'chief-session' }
  const { rt, db, log } = createDispatcher(t, {
    planeSettings: { runtimeConfig: () => ({ projects: [project], planePollMs: 0 }) },
    resolvePlaneDispatchTarget: () => ({ bot: currentBot, sessionId: currentBot.sessionId }),
  })
  globalThis.fetch = async request => {
    const { pathname } = new URL(request)
    if (pathname.endsWith('/states/')) return Response.json({ results: [{ id: 'todo', group: 'unstarted' }] })
    if (pathname.endsWith('/work-items/')) return Response.json({ results: [
      { id: 'reassign-1', identifier: 'ONE-201', name: 'Reassignable card', state: 'todo', priority: 'high', revision: 1, updated_at: cardUpdatedAt, description_html: '<p>负责人: PMO</p>' },
    ] })
    if (pathname.endsWith('/dependencies/')) return Response.json({ blocked_by: [] })
    return new Response(null, { status: 404 })
  }
  installPlane(rt)

  // First dispatch to old-chief under base workId, then settle as done.
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'queued')
  const oldWorkId = log().ready[0].workId
  db.settleWork({ workId: oldWorkId, outcome: 'done', force: true, summary: 'done by chief' })

  // Reassign card to new-pm: must queue cleanly under -b<8hex> without work-conflict.
  currentBot = { id: 'new-pm', name: 'PM', sessionId: 'pm-session' }
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'queued')
  const pmWorkId = log().ready[0].workId
  assert.match(pmWorkId, /^plane-[0-9a-f]{24}-reassign-1-r1-b[0-9a-f]{8}$/)
  assert.equal(db.listWorks().length, 2)

  // Next tick deduplicates on the bot-scoped work ID.
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'deduplicated')
  assert.equal(log().ready[0].workId, pmWorkId)
  assert.equal(db.listWorks().length, 2)

  // Settling new-pm work and advancing updated_at > 60s re-dispatches with -u<sec>.
  db.settleWork({ workId: pmWorkId, outcome: 'done', force: true, summary: 'done by pm' })
  const settledAt = db.getWork(pmWorkId).finishedAt
  t.mock.timers.tick(130_000)
  cardUpdatedAt = new Date(settledAt + 120_000).toISOString()
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'queued')
  assert.match(log().ready[0].workId, /^plane-[0-9a-f]{24}-reassign-1-r1-b[0-9a-f]{8}-u\d+$/)
  assert.equal(db.listWorks().length, 3)

  // Even an orphaned idle base work owned by old-chief allows reassignment to a third bot.
  const [, projectKey] = /^plane-([0-9a-f]{24})-/.exec(oldWorkId)
  const idleWorkId = 'plane-' + projectKey + '-reassign-2-r1'
  db.createWork({
    workId: idleWorkId,
    botId: 'old-chief',
    kind: 'task',
    status: 'idle',
    apiIdempotencyKey: 'plane:' + projectKey + ':reassign-2:1',
    meta: { plane: { cardId: 'reassign-2', revision: 1, projectKey } },
  })
  globalThis.fetch = async request => {
    const { pathname } = new URL(request)
    if (pathname.endsWith('/states/')) return Response.json({ results: [{ id: 'todo', group: 'unstarted' }] })
    if (pathname.endsWith('/work-items/')) return Response.json({ results: [
      { id: 'reassign-2', identifier: 'ONE-202', name: 'Orphaned idle card', state: 'todo', priority: 'high', revision: 1, description_html: '<p>负责人: PMO</p>' },
    ] })
    if (pathname.endsWith('/dependencies/')) return Response.json({ blocked_by: [] })
    return new Response(null, { status: 404 })
  }
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'queued')
  assert.match(log().ready[0].workId, /^plane-[0-9a-f]{24}-reassign-2-r1-b[0-9a-f]{8}$/)
})

test('reassigned Plane card stays work-conflict while previous bot work is actively running', async t => {
  const project = boundProject('one', 'ONE', 'MOCK_ONLY')
  let currentBot = { id: 'old-chief', name: 'Chief', sessionId: 'chief-session' }
  const { rt, db, log } = createDispatcher(t, {
    planeSettings: { runtimeConfig: () => ({ projects: [project], planePollMs: 0 }) },
    resolvePlaneDispatchTarget: () => ({ bot: currentBot, sessionId: currentBot.sessionId }),
    resolveAgent: async sessionId => ({ session: { id: sessionId }, followup: () => {} }),
  })
  globalThis.fetch = async request => {
    const { pathname } = new URL(request)
    if (pathname.endsWith('/states/')) return Response.json({ results: [{ id: 'todo', group: 'unstarted' }] })
    if (pathname.endsWith('/work-items/')) return Response.json({ results: [
      { id: 'busy-reassign', identifier: 'ONE-203', name: 'Active card', state: 'todo', priority: 'high', revision: 1, description_html: '<p>负责人: PMO</p>' },
    ] })
    if (pathname.endsWith('/dependencies/')) return Response.json({ blocked_by: [] })
    return new Response(null, { status: 404 })
  }
  installScheduler(rt)
  installPlane(rt)
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'queued')
  const oldWorkId = log().ready[0].workId
  assert.equal(db.getWork(oldWorkId).status, 'running')

  currentBot = { id: 'new-pm', name: 'PM', sessionId: 'pm-session' }
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'work-conflict')
  assert.equal(db.listWorks().length, 1)
})

test('failed Plane work retries cleanly up to MAX_FAILED_REDISPATCH_ATTEMPTS after cooldown', async t => {
  const baseMs = Date.parse('2026-01-01T02:00:00.000Z')
  t.mock.timers.enable({ apis: ['Date'], now: baseMs })
  const project = boundProject('one', 'ONE', 'MOCK_ONLY')
  const { rt, db, log } = createDispatcher(t, {
    planeSettings: { runtimeConfig: () => ({ projects: [project], planePollMs: 0 }) },
    resolvePlaneDispatchTarget: () => ({ bot: { id: 'builder', name: 'Builder' }, sessionId: 'builder-session' }),
  })
  globalThis.fetch = async request => {
    const { pathname } = new URL(request)
    if (pathname.endsWith('/states/')) return Response.json({ results: [{ id: 'todo', group: 'unstarted' }] })
    if (pathname.endsWith('/work-items/')) return Response.json({ results: [
      { id: 'retry-fail-1', identifier: 'ONE-301', name: 'Transient API 400 card', state: 'todo', priority: 'high', revision: 1, updated_at: '2026-01-01T00:00:00.000Z', description_html: '<p>负责人: Developer</p>' },
    ] })
    if (pathname.endsWith('/dependencies/')) return Response.json({ blocked_by: [] })
    return new Response(null, { status: 404 })
  }
  installPlane(rt)

  // Dispatch attempt 0, then mark failed.
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'queued')
  const baseId = log().ready[0].workId
  db.settleWork({ workId: baseId, outcome: 'failed', force: true, error: { code: 'INVALID_REQUEST', message: '400' } })

  // Before 15m cooldown expires -> stays deduplicated.
  t.mock.timers.tick(5 * 60_000)
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'deduplicated')
  assert.equal(log().ready[0].workId, baseId)

  // After 15m -> retries with -f1.
  t.mock.timers.tick(11 * 60_000)
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'queued')
  const retry1Id = log().ready[0].workId
  assert.equal(retry1Id, `${baseId}-f1`)
  db.settleWork({ workId: retry1Id, outcome: 'failed', force: true, error: { code: 'INVALID_REQUEST', message: '400' } })

  // After another 15m -> retries with -f2.
  t.mock.timers.tick(16 * 60_000)
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'queued')
  const retry2Id = log().ready[0].workId
  assert.equal(retry2Id, `${baseId}-f2`)
  db.settleWork({ workId: retry2Id, outcome: 'failed', force: true, error: { code: 'INVALID_REQUEST', message: '400' } })

  // After cap (2 retries), further cooldown stays deduplicated instead of looping infinitely.
  t.mock.timers.tick(30 * 60_000)
  await rt.planeDispatcherTick()
  assert.equal(log().ready[0].outcome, 'deduplicated')
  assert.equal(log().ready[0].workId, retry2Id)
  assert.equal(db.listWorks().length, 3)
})

test('stalledBlockerNotice escalates deduplicated-done upstream blockers when downstream cards are deps-pending', async t => {
  const baseMs = Date.parse('2026-01-01T04:00:00.000Z')
  t.mock.timers.enable({ apis: ['Date'], now: baseMs })
  const project = { ...boundProject('one', 'ONE', 'MOCK_ONLY'), followup: { enabled: true, cooldownMinutes: 120, idleMinutes: 10 } }
  const chief = { id: 'chief-bot', name: 'Chief' }
  const pm = { id: 'pm-bot', name: '项目经理' }
  const dev = { id: 'builder', name: 'Builder', sessionId: 'builder-session' }
  const posted = []
  const bots = { [chief.id]: chief, [chief.name]: chief, [pm.id]: pm, [pm.name]: pm, [dev.id]: dev, [dev.name]: dev }

  const { rt, db, log } = createDispatcher(t, {
    state: {
      bots,
      mainBotIds: [chief.id],
      rooms: {
        r1: { id: 'r1', name: '研发协作群', admin: pm.id, members: [pm.id, chief.id, dev.id] },
      },
    },
    botOf: id => bots[id],
    findBot: q => bots[q],
    planeRoomProjectId: roomId => (roomId === 'r1' ? 'one' : undefined),
    planeSettings: { runtimeConfig: () => ({ projects: [project], planePollMs: 0 }) },
    resolvePlaneDispatchTarget: (_p, card) => card.target === '项目经理'
      ? { bot: pm, sessionId: 'pm-session' }
      : { bot: dev, sessionId: 'builder-session' },
    postToRoom: async (room, sender, text, options) => {
      posted.push({ roomId: room.id, senderId: sender.id, text, options })
      return { seq: posted.length }
    },
  })
  globalThis.fetch = async request => {
    const { pathname } = new URL(request)
    if (pathname.endsWith('/states/')) return Response.json({ results: [{ id: 'todo', group: 'unstarted' }] })
    if (pathname.endsWith('/work-items/')) return Response.json({ results: [
      { id: 'upstream-1', identifier: 'ONE-400', name: 'Upstream gate', state: 'todo', priority: 'high', revision: 1, updated_at: '2026-01-01T00:00:00.000Z', description_html: '<p>负责人: Developer</p>' },
      { id: 'downstream-1', identifier: 'ONE-401', name: 'Downstream task', state: 'todo', priority: 'medium', revision: 1, updated_at: '2026-01-01T00:00:00.000Z', description_html: '<p>负责人: Developer</p>' },
    ] })
    if (pathname.endsWith('/dependencies/')) {
      return pathname.includes('/downstream-1/')
        ? Response.json({ blocked_by: [{ id: 'upstream-1', project_id: 'one' }] })
        : Response.json({ blocked_by: [] })
    }
    return new Response(null, { status: 404 })
  }
  installPlane(rt)

  // Tick 1 dispatches upstream-1 and records ONE-400 blocking ONE-401.
  await rt.planeDispatcherTick()
  const upWorkId = log().ready.find(r => r.id === 'ONE-400').workId
  assert.equal(posted.length, 0)
  db.settleWork({ workId: upWorkId, outcome: 'done', force: true, summary: 'first pass complete' })

  // Tick 2: ONE-400 is now deduplicated/done yet still unstarted, and ONE-401 is deps-pending -> escalates once to room.admin via Chief.
  await rt.planeDispatcherTick()
  assert.equal(log().stalledBlockerNotice?.outcome, 'posted')
  assert.equal(posted.length, 1)
  assert.equal(posted[0].senderId, chief.id)
  assert.deepEqual(posted[0].options.route.to, [pm.id])
  assert.match(posted[0].text, /ONE-400（阻塞1项｜未改态\(首轮已完成\)｜Developer）/)

  // Tick 3 immediately after -> respects 4h cooldown.
  await rt.planeDispatcherTick()
  assert.equal(log().stalledBlockerNotice?.outcome, 'cooldown')
  assert.equal(posted.length, 1)
})

for (const terminalGroup of ['completed', 'cancelled']) {
  test(`a ${terminalGroup} downstream card cannot cause a new stale blocker notice`, async t => {
    const now = Date.parse('2026-01-01T07:00:00.000Z')
    t.mock.timers.enable({ apis: ['Date'], now })
    const project = {
      ...boundProject('one', 'ONE', 'MOCK_ONLY'),
      followup: { enabled: true, cooldownMinutes: 120, idleMinutes: 24 * 60 },
    }
    const chief = { id: 'chief-bot', name: 'Chief' }
    const pm = { id: 'pm-bot', name: '项目经理' }
    const dev = { id: 'builder', name: 'Builder', sessionId: 'builder-session' }
    const bots = { [chief.id]: chief, [pm.id]: pm, [dev.id]: dev }
    const posted = []
    let downstreamState = 'todo'
    const { rt, log } = createDispatcher(t, {
      state: {
        bots,
        mainBotIds: [chief.id],
        rooms: { r1: { id: 'r1', name: 'fixture', admin: pm.id, members: [pm.id, chief.id, dev.id] } },
      },
      botOf: id => bots[id],
      findBot: q => bots[q],
      planeRoomProjectId: roomId => roomId === 'r1' ? 'one' : undefined,
      planeSettings: { runtimeConfig: () => ({ projects: [project], planePollMs: 0 }) },
      resolvePlaneDispatchTarget: () => ({ bot: dev, sessionId: 'builder-session' }),
      postToRoom: async (_room, sender, text, options) => {
        posted.push({ senderId: sender.id, text, options })
        return { seq: posted.length }
      },
    })
    globalThis.fetch = async request => {
      const { pathname } = new URL(request)
      if (pathname.endsWith('/states/')) return Response.json({ results: [
        { id: 'todo', group: 'unstarted' },
        { id: 'doing', group: 'started' },
        { id: 'terminal', group: terminalGroup },
      ] })
      if (pathname.endsWith('/work-items/')) return Response.json({ results: [
        { id: 'up-1', identifier: 'ONE-501', name: 'Still open', state: 'doing', priority: 'high', revision: 1, updated_at: '2026-01-01T00:00:00.000Z', description_html: '<p>负责人: Developer</p>' },
        { id: 'child-1', identifier: 'ONE-502', name: 'Downstream', state: downstreamState, priority: 'medium', revision: 1, updated_at: '2026-01-01T00:00:00.000Z', description_html: '<p>负责人: Developer</p>' },
      ] })
      if (pathname.endsWith('/dependencies/')) return Response.json({ blocked_by: [{ id: 'up-1', project_id: 'one' }] })
      return new Response(null, { status: 404 })
    }
    installPlane(rt)
    await rt.planeDispatcherTick()
    assert.equal(log().ready.find(x => x.id === 'ONE-502').outcome, 'deps-pending')
    assert.equal(log().stalledBlockerNotice?.outcome, 'posted')
    assert.equal(posted.length, 1)
    assert.match(posted[0].text, /ONE-501/)
    downstreamState = 'terminal'
    t.mock.timers.tick(5 * 60 * 60_000)
    await rt.planeDispatcherTick()
    assert.equal(log().ready.some(x => x.id === 'ONE-502'), false)
    assert.equal(log().stalledBlockerNotice, undefined)
    assert.equal(posted.length, 1)
  })
}
test('cold-room nudge (post-unconfirmed) skips same-tick stalledBlockerNotice and allows it on the next tick', async t => {
  const baseMs = Date.parse('2026-01-01T06:00:00.000Z')
  t.mock.timers.enable({ apis: ['Date'], now: baseMs })
  const project = { ...boundProject('one', 'ONE', 'MOCK_ONLY'), followup: { enabled: true, cooldownMinutes: 120, idleMinutes: 10 } }
  const chief = { id: 'chief-bot', name: 'Chief' }
  const pm = { id: 'pm-bot', name: '项目经理' }
  const dev = { id: 'builder', name: 'Builder', sessionId: 'builder-session' }
  const bots = { [chief.id]: chief, [chief.name]: chief, [pm.id]: pm, [pm.name]: pm, [dev.id]: dev, [dev.name]: dev }
  const posted = []
  let upState = 'todo'
  let allowColdPost = true

  const { rt, db, log } = createDispatcher(t, {
    state: {
      bots,
      mainBotIds: [chief.id],
      rooms: {
        r1: { id: 'r1', name: '研发协作群', admin: pm.id, members: [pm.id, chief.id, dev.id] },
      },
    },
    botOf: id => bots[id],
    findBot: q => bots[q],
    planeRoomProjectId: roomId => (roomId === 'r1' ? 'one' : undefined),
    planeSettings: { runtimeConfig: () => ({ projects: [project], planePollMs: 0 }) },
    resolvePlaneDispatchTarget: (_p, card) => card.target === '项目经理'
      ? { bot: pm, sessionId: 'pm-session' }
      : { bot: dev, sessionId: 'builder-session' },
    postToRoom: async (room, sender, text, options) => {
      posted.push({ senderId: sender.id, text, options })
      if (allowColdPost && text.includes('回一行进展')) return undefined
      return { seq: posted.length }
    },
  })
  globalThis.fetch = async request => {
    const { pathname } = new URL(request)
    if (pathname.endsWith('/states/')) {
      return Response.json({ results: [{ id: 'todo', group: 'unstarted' }, { id: 'doing', group: 'started' }] })
    }
    if (pathname.endsWith('/work-items/')) {
      return Response.json({
        results: [
          { id: 'upstream-1', identifier: 'ONE-500', name: 'Upstream', state: upState, priority: 'high', revision: 1, updated_at: '2026-01-01T00:00:00.000Z', description_html: '<p>负责人: Developer</p>' },
          { id: 'downstream-1', identifier: 'ONE-501', name: 'Downstream', state: 'todo', priority: 'medium', revision: 1, updated_at: '2026-01-01T00:00:00.000Z', description_html: '<p>负责人: Developer</p>' },
        ],
      })
    }
    if (pathname.endsWith('/dependencies/')) {
      return pathname.includes('/downstream-1/')
        ? Response.json({ blocked_by: [{ id: 'upstream-1', project_id: 'one' }] })
        : Response.json({ blocked_by: [] })
    }
    return new Response(null, { status: 404 })
  }
  installPlane(rt)

  // Tick 1 dispatches ONE-500 and records ONE-500 blocking ONE-501.
  await rt.planeDispatcherTick()
  const upWorkId = log().ready.find(r => r.id === 'ONE-500').workId
  db.settleWork({ workId: upWorkId, outcome: 'done', force: true, summary: 'done' })

  // Tick 2: upstream-1 moves to started & is stale -> nudge returns undefined (post-unconfirmed); stalledBlockerNotice must wait.
  upState = 'doing'
  await rt.planeDispatcherTick()
  assert.equal(log().nudgeAttempts[0].outcome, 'post-unconfirmed')
  assert.equal(log().stalledBlockerNotice, undefined)
  assert.equal(posted.length, 1)

  // Tick 3: nudge is in cooldown so no nudge was submitted; now stalledBlockerNotice fires cleanly.
  allowColdPost = false
  await rt.planeDispatcherTick()
  assert.equal(log().stalledBlockerNotice?.outcome, 'posted')
  assert.equal(posted.length, 2)
  assert.match(posted[1].text, /ONE-500（阻塞1项｜started\(停滞6h\)｜Developer）/)
})
