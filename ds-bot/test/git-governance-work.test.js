import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ensureIssueWork } from '../src/host/git-governance-work.mjs'
import { installHostWorkflow } from '../src/host/host-workflow.mjs'
import { install as installPlaneBoard } from '../src/host/plane-board.js'
import { openTaskStore } from '../src/host/task-store.mjs'
import { privateTempDir } from './private-temp.mjs'

const github = { platform: 'github', host: 'github.com', repo: 'org/sample', roomId: 'group' }
const gitlab = { platform: 'gitlab', host: 'gitlab.example', repo: 'org/nested/sample', roomId: 'group' }
const issue = { number: 7, title: 'Missing field', url: 'https://github.com/org/sample/issues/7' }
const args = { room_id: 'group', owner: '后端开发', reviewer: 'qa', acceptance: 'The field survives a round trip.', evidence: 'The round-trip test dropped the field.' }

function fixture(t, { plane = false } = {}) {
  const bots = {
    main: { id: 'main', name: 'Lead' }, dev: { id: 'dev', name: '后端开发' },
    qa: { id: 'qa', name: 'Review' }, hidden: { id: 'hidden', name: 'Private', private: true },
  }
  const room = { id: 'group', members: Object.keys(bots) }
  const exec = { agent: { id: 'chat-main' } }
  const rt = {
    state: { bots, rooms: { group: room } }, teamTools: [], groupOwners: new Map(),
    botOf: id => bots[id], roomOf: id => id === room.id ? room : undefined,
    selfOf: id => id === 'chat-main' ? 'main' : undefined, chatOf: id => 'chat-' + id,
    isMain: id => id === 'main', goalDispatchBlocked: () => false, hasPlaneBoardAssociation: () => plane,
  }
  const project = { id: 'project', workspace: 'lab', baseUrl: 'https://plane.invalid', identifier: 'LAB', roles: { Server: 'dev' } }
  const items = []
  rt.planeBoardBinding = () => plane ? { ...project } : undefined
  installPlaneBoard(rt, { createClient: () => ({
    listWorkItems: async () => items, listModules: async () => [], listWorkItemRelations: async () => ({}),
    listStates: async () => ['unstarted', 'completed'].map(id => ({ id, group: id })),
    getWorkItem: async id => items.find(item => item.id === id),
  }) })
  let store, dir
  const workflow = installHostWorkflow(rt, {
    defineTool, run: operation => operation(),
    getStore() {
      assert.equal(plane, false, 'Plane groups must never fall back to local registration')
      if (!store) {
        dir = privateTempDir(join(tmpdir(), 'dsbot-issue-work-'))
        store = openTaskStore(join(dir, 'board.sqlite'), {
          assertWriteLock() {}, authorize: input => input.actor === 'user' || workflow.authorize(input),
        })
        workflow.bind(store)
      }
      return store
    },
  })
  t.after(() => {
    workflow.close()
    store?.close()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })
  const tool = rt.teamTools.find(item => item.name === 'board_task')
  const tracker = t.mock.method(tool, 'execute').mock
  const ensure = (options = {}, record = issue, spec = github) => ensureIssueWork(rt, exec, { issue: record, spec, args: { ...args, ...options } })
  return { rt, items, ensure, tracker, get calls() { return tracker.calls }, get store() { return store } }
}

test('confirmed issues register real group bugfix cards, read them back and reuse them on retry', async t => {
  const f = fixture(t)
  const first = await f.ensure()
  assert.deepEqual(first, { source: 'board', roomId: 'group', taskId: first.taskId, identifier: first.taskId, owner: 'dev', status: 'proposed', created: true })
  const requests = f.calls.map(call => call.arguments[0])
  assert.deepEqual(requests.map(input => input.action), ['list', 'register', 'show'])
  assert.ok(requests.every(input => input.room_id === 'group'))
  assert.equal(requests[1].task_id, first.taskId)
  assert.match(requests[1].operation_id, /^git-issue:/)
  const card = f.store.get(first.taskId)
  assert.equal(card.type, 'bugfix')
  assert.equal(card.scope, 'room:group')
  assert.equal(card.owner, 'dev')
  assert.equal(card.reviewer, 'qa')
  assert.equal(card.acceptance, args.acceptance)
  assert.ok(card.description.includes(issue.url) && card.description.includes(args.evidence))
  assert.deepEqual(await f.ensure({ evidence: 'A second check agrees.' }), { ...first, created: false })
  assert.equal(f.store.list().length, 1)
  assert.equal(f.store.get(first.taskId).revision, 1)
  f.store.command({ actor: 'user', operationId: 'note', taskId: first.taskId, expectedRevision: 1, type: 'card-comment', value: { text: 'Keep the owner.' } })
  assert.equal((await f.ensure()).taskId, first.taskId)
  f.rt.state.bots.qa.private = true
  await assert.rejects(f.ensure(), /public Bot/)
  f.rt.state.bots.qa.private = false
  await assert.rejects(f.ensure({ task_id: first.taskId }, { ...issue, number: 8, url: issue.url.slice(0, -1) + '8' }), /exact issue URL/)
  await assert.rejects(f.ensure({ owner: 'qa' }), /exact issue URL/)
  f.store.command({ actor: 'user', operationId: 'archive', taskId: first.taskId, expectedRevision: 2, type: 'archive' })
  await assert.rejects(f.ensure(), /archived/)
  assert.equal(f.store.list().length, 1)
})

test('lost confirmation retries find the original card and distinguish issue prefixes and projects', async t => {
  const f = fixture(t)
  const longer = await f.ensure({}, { number: 70, title: 'See also ' + issue.url, url: issue.url + '0' })
  // list, inspect #70, register #7, lose the first show of #7.
  f.tracker.mockImplementationOnce(() => { throw new Error('readback lost') }, f.tracker.callCount() + 3)
  await assert.rejects(f.ensure(), /readback lost/)
  assert.equal(f.store.list().length, 2)
  const retry = await f.ensure()
  assert.equal(retry.created, false)
  assert.notEqual(retry.taskId, longer.taskId)
  await assert.rejects(f.ensure({ task_id: longer.taskId }), /exact issue URL/)
  const other = await f.ensure({}, { ...issue, url: 'https://gitlab.example/org/nested/sample/-/issues/7' }, gitlab)
  assert.notEqual(other.taskId, retry.taskId)
  assert.equal(f.store.list().length, 3)
})

test('issue work refuses cross-room, hidden, private, paused and ambiguous assignments', async t => {
  const f = fixture(t)
  f.rt.isMainForTurn = () => false
  await assert.rejects(f.ensure(), /Main Bot/)
  f.rt.isMainForTurn = () => true
  await assert.rejects(f.ensure({}, { ...issue, url: 'https://example.invalid/org/sample/issues/7' }), /issue URL/)
  await assert.rejects(f.ensure({ room_id: 'other' }), /project group/)
  f.rt.groupOwners.set('chat-main', { roomId: 'other' })
  await assert.rejects(f.ensure(), /project group/)
  f.rt.groupOwners.clear()
  f.rt.hiddenSessionTools = () => new Set(['board_task'])
  await assert.rejects(f.ensure(), /board_task access/)
  f.rt.hiddenSessionTools = () => new Set()
  for (const owner of ['hidden', 'no-role', 'unknown']) await assert.rejects(f.ensure({ owner }), /public Bot/)
  f.rt.state.bots.qa.name = f.rt.state.bots.dev.name
  await assert.rejects(f.ensure(), /unique Bot name/)
  assert.equal(f.calls.length, 0)
  await assert.rejects(f.ensure({ owner: 'dev', reviewer: 'dev' }), /independent reviewer/)
  f.rt.goalDispatchBlocked = (_room, actor) => actor === 'dev'
  await assert.rejects(f.ensure({ owner: 'dev' }), /paused/)
  assert.equal(f.store.list().length, 0)
})

test('Plane only verifies an open linked work item with the assigned role in the bound project', async t => {
  const f = fixture(t, { plane: true })
  await assert.rejects(f.ensure(), /user must confirm creation/)
  const item = { id: 'item-1', sequence_id: 12, state: 'unstarted', name: 'Field repair', description: '负责人：Server\n' + issue.url + '\n验收：' + args.acceptance }
  f.items.push(item)
  const found = await f.ensure()
  assert.deepEqual(found, { source: 'plane', projectId: 'project', roomId: 'group', taskId: item.id, identifier: 'LAB-12', status: 'unstarted', created: false, owner: 'dev' })
  for (const task_id of ['LAB-12', 'lab-12', '#12', item.id]) assert.deepEqual(await f.ensure({ task_id }), found)
  const binding = f.rt.planeBoardBinding
  let reads = 0
  f.rt.planeBoardBinding = () => ++reads > 2 ? { ...binding(), id: 'changed' } : binding()
  await assert.rejects(f.ensure({ task_id: 'LAB-12' }), /bound project/)
  f.rt.planeBoardBinding = binding
  await assert.rejects(f.ensure({ owner: 'qa' }), /owner role/)
  item.description = '负责人：no-role\n' + issue.url
  await assert.rejects(f.ensure(), /owner role/)
  item.description = '负责人：BE\n' + issue.url + '\n验收：' + args.acceptance
  assert.deepEqual(await f.ensure(), found)
  item.state = 'completed'
  await assert.rejects(f.ensure(), /open Plane work item/)
  f.rt.planeBoardBinding = () => undefined
  await assert.rejects(f.ensure(), /Restore the group/)
  assert.ok(f.calls.every(call => ['list', 'show'].includes(call.arguments[0].action)))
  assert.equal(f.store, undefined)
})
