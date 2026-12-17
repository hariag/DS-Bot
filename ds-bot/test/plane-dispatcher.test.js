import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseRole, roleFromLabels, roleFromModules, roleFromMemberRecord, roleFromAssignees, resolveRole, gateReason, computeReady, score, loadConfig, dependencyRefs, install, DEFAULTS } from '../src/host/plane-dispatcher.js'

const states = {
  todo: { id: 'todo', group: 'unstarted', name: 'Todo' },
  doing: { id: 'doing', group: 'started', name: 'In Progress' },
  done: { id: 'done', group: 'completed', name: 'Done' },
  cancelled: { id: 'cancelled', group: 'cancelled', name: 'Cancelled' },
}

const config = {
  ...DEFAULTS,
  projectIdentifier: 'VOINSIGHT',
  roles: { 前端开发: '前端开发', 运维工程师: '运维工程师', 测试工程师: '测试工程师' },
  gates: { skipText: ['需用户', '授权', '决策'], blockedCards: ['VOINSIGHT-43'] },
  followup: { ...DEFAULTS.followup },
}

const item = (over = {}) => ({
  id: 'i1', identifier: 'VOINSIGHT-1', name: 'demo', state: 'todo', priority: 'medium',
  start_date: '2026-12-01', target_date: '2026-12-05', parent: null,
  description_html: '<p><strong>负责人：</strong>前端开发</p>',
  ...over,
})

test('parseRole handles bold tags, slash and parentheses', () => {
  assert.equal(parseRole('<p><strong>负责人：</strong>前端开发</p>'), '前端开发')
  assert.equal(parseRole('<p>负责人：运维工程师 / 测试工程师</p>'), '运维工程师')
  assert.equal(parseRole('<p>负责人：项目经理（协调：客户）</p>'), '项目经理')
  assert.equal(parseRole('<p>无</p>'), '')
})

test('dependencyRefs reads only the 依赖 clause', () => {
  assert.deepEqual(dependencyRefs('<p>依赖 35、41</p>'), [35, 41])
  assert.deepEqual(dependencyRefs('<p>依赖 VOINSIGHT-12</p>', 'VOINSIGHT'), [12])
  assert.deepEqual(dependencyRefs('<p>没有依赖说明</p>'), [])
})

test('gateReason blocks text and explicit list', () => {
  assert.equal(gateReason(item({ description_html: '需用户确认' }), config), 'blocked:text:需用户')
  assert.equal(gateReason(item({ identifier: 'VOINSIGHT-43' }), config), 'blocked:list')
  assert.equal(gateReason(item(), config), '')
})

test('score prefers overdue then priority', () => {
  const today = new Date('2026-12-03T00:00:00Z')
  const overdue = score(item({ target_date: '2026-12-01' }), today)
  const future = score(item({ target_date: '2026-12-10' }), today)
  const urgent = score(item({ target_date: '2026-12-10', priority: 'urgent' }), today)
  assert.ok(overdue > future)
  assert.ok(urgent > future)
})

test('computeReady has no due-date gate and checks dependencies', () => {
  const items = [
    item({ id: 'a', identifier: 'VOINSIGHT-A', sequence_id: 1 }),
    item({ id: 'b', identifier: 'VOINSIGHT-B', sequence_id: 2, state: 'done' }),
    item({ id: 'c', identifier: 'VOINSIGHT-C', sequence_id: 3, parent: 'a', state: 'doing' }),
    item({ id: 'd', identifier: 'VOINSIGHT-D', sequence_id: 4, start_date: '2026-12-10' }),
    item({ id: 'e', identifier: 'VOINSIGHT-E', sequence_id: 5, description_html: '负责人：数据库管理员' }),
    item({ id: 'f', identifier: 'VOINSIGHT-F', sequence_id: 6, description_html: '负责人：运维工程师' }),
    item({ id: 'g', identifier: 'VOINSIGHT-G', sequence_id: 7, description_html: '<p>负责人：运维工程师</p><p>依赖 6</p>' }),
    item({ id: 'h', identifier: 'VOINSIGHT-H', sequence_id: 8, start_date: '2026-12-02', description_html: '<p>负责人：运维工程师</p><p>依赖 2</p>' }),
    item({ id: 'x', identifier: undefined, sequence_id: 43, description_html: '<p>负责人：运维工程师</p><p>需用户确认</p>' }),
  ]
  const { ready, skipped, active } = computeReady(items, states, config, new Date('2026-12-03T00:00:00Z'))
  assert.deepEqual(ready.map(r => r.id), ['VOINSIGHT-F', 'VOINSIGHT-H', 'VOINSIGHT-D'])
  assert.ok(!ready.some(r => r.id === 'VOINSIGHT-A'), 'parent aggregate is not dispatched directly')
  assert.deepEqual(active.map(a => a.id), ['VOINSIGHT-C'], 'in-progress cards are follow-up only')
  const reasons = skipped.map(s => s.reason)
  assert.ok(reasons.includes('role-unmapped:数据库管理员'))
  assert.ok(reasons.some(r => r.startsWith('deps-pending:')), 'unfinished dependency blocks start')
  assert.deepEqual(skipped.find(s => s.id === 'VOINSIGHT-43'), { id: 'VOINSIGHT-43', reason: 'blocked:list' },
    'an explicit hold takes precedence when the card identifier is derived from its sequence number')
})

test('a dependency on another project never resolves against a local card with the same number', () => {
  const { ready, skipped } = computeReady([
    item({ id: 'done', sequence_id: 42, state: 'done' }),
    item({ id: 'external', description_html: '<p>负责人：前端开发</p><p>依赖 OTHER-42</p>' }),
  ], states, config)
  assert.deepEqual(ready, [])
  assert.deepEqual(skipped, [{ id: 'VOINSIGHT-1', reason: 'external-dependency' }])
})

test('loadConfig merges defaults and nested maps', () => {
  const cfg = loadConfig('Z:/definitely-missing.json')
  assert.equal(cfg.enabled, true)
  assert.equal(cfg.mode, 'live')
  assert.equal(cfg.projectId, undefined)
  assert.equal(cfg.tickMs, 10_000)
  assert.deepEqual(cfg.roles, {})
  assert.equal(cfg.followup.idleMinutes, 10)
  assert.equal(cfg.followup.enabled, true)
})

test('legacy references skip release dates and clock times, but keep unknown explicit blockers', () => {
  assert.deepEqual(dependencyRefs('<p>依赖 2026-12-07 17:30 冻结后准备，18:00 进入窗口</p><p>无关 7</p>', 'VOINSIGHT'), [])
  assert.deepEqual(dependencyRefs('<p>依赖 VOINSIGHT-71、#72，2026年12月7日 17：30</p>', 'VOINSIGHT'), [71, 72])
  const { ready, skipped } = computeReady([
    item({ description_html: '<p>负责人：前端开发</p><p>依赖 2026-12-07 17:30，VOINSIGHT-71</p>' }),
  ], states, config)
  assert.deepEqual(ready, [])
  assert.deepEqual(skipped, [{ id: 'VOINSIGHT-1', reason: 'dependency-lookup-unavailable', blockers: ['VOINSIGHT-71'] }])
})

test('roleFromLabels reads role labels from ids and objects', () => {
  const labelNames = { l1: '角色：前端开发', l2: '角色:运维工程师', other: '优先级：P1' }
  assert.equal(roleFromLabels({ labels: ['other', 'l1'] }, labelNames), '前端开发')
  assert.equal(roleFromLabels({ labels: [{ id: 'l2' }] }, labelNames), '运维工程师')
  assert.equal(roleFromLabels({ labels: [{ id: 'x', name: '角色：测试工程师' }] }, labelNames), '测试工程师')
  assert.equal(roleFromLabels({ labels: ['other'] }, labelNames), '')
  assert.equal(roleFromLabels({}, labelNames), '')
})

test('resolveRole prefers explicit owner clause and falls back to role label', () => {
  const labelNames = { l1: '角色：后端开发' }
  assert.equal(resolveRole(item({ labels: ['l1'] }), labelNames), '前端开发')
  assert.equal(resolveRole(item({ description_html: '<p>无</p>', labels: ['l1'] }), labelNames), '后端开发')
  assert.equal(resolveRole(item({ description_html: '<p>无</p>', labels: [] }), labelNames), '')
})

test('computeReady falls back to role labels for ready and active cards', () => {
  const labelNames = { fe: '角色：前端开发', ops: '角色：运维工程师' }
  const items = [
    item({ id: 'owner-ready', identifier: 'VOINSIGHT-1', sequence_id: 1 }),
    item({ id: 'label-ready', identifier: 'VOINSIGHT-2', sequence_id: 2, description_html: '<p>仅标签指定角色</p>', labels: ['fe'] }),
    item({ id: 'label-active', identifier: 'VOINSIGHT-3', sequence_id: 3, state: 'doing', description_html: '<p>进行中无负责人段落</p>', labels: ['ops'] }),
  ]
  const { ready, skipped, active } = computeReady(items, states, config, new Date('2026-12-03T00:00:00Z'), labelNames)
  assert.deepEqual(skipped, [])
  assert.deepEqual(ready.map(r => [r.id, r.role, r.roleSource]), [
    ['VOINSIGHT-1', '前端开发', 'owner'],
    ['VOINSIGHT-2', '前端开发', 'label'],
  ])
  assert.deepEqual(active.map(a => [a.id, a.role, a.roleSource]), [
    ['VOINSIGHT-3', '运维工程师', 'label'],
  ])
})

test('DEFAULTS.gates.skipText ignores RBAC/release prose while still blocking explicit user gates', () => {
  const defaultConfig = { ...DEFAULTS, projectIdentifier: 'TOKENFACT', legacy: false }
  assert.equal(gateReason(item({ description_html: '<p>授权和拒绝各留样例；未授权账户应拒绝访问。</p>' }), defaultConfig), '')
  assert.equal(gateReason(item({ description_html: '<p>验收：有权限的发布决策人签收并附 release notes。</p>' }), defaultConfig), '')
  assert.equal(gateReason(item({ description_html: '<p>需用户确认后再启动真实集群探测。</p>' }), defaultConfig), 'blocked:text:需用户')
  assert.equal(gateReason(item({ description_html: '<p>当前卡待用户授权后才可操作。</p>' }), defaultConfig), 'blocked:text:待用户授权')
  assert.equal(gateReason(item({ description_html: '<p>此项等用户决策后推进。</p>' }), defaultConfig), 'blocked:text:等用户决策')
})

test('parseRole supports 主责 clauses while ignoring headings like 主责与复核 and 主责模块', () => {
  assert.equal(parseRole('<p>主责与复核</p><p>主责 DES；复核 FE</p>'), 'DES')
  assert.equal(parseRole('<p>主责模块：认证</p><p>主责 SEC；复核 架构师</p>'), 'SEC')
  assert.equal(parseRole('<p>主责为QA</p>'), 'QA')
  assert.equal(parseRole('<p>主责与复核</p><p>无明确角色段落</p>'), '')
})

test('computeReady falls back to moduleRoles and maps stream codes to Bot targets', () => {
  const labelNames = { l1: '角色：后端开发' }
  const moduleRoles = { m1: '运维工程师', m2: 'UX设计师', i1: '架构师' }
  const items = [
    item({ id: 'i1', identifier: 'TOKENFACT-1', sequence_id: 1, description_html: '<p>主责 DES；复核 FE</p>' }),
    item({ id: 'l1', identifier: 'TOKENFACT-2', sequence_id: 2, description_html: '<p>无段落</p>', labels: ['l1'] }),
    item({ id: 'm1', identifier: 'TOKENFACT-3', sequence_id: 3, description_html: '<p>仅模块归属 SRE｜SRE</p>' }),
    item({ id: 'm2', identifier: 'TOKENFACT-4', sequence_id: 4, state: 'doing', description_html: '<p>无段落</p>' }),
  ]
  const managedConfig = { ...DEFAULTS, projectIdentifier: 'TOKENFACT', legacy: false }
  const { ready, skipped, active } = computeReady(items, states, managedConfig, new Date('2026-12-03T00:00:00Z'), labelNames, moduleRoles)
  assert.deepEqual(skipped, [])
  assert.equal(roleFromModules({ id: 'm1' }, moduleRoles), '运维工程师')
  assert.equal(resolveRole({ id: 'm1', description_html: '<p>无</p>' }, labelNames, moduleRoles), '运维工程师')
  assert.deepEqual(ready.map(r => [r.id, r.role, r.roleSource, r.target]), [
    ['TOKENFACT-1', 'DES', 'owner', 'UX设计师'],
    ['TOKENFACT-2', '后端开发', 'label', '后端开发'],
    ['TOKENFACT-3', '运维工程师', 'module', '运维工程师'],
  ])
  assert.deepEqual(active.map(a => [a.id, a.role, a.roleSource]), [
    ['TOKENFACT-4', 'UX设计师', 'module'],
  ])
})

test('computeReady reports every open work item without a mapped role, parents included, and keeps parents out of dispatch', () => {
  const managedConfig = { ...DEFAULTS, projectIdentifier: 'TOKENFACT', legacy: false, roles: { 前端开发: '前端开发' } }
  const items = [
    item({ id: 'p1', identifier: 'TOKENFACT-1', sequence_id: 1, description_html: '<p>无角色</p>' }),
    item({ id: 'p2', identifier: 'TOKENFACT-2', sequence_id: 2, description_html: '<p>负责人：前端开发</p>' }),
    item({ id: 'c1', identifier: 'TOKENFACT-3', sequence_id: 3, parent: 'p1', description_html: '<p>负责人：前端开发</p>' }),
    item({ id: 'c2', identifier: 'TOKENFACT-4', sequence_id: 4, parent: 'p2', description_html: '<p>负责人：神秘角色</p>' }),
    item({ id: 'c3', identifier: 'TOKENFACT-5', sequence_id: 5, state: 'done', description_html: '<p>无角色</p>' }),
  ]
  const { ready, excluded, roleViolations } = computeReady(items, states, { ...managedConfig, roles: { 前端开发: '前端开发', 神秘角色: '' } }, new Date('2026-12-03T00:00:00Z'), {}, { p1: '' })
  assert.deepEqual(ready.map(r => r.id), ['TOKENFACT-3'])
  assert.deepEqual(excluded.map(e => [e.id, e.reason]), [['TOKENFACT-1', 'parent-card'], ['TOKENFACT-2', 'parent-card']])
  assert.deepEqual(roleViolations.map(v => [v.id, v.parent, v.reason]), [['TOKENFACT-1', true, 'no-role'], ['TOKENFACT-4', false, 'role-unmapped:神秘角色']])
  const withModule = computeReady(items, states, { ...managedConfig, roles: { 前端开发: '前端开发', 神秘角色: '' } }, new Date('2026-12-03T00:00:00Z'), {}, { p1: '后端开发' })
  assert.deepEqual(withModule.roleViolations.map(v => v.id), ['TOKENFACT-4'])
})

test('roleFromAssignees and computeReady resolve Plane assignees via memberRoles with owner > label > assignee > module precedence', () => {
  const memberRoles = {}
  for (const m of [
    { member: { id: 'm-fe', display_name: 'frontend', email: 'frontend@ops.fanttec.com' } },
    { member: { id: 'm-prod', display_name: 'prod', email: 'prod@ops.fanttec.com' } },
    { member: { id: 'm-admin', display_name: 'admin', first_name: 'Harry', email: 'admin@ops.fanttec.com' } },
  ]) {
    const r = roleFromMemberRecord(m)
    if (r) memberRoles[m.member.id] = r
  }
  assert.equal(memberRoles['m-fe'], '前端开发')
  assert.equal(memberRoles['m-prod'], '产品经理')
  assert.equal(memberRoles['m-admin'], undefined, 'non-role admin member must not map to a Bot role')

  const labelNames = { l1: '角色：后端开发' }
  const moduleRoles = { a1: '架构师', l1: '测试工程师' }
  const items = [
    item({ id: 'a1', identifier: 'TOKENFACT-566', sequence_id: 566, description_html: '<p>无角色段落</p>', assignees: ['m-fe'] }),
    item({ id: 'a2', identifier: 'TOKENFACT-568', sequence_id: 568, description_html: '<p>无角色段落</p>', assignees: ['m-prod'] }),
    item({ id: 'l1', identifier: 'TOKENFACT-569', sequence_id: 569, description_html: '<p>无角色段落</p>', labels: ['l1'], assignees: ['m-fe'] }),
    item({ id: 'o1', identifier: 'TOKENFACT-570', sequence_id: 570, description_html: '<p>负责人：运维工程师</p>', labels: ['l1'], assignees: ['m-fe'] }),
    item({ id: 'u1', identifier: 'TOKENFACT-571', sequence_id: 571, description_html: '<p>无角色段落</p>', assignees: ['m-admin'] }),
  ]
  const managedConfig = { ...DEFAULTS, projectIdentifier: 'TOKENFACT', legacy: false }
  const { ready, skipped, roleViolations } = computeReady(items, states, managedConfig, new Date('2026-12-03T00:00:00Z'), labelNames, moduleRoles, memberRoles)
  assert.deepEqual(ready.map(r => [r.id, r.roleSource, r.target]), [
    ['TOKENFACT-566', 'assignee', '前端开发'],
    ['TOKENFACT-568', 'assignee', '产品经理'],
    ['TOKENFACT-569', 'label', '后端开发'],
    ['TOKENFACT-570', 'owner', '运维工程师'],
  ])
  assert.deepEqual(skipped.map(s => [s.id, s.reason]), [['TOKENFACT-571', 'no-role']])
  assert.deepEqual(roleViolations.map(v => v.id), ['TOKENFACT-571'])
  assert.equal(roleFromAssignees(items[0], memberRoles), '前端开发')
  assert.equal(resolveRole(items[0], labelNames, moduleRoles, memberRoles), '前端开发')
  assert.equal(roleFromAssignees({ assignees: [{ id: 'm-fe', display_name: 'qa' }] }, memberRoles), '前端开发')
  assert.equal(roleFromAssignees({ assignees: [{ id: 'unlisted', display_name: 'qa' }] }, memberRoles), '')
  assert.equal(roleFromAssignees({ assignees: ['m-fe', 'm-prod'] }, memberRoles), '')
  assert.equal(roleFromAssignees({ assignees: ['m-prod', 'm-fe'] }, memberRoles), '')
})

test('followup cooldown backs off exponentially on unchanged updated_at and resets when updated_at changes', async (t) => {
  const baseMs = 2_000_000_000_000
  t.mock.timers.enable({ apis: ['Date'], now: baseMs })
  const home = mkdtempSync(join(tmpdir(), 'plane-backoff-'))
  const dir = join(home, 'plane-dispatcher')
  mkdirSync(dir)
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    enabled: true, mode: 'live', tickMs: 100_000, planePollMs: 1,
    baseUrl: 'https://mock.example', workspace: 'ws', projectId: 'proj', projectIdentifier: 'PROJ',
    roles: { Engineer: 'Engineering Bot' },
    gates: { blockedCards: [], skipText: [] },
    followup: { enabled: true, idleMinutes: 10, cooldownMinutes: 120, maxPerTick: 1, roomName: 'Ops', sender: 'Lead' },
  }))
  let updatedAt = new Date(baseMs - 60 * 60_000).toISOString()
  let postedCount = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = async url => ({
    ok: true,
    json: async () => ({
      results: String(url).includes('/states/')
        ? [{ id: 's', group: 'started' }]
        : String(url).includes('/labels/')
          ? []
          : [{ id: 'c1', sequence_id: 1, state: 's', description_html: '负责人：Engineer', updated_at: updatedAt }],
    }),
  })
  let stop
  t.after(() => {
    stop?.()
    globalThis.fetch = originalFetch
    rmSync(home, { recursive: true, force: true })
  })
  const rt = {
    home,
    secretValue: () => 'tok',
    onHomeDrain: cb => { stop = cb },
    state: { rooms: { room: { id: 'room', name: 'Ops', members: ['lead', 'eng'] } } },
    findBot: name => (name === 'Engineering Bot' ? { id: 'eng' } : name === 'Lead' ? { id: 'lead' } : undefined),
    postToRoom: async () => { postedCount++; return { seq: postedCount } },
  }
  install(rt)

  await rt.planeDispatcherTick()
  assert.equal(postedCount, 1, '1st nudge fires immediately')

  // +120m + 1s -> 2nd nudge fires (cooldown was base 120m), streak increments to 2 (next cooldown = 240m)
  t.mock.timers.tick(120 * 60_000 + 1_000)
  await rt.planeDispatcherTick()
  assert.equal(postedCount, 2, '2nd nudge fires after base 120m cooldown')

  // +150m (< 240m) -> must stay in cooldown because updated_at did not change
  t.mock.timers.tick(150 * 60_000)
  await rt.planeDispatcherTick()
  assert.equal(postedCount, 2, 'must back off to 240m when updated_at is unchanged')

  // +90m + 1s (total 240m + 1s since 2nd nudge) -> 3rd nudge fires, next cooldown = 480m
  t.mock.timers.tick(90 * 60_000 + 1_000)
  await rt.planeDispatcherTick()
  assert.equal(postedCount, 3, '3rd nudge fires after 240m backoff')

  // +250m (< 480m) with unchanged updated_at -> stays in cooldown
  t.mock.timers.tick(250 * 60_000)
  await rt.planeDispatcherTick()
  assert.equal(postedCount, 3, 'must back off to 480m on 3rd unchanged streak')

  // Advance updated_at in Plane (20m before current mocked now) -> resets cooldown to base 120m (< 250m elapsed), so fires immediately
  updatedAt = new Date(Date.now() - 20 * 60_000).toISOString()
  t.mock.timers.tick(2_000)
  await rt.planeDispatcherTick()
  assert.equal(postedCount, 4, 'changing updated_at resets cooldown backoff back to base 120m')
  const nudges = JSON.parse(readFileSync(join(dir, 'nudges.json'), 'utf8'))
  assert.equal(Object.values(nudges)[0]?.count, 1)
})
