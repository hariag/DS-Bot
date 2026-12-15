import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { installRoomScheduleDelivery } from '../src/host/room-schedule-delivery.js'
import { createPlaneReviewWakes } from '../src/host/plane-review-wake.js'
import { openHost } from './inbox-team.js'

const at = '2026-11-19T09:00:00.000Z'
const entry = (id='managed', prompt='Review the board') => ({schedule_id:id,occurrence_at:at,reminder_prompt:prompt})
const single = e => ({id:'message',source:{kind:'schedule'},content:[{type:'text',text:
  '[SCHEDULE REMINDER]\nschedule_id_json: '+JSON.stringify(e.schedule_id)+'\noccurrence_at: '+e.occurrence_at+'\nreminder_prompt_json: '+JSON.stringify(e.reminder_prompt)}]})
const batch = entries => ({id:'batch',source:{kind:'schedule'},content:[{type:'text',text:
  '[SCHEDULE REMINDER BATCH]\nreminders_json: '+JSON.stringify(entries)}]})
const context = {id:'ctx',source:{kind:'runtime-context',form:'snapshot'}}

function fixture(restored, { nativeContext, nativeAgent } = {}) {
  let room=restored ?? {id:'room',admin:'pm',sessions:{pm:'pm-in-room'}},agent
  const state={busy:false,result:'admitted',replaceOnLoad:false}
  const hooks=new Map(),calls=[],native=[],delivered=[],cleanups=[],warnings=[]
  agent=nativeAgent ?? {id:'root',session:{id:'root'},followup:m=>native.push(m),whenIdle:()=>Promise.resolve(1)}
  const replaceRoom=()=>{room={...room,sessions:{...room.sessions}};agent={...agent,session:{...agent.session}}}
  const rt={ctx:{on:(name,fn,options)=>{hooks.set(name,fn);nativeContext?.on(name,fn,options)},effect:fn=>{const cleanup=fn();if(typeof cleanup==='function')cleanups.push(cleanup)}},load:async()=>{if(state.replaceOnLoad){state.replaceOnLoad=false;replaceRoom()}},roomOf:id=>['root','room'].includes(id)?room:undefined,
    state:{ get rooms() { return { room } } },
    save:async options=>{assert.equal(options.required,true);state.savedRoom=structuredClone(room)},
    warn:(...args)=>warnings.push(args),
    sessionOfRoom:()=>agent.id,resolveAgent:async id=>id===agent.id?agent:undefined,roomBusyForPatrol:()=>state.busy,isManagedRoomScheduleId:id=>id==='managed',
    managedRoomSchedule:(id,sid)=>id==='managed'&&sid===agent.id?{roomId:room.id,adminId:room.admin,prompt:'Review the board'}:undefined,
    runScheduledRoomReview:async(...args)=>{
      if(args[0]!==room||args[2]!==agent)return 'invalid'
      calls.push(args)
      if(state.result==='no-goal'){
        room.scheduledReviewOccurrence={key:args[1],at:Date.parse(JSON.parse(args[1])[1]),outcome:'no-goal'}
        await rt.save({required:true})
      }
      return state.result
    },
    ensureGroupTaskSession:async()=>{state.afterResolve?.();return 'pm-in-room'},
    deliver:async(args,guards)=>{guards.beforeAdmission();args.shouldEnqueue();delivered.push(args);guards.afterAdmission()}}
  let recovery
  const original = setInterval
  globalThis.setInterval = callback => { recovery = callback; return { unref() {} } }
  try { installRoomScheduleDelivery(rt) } finally { globalThis.setInterval = original }
  const target=id=>hooks.get('schedule/resolve-agent')(id,async()=>agent)
  const step=(messages,more=[],number=1)=>hooks.get('agent/pre-step')({agent,step:number,turn:5,messages},
    async()=>({kind:'enter',messages:[...messages,...more,context]}))
  return {get room(){return room},get agent(){return agent},state,rt,calls,native,delivered,target,step,warnings,
    replaceRoom, recover: () => recovery(), flush: (session = agent.session) => hooks.get('session/flush')(session),
    dispose:()=>{for(const cleanup of cleanups)cleanup()}}
}

function bindPlane(f, scope = 'example-server/fixture-project') {
  f.rt.hasPlaneBoardAssociation = () => true
  f.rt.planeRoomProjectId = () => 'project'
  f.rt.planeRoomReviewScope = () => scope
  f.rt.planeRoomReviewSnapshot = async () => ({ projectId:'project', open:0, items:[] })
}

const settle = () => new Promise(resolve => setImmediate(resolve))

async function captureTimers(run) {
  const original=setTimeout,timers=[]
  globalThis.setTimeout=(callback,delay)=>{const timer={callback,delay,unref(){}};timers.push(timer);return timer}
  try { await run() } finally { globalThis.setTimeout=original }
  return timers
}

test('a valid due action wake runs the scoped review without opening a native room turn', async t => {
  const f = fixture()
  t.after(f.dispose)
  bindPlane(f)
  f.room.goal = { status:'active' }
  const actionWake = { token:'verified', taskId:'task-42', notBefore:Date.parse(at), scheduledAt:at }
  const binding = { ...f.rt.managedRoomSchedule('managed', 'root'), actionWake }
  f.rt.managedRoomSchedule = (id, sessionId) => id === 'managed' && sessionId === 'root' ? binding : undefined
  const agent = await f.target('root')
  const timers = await captureTimers(async () => {
    agent.followup(single({ ...entry(), occurrence_at:new Date(Date.parse(at) - 1).toISOString() }))
    await f.flush()
    assert.equal(f.room.scheduledPlaneReview, undefined)
    agent.followup(single(entry()))
    await f.flush()
  })
  assert.equal(f.native.length, 0)
  assert.equal(timers.length, 1)
  assert.equal(timers[0].delay, 0)
  assert.equal(f.room.scheduledPlaneReview.phase, 'pending')
  timers[0].callback()
  await settle()
  assert.deepEqual(f.calls[0].at(-1), { actionWake })
})

test('a busy group consumes its managed schedule before wake without affecting other reminders',async t=>{
  const f=fixture();t.after(()=>f.dispose());f.state.busy=true
  const agent=await f.target('root'),timers=await captureTimers(async()=>agent.followup(single(entry())))
  assert.deepEqual(f.native,[]);assert.equal(await agent.whenIdle(),undefined)
  assert.equal(timers.length,1)
  const custom=single(entry('custom','定时巡检'));agent.followup(custom)
  assert.equal(f.native[0],custom)
  agent.followup(batch([entry(),entry('custom','发版')]))
  assert.doesNotMatch(f.native[1].content[0].text,/"managed"/)
  assert.match(f.native[1].content[0].text,/"custom"/)
  const wrong=await f.target('private-pm');wrong.followup(single(entry()));assert.equal(f.native.length,2)
})

test('a reminder filtered because the group is busy retries when the room quiets',async t=>{
  const f=fixture();t.after(()=>f.dispose());f.state.busy=true
  const agent=await f.target('root')
  const timers=await captureTimers(async()=>agent.followup(single(entry())))
  assert.deepEqual(f.native,[]);assert.equal(timers.length,1);assert.equal(timers[0].delay,15000)
  f.state.replaceOnLoad=true
  f.state.busy=false;timers[0].callback();await new Promise(resolve=>setImmediate(resolve))
  assert.equal(f.calls.length,1)
  assert.strictEqual(f.calls[0][0],f.room)
  assert.equal(f.calls[0][1],JSON.stringify(['managed',at]))
  assert.strictEqual(f.calls[0][2],f.agent)
  assert.deepEqual(f.calls[0].slice(3),[undefined,'Review the board',undefined])
})

test('a busy group without a goal checks its board once when the room quiets', async t => {
  const f=fixture();t.after(()=>f.dispose())
  f.state.busy=true
  f.state.result='no-goal'
  const agent=await f.target('root'), message=single(entry())
  const timers=await captureTimers(async()=>{
    agent.followup(message)
    agent.followup(message)
  })
  assert.equal(timers.length,1)
  assert.deepEqual(f.native,[])
  f.state.busy=false
  timers[0].callback()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(f.delivered.length,1)
  assert.equal(f.delivered[0].toId,'pm')
  assert.equal(f.delivered[0].sessionId,'pm-in-room')
  assert.equal(f.delivered[0].role,'room')
  assert.match(f.delivered[0].text,/Review the board/)
})

test('a board-only patrol survives the short retry window and delivers once after the user work ends', async t => {
  const f = fixture()
  t.after(() => f.dispose())
  f.state.busy = true
  f.state.result = 'busy'
  const agent = await f.target('root')
  const settle = () => new Promise(resolve => setImmediate(resolve))
  const timers = await captureTimers(async () => {
    agent.followup(single(entry()))
  })
  let [retry] = timers
  for (const expected of [15_000, 30_000, 45_000, 60_000, 75_000, 90_000, 90_000]) {
    assert.equal(retry.delay, expected)
    const following = await captureTimers(async () => { retry.callback(); await settle() })
    assert.equal(following.length, 1)
    retry = following[0]
  }
  assert.equal(f.delivered.length, 0)
  f.state.busy = false
  f.state.result = 'no-goal'
  const remaining = await captureTimers(async () => { retry.callback(); await settle() })
  assert.equal(f.delivered.length, 1)
  assert.equal(f.calls.at(-1)[1], JSON.stringify(['managed', at]))
  assert.deepEqual(remaining, [])
})

test('a newer verified occurrence supersedes a deferred one without replaying both', async t => {
  const f = fixture()
  t.after(() => f.dispose())
  f.state.busy = true
  const agent = await f.target('root')
  const newer = '2026-11-19T09:30:00.000Z'
  const timers = await captureTimers(async () => {
    agent.followup(single(entry()))
    agent.followup(single({ ...entry(), occurrence_at: newer }))
    agent.followup(single(entry()))
  })
  assert.equal(timers.length, 2)
  f.state.busy = false
  f.state.result = 'no-goal'
  timers[0].callback()
  timers[1].callback()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0][1], JSON.stringify(['managed', newer]))
  assert.equal(f.delivered.length, 1)
})

test('a native Plane occurrence in a busy room survives restart and waits for the room to quiet', async t => {
  const first = fixture()
  t.after(() => first.dispose())
  bindPlane(first)
  first.state.busy = true
  const agent = await first.target('root')
  const message = single(entry())
  const beforeRestart = await captureTimers(async () => {
    agent.followup(message)
    assert.deepEqual(first.native, [], 'the busy Plane occurrence must never enqueue a root turn')
    await first.flush()
  })
  assert.equal(beforeRestart.length, 1)
  assert.deepEqual(first.calls, [])
  const saved = first.state.savedRoom
  assert.equal(saved.scheduledPlaneReview.phase, 'pending')
  assert.equal(saved.scheduledPlaneReview.key, JSON.stringify(['managed', at]))
  assert.doesNotMatch(JSON.stringify(saved.scheduledPlaneReview), /Review the board/)
  assert.deepEqual(first.warnings.map(value => value.slice(1)), [[Date.parse(at), 'pending', 'room-busy']])
  first.dispose()

  const restored = fixture(saved)
  t.after(() => restored.dispose())
  bindPlane(restored)
  restored.state.busy = true
  restored.state.result = 'busy'
  const [wake] = await captureTimers(() => restored.recover())
  assert.equal(wake.delay, 15_000)
  assert.deepEqual(restored.warnings.map(value => value.slice(1)), [[Date.parse(at), 'pending', 'host-recovery']])
  const [second] = await captureTimers(async () => { wake.callback(); await settle() })
  assert.equal(second.delay, 30_000)
  assert.deepEqual(restored.calls, [])
  assert.deepEqual(restored.delivered, [])
  restored.state.busy = false
  restored.state.result = 'no-goal'
  second.callback()
  await settle()
  assert.equal(restored.delivered.length, 1)
  assert.equal(restored.delivered[0].sessionId, 'pm-in-room')
  assert.equal(restored.state.savedRoom.scheduledPlaneReview.phase, 'admitted')
  const settled = fixture(restored.state.savedRoom)
  t.after(() => settled.dispose())
  bindPlane(settled)
  assert.deepEqual(await captureTimers(() => settled.recover()), [])
  beforeRestart[0].callback()
  await settle()
  assert.deepEqual(first.delivered, [])
})

test('the native checkpoint fences overlapping flushes for this Session only and preserves ordinary input', async t => {
  const f = fixture()
  t.after(() => f.dispose())
  bindPlane(f)
  const proxy = await f.target('root')
  const gate = Promise.withResolvers()
  const saving = Promise.withResolvers()
  const originalSave = f.rt.save
  let writes = 0
  f.rt.save = async options => { ++writes; saving.resolve(); await gate.promise; await originalSave(options) }
  const timers = await captureTimers(async () => {
    proxy.followup(batch([entry(), entry('ordinary', 'Custom reminder')]))
    assert.equal(f.native.length, 1)
    assert.match(f.native[0].content[0].text, /"ordinary"/)
    assert.doesNotMatch(f.native[0].content[0].text, /"managed"/)
    let acknowledged = 0
    const flushes = [f.flush().then(() => ++acknowledged), f.flush().then(() => ++acknowledged)]
    await f.flush({ id:f.agent.session.id })
    await saving.promise
    try {
      assert.equal(writes, 1)
      assert.equal(acknowledged, 0)
    } finally { gate.resolve() }
    await Promise.all(flushes)
    assert.equal(acknowledged, 2)
  })
  assert.equal(timers.length, 1)
  assert.equal(f.state.savedRoom.scheduledPlaneReview.phase, 'pending')
  assert.deepEqual(f.warnings.map(value => value.slice(1)), [[Date.parse(at), 'pending', 'competing-traffic']])
})

test('native flush rejects a busy Plane occurrence whose store write fails', async t => {
  const f = fixture()
  t.after(() => f.dispose())
  bindPlane(f)
  f.state.busy = true
  f.rt.save = async () => { throw new Error('durable write failed') }
  const proxy = await f.target('root')
  const timers = await captureTimers(async () => {
    proxy.followup(single(entry()))
    await assert.rejects(f.flush(), /durable write failed/)
  })
  assert.deepEqual(f.native, [])
  assert.equal(f.room.scheduledPlaneReview, undefined)
  assert.deepEqual(timers, [])
})

test('a busy native Plane checkpoint does not adopt a rebound project', async t => {
  const f = fixture()
  t.after(() => f.dispose())
  bindPlane(f)
  f.state.busy = true
  const proxy = await f.target('root')
  const timers = await captureTimers(async () => {
    proxy.followup(single(entry()))
    bindPlane(f, 'rebound-server/fixture-project')
    await f.flush()
  })
  assert.deepEqual(f.native, [])
  assert.equal(f.room.scheduledPlaneReview, undefined)
  assert.deepEqual(timers, [])
})

async function nativePlaneDriver(t, beforeReply = () => {}) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const errors = []
  ctx.on('agent/error', info => errors.push(info.error?.stack))
  let turns = 0
  class Model extends LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name:id, inputModalities:['text'], context:{ contextWindow:100_000 } }
    }
    async *stream() {
      await beforeReply(++turns)
      yield { type:'block-start', index:0, blockType:'text' }
      yield { type:'text-delta', index:0, text:'Reviewed.' }
      yield { type:'block-end', index:0, block:{ type:'text', text:'Reviewed.' } }
      yield { type:'finish', reason:{ kind:'stop' } }
    }
  }
  ctx.llm.registerAdapter(['mock'], new Model())
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(SessionId('root'), { provider:'mock', model:'mock' })
  const f = fixture(undefined, { nativeContext:ctx, nativeAgent:agent })
  t.after(() => f.dispose())
  bindPlane(f)
  f.rt.roomBusyForPatrol = (_room, ignoredMessage, opening) =>
    (agent.status === 'running' && opening !== agent.id)
    || agent.inbox.nextTurn.some(message => message.id !== ignoredMessage)
  return { ctx, agent, f, errors, turnCount:() => turns }
}

const user = text => createUserMessage({ source:{ kind:'user' }, content:[{ type:'text', text }] })
const scheduledMessage = () => createUserMessage({ source:{ kind:'schedule' }, content:single(entry()).content })

test('the pinned Schedule service persists and fires one action wake through the real Session checkpoint', async t => {
  const home = await mkdtemp(join(tmpdir(), '.dsh-test-plane-wake-'))
  const { ctx, agent, f, turnCount } = await nativePlaneDriver(t)
  t.after(() => rm(home, { recursive:true, force:true }))
  const [{ default:Storage }, json, domain, { default:Schedule }] = await Promise.all([
    import('@deepseek-ai/dsh-storage'), import('@deepseek-ai/dsh-storage-json'),
    import('@deepseek-ai/dsh-storage-domain'), import('@deepseek-ai/dsh-schedule'),
  ])
  await ctx.plugin(Storage)
  await ctx.plugin(json, { root:home })
  await ctx.plugin(domain, { backend:'json' })
  ctx.provide('sessionPersistence', { stat:async id => id === agent.id ? { header:agent.session.header } : undefined })
  ctx.provide('sessionController', { resolveAgent:async () => ({ agent }) })
  await ctx.plugin(Schedule, {})
  f.state.result = 'no-goal'
  f.room.members = ['pm']
  f.rt.botOf = id => ({ id })
  f.rt.homeLockVersion = () => 1
  f.rt.onHomeDrain = callback => t.after(callback)
  const source = ctx.schedule
  const wakes = createPlaneReviewWakes(f.rt, () => source)
  Object.assign(f.rt, { isManagedRoomScheduleId:wakes.known, managedRoomSchedule:wakes.lookup, refreshRoomScheduleBindings:wakes.refresh })
  const notBefore = Date.now() + 4000
  const args = { roomId:'room', taskId:'fixture-work-item', actionKey:'release', projectKey:f.rt.planeRoomReviewScope(),
    taskRevision:'r1', evidenceKey:'verified-window', notBefore }
  assert.deepEqual(await wakes.request(args), { status:'scheduled' })
  assert.deepEqual(await wakes.request(args), { status:'unchanged' })
  assert.equal(f.delivered.length, 0)
  const waitUntil = notBefore + 12_000
  let row
  do {
    row = (await source.catalog())[0]
    if (row?.status === 'ended' && f.room.scheduledPlaneReview?.phase === 'admitted') break
    await delay(25)
  } while (Date.now() < waitUntil)
  assert.equal(f.delivered.length, 1)
  assert.match(f.delivered[0].text, /fixture-work-item.*重新核实/u)
  assert.equal(turnCount(), 0)
  assert.equal(row?.status, 'ended')
  assert.ok(Date.parse(row.scheduledAt) >= notBefore)
  assert.equal(f.room.scheduledPlaneReview.phase, 'admitted')
})

test('the pinned native loop processes the ordinary message behind a busy Plane reminder', async t => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { ctx, agent, f, errors, turnCount } = await nativePlaneDriver(t, async turn => {
    if (turn === 1) { started.resolve(); await release.promise }
  })
  const first = user('Initial work')
  const later = user('Later work')
  agent.followup(first)
  try {
    await started.promise
    const proxy = await f.target('root')
    proxy.followup(scheduledMessage())
    agent.followup(later)
    assert.equal(await ctx.sessions.flush(agent.session), true)
    assert.deepEqual(agent.inbox.nextTurn.map(message => message.id), [later.id])
  } finally { release.resolve() }
  await agent.whenIdle()
  const events = agent.session.snapshotEvents()
  const messages = events.filter(event => event.type === 'user/message')
  assert.equal(turnCount(), 2, errors.join('\n'))
  assert.deepEqual(messages.filter(event => event.data.source?.kind === 'user').map(event => event.data.id), [first.id, later.id])
  assert.equal(agent.inbox.nextTurn.length, 0)
  assert.equal(f.state.savedRoom.scheduledPlaneReview.phase, 'pending')
})

test('a quiet no-goal Plane board read never occupies the native root turn', async t => {
  const { ctx, agent, f, errors, turnCount } = await nativePlaneDriver(t)
  const reading = Promise.withResolvers()
  const release = Promise.withResolvers()
  f.state.result = 'no-goal'
  f.rt.planeRoomReviewSnapshot = async () => {
    reading.resolve()
    await release.promise
    return { projectId:'project', open:0, items:[] }
  }
  const proxy = await f.target('root')
  const timers = await captureTimers(async () => {
    proxy.followup(scheduledMessage())
    assert.equal(await ctx.sessions.flush(agent.session), true)
  })
  assert.equal(timers.length, 1)
  assert.equal(timers[0].delay, 15_000)
  assert.equal(agent.status, 'idle')
  assert.equal(agent.inbox.nextTurn.length, 0)
  assert.deepEqual(f.warnings.map(value => value.slice(1)), [[Date.parse(at), 'pending', 'board-only']])

  const later = user('Ordinary user work during the board read')
  timers[0].callback()
  try {
    await reading.promise
    agent.followup(later)
    await agent.whenIdle()
    assert.equal(turnCount(), 1, errors.join('\n'))
    assert.equal(agent.inbox.nextTurn.length, 0)
    assert.deepEqual(f.delivered, [])
    const events = agent.session.snapshotEvents()
    assert.deepEqual(events.filter(event => event.type === 'user/message').map(event => event.data.id), [later.id])
  } finally { release.resolve() }
  await settle()
  assert.equal(f.delivered.length, 1)
  assert.equal(f.delivered[0].sessionId, 'pm-in-room')
})

test('an idle goal-backed Plane reminder still uses the verified native root relay', async t => {
  const f = fixture()
  t.after(() => f.dispose())
  bindPlane(f)
  f.room.goal = { id:'active-goal' }
  const relay = { id:'trusted-relay', source:{ kind:'ds-bot' } }
  f.state.result = { outcome:'admitted', message:relay }
  const proxy = await f.target('root')
  const message = single(entry())
  proxy.followup(message)
  assert.deepEqual(f.native, [message])
  assert.equal(await f.flush(), undefined)
  assert.deepEqual((await f.step([message])).messages, [relay, context])
  assert.deepEqual(f.delivered, [])
})

test('restart resumes only the board check after a durable no-goal claim and never replays a possible admission', async t => {
  const first = fixture()
  t.after(() => first.dispose())
  bindPlane(first)
  first.state.result = 'no-goal'
  first.state.afterResolve = () => { first.state.busy = true }
  await captureTimers(async () => assert.deepEqual((await first.step([single(entry())])).messages, []))
  assert.equal(first.calls.length, 1)
  assert.equal(first.state.savedRoom.scheduledReviewOccurrence.outcome, 'no-goal')
  assert.equal(first.state.savedRoom.scheduledPlaneReview.phase, 'pending')
  assert.deepEqual(first.delivered, [])
  first.dispose()

  const restored = fixture(first.state.savedRoom)
  t.after(() => restored.dispose())
  bindPlane(restored)
  const deliver = restored.rt.deliver
  restored.rt.deliver = async (args, guards) => {
    assert.equal(restored.state.savedRoom.scheduledPlaneReview.phase, 'admitting')
    await deliver(args, guards)
    throw new Error('native session flush was not confirmed')
  }
  const [wake] = await captureTimers(() => restored.recover())
  wake.callback()
  await settle()
  assert.deepEqual(restored.calls, [], 'the board-only retry never claims the occurrence again')
  assert.equal(restored.delivered.length, 1)
  assert.deepEqual(restored.warnings.at(-1).slice(1), [Date.parse(at), 'admitting', 'delivery-outcome-unknown'])
  restored.dispose()

  const uncertain = fixture(restored.state.savedRoom)
  t.after(() => uncertain.dispose())
  bindPlane(uncertain)
  assert.deepEqual(await captureTimers(() => uncertain.recover()), [])
  assert.deepEqual((await uncertain.step([single(entry())])).messages, [])
  assert.deepEqual(uncertain.calls, [])
  assert.deepEqual(uncertain.delivered, [])
})

test('a resolved deliver without enqueue evidence leaves the Plane occurrence fenced', async t => {
  const f = fixture()
  t.after(() => f.dispose())
  bindPlane(f)
  f.state.result = 'no-goal'
  f.rt.deliver = async (args, guards) => {
    guards.beforeAdmission()
    return args.exchangeId
  }
  await f.step([single(entry())])
  assert.deepEqual(f.delivered, [])
  assert.equal(f.state.savedRoom.scheduledPlaneReview.phase, 'admitting')
  assert.deepEqual(f.warnings.at(-1).slice(1), [Date.parse(at), 'admitting', 'delivery-outcome-unknown'])
  assert.deepEqual(await captureTimers(() => f.recover()), [])
})

test('losing the admitted checkpoint write does not reopen an enqueued Plane review', async t => {
  const f = fixture()
  t.after(() => f.dispose())
  bindPlane(f)
  f.state.result = 'no-goal'
  const save = f.rt.save
  f.rt.save = async options => {
    if (f.room.scheduledPlaneReview?.phase === 'admitted') throw new Error('fixture state write failed')
    return save(options)
  }
  await f.step([single(entry())])
  assert.equal(f.delivered.length, 1)
  assert.equal(f.state.savedRoom.scheduledPlaneReview.phase, 'admitting')
  assert.deepEqual(f.warnings.at(-1).slice(1), [Date.parse(at), 'admitting', 'admitted-phase-save-failed'])
  assert.deepEqual(await captureTimers(() => f.recover()), [])
  await f.step([single(entry())])
  assert.equal(f.delivered.length, 1)
})

test('a completed Plane delivery cannot overwrite the newer durable occurrence', async t => {
  const f = fixture()
  t.after(() => f.dispose())
  bindPlane(f)
  f.state.result = 'no-goal'
  const enqueued = Promise.withResolvers()
  const release = Promise.withResolvers()
  const deliver = f.rt.deliver
  f.rt.deliver = async (...args) => {
    await deliver(...args)
    enqueued.resolve()
    await release.promise
  }
  const earlier = f.step([single(entry())])
  const newer = '2026-11-19T09:30:00.000Z'
  try {
    await enqueued.promise
    const root = await f.target('root')
    const timers = await captureTimers(async () => {
      root.followup(single({ ...entry(), occurrence_at:newer }))
      await f.flush()
    })
    assert.equal(timers.length, 1)
  } finally { release.resolve() }
  await earlier
  assert.equal(f.delivered.length, 1)
  assert.equal(f.state.savedRoom.scheduledPlaneReview.key, JSON.stringify(['managed', newer]))
  assert.equal(f.state.savedRoom.scheduledPlaneReview.phase, 'pending')
})

test('a stored Plane occurrence cannot replay after the project or prompt changes or authentication scope is unavailable', async t => {
  const first = fixture()
  t.after(() => first.dispose())
  bindPlane(first)
  first.state.busy = true
  await captureTimers(() => first.step([single(entry())]))
  const saved = first.state.savedRoom
  for (const changed of ['project', 'prompt', 'missing']) {
    const restore = fixture(structuredClone(saved))
    t.after(() => restore.dispose())
    bindPlane(restore, changed === 'project' ? 'changed-server/fixture-project' : undefined)
    if (changed === 'prompt') {
      const lookup = restore.rt.managedRoomSchedule
      restore.rt.managedRoomSchedule = (...args) => ({ ...lookup(...args), prompt:'Changed schedule text' })
    }
    if (changed === 'missing') restore.rt.planeRoomReviewScope = () => undefined
    assert.deepEqual(await captureTimers(() => restore.recover()), [])
    assert.deepEqual(restore.calls, [])
    assert.deepEqual(restore.delivered, [])
  }
})

test('the actual team store roundtrips a deferred Plane occurrence across runtime load', async t => {
  const driver = fixture()
  t.after(() => driver.dispose())
  bindPlane(driver)
  driver.state.busy = true
  await captureTimers(() => driver.step([single(entry())]))
  const deferred = driver.state.savedRoom.scheduledPlaneReview
  const shell = openHost(t)
  await shell.rt.load()
  shell.rt.roomOf('desk').scheduledPlaneReview = deferred
  await shell.rt.save({ required:true })
  const written = JSON.parse(await readFile(shell.rt.statePath, 'utf8'))
  assert.deepEqual(written.rooms.desk.scheduledPlaneReview, deferred)
  const restarted = openHost(t, written)
  await restarted.rt.load()
  assert.deepEqual(restarted.rt.roomOf('desk').scheduledPlaneReview, deferred)
})

test('a later Plane occurrence is the only durable retry and a failed save does not consume its envelope', async t => {
  const first = fixture()
  t.after(() => first.dispose())
  bindPlane(first)
  first.state.busy = true
  const next = '2026-11-19T09:30:00.000Z'
  const newer = single({ ...entry(), occurrence_at:next })
  const write = first.rt.save
  first.rt.save = async () => { throw new Error('durable write failed') }
  const none = await captureTimers(async () => assert.rejects(first.step([newer]), /durable write failed/))
  assert.deepEqual(none, [])
  assert.equal(first.room.scheduledPlaneReview, undefined)
  assert.deepEqual(first.calls, [])

  first.rt.save = write
  await captureTimers(async () => {
    await first.step([single(entry())])
    await first.step([newer])
    await first.step([single(entry())])
  })
  assert.equal(first.state.savedRoom.scheduledPlaneReview.key, JSON.stringify(['managed', next]))
  first.dispose()

  const restored = fixture(first.state.savedRoom)
  t.after(() => restored.dispose())
  bindPlane(restored)
  restored.state.result = 'no-goal'
  const [wake] = await captureTimers(() => restored.recover())
  wake.callback()
  await settle()
  assert.deepEqual(restored.calls.map(call => call[1]), [JSON.stringify(['managed', next])])
  assert.equal(restored.delivered.length, 1)
})

test('a deferred board check waits out room work that starts while resolving the administrator', async t => {
  const f=fixture();t.after(()=>f.dispose())
  f.state.busy=true
  f.state.result='no-goal'
  const agent=await f.target('root')
  const timers=await captureTimers(async()=>agent.followup(single(entry())))
  let rootRunning=false
  f.rt.roomBusyForPatrol=(_room,_messageId,ignoredSession)=>rootRunning && ignoredSession!==f.agent.id
  f.state.afterResolve=()=>{rootRunning=true}
  const resumed=await captureTimers(async()=>{
    timers[0].callback()
    await new Promise(resolve=>setImmediate(resolve))
  })
  assert.equal(rootRunning,true)
  assert.deepEqual(f.delivered,[])
  assert.equal(resumed.length,1)
  assert.equal(resumed[0].delay,30000)
  f.state.afterResolve=undefined
  rootRunning=false
  resumed[0].callback()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(f.delivered.length,1)
  assert.equal(f.calls.length,1)
})

test('a board check from the opening step retries if the room becomes busy before admission', async t => {
  const f=fixture();t.after(()=>f.dispose())
  f.state.result='no-goal'
  const deliver=f.rt.deliver, withdrawn=[]
  f.rt.forgetDelivery=id=>withdrawn.push(id)
  f.rt.deliver=async(args,guards)=>{
    f.state.busy=true
    return deliver(args,guards)
  }
  const timers=await captureTimers(async()=>f.step([single(entry())]))
  assert.equal(f.delivered.length,0)
  assert.equal(withdrawn.length,1)
  assert.equal(timers.length,1)
  f.rt.deliver=deliver
  f.state.busy=false
  timers[0].callback()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(f.delivered.length,1)
  assert.equal(f.delivered[0].exchangeId,withdrawn[0])
  assert.equal(f.calls.length,1)
})

test('a deferred group check refreshes the binding before proceeding', async t => {
  const f=fixture();t.after(()=>f.dispose())
  f.state.busy=true
  f.state.result='no-goal'
  const agent=await f.target('root')
  const timers=await captureTimers(async()=>agent.followup(single(entry())))
  f.state.busy=false
  f.rt.refreshRoomScheduleBindings=async()=>{f.rt.managedRoomSchedule=()=>undefined}
  timers[0].callback()
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(f.calls,[])
  assert.deepEqual(f.delivered,[])
})

test('an idle occurrence goes once through the host and does not become an ordinary group broadcast',async()=>{
  const f=fixture(),m=single(entry());const agent=await f.target('root');agent.followup(m)
  assert.equal(f.native[0],m)
  const decision=await f.step([m],[{id:'skills',source:{kind:'skill-catalog',form:'catalog'}}]);assert.deepEqual(decision.messages,[])
  assert.deepEqual(f.calls,[[f.room,JSON.stringify(['managed',at]),f.agent,m.id,'Review the board',m]])
  assert.equal(f.rt.consumeSkippedPatrolTurn('root',5),true)
  assert.equal(f.rt.consumeSkippedPatrolTurn('root',5),false)
})

test('a competing user message, changed catalog text or busy group cancels only the scheduled occurrence',async t=>{
  const f=fixture();t.after(()=>f.dispose())
  const m=single(entry()),user={id:'work',source:{kind:'user'}}
  assert.deepEqual((await f.step([m,user])).messages,[user,context])
  assert.deepEqual((await f.step([m],[user])).messages,[user,context])
  assert.deepEqual((await f.step([single(entry('managed','edited after admission'))])).messages,[])
  f.state.busy=true;assert.deepEqual((await f.step([m])).messages,[])
  assert.deepEqual(f.calls,[])
})

test('a group that becomes busy before its scheduled pre-step retries after quieting',async t=>{
  const f=fixture();t.after(()=>f.dispose())
  const m=single(entry()),agent=await f.target('root');agent.followup(m);f.state.busy=true
  const timers=await captureTimers(async()=>assert.deepEqual((await f.step([m])).messages,[]))
  assert.equal(timers.length,1);assert.equal(f.calls.length,0)
  f.state.busy=false;timers[0].callback();await new Promise(resolve=>setImmediate(resolve))
  assert.equal(f.calls.length,1)
})

test('without a defined goal only the current group administrator receives the board check',async()=>{
  const f=fixture();f.state.result='no-goal'
  await f.step([single(entry())]);assert.equal(f.delivered.length,1)
  assert.equal(f.delivered[0].toId,'pm');assert.equal(f.delivered[0].sessionId,'pm-in-room');assert.equal(f.delivered[0].roomId,'room')
  assert.match(f.delivered[0].text,/Review the board/)
  f.state.afterResolve=()=>{f.room.admin='other'}
  await f.step([single(entry())]);assert.equal(f.delivered.length,1)
})

test('the scheduled Plane review carries current work-item evidence and records its admission', async () => {
  const f = fixture(), diagnostics = [], coverage = []
  f.state.result = 'no-goal'
  bindPlane(f)
  f.rt.planeRoomReviewSnapshot = async (roomId, signal) => {
    assert.equal(roomId, 'room')
    assert.equal(signal.aborted, false)
    return { projectId:'project', open:2, items:[{ id:'current-item', state:'started' }] }
  }
  f.rt.noteFailure = entry => diagnostics.push(entry)
  f.rt.beginPlanePatrolCoverage = (...args) => coverage.push(args)
  await f.step([single(entry())])
  assert.equal(f.delivered.length, 1)
  assert.equal(f.delivered[0].fromName, 'DS Bot')
  assert.match(f.delivered[0].text, /"open":2,"items":\[\{"id":"current-item","state":"started"\}\]/)
  assert.match(f.delivered[0].text, /board_task show/)
  assert.match(diagnostics[0].text, /queued room=room .*plane-read open=2 included=1$/)
  assert.equal(coverage.length, 1)
  const [sessionId, roomId, exchangeId, snapshot] = coverage[0]
  assert.deepEqual([sessionId, roomId, exchangeId], ['pm-in-room', 'room', f.delivered[0].exchangeId])
  assert.equal(snapshot.open, 2)
  assert.deepEqual(snapshot.items, [{ id:'current-item', state:'started' }])
})

test('a failed Plane read remains unknown and a rebound project invalidates the old review before enqueue', async () => {
  const f = fixture(), diagnostics = [], coverage = []
  let connection = 'original-server'
  f.state.result = 'no-goal'
  f.rt.hasPlaneBoardAssociation = () => true
  f.rt.planeRoomProjectId = () => 'project'
  f.rt.planeRoomReviewScope = () => connection
  f.rt.noteFailure = entry => diagnostics.push(entry)
  f.rt.beginPlanePatrolCoverage = (...args) => coverage.push(args)
  f.rt.planeRoomReviewSnapshot = async () => { throw Object.assign(new Error('sensitive response'), { code:'rate-limited' }) }
  await f.step([single(entry())])
  assert.equal(f.delivered.length, 1)
  assert.match(f.delivered[0].text, /本轮 Plane 限流.*保留看板状态未知/)
  assert.doesNotMatch(f.delivered[0].text, /sensitive response/)
  assert.match(diagnostics[0].text, /plane-read-failed code=rate-limited$/)
  assert.deepEqual(coverage, [['pm-in-room', 'room', f.delivered[0].exchangeId, undefined, { rateLimited:true, requireProgress:true }]])

  f.rt.planeRoomReviewSnapshot = async () => ({ projectId:'project', open:1, items:[{ id:'old-project-item' }] })
  f.rt.deliver = async (args, guards) => {
    guards.beforeAdmission()
    connection = 'different-server-same-project-id'
    args.shouldEnqueue()
    assert.fail('A switched project must not receive the old board evidence')
  }
  await f.step([single({ ...entry(), occurrence_at:'2026-11-19T09:30:00.000Z' })])
  assert.equal(f.delivered.length, 1)
  assert.equal(diagnostics.length, 1)
})

const change = id => ({id:'change',source:{kind:'schedule'},content:[{type:'text',text:
  '[SCHEDULE CHANGE]\nA scheduled task involving this session was changed outside this session. This notice is not a delivery of the task and needs no action.\nchange: created\nschedule_id_json: '+JSON.stringify(id)}]})

test('the native notice creating this timer cannot starve a new idle group',async()=>{
  const f=fixture(),m=single(entry())
  assert.deepEqual((await f.step([m,change('managed')])).messages,[])
  assert.equal(f.calls.length,1)
  const custom=change('custom')
  assert.deepEqual((await f.step([m,custom])).messages,[custom,context])
  assert.equal(f.calls.length,1)
})

test('the native opening turn itself executes an admitted root review',async()=>{
  const f=fixture(),relay={id:'trusted-relay',source:{kind:'ds-bot'}},m=single(entry())
  f.state.result={outcome:'admitted',message:relay}
  assert.deepEqual((await f.step([m])).messages,[relay,context])
  assert.equal(f.rt.consumeSkippedPatrolTurn('root',5),false)
})

test('scheduled group board check appends unseen group messages and advances room.seen only after admission', async () => {
  const f = fixture({ id: 'room', admin: 'pm', seq: 15, seen: { pm: 10 }, sessions: { pm: 'pm-in-room' } })
  f.state.result = 'no-goal'
  let saveCalls = 0
  f.rt.saveSoon = () => { saveCalls += 1 }
  f.rt.formatUnseenRoomMessages = (room, memberId) => {
    assert.equal(room.id, 'room')
    assert.equal(memberId, 'pm')
    return { text: '架构师: @项目经理 #514 候选已就绪', seenSeq: 15, count: 1 }
  }

  await f.step([single(entry())])
  assert.equal(f.delivered.length, 1)
  assert.match(f.delivered[0].text, /自你上次查看以来群内的新消息.*架构师: @项目经理 #514 候选已就绪/s)
  assert.equal(f.room.seen.pm, 15)
  assert.equal(saveCalls, 1)

  // A failed delivery must NOT advance room.seen
  f.room.seen.pm = 15
  f.rt.formatUnseenRoomMessages = () => ({ text: '运维工程师: #515 核对通过', seenSeq: 20, count: 1 })
  f.rt.deliver = async () => {
    throw Object.assign(new Error('delivery failed'), { delivered: false })
  }
  await assert.rejects(
    f.step([single({ ...entry(), occurrence_at: '2026-11-19T09:30:00.000Z' })]),
    /delivery failed/,
  )
  assert.equal(f.room.seen.pm, 15)
  assert.equal(saveCalls, 1)

  // Empty unseen leaves prompt unchanged (no extra section header)
  const fEmpty = fixture({ id: 'room', admin: 'pm', seq: 15, seen: { pm: 15 }, sessions: { pm: 'pm-in-room' } })
  fEmpty.state.result = 'no-goal'
  fEmpty.rt.formatUnseenRoomMessages = () => ({ text: '', seenSeq: 15, count: 0 })
  await fEmpty.step([single(entry())])
  assert.doesNotMatch(fEmpty.delivered[0].text, /自你上次查看以来群内的新消息/)
})

test('hasPendingRoomReview reports true while a deferred review retry is pending and false otherwise', async () => {
  const f = fixture({ id: 'room', admin: 'pm', seq: 15, seen: { pm: 15 }, sessions: { pm: 'pm-in-room' } })
  assert.equal(f.rt.hasPendingRoomReview('room'), false)
  assert.equal(f.rt.hasPendingRoomReview(''), false)

  f.rt.roomBusyForPatrol = () => true
  await f.step([single(entry())])
  assert.equal(f.rt.hasPendingRoomReview('room'), true)
  assert.equal(f.rt.hasPendingRoomReview('other-room'), false)
})
