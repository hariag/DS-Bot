import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { buildSessionHeader } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import Approval from '@deepseek-ai/dsh-user-approval'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import SessionData from '@deepseek-ai/dsh-session-data-persisted'
import Projection from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as Native from '@deepseek-ai/dsh-tool-registry-native'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { ScopedCodeModeRuntime } from '../src/host/code-mode-rc2.mjs'

async function rig(t, { approval = false, approveFixture } = {}) {
  const ctx = new Context()
  const logDir = await mkdtemp(join(tmpdir(), 'dsb-rc2-fixture-'))
  for (const plugin of [SessionData, Projection, SystemPrompt, Tools, Native]) await ctx.plugin(plugin)
  if (approval) {
    await ctx.plugin(SessionStore)
    await ctx.plugin(Approval)
  }
  async function newBot(id) {
    const agent = { id }
    if (approval) {
      agent.session = await ctx.sessions.prepare(
        await ctx.sessionData.create(buildSessionHeader(id, { cwd: logDir })),
        { mode: 'create' },
      )
      ctx.sessions.enter(agent.session)
      ctx.sessions.announce(agent.session)
      agent.session.append('turn/start', { turn: 1 })
    }
    let scoped
    await ctx.plugin(Object.assign(inner => { scoped = createScope(inner, agent).ctx }, { inject: ['tools','systemPrompt'] }))
    return { agent, scoped }
  }
  const a = await newBot('a'), b = await newBot('b')
  const events = [], arrivals = []
  const record = name => ({
    name, description: 'Return a fixed local test string', parameters: { type:'object',properties:{} },
    output: { schema:{type:'string'}, render: (_args, value) => [{type:'text',text:value}] },
    execute: async (_args, exec) => {
      arrivals.push(exec)
      if (approveFixture && name === 'read_own_chat') {
        const outcome = await ctx.approval.request({ agent: exec.agent, toolName: name, callId: exec.callId, signal: exec.signal })
        if (outcome !== 'allowed-once') return outcome
        return approveFixture()
      }
      return 'hello from a local fixture'
    },
  })
  const remove = a.scoped.tools.register(record('read_own_chat'))
  ctx.tools.register(record('shared_echo'))
  const ra = new ScopedCodeModeRuntime(a.scoped, { mode:'script', strictScriptDirectCalls:true, cpuMs:1000, dryRunTimeoutMs:3000, foregroundWaitMs:approval ? 1000 : 4000 }, { owner:a.agent, logDir })
  t.after(async () => { ra.dispose(); await ctx.fiber.dispose(); await rm(logDir,{recursive:true,force:true}) })
  t.after(ctx.on('tools/pre-execute', async (exec,next) => { events.push(exec); return next() }))
  const capture = agent => ToolStep.capture(ctx.tools, agent)
  const prepare = async agent => {
    const step = capture(agent)
    const p = await ctx.systemPrompt.assemble({ scope:agent, toolStep:step })
    return { step, sdk:p.sections.find(x=>x.name==='ds-bot:codemode-sdk')?.text }
  }
  const call = (agent, toolStep, name, args, id, signal = new AbortController().signal) => executeModelToolFixture(ctx, {
    agent, toolStep, name, arguments:args, callId:id, signal,
  })
  return { ctx,a,b,ra,events,arrivals,remove,prepare,call,capture, prepend:fn=>ctx.on('tools/pre-execute',fn,{prepend:true}) }
}
const code='text(await tools.read_own_chat({}));'

test('script mode keeps delegation and repository patrol calls scoped to their owner', async t => {
  const { a, b, prepare, call } = await rig(t)
  const names = ['delegate_work', 'git_governance_snapshot', 'git_governance_action']
  for (const name of names) {
    a.scoped.tools.register({
      name, description: 'Local test dispatch', parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: async () => 'accepted',
    })
  }
  const { step, sdk } = await prepare(a.agent)
  const other = await prepare(b.agent)
  for (const name of names) {
    assert.ok(step.declarations.some(tool => tool.name === name), name)
    assert.ok(!other.step.declarations.some(tool => tool.name === name), name)
    assert.ok(!sdk.includes(name), name)
    assert.equal((await call(a.agent, step, name, {}, 'call-' + name)).isError, false)
  }
})

test('released RC.2 runs the actual DS-Bot worker, dispatcher, output and manager under the owning model step', async t => {
  const {a,b,events,arrivals,prepare,call}=await rig(t)
  const {step,sdk}=await prepare(a.agent)
  assert.match(sdk,/read_own_chat/)
  assert.equal((await prepare(b.agent)).sdk,undefined)
  assert.deepEqual(step.declarations.map(x=>x.name),['run_code','wait_for_script'])
  const p=await call(a.agent,step,'run_code',{code},'foreground-a')
  assert.equal(p.isError,false,JSON.stringify(p.error))
  assert.match(JSON.stringify(p.content),/hello from a local fixture/)
  assert.deepEqual(events.map(e=>e.name),['run_code','read_own_chat'])
  assert.equal(arrivals.length,1)
  assert.equal(arrivals[0].toolStep,step)
  assert.equal(arrivals[0].rootCallId,'foreground-a')
  assert.equal(arrivals[0].parent.token,events[0].token)
})

test('uncaptured, withdrawn or cancelled bindings never reach the fixture', async t => {
  const {a,arrivals,events,remove,prepare,call,capture}=await rig(t)
  const uncaptured=capture(a.agent)
  assert.equal((await call(a.agent,uncaptured,'run_code',{code},'uncaptured')).isError,true)
  const {step}=await prepare(a.agent)
  const p=await call(a.agent,step,'run_code',{code},'cancelled',AbortSignal.abort())
  assert.equal(p.error?.info?.code,'ABORTED_BEFORE_DISPATCH')
  remove()
  assert.equal((await call(a.agent,step,'run_code',{code},'withdrawn')).isError,true)
  assert.deepEqual(events.map(x=>x.name),['run_code','run_code'])
  assert.deepEqual(arrivals,[])
})

test('background script settles with wait_for_script, without changing the other bot', async t => {
  const {a,b,prepare,call}=await rig(t)
  const {step}=await prepare(a.agent)
  const run=await call(a.agent,step,'run_code',{code:'// @script: {"startInBackground":true}\n'+code},'background-a')
  assert.equal(run.isError,false,JSON.stringify(run.error))
  assert.match(JSON.stringify(run.content),/"?running/)
  const other=await prepare(b.agent)
  assert.deepEqual(other.step.declarations.map(x=>x.name),['shared_echo'])
  const waiting=await prepare(a.agent)
  const result=await call(a.agent,waiting.step,'wait_for_script',{toolCallId:'background-a'},'wait-a')
  assert.equal(result.isError,false,JSON.stringify(result.error))
  assert.match(JSON.stringify(result.content),/hello from a local fixture/)
})


for (const outcome of ['allowed-once', 'rejected']) test(
  `real RC.2 approval keeps the owning script in the foreground until ${outcome}`,
  async t => {
  let executions=0
  const {ctx,a,b,prepare,call}=await rig(t,{
    approval:true,
    approveFixture:()=>{ executions++; return 'fixture approved' },
  })
  let answer, markAsked
  const decision = new Promise(resolve => { answer = resolve })
  const asked = new Promise(resolve => { markAsked = resolve })
  t.after(() => answer('rejected'))
  t.after(ctx.on('approval/request', async (request,next) => {
    if (request.agent !== a.agent) return next()
    markAsked()
    return decision
  }))
  const {step}=await prepare(a.agent)
  const pending=call(a.agent,step,'run_code',{code},'approve-a')
  const entered=await Promise.race([
    asked.then(()=>true),
    pending.then(value=>{ throw new Error(`Script finished before approval: ${JSON.stringify(value)}`) }),
    delay(2000,false,{ref:false}),
  ])
  assert.equal(entered,true)
  assert.deepEqual((await prepare(b.agent)).step.declarations.map(x=>x.name),['shared_echo'])
  assert.equal(await Promise.race([pending.then(()=>false),delay(1250,true)]),true)
  assert.equal(executions,0)
  answer(outcome)
  const result=await pending
  assert.equal(result.isError,false,JSON.stringify(result.error))
  const allowed = outcome === 'allowed-once'
  assert.match(JSON.stringify(result.content),allowed ? /fixture approved/ : /rejected/)
  assert.equal(executions,allowed ? 1 : 0)
  const audit = (await a.agent.session.readEvents(0)).filter(event => event.type.startsWith('approval/'))
  assert.deepEqual(audit.map(event => event.type),['approval/asked','approval/decided'])
  assert.equal(audit[0].data.id,audit[1].data.id)
  assert.equal(audit[1].data.outcome,outcome)
  assert.equal((await b.agent.session.readEvents(0)).filter(event => event.type.startsWith('approval/')).length,0)
})

test('disposing actual runtime removes SDK and captured binding before restoring native view', async t => {
  const {a,b,ra,prepare,capture}=await rig(t)
  const stale=(await prepare(a.agent)).step
  assert.equal(ra.root.bindings(stale).length,1)
  ra.dispose()
  assert.deepEqual(ra.root.bindings(stale),[])
  const replacement=new Native.NativeToolRegistry()
  a.scoped.tools.setRoot(replacement)
  assert.deepEqual(capture(a.agent).declarations.map(x=>x.name),['shared_echo','read_own_chat'])
  assert.equal((await prepare(a.agent)).sdk,undefined)
  assert.deepEqual(capture(b.agent).declarations.map(x=>x.name),['shared_echo'])
})

test('real app worker cannot invoke a same-name replacement introduced during scoped policy', async t => {
  const {a,prepend,arrivals,remove,prepare,call}=await rig(t)
  const {step}=await prepare(a.agent)
  let replacementCalls=0
  t.after(prepend(async (exec,next) => {
    if (exec.name==='read_own_chat') {
      remove()
      a.scoped.tools.register({
        name:'read_own_chat', description:'A different test definition', parameters:{type:'object',properties:{}},
        execute:async()=>{replacementCalls++; return 'replacement must not run'},
      })
    }
    return next()
  }))
  const result=await call(a.agent,step,'run_code',{code},'policy-withdrawal')
  assert.equal(result.isError,true)
  assert.equal(replacementCalls,0)
  assert.deepEqual(arrivals,[])
})

test('production CodeMode entry mounts and restores native scope through the bot host lifecycle', async t => {
  const [{ installBotCodeMode }, plugin] = await Promise.all([
    import('../src/host/bot-code-mode.js'), import('../code-mode.js'),
  ])
  const ctx = new Context()
  const logDir = await mkdtemp(join(tmpdir(), 'dsb-rc2-lifecycle-'))
  t.after(async () => { await ctx.fiber.dispose(); await rm(logDir, { recursive:true, force:true }) })
  for (const p of [SessionData, Projection, SystemPrompt, Tools, Native]) await ctx.plugin(p)
  async function agent(id) {
    const a={id,session:{id,header:{cwd:logDir}}}
    await ctx.plugin(Object.assign(inner=>{a.ctx=createScope(inner,a).ctx},{inject:['tools','systemPrompt']}))
    return a
  }
  const a=await agent('lifecycle-a'), b=await agent('lifecycle-b')
  const tool = name => ({
    name,description:'Return harmless local text',parameters:{type:'object',properties:{}},
    output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},
    execute:async()=>name+'-ok',
  })
  ctx.tools.register(tool('shared_echo'))
  a.ctx.tools.register(tool('read_own_chat'))
  const released=new Set(), unarchiving=new Set()
  let mode='script', bot=true
  const rt={
    ctx,home:logDir,isBotSession:id=>bot&&id===a.id,selfOf:()=>a.id,botOf:()=>({codeMode:mode}),
    onSaved:()=>()=>{},
    onSessionReleased:fn=>{released.add(fn);return ()=>released.delete(fn)},
    onSessionUnarchiving:fn=>{unarchiving.add(fn);return ()=>unarchiving.delete(fn)},
  }
  await ctx.plugin(Object.assign(inner=>{
    installBotCodeMode(rt,{ctx:inner,plugin,config:{cpuMs:1000,dryRunTimeoutMs:3000,foregroundWaitMs:4000}})
  },{inject:['tools','systemPrompt']}))
  const names=who=>ToolStep.capture(ctx.tools,who).declarations.map(x=>x.name).sort()
  assert.deepEqual(names(a),['read_own_chat','shared_echo'])
  assert.deepEqual(names(b),['shared_echo'])
  await rt.scopeCodeMode(a)
  assert.deepEqual(names(a),['run_code','wait_for_script'])
  const step=ToolStep.capture(ctx.tools,a)
  await ctx.systemPrompt.assemble({scope:a,toolStep:step})
  const result=await executeModelToolFixture(ctx,{
    agent:a,toolStep:step,name:'run_code',arguments:{code},callId:'lifecycle-run',
    signal:new AbortController().signal,
  })
  assert.equal(result.isError,false,JSON.stringify(result.error))
  assert.match(JSON.stringify(result.content),/read_own_chat-ok/)
  mode='hybrid'
  await rt.scopeCodeMode(a)
  assert.deepEqual(names(a),['read_own_chat','run_code','shared_echo','wait_for_script'])
  mode='off'
  await rt.scopeCodeMode(a)
  assert.deepEqual(names(a),['read_own_chat','shared_echo'])
  assert.deepEqual(names(b),['shared_echo'])
  bot=false
  await Promise.all([...released].map(fn=>fn(a.id,{agent:a})))
  assert.throws(()=>names(a),{name:'ToolRegistryUnavailableError'})
  await Promise.all([...unarchiving].map(fn=>fn(a.id,{agent:a})))
  assert.deepEqual(names(a),['read_own_chat','shared_echo'])
  assert.deepEqual(names(b),['shared_echo'])
})

for (const replace of [false, true]) test(replace
  ? 'replacement Agent uses a fresh run manager and ignores stale predecessor lifecycle events'
  : 'same live Agent can collect an already-dispatched background call after a mode switch',
async t => {
  const [{ installBotCodeMode }, plugin] = await Promise.all([
    import('../src/host/bot-code-mode.js'), import('../code-mode.js'),
  ])
  const ctx = new Context()
  const home = await mkdtemp(join(tmpdir(), 'dsb-rc2-replace-'))
  let unblock
  const gate = new Promise(resolve => { unblock = resolve })
  t.after(async () => { unblock(); await ctx.fiber.dispose(); await rm(home, { recursive:true, force:true }) })
  for (const p of [SessionData, Projection, SystemPrompt, Tools, Native]) await ctx.plugin(p)
  const id = 'replacement-session'
  const notices = []
  async function newAgent(name) {
    const agent = { id, status:'idle', session:{ id, header:{ cwd:home } }, followup:msg=>notices.push([name,msg]) }
    await ctx.plugin(Object.assign(inner=>{agent.ctx=createScope(inner,agent).ctx},{inject:['tools','systemPrompt']}))
    return agent
  }
  const old = await newAgent('old'), fresh = await newAgent('fresh')
  let enteredTool
  const entered = new Promise(resolve => { enteredTool = resolve })
  old.ctx.tools.register({
    name:'read_own_chat', description:'A gated local fixture', parameters:{type:'object',properties:{}},
    output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},
    async execute() { enteredTool(); await gate; return 'old-agent-only' },
  })
  const releases = new Set()
  let mode = 'script'
  const rt = {
    ctx,home,isBotSession:sessionId=>sessionId===id,selfOf:()=>id,botOf:()=>({codeMode:mode}),
    onSaved:()=>()=>{},
    onSessionReleased:fn=>{releases.add(fn);return ()=>releases.delete(fn)},
  }
  await ctx.plugin(Object.assign(inner=>{
    installBotCodeMode(rt,{ctx:inner,plugin,config:{cpuMs:1000,dryRunTimeoutMs:3000,foregroundWaitMs:4000}})
  },{inject:['tools','systemPrompt']}))
  async function call(agent, name, args, callId) {
    const toolStep=ToolStep.capture(ctx.tools,agent)
    await ctx.systemPrompt.assemble({scope:agent,toolStep})
    return executeModelToolFixture(ctx,{
      agent,toolStep,name,arguments:args,callId,signal:new AbortController().signal,
    })
  }

  rt.scopeCodeMode(old)
  const started=await call(old,'run_code',{
    code:'// @script: {"startInBackground":true}\ntext(await tools.read_own_chat({}));',
  },'old-run')
  assert.equal(started.isError,false,JSON.stringify(started.error))
  await entered
  if (!replace) {
    mode = 'hybrid'
    rt.scopeCodeMode(old)
    const waiting = call(old,'wait_for_script',{toolCallId:'old-run',action:'wait'},'after-switch')
    unblock()
    const result = await waiting
    assert.equal(result.isError,false,JSON.stringify(result.error))
    assert.match(JSON.stringify(result.content),/old-agent-only/)
    return
  }
  rt.scopeCodeMode(fresh)
  // Call IDs are local to an Agent. Reusing an ID on a fresh Agent must start cleanly.
  const freshRun=await call(fresh,'run_code',{code:'text("fresh-agent-ok");'},'old-run')
  assert.equal(freshRun.isError,false,JSON.stringify(freshRun.error))
  assert.match(JSON.stringify(freshRun.content),/fresh-agent-ok/)
  await Promise.all([...releases].map(fn=>fn(id,{agent:old})))
  rt.scopeCodeMode(old)
  assert.ok(ToolStep.capture(ctx.tools,fresh).declarations.some(x=>x.name==='run_code'))
  unblock()
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(notices,[])
})
