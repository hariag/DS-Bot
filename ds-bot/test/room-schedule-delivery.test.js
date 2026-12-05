import assert from 'node:assert/strict'
import test from 'node:test'
import { installRoomScheduleDelivery } from '../src/host/room-schedule-delivery.js'

const at = '2026-11-19T09:00:00.000Z'
const entry = (id='managed', prompt='Review the board') => ({schedule_id:id,occurrence_at:at,reminder_prompt:prompt})
const single = e => ({id:'message',source:{kind:'schedule'},content:[{type:'text',text:
  '[SCHEDULE REMINDER]\nschedule_id_json: '+JSON.stringify(e.schedule_id)+'\noccurrence_at: '+e.occurrence_at+'\nreminder_prompt_json: '+JSON.stringify(e.reminder_prompt)}]})
const batch = entries => ({id:'batch',source:{kind:'schedule'},content:[{type:'text',text:
  '[SCHEDULE REMINDER BATCH]\nreminders_json: '+JSON.stringify(entries)}]})
const context = {id:'ctx',source:{kind:'runtime-context',form:'snapshot'}}

function fixture() {
  let room={id:'room',admin:'pm',sessions:{pm:'pm-in-room'}},agent
  const state={busy:false,result:'admitted',replaceOnLoad:false}
  const hooks=new Map(),calls=[],native=[],delivered=[],cleanups=[]
  agent={id:'root',session:{id:'root'},followup:m=>native.push(m),whenIdle:()=>Promise.resolve(1)}
  const replaceRoom=()=>{room={...room,sessions:{...room.sessions}};agent={...agent,session:{...agent.session}}}
  const rt={ctx:{on:(name,fn)=>hooks.set(name,fn),effect:fn=>{const cleanup=fn();if(typeof cleanup==='function')cleanups.push(cleanup)}},load:async()=>{if(state.replaceOnLoad){state.replaceOnLoad=false;replaceRoom()}},roomOf:id=>['root','room'].includes(id)?room:undefined,
    sessionOfRoom:()=>agent.id,resolveAgent:async id=>id===agent.id?agent:undefined,roomBusyForPatrol:()=>state.busy,isManagedRoomScheduleId:id=>id==='managed',
    managedRoomSchedule:(id,sid)=>id==='managed'&&sid===agent.id?{roomId:room.id,adminId:room.admin,prompt:'Review the board'}:undefined,
    runScheduledRoomReview:async(...args)=>{
      if(args[0]!==room||args[2]!==agent)return 'invalid'
      calls.push(args)
      if(state.result==='no-goal')room.scheduledReviewOccurrence={key:args[1],outcome:'no-goal'}
      return state.result
    },
    ensureGroupTaskSession:async()=>{state.afterResolve?.();return 'pm-in-room'},
    deliver:async(args,guards)=>{guards.beforeAdmission();args.shouldEnqueue();delivered.push(args);guards.afterAdmission()}}
  installRoomScheduleDelivery(rt)
  const target=id=>hooks.get('schedule/resolve-agent')(id,async()=>agent)
  const step=(messages,more=[],number=1)=>hooks.get('agent/pre-step')({agent,step:number,turn:5,messages},
    async()=>({kind:'enter',messages:[...messages,...more,context]}))
  return {get room(){return room},get agent(){return agent},state,rt,calls,native,delivered,target,step,
    replaceRoom,
    dispose:()=>{for(const cleanup of cleanups)cleanup()}}
}

async function captureTimers(run) {
  const original=setTimeout,timers=[]
  globalThis.setTimeout=(callback,delay)=>{const timer={callback,delay,unref(){}};timers.push(timer);return timer}
  try { await run() } finally { globalThis.setTimeout=original }
  return timers
}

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
  f.rt.hasPlaneBoardAssociation = () => true
  f.rt.planeRoomProjectId = () => 'project'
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
  const f = fixture(), diagnostics = []
  let connection = 'original-server'
  f.state.result = 'no-goal'
  f.rt.hasPlaneBoardAssociation = () => true
  f.rt.planeRoomProjectId = () => 'project'
  f.rt.planeRoomReviewScope = () => connection
  f.rt.noteFailure = entry => diagnostics.push(entry)
  f.rt.planeRoomReviewSnapshot = async () => { throw Object.assign(new Error('sensitive response'), { code:'request-failed' }) }
  await f.step([single(entry())])
  assert.equal(f.delivered.length, 1)
  assert.match(f.delivered[0].text, /board_task list.*不能判为没有未结工作/)
  assert.doesNotMatch(f.delivered[0].text, /sensitive response/)
  assert.match(diagnostics[0].text, /plane-read-failed code=request-failed$/)

  f.rt.planeRoomReviewSnapshot = async () => ({ projectId:'project', open:1, items:[{ id:'old-project-item' }] })
  f.rt.deliver = async (args, guards) => {
    guards.beforeAdmission()
    connection = 'different-server-same-project-id'
    args.shouldEnqueue()
    assert.fail('A switched project must not receive the old board evidence')
  }
  await f.step([single(entry())])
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
