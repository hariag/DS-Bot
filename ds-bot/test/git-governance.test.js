import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  auditBranches,
  fetchRepositoryGovernance,
  install as installGitGovernance,
  parseForgeRemoteUrl,
} from '../src/host/git-governance.mjs'
import { fakeContext } from './fake-ctx.js'

test('parseForgeRemoteUrl supports GitHub, GitLab.com, nested GitLab subgroups, and self-hosted GitLab', () => {
  assert.deepEqual(parseForgeRemoteUrl('https://github.com/hariag/DS-Bot.git'), {
    platform: 'github',
    host: 'github.com',
    origin: 'https://github.com',
    apiBase: 'https://api.github.com',
    repo: 'hariag/DS-Bot',
    url: 'https://github.com/hariag/DS-Bot.git',
  })
  assert.deepEqual(parseForgeRemoteUrl('git@github.com:hariag/aios.git'), {
    platform: 'github',
    host: 'github.com',
    origin: 'https://github.com',
    apiBase: 'https://api.github.com',
    repo: 'hariag/aios',
    url: 'git@github.com:hariag/aios.git',
  })
  assert.deepEqual(parseForgeRemoteUrl('git@gitlab.com:acme/platform/backend/api.git'), {
    platform: 'gitlab',
    host: 'gitlab.com',
    origin: 'https://gitlab.com',
    apiBase: 'https://gitlab.com/api/v4',
    repo: 'acme/platform/backend/api',
    url: 'git@gitlab.com:acme/platform/backend/api.git',
  })
  assert.deepEqual(parseForgeRemoteUrl('http://192.168.3.250:30000/newedge/workernode', { platform: 'gitlab' }), {
    platform: 'gitlab',
    host: '192.168.3.250:30000',
    origin: 'http://192.168.3.250:30000',
    apiBase: 'http://192.168.3.250:30000/api/v4',
    repo: 'newedge/workernode',
    url: 'http://192.168.3.250:30000/newedge/workernode',
  })
  assert.equal(parseForgeRemoteUrl('https://example.com/team/repo.git'), null)
  assert.equal(parseForgeRemoteUrl('not a url'), null)
})

test('auditBranches enforces core main/dev retention, closable merged branches, and per-Bot 1-branch quota', () => {
  const bots = [
    { id: 'b-fe', name: '前端开发', role: '前端' },
    { id: 'b-be', name: '后端开发', role: '后端' },
    { id: 'b-qa', name: '测试工程师', role: '测试' },
  ]
  const audit = auditBranches({
    branches: [
      { name: 'main', protected: true, default: true, merged: false },
      { name: 'dev', protected: false, merged: false },
      { name: 'release/v1', protected: true, merged: false },
      { name: 'feat/old-merged-fix', protected: false, merged: true },
      { name: 'fe/login-fix', protected: false, merged: false },
      { name: 'feat/be-api-v2', protected: false, merged: false },
      { name: 'be/worker-retry', protected: false, merged: false },
      { name: 'bot/qa-regression', protected: false, merged: false },
      { name: 'random-experiment', protected: false, merged: false },
    ],
    botNames: bots,
  })

  assert.equal(audit.defaultBranch, 'main')
  assert.equal(audit.devBranch, 'dev')
  assert.deepEqual(audit.retainedCore.map(b => b.name), ['main', 'dev', 'release/v1'])
  assert.deepEqual(audit.mergedClosable.map(b => b.name), ['feat/old-merged-fix'])
  assert.deepEqual(audit.activeDevByOwner['前端开发'].map(b => b.name), ['fe/login-fix'])
  assert.deepEqual(audit.activeDevByOwner['测试工程师'].map(b => b.name), ['bot/qa-regression'])
  assert.deepEqual(audit.excessBotBranches, [
    {
      owner: '后端开发',
      branches: [
        { name: 'feat/be-api-v2', sha: null, protected: false, merged: false, isCore: false },
        { name: 'be/worker-retry', sha: null, protected: false, merged: false, isCore: false },
      ],
    },
  ])
  assert.deepEqual(audit.unattributedBranches.map(b => b.name), ['random-experiment'])
  assert.equal(audit.summary.mergedClosableCount, 1)
  assert.equal(audit.summary.excessBotCount, 1)
})

test('fetchRepositoryGovernance handles mocked GitHub, GitLab, and auth-unavailable local fallback', async () => {
  const ghSpec = parseForgeRemoteUrl('https://github.com/hariag/DS-Bot.git')
  const ghMock = async (url) => {
    const u = String(url)
    if (u.endsWith('/repos/hariag/DS-Bot')) return { ok: true, status: 200, text: async () => JSON.stringify({ default_branch: 'main' }) }
    if (u.includes('/issues?')) {
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify([
          { number: 12, title: 'Real bug', user: { login: 'u1' }, labels: [{ name: 'bug' }], updated_at: '2026-12-17T00:00:00Z', html_url: 'https://github.com/hariag/DS-Bot/issues/12' },
          { number: 15, title: 'Actually a PR', pull_request: { url: '...' }, user: { login: 'u2' }, labels: [], updated_at: '2026-12-17T00:00:00Z', html_url: 'https://github.com/hariag/DS-Bot/pull/15' },
        ]),
      }
    }
    if (u.includes('/pulls?')) {
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify([
          { number: 15, title: 'Fix queue', draft: false, head: { ref: 'fe/queue' }, base: { ref: 'main' }, user: { login: 'u2' }, updated_at: '2026-12-17T01:00:00Z', html_url: 'https://github.com/hariag/DS-Bot/pull/15' },
        ]),
      }
    }
    if (u.includes('/branches?')) {
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify([
          { name: 'main', protected: true, commit: { sha: 'aaa' } },
          { name: 'dev', protected: false, commit: { sha: 'bbb' } },
          { name: 'fix/old', protected: false, commit: { sha: 'ccc' } },
          { name: 'fe/queue', protected: false, commit: { sha: 'ddd' } },
        ]),
      }
    }
    if (u.includes('/compare/main...fix%2Fold')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'behind' }) }
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'ahead' }) }
  }

  const ghReport = await fetchRepositoryGovernance(ghSpec, {
    token: 'ghp_test_unused',
    fetchImpl: ghMock,
    botNames: [{ name: '前端开发', role: '前端' }],
  })
  assert.equal(ghReport.apiStatus, 'ok')
  assert.equal(ghReport.issues.length, 1)
  assert.equal(ghReport.issues[0].number, 12)
  assert.equal(ghReport.pullRequests.length, 1)
  assert.deepEqual(ghReport.branchAudit.mergedClosable.map(b => b.name), ['fix/old'])
  assert.deepEqual(ghReport.branchAudit.activeDevByOwner['前端开发'].map(b => b.name), ['fe/queue'])

  const glSpec = parseForgeRemoteUrl('https://gitlab.example.com/team/core.git')
  const glMock = async (url, init) => {
    assert.equal(init.headers['PRIVATE-TOKEN'], 'glpat_test')
    const u = String(url)
    if (u.endsWith('/projects/team%2Fcore')) return { ok: true, status: 200, text: async () => JSON.stringify({ default_branch: 'main' }) }
    if (u.includes('/issues?')) return { ok: true, status: 200, text: async () => JSON.stringify([{ iid: 7, title: 'Leak check', author: { username: 'dev' }, labels: ['backend'], updated_at: '2026-12-17T02:00:00Z', web_url: 'https://gitlab.example.com/team/core/-/issues/7' }]) }
    if (u.includes('/merge_requests?')) return { ok: true, status: 200, text: async () => JSON.stringify([{ iid: 9, title: 'MR cleanup', draft: false, source_branch: 'be/fix', target_branch: 'dev', detailed_merge_status: 'mergeable', author: { username: 'dev' }, updated_at: '2026-12-17T02:00:00Z', web_url: 'https://gitlab.example.com/team/core/-/merge_requests/9' }]) }
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify([
        { name: 'main', protected: true, default: true, merged: false, commit: { id: '111' } },
        { name: 'dev', protected: false, default: false, merged: false, commit: { id: '222' } },
        { name: 'feat/done', protected: false, default: false, merged: true, commit: { id: '333' } },
      ]),
    }
  }
  const glReport = await fetchRepositoryGovernance(glSpec, {
    token: 'glpat_test',
    fetchImpl: glMock,
  })
  assert.equal(glReport.apiStatus, 'ok')
  assert.equal(glReport.issues[0].iid, 7)
  assert.equal(glReport.pullRequests[0].iid, 9)
  assert.deepEqual(glReport.branchAudit.mergedClosable.map(b => b.name), ['feat/done'])

  const unauthReport = await fetchRepositoryGovernance(
    { ...ghSpec, localPath: '/tmp/nonexistent-repo', remote: 'origin' },
    {
      fetchImpl: async () => ({ ok: false, status: 401, text: async () => '{"message":"Bad credentials"}' }),
      includeLocalFetch: false,
      runGit: async (_cwd, args) => {
        if (args[0] === 'for-each-ref') return { code: 0, stdout: 'origin/main aaa\norigin/feat/merged bbb\n' }
        if (args[0] === 'branch') return { code: 0, stdout: '  origin/main\n  origin/feat/merged\n' }
        return { code: 1, stdout: '' }
      },
    },
  )
  assert.equal(unauthReport.apiStatus, 'auth-unavailable')
  assert.deepEqual(unauthReport.branchAudit.mergedClosable.map(b => b.name), ['feat/merged'])
})

test('git_governance_snapshot tool executes only for Main Bots and exposes no secrets', async (t) => {
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const rt = {
    ctx,
    config: { gitGovernance: { repositories: [] } },
    teamTools: [],
    state: {
      mainBotIds: ['chief'],
      bots: { chief: { id: 'chief', name: 'Chief' }, worker: { id: 'worker', name: 'Dev' } },
      rooms: {},
    },
    selfOf: id => id,
    botOf: id => rt.state.bots[id],
    isMain: id => id === 'chief',
    load: async () => {},
    loadSecrets: async () => {},
    canUseSecret: () => false,
  }
  installGitGovernance(rt)
  const tool = rt.teamTools.find(item => item.name === 'git_governance_snapshot')
  assert.ok(tool)
  assert.equal(rt.hasGitGovernanceTargets(), false)

  await assert.rejects(
    tool.execute({}, { agent: { id: 'worker' } }),
    /Only a Main Bot can run git_governance_snapshot/,
  )
  const raw = await tool.execute({}, { agent: { id: 'chief' } })
  const parsed = JSON.parse(raw)
  assert.equal(parsed.repositoryCount, 0)
  assert.deepEqual(parsed.repositories, [])
})
