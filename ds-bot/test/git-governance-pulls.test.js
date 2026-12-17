import assert from 'node:assert/strict'
import { test } from 'node:test'
import { governPull } from '../src/host/git-governance-pulls.mjs'

const head = 'a'.repeat(40)
const baseSha = 'b'.repeat(40)
const stale = 'c'.repeat(40)

function fixture(platform) {
  const github = platform === 'github'
  const path = github ? '/pulls/7' : '/merge_requests/7'
  const base = github ? 'main' : 'dev'
  const pull = github ? {
    number: 7, state: 'open', draft: false, mergeable: true, mergeable_state: 'clean',
    head: { sha: head }, base: { ref: base, sha: baseSha }, user: { login: 'author' },
  } : {
    iid: 7, state: 'opened', draft: false, has_conflicts: false, detailed_merge_status: 'mergeable',
    sha: head, target_branch: base, author: { username: 'author' }, head_pipeline: { sha: head, status: 'success' },
  }
  const routes = {
    '': { default_branch: 'main' },
    [path]: pull,
    '/pulls/7/files': [{ filename: 'app.js', patch: '+fix' }],
    '/pulls/7/reviews': [{ user: { login: 'reviewer' }, state: 'APPROVED', commit_id: head }],
    [`/commits/${head}/status`]: { total_count: 0, state: 'pending' },
    [`/commits/${head}/check-runs`]: { total_count: 1, check_runs: [{ status: 'completed', conclusion: 'success' }] },
    '/repository/branches/dev': { commit: { id: baseSha } },
    '/merge_requests/7/diffs': [{ new_path: 'app.js', diff: '+fix' }],
    '/merge_requests/7/approvals': { approved: true, approved_by: [{ user: { username: 'reviewer' } }] },
  }
  const writes = []
  const request = async (method, url, body) => {
    if (method === 'GET') {
      const key = url.split('?')[0]
      assert.ok(Object.hasOwn(routes, key), `Unexpected GET ${url}`)
      return { ok: true, body: structuredClone(routes[key]) }
    }
    writes.push([method, url, body])
    if (url === `${path}/merge`) {
      pull.state = github ? 'closed' : 'merged'
      pull.merged = true
    } else pull.state = 'closed'
    return { ok: true, body: { ...pull } }
  }
  const replyOnce = async (url, body, marker) => writes.push(['comment', url, body, marker])
  const run = (action, overrides = {}, hooks = {}) => governPull({
    spec: { platform }, request, replyOnce, ...hooks,
    args: { action, number: 7, head_sha: head, base, base_sha: baseSha, reason: 'Reviewed #7', ...overrides },
  })
  return { run, pull, path, writes, routes }
}

for (const platform of ['github', 'gitlab']) {
  const github = platform === 'github'
  test(`${platform} inspects the diff and merges only the reviewed head, once`, async () => {
    const { run, writes, path } = fixture(platform)
    const result = await run('inspect_pull')
    assert.deepEqual(result.blockers, [])
    assert.equal(result.mergeable, true)
    assert.equal(result.head_sha, head)
    assert.equal(result.base_sha, baseSha)
    assert.equal(result.files[0].patch, '+fix')
    assert.equal((await run('merge_pull')).state, 'merged')
    assert.equal((await run('merge_pull')).already_done, true)
    assert.deepEqual(writes, [['PUT', `${path}/merge`, github ? { sha: head } : { sha: head, should_remove_source_branch: false }]])
  })

  test(`${platform} rejects stale reviews, drafts and maintainer-only requests without writes`, async () => {
    const { run, writes, pull } = fixture(platform)
    await assert.rejects(run('merge_pull', { head_sha: stale }), /head or target changed/)
    await assert.rejects(run('merge_pull', { base_sha: stale }), /target SHA changed/)
    pull.draft = true
    await assert.rejects(run('merge_pull'), /draft/)
    pull.labels = ['maintainer']
    await assert.rejects(run('close_pull'), /maintainer/)
    assert.deepEqual(writes, [])
  })

  test(`${platform} explains a closure first and does not repeat it on retry`, async () => {
    const { run, writes, path } = fixture(platform)
    await assert.rejects(run('close_pull', { reason: ' ' }), /reason/)
    assert.equal((await run('close_pull')).state, 'closed')
    assert.equal((await run('close_pull')).already_done, true)
    assert.deepEqual(writes, [
      ['comment', github ? '/issues/7/comments' : `${path}/notes`, 'Reviewed #7', `<!-- ds-bot:close-pull:7:${head} -->`],
      github ? ['PATCH', path, { state: 'closed' }] : ['PUT', path, { state_event: 'close' }],
    ])
  })
}

test('GitHub blocks stale approvals, failing checks and non-integration targets', async () => {
  const { run, pull, routes, writes } = fixture('github')
  routes['/pulls/7/reviews'][0].commit_id = stale
  routes[`/commits/${head}/check-runs`].check_runs[0].conclusion = 'failure'
  pull.base.ref = 'other'
  const result = await run('inspect_pull')
  assert.equal(result.mergeable, false)
  for (const reason of [/target/, /approval/, /failing checks/]) assert.match(result.blockers.join(' '), reason)
  await assert.rejects(run('merge_pull', { base: 'other' }), /Merge blocked/)
  assert.deepEqual(writes, [])
})

test('GitLab blocks conflicts, missing approvals and successful pipelines for a different head', async () => {
  const { run, pull, routes, writes } = fixture('gitlab')
  routes['/merge_requests/7/approvals'].approved_by = []
  pull.has_conflicts = true
  pull.head_pipeline.sha = stale
  const result = await run('inspect_pull')
  assert.equal(result.mergeable, false)
  for (const reason of [/mergeability/, /pipeline/, /approval/]) assert.match(result.blockers.join(' '), reason)
  await assert.rejects(run('merge_pull'), /Merge blocked/)
  assert.deepEqual(writes, [])
})

test('A new head between the reply and close prevents the close', async () => {
  const { run, writes, pull } = fixture('github')
  await assert.rejects(run('close_pull', {}, { replyOnce: async () => { pull.head.sha = stale } }), /head or target changed/)
  assert.deepEqual(writes, [])
})

test('A successful HTTP response alone does not prove a merge', async () => {
  const { run, routes } = fixture('gitlab')
  const request = async (method, url) => ({ ok: true, body: method === 'GET' ? routes[url] : { state: 'merging' } })
  await assert.rejects(run('merge_pull', {}, { request }), /not confirmed after write/)
})
