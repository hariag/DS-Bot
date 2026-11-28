import { test } from 'node:test'
import assert from 'node:assert/strict'
import { boardList } from '../../src/host/board-query.js'

const rooms = { a: { members: ['one', 'two'] }, b: { members: ['two'] } }
const bots = { one: {}, two: {}, secret: { private: true } }
const tasks = [
  { id: 'a1', revision: 1, title: 'Group A', status: 'working', owner: 'one', reviewer: 'two', scope: 'room:a', dependencies: ['a2', 'b1', 'private'] },
  { id: 'a2', revision: 1, title: 'Review', status: 'reported', owner: 'two', reviewer: 'one', scope: 'room:a', dependencies: [] },
  { id: 'b1', revision: 1, title: 'Group B', status: 'waiting', owner: 'two', reviewer: 'two', scope: 'room:b', dependencies: [] },
  { id: 'private', revision: 1, title: 'Secret', status: 'ready', owner: 'secret', reviewer: 'user', scope: 'personal:secret', dependencies: [] },
  { id: 'mine', revision: 1, title: 'Personal', status: 'ready', owner: 'one', reviewer: 'user', scope: 'personal:one', dependencies: [] },
]
const list = (scope, principal, roster = rooms) => boardList({ scope, principal, rooms: roster, bots, tasks, revision: 7 })

test('a Bot sees its own personal items and both execution and review tasks from its rooms', () => {
  const view = list({ kind: 'personal', id: 'one' }, { kind: 'bot', id: 'one' })
  assert.deepEqual(view.tasks.map(t => t.id), ['a1', 'a2', 'mine'])
  assert.deepEqual(view.tasks[0].dependencies, ['a2'])
  assert.deepEqual(view.capabilities.commands, {})
})

test('typed relations are filtered to visible work items', () => {
  const scoped = [
    { id:'a1', revision:1, title:'Group A', status:'working', owner:'one', reviewer:'two', scope:'room:a', dependencies:[], relations:[{type:'relates_to',taskId:'a2'},{type:'blocks',taskId:'private'}] },
    { id:'a2', revision:1, title:'Review', status:'reported', owner:'two', reviewer:'one', scope:'room:a', dependencies:[], relations:[] },
  ]
  const view = boardList({ scope:{ kind:'room', id:'a' }, principal:{ kind:'user' }, rooms, bots, tasks:scoped })
  assert.deepEqual(view.tasks[0].relations, [{type:'relates_to',taskId:'a2'}])
})

test('priority, start date and estimate project with defaults for old cards', () => {
  const scoped = [
    { id:'a1', revision:1, title:'Group A', status:'working', owner:'one', reviewer:'two', scope:'room:a', dependencies:[], priority:'high', startDate:'2028-02-01', estimate:5 },
    { id:'a2', revision:1, title:'Review', status:'reported', owner:'two', reviewer:'one', scope:'room:a', dependencies:[] },
  ]
  const view = boardList({ scope:{ kind:'room', id:'a' }, principal:{ kind:'user' }, rooms, bots, tasks:scoped })
  assert.deepEqual({ priority:view.tasks[0].priority, startDate:view.tasks[0].startDate, estimate:view.tasks[0].estimate }, { priority:'high', startDate:'2028-02-01', estimate:5 })
  assert.deepEqual({ priority:view.tasks[1].priority, startDate:view.tasks[1].startDate, estimate:view.tasks[1].estimate }, { priority:'none', startDate:null, estimate:null })
})

test('a group member cannot query another Bot or a group they do not belong to', () => {
  assert.throws(() => list({ kind: 'personal', id: 'secret' }, { kind: 'bot', id: 'one' }), /not available/)
  assert.throws(() => list({ kind: 'room', id: 'b' }, { kind: 'bot', id: 'one' }), /not available/)
})

test('membership is checked on every query and immediately removes group work', () => {
  const view = list({ kind: 'personal', id: 'one' }, { kind: 'bot', id: 'one' }, { a: { members: ['two'] }, b: rooms.b })
  assert.deepEqual(view.tasks.map(t => t.id), ['mine'])
})

test('the authenticated instance user can view a room or a Bot, never by changing Bot identity', () => {
  const view = list({ kind: 'room', id: 'a' }, { kind: 'user' })
  assert.deepEqual(view.tasks.map(t => t.id), ['a1', 'a2'])
  assert.deepEqual(view.tasks[0].dependencies, ['a2'])
  assert.equal(list({ kind: 'personal', id: 'one' }, { kind: 'user' }).tasks.length, 3)
})

test('retired boards use persisted room tasks as an owner-only recovery scope', () => {
  const scope = { kind:'room', id:'a' }, survivingRooms = { b:rooms.b }
  const result = list(scope, { kind:'user' }, survivingRooms)
  assert.equal(result.retired, true)
  assert.deepEqual(result.tasks.map(task => task.id), ['a1', 'a2'])
  assert.ok(result.tasks.every(task => task.retiredRoom === true))
  assert.throws(() => list(scope, { kind:'bot', id:'one' }, survivingRooms), /not available/)
  assert.throws(() => list({kind:'room',id:'never-existed'}, {kind:'user'}, survivingRooms), /not available/)
  assert.deepEqual(list({kind:'personal',id:'one'}, {kind:'bot',id:'one'}, survivingRooms).tasks.map(task => task.id), ['mine'])
})

test('object prototype keys are not valid roster identities', () => {
  assert.throws(() => list({ kind: 'room', id: '__proto__' }, { kind: 'user' }), /not available/)
  assert.throws(() => list({ kind: 'personal', id: '__proto__' }, { kind: 'user' }), /not available/)
})

test('cards are ordered by position with legacy cards first, and completion is visible', () => {
  const scoped = [
    { id:'new-b', revision:1, title:'B', status:'working', owner:'one', reviewer:'two', scope:'room:a', dependencies:[], position:'r' },
    { id:'legacy-b', revision:1, title:'Legacy B', status:'working', owner:'one', reviewer:'two', scope:'room:a', dependencies:[] },
    { id:'new-a', revision:1, title:'A', status:'working', owner:'one', reviewer:'two', scope:'room:a', dependencies:[], position:'i', dueComplete:true },
    { id:'legacy-a', revision:1, title:'Legacy A', status:'working', owner:'one', reviewer:'two', scope:'room:a', dependencies:[] },
  ]
  const view = boardList({ scope:{ kind:'room', id:'a' }, principal:{ kind:'user' }, rooms, bots, tasks:scoped })
  assert.deepEqual(view.tasks.map(task => task.id), ['legacy-a', 'legacy-b', 'new-a', 'new-b'])
  assert.equal(view.tasks[2].dueComplete, true)
  assert.equal(view.tasks[3].dueComplete, false)
})
test('a status-only share never reveals card description, due date, labels or checklist', () => {
  const source={...tasks[0],description:'private details',dueDate:'2028-02-29',labels:['private'],checklist:[{id:'x',text:'private',checked:false}],shares:[{id:'grant',taskId:'a1',targetRoomId:'b',fields:['status'],revoked:false}]}
  const view=boardList({scope:{kind:'room',id:'b'},principal:{kind:'user'},rooms,bots,tasks:[source],verifyShare:()=>true})
  assert.equal(view.tasks.length,1)
  assert.deepEqual(view.tasks[0],{id:'a1',title:'Shared task',status:'working',shared:true})
})

test('a card cover id is exposed in the board projection and defaults to null', () => {
  const scoped = [
    { id:'covered', revision:1, title:'Covered', status:'working', owner:'one', reviewer:'two', scope:'room:a', dependencies:[], coverImageId:'image-1' },
    { id:'plain', revision:1, title:'Plain', status:'working', owner:'one', reviewer:'two', scope:'room:a', dependencies:[] },
  ]
  const view = boardList({ scope:{ kind:'room', id:'a' }, principal:{ kind:'user' }, rooms, bots, tasks:scoped })
  assert.equal(view.tasks.find(task => task.id === 'covered').coverImageId, 'image-1')
  assert.equal(view.tasks.find(task => task.id === 'plain').coverImageId, null)
})

test('progress and parent links follow direct room visibility and stay out of shared projections', () => {
  const family = [
    {...tasks[0], id:'feature', owner:'two', reviewer:'user', type:'feature'},
    {...tasks[0], id:'item', owner:'one', reviewer:'two', parentTaskId:'feature', status:'working',
      progress:{summary:'Verified target',next:'Review result',actor:'one',at:100},
      shares:[{id:'share',taskId:'item',targetRoomId:'b',fields:['status']}]},
  ]
  const view = (scope,principal) => boardList({scope,principal,rooms,bots,tasks:family,verifyShare:()=>true}).tasks
  const direct = view({kind:'room',id:'a'}, {kind:'bot',id:'two'}).find(task => task.id === 'item')
  assert.equal(direct.parentTaskId,'feature'); assert.deepEqual(direct.progress,family[1].progress)
  const personal = view({kind:'personal',id:'one'}, {kind:'bot',id:'one'})
  assert.equal(personal[0].parentTaskId,undefined)
  const shared = view({kind:'room',id:'b'}, {kind:'user'})[0]
  assert.equal(shared.parentTaskId,undefined); assert.equal(shared.progress,undefined); assert.equal(shared.comments,undefined)
})
