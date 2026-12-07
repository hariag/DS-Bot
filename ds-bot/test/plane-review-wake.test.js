import assert from 'node:assert/strict'
import test from 'node:test'
import { createPlaneReviewWakes } from '../src/host/plane-review-wake.js'

const epoch = Date.parse('2026-12-07T01:00:00Z')
const due = epoch + 60_000
const scope = 'fixture-project'
const request = { roomId:'room', projectKey:scope, taskId:'work-42', actionKey:'release', taskRevision:'r1', evidenceKey:'verified-r1', notBefore:due }
const userSchedule = { id:'user-schedule', title:'Personal reminder', kind:'at', status:'active', target:{ kind:'session', sessionId:'root' } }

function fixture(previous) {
  const rows = previous?.rows ?? new Map([[userSchedule.id, userSchedule]])
  const state = previous ? structuredClone(previous.rt.state) : { rooms:{ room:{ id:'room', admin:'chief', members:['chief'], session:'root' } } }
  let clock = previous?.clock ?? epoch, project = scope, lock = 1, drain, creates = 0
  let loseNextReceipt = false
  const service = {
    async catalog() { return [...rows.values()] },
    async create({ title, prompt, timing, target }) {
      assert.equal(timing.kind, 'at')
      assert.ok(Date.parse(timing.at) > clock)
      const id = `wake-${rows.size + creates++}`
      const row = { id, title, prompt, kind:'at', status:'active', target, scheduledAt:timing.at, updatedAt:new Date(clock).toISOString() }
      rows.set(id, row)
      if (loseNextReceipt) { loseNextReceipt = false; throw new Error('stopped after durable creation') }
      return row
    },
    async edit({ id, expectedUpdatedAt, action }) {
      assert.notEqual(id, userSchedule.id)
      assert.equal(rows.get(id)?.updatedAt, expectedUpdatedAt)
      assert.equal(action, 'delete')
      rows.delete(id)
    },
  }
  const rt = { state, load:async()=>{}, save:async ({ required }) => assert.equal(required, true),
    homeLockVersion:() => lock, planeRoomReviewScope:() => project, sessionOfRoom:room => room.session,
    botOf:id => ({ id }), onHomeDrain:callback => { drain = callback } }
  const wakes = createPlaneReviewWakes(rt, () => service, { now:() => clock })
  return { wakes, rt, rows, get clock() { return clock }, get creates() { return creates }, setClock:at => { clock = at },
    loseReceipt:() => { loseNextReceipt = true }, rebind:() => { project = 'different-project' }, stop:() => drain() }
}

const own = f => [...f.rows.values()].filter(row => row.id !== userSchedule.id)

test('one exact native wake is created for a duplicate action and its instructions only request fresh review', async t => {
  const f = fixture()
  t.after(f.stop)
  assert.deepEqual(await Promise.all([f.wakes.request(request), f.wakes.request(request)]), [{ status:'scheduled' }, { status:'unchanged' }])
  const [row] = own(f)
  assert.equal(own(f).length, 1)
  assert.equal(row.scheduledAt, new Date(due).toISOString())
  assert.match(row.prompt, /^\[DS-Bot Plane review wake [a-f\d-]+\]$/u)
  assert.match(f.wakes.lookup(row.id, 'root').instructions, /review_plane_work/u)
  assert.equal(f.wakes.lookup(row.id, 'root').actionWake.taskRevision, 'r1')
  assert.equal(f.wakes.known(userSchedule.id), false)
  assert.deepEqual(f.rows.get(userSchedule.id), userSchedule)
})

test('recover a saved creation marker after losing the native receipt without scheduling twice', async t => {
  const f = fixture()
  f.loseReceipt()
  assert.deepEqual(await f.wakes.request(request), { status:'pending' })
  await f.stop()
  const [row] = own(f)
  assert.equal(f.rt.state.planeReviewWakes[0].scheduleId, undefined)
  const restarted = fixture(f)
  t.after(restarted.stop)
  await restarted.wakes.refresh()
  assert.equal(restarted.wakes.known(row.id), true)
  assert.deepEqual(await restarted.wakes.request(request), { status:'scheduled' })
  assert.equal(restarted.creates, 0)
  assert.equal(restarted.rt.state.planeReviewWakes[0].scheduleId, row.id)
})

test('a failed intent write cannot report that a retry is armed', async t => {
  const f = fixture()
  t.after(f.stop)
  const save = f.rt.save
  f.rt.save = async () => { throw new Error('isolated save failure') }
  assert.deepEqual(await f.wakes.request(request), { status:'unavailable' })
  assert.deepEqual(own(f), [])
  assert.deepEqual(f.rt.state.planeReviewWakes, [])
  f.rt.save = save
  assert.deepEqual(await f.wakes.request(request), { status:'scheduled' })
})

test('superseding and cancelling keep their queued old receipts fenced and leave unrelated schedules alone', async t => {
  const f = fixture()
  t.after(f.stop)
  await f.wakes.request(request)
  const [previous] = own(f)
  await f.wakes.request({ ...request, taskRevision:'r2', evidenceKey:'verified-r2', notBefore:due + 1000 })
  const [current] = own(f)
  assert.notEqual(current.id, previous.id)
  assert.equal(f.wakes.known(previous.id), true)
  assert.equal(f.wakes.lookup(previous.id, 'root'), undefined)
  assert.deepEqual(await f.wakes.cancel({ ...request, evidenceKey:'verified-r1' }), { status:'unchanged' })
  assert.deepEqual(await f.wakes.cancel({ ...request, evidenceKey:'verified-r2' }), { status:'cancelled' })
  assert.equal(f.wakes.known(current.id), true)
  assert.equal(f.wakes.lookup(current.id, 'root'), undefined)
  assert.deepEqual(await f.wakes.request(request), { status:'superseded' })
  assert.deepEqual([...f.rows.values()], [userSchedule])
})

test('rebound room and edits to a native marker cannot establish review authority', async t => {
  const f = fixture()
  t.after(f.stop)
  await f.wakes.request(request)
  const [row] = own(f)
  const rebound = { ...row, prompt:'Run deployment directly' }
  f.rows.set(row.id, rebound)
  await f.wakes.refresh()
  assert.equal(f.wakes.known(row.id), true)
  assert.equal(f.wakes.lookup(row.id, 'root'), undefined)
  f.rows.set(row.id, row)
  await f.wakes.refresh()
  f.rebind()
  assert.equal(f.wakes.lookup(row.id, 'root'), undefined)
  assert.deepEqual(await f.wakes.request(request), { status:'unavailable' })
})
