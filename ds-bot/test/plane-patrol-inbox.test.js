import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { installPlanePatrol } from '../src/host/plane-patrol.js'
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
  assert.equal((await report(rt, exec, [decision({ action: 'Approve a window after 09:00' })])).status, 'published')
})

for (const [name, evidence, verified] of [
  ['a soak execution gate is not a reply deadline', 'May we stage? Keep the soak running until 08:00 before execution.', false],
  ['a separate reply cutoff does not turn the soak gate into a deadline', 'May we stage? Reply by 07:00. Keep the soak running until 08:00 before execution.', false],
  ['an explicit reply cutoff is preserved', 'May we stage? Reply by 08:00. Keep the soak running until 08:00 before execution.', true],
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

    const requested = decision({ deadline: '08:00', condition: 'Execute only after the soak ends at 08:00.' })
    const published = await report(rt, exec, [requested])
    assert.equal(published.status, 'published')
    assert.equal(rt.state.views[chiefSession].planePatrol.decisions[0].deadline ?? '', verified ? '08:00' : '')
    const live = await call('state')
    assert.equal(live.ok, true)
    assert.deepEqual(live.value.inbox.items.map(item => item.ref), [published.viewId])
    const description = live.value.views[chiefSession].view.children.find(child => child.type === 'text').text
    assert.ok(description.includes(requested.action))
    assert.ok(description.includes(`Before execution  ${requested.condition}`))
    if (verified) assert.match(description, /Reply by\s+08:00/)
    else assert.doesNotMatch(description, /Reply by/)
  })
}

test('a persisted Plane patrol v1 card hides an unverified deadline and keeps its original reply action', async t => {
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
  assert.ok(description.includes(`Before execution  ${condition}`))
  assert.doesNotMatch(description, /Reply by/)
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
  assert.equal(correct.status, 'published')
  assert.equal(rt.inboxView().items.length, 1)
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
