import assert from 'node:assert/strict'
import test from 'node:test'
import { installPlaneBlockerWaits } from '../src/host/plane-blocker-waits.js'

const scope = { baseUrl: 'https://plane.example', workspace: 'work', projectId: 'project' }
const wait = { roomId: 'room', projectKey: 'raw-scope', taskId: 'step', actionKey: 'action', taskRevision: 'r1', evidenceKey: 'support', blockers: ['parent'] }
const item = (id, state) => ({ id, state })
const inventory = (blocker = item('parent', 'done'), task = item('step', 'running')) => ({
  ...scope, items: [task, blocker].filter(Boolean),
  states: { done: { group: 'Completed' }, running: { group: 'started' }, cancelled: { group: 'Cancelled' } },
})

test('a scoped transition schedules one fresh native review with the original step evidence', async () => {
  const requests = []
  const rt = {
    resolvePlaneBlockerWaitScope: () => scope,
    requestPlaneReviewWake: async request => { requests.push(request); return { status: 'scheduled' } },
  }
  const observe = installPlaneBlockerWaits(rt, { now: () => 5_000 })
  rt.rememberPlaneBlockerWait(wait)
  await observe(inventory(item('parent', 'running')), () => true)
  await observe(inventory(item('parent', 'cancelled')), () => true)
  await observe(inventory({ ...item('parent', 'done'), project_id: 'foreign' }), () => true)
  await observe({ ...inventory(), workspace: 'other' }, () => true)
  await observe(inventory(), () => false)
  assert.deepEqual(requests, [])
  await observe(inventory(), () => true)
  rt.rememberPlaneBlockerWait(wait)
  await observe(inventory(), () => true)
  const { blockers, ...identity } = wait
  assert.deepEqual(requests, [{ ...identity, notBefore: 6_000 }])
})

test('a pending native review is withdrawn if the step was forgotten or its room rebounded during scheduling', async () => {
  const cancellations = []
  let bound = true
  let finish
  let calls = 0
  const rt = {
    resolvePlaneBlockerWaitScope: () => bound ? scope : undefined,
    requestPlaneReviewWake: () => { calls++; return new Promise(resolve => { finish = resolve }) },
    cancelPlaneReviewWake: request => { cancellations.push(request) },
  }
  const observe = installPlaneBlockerWaits(rt)
  rt.rememberPlaneBlockerWait(wait)
  const observation = observe(inventory(), () => true)
  await observe(inventory(), () => true)
  assert.equal(calls, 1)
  bound = false
  rt.forgetPlaneBlockerWait({ roomId: 'room', taskId: 'step', actionKey: 'action' })
  finish({ status: 'pending' })
  await observation
  assert.equal(cancellations[0].evidenceKey, 'support')
  bound = true
  await observe(inventory(), () => true)
  assert.equal(calls, 1)
})

test('an authoritative terminal task read drops an outstanding blocker wait', async () => {
  let calls = 0
  const rt = {
    resolvePlaneBlockerWaitScope: () => scope,
    requestPlaneReviewWake: async () => { calls++; return { status: 'scheduled' } },
  }
  const observe = installPlaneBlockerWaits(rt)
  rt.rememberPlaneBlockerWait(wait)
  await observe(inventory(item('parent', 'done'), item('step', 'cancelled')), () => true)
  await observe(inventory(), () => true)
  assert.equal(calls, 0)
})
