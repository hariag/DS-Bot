import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createGitGovernanceSchedule,
  GIT_GOVERNANCE_POLL_SECONDS,
  GIT_GOVERNANCE_SCHEDULE_TITLE,
} from '../src/host/git-governance-schedule.mjs'
import { install as installSchedules } from '../src/host/schedules.js'
import { fakeContext } from './fake-ctx.js'

test('git governance schedule binds to active Main Bot, tracks part moves, preserves pauses and disables cleanly', async (t) => {
  const rows = new Map()
  let seq = 0, revision = 0
  const host = {
    async create(request) {
      const id = 'gov-' + ++seq
      const row = {
        id,
        title: request.title,
        prompt: request.prompt,
        target: request.target,
        kind: request.timing.kind,
        everySeconds: request.timing.every_seconds,
        status: 'active',
        updatedAt: String(++revision),
      }
      rows.set(id, row)
      return structuredClone(row)
    },
    catalog: async () => structuredClone([...rows.values()]),
    async edit({ id, action, expectedUpdatedAt, patch }) {
      const row = rows.get(id)
      if (row?.updatedAt !== expectedUpdatedAt) return { code: 'schedule_conflict' }
      if (action === 'delete') { rows.delete(id); return { id, deleted: true } }
      Object.assign(row, Object.fromEntries(Object.entries(patch).filter(([k]) => k !== 'timing' && k !== 'active')))
      if (patch.timing) Object.assign(row, { kind: patch.timing.kind, everySeconds: patch.timing.every_seconds })
      if (patch.active !== undefined) row.status = patch.active ? 'active' : 'paused'
      row.updatedAt = String(++revision)
      return structuredClone(row)
    },
  }

  let currentChat = 'chat-chief-1'
  const drains = []
  const rt = {
    config: {},
    state: { mainBotIds: ['chief'], bots: { chief: { id: 'chief', private: false } }, rooms: {} },
    load: async () => {},
    readOnly: () => undefined,
    homeLockVersion: () => 1,
    botOf: id => rt.state.bots[id],
    chatOf: id => (id === 'chief' ? currentChat : undefined),
    save: async () => {},
    onSaved: () => () => {},
    onHomeDrain: fn => drains.push(fn),
    warn: () => {},
  }
  const mgr = createGitGovernanceSchedule(rt, () => host)
  t.after(async () => { for (const fn of drains) await fn() })

  rt.state.bots.chief.kickoff = { text: 'welcome' }
  await mgr.reconcile()
  assert.equal(rows.size, 0)
  delete rt.state.bots.chief.kickoff

  let hasTargets = false
  rt.hasGitGovernanceTargets = () => hasTargets
  await mgr.reconcile()
  assert.equal(rows.size, 0)

  hasTargets = true
  await mgr.reconcile()
  assert.equal(rows.size, 1)

  const [row] = rows.values()
  assert.equal(row.title, GIT_GOVERNANCE_SCHEDULE_TITLE)
  assert.equal(row.everySeconds, GIT_GOVERNANCE_POLL_SECONDS)
  assert.equal(row.target.sessionId, 'chat-chief-1')
  assert.match(row.prompt, /git_governance_snapshot/)
  assert.match(row.prompt, /git_governance_action/)
  assert.match(row.prompt, /confirm_issue.*merge_pull.*prune_branch/s)
  assert.match(row.prompt, /Issues.*Pull\/Merge Requests.*分支/s)

  currentChat = 'chat-chief-2'
  await mgr.reconcile()
  assert.equal(row.target.sessionId, 'chat-chief-2')

  row.status = 'paused'
  row.prompt = `${row.prompt}\n附加关注 hariag/DS-Bot`
  await mgr.reconcile()
  assert.equal(row.status, 'paused')
  assert.equal(rt.state.gitGovernanceSchedule.paused, true)
  rt.config.gitGovernance = { pollSeconds: 900 }
  await mgr.reconcile()
  assert.equal(row.everySeconds, 900)
  assert.equal(row.status, 'paused')
  assert.match(row.prompt, /每 15 分钟/)
  assert.ok(row.prompt.endsWith('\n附加关注 hariag/DS-Bot'))

  rt.config.gitGovernance = false
  await mgr.reconcile()
  assert.equal(rows.size, 0)
  assert.equal(rt.state.gitGovernanceSchedule, undefined)

  rt.config.gitGovernance = {}
  await mgr.reconcile()
  assert.equal(rows.size, 1)
  hasTargets = false
  await mgr.reconcile()
  assert.equal(rows.size, 0)
  assert.equal(rt.state.gitGovernanceSchedule, undefined)
})

test('schedules hook suppresses DSBOT-GIT/governance change notices and delivers only when targets exist and idle', async (t) => {
  const drains = new Set(), delivered = []
  let hasTargets = false
  const row = {
    id: 'sched-git',
    title: GIT_GOVERNANCE_SCHEDULE_TITLE,
    prompt: 'check git [DS-Bot git governance timer tok]',
    target: { kind: 'session', sessionId: 'chat-main' },
    kind: 'every',
    everySeconds: GIT_GOVERNANCE_POLL_SECONDS,
    status: 'active',
    updatedAt: '1',
  }
  const ctx = fakeContext({
    services: {
      schedule: {
        catalog: async () => [structuredClone(row)],
        create: async () => { throw new Error('unexpected create') },
        edit: async () => ({ id: row.id }),
      },
    },
  })
  const rt = {
    ctx,
    config: {},
    live: new Map(),
    state: {
      mainBotIds: ['main'],
      bots: { main: { id: 'main', private: false } },
      rooms: {},
      gitGovernanceSchedule: { id: row.id, token: 'tok', target: 'chat-main' },
    },
    chatOwners: new Map([['chat-main', 'main']]),
    groupOwners: new Map(),
    pastOwners: new Map(),
    roomOf: () => undefined,
    botOf: id => rt.state.bots[id],
    chatOf: () => 'chat-main',
    isBotSession: () => true,
    load: async () => {},
    save: async () => {},
    readOnly: () => undefined,
    homeLockVersion: () => 1,
    onSaved: () => () => {},
    onHomeDrain: fn => { drains.add(fn); return () => drains.delete(fn) },
    warn: () => {},
    hasGitGovernanceTargets: () => hasTargets,
  }
  installSchedules(rt)
  t.after(async () => { await Promise.all([...drains].map(fn => fn())); await ctx.dispose() })

  const change = id => ({
    source: { kind: 'schedule' },
    content: [{ type: 'text', text: `[SCHEDULE CHANGE]\nThis notice is not a delivery of the task and needs no action.\nschedule_id_json: ${JSON.stringify(id)}` }],
  })
  const user = { source: { kind: 'user' }, content: [{ type: 'text', text: '检查仓库' }] }
  const ordinaryChange = change('ordinary-user-schedule')
  const incoming = [user, change(row.id), ordinaryChange]
  const [preStep] = ctx.listeners.get('agent/pre-step')
  const decision = await preStep({ agent: { id: 'chat-main' }, messages: incoming }, async () => ({ kind: 'enter', messages: incoming }))
  assert.deepEqual(decision.messages, [user, ordinaryChange])

  const agent = { followup: msg => delivered.push(msg), whenIdle: async () => {} }
  const reminder = {
    source: { kind: 'schedule' },
    content: [{ type: 'text', text: `[SCHEDULE REMINDER]\nschedule_id_json: ${JSON.stringify(row.id)}\noccurrence_at: 2026-12-17T12:00:00+08:00\nreminder_prompt_json: ${JSON.stringify(row.prompt)}` }],
  }
  const [resolve] = ctx.listeners.get('schedule/resolve-agent')

  // No git targets -> skip
  const wrappedNoTargets = await resolve('chat-main', async () => agent)
  wrappedNoTargets.followup(reminder)
  assert.equal(delivered.length, 0)

  // Targets exist but active turn -> skip
  hasTargets = true
  rt.live.set('chat-main', { turn: 't1' })
  const wrappedBusy = await resolve('chat-main', async () => agent)
  wrappedBusy.followup(reminder)
  assert.equal(delivered.length, 0)

  // Targets exist and idle -> deliver
  rt.live.delete('chat-main')
  const wrappedReady = await resolve('chat-main', async () => agent)
  wrappedReady.followup(reminder)
  assert.equal(delivered.length, 1)
})
