import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { openTaskStore } from '../../src/host/task-store.mjs'
import { describePrivateTempAcl, privateTempDir } from '../private-temp.mjs'
import { stoppedBeforeSuccess } from '../process-stop.mjs'

const hex = 'a'.repeat(40)
const opts = { assertWriteLock() {}, authorize() { return true }, verifyRegistration() { return true }, verifyEvidence() { return true }, verifyReceipt() { return true }, verifyInvalidation() { return true }, verifyAttachment() { return true }, verifyAdmission() { return true } }
function managedTempDir(t, prefix) {
  const dir = privateTempDir(join(tmpdir(), prefix)), stores = []
  t.after(() => {
    const closeErrors = []
    for (const store of stores.reverse()) { try { store.close() } catch (error) { closeErrors.push(error.message) } }
    try { rmSync(dir, { recursive:true, force:true }) }
    catch (error) { error.message += `\n${describePrivateTempAcl(dir)}\nclose errors: ${closeErrors.join(' | ') || 'none'}`; throw error }
  })
  return { dir, trackStore:store => { stores.push(store); return store } }
}
function fixture(t, options = opts) {
  const { dir, trackStore } = managedTempDir(t, 'dsbot-task-test-')
  const path = join(dir, 'store.sqlite')
  const store = trackStore(openTaskStore(path, options))
  return { path, store, trackStore }
}
const task = (id, dependencies = []) => ({ id, title: `task ${id}`, scope: 'personal:user', owner: 'owner', reviewer: 'reviewer', acceptance: 'independent acceptance', dependencies })
const create = (s, id, deps = []) => s.create({ operationId: `create-${id}`, actor: 'user', task: task(id, deps) })
const command = (s, id, type, actor, value, op = `${type}-${id}`) => s.command({ operationId: op, taskId: id, expectedRevision: s.get(id).revision, actor, type, ...(value !== undefined ? { value } : {}) })
const register = (s, id) => command(s, id, 'register', 'user', { kind: 'personal', reference: 'owner approval' })
const evidence = { kind: 'git', evidence: 'artifact', targetCommit: hex, targetBlob: hex, acceptanceBlob: hex, environment: 'test' }

const recoveryTeam = () => ({
  bots: { owner:{}, reviewer:{} },
  rooms: { removed:{ name:'Old group', members:['owner','reviewer'] }, keep:{ name:'Current group', members:['owner','reviewer'] }, other:{ members:['owner'] } },
})
const oldRoomCard = (store, id, fields = {}) => store.create({
  operationId:`create-${id}`, actor:'user', task:{ ...task(id), scope:'room:removed', ...fields },
})

test('release memberships use the supplied snapshot and board action batches omit closed receipts', t => {
  const { store } = fixture(t)
  const scope = 'personal:user'
  for (const [id, releaseScope] of [['r1', scope], ['r2', scope], ['outside', 'room:other']]) {
    store.createRelease({ operationId:`release-${id}`, actor:'user', release:{ id, scope:releaseScope, name:id, version:'1' } })
  }
  for (const [id, releaseId, releasePosition] of [['a','r1','b'], ['b','r1','a'], ['c','r2','a']]) {
    create(store, id)
    command(store, id, 'release-assign', 'user', { releaseId, releasePosition })
    register(store, id)
  }
  const tasks = store.list()
  command(store, 'a', 'cancel', 'user')

  const releases = store.listReleases(scope, { tasks })
  assert.deepEqual(releases.map(({id, items}) => [id, items.map(task => task.id)]), [['r1',['b','a']], ['r2',['c']]])
  assert.equal(releases[0].items[1].status, tasks.find(task => task.id === 'a').status)
  assert.equal(store.listReleases(scope)[0].items[1].status, 'cancelled')
  assert.equal(store.listReleases('room:other')[0].items.length, 0)

  assert.deepEqual([...store.listBoardActions(['a','b','absent'])], [['b',store.listActions('b')]])
  assert.equal(store.listActions('a')[0].state, 'cancelled', 'terminal delivery history remains queryable on its card')
  assert.equal(store.listBoardActions([]).size, 0)
})

test('the user can recover an unstarted card and its dependent item as one operation after deleting a group', t => {
  const team = recoveryTeam(), commits = []
  const { store } = fixture(t, { ...opts, recoveryRoster:() => team, onTaskCommit:events => commits.push(...events) })
  oldRoomCard(store, 'feature', { type:'feature' })
  oldRoomCard(store, 'item', { type:'development', parentTaskId:'feature' })
  assert.deepEqual(store.recoveryTargetRooms('feature', team.rooms, team.bots), [])
  delete team.rooms.removed
  assert.deepEqual(store.recoveryTargetRooms('item', team.rooms, team.bots), [])
  assert.deepEqual(store.recoveryTargetRooms('feature', team.rooms, team.bots), [{id:'keep',name:'Current group'}])
  assert.throws(() => command(store, 'feature', 'recover-to-room', 'owner', { roomId:'keep' }, 'bot-recovery'), /cannot move/)
  assert.throws(() => command(store, 'feature', 'recover-to-room', 'user', { roomId:'other' }, 'wrong-room'), /cannot move/)
  const input = {operationId:'recover-tree',taskId:'feature',expectedRevision:1,actor:'user',type:'recover-to-room',value:{roomId:'keep'}}
  const moved = store.command(input)
  assert.equal(moved.id, 'feature')
  assert.equal(moved.scope, 'room:keep')
  assert.equal(moved.recoveredFromRoomId, 'removed')
  assert.equal(store.get('item').parentTaskId, 'feature')
  assert.equal(store.get('item').scope, 'room:keep')
  assert.deepEqual(store.listActions('item'), [])
  assert.deepEqual(store.command(input), moved)
  assert.equal(store.operation('recover-tree').result.recoveredFromRoomId, 'removed')
  const transfer = store.history('feature').entries[0]
  assert.deepEqual([transfer.before.scope, transfer.after.scope, transfer.recoveredFromRoomId], ['room:removed','room:keep','removed'])
  assert.deepEqual(commits.filter(x => x.operationId==='recover-tree').map(({before,after}) => [before.scope, after.scope]), [
    ['room:removed','room:keep'], ['room:removed','room:keep'],
  ])
})

test('an abandoned queue can be moved only before admission, and the old dispatch is cancelled', t => {
  const team = recoveryTeam()
  const { store } = fixture(t, { ...opts, recoveryRoster:() => team })
  oldRoomCard(store,'pending')
  oldRoomCard(store,'admitted')
  for (const id of ['pending','admitted']) command(store,id,'schedule','user',{kind:'personal',reference:`board:${id}:1`})
  const admitted = store.listActions('admitted')[0]
  claim(store,admitted,intentFor(admitted))
  store.markAction({actionId:admitted.id,actor:'scheduler',expectedState:'claimed',state:'accepted',receipt:'original receipt'})
  delete team.rooms.removed
  assert.deepEqual(store.recoveryTargetRooms('admitted',team.rooms,team.bots),[])
  assert.throws(() => command(store,'admitted','recover-to-room','user',{roomId:'keep'}), /cannot move/)
  assert.equal(store.listActions('admitted')[0].receipt,'original receipt')
  const recovered = command(store,'pending','recover-to-room','user',{roomId:'keep'})
  assert.equal(recovered.status,'proposed')
  assert.equal(recovered.actionRevision,null)
  assert.equal(recovered.authority,null)
  assert.deepEqual(store.listActions('pending').map(x=>x.state),['cancelled'])
})

test('recovery refuses a move that would sever an original board dependency', t => {
  const team = recoveryTeam()
  const { store } = fixture(t, { ...opts, recoveryRoster:() => team })
  oldRoomCard(store,'prerequisite')
  oldRoomCard(store,'dependent',{dependencies:['prerequisite']})
  delete team.rooms.removed
  for (const id of ['prerequisite','dependent']) {
    assert.deepEqual(store.recoveryTargetRooms(id,team.rooms,team.bots),[])
    assert.throws(() => command(store,id,'recover-to-room','user',{roomId:'keep'}), /cannot move/)
    assert.equal(store.get(id).scope,'room:removed')
  }
})

function createDualAcceptanceTask(store) {
  return store.create({ operationId:'create-pilot', actor:'owner', intake:{}, task:{ id:'pilot', title:'Pilot',
    owner:'owner', reviewer:'reviewer', acceptor:'customer', acceptance:'Independent findings', scope:'room:project', type:'feature' } })
}

test('an explicitly assigned acceptor requires ordered, durable decisions for the same report', t => {
  const { store, path, trackStore } = fixture(t)
  const comment = (actor, text, id) => command(store, 'pilot', 'card-comment', actor, { text }, id)
  const formalReview = { result:'pass', evidence:'Technical review of the current report.\nreport_operation_id=pilot-report' }
  assert.equal(createDualAcceptanceTask(store).acceptor, 'customer')
  command(store, 'pilot', 'start', 'owner')
  const reported = command(store, 'pilot', 'report', 'owner', evidence, 'pilot-report')
  const technical = 'TECH_REVIEW PASS report_operation_id=pilot-report'
  const business = 'BUSINESS_ACCEPTANCE PASS report_operation_id=pilot-report'

  assert.throws(() => comment('customer', business, 'premature'), /must follow the technical PASS/)
  assert.throws(() => comment('owner', technical, 'wrong-actor'), /assigned reviewer/)
  assert.throws(() => comment('reviewer', technical.replace('pilot-report', 'old-report'), 'stale-report'), /current owner report/)
  assert.throws(() => command(store, 'pilot', 'review', 'reviewer', formalReview), /independent technical PASS/)
  assert.equal(store.get('pilot').revision, reported.revision)

  comment('reviewer', technical, 'technical-1')
  assert.throws(() => command(store, 'pilot', 'review', 'reviewer', formalReview), /assigned acceptor/)
  comment('customer', business, 'business-1')
  assert.throws(() => command(store, 'pilot', 'card-comment-edit', 'user', { commentId:'business-1', text:'different proof' }), /retained for audit/)
  comment('reviewer', technical, 'technical-2')
  assert.throws(() => command(store, 'pilot', 'review', 'reviewer', formalReview), /assigned acceptor/)
  comment('customer', business, 'business-2')
  assert.throws(() => command(store, 'pilot', 'review', 'reviewer', { ...formalReview, evidence:'report_operation_id=old-report' }), /current report/)

  store.close()
  const live = trackStore(openTaskStore(path, opts))
  const done = command(live, 'pilot', 'review', 'reviewer', formalReview)
  assert.equal(done.status, 'done')
  assert.equal(done.reviewReceipts.reportOperationId, 'pilot-report')
  assert.equal(done.reviewReceipts.technical.operationId, 'technical-2')
  assert.equal(done.reviewReceipts.business.operationId, 'business-2')
  assert.deepEqual([done.reviewReceipts.reportRevision, done.reviewReceipts.technical.revision, done.reviewReceipts.business.revision, done.revision], [3, 6, 7, 8])

  command(live, 'pilot', 'invalidate', 'user', { reason:'Evidence superseded', evidence:'The target changed.' })
  const reopened = command(live, 'pilot', 'revalidate', 'reviewer', { evidence:'The changed target can be reported again.' })
  assert.equal(reopened.status, 'waiting')
  assert.equal(reopened.evidence, null)
  assert.equal(reopened.reviewReceipts, undefined)
  assert.deepEqual(live.operation('review-pilot').result.reviewReceipts, done.reviewReceipts)
})

test('rework is available before acceptance and a new report does not inherit earlier decisions', t => {
  const { store } = fixture(t)
  createDualAcceptanceTask(store)
  command(store, 'pilot', 'start', 'owner')
  command(store, 'pilot', 'report', 'owner', evidence, 'first-report')
  command(store, 'pilot', 'card-comment', 'reviewer', { text:'TECH_REVIEW PASS report_operation_id=first-report' }, 'first-tech')
  command(store, 'pilot', 'card-comment', 'customer', { text:'BUSINESS_ACCEPTANCE REJECT report_operation_id=first-report\nNeeds another measurement.' }, 'first-business')
  const decision = command(store, 'pilot', 'review', 'reviewer', { result:'rework', evidence:'Reproduce the business failure.' }, 'rework')
  assert.equal(decision.status, 'waiting')
  command(store, 'pilot', 'start', 'owner', undefined, 'restart')
  const report = command(store, 'pilot', 'report', 'owner', evidence, 'second-report')
  assert.deepEqual(report.reviewReceipts, { reportOperationId:'second-report', reportRevision:report.revision })
  assert.throws(() => command(store, 'pilot', 'review', 'reviewer', { result:'pass', evidence:'report_operation_id=second-report' }, 'early-pass'), /independent technical PASS/)
})

test('version history preserves before and after across restart without exposing unrelated metadata', t => {
  const {store, path, trackStore} = fixture(t)
  create(store, 'history')
  command(store, 'history', 'card-details', 'user', {description:'Original'})
  command(store, 'history', 'card-details', 'user', {description:'Changed'}, 'changed')
  store.close(); const reopened = trackStore(openTaskStore(path, opts))
  const history = reopened.history('history')
  assert.equal(history.entries[0].before.description, 'Original')
  assert.equal(history.entries[0].after.description, 'Changed')
  assert.equal(history.entries[0].after.revision, 3)
  assert.equal(history.entries[0].after.authority, undefined)
  assert.equal(history.truncated, false)
})

test('card details persist with CAS and idempotency without completing dependencies', t => {
  const { store, path, trackStore } = fixture(t)
  create(store, 'card'); create(store, 'dependent', ['card']); register(store, 'dependent')
  const value = { description:'Notes\nwith details', dueDate:'2028-02-29', labels:['Urgent', '后端'], checklist:[{id:'item-1', text:'Verify', checked:true}] }
  const input = { operationId:'details-1', taskId:'card', expectedRevision:1, actor:'user', type:'card-details', value }
  const result = store.command(input)
  assert.equal(result.status, 'proposed'); assert.deepEqual(result.checklist, value.checklist)
  assert.deepEqual(store.command(input), result)
  assert.throws(() => store.command({ ...input, value:{ ...value, description:'changed' } }), /operation id conflict/)
  assert.throws(() => store.command({ ...input, operationId:'stale' }), /revision conflict/)
  assert.equal(store.get('dependent').status, 'waiting')
  assert.equal(store.listActions('card').length, 0)
  command(store, 'card', 'card-details', 'user', { dueDate:null, labels:[] }, 'details-2')
  store.close(); const reopened = trackStore(openTaskStore(path, opts))
  const saved = reopened.get('card')
  assert.equal(saved.description, value.description); assert.equal(saved.dueDate, null)
  assert.deepEqual(saved.labels, []); assert.deepEqual(saved.checklist, value.checklist)
  assert.equal(reopened.get('dependent').status, 'waiting')
})

test('card details reject malformed or oversized fields without partial writes', t => {
  const { store } = fixture(t); create(store, 'card')
  const bad = [
    {}, { dueDate:'2027-02-29' }, { dueDate:'tomorrow' }, { description:'x'.repeat(8193) },
    { labels:['same', 'same'] }, { labels:Array(21).fill('a') }, { labels:['x'.repeat(41)] },
    { checklist:[{id:'x',text:'a',checked:true},{id:'x',text:'b',checked:false}] },
    { checklist:[{id:'x',text:'a',checked:'yes'}] }, { checklist:[{id:'x',text:' ',checked:false}] },
    { description:'would save', unrelated:true },
  ]
  for (const [index, value] of bad.entries()) assert.throws(() => command(store, 'card', 'card-details', 'user', value, `bad-details-${index}`))
  assert.equal(store.get('card').revision, 1)
  assert.equal(store.get('card').description, undefined)
})

test('personal progress is durable, scoped and never completes a dependency', t => {
  const { store, path, trackStore } = fixture(t)
  const mine = { ...task('mine'), owner:'user', reviewer:'reviewer' }
  store.create({ operationId:'create-mine', actor:'user', task:mine })
  create(store, 'dependent', ['mine']); register(store, 'dependent')
  const input = { operationId:'move-mine', taskId:'mine', expectedRevision:1, actor:'user', type:'personal-progress', value:{progress:'finished'} }
  const result = store.command(input)
  assert.equal(result.personalProgress, 'finished'); assert.equal(result.status, 'proposed')
  assert.deepEqual(store.command(input), result)
  assert.throws(() => store.command({ ...input, value:{progress:'doing'} }), /operation id conflict/)
  assert.equal(store.get('dependent').status, 'waiting')
  assert.equal(store.listActions('mine').length, 0)
  assert.throws(() => store.command({ ...input, operationId:'stale', value:{progress:'doing'} }), /revision conflict/)
  assert.throws(() => command(store, 'mine', 'personal-progress', 'reviewer', {progress:'doing'}), /personal progress unavailable/)
  create(store, 'bot')
  assert.throws(() => command(store, 'bot', 'personal-progress', 'user', {progress:'doing'}), /personal progress unavailable/)
  assert.throws(() => command(store, 'mine', 'personal-progress', 'user', {progress:'done'}), /invalid personal progress/)
  store.close(); const reopened = trackStore(openTaskStore(path, opts))
  assert.equal(reopened.get('mine').personalProgress, 'finished'); assert.equal(reopened.get('mine').status, 'proposed')
  assert.equal(reopened.get('dependent').status, 'waiting')
})

test('personal progress can be selected atomically at creation without scheduling work', t => {
  const {store, path, trackStore} = fixture(t)
  const input = {operationId:'create-doing', actor:'user', task:{...task('doing'), owner:'user', personalProgress:'doing'}}
  const created = store.create(input)
  assert.equal(created.personalProgress, 'doing'); assert.equal(created.status, 'proposed')
  assert.deepEqual(store.create(input), created); assert.equal(store.listActions(created.id).length, 0)
  assert.throws(() => store.create({...input, operationId:'bad', task:{...input.task, id:'bad', scope:'room:group'}}), /personal progress/)
  assert.throws(() => store.create({...input, operationId:'bad2', task:{...input.task, id:'bad2', owner:'bot'}}), /personal progress/)
  store.close(); const reopened = trackStore(openTaskStore(path, opts))
  assert.equal(reopened.get('doing').personalProgress, 'doing')
})
const intentFor = action => ({ admissionId:`admission-${action.id}`, messageId:`message-${action.id}`, targetBotId:action.actor, targetSessionId:`session-${action.actor}`, payload:{ id:`message-${action.id}`, role:'user', content:[{type:'text',text:'work'}], source:{kind:'bot',exchangeId:`admission-${action.id}`} } })
const claim = (store, action, intent = intentFor(action)) => store.claimAction({ actionId:action.id, actor:'scheduler', intent })
function accept(s, id, kind) {
  const a = s.listActions(id).find(x => x.kind === kind && x.state === 'pending')
  assert.ok(a); claim(s, a); s.markAction({ actionId: a.id, actor: 'host', expectedState: 'claimed', state: 'accepted', receipt: 'verified' })
  return a
}
function acceptCanonicalAdmission(store, id, kind) {
  const action = store.listActions(id).find(row => row.kind === kind && row.state === 'pending')
  const intent = intentFor(action)
  claim(store, action, intent)
  const receipt = `dsh-message:${intent.messageId}`
  store.markAction({ actionId:action.id, actor:'scheduler', expectedState:'claimed', state:'accepted', receipt })
  return { action, intent, receipt }
}
function finish(s, id) {
  accept(s, id, 'execute'); command(s, id, 'start', 'owner'); command(s, id, 'report', 'owner', evidence)
  accept(s, id, 'review'); command(s, id, 'review', 'reviewer', { evidence: 'independent review', result: 'pass' })
}

test('workflow status matrix reaches every lifecycle state and supports rework and restore', t => {
  const { store } = fixture(t)
  const draft = store.create({ operationId:'matrix-draft', actor:'user', task:{ ...task('matrix'), draft:true } })
  assert.equal(draft.status, 'draft')
  assert.equal(command(store, 'matrix', 'submit', 'user', undefined, 'matrix-submit').status, 'proposed')
  const registered = command(store, 'matrix', 'register', 'user', { kind:'personal', reference:'owner approval' }, 'matrix-register')
  assert.ok(['waiting','ready'].includes(registered.status))
  finish(store, 'matrix')
  assert.equal(store.get('matrix').status, 'done')

  create(store, 'rework'); register(store, 'rework'); accept(store, 'rework', 'execute')
  command(store, 'rework', 'start', 'owner', undefined, 'rework-start')
  command(store, 'rework', 'report', 'owner', evidence, 'rework-report')
  accept(store, 'rework', 'review')
  const rework = command(store, 'rework', 'review', 'reviewer', { evidence:'repair', result:'rework' }, 'rework-review')
  assert.ok(['waiting','ready'].includes(rework.status))
  accept(store, 'rework', 'execute')
  command(store, 'rework', 'start', 'owner', undefined, 'rework-start-2')
  command(store, 'rework', 'report', 'owner', evidence, 'rework-report-2')
  accept(store, 'rework', 'review')
  command(store, 'rework', 'review', 'reviewer', { evidence:'pass', result:'pass' }, 'rework-review-2')
  assert.equal(store.get('rework').status, 'done')

  create(store, 'cancelled'); assert.equal(command(store, 'cancelled', 'cancel', 'user', undefined, 'cancel-matrix').status, 'cancelled')
  assert.equal(command(store, 'cancelled', 'restore', 'user', undefined, 'restore-matrix').status, 'proposed')
})

test('child blockers keep referenced items runnable and auto-unblock the parent after independent acceptance', t => {
  const { store } = fixture(t)
  const roomTask = (id, type, parentTaskId) => ({ ...task(id), scope:'room:release-group', type, ...(parentTaskId ? { parentTaskId } : {}) })
  const createRoomTask = (id, type, parentTaskId) => store.create({ operationId:`create-${id}`, actor:'user', task:roomTask(id, type, parentTaskId) })
  createRoomTask('feature', 'feature')
  const itemIds = ['T-VER-01','T-VER-02','T-VER-03']
  for (const id of itemIds) createRoomTask(id, 'development', 'feature')
  register(store, 'feature')
  for (const id of itemIds) register(store, id)

  const blocked = command(store, 'feature', 'block', 'user', {
    reason:'Child acceptance is pending', condition:'T-VER-01/02/03 must pass independent review', owner:'owner',
  }, 'block-feature-for-items')
  assert.deepEqual(blocked.blocked.itemTaskIds, itemIds)
  assert.equal(blocked.status, 'waiting')
  assert.deepEqual(store.listSchedule().filter(item => itemIds.includes(item.id) && item.status === 'ready').map(item => item.id), itemIds)

  finish(store, itemIds[0])
  assert.equal(store.get('feature').blocked.itemTaskIds.length, 3)
  assert.equal(store.get('feature').status, 'waiting')
  finish(store, itemIds[1])
  assert.ok(store.get('feature').blocked)
  finish(store, itemIds[2])

  const resumed = store.get('feature')
  assert.equal(resumed.blocked, undefined)
  assert.equal(resumed.status, 'ready')
  assert.ok(store.listActions('feature').some(action => action.kind === 'execute' && action.state === 'pending'))
})

test('an unrelated parent blocker still holds child items', t => {
  const { store } = fixture(t)
  const roomTask = (id, type, parentTaskId) => ({ ...task(id), scope:'room:release-group', type, ...(parentTaskId ? { parentTaskId } : {}) })
  store.create({ operationId:'create-external-feature', actor:'user', task:roomTask('external-feature', 'feature') })
  store.create({ operationId:'create-external-item', actor:'user', task:roomTask('external-item', 'development', 'external-feature') })
  register(store, 'external-feature'); register(store, 'external-item')
  command(store, 'external-feature', 'block', 'user', {
    reason:'External dependency unavailable', condition:'Wait for the gateway', owner:'owner',
  }, 'block-external-feature')
  assert.equal(store.listSchedule().some(item => item.id === 'external-item'), false)
})

test('an explicit parent blocker only releases its named child items', t => {
  const { store } = fixture(t)
  const roomTask = (id, type, parentTaskId) => ({ ...task(id), scope:'room:release-group', type, ...(parentTaskId ? { parentTaskId } : {}) })
  store.create({ operationId:'create-scoped-feature', actor:'user', task:roomTask('scoped-feature', 'feature') })
  store.create({ operationId:'create-scoped-item-a', actor:'user', task:roomTask('scoped-item-a', 'development', 'scoped-feature') })
  store.create({ operationId:'create-scoped-item-b', actor:'user', task:roomTask('scoped-item-b', 'development', 'scoped-feature') })
  register(store, 'scoped-feature'); register(store, 'scoped-item-a'); register(store, 'scoped-item-b')
  command(store, 'scoped-feature', 'block', 'user', {
    reason:'One child item needs follow-up', condition:'Resolve the selected item', owner:'owner', itemTaskIds:['scoped-item-a'],
  }, 'block-scoped-feature')
  const scheduled = new Set(store.listSchedule().filter(item => item.status === 'ready').map(item => item.id))
  assert.equal(scheduled.has('scoped-item-a'), true)
  assert.equal(scheduled.has('scoped-item-b'), false)
})

test('card details do not disrupt an already accepted work and its independent review', t => {
  const { store } = fixture(t); create(store, 'active'); register(store, 'active')
  accept(store, 'active', 'execute'); command(store, 'active', 'start', 'owner')
  const before = store.get('active')
  const updated = command(store, 'active', 'card-details', 'user', { checklist:[{id:'check',text:'Review facts',checked:true}] })
  assert.equal(updated.status, 'working'); assert.equal(updated.actionRevision, before.actionRevision)
  command(store, 'active', 'report', 'owner', evidence)
  accept(store, 'active', 'review'); command(store, 'active', 'review', 'reviewer', { evidence:'independent review', result:'pass' })
  assert.equal(store.get('active').status, 'done')
})

test('a human can set, revise and clear work stage independently of lifecycle and checkpoints', t => {
  const {store} = fixture(t)
  create(store,'stage'); register(store,'stage'); accept(store,'stage','execute'); command(store,'stage','start','owner')
  const first = command(store,'stage','card-details','user',{stage:'  Integration  '})
  assert.equal(first.stage,'Integration'); assert.equal(first.status,'working')
  const progress = command(store,'stage','progress','owner',{summary:'API wired',next:'Verify round trip'})
  const revised = command(store,'stage','card-details','user',{stage:'Verification'},'next-stage')
  assert.equal(revised.status,'working'); assert.equal(revised.actionRevision,first.actionRevision)
  assert.deepEqual(revised.progress,progress.progress)
  for (const value of ['Review\nDone','界'.repeat(41),null]) {
    assert.throws(() => command(store,'stage','card-details','user',{stage:value},'bad-stage'), /invalid task stage/)
  }
  const cleared = command(store,'stage','card-details','user',{stage:''},'clear-stage')
  assert.equal(cleared.stage,undefined); assert.equal(cleared.status,'working')
  assert.equal(store.history('stage').entries[0].before.stage,'Verification')
})

test('working progress and authenticated workflow replies stay on the original card across retries and restart', t => {
  const {store, path, trackStore} = fixture(t)
  create(store, 'card'); register(store, 'card'); accept(store, 'card', 'execute')
  const claimed = command(store, 'card', 'start', 'owner')
  assert.equal(claimed.comments.at(-1).workflowAction, 'start')
  const value = {summary:'Parser handles empty input', next:'Check the retry path'}
  const input = {taskId:'card', actor:'owner', type:'progress', operationId:'milestone', expectedRevision:claimed.revision, value}
  assert.throws(() => store.command({...input, actor:'reviewer'}), /cannot update/)
  assert.throws(() => store.command({...input, value:{...value, next:' '}}), /invalid next/)
  assert.throws(() => store.command({...input, value:{...value, summary:'界'.repeat(342)}}), /too long/)
  const updated = store.command(input)
  const entry = updated.comments.at(-1)
  assert.deepEqual(updated.progress, {...value, actor:'owner', at:entry.at})
  assert.deepEqual(entry, {id:'milestone', workflowAction:'progress', author:'owner', at:entry.at, text:value.summary, next:value.next})
  assert.ok(Number.isFinite(entry.at)); assert.equal(updated.status, 'working')
  assert.equal(updated.actionRevision, claimed.actionRevision)
  assert.deepEqual(store.command(input), updated)
  assert.deepEqual(command(store,'card','progress','owner',value,'same-milestone'), updated)
  assert.throws(() => store.command({...input, operationId:'stale', value:{...value, summary:'Stale change'}}), /revision conflict/)
  assert.throws(() => command(store,'card','card-comment-edit','user',{commentId:'milestone',text:'Edited'}), /unknown card comment/)
  assert.throws(() => command(store,'card','card-comment-delete','user',{commentId:'milestone'}), /unknown card comment/)
  command(store, 'card', 'block', 'owner', {reason:'Waiting for fixture', condition:'Fixture exists', owner:'owner'})
  assert.throws(() => command(store,'card','progress','owner',value,'blocked-update'), /cannot update/)
  command(store,'card','unblock','owner')
  const reported = command(store, 'card', 'report', 'owner', evidence)
  assert.equal(reported.comments.at(-1).text, evidence.evidence); assert.equal(reported.status, 'reported')
  assert.throws(() => command(store,'card','progress','owner',value,'late-update'), /cannot update/)
  accept(store, 'card', 'review')
  const review = {evidence:'Verified in scoped replay',result:'pass'}
  command(store, 'card', 'review', 'reviewer', review)
  store.close()
  const saved = trackStore(openTaskStore(path,opts)).get('card')
  assert.equal(saved.status, 'done')
  assert.deepEqual(saved.comments.map(comment => comment.workflowAction), ['start','progress','block','unblock','report','review'])
  assert.equal(saved.comments.at(-1).author, 'reviewer'); assert.equal(saved.comments.at(-1).text, review.evidence)
})

test('full human and workflow reply quotas still allow reporting and independent review', t => {
  const {store} = fixture(t); create(store, 'busy'); register(store, 'busy'); accept(store,'busy','execute')
  command(store,'busy','start','owner')
  for (let i = 0; i < 100; i++) command(store,'busy','card-comment','user',{text:'Human note ' + i},'note-' + i)
  for (let i = 0; i < 52; i++) command(store,'busy','progress','owner',{summary:'Verified case ' + i,next:'Run following case'},'progress-' + i)
  command(store,'busy','report','owner',evidence)
  accept(store,'busy','review'); command(store,'busy','review','reviewer',{evidence:'Checked evidence',result:'pass'})
  const {comments} = store.get('busy')
  assert.equal(comments.filter(comment => !comment.workflowAction).length, 100)
  assert.equal(comments.filter(comment => comment.workflowAction).length, 50)
  assert.ok(comments.some(comment => comment.workflowAction === 'start'))
  assert.deepEqual(comments.slice(-2).map(comment => comment.workflowAction), ['report','review'])
})

test('editing running work creates one separate change proposal with an immutable baseline', t => {
  const {store, path, trackStore} = fixture(t); create(store, 'active'); register(store, 'active')
  accept(store, 'active', 'execute'); command(store, 'active', 'start', 'owner')
  const old = store.get('active')
  const value = {title:'Changed', owner:old.owner, reviewer:old.reviewer, acceptance:'New acceptance', dependencies:[], dependencyGrants:[], description:'New description'}
  const input = {operationId:'change-op', actor:'user', taskId:old.id, expectedRevision:old.revision, value}
  const proposal = store.proposeChange(input)
  assert.deepEqual(store.proposeChange(input), proposal)
  assert.equal(store.get('active').title, old.title)
  assert.equal(store.get('active').status, 'working')
  assert.equal(proposal.status, 'waiting'); assert.deepEqual(proposal.dependencies, ['active'])
  assert.equal(typeof proposal.position, 'string'); assert.ok(proposal.position > store.get('active').position)
  assert.equal(proposal.change.before.acceptance, old.acceptance); assert.equal(proposal.change.after.acceptance, 'New acceptance')
  assert.equal(proposal.change.before.description, ''); assert.equal(proposal.change.after.description, 'New description')
  assert.equal(store.listActions(proposal.id).length, 0)
  assert.throws(() => command(store, proposal.id, 'edit', 'user', {title:'Overwrite'}), /immutable/)
  assert.throws(() => command(store, proposal.id, 'card-details', 'user', {description:'Overwrite'}), /immutable/)
  assert.throws(() => store.proposeChange({...input, operationId:'duplicate'}), /already exists/)
  assert.throws(() => store.proposeChange({...input, operationId:'stale', expectedRevision:old.revision-1}), /revision conflict/)
  command(store, 'active', 'report', 'owner', evidence)
  accept(store, 'active', 'review'); command(store, 'active', 'review', 'reviewer', {evidence:'independent',result:'pass'})
  assert.equal(store.get(proposal.id).status, 'ready')
  assert.equal(store.listActions(proposal.id).filter(action=>action.state==='pending').length, 1)
  store.close(); const reopened = trackStore(openTaskStore(path, opts))
  assert.deepEqual(reopened.get(proposal.id).change, proposal.change)
  assert.deepEqual(reopened.proposeChange(input), proposal)
})

test('delivery and independent review drive dependencies immediately and survive restart', t => {
  const { store, path, trackStore } = fixture(t)
  create(store, 'a'); create(store, 'b', ['a']); register(store, 'a'); register(store, 'b')
  assert.equal(store.get('a').status, 'ready'); assert.equal(store.get('b').status, 'waiting')
  assert.throws(() => command(store, 'a', 'start', 'owner'), /receipt/)
  finish(store, 'a'); assert.equal(store.get('a').status, 'done'); assert.equal(store.get('b').status, 'ready')
  assert.equal(store.listActions('b').filter(x => x.state === 'pending').length, 1)
  const restarted = trackStore(openTaskStore(path, opts))
  assert.equal(restarted.get('a').status, 'done'); assert.equal(restarted.get('b').status, 'ready')
  assert.equal(restarted.operation('review-a').status, 'committed')
})

test('operation id is idempotent, payload conflicts and graph cycles are rejected', t => {
  const { store } = fixture(t)
  const input = { operationId: 'first', actor: 'user', task: task('a') }
  assert.deepEqual(store.create(input), store.create(input))
  assert.throws(() => store.create({ ...input, task: { ...input.task, title: 'changed' } }), /operation id conflict/)
  create(store, 'b', ['a'])
  assert.throws(() => command(store, 'a', 'dependencies', 'user', ['b']), /cycle/)
  assert.equal(store.get('a').revision, 1)
})

test('refresh version advances only for committed changes and survives reopening', t => {
  const { store, path, trackStore } = fixture(t)
  assert.equal(store.version(), 0)
  const input = { operationId: 'versioned-create', actor: 'user', task: task('a') }
  store.create(input)
  const created = store.version(); assert.ok(created > 0)
  store.create(input); assert.equal(store.version(), created)
  assert.throws(() => store.create({ ...input, task: { ...input.task, title: 'conflict' } }), /operation id conflict/)
  assert.equal(store.version(), created)
  register(store, 'a'); assert.ok(store.version() > created)
  const beforeClaim = store.version(), a = store.listActions('a')[0]
  claim(store, a); assert.ok(store.version() > beforeClaim)
  const reopened = trackStore(openTaskStore(path, opts))
  assert.equal(reopened.version(), store.version())
})

test('admission intent is immutable and repeated claim is lookup-only', t => {
  const { store } = fixture(t)
  create(store, 'a'); register(store, 'a')
  const a = store.listActions('a')[0], intent = intentFor(a), first = claim(store, a, intent)
  assert.equal(first.claimedNow, true)
  const version = store.version(), saved = store.admission(a.id)
  assert.equal(saved.messageId, intent.messageId); assert.equal(saved.targetSessionId, intent.targetSessionId); assert.deepEqual(saved.payload, intent.payload)
  assert.equal(claim(store, a, intent).claimedNow, false); assert.equal(store.version(), version)
  assert.throws(() => claim(store, a, { ...intent, targetSessionId:'different-session' }), /intent conflict/)
  assert.throws(() => claim(store, a, { ...intent, payload:{ ...intent.payload, content:[{type:'text',text:'different'}] } }), /intent conflict/)
  assert.throws(() => claim(store, a, { ...intent, messageId:'other-message' }), /invalid admission payload/)
  assert.deepEqual(store.admission(a.id), saved)
  create(store, 'b'); register(store, 'b')
  const b = store.listActions('b')[0]
  const duplicateMessage = intentFor(b); duplicateMessage.messageId = intent.messageId; duplicateMessage.payload.id = intent.messageId
  assert.throws(() => claim(store, b, duplicateMessage), /UNIQUE/)
  assert.equal(store.listActions('b')[0].state, 'pending'); assert.equal(store.admission(b.id), undefined)
})

test('process death after admission intent commit preserves original identity without replay', t => {
  const { dir, trackStore } = managedTempDir(t, 'dsbot-admission-crash-')
  const path = join(dir, 'tasks.sqlite')
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('./admission-crash-child.mjs', import.meta.url)), path], { encoding:'utf8' })
  assert.equal(stoppedBeforeSuccess(child), true, child.stderr)
  const store = trackStore(openTaskStore(path, opts))
  const action = store.listActions('t')[0], saved = store.admission(action.id)
  assert.equal(saved.state, 'claimed'); assert.equal(saved.admissionId, 'admission-1'); assert.equal(saved.targetSessionId, 'session-1')
  const intent = { admissionId:'admission-1', messageId:'message-1', targetBotId:'bot', targetSessionId:'session-1', payload:{ id:'message-1', role:'user', content:[{type:'text',text:'work'}], source:{kind:'bot',exchangeId:'admission-1'} } }
  assert.equal(store.claimAction({ actionId:action.id, actor:'scheduler', intent }).claimedNow, false)
  assert.throws(() => store.claimAction({ actionId:action.id, actor:'scheduler', intent:{ ...intent, targetSessionId:'session-2' } }), /intent conflict/)
})

test('startup converts interrupted admissions to durable uncertainty exactly once', t => {
  const {store,path,trackStore}=fixture(t);create(store,'restart');register(store,'restart')
  const action=store.listActions('restart')[0],intent=intentFor(action);claim(store,action,intent)
  store.markAction({actionId:action.id,actor:'host',expectedState:'claimed',state:'accepted',receipt:'verified'})
  store.close()
  const reopened=trackStore(openTaskStore(path,opts))
  assert.equal(reopened.holdInterruptedAdmissions(),1)
  const held=reopened.admission(action.id)
  assert.equal(held.state,'uncertain');assert.equal(held.admissionId,intent.admissionId);assert.equal(held.messageId,intent.messageId)
  assert.match(held.receipt??reopened.listActions('restart')[0].receipt,/delivery outcome unknown/)
  assert.equal(reopened.holdInterruptedAdmissions(),0)
  assert.equal(reopened.listActions('restart')[0].state,'uncertain')
})

test('verified original execution and review inputs are confirmed on their original cards and retained at restart', t => {
  const proofs = new WeakMap()
  const options = { ...opts, verifyReviewRecovery: (held, proof) => {
    assert.deepEqual(held, proofs.get(proof))
    return true
  } }
  const {store,path,trackStore} = fixture(t, options)
  const confirmations = []
  for (const kind of ['execute','review']) {
    create(store, kind); register(store, kind)
    if (kind === 'review') {
      accept(store, kind, 'execute'); command(store, kind, 'start', 'owner'); command(store, kind, 'report', 'owner', evidence)
    }
    const {action,intent,receipt} = acceptCanonicalAdmission(store, kind, kind)
    assert.equal(store.restartHeldAdmission(kind, store.get(kind).revision, action.actor, intent.targetSessionId), undefined)
    assert.equal(store.holdInterruptedAdmissions(), 1)
    const task = command(store, kind, 'card-comment', 'user', { text:'Original delivery is under investigation' })
    const held = store.restartHeldAdmission(kind, task.revision, action.actor, intent.targetSessionId)
    assert.equal(held.kind, kind)
    assert.equal(held.admissionId, intent.admissionId)
    assert.equal(held.messageId, intent.messageId)
    assert.deepEqual(held.payload, intent.payload)
    assert.equal(held.payloadHash, store.admission(action.id).payloadHash)
    assert.deepEqual(store.restartHeldReview(kind, task.revision, action.actor, intent.targetSessionId), kind === 'review' ? held : undefined)
    const proof = Object.freeze({ sessionId:intent.targetSessionId })
    proofs.set(proof, held)
    const version = store.version()
    const count = store.listActions(kind).length
    assert.deepEqual(store.confirmConsumedAdmission(held, proof), {id:action.id,state:'accepted',receipt})
    assert.deepEqual(store.get(kind), task)
    assert.equal(store.listActions(kind).length, count)
    assert.equal(store.confirmConsumedAdmission(held, proof), undefined)
    assert.equal(store.version(), version + 1)
    const confirmation = store.history(kind).entries[0]
    assert.ok(Number.isFinite(confirmation.deliveryConsumedAt))
    assert.equal(confirmation.deliveryConfirmedAt, undefined)
    confirmations.push({action,task,receipt})
  }
  store.close()
  const reopened = trackStore(openTaskStore(path, opts))
  const before = reopened.version()
  assert.equal(reopened.holdInterruptedAdmissions(), 0)
  assert.equal(reopened.holdInterruptedAdmissions(), 0)
  assert.equal(reopened.version(), before)
  for (const {action,task,receipt} of confirmations) {
    assert.deepEqual(reopened.get(task.id), task)
    const persistedAction = reopened.listActions(task.id).find(row => row.id === action.id)
    assert.deepEqual({...persistedAction}, {...action,state:'accepted',receipt})
  }
  assert.equal(command(reopened, 'execute', 'start', 'owner').status, 'working')
  assert.equal(command(reopened, 'review', 'review', 'reviewer', { result:'pass', evidence:'Independently confirmed' }).status, 'done')
})

test('admission confirmation rejects stale card revisions, revoked permissions, different proof, and unaccepted delivery', t => {
  let authorized = true
  const proof = Object.freeze({ sessionId:'session-owner' })
  const options = { ...opts, authorize: input => input.type !== 'claim' || authorized,
    verifyReviewRecovery: (_held, supplied) => supplied === proof }
  const {store} = fixture(t, options)
  for (const id of ['exact','changed','only-claimed']) { create(store, id); register(store, id) }
  const exact = acceptCanonicalAdmission(store, 'exact', 'execute')
  const changed = acceptCanonicalAdmission(store, 'changed', 'execute')
  command(store, 'changed', 'card-details', 'user', { description:'Changed before restart' })
  const claimed = store.listActions('only-claimed')[0]
  claim(store, claimed)
  assert.equal(store.holdInterruptedAdmissions(), 3)
  const revision = store.get('exact').revision
  assert.equal(store.restartHeldAdmission('only-claimed', store.get('only-claimed').revision, 'owner', intentFor(claimed).targetSessionId), undefined)
  assert.equal(store.restartHeldAdmission('changed', store.get('changed').revision, 'owner', changed.intent.targetSessionId), undefined)
  assert.equal(store.restartHeldAdmission('exact', revision, 'reviewer', exact.intent.targetSessionId), undefined)
  assert.equal(store.restartHeldAdmission('exact', revision, 'owner', 'wrong-session'), undefined)
  const held = store.restartHeldAdmission('exact', revision, 'owner', exact.intent.targetSessionId)
  const version = store.version()
  assert.equal(store.confirmConsumedAdmission(held, {...proof}), undefined)
  assert.equal(store.confirmConsumedAdmission({...held,messageId:'another-message'}, proof), undefined)
  authorized = false
  assert.equal(store.confirmConsumedAdmission(held, proof), undefined)
  assert.equal(store.restartHeldAdmission('exact', revision, 'owner', exact.intent.targetSessionId), undefined)
  assert.equal(store.version(), version)
  authorized = true
  const comment = command(store, 'exact', 'card-comment', 'user', { text:'CAS conflict with old snapshot' })
  assert.equal(store.confirmConsumedAdmission(held, proof), undefined)
  const current = store.restartHeldAdmission('exact', comment.revision, 'owner', exact.intent.targetSessionId)
  assert.ok(store.confirmConsumedAdmission(current, proof))
  const edit = command(store, 'exact', 'card-details', 'user', { description:'Changed after confirmation' })
  assert.equal(store.holdInterruptedAdmissions(), 1)
  assert.equal(store.admission(exact.action.id).state, 'uncertain')
  assert.equal(store.restartHeldAdmission('exact', edit.revision, 'owner', exact.intent.targetSessionId), undefined)
  assert.deepEqual(store.get('exact'), edit)
})

test('an owner start in a rotated Session keeps its verified receipt through restarts and human edits', t => {
  const { store, path, trackStore } = fixture(t)
  create(store, 'active'); register(store, 'active')
  const action = accept(store, 'active', 'execute')
  store.command({ operationId:'rotated-start', taskId:'active', expectedRevision:store.get('active').revision,
    actor:'owner', type:'start', sessionId:'rotated-session' })
  command(store, 'active', 'card-details', 'user', {stage:'Confirm new wording'})
  const current = store.get('active')
  store.close()
  const reopened = trackStore(openTaskStore(path, opts))
  assert.equal(reopened.holdInterruptedAdmissions(), 0)
  assert.equal(reopened.holdInterruptedAdmissions(), 0)
  assert.deepEqual(reopened.get('active'), current)
  assert.equal(reopened.admission(action.id).targetSessionId, 'session-owner')
  assert.equal(reopened.get('active').workSessionId, 'rotated-session')
  assert.deepEqual(reopened.listActions('active').map(a => [a.id, a.state, a.receipt]), [[action.id, 'accepted', 'verified']])
  assert.equal(command(reopened, 'active', 'report', 'owner', evidence).status, 'reported')
  assert.deepEqual(reopened.listActions('active').map(a => a.state), ['done', 'pending'])
})

test('legacy restart holds restore only the original verified and acknowledged execution', t => {
  const { store, path, trackStore } = fixture(t)
  for (const id of ['started', 'unstarted', 'stopped', 'moved', 'bad-receipt']) {
    create(store, id); register(store, id); accept(store, id, 'execute')
    if (id !== 'unstarted') command(store, id, 'start', 'owner')
  }
  const stopped = store.listActions('stopped')[0]
  store.cancelAction({ operationId:'user-stop', actor:'user', actionId:stopped.id, expectedTaskRevision:store.get('stopped').revision,
    expectedActionState:'accepted', expectedAdmissionId:intentFor(stopped).admissionId, reason:'User stopped work' })
  store.createRelease({ operationId:'future-release', actor:'user', release:{ id:'v2', scope:'personal:user', name:'Next release', version:'2' } })
  command(store, 'moved', 'release-assign', 'user', {releaseId:'v2'})
  // Reproduce the durable rows emitted by the previous startup handler.
  store.close()
  const db = new DatabaseSync(path)
  const reason = 'process restarted; delivery outcome unknown'
  try {
    for (const row of db.prepare("SELECT * FROM actions WHERE state='accepted'").all()) {
      const id = `recovery:${row.id}`, after = { ...row, state:'uncertain', receipt:reason }
      db.prepare('UPDATE actions SET state=?,receipt=? WHERE id=?').run(after.state, after.receipt, row.id)
      db.prepare('INSERT INTO admission_decisions VALUES(?,?,?,?,?,?,?,?,?)').run(id, row.id, intentFor(row).admissionId,
        'scheduler', row.revision, row.state, after.state, reason, new Date().toISOString())
      db.prepare('INSERT INTO history(operation_id,actor,task_id,before,after) VALUES(?,?,?,?,?)')
        .run(id, 'scheduler', row.task_id, JSON.stringify(row.task_id === 'bad-receipt' ? {...row, receipt:'another-message'} : row), JSON.stringify(after))
    }
  } finally { db.close() }
  const reopened = trackStore(openTaskStore(path, opts))
  const versionBefore = reopened.version()
  assert.equal(reopened.holdInterruptedAdmissions(), 0)
  assert.equal(reopened.version(), versionBefore + 1)
  assert.equal(reopened.holdInterruptedAdmissions(), 0)
  assert.equal(reopened.version(), versionBefore + 1)
  assert.deepEqual(reopened.listActions('started').map(a => [a.state, a.receipt]), [['accepted', 'verified']])
  const confirmation = reopened.history('started').entries[0]
  assert.ok(Number.isFinite(confirmation.deliveryConfirmedAt))
  assert.deepEqual(Object.keys(confirmation.after), ['revision'])
  for (const id of ['unstarted', 'stopped', 'moved', 'bad-receipt']) {
    assert.equal(reopened.listActions(id)[0].state, 'uncertain')
    assert.ok(reopened.history(id).entries.every(entry => entry.deliveryConfirmedAt === undefined))
  }
  assert.equal(reopened.get('stopped').blocked.reason, 'User stopped work')
  assert.equal(command(reopened, 'started', 'report', 'owner', evidence).status, 'reported')
})

test('pending cancellation is durable, idempotent and does not claim delivery', t => {
  const { store } = fixture(t); create(store, 'a'); register(store, 'a')
  const action = store.listActions('a')[0], before = store.get('a')
  const input = { operationId:'cancel-action-1', actor:'user', actionId:action.id, expectedTaskRevision:before.revision, expectedActionState:'pending', expectedAdmissionId:null, reason:'user stopped work' }
  const result = store.cancelAction(input)
  assert.equal(store.listActions('a')[0].state, 'cancelled'); assert.equal(store.admission(action.id), undefined)
  assert.deepEqual(store.cancelAction(input), result)
  assert.throws(() => store.cancelAction({ ...input, reason:'different' }), /operation id conflict/)
  assert.throws(() => claim(store, action), /unavailable/)
})

test('cancelling a claimed message preserves intent and exact lookup remains unknown', t => {
  const { store } = fixture(t); create(store, 'a'); register(store, 'a')
  const action = store.listActions('a')[0]; claim(store, action)
  const intent = store.admission(action.id), before = store.get('a')
  store.cancelAction({ operationId:'cancel-claimed', actor:'user', actionId:action.id, expectedTaskRevision:before.revision, expectedActionState:'claimed', expectedAdmissionId:intent.admissionId, reason:'user stopped work' })
  const held = store.admission(action.id)
  assert.equal(held.state, 'uncertain'); assert.deepEqual(held.payload, intent.payload)
  const criteria = { admissionId:intent.admissionId, messageId:intent.messageId, targetSessionId:intent.targetSessionId, payloadHash:intent.payloadHash }
  assert.deepEqual(store.inspectAdmission(criteria), { decision:'unknown', actionId:action.id, actionRevision:intent.actionRevision, state:'uncertain' })
  assert.deepEqual(store.inspectAdmission({ ...criteria, targetSessionId:'different' }), { decision:'unknown' })
  assert.deepEqual(store.inspectAdmission({}), { decision:'unknown' })
  assert.equal(claim(store, action).claimedNow, false)
  assert.throws(() => store.markAction({ actionId:action.id, actor:'host', expectedState:'claimed', state:'accepted', receipt:'late' }), /conflict/)
})

test('cancellation and action state roll back together if the home lock is lost', t => {
  let checks = 0, fail = false
  const { store } = fixture(t, { ...opts, assertWriteLock() { if (fail && ++checks === 2) throw new Error('lock lost') } })
  create(store, 'a'); register(store, 'a'); const action = store.listActions('a')[0]
  const input = { operationId:'cancel-failed', actor:'user', actionId:action.id, expectedTaskRevision:store.get('a').revision, expectedActionState:'pending', expectedAdmissionId:null, reason:'user stopped' }
  fail = true; assert.throws(() => store.cancelAction(input), /lock lost/)
  assert.equal(store.listActions('a')[0].state, 'pending'); assert.equal(store.operation('cancel-failed'), undefined)
})

test('process death after cancellation commit retains uncertain intent and decision', t => {
  const { dir, trackStore } = managedTempDir(t, 'dsbot-decision-crash-')
  const path = join(dir, 'tasks.sqlite'), child = spawnSync(process.execPath, [fileURLToPath(new URL('./decision-crash-child.mjs', import.meta.url)), path], { encoding:'utf8' })
  assert.equal(stoppedBeforeSuccess(child), true, child.stderr)
  const store = trackStore(openTaskStore(path, opts))
  const action = store.listActions('t')[0], intent = store.admission(action.id)
  assert.equal(action.state, 'uncertain'); assert.equal(intent.admissionId, 'admission-1'); assert.equal(store.operation('cancel-1').status, 'committed')
  assert.equal(store.inspectAdmission({ admissionId:intent.admissionId, messageId:intent.messageId, targetSessionId:intent.targetSessionId, payloadHash:intent.payloadHash }).decision, 'unknown')
})

test('default host denies authorization and receipt verification', t => {
  const { store } = fixture(t, { assertWriteLock() {} })
  assert.throws(() => create(store, 'a'), /not authorized/)
  assert.equal(store.list().length, 0)
})

test('unverified receipt cannot start work; unknown outcome is never reclaimed', t => {
  const { store } = fixture(t, { ...opts, verifyReceipt(_row, state) { return state === 'uncertain' } })
  create(store, 'a'); register(store, 'a')
  const a = store.listActions('a')[0]; claim(store, a)
  assert.throws(() => store.markAction({ actionId: a.id, actor: 'host', expectedState: 'claimed', state: 'accepted', receipt: 'unverified' }), /unverified/)
  store.markAction({ actionId: a.id, actor: 'host', expectedState: 'claimed', state: 'uncertain', receipt: 'unknown' })
  assert.equal(claim(store, a).claimedNow, false)
  assert.throws(() => command(store, 'a', 'block', 'user', { reason: 'wait', condition: 'resolve', owner: 'owner' }), /unresolved/)
  create(store, 'independent'); assert.equal(register(store, 'independent').status, 'ready')
})

test('stale evidence prevents further dependency work without retrying claimed actions', t => {
  const { store } = fixture(t)
  create(store, 'a'); create(store, 'b', ['a']); register(store, 'a'); register(store, 'b'); finish(store, 'a')
  const action = store.listActions('b')[0]; claim(store, action)
  command(store, 'a', 'invalidate', 'user', { reason: 'target changed', evidence: 'new revision' })
  assert.equal(store.get('a').stale, true); assert.equal(store.get('b').stale, true)
  assert.equal(store.listActions('b')[0].state, 'uncertain')
  assert.equal(claim(store, action).claimedNow, false)
  assert.throws(() => store.markAction({ actionId:action.id, actor:'host', expectedState:'claimed', state:'accepted', receipt:'late' }), /conflict/)
  assert.throws(() => command(store, 'b', 'revalidate', 'reviewer', { evidence: 'updated' }), /cannot revalidate/)
})

test('invalidating a reported task holds its accepted review without deleting its intent', t => {
  const { store } = fixture(t)
  create(store, 'a'); register(store, 'a'); accept(store, 'a', 'execute'); command(store, 'a', 'start', 'owner'); command(store, 'a', 'report', 'owner', evidence)
  const review = accept(store, 'a', 'review'), before = store.admission(review.id)
  command(store, 'a', 'invalidate', 'user', { reason:'target changed', evidence:'new revision' })
  const after = store.admission(review.id)
  assert.equal(after.state, 'uncertain'); assert.equal(after.messageId, before.messageId); assert.deepEqual(after.payload, before.payload)
  assert.throws(() => store.markAction({ actionId:review.id, actor:'host', expectedState:'accepted', state:'uncertain', receipt:'late' }), /conflict/)
})

test('SIGKILL after upstream invalidation preserves uncertain downstream intent', t => {
  const { dir, trackStore } = managedTempDir(t, 'dsbot-invalidate-crash-')
  const path = join(dir, 'tasks.sqlite'), child = spawnSync(process.execPath, [fileURLToPath(new URL('./invalidation-crash-child.mjs', import.meta.url)), path], { encoding:'utf8' })
  assert.equal(stoppedBeforeSuccess(child), true, child.stderr)
  const store = trackStore(openTaskStore(path, opts))
  const action = store.listActions('b')[0], intent = store.admission(action.id)
  assert.equal(action.state, 'uncertain'); assert.equal(store.get('b').stale, true)
  assert.equal(intent.state, 'uncertain'); assert.equal(intent.payload.id, intent.messageId)
  assert.equal(claim(store, action).claimedNow, false)
  assert.throws(() => store.markAction({ actionId:action.id, actor:'host', expectedState:'claimed', state:'accepted', receipt:'late' }), /conflict/)
})

test('malformed payloads are rejected before hashing', t => {
  const { store } = fixture(t)
  assert.throws(() => store.create({ operationId: 'nan', actor: 'user', task: { ...task('a'), extra: NaN } }), /invalid/)
  const cyclic = task('b'); cyclic.extra = cyclic
  assert.throws(() => store.create({ operationId: 'cycle', actor: 'user', task: cyclic }), /invalid/)
  assert.throws(() => store.create({ operationId: 'large', actor: 'user', task: { ...task('c'), title: 'a'.repeat(9000) } }), /too long/)
  assert.equal(store.list().length, 0)
})

test('home lock loss before commit rolls back task and operation together', t => {
  let checks = 0, fail = false
  const { store } = fixture(t, { ...opts, assertWriteLock() { if (fail && ++checks === 2) throw new Error('lock lost') } })
  fail = true
  assert.throws(() => create(store, 'a'), /lock lost/)
  assert.equal(store.get('a'), undefined); assert.equal(store.operation('create-a'), undefined)
  fail = false; assert.equal(create(store, 'a').id, 'a')
})

test('unknown database is never overwritten', t => {
  const { dir } = managedTempDir(t, 'dsbot-task-unknown-')
  const path = join(dir, 'unknown.sqlite'); writeFileSync(path, 'not sqlite', { mode: 0o600 })
  assert.throws(() => openTaskStore(path, opts))
})

test('edits use CAS, preserve admitted work, and responsibility changes require registration', t => {
  const { store } = fixture(t)
  create(store, 'a'); register(store, 'a')
  const initial = store.get('a')
  const fullEdit = { operationId: 'full-edit-a', taskId: 'a', expectedRevision: initial.revision, actor: 'user', type: 'edit', value: { title: 'new full title', owner: initial.owner, reviewer: initial.reviewer, acceptance: initial.acceptance, dependencies: initial.dependencies } }
  const fullResult = store.command(fullEdit)
  assert.equal(fullResult.status, 'ready'); assert.deepEqual(fullResult.authority, initial.authority)
  assert.equal(store.listActions('a').filter(x => x.state === 'pending').length, 1)
  assert.deepEqual(store.command(fullEdit), fullResult)
  const a = accept(store, 'a', 'execute'), before = store.get('a')
  const renamed = command(store, 'a', 'edit', 'user', { title: 'new title' })
  assert.equal(renamed.actionRevision, before.actionRevision)
  assert.equal(store.listActions('a').find(x => x.id === a.id).state, 'accepted')
  assert.throws(() => store.command({ operationId: 'stale-edit', taskId: 'a', expectedRevision: before.revision, actor: 'user', type: 'edit', value: { title: 'stale' } }), /revision conflict/)
  assert.throws(() => command(store, 'a', 'edit', 'user', { owner: 'other' }, 'owner-change'), /reconciliation/)
  assert.equal(command(store, 'a', 'start', 'owner').status, 'working')
  create(store, 'b'); register(store, 'b')
  const changed = command(store, 'b', 'edit', 'user', { owner: 'other' }, 'owner-b')
  assert.equal(changed.status, 'proposed'); assert.equal(changed.authority, null)
  assert.equal(store.listActions('b')[0].state, 'cancelled')
  assert.throws(() => command(store, 'b', 'edit', 'user', { reviewer: 'other' }, 'conflict-b'), /independent/)
})

test('multiple image references require host validation, revision and idempotent operations', t => {
  const { store } = fixture(t, { ...opts, verifyAttachment(_task, item) { return item.id !== 'denied' } })
  create(store, 'a'); register(store, 'a')
  const before = store.get('a'), images = [{ id: 'photo-1', sha256: '1'.repeat(64), mediaType: 'image/png', size: 10, name: 'a.png' }, { id: 'photo-2', sha256: '2'.repeat(64), mediaType: 'image/png', size: 20, name: 'b.png' }]
  const op = { operationId: 'images', taskId: 'a', expectedRevision: before.revision, actor: 'user', type: 'attach', value: { images } }
  assert.equal(store.command(op).attachments.length, 2)
  assert.deepEqual(store.command(op).attachments, images)
  assert.throws(() => store.command({ ...op, value: { images: images.slice(0, 1) } }), /operation id conflict/)
  assert.throws(() => command(store, 'a', 'attach', 'user', { images: [{ ...images[0], id: 'denied' }] }, 'bad-image'), /unverified/)
  assert.throws(() => command(store, 'a', 'attach', 'user', { images: [{ ...images[0], id: 'photo-3', path: '/etc/passwd' }] }, 'bad-path'), /invalid fields/)
  const pending = store.listActions('a').find(x => x.state === 'pending')
  assert.equal(claim(store, pending).targetId, 'owner')
  assert.equal(command(store, 'a', 'remove-image', 'user', { imageId: images[0].id }, 'remove-image').attachments.length, 1)
  assert.equal(command(store, 'a', 'detach', 'user', { ids: [images[1].id] }, 'remove-images').attachments.length, 0)
})

test('a card cover names an attached image, persists and shows in card history', t => {
  const { store, path, trackStore } = fixture(t); create(store, 'card')
  const images = [{ id:'cover-1', sha256:'1'.repeat(64), mediaType:'image/png', size:10, name:'cover.png' }, { id:'photo-2', sha256:'2'.repeat(64), mediaType:'image/png', size:20, name:'other.png' }]
  command(store, 'card', 'attach', 'user', { images })
  const covered = command(store, 'card', 'card-details', 'user', { coverImageId:'cover-1' })
  assert.equal(covered.coverImageId, 'cover-1')
  const history = store.history('card')
  assert.equal(history.entries[0].after.coverImageId, 'cover-1')
  assert.equal(history.entries[0].before.coverImageId, undefined)
  store.close(); const reopened = trackStore(openTaskStore(path, opts))
  assert.equal(reopened.get('card').coverImageId, 'cover-1')
  const cleared = command(reopened, 'card', 'card-details', 'user', { coverImageId:null }, 'clear-cover')
  assert.equal(cleared.coverImageId, null)
  assert.equal(reopened.history('card').entries[0].before.coverImageId, 'cover-1')
  assert.equal(reopened.history('card').entries[0].after.coverImageId, null)
})

test('a card cover must name an image already on the card and only after an upload', t => {
  const { store } = fixture(t); create(store, 'empty')
  const image = { id:'photo-1', sha256:'1'.repeat(64), mediaType:'image/png', size:10, name:'a.png' }
  for (const [index, coverImageId] of ['photo-1', '', 7, ['photo-1']].entries()) {
    assert.throws(() => command(store, 'empty', 'card-details', 'user', { coverImageId }, 'bad-cover-' + index), /invalid card details/)
  }
  command(store, 'empty', 'attach', 'user', { images:[image] })
  assert.throws(() => command(store, 'empty', 'card-details', 'user', { coverImageId:'missing' }, 'unknown-cover'), /invalid card details/)
  assert.throws(() => command(store, 'empty', 'card-details', 'user', { coverImageId:'missing', description:'note' }, 'mixed-cover'), /invalid card details/)
  assert.equal(store.get('empty').coverImageId, undefined)
  assert.equal(store.get('empty').description, undefined)
  const created = store.create({ operationId:'create-null-cover', actor:'user', task:{ ...task('null-cover'), coverImageId:null } })
  assert.equal(created.coverImageId, null)
  assert.throws(() => store.create({ operationId:'create-cover', actor:'user', task:{ ...task('cover'), coverImageId:'photo-1' } }), /invalid card details/)
})

test('removing the image used as a card cover clears the cover and leaves other covers alone', t => {
  const { store, path, trackStore } = fixture(t); create(store, 'card')
  const images = ['photo-1', 'photo-2', 'photo-3'].map((id, index) => ({ id, sha256:String(index + 1).repeat(64), mediaType:'image/png', size:10 + index, name:id + '.png' }))
  command(store, 'card', 'attach', 'user', { images })
  command(store, 'card', 'card-details', 'user', { coverImageId:'photo-1' })
  const removedCover = command(store, 'card', 'remove-image', 'user', { imageId:'photo-1' })
  assert.equal(removedCover.coverImageId, null); assert.deepEqual(removedCover.attachments.map(item => item.id), ['photo-2', 'photo-3'])
  command(store, 'card', 'card-details', 'user', { coverImageId:'photo-2' }, 'cover-two')
  const removedOther = command(store, 'card', 'remove-image', 'user', { imageId:'photo-3' }, 'remove-other')
  assert.equal(removedOther.coverImageId, 'photo-2')
  const detached = command(store, 'card', 'detach', 'user', { ids:['photo-2'] }, 'detach-cover')
  assert.equal(detached.coverImageId, null); assert.deepEqual(detached.attachments, [])
  store.close(); const reopened = trackStore(openTaskStore(path, opts))
  assert.equal(reopened.get('card').coverImageId, null)
  create(reopened, 'plain'); command(reopened, 'plain', 'attach', 'user', { images:[images[0]] })
  command(reopened, 'plain', 'remove-image', 'user', { imageId:'photo-1' })
  assert.equal(Object.hasOwn(reopened.get('plain'), 'coverImageId'), false)
})

test('cross-room grant revocation cancels pending and holds claimed work and transitive dependents', t => {
  const { store } = fixture(t, { ...opts, verifyShare() { return true }, verifyDependency() { return true } })
  const scoped = (id, scope, dependencies = [], dependencyGrants = []) => store.create({ operationId:`create-${id}`, actor:'user', task:{ ...task(id, dependencies), scope, dependencyGrants } })
  scoped('source', 'room:source'); register(store, 'source'); finish(store, 'source')
  const shared = command(store, 'source', 'share', 'user', { targetRoomId:'target', fields:['status'] }), grantId = shared.shares[0].id
  for (const id of ['pending','claimed','done']) { scoped(id, 'room:target', ['source'], [{ taskId:'source', grantId }]); register(store, id) }
  const claimed = store.listActions('claimed').find(action => action.state === 'pending')
  claim(store, claimed)
  finish(store, 'done'); scoped('downstream', 'room:target', ['done']); register(store, 'downstream')
  assert.equal(store.get('downstream').status, 'ready')
  command(store, 'source', 'unshare', 'user', { shareId:grantId })
  assert.equal(store.listActions('pending')[0].state, 'cancelled')
  assert.equal(store.listActions('claimed')[0].state, 'uncertain')
  assert.equal(store.get('done').stale, true); assert.equal(store.get('downstream').stale, true)
  assert.equal(store.listActions('downstream')[0].state, 'cancelled')
  assert.throws(() => store.markAction({ actionId:claimed.id, actor:'host', expectedState:'claimed', state:'accepted', receipt:'late' }), /conflict/)
  assert.equal(claim(store, claimed).claimedNow, false)
})

test('cards receive stable fractional positions and reorder inside one lane', t => {
  const { store, path, trackStore } = fixture(t)
  create(store, 'one'); create(store, 'two'); create(store, 'three')
  const position = id => store.get(id).position
  assert.equal(typeof position('one'), 'string')
  assert.ok(position('one') < position('two') && position('two') < position('three'))
  const moved = command(store, 'three', 'reorder', 'user', { afterId:'one' })
  assert.equal(moved.revision, 2)
  assert.equal(moved.boardActivity.at(-1).type, 'reorder')
  assert.ok(position('one') < moved.position && moved.position < position('two'))
  const input = { operationId:'reorder-three', taskId:'three', expectedRevision:1, actor:'user', type:'reorder', value:{afterId:'one'} }
  assert.deepEqual(store.command(input), moved)
  assert.throws(() => store.command({ ...input, value:{afterId:'two'} }), /operation id conflict/)
  const first = command(store, 'two', 'reorder', 'user', { afterId:null }, 'reorder-two')
  assert.ok(first.position < position('one'))
  assert.throws(() => command(store, 'three', 'reorder', 'user', { afterId:'missing' }, 'bad-after'), /unavailable/)
  assert.throws(() => command(store, 'three', 'reorder', 'user', {}, 'missing-after'), /invalid reorder/)
  assert.throws(() => command(store, 'three', 'reorder', 'user', { afterId:'three' }, 'self-after'), /invalid reorder/)
  create(store, 'ready'); register(store, 'ready')
  assert.throws(() => command(store, 'three', 'reorder', 'user', { afterId:'ready' }, 'cross-lane'), /same lane/)
  assert.equal(store.get('three').revision, 2)
  store.close(); const reopened = trackStore(openTaskStore(path, opts))
  assert.equal(reopened.get('two').position, first.position)
})

test('personal progress accepts afterId and updates order atomically', t => {
  const { store, path, trackStore } = fixture(t)
  const personal = (id, progress) => store.create({ operationId:'create-' + id, actor:'user', task:{ ...task(id), owner:'user', personalProgress:progress } })
  personal('a', 'todo'); personal('b', 'todo'); personal('c', 'doing')
  const moved = command(store, 'b', 'personal-progress', 'user', { progress:'doing', afterId:'c' })
  assert.equal(moved.personalProgress, 'doing')
  assert.ok(moved.position > store.get('c').position)
  assert.equal(moved.boardActivity.at(-1).type, 'personal-progress')
  const first = command(store, 'b', 'personal-progress', 'user', { progress:'doing', afterId:null }, 'personal-first')
  assert.ok(first.position < store.get('c').position)
  assert.throws(() => command(store, 'a', 'personal-progress', 'user', { progress:'finished', afterId:'b' }, 'personal-cross'), /same lane/)
  assert.throws(() => command(store, 'a', 'personal-progress', 'user', { progress:'doing', afterId:'a' }, 'personal-self'), /invalid personal progress/)
  assert.equal(store.get('a').revision, 1)
  store.close(); const reopened = trackStore(openTaskStore(path, opts))
  assert.equal(reopened.get('b').personalProgress, 'doing'); assert.equal(reopened.get('b').position, first.position)
})

test('card priority, start date and estimate validate and persist', t => {
  const { store } = fixture(t); create(store, 'card')
  const updated = command(store, 'card', 'card-details', 'user', { priority:'high', startDate:'2028-02-01', dueDate:'2028-02-10', estimate:5 })
  assert.equal(updated.priority, 'high'); assert.equal(updated.startDate, '2028-02-01'); assert.equal(updated.estimate, 5)
  const cleared = command(store, 'card', 'card-details', 'user', { priority:'none', startDate:null, estimate:null }, 'clear-properties')
  assert.equal(cleared.priority, 'none'); assert.equal(cleared.startDate, null); assert.equal(cleared.estimate, null)
  const revision = store.get('card').revision
  const bad = [
    { priority:'blocker' }, { priority:null }, { estimate:-1 }, { estimate:1001 }, { estimate:'3' },
    { startDate:'2027-02-29' }, { startDate:'tomorrow' },
    { startDate:'2028-02-11', dueDate:'2028-02-10' }, { startDate:'2028-02-01', dueDate:'2028-01-31' },
  ]
  for (const [index, value] of bad.entries()) assert.throws(() => command(store, 'card', 'card-details', 'user', value, `bad-properties-${index}`), /invalid card details/)
  assert.equal(store.get('card').revision, revision)
})

test('card due dates accept an optional local time and completion mark', t => {
  const { store } = fixture(t); create(store, 'card')
  const timed = command(store, 'card', 'card-details', 'user', { dueDate:'2028-02-29T23:59', dueComplete:true })
  assert.equal(timed.dueDate, '2028-02-29T23:59'); assert.equal(timed.dueComplete, true)
  const dated = command(store, 'card', 'card-details', 'user', { dueDate:'2028-02-29' }, 'date-only')
  assert.equal(dated.dueDate, '2028-02-29')
  const cleared = command(store, 'card', 'card-details', 'user', { dueDate:null, dueComplete:false }, 'clear-due')
  assert.equal(cleared.dueDate, null); assert.equal(cleared.dueComplete, false)
  const history = store.history('card')
  assert.equal(history.entries[0].after.dueComplete, false)
  assert.equal(history.entries[2].after.dueComplete, true)
  assert.equal(history.entries[2].before.dueComplete, undefined)
  const bad = ['2027-02-29', '2028-02-30', '2028-00-01', '2028-13-01', '2028-01-00', '2028-02-29T24:00', '2028-02-29T12:60', '2028-02-29T1:00', '2028-2-9', 'tomorrow', '2028-02-29T12:00:00', '']
  for (const [index, dueDate] of bad.entries()) assert.throws(() => command(store, 'card', 'card-details', 'user', { dueDate }, 'bad-due-' + index), /invalid card details/)
  assert.throws(() => command(store, 'card', 'card-details', 'user', { dueComplete:'yes' }, 'bad-complete'), /invalid card details/)
  assert.equal(store.get('card').revision, 4)
})

test('create accepts card presentation fields with card-details validation', t => {
  const { store } = fixture(t)
  const value = { ...task('card'), description:'Prefilled', dueDate:'2028-02-29T09:30', dueComplete:true, labels:[' Urgent '], checklist:[{id:'check', text:' Inspect ', checked:true}] }
  const created = store.create({ operationId:'create-card', actor:'user', task:value })
  assert.equal(created.description, 'Prefilled'); assert.equal(created.dueDate, '2028-02-29T09:30'); assert.equal(created.dueComplete, true)
  assert.deepEqual(created.labels, ['Urgent']); assert.deepEqual(created.checklist, [{ id:'check', text:'Inspect', checked:true }])
  assert.equal(typeof created.position, 'string')
  const invalid = [
    { ...value, id:'bad-date', dueDate:'2027-02-29' },
    { ...value, id:'bad-time', dueDate:'2028-02-29T24:00' },
    { ...value, id:'bad-complete', dueComplete:'yes' },
    { ...value, id:'bad-labels', labels:['same','same'] },
    { ...value, id:'bad-checklist', checklist:[{ id:'x', text:'a', checked:'yes' }] },
  ]
  for (const [index, taskValue] of invalid.entries()) assert.throws(() => store.create({ operationId:'create-bad-' + index, actor:'user', task:taskValue }), /invalid card details/)
  assert.equal(store.list().length, 1)
})

test('card comments can be edited and deleted within the comment limit', t => {
  const { store, path, trackStore } = fixture(t); create(store, 'card')
  const added = command(store, 'card', 'card-comment', 'user', { text:' First note ' }, 'comment-one')
  assert.equal(added.comments.length, 1)
  const comment = added.comments[0]
  assert.equal(comment.text, 'First note'); assert.equal(comment.author, 'user')
  const edited = command(store, 'card', 'card-comment-edit', 'user', { commentId:comment.id, text:' Edited note ' }, 'comment-edit')
  assert.equal(edited.comments.length, 1); assert.equal(edited.comments[0].text, 'Edited note')
  assert.equal(edited.comments[0].id, comment.id); assert.equal(edited.comments[0].at, comment.at)
  assert.equal(edited.boardActivity.at(-1).type, 'card-comment-edit')
  const deleted = command(store, 'card', 'card-comment-delete', 'user', { commentId:comment.id }, 'comment-delete')
  assert.deepEqual(deleted.comments, [])
  assert.equal(deleted.boardActivity.at(-1).type, 'card-comment-delete')
  assert.throws(() => command(store, 'card', 'card-comment-edit', 'user', { commentId:'missing', text:'x' }, 'comment-missing'), /unknown card comment/)
  assert.throws(() => command(store, 'card', 'card-comment-delete', 'user', { commentId:'missing' }, 'comment-missing-delete'), /unknown card comment/)
  assert.throws(() => command(store, 'card', 'card-comment-edit', 'owner', { commentId:comment.id, text:'x' }, 'comment-actor'), /invalid card comment/)
  assert.throws(() => command(store, 'card', 'card-comment-edit', 'user', { commentId:comment.id, text:'   ' }, 'comment-blank'), /invalid card comment/)
  assert.throws(() => command(store, 'card', 'card-comment-edit', 'user', { commentId:comment.id, text:'x'.repeat(2049) }, 'comment-long'), /invalid card comment/)
  assert.equal(store.get('card').revision, 4)
  for (let index = 0; index < 100; index += 1) command(store, 'card', 'card-comment', 'user', { text:'note ' + index }, 'fill-' + index)
  assert.equal(store.get('card').comments.length, 100)
  assert.throws(() => command(store, 'card', 'card-comment', 'user', { text:'overflow' }, 'comment-overflow'), /card comment limit reached/)
  const removed = command(store, 'card', 'card-comment-delete', 'user', { commentId:store.get('card').comments[0].id }, 'comment-remove-one')
  assert.equal(removed.comments.length, 99)
  const readded = command(store, 'card', 'card-comment', 'user', { text:'replacement' }, 'comment-replace')
  assert.equal(readded.comments.length, 100)
  store.close(); const reopened = trackStore(openTaskStore(path, opts))
  assert.equal(reopened.get('card').comments.length, 100)
})
test('dependency index follows edits atomically and mismatches are rejected on reopen', t => {
  const { store, path } = fixture(t)
  create(store, 'a'); create(store, 'b', ['a'])
  command(store, 'b', 'edit', 'user', { dependencies:[] })
  const db = new DatabaseSync(path)
  assert.equal(db.prepare("SELECT count(*) AS n FROM task_dependencies WHERE task_id='b'").get().n, 0)
  db.close()
  command(store, 'b', 'edit', 'user', { dependencies:['a'] }, 'restore-dep')
  store.close()
  const corrupt = new DatabaseSync(path); corrupt.exec("DELETE FROM task_dependencies WHERE task_id='b'"); corrupt.close()
  assert.throws(() => openTaskStore(path, opts), /dependency index/)
  const after = new DatabaseSync(path); assert.equal(after.prepare("SELECT count(*) AS n FROM task_dependencies WHERE task_id='b'").get().n, 0); after.close()
})

test('task types, draft submit, cancel and restore are durable and valid', t => {
  const { store, path, trackStore } = fixture(t)
  const typed = { ...task('typed'), type:'requirement', draft:true }
  store.create({ operationId:'create-typed', actor:'user', task:typed })
  assert.equal(store.get('typed').type, 'requirement')
  assert.equal(store.get('typed').status, 'draft')
  assert.throws(() => command(store, 'typed', 'card-details', 'user', { type:'not-a-type' }, 'bad-type'))
  assert.equal(command(store, 'typed', 'submit', 'user').status, 'proposed')
  assert.equal(command(store, 'typed', 'cancel', 'user', { reason:'duplicate' }).status, 'cancelled')
  assert.equal(command(store, 'typed', 'restore', 'user').status, 'proposed')
  store.close()
  const reopened = trackStore(openTaskStore(path, opts))
  assert.equal(reopened.get('typed').type, 'requirement')
  assert.equal(reopened.get('typed').status, 'proposed')
})

test('release items keep an explicit order, start one running release and prioritize its scheduling', t => {
  const { store } = fixture(t)
  create(store, 'a'); create(store, 'b'); create(store, 'c')
  const one = store.createRelease({ operationId:'release-one', actor:'user', release:{ id:'r1', scope:'personal:user', name:'Release one', version:'1.0.0' } })
  const two = store.createRelease({ operationId:'release-two', actor:'user', release:{ id:'r2', scope:'personal:user', name:'Release two', version:'1.1.0' } })
  assert.ok(one.position < two.position)
  const assignedA = store.assignRelease({ operationId:'assign-a', actor:'user', releaseId:'r1', expectedReleaseRevision:one.revision, taskId:'a', expectedTaskRevision:1 })
  store.assignRelease({ operationId:'assign-b', actor:'user', releaseId:'r1', expectedReleaseRevision:one.revision, taskId:'b', expectedTaskRevision:1 })
  assert.equal(assignedA.releaseId, 'r1')
  const started = store.startRelease({ operationId:'start-r1', actor:'user', releaseId:'r1', expectedRevision:one.revision })
  assert.equal(started.status, 'running')
  assert.equal(store.get('a').status, 'ready')
  assert.equal(store.get('b').status, 'ready')
  assert.deepEqual(store.listSchedule().slice(0,2).map(task => task.id), ['a','b'])
  assert.equal(store.listSchedule().at(-1).id, 'c')
  assert.throws(() => store.startRelease({ operationId:'start-r2', actor:'user', releaseId:'r2', expectedRevision:two.revision }), /another release/)
  const cancelled = store.cancelRelease({ operationId:'cancel-r1', actor:'user', releaseId:'r1', expectedRevision:started.revision })
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(store.get('a').status, 'proposed')
  assert.equal(store.get('a').releaseId, null)
})

test('cancelling a running release also resets its executable child items', t => {
  const { store } = fixture(t)
  const roomTask = (id, dependencies = []) => ({ ...task(id, dependencies), scope:'room:room' })
  store.create({ operationId:'create-parent', actor:'user', task:{ ...roomTask('parent'), type:'feature' } })
  store.create({ operationId:'create-child', actor:'user', task:{ ...roomTask('child'), parentTaskId:'parent', type:'development' } })
  const release = store.createRelease({ operationId:'release-child-reset', actor:'user', release:{ id:'r-child', scope:'room:room', name:'Child reset', version:'1.0.0' } })
  store.assignRelease({ operationId:'assign-parent', actor:'user', releaseId:'r-child', expectedReleaseRevision:release.revision, taskId:'parent', expectedTaskRevision:1 })
  const started = store.startRelease({ operationId:'start-child-reset', actor:'user', releaseId:'r-child', expectedRevision:release.revision })
  assert.equal(store.get('child').status, 'ready')
  assert.equal(store.listActions('child').some(action => action.state === 'pending'), true)
  store.cancelRelease({ operationId:'cancel-child-reset', actor:'user', releaseId:'r-child', expectedRevision:started.revision })
  const child = store.get('child')
  assert.equal(child.status, 'proposed')
  assert.equal(child.actionRevision, null)
  assert.equal(store.listActions('child').some(action => action.state === 'pending'), false)
  assert.equal(store.listSchedule().some(task => task.id === 'child' && task.status === 'ready'), false)
})

test('release membership cannot change while the current release is not editable', t => {
  const { store } = fixture(t)
  create(store, 'release-card')
  const running = store.createRelease({ operationId:'release-running', actor:'user', release:{ id:'r-running', scope:'personal:user', name:'Running', version:'1.0.0' } })
  const draft = store.createRelease({ operationId:'release-draft', actor:'user', release:{ id:'r-draft', scope:'personal:user', name:'Draft', version:'1.1.0' } })
  store.assignRelease({ operationId:'assign-running', actor:'user', releaseId:'r-running', expectedReleaseRevision:running.revision, taskId:'release-card', expectedTaskRevision:1 })
  store.startRelease({ operationId:'start-running', actor:'user', releaseId:'r-running', expectedRevision:running.revision })
  assert.throws(() => store.assignRelease({ operationId:'assign-away', actor:'user', releaseId:'r-draft', expectedReleaseRevision:draft.revision,
    taskId:'release-card', expectedTaskRevision:store.get('release-card').revision }), /release is not editable/)
  assert.throws(() => store.command({ operationId:'detach-running', actor:'user', taskId:'release-card', expectedRevision:store.get('release-card').revision,
    type:'release-assign', value:{ releaseId:null } }), /release is not editable/)
})

test('restore clears reporting evidence so the card can be scheduled again', t => {
  const { store } = fixture(t)
  create(store, 'reported')
  register(store, 'reported')
  command(store, 'reported', 'schedule', 'user', { kind:'personal', reference:'owner approval' })
  accept(store, 'reported', 'execute')
  command(store, 'reported', 'start', 'owner')
  command(store, 'reported', 'report', 'owner', evidence)
  assert.ok(store.get('reported').evidence)
  command(store, 'reported', 'cancel', 'user', { reason:'redo with the new scope' })
  command(store, 'reported', 'restore', 'user')
  const restored = store.get('reported')
  assert.equal(restored.status, 'proposed')
  assert.equal(restored.evidence, null)
  assert.equal(command(store, 'reported', 'schedule', 'user', { kind:'personal', reference:'owner approval' }, 'schedule-recovered').status, 'ready')
})

test('an archived waiting dependent is not promoted to ready', t => {
  const { store } = fixture(t)
  create(store, 'dependency'); create(store, 'archived-dependent', ['dependency'])
  register(store, 'archived-dependent')
  command(store, 'archived-dependent', 'archive', 'user')
  register(store, 'dependency')
  command(store, 'dependency', 'schedule', 'user', { kind:'personal', reference:'owner approval' })
  finish(store, 'dependency')
  const dependent = store.get('archived-dependent')
  assert.ok(dependent.archivedAt)
  assert.equal(dependent.status, 'waiting')
  assert.equal(store.listActions('archived-dependent').some(action => action.state === 'pending'), false)
  assert.equal(store.listSchedule().some(task => task.id === 'archived-dependent'), false)
})

test('a parent blocked by an item regression reopens when its items are done again', t => {
  const { store } = fixture(t)
  const roomTask = (id, extra = {}) => ({ ...task(id), scope:'room:room', ...extra })
  store.create({ operationId:'create-blocked-parent', actor:'user', task:roomTask('parent', { type:'feature' }) })
  store.create({ operationId:'create-blocked-child', actor:'user', task:roomTask('child', { parentTaskId:'parent', type:'development' }) })
  register(store, 'child')
  command(store, 'child', 'schedule', 'user', { kind:'personal', reference:'owner approval' })
  finish(store, 'child')
  register(store, 'parent')
  command(store, 'parent', 'schedule', 'user', { kind:'personal', reference:'owner approval' })
  finish(store, 'parent')
  assert.equal(store.get('parent').status, 'done')

  command(store, 'child', 'invalidate', 'reviewer', { reason:'artifact replaced', evidence:'new artifact' })
  const blocked = store.get('parent')
  assert.equal(blocked.blocked.reason, 'item acceptance changed')
  assert.deepEqual(blocked.blocked.itemTaskIds, ['child'])
  assert.equal(blocked.stale, true)

  command(store, 'child', 'revalidate', 'reviewer', { evidence:'independently rechecked' })
  const reopened = store.get('parent')
  assert.equal(reopened.blocked, null)
  assert.equal(reopened.stale, false)
  assert.equal(reopened.status, 'reported')
  assert.equal(store.listActions('parent').some(action => action.kind === 'review' && action.state === 'pending'), true)
})

test('a parent blocker that names the child set unblocks when every child is done', t => {
  const { store } = fixture(t)
  const roomTask = (id, extra = {}) => ({ ...task(id), scope:'room:release-group', ...extra })
  store.create({ operationId:'create-all-parent', actor:'user', task:roomTask('all-parent', { type:'feature' }) })
  for (const id of ['all-child-a', 'all-child-b']) store.create({ operationId:'create-' + id, actor:'user', task:roomTask(id, { parentTaskId:'all-parent', type:'development' }) })
  register(store, 'all-parent'); register(store, 'all-child-a'); register(store, 'all-child-b')
  const blocked = command(store, 'all-parent', 'block', 'user', { reason:'Wait for the child work', condition:'All child items must pass independent review', owner:'owner' }, 'block-all-children')
  assert.deepEqual(blocked.blocked.itemTaskIds, ['all-child-a', 'all-child-b'])
  finish(store, 'all-child-a')
  assert.ok(store.get('all-parent').blocked)
  finish(store, 'all-child-b')
  const unblocked = store.get('all-parent')
  assert.equal(unblocked.blocked, undefined)
  assert.equal(unblocked.status, 'ready')
  assert.equal(store.listActions('all-parent').some(action => action.kind === 'execute' && action.state === 'pending'), true)
})

test('a reported parent blocker returns to independent review when its children finish', t => {
  const { store } = fixture(t)
  const roomTask = (id, extra = {}) => ({ ...task(id), scope:'room:release-group', ...extra })
  store.create({ operationId:'create-review-parent', actor:'user', task:roomTask('review-parent', { type:'feature' }) })
  store.create({ operationId:'create-review-child', actor:'user', task:roomTask('review-child', { parentTaskId:'review-parent', type:'development' }) })
  register(store, 'review-child')
  command(store, 'review-child', 'schedule', 'user', { kind:'personal', reference:'owner approval' })
  finish(store, 'review-child')
  register(store, 'review-parent')
  command(store, 'review-parent', 'schedule', 'user', { kind:'personal', reference:'owner approval' })
  accept(store, 'review-parent', 'execute')
  command(store, 'review-parent', 'start', 'owner')
  command(store, 'review-parent', 'report', 'owner', evidence)
  assert.equal(store.get('review-parent').status, 'reported')
  command(store, 'review-parent', 'block', 'user', { reason:'Child follow-up', condition:'Wait for the child task', owner:'reviewer' }, 'block-reported-parent')
  command(store, 'review-child', 'card-comment', 'user', { text:'Child accepted' }, 'comment-after-child')
  const parent = store.get('review-parent')
  assert.equal(parent.blocked, undefined)
  assert.equal(parent.status, 'reported')
  assert.equal(store.listActions('review-parent').some(action => action.kind === 'review' && action.state === 'pending'), true)
})

test('a proposal is durable, user-confirmed and applied against its base revision', t => {
  const { store, path, trackStore } = fixture(t)
  create(store, 'card')
  const proposal = store.createProposal({ operationId:'proposal-create', actor:'owner', proposal:{
    id:'proposal-1', scope:'personal:user', taskId:'card', kind:'update', baseRevision:1,
    command:{ type:'card-details', value:{ description:'Bot draft' } }, before:{ description:'' }, after:{ description:'Bot draft' }, note:'Bot suggestion',
  } })
  assert.equal(proposal.status, 'pending')
  assert.equal(store.get('card').description, undefined)
  assert.throws(() => store.decideProposal({ operationId:'proposal-stale', actor:'user', proposalId:'proposal-1', expectedRevision:1, decision:'confirm',
    apply: () => { throw new Error('should not run') } }), /should not run/)
  const decided = store.decideProposal({ operationId:'proposal-confirm', actor:'user', proposalId:'proposal-1', expectedRevision:1, decision:'confirm',
    apply: current => store.command({ operationId:'proposal-apply', taskId:current.taskId, expectedRevision:current.baseRevision, actor:'user', type:current.command.type, value:current.command.value }) })
  assert.equal(decided.proposal.status, 'confirmed')
  assert.equal(store.get('card').description, 'Bot draft')
  assert.equal(store.listProposals('personal:user')[0].status, 'confirmed')
  store.close()
  const reopened = trackStore(openTaskStore(path, opts))
  assert.equal(reopened.get('card').description, 'Bot draft')
  assert.equal(reopened.listProposals('personal:user')[0].status, 'confirmed')
})

test('cycles and modules are scoped, revision-bound objects assignable to cards', t => {
  const { store } = fixture(t); create(store, 'card')
  const cycle = store.createBoardObject({ operationId:'cycle-create', actor:'user', kind:'cycle', object:{ id:'cycle-1', scope:'personal:user', name:'Sprint 1', startDate:'2028-02-01', endDate:'2028-02-14', status:'active' } })
  assert.equal(cycle.status, 'active'); assert.equal(cycle.revision, 1)
  const updated = store.updateBoardObject({ operationId:'cycle-update', actor:'user', kind:'cycle', id:'cycle-1', expectedRevision:1, value:{ name:'Sprint 1b' } })
  assert.equal(updated.name, 'Sprint 1b'); assert.equal(updated.revision, 2)
  const module = store.createBoardObject({ operationId:'module-create', actor:'user', kind:'module', object:{ id:'module-1', scope:'personal:user', name:'Billing', status:'planned' } })
  assert.equal(module.status, 'planned')
  assert.deepEqual(store.listBoardObjects('cycle', 'personal:user').map(item => item.id), ['cycle-1'])
  assert.deepEqual(store.listBoardObjects('module', 'personal:user').map(item => item.id), ['module-1'])
  const card = command(store, 'card', 'card-details', 'user', { cycleId:'cycle-1', moduleIds:['module-1'] })
  assert.equal(card.cycleId, 'cycle-1'); assert.deepEqual(card.moduleIds, ['module-1'])
  assert.throws(() => store.updateBoardObject({ operationId:'cycle-stale', actor:'user', kind:'cycle', id:'cycle-1', expectedRevision:1, value:{ name:'stale' } }), /revision conflict/)
  assert.throws(() => store.createBoardObject({ operationId:'cycle-bad', actor:'user', kind:'cycle', object:{ id:'cycle-2', scope:'personal:user', name:'Bad', startDate:'2028-02-02' } }), /invalid cycle dates/)
})

test('typed relations validate and persist on a card', t => {
  const { store } = fixture(t); create(store, 'card'); create(store, 'other')
  const linked = command(store, 'card', 'card-details', 'user', { relations:[{type:'relates_to',taskId:'other'},{type:'blocks',taskId:'other'}] })
  assert.deepEqual(linked.relations, [{type:'relates_to',taskId:'other'},{type:'blocks',taskId:'other'}])
  assert.equal(store.get('card').relations.length, 2)
  for (const relations of [[{type:'unknown',taskId:'other'}],[{type:'relates_to',taskId:'card'}],[{type:'relates_to',taskId:'other'},{type:'relates_to',taskId:'other'}],[{type:'relates_to',taskId:''}]]) {
    assert.throws(() => command(store, 'card', 'card-details', 'user', { relations }, 'bad-relation-' + Math.random()), /invalid card details/)
  }
  const cleared = command(store, 'card', 'card-details', 'user', { relations:[] }, 'clear-relations')
  assert.deepEqual(cleared.relations, [])
})

test('fixed workflow states can customize label and color', t => {
  const { store } = fixture(t)
  const states = store.listStates('personal:user')
  assert.equal(states.length, 8); assert.equal(states.find(state => state.status === 'working').label, 'In progress'); assert.equal(states[0].revision, 0)
  const updated = store.updateState({ operationId:'state-update', actor:'user', scope:'personal:user', stateId:'working', expectedRevision:0, value:{ label:'Building', color:'#123456' } })
  assert.equal(updated.label, 'Building'); assert.equal(updated.color, '#123456'); assert.equal(updated.revision, 1)
  assert.equal(store.listStates('personal:user').find(state => state.status === 'working').label, 'Building')
  assert.throws(() => store.updateState({ operationId:'state-stale', actor:'user', scope:'personal:user', stateId:'working', expectedRevision:0, value:{ label:'Stale' } }), /revision conflict/)
  assert.throws(() => store.updateState({ operationId:'state-bad', actor:'user', scope:'personal:user', stateId:'working', expectedRevision:1, value:{ color:'red' } }), /invalid state color/)
})

test('custom properties persist and cards carry typed custom values', t => {
  const { store } = fixture(t); create(store, 'card')
  const property = store.createProperty({ operationId:'prop-create', actor:'user', property:{ id:'property-1', scope:'personal:user', name:'Severity', type:'select', options:['Minor','Major'] } })
  assert.equal(property.type, 'select'); assert.deepEqual(property.options, ['Minor','Major'])
  assert.deepEqual(store.listProperties('personal:user').map(item => item.id), ['property-1'])
  const updated = store.updateProperty({ operationId:'prop-update', actor:'user', propertyId:'property-1', expectedRevision:1, value:{ name:'Impact' } })
  assert.equal(updated.name, 'Impact')
  const card = command(store, 'card', 'card-details', 'user', { custom:{ 'property-1':'Major' } })
  assert.deepEqual(card.custom, { 'property-1':'Major' })
  assert.throws(() => command(store, 'card', 'card-details', 'user', { custom:{ 'property-1':{} } }, 'bad-custom'), /invalid card details/)
  assert.throws(() => store.createProperty({ operationId:'prop-bad', actor:'user', property:{ id:'property-2', scope:'personal:user', name:'Bad', type:'select', options:[] } }), /invalid property options/)
})

test('card subscribers are unique, bounded actor ids', t => {
  const { store } = fixture(t); create(store, 'card')
  const subscribed = command(store, 'card', 'card-details', 'user', { subscribers:['owner','reviewer'] })
  assert.deepEqual(subscribed.subscribers, ['owner','reviewer'])
  assert.throws(() => command(store, 'card', 'card-details', 'user', { subscribers:['same','same'] }, 'bad-subs'), /invalid card details/)
  assert.throws(() => command(store, 'card', 'card-details', 'user', { subscribers:[''] }, 'empty-sub'), /invalid card details/)
})

test('intake items are scoped, revision-bound triage records', t => {
  const { store } = fixture(t)
  const item = store.createIntake({ operationId:'intake-create', actor:'user', item:{ id:'intake-1', scope:'personal:user', title:'Customer request', description:'SSO', source:'Email' } })
  assert.equal(item.status, 'pending'); assert.equal(item.title, 'Customer request')
  assert.deepEqual(store.listIntake('personal:user').map(row => row.id), ['intake-1'])
  const accepted = store.updateIntake({ operationId:'intake-accept', actor:'user', intakeId:'intake-1', expectedRevision:1, value:{ status:'accepted' } })
  assert.equal(accepted.status, 'accepted'); assert.equal(accepted.revision, 2)
  assert.throws(() => store.updateIntake({ operationId:'intake-stale', actor:'user', intakeId:'intake-1', expectedRevision:1, value:{ status:'declined' } }), /revision conflict/)
  assert.throws(() => store.createIntake({ operationId:'intake-bad', actor:'user', item:{ id:'intake-2', scope:'personal:user', title:'', source:'Email' } }), /invalid intake title/)
  assert.throws(() => store.updateIntake({ operationId:'intake-bad-status', actor:'user', intakeId:'intake-1', expectedRevision:2, value:{ status:'unknown' } }), /invalid intake status/)
})

test('saved views are scoped, revision-bound configuration objects', t => {
  const { store } = fixture(t)
  const view = store.createView({ operationId:'view-create', actor:'user', view:{ id:'view-1', scope:'personal:user', name:'Urgent', layout:'list', groupBy:'priority', order:'priority', filters:{ priority:'urgent', conditions:[{ field:'priority', operator:'is', value:'urgent' }] }, display:{ estimate:false } } })
  assert.equal(view.name, 'Urgent'); assert.equal(view.layout, 'list'); assert.deepEqual(view.filters, { priority:'urgent', conditions:[{ field:'priority', operator:'is', value:'urgent' }] }); assert.deepEqual(view.display, { estimate:false })
  assert.deepEqual(store.listViews('personal:user').map(item => item.id), ['view-1'])
  const updated = store.updateView({ operationId:'view-update', actor:'user', viewId:'view-1', expectedRevision:1, value:{ name:'Urgent work', access:'private' } })
  assert.equal(updated.name, 'Urgent work'); assert.equal(updated.access, 'private'); assert.equal(updated.revision, 2)
  assert.throws(() => store.updateView({ operationId:'view-stale', actor:'user', viewId:'view-1', expectedRevision:1, value:{ name:'stale' } }), /revision conflict/)
  assert.throws(() => store.createView({ operationId:'view-bad', actor:'user', view:{ id:'view-2', scope:'personal:user', name:'Bad', layout:'grid' } }), /invalid view configuration/)
  assert.throws(() => store.createView({ operationId:'view-bad-filter', actor:'user', view:{ id:'view-3', scope:'personal:user', name:'Bad filter', filters:{ conditions:[{ field:'nope', operator:'is', value:'x' }] } } }), /invalid view filters/)
  assert.deepEqual(store.deleteView({ operationId:'view-delete', actor:'user', viewId:'view-1', expectedRevision:2 }), { id:'view-1', deleted:true })
  assert.deepEqual(store.listViews('personal:user'), [])
})

test('schema v5 is migrated in place without touching existing tasks', t => {
  const { store, path, trackStore } = fixture(t)
  create(store, 'kept')
  store.close()
  const old = new DatabaseSync(path)
  old.exec('DROP TABLE board_objects; DROP TABLE operations; DROP TABLE proposals; DROP TABLE releases; PRAGMA user_version=5')
  old.close()
  const reopened = trackStore(openTaskStore(path, opts))
  assert.equal(reopened.get('kept').title, 'task kept')
  const db = new DatabaseSync(path)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 7)
  for (const table of ['board_objects','operations','proposals','releases']) assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name=?").get(table).n, 1)
  db.close()
})

test('a release publishes when all items complete and starts the next queued release', t => {
  const { store } = fixture(t)
  create(store, 'a'); create(store, 'b')
  const r1 = store.createRelease({ operationId:'rel-a', actor:'user', release:{ id:'r1', scope:'personal:user', name:'v1', version:'1.0.0' } })
  const r2 = store.createRelease({ operationId:'rel-b', actor:'user', release:{ id:'r2', scope:'personal:user', name:'v2', version:'1.1.0' } })
  store.assignRelease({ operationId:'assign-a', actor:'user', releaseId:'r1', expectedReleaseRevision:r1.revision, taskId:'a', expectedTaskRevision:1 })
  store.assignRelease({ operationId:'assign-b', actor:'user', releaseId:'r2', expectedReleaseRevision:r2.revision, taskId:'b', expectedTaskRevision:1 })
  store.queueRelease({ operationId:'queue-b', actor:'user', releaseId:'r2', expectedRevision:r2.revision })
  store.startRelease({ operationId:'start-a', actor:'user', releaseId:'r1', expectedRevision:r1.revision })
  for (const gate of ['docs','artifacts','environment','summary']) {
    const current = store.getRelease('r1')
    store.setReleaseGate({ operationId:`gate-${gate}`, actor:'user', releaseId:'r1', expectedRevision:current.revision, gate, status:'passed', evidence:`${gate} checked` })
  }
  const accept = (taskId, actor, admission) => {
    const action = store.listActions(taskId).find(item => item.state === 'pending')
    const messageId = `msg-${admission}`, intent = { admissionId:`adm-${admission}`, messageId, targetBotId:actor, targetSessionId:`sess-${actor}`,
      payload:{ id:messageId, role:'user', content:[{ type:'text', text:'go' }], source:{ kind:'bot' } } }
    store.claimAction({ operationId:`claim-${admission}`, actor:'scheduler', actionId:action.id, intent })
    store.markAction({ actionId:action.id, actor:'scheduler', expectedState:'claimed', state:'accepted', receipt:'ok' })
    return action
  }
  accept('a', 'owner', 'a-exec')
  store.command({ operationId:'start-work-a', taskId:'a', expectedRevision:store.get('a').revision, actor:'owner', type:'start' })
  store.command({ operationId:'report-a', taskId:'a', expectedRevision:store.get('a').revision, actor:'owner', type:'report',
    value:{ kind:'personal', evidence:'done', environment:'test' } })
  accept('a', 'reviewer', 'a-review')
  store.command({ operationId:'review-a', taskId:'a', expectedRevision:store.get('a').revision, actor:'reviewer', type:'review',
    value:{ evidence:'accepted', result:'pass' } })
  assert.equal(store.get('a').status, 'done')
  assert.equal(store.getRelease('r1').status, 'published')
  assert.equal(store.getRelease('r2').status, 'running')
  assert.equal(store.get('b').status, 'ready')
})

test('archive and unarchive are revision-bound and reversible', t => {
  const { store } = fixture(t)
  create(store, 'archive-me')
  const archived = store.command({ operationId:'archive-1', actor:'user', taskId:'archive-me', expectedRevision:1, type:'archive' })
  assert.ok(archived.archivedAt)
  assert.throws(() => store.command({ operationId:'archive-2', actor:'user', taskId:'archive-me', expectedRevision:archived.revision, type:'archive' }), /already archived/)
  const restored = store.command({ operationId:'unarchive-1', actor:'user', taskId:'archive-me', expectedRevision:archived.revision, type:'unarchive' })
  assert.equal(restored.archivedAt, undefined)
  assert.throws(() => store.command({ operationId:'unarchive-2', actor:'user', taskId:'archive-me', expectedRevision:restored.revision, type:'unarchive' }), /not archived/)
})

test('archived cards leave the scheduler and active work cannot be archived', t => {
  const { store } = fixture(t)
  create(store, 'active'); register(store, 'active')
  const ready = command(store, 'active', 'schedule', 'user', { kind:'personal', reference:'owner approval' })
  assert.equal(ready.status, 'ready')
  assert.equal(store.listSchedule().some(task => task.id === 'active'), true)
  assert.throws(() => command(store, 'active', 'archive', 'user'), /finish or cancel active work/)
  const undone = command(store, 'active', 'unschedule', 'user')
  assert.equal(undone.status, 'waiting')
  assert.equal(store.listActions('active').filter(action => action.state === 'pending').length, 0)
  const proposedAgain = store.command({ operationId:'unschedule-again', actor:'user', taskId:'active', expectedRevision:undone.revision, type:'unschedule' })
  assert.equal(proposedAgain.status, 'proposed')
  assert.equal(proposedAgain.authority, null)
  assert.throws(() => store.command({ operationId:'unschedule-third', actor:'user', taskId:'active', expectedRevision:proposedAgain.revision, type:'unschedule' }), /not scheduled/)
  create(store, 'archived-card')
  command(store, 'archived-card', 'archive', 'user')
  assert.equal(store.listSchedule().some(task => task.id === 'archived-card'), false)
  // Scheduling a card outside the workflow would create an action the scheduler never
  // lists, leaving it ready but undeliverable.
  assert.throws(() => command(store, 'archived-card', 'schedule', 'user', { kind:'personal', reference:'owner approval' }), /not schedulable/)
})

test('a release item cannot be archived while the release is active', t => {
  const { store } = fixture(t)
  create(store, 'release-card')
  const release = store.createRelease({ operationId:'archive-release', actor:'user', release:{ id:'archive-r1', scope:'personal:user', name:'v1', version:'1.0.0' } })
  store.assignRelease({ operationId:'archive-assign', actor:'user', releaseId:'archive-r1', expectedReleaseRevision:release.revision, taskId:'release-card', expectedTaskRevision:1 })
  assert.throws(() => command(store, 'release-card', 'archive', 'user'), /remove the card from its release/)
})

test('a working feature is reported once every item is done', t => {
  const { store } = fixture(t)
  const roomTask = (id, extra = {}) => ({ ...task(id), scope:'room:room', ...extra })
  store.create({ operationId:'create-parent', actor:'user', task:roomTask('parent', { type:'feature' }) })
  store.create({ operationId:'create-child', actor:'user', task:roomTask('child', { parentTaskId:'parent', type:'development' }) })
  register(store, 'child')
  command(store, 'child', 'schedule', 'user', { kind:'personal', reference:'owner approval' })
  accept(store, 'child', 'execute')
  command(store, 'child', 'start', 'owner')
  register(store, 'parent')
  command(store, 'parent', 'schedule', 'user', { kind:'personal', reference:'owner approval' })
  accept(store, 'parent', 'execute')
  command(store, 'parent', 'start', 'owner')
  assert.equal(store.get('parent').status, 'working')

  command(store, 'child', 'report', 'owner', evidence)
  accept(store, 'child', 'review')
  command(store, 'child', 'review', 'reviewer', { evidence:'independent review', result:'pass' })
  assert.equal(store.get('child').status, 'done')

  const parent = store.get('parent')
  assert.equal(parent.status, 'reported')
  assert.equal(parent.blocked, null)
  assert.match(parent.evidence.evidence, /child/)
  assert.ok(store.listActions('parent').some(action => action.kind === 'review' && action.state === 'pending'))
})

test('task IDs reject case-insensitive duplicates across the board', t => {
  const { store } = fixture(t)
  store.create({ operationId:'create-upper', actor:'user', task:task('T-FE-0001') })
  assert.throws(() => store.create({ operationId:'create-lower', actor:'user', task:task('t-fe-0001') }), /task id exists/)
})

test('child start promotes a ready parent to working and all children done promotes a ready parent to reported', t => {
  const { store } = fixture(t)
  const roomTask = (id, extra = {}) => ({ ...task(id), scope:'room:room', ...extra })
  store.create({ operationId:'p-create', actor:'user', task:roomTask('T-FEAT-0001', { type:'feature' }) })
  store.create({ operationId:'c1-create', actor:'user', task:roomTask('T-SUB-FEAT-0001', { parentTaskId:'T-FEAT-0001', type:'development' }) })
  store.create({ operationId:'c2-create', actor:'user', task:roomTask('T-SUB-FEAT-0002', { parentTaskId:'T-FEAT-0001', type:'test' }) })
  for (const id of ['T-FEAT-0001', 'T-SUB-FEAT-0001', 'T-SUB-FEAT-0002']) {
    register(store, id)
    command(store, id, 'schedule', 'user', { kind:'personal', reference:'owner approval' }, `sched-${id}`)
  }
  accept(store, 'T-SUB-FEAT-0001', 'execute')
  command(store, 'T-SUB-FEAT-0001', 'start', 'owner')
  assert.equal(store.get('T-FEAT-0001').status, 'working')
  assert.equal(store.listActions('T-FEAT-0001').some(action => action.kind === 'execute' && action.state === 'pending'), false)

  command(store, 'T-SUB-FEAT-0001', 'report', 'owner', evidence)
  accept(store, 'T-SUB-FEAT-0001', 'review')
  command(store, 'T-SUB-FEAT-0001', 'review', 'reviewer', { evidence:'independent review', result:'pass' })
  assert.equal(store.get('T-FEAT-0001').status, 'working')
  finish(store, 'T-SUB-FEAT-0002')
  assert.equal(store.get('T-FEAT-0001').status, 'reported')
  assert.ok(store.listActions('T-FEAT-0001').some(action => action.kind === 'review' && action.state === 'pending'))
})
