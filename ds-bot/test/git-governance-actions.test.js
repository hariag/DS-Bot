import assert from 'node:assert/strict'
import test from 'node:test'
import { install } from '../src/host/git-governance.mjs'

const exec = { agent: { id: 'chief' } }
function setup(platform, options = {}) {
  const github = platform === 'github'
  const host = github ? 'github.com' : 'gitlab.com'
  const repo = github ? 'org/repo' : 'org/group/repo'
  const root = github ? 'https://api.github.com/repos/org/repo' : 'https://gitlab.com/api/v4/projects/org%2Fgroup%2Frepo'
  const notes = github ? '/issues/2/comments' : '/issues/2/notes'
  const issue = {
    ...(github ? { number: 2, comments: 0 } : { iid: 2, user_notes_count: 0 }),
    updated_at: 'v1', state: github ? 'open' : 'opened', title: 'Input ignored', labels: [],
  }
  const comments = []
  const writes = []
  const spec = { platform, repo, write: true, ...options }
  const rt = {
    config: { gitGovernance: { repositories: [spec] } }, state: { bots: {}, rooms: {} }, teamTools: [],
    selfOf: id => id, isMain: id => id === 'chief', canUseSecret: () => true, secretValue: () => 'fixture-only',
  }
  const fetchImpl = async (url, init) => {
    const response = (value, status = 200) => ({ ok: status === 200, status, text: async () => JSON.stringify(value) })
    assert.equal(init.redirect, 'error')
    if (url === (github ? 'https://api.github.com/user' : 'https://gitlab.com/api/v4/user')) return response({ id: 17 })
    assert.ok(url.startsWith(root))
    const path = url.slice(root.length).split('?')[0]
    if (init.method === 'GET') {
      if (!path) return response({ default_branch: 'main' })
      if (path === '/issues/2') return response(issue)
      if (path === '/issues') return response([issue])
      if (path === notes) return response(comments)
      return response([])
    }
    writes.push(init.method)
    const data = JSON.parse(init.body)
    if (init.method === 'POST' && path === notes) {
      const comment = { id: 55, [github ? 'user' : 'author']: { id: 17 }, body: data.body }
      comments.push(comment)
      issue[github ? 'comments' : 'user_notes_count']++
      issue.updated_at = 'v2'
      return response(comment)
    }
    assert.equal(init.method, github ? 'PATCH' : 'PUT')
    assert.equal(path, '/issues/2')
    assert.equal(github ? data.state : data.state_event, github ? 'closed' : 'close')
    if (rt.refuseClose) return response({}, 403)
    issue.state = 'closed'
    return response(issue)
  }
  install(rt, { fetchImpl })
  const tool = name => rt.teamTools.find(item => item.name === name)
  const key = platform + ':' + host + ':' + repo
  const run = (action, args = {}, caller = exec) => tool('git_governance_action').execute({
    action, repo_key: key, number: 2, reason: 'Existing fix', evidence: 'Regression case passed.', updated_at: 'v1', ...args,
  }, caller).then(JSON.parse)
  const snapshot = async () => JSON.parse(await tool('git_governance_snapshot').execute({}, exec)).repositories[0]
  return { run, issue, comments, writes, rt, spec, snapshot, key }
}

for (const platform of ['github', 'gitlab']) {
  test(platform + ' checks the exact target, replies before closure and recovers after a partial write', async () => {
    const f = setup(platform)
    const report = await f.snapshot()
    assert.equal(report.repo_key, f.key)
    assert.equal(report.writeEnabled, true)
    assert.equal(report.issues[0].number, 2)
    assert.equal((await f.run('inspect_issue')).updated_at, 'v1')
    f.rt.refuseClose = true
    await assert.rejects(f.run('close_issue'), /closure/)
    assert.equal(f.comments.length, 1)
    await assert.rejects(f.run('close_issue'), /changed/)
    f.rt.refuseClose = false
    const result = await f.run('close_issue', { updated_at: 'v2' })
    assert.equal(result.state, 'closed')
    assert.equal(result.reply.created, false)
    assert.equal(f.comments.length, 1)
    assert.equal(f.writes[0], 'POST')
    assert.equal((await f.run('close_issue')).already_done, true)
  })
}

test('untrusted actors, stale state, missing credentials and unbound work do not cause public writes', async () => {
  const f = setup('github')
  await assert.rejects(f.run('close_issue', {}, { agent: { id: 'other' } }), /Only a Main Bot/)
  await assert.rejects(f.run('close_issue', { repo_key: 'org/repo' }), /exact repository/)
  await assert.rejects(f.run('confirm_issue'), /room_id/)
  f.issue.labels.push('maintainer')
  await assert.rejects(f.run('close_issue'), /maintainer/)
  f.issue.pull_request = {}
  await assert.rejects(f.run('close_issue'), /pull request/)
  f.rt.canUseSecret = () => false
  await assert.rejects(f.run('close_issue'), /authorized/)
  assert.equal((await f.snapshot()).writeEnabled, false)
  assert.deepEqual(f.writes, [])
})

test('read-only repositories and cross-origin API bases cannot receive mutations', async () => {
  const f = setup('github', { write: false })
  assert.equal((await f.snapshot()).writeEnabled, false)
  await assert.rejects(f.run('close_issue'), /writable/)
  f.spec.write = true
  f.spec.apiBase = 'https://other.invalid/api'
  await assert.rejects(f.run('close_issue'), /Untrusted/)
  assert.deepEqual(f.writes, [])
})

test('a confirmed issue is linked to one verified card before a single reply, even after retries', async () => {
  const f = setup('github', { roomId: 'g' })
  const members = ['chief', 'dev', 'qa']
  f.rt.roomOf = id => ({ id, members })
  f.rt.botOf = id => ({ id, name: id })
  let task
  f.rt.teamTools.push({
    name: 'board_task',
    async execute(input) {
      if (input.action === 'register') {
        assert.equal(f.comments.length, 0)
        assert.equal(task, undefined)
        task = { ...input.change.value, id: input.task_id, status: 'proposed', scope: 'room:g' }
      }
      if (input.action === 'list') return JSON.stringify({ scope: 'room:g', items: task ? [{ kind: 'card', id: task.id }] : [] })
      return JSON.stringify({ task })
    },
  })
  const details = { owner: 'dev', reviewer: 'qa', acceptance: 'Preserve the original input.', reason: 'Reproduced.' }
  const first = await f.run('confirm_issue', details)
  assert.equal(first.work.taskId, task.id)
  assert.equal(first.work.created, true)
  assert.equal(first.state, 'open')
  assert.ok(f.comments[0].body.includes(task.id))
  const second = await f.run('confirm_issue', { ...details, updated_at: 'v2' })
  assert.equal(second.work.created, false)
  assert.equal(second.reply.created, false)
  assert.deepEqual(f.writes, ['POST'])
})

test('a long-lived Bot branch counts toward the quota even after merging', async () => {
  const { auditBranches } = await import('../src/host/git-governance.mjs')
  const report = auditBranches({
    branches: [{ name: 'work/backend', merged: true }, { name: 'fix/be-new', merged: false }],
    botNames: [{ name: 'Backend', role: 'backend' }],
  })
  assert.equal(report.mergedClosable.length, 0)
  assert.equal(report.excessBotBranches[0].branches.length, 2)
})
