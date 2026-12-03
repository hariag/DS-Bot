import test from 'node:test'
import assert from 'node:assert/strict'
import { parseRole, gateReason, computeReady, score, loadConfig, DEFAULTS } from '../src/host/plane-dispatcher.js'

const states = {
  todo: { id: 'todo', group: 'unstarted', name: 'Todo' },
  doing: { id: 'doing', group: 'started', name: 'In Progress' },
  done: { id: 'done', group: 'completed', name: 'Done' },
  cancelled: { id: 'cancelled', group: 'cancelled', name: 'Cancelled' },
}

const config = {
  ...DEFAULTS,
  roles: { 前端开发: '前端开发', 运维工程师: '运维工程师', 测试工程师: '测试工程师' },
  gates: { skipText: ['需用户', '授权', '决策'], blockedCards: ['VOINSIGHT-43'] },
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

test('computeReady filters done, parents, future starts, gates and unmapped roles', () => {
  const items = [
    item({ id: 'a', identifier: 'VOINSIGHT-A' }),
    item({ id: 'b', identifier: 'VOINSIGHT-B', state: 'done' }),
    item({ id: 'c', identifier: 'VOINSIGHT-C', parent: 'a', state: 'doing' }),
    item({ id: 'd', identifier: 'VOINSIGHT-D', start_date: '2026-12-10' }),
    item({ id: 'e', identifier: 'VOINSIGHT-E', description_html: '负责人：数据库管理员' }),
    item({ id: 'f', identifier: 'VOINSIGHT-F', description_html: '负责人：运维工程师' }),
  ]
  const { ready, skipped, active } = computeReady(items, states, config, new Date('2026-12-03T00:00:00Z'))
  assert.deepEqual(ready.map(r => r.id), ['VOINSIGHT-F'])
  assert.ok(!ready.some(r => r.id === 'VOINSIGHT-A'), 'parent aggregate is not dispatched directly')
  assert.deepEqual(active.map(a => a.id), ['VOINSIGHT-C'], 'in-progress cards are not re-dispatched')
  const reasons = skipped.map(s => s.reason)
  assert.ok(reasons.includes('not-started'))
  assert.ok(reasons.includes('role-unmapped:数据库管理员'))
})

test('loadConfig merges defaults and nested maps', () => {
  const cfg = loadConfig('Z:/definitely-missing.json')
  assert.equal(cfg.enabled, false)
  assert.equal(cfg.mode, 'shadow')
  assert.equal(cfg.tickMs, 10_000)
  assert.deepEqual(cfg.roles, {})
})
