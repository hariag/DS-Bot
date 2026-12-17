import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pruneMergedBranch } from '../src/host/git-governance-branches.mjs'

const head = 'a'.repeat(40)
const main = 'b'.repeat(40)
const dev = 'c'.repeat(40)
const ref = 'refs/heads/fix/done'
const gitResult = (stdout = '', code = 0) => ({ stdout, stderr: '', code })

function fixture(platform = 'github') {
  const github = platform === 'github'
  const host = platform + '.com'
  const repo = github ? 'owner/project' : 'owner/group/project'
  const spec = { platform, host, repo, localPath: '/checkout', remote: 'origin' }
  const args = { branch: 'fix/done', head_sha: head, reason: 'Verified fix' }
  const meta = { default_branch: 'main', ...(github ? { full_name: repo, fork: false } : { path_with_namespace: repo }) }
  const branch = { name: args.branch, protected: false, commit: github ? { sha: head } : { id: head } }
  const remote = 'git@' + host + ':' + repo + '.git'
  const state = { spec, args, meta, branch, pushUrl: remote, remoteHead: head, mergedTip: main, pushes: [], queries: [] }
  const request = async (method, path, _body, parent) => {
    assert.equal(method, 'GET')
    if (!path) return { ok: true, body: parent ? { full_name: parent, fork: false } : meta }
    if (path === (github ? '/branches/' : '/repository/branches/') + 'fix%2Fdone') return { ok: true, body: branch }
    const query = new URL(path, 'https://' + host)
    assert.equal(query.pathname, github ? '/pulls' : '/merge_requests')
    assert.equal(query.searchParams.get('state'), github ? 'open' : 'opened')
    state.queries.push({ parent, params: query.searchParams })
    return { ok: !state.apiFailure, body: state.open?.(query.searchParams, parent) ? [{}] : [] }
  }
  const runGit = async (cwd, argv) => {
    assert.equal(cwd, spec.localPath)
    if (argv[0] === 'check-ref-format') return gitResult()
    if (argv[0] === 'remote') return gitResult(argv.includes('--push') ? state.pushUrl : remote)
    if (argv[0] === 'ls-remote') {
      assert.ok(argv.includes('--exit-code'))
      if (state.pushes.length && !state.stillPresent) return gitResult('', 2)
      return gitResult(state.remoteHead + '\t' + ref + '\n' + main + '\trefs/heads/main\n' + dev + '\trefs/heads/dev\n')
    }
    if (argv.includes('merge-base')) {
      assert.deepEqual(argv.slice(-3, -1), ['--is-ancestor', head])
      return gitResult('', argv.at(-1) === state.mergedTip ? 0 : 1)
    }
    if (argv.includes('push')) {
      state.pushes.push(argv)
      return gitResult('', state.pushFailed ? 1 : 0)
    }
    assert.fail('Unexpected Git command')
  }
  state.run = () => pruneMergedBranch({ spec, args, request, runGit })
  return state
}

for (const platform of ['github', 'gitlab']) {
  test(platform + ' deletes only the merged remote head using its exact lease and verifies absence', async () => {
    const f = fixture(platform)
    const github = platform === 'github'
    if (!github) f.mergedTip = dev
    assert.deepEqual(await f.run(), {
      branch: f.args.branch, headSha: head, mergedInto: github ? 'main' : 'dev', deleted: true, verified: true,
    })
    assert.ok(f.queries.some(q => q.params.get(github ? 'head' : 'source_branch') === (github ? 'owner:fix/done' : 'fix/done')))
    assert.ok(f.queries.some(q => q.params.get(github ? 'base' : 'target_branch') === 'fix/done'))
    assert.equal(f.pushes.length, 1)
    const [push] = f.pushes
    assert.ok(push.includes('--force-with-lease=' + ref + ':' + head))
    assert.ok(!push.includes('--force'))
    assert.deepEqual(push.slice(push.indexOf('--')), ['--', 'origin', ':' + ref])
  })
}

test('retains core, configured and forge default branches even when unprotected', async () => {
  for (const name of ['main', 'master', 'dev', 'develop', 'trunk', 'integration', 'stable', 'work/backend']) {
    const f = fixture()
    f.args.branch = f.branch.name = name
    f.meta.default_branch = 'trunk'
    f.spec.defaultBranch = 'stable'
    f.spec.devBranch = 'integration'
    await assert.rejects(f.run(), /must be retained/)
    assert.equal(f.pushes.length, 0)
  }
})

test('does not push on incomplete or stale evidence, multiple destinations, or an open request', async () => {
  for (const [change, error] of [
    [f => { f.spec.localPath = undefined }, /local Git checkout/],
    [f => { f.meta.full_name = 'other/project' }, /active repository/],
    [f => { f.branch.protected = true }, /protected/],
    [f => { delete f.branch.protected }, /protected/],
    [f => { f.branch.commit.sha = dev }, /changed/],
    [f => { f.remoteHead = dev }, /head changed/],
    [f => { f.mergedTip = null }, /No verified merge/],
    [f => { f.pushUrl += '\ngit@github.com:other/project.git' }, /single verified/],
    [f => { f.apiFailure = true }, /Could not verify open/],
    [f => { f.open = params => params.has('base') }, /open pull/],
    [f => { f.open = params => params.has('head') }, /open pull/],
  ]) {
    const f = fixture()
    change(f)
    await assert.rejects(f.run(), error)
    assert.equal(f.pushes.length, 0)
  }
})

test('checks outgoing pull requests on the parent of a fork', async () => {
  const f = fixture()
  f.meta.fork = true
  f.meta.parent = { full_name: 'upstream/project' }
  f.open = (params, parent) => parent === 'upstream/project' && params.get('head') === 'owner:fix/done'
  await assert.rejects(f.run(), /open pull/)
  assert.equal(f.pushes.length, 0)
})

test('never retries a rejected lease or reports an unverified deletion as success', async () => {
  for (const [flag, error] of [['pushFailed', /deletion failed/], ['stillPresent', /absence could not be verified/]]) {
    const f = fixture()
    f[flag] = true
    await assert.rejects(f.run(), error)
    assert.equal(f.pushes.length, 1)
  }
})
