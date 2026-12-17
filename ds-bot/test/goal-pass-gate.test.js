import assert from 'node:assert/strict'
import test from 'node:test'
import { markTasks, passGoal, reworkGoal, taskGoal } from '../src/host/goals.js'

const members = { Writer: { id: 'writer' }, Tester: { id: 'tester' } }
const memberOf = name => members[name]
const names = Object.keys(members)
const task = (id, botId, status = 'pending') => ({ id, botId, task: 'T-' + id, status })
const room = (tasks) => ({
  id: 'room-1',
  name: 'Ops',
  goal: {
    status: 'active', current: 0, revision: 1, updatedAt: 1000,
    stages: [{ id: 's1', title: 'Draft', acceptance: 'Inspect each result', status: 'active', tasks }],
  },
})

const edit = (r, input, at) => taskGoal(r, input, 'admin', memberOf, names, at)
const pass = (r, at) => passGoal(r, { evidence: 'Independently inspected current results' }, 'admin', at)

test('pass rejects an unreported task even when another has a current result', () => {
  const r = room([task('t1', 'writer'), task('t2', 'tester')])
  assert.ok(edit(r, { task_id: 't2', status: 'reported', note: 'Observed the current test receipt' }, 2000).goal)
  assert.match(pass(r, 3000).error, /1 task\(s\) not reported yet.*T-t1/)
  assert.equal(r.goal.current, 0)
})

for (const status of ['reported', 'done']) {
  test(`a bare ${status} transition is audit, not task evidence`, () => {
    const r = room([task('t1', 'writer')])
    assert.ok(edit(r, { task_id: 't1', status }, 2000).goal)
    assert.match(r.goal.stages[0].tasks[0].goalBoardReplies[0].text, /Status updated/)
    assert.match(pass(r, 3000).error, /1 task\(s\) without evidence.*T-t1/)
    assert.ok(edit(r, { task_id: 't1', note: 'Read the exact current fixture receipt' }, 4000).goal)
    assert.equal(pass(r, 5000).error, undefined)
  })
}

test('a result from before rework remains visible but cannot pass a new attempt', () => {
  const t = task('t1', 'writer')
  const r = room([t])
  assert.ok(edit(r, { task_id: 't1', status: 'reported', note: 'Attempt 1 receipt' }, 2000).goal)
  assert.ok(reworkGoal(r, { reason: 'Missing edited source' }, 'admin', memberOf, names, 3000).goal)
  assert.equal(markTasks(r, 'writer', 'pending', 'working', undefined, 4000), true)
  assert.equal(markTasks(r, 'writer', 'working', 'reported', undefined, 5000), true)
  assert.equal(t.status, 'reported')
  assert.ok(t.goalBoardReplies.some(reply => reply.text.includes('Attempt 1 receipt')))
  assert.match(pass(r, 6000).error, /without evidence/)
  assert.ok(edit(r, { task_id: 't1', note: 'Attempt 2 receipt records both artifacts' }, 7000).goal)
  assert.equal(pass(r, 8000).error, undefined)
})

test('cleared evidence and notes tagged to a previous status do not count', () => {
  const r = room([task('t1', 'writer')])
  assert.ok(edit(r, { task_id: 't1', status: 'working', note: 'Work started; result pending' }, 2000).goal)
  assert.ok(edit(r, { task_id: 't1', status: 'reported' }, 3000).goal)
  assert.match(pass(r, 4000).error, /without evidence/)
  assert.ok(edit(r, { task_id: 't1', note: 'Current returned artifact' }, 5000).goal)
  assert.ok(edit(r, { task_id: 't1', note: '' }, 6000).goal)
  assert.match(pass(r, 7000).error, /without evidence/)
})

test('one task receipt does not credit a second task for the same legacy owner', () => {
  const r = room([task('t1', 'writer'), task('t2', 'writer')])
  assert.match(edit(r, { bot: 'Writer', status: 'reported', note: 'Unknown target' }, 2000).error, /task_id/)
  for (const id of ['t1', 't2']) assert.ok(edit(r, { task_id: id, status: 'reported' }, 3000).goal)
  assert.ok(edit(r, { task_id: 't1', note: 'Unique receipt for t1' }, 4000).goal)
  assert.match(pass(r, 5000).error, /1 task\(s\) without evidence.*T-t2/)
  assert.ok(edit(r, { task_id: 't2', note: 'Separate receipt for t2' }, 6000).goal)
  assert.equal(pass(r, 7000).error, undefined)
  assert.equal(r.goal.current, 1)
  assert.deepEqual(r.goal.stages[0].tasks.map(t => t.status), ['done', 'done'])
})
