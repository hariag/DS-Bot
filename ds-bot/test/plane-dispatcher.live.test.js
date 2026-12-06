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
    requests.push({ projectId, endpoint, paged })
    if (projectId === 'two' && unavailable) return { ok: false, status: 503 }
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
