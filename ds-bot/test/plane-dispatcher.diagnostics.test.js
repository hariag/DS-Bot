import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { install } from '../src/host/plane-dispatcher.js'

const makeItem = (sequence_id, state = 'todo', extra = {}) => ({
  id: `card-${sequence_id}`,
  sequence_id,
  state,
  description_html: '负责人：Engineer',
  ...extra,
})

function setup(t, { enabled = true, mode = 'shadow', items = [], labels = [], fetchError, runtime,
  roles = { Engineer: 'Engineering Bot', Operations: 'Missing Bot' } } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'plane-diagnostics-'))
  const dir = join(home, 'plane-dispatcher')
  mkdirSync(dir)
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    enabled, mode, tickMs: 100_000, planePollMs: 100_000,
    baseUrl: 'https://mock.example', workspace: 'workspace', projectId: 'project', projectIdentifier: 'PROJ',
    roles,
    gates: { blockedCards: ['PROJ-4'], skipText: [] },
    followup: { maxPerTick: 1, roomName: 'VoiceInsight 项目组', sender: '项目经理' },
  }))
  const states = [
    { id: 'todo', group: 'unstarted' },
    { id: 'started', group: 'started' },
    { id: 'done', group: 'completed' },
  ]
  let fetchCalls = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = async url => {
    fetchCalls++
    const error = typeof fetchError === 'function' ? fetchError(fetchCalls) : fetchError
    if (error) throw error
    return { ok: true, json: async () => ({ results: String(url).includes('/states/') ? states : (String(url).includes('/labels/') ? labels : items) }) }
  }
  let stop
  t.after(() => {
    stop?.()
    globalThis.fetch = originalFetch
    rmSync(home, { recursive: true, force: true })
  })
  const rt = {
    home, secretValue: () => 'mock-placeholder',
    onHomeDrain: callback => { stop = callback },
    findBot: name => name === 'Engineering Bot' ? { id: 'engineering' } : undefined,
    ...runtime,
  }
  install(rt)
  const log = () => readFileSync(join(dir, 'dispatcher.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const status = () => JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'))
  return { tick: rt.planeDispatcherTick, log, status, dir, fetchCalls: () => fetchCalls }
}

test('rotates the complete decision log while retaining the two newest archives and the current tick', async t => {
  const f = setup(t)
  const path = join(f.dir, 'dispatcher.jsonl')
  await f.tick()
  writeFileSync(`${path}.1`, '{"previous":true}\n')
  writeFileSync(`${path}.2`, '{"oldest":true}\n')
  const limit = 32 * 1024 * 1024
  truncateSync(path, limit)
  await f.tick()
  assert.equal(statSync(`${path}.1`).size, limit)
  assert.equal(readFileSync(`${path}.2`, 'utf8'), '{"previous":true}\n')
  assert.equal(f.log().length, 1)
  assert.equal(f.log()[0].dispatchDecision, 'no-eligible-cards')
})

test('shadow explains each eligible, excluded and follow-up card without attempting delivery', async t => {
  const updated_at = new Date(Date.now() - 60 * 60_000).toISOString()
  const f = setup(t, { items: [
    makeItem(1), makeItem(2, 'todo', { parent: 'card-1' }), makeItem(3, 'done'), makeItem(4), makeItem(5, 'unknown'),
    makeItem(6, 'started', { updated_at }), makeItem(7, 'started', { updated_at }),
    makeItem(8, 'started', { updated_at, description_html: '负责人：Operations' }),
    makeItem(9, 'started', { updated_at: new Date().toISOString() }),
  ] })
  await f.tick()
  const [entry] = f.log()
  assert.equal(entry.decision, 'observe-only')
  assert.equal(entry.dispatchDecision, 'observe-only')
  assert.equal(entry.followupDecision, 'observe-only')
  assert.equal(entry.plane.source, 'poll')
  assert.equal(entry.plane.pages, 1)
  assert.equal(entry.plane.fetched, 9)
  assert.deepEqual(entry.eligibility, {
    terminal: 1, active: 4,
    excluded: [{ id: 'PROJ-1', reason: 'parent-card' }, { id: 'PROJ-5', reason: 'state-not-found' }],
  })
  assert.deepEqual(entry.ready.map(row => row.id), ['PROJ-2'])
  assert.equal(entry.ready[0].outcome, 'observe-only')
  assert.deepEqual(entry.skipped, [{ id: 'PROJ-4', reason: 'blocked:list' }])
  assert.deepEqual(entry.followupChecks.map(({ id, outcome }) => [id, outcome]), [
    ['PROJ-6', 'selected'], ['PROJ-7', 'per-tick-limit'], ['PROJ-8', 'missing-bot'], ['PROJ-9', 'below-idle-threshold'],
  ])
  assert.equal(entry.dispatched, undefined)
  assert.equal(entry.nudgeAttempts, undefined)
})

test('reports missing cached Plane data after a transport error and keeps the error safe', async t => {
  const f = setup(t, { fetchError: new Error('mock private transport detail', { cause: { code: 'ECONNRESET' } }) })
  await f.tick()
  assert.equal(f.fetchCalls(), 2)
  await f.tick()
  const [failed, waiting] = f.log()
  assert.equal(failed.decision, 'error')
  assert.equal(failed.stage, 'plane-states')
  assert.equal(failed.error, 'fetch failed (ECONNRESET)')
  assert.equal(waiting.decision, 'waiting-for-plane')
  assert.equal(waiting.plane.lastOkAt, null)
  assert.equal(waiting.error, failed.error)
  assert.equal(f.fetchCalls(), 2)
  assert.ok(!JSON.stringify(f.log()).includes('mock private transport detail'))
})

test('reports only allowlisted nested transport labels in the Plane log and status', async t => {
  const privateText = 'https://user:private-value@hidden.test/?token=secret-value'
  const inner = new Error(privateText, { cause: { code: 'EAI_AGAIN', address: 'hidden.test' } })
  const aggregate = new AggregateError([
    inner,
    { code: 'ENETUNREACH', address: '198.51.100.5' },
    { code: 'ERR_TLS_CERT_ALTNAME_INVALID', message: privateText },
    { code: 'not-a-known-code', headers: { 'X-API-Key': 'secret-value' } },
    { code: 'UND_ERR_CONNECT_TIMEOUT' },
    { code: 'EAI_AGAIN' },
  ], privateText)
  const cases = [
    ['nested aggregate', new TypeError(privateText, { cause: new Error(privateText, { cause: aggregate }) }),
      'fetch failed (ENETUNREACH, ERR_TLS_CERT_ALTNAME_INVALID, UND_ERR_CONNECT_TIMEOUT, EAI_AGAIN)'],
    ['aborted', new DOMException(privateText, 'AbortError'), 'fetch failed (AbortError)'],
    ['timed out', new TypeError(privateText, { cause: new DOMException(privateText, 'TimeoutError') }), 'fetch failed (TimeoutError)'],
  ]
  for (const [name, fetchError, expected] of cases) {
    await t.test(name, async child => {
      const f = setup(child, { fetchError })
      await f.tick()
      const [failed] = f.log()
      const status = f.status()
      assert.equal(failed.stage, 'plane-states')
      assert.equal(failed.error, expected)
      assert.equal(status.lastError, expected)
      assert.equal(status.projects[0].lastError, expected)
      const publicOutput = JSON.stringify([failed, status])
      assert.doesNotMatch(publicOutput, /hidden\.test|198\.51\.100\.5|private-value|secret-value|not-a-known-code|X-API-Key/)
      assert.equal(f.fetchCalls(), 1)
    })
  }
})

test('bounds transport inspection for cyclic and oversized errors', async t => {
  const error = new AggregateError(Array.from({ length: 40 }, () => ({ code: 'private-error-detail' })), 'private error text')
  error.cause = error
  error.errors[39] = { code: 'ECONNRESET' }
  const f = setup(t, { fetchError: error })
  await f.tick()
  assert.equal(f.log()[0].stage, 'plane-states')
  assert.equal(f.log()[0].error, 'fetch failed')
  assert.equal(f.status().lastError, 'fetch failed')
})

test('rejects an unrecognized mode before polling or dispatch', async t => {
  const f = setup(t, { mode: 'liv' })
  await f.tick()
  assert.equal(f.log()[0].decision, 'invalid-mode')
  assert.equal(f.fetchCalls(), 0)
})

test('records an explicitly disabled dispatcher without polling Plane', async t => {
  const f = setup(t, { enabled: false })
  await f.tick()
  assert.equal(f.log()[0].decision, 'disabled')
  assert.equal(f.fetchCalls(), 0)
})

test('logs stale inventory and does not evaluate cached candidates after a failed refresh', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-04T10:00:00Z') })
  const f = setup(t, { items: [makeItem(1)], fetchError: calls => calls === 4 ? new Error('offline') : null })
  await f.tick()
  t.mock.timers.tick(100_000)
  await f.tick()
  t.mock.timers.tick(1)
  await f.tick()
  const [first, failed, stale] = f.log()
  assert.equal(first.ready.length, 1)
  assert.equal(failed.decision, 'error')
  assert.equal(stale.decision, 'plane-data-stale')
  assert.equal(stale.plane.fetched, 1)
  assert.equal(stale.ready, undefined)
})

test('shows why a selected live follow-up could not be posted', async t => {
  const f = setup(t, { mode: 'live', items: [makeItem(1, 'started', { updated_at: new Date(0).toISOString() })] })
  await f.tick()
  const [entry] = f.log()
  assert.equal(entry.dispatchDecision, 'no-eligible-cards')
  assert.equal(entry.followupDecision, 'live')
  assert.deepEqual(entry.nudgeAttempts, [{ id: 'PROJ-1', outcome: 'room-not-found' }])
})

test('invites only the Plane work item owner for a progress reply without re-dispatching the card', async t => {
  const owner = { id: 'owner' }
  const sender = { id: 'sender' }
  const room = { id: 'room', name: 'VoiceInsight 项目组', members: [sender.id, owner.id, 'another-bot'] }
  let posted = 0
  let busy = true
  const f = setup(t, {
    mode: 'live',
    items: [makeItem(1, 'started', { updated_at: new Date(0).toISOString() })],
    runtime: {
      state: { rooms: { room } },
      findBot: name => name === 'Engineering Bot' ? owner : sender,
      roomBusyForPatrol: (targetRoom, _message, _session, blocked) => {
        assert.equal(targetRoom, room)
        if (busy) blocked('approval')
        return busy
      },
      postToRoom: async (targetRoom, author, text, options) => {
        posted++
        assert.equal(targetRoom, room)
        assert.equal(author, sender)
        assert.match(text, /PROJ-1.*不要重开工作/u)
        assert.deepEqual(options, { route: { kind: 'invite', to: [owner.id], reason: 'plane_followup' } })
      },
    },
  })
  await f.tick()
  busy = false
  await f.tick()
  await f.tick()
  const [deferred, sent, cooling] = f.log()
  assert.deepEqual(deferred.nudgeAttempts, [{ id: 'PROJ-1', outcome: 'room-busy', busyReason: 'approval' }])
  assert.deepEqual(sent.ready, [])
  assert.equal(sent.nudged, undefined, 'a cold room without a sequence does not prove the owner ran')
  assert.deepEqual(sent.nudgeAttempts, [{ id: 'PROJ-1', route: 'invite', botId: owner.id, outcome: 'post-unconfirmed' }])
  assert.equal(cooling.followupChecks[0].outcome, 'cooldown')
  assert.equal(posted, 1)
})

test('a follow-up never posts into a group whose selected project is different', async t => {
  const owner = { id: 'owner' }
  const sender = { id: 'sender' }
  let selected = 'another-project'
  const f = setup(t, {
    mode: 'live',
    items: [makeItem(1, 'started', { updated_at: new Date(0).toISOString() })],
    runtime: {
      state: { rooms: { group: { id: 'group', name: 'VoiceInsight 项目组', members: [owner.id, sender.id] } } },
      findBot: name => name === 'Engineering Bot' ? owner : sender,
      planeRoomProjectId: roomId => { assert.equal(roomId, 'group'); return selected },
      postToRoom: async () => ({ seq: 8 }),
    },
  })
  await f.tick()
  assert.deepEqual(f.log()[0].nudgeAttempts, [{ id: 'PROJ-1', outcome: 'session-project-mismatch' }])

  selected = 'project'
  await f.tick()
  assert.deepEqual(f.log()[1].nudgeAttempts, [{ id: 'PROJ-1', route: 'invite', botId: owner.id, outcome: 'posted', seq: 8 }])
})

test('unreachable owners do not consume the per-tick follow-up limit', async t => {
  const sender = { id: 'manager' }
  const absent = { id: 'absent' }
  const owner = { id: 'owner' }
  const room = { id: 'room', name: 'VoiceInsight 项目组', members: [sender.id, owner.id] }
  const updated_at = new Date(0).toISOString()
  const bots = { 项目经理: sender, 'Outside Engineer': absent, 'Engineering Bot': owner }
  const invited = []
  const f = setup(t, {
    mode: 'live',
    roles: { Lead: '项目经理', Outside: 'Outside Engineer', Engineer: 'Engineering Bot' },
    items: [
      makeItem(1, 'started', { updated_at, description_html: '负责人：Lead' }),
      makeItem(2, 'started', { updated_at, description_html: '负责人：Outside' }),
      makeItem(3, 'started', { updated_at }),
    ],
    runtime: {
      state: { rooms: { room } },
      findBot: name => bots[name],
      postToRoom: async (_room, _sender, _text, options) => {
        invited.push(...options.route.to)
        return { seq: 8 }
      },
    },
  })

  await f.tick()
  await f.tick()
  const [sent, remaining] = f.log()
  assert.deepEqual(sent.followupChecks.map(({ id, outcome }) => [id, outcome]), [
    ['PROJ-1', 'sender-is-owner'], ['PROJ-2', 'owner-not-in-room'], ['PROJ-3', 'selected'],
  ])
  assert.deepEqual(sent.nudgeAttempts, [
    { id: 'PROJ-1', outcome: 'sender-is-owner' },
    { id: 'PROJ-2', outcome: 'owner-not-in-room' },
    { id: 'PROJ-3', route: 'invite', botId: owner.id, outcome: 'posted', seq: 8 },
  ])
  assert.equal(remaining.followupChecks.find(({ id }) => id === 'PROJ-3').outcome, 'cooldown')
  assert.deepEqual(invited, [owner.id])
})
