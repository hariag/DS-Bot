import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { createScope } from '@deepseek-ai/dsh-scope'
import { install } from '../src/host/agent-commands.js'

const waitForCatalogRefresh = () => new Promise(resolve => setTimeout(resolve, 300))

// A small host `commands` registry with the same contract the real one gives the
// shield: global definitions, per-agent scoped definitions that shadow them, a merged
// list(agent), find/execute, and a `commands/change` event on every registration.
function world({ config = {}, onRegister } = {}) {
  let dshRuns = 0
  const global = new Map()
  const scoped = new Map()
  const listeners = new Map()
  const agents = []
  let changes = 0
  const emit = (event, payload) => { for (const listener of listeners.get(event) ?? []) listener(payload) }
  const notify = () => { changes += 1; emit('commands/change', {}) }
  const effective = (sessionId) => {
    const map = new Map(global)
    for (const [name, definition] of scoped.get(sessionId) ?? []) map.set(name, definition)
    return map
  }
  const service = {
    notifyChange: notify,
    list: agent => [...effective(agent.session.id).values()].sort((a, b) => (a.name < b.name ? -1 : 1)),
    find: (agent, name) => effective(agent.session.id).get(name),
    async execute(agent, line) {
      const at = line.indexOf(' ')
      const name = (at === -1 ? line : line.slice(0, at)).replace(/^\//, '')
      const rawInput = at === -1 ? '' : line.slice(at)
      const definition = effective(agent.session.id).get(name)
      if (definition === undefined) return undefined
      return { result: await definition.handler({ rawInput }) }
    },
  }
  const registerGlobal = (name) => {
    global.set(name, { name, description: `global ${name}`, handler: () => { dshRuns += 1; return { kind: 'success', text: 'DSH ran' } } })
    service.notifyChange()
  }
  const registerScoped = (sessionId, name, handler = () => ({ kind: 'success', text: `scoped ${name}` })) => {
    const map = scoped.get(sessionId) ?? new Map()
    if (map.has(name)) throw new Error(`command "${name}" is already registered in this scope`)
    map.set(name, { name, description: `scoped ${name}`, handler })
    scoped.set(sessionId, map)
    service.notifyChange()
    return () => { map.delete(name); service.notifyChange() }
  }
  // The child context a plugin mounted under an agent's context gets. The shield reads
  // a context-bound view of the shared host registry through reflection (`get`), as it
  // does in the real host. Views differ, but they all mutate/notify the same registry.
  const childOf = (sessionId) => {
    const viewProperties = new Map()
    const commands = new Proxy(service, {
      get(target, property, receiver) {
        if (property === Symbol.for('cordis.original')) return target
        if (viewProperties.has(property)) return viewProperties.get(property)
        if (property === 'register') return definition => {
          onRegister?.(sessionId, definition)
          const map = scoped.get(sessionId) ?? new Map()
          if (map.has(definition.name)) throw new Error(`command "${definition.name}" is already registered in this scope`)
          map.set(definition.name, definition)
          scoped.set(sessionId, map)
          target.notifyChange()
          return () => { map.delete(definition.name); target.notifyChange() }
        }
        return Reflect.get(target, property, receiver)
      },
      set(_target, property, value) {
        // Cordis traceable services keep a context-local property shadow. Mutating
        // commands.notifyChange on this proxy does not alter the root registry.
        viewProperties.set(property, value)
        return true
      },
    })
    return { commands, get: name => (name === 'commands' ? commands : undefined) }
  }
  const cleanups = []
  const ctx = {
    effect(run) { cleanups.push(run()) },
    on(event, listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener])
      return () => {}
    },
    get: name => (name === 'commands' ? service : name === 'agents' ? { list: () => agents } : undefined),
  }
  const saved = []
  const rt = {
    ctx,
    config,
    onSaved: listener => { saved.push(listener); return () => {} },
    saved,
    chatOwners: new Map(),
    rooms: new Map(),
    roomOf: id => rt.rooms.get(id),
    warn: (...args) => rt.warnings.push(args.join(' ')),
    warnings: [],
  }
  const agent = (sessionId) => {
    const entry = {
      session: { id: sessionId },
      ctx: {
        plugin(definition) {
          definition.apply(childOf(sessionId))
          return { dispose() { /* the agent scope disposes the fiber */ } }
        },
      },
    }
    agents.push(entry)
    return entry
  }
  return { cleanups, ctx, rt, service, registerGlobal, registerScoped, emit, agent, agents, runs: () => dshRuns, changes: () => changes }
}

test('the shield shadows every command a Bot sees and refuses a typed command with its arguments', () => {
  const w = world()
  install(w.rt)
  w.rt.chatOwners.set('a', 'a')
  w.registerGlobal('plan')
  w.registerGlobal('compact')
  const a = w.agent('a')
  w.emit('agent/created', { agent: a })

  assert.equal(w.service.find(a, 'plan').description, 'global plan', 'the shadow keeps the cached catalog descriptor')
  assert.equal(w.service.list(a).length, 2, 'every command the Bot sees has a shadow')
  return w.service.execute(a, '/plan 明天上线').then(({ result }) => {
    assert.equal(result.kind, 'error')
    assert.match(result.text, /DSH \/plan command does not run in a Bot's chat/)
    assert.equal(w.runs(), 0, 'the DSH handler never ran')
  })
})

test('one Bot\u2019s shadow stays out of another Bot\u2019s commands', async () => {
  const w = world()
  install(w.rt)
  w.rt.chatOwners.set('a', 'a').set('b', 'b')
  w.registerGlobal('plan')
  const a = w.agent('a')
  const b = w.agent('b')
  // Only a's agent is mounted, so only a is shadowed; b's scope is untouched.
  w.emit('agent/created', { agent: a })
  assert.equal(w.service.find(a, 'plan').description, 'global plan')
  assert.equal(w.service.find(b, 'plan').description, 'global plan')
  const { result } = await w.service.execute(b, '/plan 明天上线')
  assert.equal(result.kind, 'success')
  assert.equal(w.runs(), 1, 'the other Bot still runs the DSH command')
})

test('two mounted agents are both shielded, each with its own Session\u2019s refusal', async () => {
  const w = world()
  install(w.rt)
  w.rt.chatOwners.set('a', 'a')
  w.rt.rooms.set('r1', { id: 'r1' })
  w.registerGlobal('plan')
  w.registerGlobal('goal')
  // Both agents arrive after install, like the second and later Bots in a running team:
  // the reflection (not `inject`) is what makes the second mount find the service too.
  const a = w.agent('a')
  const room = w.agent('r1')
  w.emit('agent/created', { agent: a })
  w.emit('agent/created', { agent: room })

  assert.equal(w.service.find(a, 'plan').description, 'global plan')
  assert.equal(w.service.find(room, 'plan').description, 'global plan')

  const fromBot = await w.service.execute(a, '/plan 明天上线')
  const fromGroup = await w.service.execute(room, '/goal 明天上线')
  assert.equal(fromBot.result.kind, 'error')
  assert.equal(fromGroup.result.kind, 'error')
  // Each shadow answers for its own Session: neither refusal leaks into the other's
  // surface, and no DSH handler ran for either agent.
  assert.match(fromBot.result.text, /Bot's chat/)
  assert.doesNotMatch(fromBot.result.text, /group chat/)
  assert.match(fromGroup.result.text, /group chat/)
  assert.doesNotMatch(fromGroup.result.text, /Bot's chat/)
  assert.equal(w.runs(), 0)
})

test('200 scoped sessions keep catalogs stable and host command changes emit one invalidation', async () => {
  const w = world()
  for (let i = 0; i < 15; i += 1) w.registerGlobal(`command-${i}`)
  install(w.rt)

  const baseline = w.changes()
  const agents = []
  for (let i = 0; i < 200; i += 1) {
    const sessionId = `bot-${i}`
    w.rt.chatOwners.set(sessionId, sessionId)
    const agent = w.agent(sessionId)
    agents.push(agent)
    w.emit('agent/created', { agent })
  }

  for (const agent of agents) {
    assert.equal(w.service.list(agent).length, 15)
    assert.equal(w.service.find(agent, 'command-0').description, 'global command-0')
  }
  await waitForCatalogRefresh()
  assert.equal(w.changes() - baseline, 0, 'scoped handler changes do not invalidate every client catalog')

  // A real host command change updates every shield and emits one global invalidation.
  const beforeNewCommand = w.changes()
  w.registerGlobal('new-command')
  await waitForCatalogRefresh()
  assert.equal(w.changes() - beforeNewCommand, 1)
  for (const agent of agents) assert.equal(w.service.find(agent, 'new-command').description, 'global new-command')
})

test('a burst of host command registrations sends one catalog invalidation', async () => {
  const w = world()
  install(w.rt)
  w.rt.chatOwners.set('a', 'a')
  const a = w.agent('a')
  w.emit('agent/created', { agent: a })

  const baseline = w.changes()
  for (let i = 0; i < 10; i += 1) w.registerGlobal(`late-${i}`)
  await waitForCatalogRefresh()

  assert.equal(w.changes() - baseline, 1)
  for (let i = 0; i < 10; i += 1) {
    assert.equal(w.service.find(a, `late-${i}`).description, `global late-${i}`)
  }
})

test('a group chat\u2019s own Session is covered and its /goal points at the group goal', async () => {
  const w = world()
  install(w.rt)
  w.rt.rooms.set('r1', { id: 'r1' })
  w.registerGlobal('goal')
  const room = w.agent('r1')
  w.emit('agent/created', { agent: room })
  assert.equal(w.service.find(room, 'goal').description, 'global goal')
  const { result } = await w.service.execute(room, '/goal 明天上线')
  assert.equal(result.kind, 'error')
  assert.match(result.text, /Use the group Goal in the group details panel instead/)
  assert.equal(w.runs(), 0)
})

test('a command registered after the agent is covered by the next commands/change', async () => {
  const w = world()
  install(w.rt)
  w.rt.chatOwners.set('a', 'a')
  w.registerGlobal('plan')
  const a = w.agent('a')
  w.emit('agent/created', { agent: a })
  w.registerGlobal('model')
  await waitForCatalogRefresh()
  assert.equal(w.service.find(a, 'model').description, 'global model')
  const { result } = await w.service.execute(a, '/model cheap')
  assert.equal(result.kind, 'error')
  assert.equal(w.runs(), 0)
})

test('a Bot whose agent arrives before its state entry gets the shield on the next save', async () => {
  const w = world()
  install(w.rt)
  w.registerGlobal('plan')
  const a = w.agent('a')
  // The agent is created first, like a Bot created a moment ago: the state does not know
  // the chat yet, so the shield mounts and registers nothing.
  w.emit('agent/created', { agent: a })
  assert.equal(w.service.find(a, 'plan').description, 'global plan')
  // The Bot is saved; the shield re-checks and registers its shadows.
  w.rt.chatOwners.set('a', 'a')
  const beforeFirstSave = w.changes()
  for (const listener of w.rt.saved) listener()
  assert.equal(w.service.find(a, 'plan').description, 'global plan')
  await waitForCatalogRefresh()
  assert.equal(w.changes() - beforeFirstSave, 0)
  for (const listener of w.rt.saved) listener()
  await waitForCatalogRefresh()
  assert.equal(w.changes() - beforeFirstSave, 0, 'scoped coverage changes keep the client catalog valid')
  const { result } = await w.service.execute(a, '/plan 明天上线')
  assert.equal(result.kind, 'error')
  assert.equal(w.runs(), 0)
})

test('the shield switch turns it off and leaves the DSH commands alone', async () => {
  const w = world({ config: { commandShield: false } })
  install(w.rt)
  w.rt.chatOwners.set('a', 'a')
  w.registerGlobal('plan')
  const a = w.agent('a')
  w.emit('agent/created', { agent: a })
  assert.equal(w.service.find(a, 'plan').description, 'global plan')
  const { result } = await w.service.execute(a, '/plan 明天上线')
  assert.equal(result.kind, 'success')
  assert.equal(w.runs(), 1)
})


test('unloading the plugin lifts commands from agents that stay alive', async () => {
  const w = world()
  install(w.rt)
  w.rt.chatOwners.set('a', 'a')
  w.registerGlobal('plan')
  const a = w.agent('a')
  w.emit('agent/created', { agent: a })
  assert.equal(w.service.find(a, 'plan').description, 'global plan')
  const beforeCleanup = w.changes()
  for (const cleanup of w.cleanups) cleanup?.()
  assert.equal(w.service.find(a, 'plan').description, 'global plan')
  assert.equal(w.changes() - beforeCleanup, 0, 'unmounting a shadow keeps the client catalog descriptor valid')
  for (const saved of w.rt.saved) saved()
  assert.equal((await w.service.execute(a, '/plan')).result.kind, 'success')
})

test('same-scope commands keep their own handler without logging rt.warn across resyncs', async () => {
  const w = world()
  install(w.rt)
  w.rt.chatOwners.set('a', 'a')
  w.registerGlobal('plan')
  w.registerScoped('a', 'computer-use', () => ({ kind: 'success', text: 'computer-use ran' }))
  const a = w.agent('a')
  w.emit('agent/created', { agent: a })

  // Trigger repeated commands/change resyncs (including registering new global commands).
  w.registerGlobal('compact')
  w.emit('commands/change', {})
  w.emit('commands/change', {})

  assert.deepEqual(w.rt.warnings, [], 'expected same-scope collisions must not log rt.warn')
  assert.equal((await w.service.execute(a, '/computer-use')).result.text, 'computer-use ran')
  assert.equal((await w.service.execute(a, '/plan')).result.kind, 'error')
  assert.equal((await w.service.execute(a, '/compact')).result.kind, 'error')
  assert.equal(w.runs(), 0)
})

test('unexpected registration failures warn once per session, command, and reason, and reset on recovery or unmount', async () => {
  let failMessage = 'registry temporarily closed'
  const w = world({
    onRegister: (_sessionId, definition) => {
      if (definition.name === 'plan' && failMessage !== undefined) {
        throw new Error(failMessage)
      }
    },
  })
  install(w.rt)
  w.rt.chatOwners.set('a', 'a').set('b', 'b')
  w.registerGlobal('plan')
  w.registerGlobal('compact')

  const a = w.agent('a')
  w.emit('agent/created', { agent: a })
  assert.equal(w.rt.warnings.length, 1)
  assert.match(w.rt.warnings[0], /plan.*a.*registry temporarily closed/)

  // Repeated commands/change resyncs with the same error do not spam warnings.
  w.emit('commands/change', {})
  w.emit('commands/change', {})
  assert.equal(w.rt.warnings.length, 1)

  // A different session hitting the same unexpected error still warns once for that session.
  const b = w.agent('b')
  w.emit('agent/created', { agent: b })
  assert.equal(w.rt.warnings.length, 2)
  assert.match(w.rt.warnings[1], /plan.*b.*registry temporarily closed/)

  // A different failure reason for the same command warns once for each affected session.
  failMessage = 'command "plan" is already registered (for a per-agent variant, mount a command-injected plugin under that agent\'s `agent.ctx`)'
  w.emit('commands/change', {})
  assert.equal(w.rt.warnings.length, 4, 'global-layer collision is unexpected and must still warn')
  w.emit('commands/change', {})
  assert.equal(w.rt.warnings.length, 4, 'new reason is also deduplicated across subsequent resyncs')

  // Recovery clears dedupe state, so a future failure warns again.
  failMessage = undefined
  w.emit('commands/change', {})
  assert.equal((await w.service.execute(a, '/plan')).result.kind, 'error')
  failMessage = 'registry temporarily closed'
  w.emit('commands/change', {})
  assert.equal(w.rt.warnings.length, 6, 'failure after a successful registration warns again')

  // Unmounting and remounting clears dedupe state for that session.
  w.emit('agent/disposed', { agent: a })
  w.emit('agent/created', { agent: a })
  assert.equal(w.rt.warnings.length, 7, 'failure after unmount and remount warns again')
})

test('real DSH CommandRuntime contract: agent-scoped command keeps its handler with zero rt.warn while globals are shadowed', async (t) => {
  const ctx = new Context()
  await ctx.plugin(CommandRuntime)
  t.after(async () => { await ctx.fiber.dispose() })

  const warnings = []
  const rt = {
    ctx,
    config: {},
    chatOwners: new Map([['bot-session', 'bot-1']]),
    warn: (...args) => warnings.push(args.join(' ')),
  }
  install(rt)

  let globalRuns = 0
  let computerUseRuns = 0
  let commandsService
  await ctx.plugin({
    inject: ['commands'],
    apply(inner) {
      commandsService = inner.commands
      inner.commands.register({
        name: 'plan',
        description: 'Global plan command',
        handler: () => { globalRuns += 1; return { kind: 'success', text: 'global plan ran' } },
      })
    },
  })

  const makeAgent = (sessionId) => {
    const events = []
    const agent = {
      session: { id: sessionId, append: (type, data) => events.push({ type, data }) },
      ctx: undefined,
    }
    const scope = createScope(ctx, agent)
    t.after(async () => { await scope.dispose() })
    agent.ctx = scope.ctx
    return { agent, events }
  }

  const { agent: botAgent } = makeAgent('bot-session')
  const { agent: plainAgent } = makeAgent('plain-session')

  // Register an agent-scoped /computer-use command in botAgent's exact scope, just like DSH does.
  await botAgent.ctx.plugin({
    name: 'test-computer-use',
    inject: ['commands'],
    apply(child) {
      child.commands.register({
        name: 'computer-use',
        description: 'Agent-scoped computer-use command',
        handler: () => { computerUseRuns += 1; return { kind: 'success', text: 'computer-use active' } },
      })
    },
  })

  // Confirm DSH's real contract: descriptors have no scope field, and same-scope re-registration
  // throws `command "<name>" is already registered in this scope`.
  const beforeDescriptors = commandsService.list(botAgent)
  const cuDescriptor = beforeDescriptors.find(d => d.name === 'computer-use')
  assert.ok(cuDescriptor)
  assert.equal('scope' in cuDescriptor, false)
  assert.throws(
    () => botAgent.ctx.get('commands').register({
      name: 'computer-use',
      description: 'duplicate',
      handler: () => ({ kind: 'success' }),
    }),
    /^Error: command "computer-use" is already registered in this scope$/,
  )

  // Mount the command shield via agent/created and wait for serial listeners.
  await ctx.serial('agent/created', { agent: botAgent })
  await ctx.serial('agent/created', { agent: plainAgent })

  // Trigger multiple commands/change events by adding and removing another global command.
  let liftCompact
  await ctx.plugin({
    inject: ['commands'],
    apply(inner) {
      liftCompact = inner.commands.register({
        name: 'compact',
        description: 'Global compact command',
        handler: () => { globalRuns += 1; return { kind: 'success', text: 'global compact ran' } },
      })
    },
  })
  liftCompact()
  await ctx.plugin({
    inject: ['commands'],
    apply(inner) {
      inner.commands.register({
        name: 'compact',
        description: 'Global compact command',
        handler: () => { globalRuns += 1; return { kind: 'success', text: 'global compact ran' } },
      })
    },
  })
  await waitForCatalogRefresh()

  assert.deepEqual(warnings, [], 'no rt.warn should be emitted for real DSH same-scope command collisions')

  const signal = new AbortController().signal
  const botPlan = await commandsService.execute(botAgent, '/plan now', [], signal)
  assert.equal(botPlan.result.kind, 'error')
  assert.match(botPlan.result.text, /DSH \/plan command does not run in a Bot's chat/)

  const botCompact = await commandsService.execute(botAgent, '/compact', [], signal)
  assert.equal(botCompact.result.kind, 'error')
  assert.match(botCompact.result.text, /DSH \/compact command does not run in a Bot's chat/)

  const botComputerUse = await commandsService.execute(botAgent, '/computer-use', [], signal)
  assert.equal(botComputerUse.result.kind, 'success')
  assert.equal(botComputerUse.result.text, 'computer-use active')
  assert.equal(computerUseRuns, 1)

  const plainPlan = await commandsService.execute(plainAgent, '/plan now', [], signal)
  assert.equal(plainPlan.result.kind, 'success')
  assert.equal(plainPlan.result.text, 'global plan ran')
  assert.equal(globalRuns, 1)
})
