import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { installPlanePatrol } from '../src/host/plane-patrol.js'
import { hasPlaneTiming, verifiedExecutionWake, verifyPlaneDecisionTiming } from '../src/host/plane-patrol-timing.js'
import { openHost } from './inbox-team.js'

const roomId = 'release-room'
const adminSession = 'release-admin'
const chiefSession = 'chief-current'
const projectId = 'release-project'
const taskId = 'stage-task'
const commentId = 'confirmation'
const scopeKey = 'fixture-plane/fixture-workspace/release-project'

async function patrolHost(t, views = {}) {
  const state = {
    version: 1,
    mainBotIds: ['chief'],
    views,
    bots: {
      chief: {
        id: 'chief', sessionId: chiefSession, name: 'Chief', role: 'Lead', instructions: '', createdAt: 1,
        segments: [{ sessionId: 'chief-old', endedAt: 2 }],
      },
      admin: { id: 'admin', sessionId: 'admin-private', name: 'Coordinator', role: 'Project manager', instructions: '', createdAt: 2 },
    },
    rooms: {
      [roomId]: {
        id: roomId, name: 'Release team', named: true, members: ['chief', 'admin'], admin: 'admin',
        mode: 'everyone', sessions: { admin: adminSession },
      },
    },
  }
  const app = openHost(t, state)
  const { rt } = app
  await rt.load()
  if (rt.reportPlaneUserDecisions === undefined) installPlanePatrol(rt)
  const room = rt.roomOf(roomId)
  assert.ok(room)
  assert.equal(rt.chatOf('chief'), chiefSession)
  rt.live.set(adminSession, { turn: 12 })
  rt.hasPlaneBoardAssociation = id => id === roomId
  rt.planeRoomProjectId = id => id === roomId ? projectId : undefined
  rt.planeRoomReviewScope = id => id === roomId ? scopeKey : undefined
  const exec = { agent: { id: adminSession, session: { id: adminSession } }, signal: new AbortController().signal }
  return { ...app, exec, room }
}

function reviewedTask() {
  const now = Date.now()
  return {
    id: taskId,
    identifier: 'REL-12',
    title: 'Stage the verified Windows installer',
    revision: 'revision-one',
    statusGroup: 'started',
    url: 'https://plane.example.test/fixture/projects/release-project/issues/stage-task',
    commentEvidence: {
      source: 'plane',
      projectId,
      workItemId: taskId,
      workItemRevision: 'revision-one',
      readAt: now,
      comments: [{
        id: commentId,
        createdAt: new Date(now - 1000).toISOString(),
        text: 'The stage checklist is verified. Only the user can approve staging after 09:00.',
      }],
    },
  }
}

function decision(over = {}) {
  return {
    task_id: taskId,
    revision: 'revision-one',
    evidence_comment_id: commentId,
    action: 'Approve staging the verified installer',
    reason: 'The signed checklist passed; proceeding still requires user approval.',
    deadline: '2026-12-06',
    condition: 'Only the recorded build hash may be used.',
    ...over,
  }
}

function report(rt, exec, decisions) {
  return rt.reportPlaneUserDecisions(exec, { roomId, decisions })
}

function captureReplies(ctx, rt) {
  const replies = []
  const flushed = []
  ctx.sessions = { flush: async session => flushed.push(session.id) }
  rt.ensureCapabilities = async () => {}
  rt.resolveAgent = async sessionId => ({
    session: { id: sessionId },
    followup: message => replies.push({ sessionId, message }),
  })
  return { replies, flushed }
}

test('the VOINSIGHT-42 pattern advances independent preparation before the cutover window and records its real handoff', async t => {
  const { rt, exec, room } = await patrolHost(t)
  let now = Date.parse('2026-12-07T17:29:00+08:00')
  t.mock.method(Date, 'now', () => now)
  const task = { ...reviewedTask(), identifier: 'VOINSIGHT-42' }
  task.description = '负责人：QA。'
  rt.planeBoardBinding = id => id === roomId ? { id: projectId, roles: { QA: 'Chief' } } : undefined
  const cutover = 'Start the vi42 cutover only after 2026-12-07 18:00 UTC+08:00.'
  const preparation = 'QA can prepare the A-class performance comparison in an isolated workspace.'
  const prepComment = { ...task.commentEvidence.comments[0], id: 'qa-preparation', text: preparation }
  task.commentEvidence.comments[0].text = cutover
  task.commentEvidence.comments.push(prepComment)
  const requests = []
  rt.requestPlaneReviewWake = async request => {
    requests.push(request)
    return { status: 'scheduled' }
  }
  const posts = []
  let admit = false
  rt.postToRoom = async (group, _actor, text, options) => {
    if (!admit) return { notAdmitted: true }
    assert.equal(options.admissionGuard(), true)
    posts.push({ group, text, options })
    return { exchangeId: 'p2-preparation-exchange' }
  }
  let readiness = 'incomplete'
  rt.planeProgressReadiness = async () => ({ status: readiness })
  await rt.beginPlanePatrolCoverage(adminSession, roomId, 'ready-before-window', { items: [{ id: task.id }] }, { requireProgress: true })
  rt.live.get(adminSession).info = { exchangeId: 'ready-before-window' }
  rt.notePlaneReviewEvidence(exec, room, task)
  const step = input => rt.reportPlaneProgress(exec, { roomId, progress: { task_id: task.id, revision: task.revision, ...input } })
  const wait = { state: 'window', step: 'vi42 cutover', evidence_comment_id: commentId, source_clause: cutover, wake_at: '2026-12-07T18:00:00+08:00' }
  assert.equal((await step(wait)).status, 'window-armed')
  assert.equal(requests[0].notBefore, Date.parse(wait.wake_at))
  assert.deepEqual(posts, [])
  assert.equal((await report(rt, exec, [])).status, 'progress-incomplete')

  const ready = { state: 'advance', step: 'Prepare A-class comparison', evidence_comment_id: prepComment.id,
    source_clause: preparation, owner: 'Chief' }
  assert.equal((await step({ ...ready, source_clause: 'prepare the A-class performance comparison' })).status, 'invalid-preparation')
  assert.equal((await step({ ...ready, owner: 'Coordinator' })).status, 'owner-unverified')
  assert.deepEqual(await step(ready), { status: 'prerequisite-unverified', reasonCode: 'incomplete' })
  assert.deepEqual(posts, [])
  assert.equal((await step({ state: 'reviewed', step: 'Check the cutover conditions', evidence_comment_id: commentId,
    source_clause: cutover, reason: 'The operation conditions were verified separately.' })).status, 'reviewed')
  const assertStillPending = async () => {
    const result = await report(rt, exec, [])
    assert.equal(result.status, 'progress-incomplete')
    assert.deepEqual(result.remaining.map(item => item.id), [task.id])
  }
  await assertStillPending()
  readiness = 'ready'
  assert.equal((await step(ready)).status, 'handoff-not-admitted')
  await assertStillPending()
  admit = true
  assert.deepEqual(await step(ready), { status: 'queued', receipt: { roomId, exchangeId: 'p2-preparation-exchange', botId: 'chief' } })
  assert.equal((await step(ready)).status, 'already-queued')
  assert.equal(posts.length, 1)
  assert.equal(posts[0].group, room)
  assert.match(posts[0].text, /VOINSIGHT-42.*[\s\S]*isolated workspace/u)
  assert.match(posts[0].text, /Leave Plane and the live environment untouched/u)
  assert.equal(posts[0].options.route.expectsResult, true)
  assert.equal((await report(rt, exec, [])).status, 'no-decisions')

  now = Date.parse(wait.wake_at)
  assert.equal((await step(wait)).status, 'window-due')
  assert.equal(requests.length, 1)
  assert.equal(posts.length, 1)
})

test('planning and check times cannot arm an execution wake or close a Plane progress review', async t => {
  const { rt, exec, room } = await patrolHost(t)
  const task = reviewedTask()
  const text = 'The cutoff report is reviewed at 2090-12-07 18:00 UTC+08:00. The cutover time is undecided.'
  task.commentEvidence.comments[0].text = text
  rt.requestPlaneReviewWake = async () => assert.fail('A progress check cannot authorize an execution wake')
  await rt.beginPlanePatrolCoverage(adminSession, roomId, 'check-not-window', { items: [{ id: task.id }] }, { requireProgress: true })
  rt.live.get(adminSession).info = { exchangeId: 'check-not-window' }
  rt.notePlaneReviewEvidence(exec, room, task)
  const step = input => rt.reportPlaneProgress(exec, { roomId, progress: {
    task_id: task.id, revision: task.revision, step: 'cutover', evidence_comment_id: commentId, source_clause: text, ...input,
  } })
  assert.equal((await step({ state: 'window', wake_at: '2090-12-07T18:00:00+08:00' })).status, 'unsupported-window')
  const timed = await step({ state: 'reviewed', reason: 'All work waits until 18:00.' })
  assert.equal(timed.status, 'progress-unverified')
  assert.equal(timed.reasonCode, 'review-reason-timed')
  assert.match(timed.instruction, /without dates, times or durations/u)
  assert.match(timed.instruction, /original source clause/u)
  assert.equal((await report(rt, exec, [])).status, 'progress-incomplete')
})

async function reviewedProgressFixture(t, exchangeId) {
  const { rt, exec, room } = await patrolHost(t)
  const task = reviewedTask()
  await rt.beginPlanePatrolCoverage(adminSession, roomId, exchangeId, { items: [{ id: task.id }] }, { requireProgress: true })
  rt.live.get(adminSession).info = { exchangeId }
  rt.notePlaneReviewEvidence(exec, room, task)
  const step = progress => rt.reportPlaneProgress(exec, { roomId, progress: {
    task_id: task.id, revision: task.revision, evidence_comment_id: commentId, source_clause: 'The stage checklist is verified.',
    state: 'reviewed', step: 'Check the stage checklist', reason: 'The recorded checklist was verified.', ...progress,
  } })
  return { step, conclude: () => report(rt, exec, []) }
}

test('a malformed invented progress step does not keep a later verified Plane review pending', async t => {
  const { step, conclude } = await reviewedProgressFixture(t, 'invented-progress-step')
  const invented = await step({ step: 'Invented work', reason: 'Wait until 18:00.' })
  assert.equal(invented.status, 'progress-unverified')
  assert.equal(invented.reasonCode, 'review-reason-timed')
  assert.equal((await conclude()).status, 'progress-incomplete')
  assert.equal((await step()).status, 'reviewed')
  assert.equal((await conclude()).status, 'no-decisions')
})

test('a malformed retry under the same progress step key does not replace a verified Plane review', async t => {
  const { step, conclude } = await reviewedProgressFixture(t, 'malformed-progress-retry')
  assert.equal((await step()).status, 'reviewed')
  for (const [input, reasonCode] of [
    [{ reason: '   ' }, 'review-reason-missing'],
    [{ reason: 'x'.repeat(301) }, 'review-reason-too-long'],
    [{ reason: 'Wait until 18:00.' }, 'review-reason-timed'],
    [{ state: 'unknown' }, 'evidence-unknown'],
    [{ state: 'unrecognized-state' }, 'state-unrecognized'],
  ]) {
    const retry = await step(input)
    assert.equal(retry.status, 'progress-unverified')
    assert.equal(retry.reasonCode, reasonCode)
  }
  assert.equal((await conclude()).status, 'no-decisions')
})

test('reviewed Plane evidence produces one Chief Inbox card and repeated reports reuse it', async t => {
  const { rt, call, exec, room } = await patrolHost(t)
  const requested = decision()
  assert.equal((await report(rt, exec, [])).status, 'unverified')
  assert.deepEqual(rt.inboxView().items, [])

  rt.notePlaneReviewEvidence(exec, room, reviewedTask())
  assert.equal((await report(rt, exec, [])).status, 'no-decisions')
  assert.deepEqual(rt.inboxView().items, [])
  assert.equal((await report(rt, exec, [requested])).status, 'published')
  const view = rt.state.views[chiefSession]
  assert.ok(view)
  assert.equal(rt.planePatrolViewCurrent(chiefSession, view), true)
  assert.equal(rt.planePatrolViewCurrent('chief-old', view), false)
  assert.match(JSON.stringify(view.view), /answer_1/)
  assert.match(JSON.stringify(view.view), /REL-12/)
  assert.equal(rt.state.views[adminSession], undefined)
  assert.equal(rt.state.views[roomId], undefined)

  const expected = { id: 'view:' + view.id, kind: 'view', group: 'decide', botId: 'chief', sessionId: chiefSession }
  const describe = ({ id, kind, group, botId, sessionId, roomId }) => ({
    id, kind, group, botId, sessionId, ...(roomId === undefined ? {} : { roomId }),
  })
  assert.deepEqual(rt.inboxView().items.map(describe), [expected])
  const live = await call('state')
  assert.equal(live.ok, true)
  assert.deepEqual(live.value.inbox.items.map(describe), [expected])

  assert.equal((await report(rt, exec, [requested])).status, 'unchanged')
  assert.equal(rt.state.views[chiefSession].id, view.id)
  assert.deepEqual(rt.inboxView().items.map(describe), [expected])
})

test('board_task reads only the bounded comments requested for the bound card before publishing', async t => {
  const { rt, exec } = await patrolHost(t)
  const board = rt.teamTools.find(tool => tool.name === 'board_task')
  assert.ok(board)
  const item = { id: taskId, identifier: 'REL-12', name: 'Stage the verified installer', state: 'active', project_id: projectId }
  const newest = Date.now()
  const comments = Array.from({ length: 12 }, (_, index) => ({
    id: index === 0 ? commentId : `comment-${index}`, work_item_id: taskId, project_id: projectId,
    created_at: new Date(newest - (index + 1) * 1000).toISOString(),
    comment_html: index === 0 ? '<p>Only the user may approve staging now.</p>' : '<p>Earlier preparation note.</p>',
  }))
  const root = new RegExp(`^/api/v[12]/workspaces/fixture/projects/${projectId}/`)
  const routes = new Map([
    ['states/', { results: [{ id: 'active', name: 'In progress', group: 'started' }], next_page_results: false }],
    ['work-items/', { results: [item], next_page_results: false }],
    [`work-items/${taskId}/`, item],
    [`work-items/${taskId}/dependencies/`, { blocked_by: [] }],
    [`work-items/${taskId}/comments/`, { results: comments, next_page_results: false }],
  ])
  const requests = []
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const route = root.test(url.pathname) ? url.pathname.replace(root, '') : undefined
    requests.push({ method: request.method, route, query: Object.fromEntries(url.searchParams) })
    const match = request.method === 'GET' ? routes.get(route) : undefined
    response.writeHead(match === undefined ? 404 : 200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(match ?? {}))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  rt.planeBoardBinding = id => id === roomId ? {
    id: projectId, name: 'Release project', identifier: 'REL', workspace: 'fixture',
    baseUrl: `http://127.0.0.1:${server.address().port}`, tokenName: 'FIXTURE_PLANE',
  } : undefined
  rt.secretValue = name => name === 'FIXTURE_PLANE' ? 'loopback-only-fixture' : undefined
  const call = async args => JSON.parse(await board.execute({ room_id: roomId, ...args }, exec))

  const ordinary = await call({ action: 'show', task_id: taskId })
  assert.equal(ordinary.commentEvidence, undefined)
  assert.equal(requests.some(request => request.route?.endsWith('/comments/')), false)
  const exchangeId = 'scheduled-comment-review'
  rt.beginPlanePatrolCoverage(adminSession, roomId, exchangeId, {
    open: 1, items: [{ id: taskId, identifier: item.identifier, state: 'started', priority: 'high', due: null }],
  })
  rt.live.get(adminSession).info = { exchangeId }
  const reviewed = await call({ action: 'show', task_id: taskId, include_comments: true })
  assert.equal(reviewed.commentEvidence.source, 'plane')
  assert.equal(reviewed.commentEvidence.projectId, projectId)
  assert.equal(reviewed.commentEvidence.workItemId, taskId)
  assert.equal(reviewed.commentEvidence.workItemRevision, reviewed.revision)
  assert.equal(reviewed.commentEvidence.olderOmitted, true)
  assert.deepEqual(reviewed.commentEvidence.comments.map(row => row.id), comments.slice(0, 10).map(row => row.id))
  assert.equal(reviewed.commentEvidence.comments[0].text, 'Only the user may approve staging now.')
  assert.deepEqual(requests.filter(request => request.route?.endsWith('/comments/')), [{
    method: 'GET', route: `work-items/${taskId}/comments/`, query: { per_page: '25', order_by: '-created_at' },
  }])
  const afterFirstRead = requests.length
  for (let count = 0; count < 2; count++) {
    assert.deepEqual(await call({ action: 'show', task_id: taskId, include_comments: true }), reviewed)
  }
  assert.equal(requests.length, afterFirstRead)

  const published = await call({ action: 'report_user_decisions', decisions: [decision({ revision: reviewed.revision })] })
  assert.equal(published.status, 'published')
  assert.deepEqual(rt.inboxView().items.map(item => [item.ref, item.botId, item.sessionId]), [[published.viewId, 'chief', chiefSession]])
  rt.live.set(adminSession, { turn: 13, info: { exchangeId: 'later-comment-review' } })
  const later = await call({ action: 'show', task_id: taskId, include_comments: true })
  assert.equal(later.patrolCoverage, undefined)
  assert.equal(requests.filter(request => request.route?.endsWith('/comments/')).length, 2)

  const beforeRecovery = requests.length
  await rt.beginPlanePatrolCoverage(adminSession, roomId, 'recover-inventory', undefined)
  rt.live.set(adminSession, { turn: 14, info: { exchangeId: 'recover-inventory' } })
  const recovery = await call({ action: 'list', query: 'no matching cards' })
  assert.deepEqual(recovery.items, [])
  assert.deepEqual(recovery.patrolCoverage, { total: 1, outside: 0, remaining: [{ id: taskId, identifier: item.identifier }] })
  assert.equal(requests.slice(beforeRecovery).filter(request => request.route === 'work-items/').length, 1)
  assert.equal((await report(rt, exec, [])).status, 'incomplete')

  const beforeRateLimit = requests.length
  await rt.beginPlanePatrolCoverage(adminSession, roomId, 'rate-limited-inventory', undefined, { rateLimited: true })
  rt.live.set(adminSession, { turn: 15, info: { exchangeId: 'rate-limited-inventory' } })
  await assert.rejects(call({ action: 'list' }), { code: 'rate-limited' })
  await assert.rejects(call({ action: 'show', task_id: taskId, include_comments: true }), { code: 'rate-limited' })
  assert.equal(requests.length, beforeRateLimit)
  assert.equal((await report(rt, exec, [])).reason, 'rate-limited')
  assert.ok(requests.every(request => request.method === 'GET' && routes.has(request.route)))
})

test('a scheduled review without project inventory cannot mistake a single verified card for a complete decision report', async t => {
  const { rt, exec, room } = await patrolHost(t)
  await rt.beginPlanePatrolCoverage(adminSession, roomId, 'missing-inventory', undefined)
  rt.live.get(adminSession).info = { exchangeId: 'missing-inventory' }
  rt.notePlaneReviewEvidence(exec, room, reviewedTask())
  for (const decisions of [[], [decision()]]) {
    const result = await report(rt, exec, decisions)
    assert.equal(result.status, 'inventory-unavailable')
    assert.equal(result.checked, 1)
  }
  assert.deepEqual(rt.inboxView().items, [])
})

test('turn completion reports coverage only for the admitted patrol exchange', async t => {
  const { ctx, rt, exec, room } = await patrolHost(t)
  const messages = []
  rt.noteFailure = entry => messages.push(entry.text)
  const listener = ctx.listeners.get('session/event').find(fn => fn.name === 'trackPlanePatrolTurn')
  const on = (type, data) => listener({ id: adminSession }, { type, data })
  await rt.beginPlanePatrolCoverage(adminSession, roomId, 'review-without-report', { items: [{ id: taskId }] })
  on('user/message', { source: { kind: 'bot', roomId, exchangeId: 'unrelated' } })
  on('turn/end', { turn: 12 })
  assert.equal(messages.length, 0)
  on('user/message', { source: { kind: 'bot', roomId, exchangeId: 'review-without-report' } })
  on('turn/end', { turn: 12 })
  assert.match(messages.pop(), /review-finished .*report=missing checked=0 remaining=1$/)

  await rt.beginPlanePatrolCoverage(adminSession, roomId, 'review-with-report', { items: [{ id: taskId }] })
  rt.live.set(adminSession, { turn: 13, info: { exchangeId: 'review-with-report' } })
  on('user/message', { source: { kind: 'bot', roomId, exchangeId: 'review-with-report' } })
  rt.notePlaneReviewEvidence(exec, room, reviewedTask())
  assert.equal((await report(rt, exec, [])).status, 'no-decisions')
  on('turn/end', { turn: 13 })
  assert.match(messages.pop(), /review-finished .*report=no-decisions checked=1 remaining=0$/)
  assert.equal(rt.planePatrolRemaining(exec, roomId), undefined)
})

test('a scheduled Plane report leaves an unrelated active Chief view in place', async t => {
  const { rt, exec, room } = await patrolHost(t)
  const active = { id: 'existing-view', title: 'Existing user decision', view: { type: 'text', text: 'Keep this question' }, askedAt: Date.now() }
  rt.state.views[chiefSession] = active
  await rt.save()
  rt.notePlaneReviewEvidence(exec, room, reviewedTask())

  assert.equal((await report(rt, exec, [decision()])).status, 'deferred')
  assert.equal(rt.state.views[chiefSession].id, active.id)
  assert.deepEqual(rt.inboxView().items.map(item => item.id), ['view:existing-view'])
})

test('a Plane decision rejects missing or mismatched evidence and an outdated review turn', async t => {
  const { rt, exec, room } = await patrolHost(t)
  const reject = requested => assert.rejects(async () => report(rt, exec, [requested]))
  await reject(decision())

  rt.notePlaneReviewEvidence(exec, room, reviewedTask())
  await reject(decision({ task_id: 'another-card' }))
  await reject(decision({ revision: 'unreviewed-revision' }))
  await reject(decision({ evidence_comment_id: 'another-comment' }))

  rt.live.get(adminSession).turn++
  await reject(decision())
  assert.deepEqual(rt.inboxView().items, [])
})

test('a Plane decision rejects a changed connection or an unauthorized session', async t => {
  const { rt, exec, room } = await patrolHost(t)
  rt.notePlaneReviewEvidence(exec, room, reviewedTask())
  const privateExec = { ...exec, agent: { id: 'admin-private', session: { id: 'admin-private' } } }
  await assert.rejects(async () => report(rt, privateExec, [decision()]))

  rt.planeRoomReviewScope = id => id === roomId ? 'alternate-plane/fixture-workspace/release-project' : undefined
  await assert.rejects(async () => report(rt, exec, [decision()]))
  assert.deepEqual(rt.inboxView().items, [])
})

test('a scheduled report waits for all known required Plane items even if the proposed item was read repeatedly', async t => {
  const { rt, call, exec, room } = await patrolHost(t)
  const first = reviewedTask()
  const second = reviewedTask()
  second.id = 'rights-task'
  second.identifier = 'REL-13'
  second.commentEvidence.workItemId = second.id
  const exchangeId = 'scheduled-plane-review'
  const included = [first, second].map(task => ({
    id: task.id, identifier: task.identifier, state: 'started', priority: 'high', due: null,
  }))
  rt.beginPlanePatrolCoverage(adminSession, roomId, exchangeId, { open: included.length, items: included })
  rt.live.get(adminSession).info = { exchangeId }

  for (let read = 0; read < 3; read++) rt.notePlaneReviewEvidence(exec, room, first)
  const requested = decision()
  for (const proposed of [[], [requested]]) {
    const incomplete = await report(rt, exec, proposed)
    assert.equal(incomplete.status, 'incomplete')
    assert.deepEqual(incomplete.remaining, [{ id: second.id, identifier: second.identifier }])
  }
  assert.equal(rt.state.views[chiefSession], undefined)
  assert.deepEqual(rt.inboxView().items, [])
  const stillEmpty = await call('state')
  assert.equal(stillEmpty.ok, true)
  assert.deepEqual(stillEmpty.value.inbox.items, [])

  rt.notePlaneReviewEvidence(exec, room, second)
  const published = await report(rt, exec, [requested])
  assert.equal(published.status, 'published')
  assert.deepEqual(rt.state.views[chiefSession].planePatrol.decisions.map(record => record.id), [first.id])
  const live = await call('state')
  assert.equal(live.ok, true)
  assert.deepEqual(live.value.inbox.items.map(item => [item.ref, item.botId, item.sessionId]), [
    [published.viewId, 'chief', chiefSession],
  ])
})

test('a scheduled Plane decision only uses clock times in its cited evidence', async t => {
  const { rt, exec, room } = await patrolHost(t)
  const current = reviewedTask()
  const exchangeId = 'scheduled-dates'
  rt.beginPlanePatrolCoverage(adminSession, roomId, exchangeId, { open: 1, items: [
    { id: current.id, identifier: current.identifier, state: 'started', priority: 'high', due: null },
  ] })
  rt.live.get(adminSession).info = { exchangeId }
  rt.notePlaneReviewEvidence(exec, room, current)
  const invalid = await report(rt, exec, [decision({ action: 'Approve the 09:00–12:00 window', deadline: '22:00' })])
  assert.equal(invalid.status, 'unsupported-time')
  assert.deepEqual(invalid.unsupported, ['12:00', '22:00'])
  assert.deepEqual(rt.inboxView().items, [])
  assert.equal((await report(rt, exec, [decision({ action: 'Approve a window after 09:00' })])).status, 'unsupported-time')
  assert.equal((await report(rt, exec, [decision()])).status, 'published')
})

for (const [name, evidence, verified] of [
  ['a soak execution gate is not a reply deadline', 'May we stage? Start staging only after 08:00.', false],
  ['a separate reply cutoff does not turn the soak gate into a deadline', 'May we stage? Reply by 07:00. Start staging only after 08:00.', false],
  ['an explicit reply cutoff is preserved', 'May we stage? Reply by 08:00. Start staging only after 08:00.', true],
]) {
  test(`scheduled Plane review: ${name}`, async t => {
    const { rt, call, exec, room } = await patrolHost(t)
    const task = reviewedTask()
    task.commentEvidence.comments[0].text = evidence
    const exchangeId = 'scheduled-reply-deadline'
    rt.beginPlanePatrolCoverage(adminSession, roomId, exchangeId, { open: 1, items: [
      { id: task.id, identifier: task.identifier, state: 'started', priority: 'high', due: null },
    ] })
    rt.live.get(adminSession).info = { exchangeId }
    rt.notePlaneReviewEvidence(exec, room, task)

    const sourceClause = 'Start staging only after 08:00.'
    const requested = decision({ deadline: '08:00', timing: [{ kind: 'execution_not_before', source_clause: sourceClause }] })
    const published = await report(rt, exec, [requested])
    assert.equal(published.status, 'published')
    assert.equal(rt.state.views[chiefSession].planePatrol.decisions[0].deadline ?? '', verified ? '08:00' : '')
    const live = await call('state')
    assert.equal(live.ok, true)
    assert.deepEqual(live.value.inbox.items.map(item => item.ref), [published.viewId])
    const description = live.value.views[chiefSession].view.children.find(child => child.type === 'text').text
    assert.ok(description.includes(requested.action))
    assert.ok(description.includes('Earliest execution (Plane source)  Start staging only after 08:00'))
    if (verified) assert.match(description, /Reply by\s+08:00/)
    else assert.doesNotMatch(description, /Reply by/)
  })
}

test('a persisted Plane patrol v1 card hides unverified timing and keeps its original reply action', async t => {
  const task = reviewedTask()
  const { action, reason, condition } = decision({ condition: 'Execute only after the soak ends at 08:00.' })
  const deadline = '08:00'
  const viewId = 'existing-plane-patrol-view'
  const actionId = 'plane_decisions'
  const form = { type: 'form', id: actionId, submitLabel: 'Send to Main Bot', fields: [
    { id: 'answer_1', label: task.identifier, placeholder: 'Your decision or next step' },
  ] }
  const scope = createHash('sha256').update(JSON.stringify(scopeKey)).digest('hex')
  const record = { key: 'existing-plane-decision', id: task.id, identifier: task.identifier, url: task.url, action, reason, deadline, condition }
  const original = { id: viewId, askedAt: Date.now(), title: 'Release team · Decisions for you',
    view: { type: 'stack', children: [
      { type: 'text', text: `${task.identifier} — ${action}\n${reason}\nReply by  ${deadline}\nBefore execution  ${condition}` },
      { type: 'sources', items: [{ label: task.identifier, url: task.url }] },
      form,
    ] },
    planePatrol: { version: 1, roomId, scope, mainId: 'chief', decisions: [record] },
  }
  const { ctx, rt, call, room } = await patrolHost(t, { [chiefSession]: original })
  const { replies } = captureReplies(ctx, rt)
  assert.match(rt.state.views[chiefSession].view.children[0].text, /Reply by\s+08:00/)

  const live = await call('state')
  assert.equal(live.ok, true)
  assert.deepEqual(live.value.inbox.items.map(item => item.ref), [viewId])
  const display = live.value.views[chiefSession]
  assert.equal(display.id, viewId)
  const description = display.view.children.find(child => child.type === 'text').text
  assert.ok(description.includes(action))
  assert.doesNotMatch(description, /Reply by|Before execution|08:00/)
  const replyForm = display.view.children.find(child => child.type === 'form')
  assert.equal(replyForm.id, actionId)
  assert.deepEqual(replyForm.fields.map(field => field.id), ['answer_1'])

  const reply = await call('view-reply', { sessionId: chiefSession, viewId, action: actionId,
    values: { fields: { answer_1: 'Proceed once the soak completes.' } },
  })
  assert.equal(reply.ok, true, JSON.stringify(reply.error))
  assert.deepEqual(replies.map(entry => entry.sessionId), [chiefSession])
  assert.deepEqual(room.planePatrolReceipts, [record.key])
  assert.deepEqual(rt.inboxView().items, [])
})

test('scheduled Plane coverage stays with the admitted group session and exchange', async t => {
  const { rt, exec, room } = await patrolHost(t)
  const first = reviewedTask()
  const exchangeId = 'scheduled-plane-review'
  rt.beginPlanePatrolCoverage(adminSession, roomId, exchangeId, {
    open: 2,
    items: [
      { id: first.id, identifier: first.identifier, state: 'started', priority: 'high', due: null },
      { id: 'rights-task', identifier: 'REL-13', state: 'started', priority: 'high', due: null },
    ],
  })
  rt.live.get(adminSession).info = { exchangeId }
  rt.notePlaneReviewEvidence(exec, room, first)
  assert.equal((await report(rt, exec, [decision()])).status, 'incomplete')

  const privateExec = { ...exec, agent: { id: chiefSession, session: { id: chiefSession } } }
  rt.live.set(chiefSession, { turn: 1, info: { exchangeId } })
  rt.notePlaneReviewEvidence(privateExec, room, first)
  assert.equal((await report(rt, privateExec, [])).status, 'no-decisions')

  rt.live.set(adminSession, { turn: 13, info: { exchangeId: 'later-group-message' } })
  rt.notePlaneReviewEvidence(exec, room, first)
  assert.equal((await report(rt, exec, [decision()])).status, 'published')
  assert.equal(rt.inboxView().items.length, 1)
})

test('a scheduled review cannot move an execution gate to a different date with the same clock time', async t => {
  const { rt, exec, room } = await patrolHost(t)
  const task = reviewedTask()
  task.commentEvidence.comments[0].text = '采样结束是2026年12月5日23:23。后续检查安排在2026年12月6日08:00。'
  const exchangeId = 'dated-execution-gate'
  await rt.beginPlanePatrolCoverage(adminSession, roomId, exchangeId, { items: [{ id: task.id }] })
  rt.live.get(adminSession).info = { exchangeId }
  rt.notePlaneReviewEvidence(exec, room, task)

  const wrong = await report(rt, exec, [decision({ deadline: '', condition: '只可在 2026-12-06 23:23 之后执行。' })])
  assert.equal(wrong.status, 'unsupported-time')
  assert.deepEqual(wrong.unsupported, ['2026-12-06 23:23'])
  assert.equal(rt.inboxView().items.length, 0)

  const correct = await report(rt, exec, [decision({ deadline: '', condition: '只可在 2026-12-05 23:23 之后执行。' })])
  assert.equal(correct.status, 'unsupported-time')
  assert.deepEqual(correct.unsupported, ['condition'])
  const observation = await report(rt, exec, [decision({ deadline: '', timing: [
    { kind: 'observation', source_clause: '采样结束是2026年12月5日23:23。' },
  ] })])
  assert.equal(observation.status, 'published')
  assert.equal(rt.inboxView().items.length, 1)
})


test('scheduled and private Chief reports preserve a sourced operation, direction and purpose', async t => {
  const { rt, exec, room } = await patrolHost(t)
  const observation = 'The phase B status check is scheduled for 2026-12-07 17:30 UTC+08:00'
  const lower = 'Start the phase B cutover only after 2026-12-08 17:30 UTC+08:00 with user approval'
  const reply = 'Reply by 2026-12-08 16:00 UTC+08:00'
  const task = reviewedTask()
  task.commentEvidence.comments[0].text = [observation, lower, reply].join('. ') + '.'
  const exchangeId = 'scheduled-scoped-execution'
  await rt.beginPlanePatrolCoverage(adminSession, roomId, exchangeId, { items: [{ id: task.id }] })
  rt.live.get(adminSession).info = { exchangeId }
  const privateChief = { agent: { id: chiefSession, session: { id: chiefSession } }, signal: exec.signal }
  rt.live.set(chiefSession, { turn: 13 })
  for (const current of [exec, privateChief]) {
    rt.notePlaneReviewEvidence(current, room, task)
    for (const rejected of [
      { condition: 'Start the phase B cutover only after 2026-12-07 17:30 UTC+08:00.' },
      { condition: 'Start the phase B cutover no later than 2026-12-08 17:30 UTC+08:00.' },
      { condition: 'Start the entire release only after 2026-12-08 17:30 UTC+08:00.' },
      { reason: 'Execution is forbidden until 2026-12-12 23:57.' },
      { action: 'Approve cutover at 2026-12-12 23:57.' },
      { timing: [{ kind: 'execution_not_before', source_clause: observation }] },
      { timing: [{ kind: 'execution_not_after', source_clause: lower }] },
      { timing: [{ kind: 'reply_by', source_clause: lower }] },
      { timing: [{ kind: 'execution_not_before', source_clause: lower.replace('phase B', 'whole release') }] },
    ]) {
      assert.equal((await report(rt, current, [decision({ deadline: '', ...rejected })])).status, 'unsupported-time')
      assert.deepEqual(rt.inboxView().items, [])
    }
  }
  const typed = [
    { kind: 'observation', source_clause: observation },
    { kind: 'execution_not_before', source_clause: lower },
    { kind: 'reply_by', source_clause: reply },
  ]
  const published = await report(rt, privateChief, [decision({ deadline: '2026-12-08 16:00 UTC', timing: typed })])
  assert.equal(published.status, 'published')
  const view = rt.state.views[chiefSession]
  assert.deepEqual(view.planePatrol.decisions[0].timing, typed)
  assert.equal(view.planePatrol.decisions[0].deadline, '')
  assert.match(view.view.children[0].text, /Observation or recheck \(Plane source\).*phase B status check/)
  assert.match(view.view.children[0].text, /Earliest execution \(Plane source\).*phase B cutover.*with user approval/)
  assert.match(view.view.children[0].text, /Reply by \(Plane source\).*UTC\+08:00/)
  assert.equal((await report(rt, exec, [decision({ deadline: '', timing: [...typed].reverse() })])).status, 'unchanged')
})

test('an execution wake requires a sourced absolute lower bound with an explicit timezone', () => {
  const expected = '2026-12-08T09:30:00.000Z'
  const lower = 'Start the phase B cutover only after 2026-12-08 17:30 UTC+08:00 with user approval'
  const chinese = '只能在北京时间 2026年12月8日17:30之后执行 P2② 切换'
  const status = 'The phase B status check is scheduled for 2026-12-08 17:30 UTC+08:00'
  const upper = 'The phase B cutover must start no later than 2026-12-08 17:30 UTC+08:00'
  const reply = 'Reply by 2026-12-08 17:30 UTC+08:00'
  const ambiguous = lower.replace(' UTC+08:00', '')
  const badCalendar = lower.replace('12-08', '02-31')
  const unrelated = 'Start the phase B cutover only after user approval, the nightly support shift begins at 2026-12-08 17:30 UTC+08:00'
  const ambiguousClock = 'Start the phase B cutover only after 2026-12-08 UTC 09:30 PM'
  const conflictingZone = '只能在北京时间 2026年12月8日17:30 UTC 之后执行 P2② 切换'
  assert.equal(verifiedExecutionWake(lower, lower, expected), expected)
  assert.equal(verifiedExecutionWake(lower, lower, '2026-12-08T17:30:00+08:00'), expected)
  assert.equal(verifiedExecutionWake(chinese, chinese, expected), expected)
  const utc = 'Start the phase B cutover only after 2026-12-08 09:30 UTC with user approval'
  assert.equal(verifiedExecutionWake(utc, utc, expected), expected)
  for (const clause of [status, upper, reply, ambiguous, badCalendar, unrelated, ambiguousClock, conflictingZone]) {
    assert.equal(verifiedExecutionWake(clause, clause, expected), undefined, clause)
  }
  assert.equal(verifiedExecutionWake(lower, lower, '2026-12-08T17:30:00Z'), undefined)
  assert.equal(verifiedExecutionWake(lower, lower, '2026-12-08T09:30:00-00:00'), undefined)
  assert.equal(verifiedExecutionWake(lower, lower.replace('phase B', 'full release'), expected), undefined)
})

test('a pending legacy timing error can be corrected without reopening its settled receipt', async t => {
  const { ctx, rt, call, exec, room } = await patrolHost(t)
  const task = reviewedTask()
  task.commentEvidence.comments[0].text = 'The phase B status check is scheduled for 2026-12-07 17:30.'
  rt.notePlaneReviewEvidence(exec, room, task)
  const valid = decision({ deadline: '' })
  assert.equal((await report(rt, exec, [valid])).status, 'published')
  const original = rt.state.views[chiefSession]
  const record = original.planePatrol.decisions[0]
  const { key } = record
  delete record.timingVersion
  record.condition = 'Execute only after 2026-12-07 17:30.'
  original.view.children[0].text += '\nBefore execution  ' + record.condition

  assert.doesNotMatch(rt.planePatrolDisplayCard(original).view.children[0].text, /17:30/)
  const corrected = await report(rt, exec, [valid])
  assert.equal(corrected.status, 'published')
  assert.notEqual(corrected.viewId, original.id)
  const current = rt.state.views[chiefSession]
  assert.equal(current.planePatrol.decisions[0].key, key)
  assert.equal(current.askedAt, original.askedAt)
  assert.doesNotMatch(current.view.children[0].text, /17:30/)
  assert.equal((await report(rt, exec, [valid])).status, 'unchanged')

  captureReplies(ctx, rt)
  assert.equal((await call('view-reply', { sessionId: chiefSession, viewId: current.id, action: 'plane_decisions',
    values: { fields: { answer_1: 'User response recorded.' } },
  })).ok, true)
  assert.deepEqual(room.planePatrolReceipts, [key])
  assert.equal((await report(rt, exec, [valid])).status, 'unchanged')
  assert.deepEqual(rt.inboxView().items, [])
})

test('only a recorded answer settles a Plane decision and the reply reaches the Chief session', async t => {
  const { ctx, rt, call, exec, room } = await patrolHost(t)
  const asked = decision()
  rt.notePlaneReviewEvidence(exec, room, reviewedTask())
  assert.equal((await report(rt, exec, [asked])).status, 'published')
  const pending = rt.state.views[chiefSession]
  const { replies, flushed } = captureReplies(ctx, rt)

  rt.recordPlanePatrolAnswer(pending, { fields: { answer_1: '  ' } })
  assert.deepEqual(room.planePatrolReceipts ?? [], [])
  assert.deepEqual(rt.inboxView().items.map(item => item.ref), [pending.id])

  const submit = {
    sessionId: chiefSession, viewId: pending.id, action: 'plane_decisions',
    values: { fields: { answer_1: 'Proceed after the hash is verified.' } },
  }
  const blank = await call('view-reply', { ...submit, values: { fields: { answer_1: '  ' } } })
  assert.equal(blank.ok, false)
  assert.deepEqual(replies, [])
  assert.deepEqual(rt.inboxView().items.map(item => item.ref), [pending.id])

  const response = await call('view-reply', submit)
  assert.equal(response.ok, true, JSON.stringify(response.error))
  assert.deepEqual(flushed, [chiefSession])
  assert.deepEqual(replies.map(reply => reply.sessionId), [chiefSession])
  assert.match(JSON.stringify(replies[0].message.content), /Proceed after the hash is verified\./)
  assert.equal(room.planePatrolReceipts.length, 1)
  assert.deepEqual(rt.inboxView().items, [])
  assert.equal((await call('view-reply', submit)).ok, false)
  assert.equal((await report(rt, exec, [asked])).status, 'unchanged')
  assert.equal(replies.length, 1)
  assert.deepEqual(rt.inboxView().items, [])
})

test('a delayed dismiss without the current Plane Inbox card ID leaves the newer card open', async t => {
  const { rt, call, exec, room } = await patrolHost(t)
  const initial = reviewedTask()
  rt.notePlaneReviewEvidence(exec, room, initial)
  const previous = await report(rt, exec, [decision()])
  assert.equal(previous.status, 'published')
  const newer = reviewedTask()
  newer.commentEvidence.comments[0].id = 'new-confirmation'
  rt.notePlaneReviewEvidence(exec, room, newer)
  const current = await report(rt, exec, [decision({ evidence_comment_id: 'new-confirmation' })])
  assert.equal(current.status, 'published')
  assert.notEqual(current.viewId, previous.viewId)

  for (const request of [{ sessionId: chiefSession }, { sessionId: chiefSession, viewId: previous.viewId }]) {
    await call('dismiss-view', request)
    assert.deepEqual(rt.inboxView().items.map(item => item.ref), [current.viewId])
    assert.deepEqual(room.planePatrolReceipts ?? [], [])
  }
  assert.equal((await call('dismiss-view', { sessionId: chiefSession, viewId: current.viewId })).ok, true)
  assert.deepEqual(rt.inboxView().items, [])
  assert.equal(room.planePatrolReceipts.length, 1)
})

test('answering one Plane decision keeps the unanswered decision visible and actionable in Chief Inbox', async t => {
  const { ctx, rt, call, exec, room } = await patrolHost(t)
  const other = reviewedTask()
  other.id = 'rights-task'
  other.identifier = 'REL-13'
  other.commentEvidence.workItemId = other.id
  rt.notePlaneReviewEvidence(exec, room, reviewedTask())
  rt.notePlaneReviewEvidence(exec, room, other)
  const requested = [decision(), decision({ task_id: other.id, action: 'Confirm the rollout permissions' })]
  const initial = await report(rt, exec, requested)
  assert.equal(initial.status, 'published')
  const { replies } = captureReplies(ctx, rt)

  const submit = (viewId, answer, field = 'answer_1') => call('view-reply', {
    sessionId: chiefSession, viewId, action: 'plane_decisions', values: { fields: { [field]: answer } },
  })
  assert.equal((await submit(initial.viewId, 'The package hash is approved.')).ok, true)
  assert.equal(room.planePatrolReceipts.length, 1)
  const live = await call('state')
  assert.equal(live.ok, true)
  const remaining = rt.state.views[chiefSession]
  assert.ok(remaining, 'an unanswered decision stays in the Inbox')
  assert.notEqual(remaining.id, initial.viewId)
  assert.deepEqual(live.value.inbox.items.map(item => [item.ref, item.botId, item.sessionId]), [[remaining.id, 'chief', chiefSession]])
  const form = remaining.view.children.find(node => node.type === 'form')
  assert.deepEqual(form.fields.map(field => field.label), ['REL-13'])
  assert.equal((await submit(initial.viewId, 'A stale reply')).ok, false)
  assert.equal((await submit(remaining.id, 'The rollout permissions are confirmed.', form.fields[0].id)).ok, true)
  assert.equal(room.planePatrolReceipts.length, 2)
  assert.deepEqual(replies.map(reply => reply.sessionId), [chiefSession, chiefSession])
  assert.deepEqual(rt.inboxView().items, [])
  assert.equal((await report(rt, exec, requested)).status, 'unchanged')
})

for (const completionSource of ['project inventory', 'a fresh terminal work item read']) {
  test(`Plane patrol reconciles only the completed item after ${completionSource}`, async t => {
    const { ctx, rt, call, exec, room } = await patrolHost(t)
    const completed = reviewedTask()
    const other = reviewedTask()
    other.id = 'rights-task'
    other.identifier = 'REL-13'
    other.commentEvidence.workItemId = other.id
    rt.notePlaneReviewEvidence(exec, room, completed)
    rt.notePlaneReviewEvidence(exec, room, other)
    const initial = await report(rt, exec, [decision(), decision({ task_id: other.id, action: 'Confirm rollout permissions' })])
    assert.equal(initial.status, 'published')

    const exchangeId = 'scheduled-terminal-review'
    rt.live.set(adminSession, { turn: 13, info: { exchangeId } })
    const snapshot = { open: 1, items: [
      { id: other.id, identifier: other.identifier, state: 'started', priority: 'high', due: null },
    ], inventory: { projectItemIds: new Set([completed.id, other.id]), terminalWorkItemIds: new Set() } }
    await rt.beginPlanePatrolCoverage(adminSession, roomId, exchangeId, snapshot)
    assert.equal(rt.state.views[chiefSession].id, initial.viewId, 'absence from the current work list does not prove completion')

    if (completionSource === 'project inventory') {
      snapshot.inventory.terminalWorkItemIds.add(completed.id)
      await rt.beginPlanePatrolCoverage(adminSession, roomId, exchangeId, snapshot)
    } else {
      completed.statusGroup = 'completed'
      completed.revision = 'completed-revision'
      completed.commentEvidence.workItemRevision = completed.revision
      rt.notePlaneReviewEvidence(exec, room, completed)
      assert.equal((await report(rt, exec, [])).status, 'incomplete')
      assert.equal(rt.state.views[chiefSession].id, initial.viewId)
      rt.notePlaneReviewEvidence(exec, room, other)
      assert.equal((await report(rt, exec, [])).status, 'no-decisions')
    }

    const live = await call('state')
    assert.equal(live.ok, true)
    const remaining = live.value.views[chiefSession]
    assert.notEqual(remaining.id, initial.viewId)
    assert.deepEqual(live.value.inbox.items.map(item => item.ref), [remaining.id])
    const form = remaining.view.children.find(child => child.type === 'form')
    assert.deepEqual(form.fields.map(field => field.label), [other.identifier])
    assert.deepEqual(room.planePatrolReceipts ?? [], [])

    const { replies } = captureReplies(ctx, rt)
    const submit = viewId => call('view-reply', { sessionId: chiefSession, viewId, action: form.id,
      values: { fields: { answer_1: 'Rollout permissions confirmed.' } },
    })
    await call('dismiss-view', { sessionId: chiefSession, viewId: initial.viewId })
    assert.equal((await submit(initial.viewId)).ok, false)
    assert.deepEqual(replies, [])
    assert.deepEqual(rt.inboxView().items.map(item => item.ref), [remaining.id])
    assert.equal((await submit(remaining.id)).ok, true)
    assert.deepEqual(replies.map(reply => reply.sessionId), [chiefSession])
    assert.deepEqual(rt.inboxView().items, [])
  })
}

test('Plane patrol preserves a decision through timestamp-only comment edits and alerts after a content change', async t => {
  const { ctx, rt, call, exec, room } = await patrolHost(t)
  const original = reviewedTask()
  rt.notePlaneReviewEvidence(exec, room, original)
  const initial = await report(rt, exec, [decision()])
  assert.equal(initial.status, 'published')
  const current = structuredClone(original)
  const comment = current.commentEvidence.comments[0]
  comment.updatedAt = new Date(Date.parse(comment.createdAt) + 200).toISOString()
  comment.text = '  ' + comment.text.replace('verified. Only', 'verified.\nOnly') + '  '
  rt.live.set(adminSession, { turn: 13 })
  rt.notePlaneReviewEvidence(exec, room, current)
  const duplicate = await report(rt, exec, [decision()])
  assert.equal(duplicate.status, 'unchanged')
  assert.equal(duplicate.viewId, initial.viewId)

  captureReplies(ctx, rt)
  assert.equal((await call('view-reply', { sessionId: chiefSession, viewId: initial.viewId, action: 'plane_decisions',
    values: { fields: { answer_1: 'Approval recorded.' } },
  })).ok, true)
  assert.equal((await report(rt, exec, [decision()])).status, 'unchanged')
  assert.deepEqual(rt.inboxView().items, [])

  comment.text = 'The staging checklist now requires a second approval due to a changed release artifact.'
  comment.updatedAt = new Date(Date.parse(comment.updatedAt) + 200).toISOString()
  rt.live.set(adminSession, { turn: 14 })
  rt.notePlaneReviewEvidence(exec, room, current)
  const changed = await report(rt, exec, [decision({ action: 'Approve staging the replacement artifact' })])
  assert.equal(changed.status, 'published')
  assert.notEqual(changed.viewId, initial.viewId)
  assert.deepEqual(rt.inboxView().items.map(item => item.ref), [changed.viewId])
})

test('hasPlaneTiming ignores hyphenated/underscore gate IDs like DX-OPS-G1-24H while matching real durations', () => {
  assert.equal(hasPlaneTiming('门禁 DX-OPS-G1-24H 待确认'), false)
  assert.equal(hasPlaneTiming('G1_24H 和 SLA-30M 均未开启'), false)
  assert.equal(hasPlaneTiming('等待 24h 后再试'), true)
  assert.equal(hasPlaneTiming('24h soak'), true)
  assert.equal(hasPlaneTiming('3pm'), true)
  assert.deepEqual(
    verifyPlaneDecisionTiming(
      { action: '批准', reason: '门禁 DX-OPS-G1-24H 尚未满足' },
      '门禁 DX-OPS-G1-24H 尚未满足',
    ).unsupported,
    [],
  )
})
