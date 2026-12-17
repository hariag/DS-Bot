import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { ProxyAgent } from 'undici'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { isInjectedGitConfigEnvKey } from './git-config-env.js'

const execFileAsync = promisify(execFile)

const MAX_ITEMS_PER_KIND = 30
const MAX_BRANCH_PAGES = 3
const MAX_GITHUB_COMPARE_LOOKUPS = 20
const HTTP_TIMEOUT_MS = 15_000
const GIT_TIMEOUT_MS = 20_000

const ROLE_ALIASES = new Map([
  ['fe', ['前端', 'frontend', 'fe']],
  ['be', ['后端', 'backend', 'be']],
  ['qa', ['测试', 'qa', 'test', 'testing']],
  ['ops', ['运维', 'ops', 'sre', 'inf', 'infra']],
  ['sre', ['运维', 'sre', 'ops']],
  ['inf', ['运维', 'inf', 'ops']],
  ['arch', ['架构', 'architect', 'arch']],
  ['db', ['数据', '数据库', 'dba', 'db', 'data']],
  ['data', ['数据', 'data', 'db']],
  ['api', ['接口', 'api', 'middleware']],
  ['ui', ['视觉', 'ui', 'design']],
  ['ux', ['体验', 'ux', 'design']],
  ['pm', ['项目', 'pm', 'pmo']],
  ['pmo', ['项目', 'pm', 'pmo']],
  ['prod', ['产品', 'product', 'prod']],
  ['chief', ['chief', '主bot', 'admin']],
])

function scrubbedGitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' }
  for (const key of Object.keys(env)) {
    if (isInjectedGitConfigEnvKey(key)) delete env[key]
  }
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CEILING_DIRECTORIES', 'GIT_PREFIX']) {
    delete env[name]
  }
  return env
}

export async function defaultRunGit(cwd, args, timeout = GIT_TIMEOUT_MS, { input } = {}) {
  try {
    const noHooks = join(tmpdir(), `.ds-bot-no-hooks-${randomUUID()}`)
    const result = await execFileAsync('git', ['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${noHooks}`, ...args], {
      cwd,
      encoding: 'utf8',
      timeout,
      maxBuffer: 512 * 1024,
      windowsHide: true,
      env: scrubbedGitEnv(),
      ...(input !== undefined ? { input } : {}),
    })
    return { code: 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  } catch (error) {
    return {
      code: Number.isInteger(error?.code) ? error.code : 127,
      stdout: typeof error?.stdout === 'string' ? error.stdout : '',
      stderr: typeof error?.stderr === 'string' ? error.stderr : '',
    }
  }
}

function cleanRepoPath(raw) {
  return String(raw ?? '').replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '')
}

function classifyHost(host, explicitPlatform) {
  if (explicitPlatform === 'github' || explicitPlatform === 'gitlab') return explicitPlatform
  const lower = String(host ?? '').toLowerCase()
  if (lower === 'github.com' || lower.endsWith('.github.com')) return 'github'
  if (lower === 'gitlab.com' || lower.includes('gitlab')) return 'gitlab'
  return null
}

function defaultApiBase(platform, origin, host) {
  if (platform === 'github') {
    return host.toLowerCase() === 'github.com' ? 'https://api.github.com' : `${origin}/api/v3`
  }
  return `${origin}/api/v4`
}

/**
 * Parse a GitHub or GitLab remote URL (HTTPS/HTTP, SSH SCP-style, or ssh://) into normalized forge metadata.
 */
export function parseForgeRemoteUrl(rawUrl, opts = {}) {
  const input = String(rawUrl ?? '').trim()
  if (!input) return null

  let protocol = 'https:'
  let host = ''
  let hostWithPort = ''
  let repo = ''

  const scpMatch = /^(?:[^@\s]+@)?([A-Za-z0-9.-]+):([^/\s].*)$/.exec(input)
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(input) && scpMatch) {
    host = scpMatch[1]
    hostWithPort = host
    repo = cleanRepoPath(scpMatch[2])
  } else {
    let parsed
    try { parsed = new URL(input) } catch { return null }
    if (!['http:', 'https:', 'ssh:', 'git:'].includes(parsed.protocol) || !parsed.hostname) return null
    protocol = parsed.protocol === 'http:' ? 'http:' : 'https:'
    host = parsed.hostname
    hostWithPort = parsed.host
    repo = cleanRepoPath(parsed.pathname)
  }

  if (!host || !repo.includes('/')) return null
  const platform = classifyHost(host, opts.platform)
  if (!platform) return null

  const origin = `${protocol}//${hostWithPort}`
  const apiBase = (opts.apiBase ? String(opts.apiBase).replace(/\/+$/, '') : defaultApiBase(platform, origin, host))
  return {
    platform,
    host: hostWithPort.toLowerCase(),
    origin,
    apiBase,
    repo,
    url: input,
  }
}

function normalizeToken(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '')
}

function buildBotMatchers(botNames) {
  const matchers = []
  for (const item of botNames ?? []) {
    const label = typeof item === 'string' ? item : (item?.name || item?.id)
    if (!label || typeof label !== 'string') continue
    const tokens = new Set()
    const addToken = value => {
      const n = normalizeToken(value)
      if (n.length >= 2) tokens.add(n)
    }
    addToken(label)
    if (typeof item === 'object' && item !== null) {
      addToken(item.role)
      if (Array.isArray(item.mentionNames)) {
        for (const m of item.mentionNames) addToken(m)
      }
    }
    for (const [code, words] of ROLE_ALIASES.entries()) {
      const haystack = `${label} ${typeof item === 'object' && item?.role ? item.role : ''}`.toLowerCase()
      if (words.some(w => haystack.includes(w))) tokens.add(code)
    }
    matchers.push({ label, tokens })
  }
  return matchers
}

function attributeBranchOwner(branchName, matchers) {
  const segments = String(branchName ?? '').toLowerCase().split(/[/_-]+/).filter(Boolean)
  if (segments.length === 0) return 'unattributed'
  const meaningful = segments[0] === 'bot' || segments[0] === 'feat' || segments[0] === 'fix' || segments[0] === 'dev'
    ? segments.slice(1)
    : segments
  const candidates = meaningful.length > 0 ? meaningful : segments

  // First check explicit leading owner segment(s) or full normalized segments against Bot tokens.
  for (const seg of candidates) {
    const norm = normalizeToken(seg)
    if (!norm) continue
    for (const bot of matchers) {
      if (bot.tokens.has(norm)) return bot.label
    }
  }
  for (const [code, words] of ROLE_ALIASES.entries()) {
    if (candidates.some(seg => normalizeToken(seg) === code)) {
      const matched = matchers.find(bot => bot.tokens.has(code) || words.some(w => normalizeToken(bot.label).includes(w)))
      return matched ? matched.label : code
    }
  }
  return 'unattributed'
}

/**
 * Audit repository branches against the retention rule:
 * keep default (`main`/`master`), optional `dev`, and protected branches;
 * close merged branches; keep at most one active dev branch per Bot.
 */
export function auditBranches({ branches = [], defaultBranch, devBranch, botNames = [] } = {}) {
  const list = Array.isArray(branches) ? branches.filter(b => b && typeof b.name === 'string' && b.name.trim() !== '') : []
  const names = new Set(list.map(b => b.name))
  const resolvedDefault = defaultBranch && names.has(defaultBranch)
    ? defaultBranch
    : (names.has('main') ? 'main' : names.has('master') ? 'master' : (list.find(b => b.default)?.name ?? defaultBranch ?? 'main'))
  const resolvedDev = devBranch && names.has(devBranch)
    ? devBranch
    : (names.has('dev') ? 'dev' : (names.has('develop') ? 'develop' : undefined))
  const coreNames = new Set([resolvedDefault, resolvedDev].filter(Boolean))

  const matchers = buildBotMatchers(botNames)
  const retainedCore = []
  const mergedClosable = []
  const activeDevByOwner = {}
  const unattributedBranches = []

  for (const branch of list) {
    const entry = {
      name: branch.name,
      sha: branch.sha ?? null,
      protected: branch.protected === true,
      merged: typeof branch.merged === 'boolean' ? branch.merged : null,
      isCore: coreNames.has(branch.name),
    }
    if (entry.isCore || entry.protected) {
      retainedCore.push(entry)
      continue
    }
    if (entry.merged === true) {
      mergedClosable.push(entry)
      continue
    }
    const owner = attributeBranchOwner(branch.name, matchers)
    if (owner === 'unattributed') {
      unattributedBranches.push(entry)
    } else {
      if (!Object.hasOwn(activeDevByOwner, owner)) activeDevByOwner[owner] = []
      activeDevByOwner[owner].push(entry)
    }
  }

  const excessBotBranches = Object.entries(activeDevByOwner)
    .filter(([, owned]) => owned.length > 1)
    .map(([owner, owned]) => ({ owner, branches: owned }))

  const activeDevCount = Object.values(activeDevByOwner).reduce((sum, items) => sum + items.length, 0) + unattributedBranches.length
  return {
    defaultBranch: resolvedDefault,
    devBranch: resolvedDev ?? null,
    retainedCore,
    mergedClosable,
    activeDevByOwner,
    excessBotBranches,
    unattributedBranches,
    summary: {
      total: list.length,
      retainedCoreCount: retainedCore.length,
      mergedClosableCount: mergedClosable.length,
      activeDevCount,
      excessBotCount: excessBotBranches.length,
      unattributedCount: unattributedBranches.length,
    },
  }
}

function repoKey(spec) {
  return `${spec.platform}:${spec.host}:${spec.repo.toLowerCase()}`
}

async function inspectLocalGitRemotes(cwd, runGit) {
  if (!cwd || !existsSync(join(cwd, '.git'))) return []
  const remoteRes = await runGit(cwd, ['remote', '-v'])
  if (remoteRes.code !== 0) return []

  const remotes = new Map()
  for (const line of remoteRes.stdout.split('\n')) {
    const match = /^(\S+)\s+(\S+)\s+\((?:fetch|push)\)$/.exec(line.trim())
    if (!match) continue
    const [, remoteName, url] = match
    const parsed = parseForgeRemoteUrl(url)
    if (parsed && !remotes.has(remoteName)) remotes.set(remoteName, { remoteName, ...parsed })
  }
  if (remotes.size === 0) return []

  const preferred = remotes.get('origin') ?? remotes.get('gh') ?? [...remotes.values()][0]
  const refsRes = await runGit(cwd, ['for-each-ref', '--format=%(refname:short)', `refs/remotes/${preferred.remoteName}`])
  const remoteRefs = new Set(refsRes.code === 0 ? refsRes.stdout.split('\n').map(s => s.trim()).filter(Boolean) : [])
  const has = branch => remoteRefs.has(`${preferred.remoteName}/${branch}`)
  const sym = await runGit(cwd, ['symbolic-ref', '--short', `refs/remotes/${preferred.remoteName}/HEAD`])
  const symBranch = sym.code === 0 ? sym.stdout.trim().replace(`${preferred.remoteName}/`, '') : undefined
  const defaultBranch = symBranch || (has('main') ? 'main' : has('master') ? 'master' : undefined)
  const devBranch = has('dev') ? 'dev' : (has('develop') ? 'develop' : undefined)

  return [{
    ...preferred,
    remote: preferred.remoteName,
    localPath: cwd,
    ...(defaultBranch ? { defaultBranch } : {}),
    ...(devBranch ? { devBranch } : {}),
  }]
}

function candidateFoldersForMainBots(rt) {
  const dirs = new Set()
  if (typeof rt.config?.evidenceRepo === 'string' && rt.config.evidenceRepo.trim()) dirs.add(rt.config.evidenceRepo.trim())
  const team = rt.teamFolder?.()
  if (typeof team === 'string' && team.trim()) dirs.add(team.trim())
  for (const botId of rt.state?.mainBotIds ?? []) {
    const bot = rt.botOf?.(botId) ?? rt.state?.bots?.[botId]
    if (!bot || bot.private === true) continue
    if (typeof bot.workDir === 'string' && bot.workDir.trim()) dirs.add(bot.workDir.trim())
    for (const extra of bot.extraDirs ?? []) {
      if (typeof extra === 'string' && extra.trim()) dirs.add(extra.trim())
    }
  }
  for (const room of Object.values(rt.state?.rooms ?? {})) {
    if (typeof room?.workDir === 'string' && room.workDir.trim()) dirs.add(room.workDir.trim())
  }
  return [...dirs]
}

/**
 * Fast synchronous check used by schedule delivery gating to determine whether at least one
 * repository governance target exists without triggering network I/O or waking agents.
 */
export function hasGitGovernanceTargets(rt) {
  if (rt.config?.gitGovernance === false) return false
  const explicit = rt.config?.gitGovernance?.repositories
  if (Array.isArray(explicit) && explicit.length > 0) return true
  if (typeof rt.config?.remoteChangeWatch?.repository === 'string' && rt.config.remoteChangeWatch.repository.trim()) return true
  return candidateFoldersForMainBots(rt).some(dir => existsSync(join(dir, '.git')))
}

/**
 * Discover GitHub/GitLab repositories to govern from plugin config and Main Bot / team workdirs.
 */
export async function discoverGovernanceRepositories(rt, { runGit = defaultRunGit } = {}) {
  if (rt.config?.gitGovernance === false) return []
  const byKey = new Map()
  const mergeSpec = spec => {
    if (!spec) return
    const key = repoKey(spec)
    const prev = byKey.get(key)
    byKey.set(key, prev ? {
      ...prev,
      ...spec,
      localPath: prev.localPath ?? spec.localPath,
      remote: prev.remote ?? spec.remote,
      defaultBranch: prev.defaultBranch ?? spec.defaultBranch,
      devBranch: prev.devBranch ?? spec.devBranch,
    } : spec)
  }

  for (const entry of rt.config?.gitGovernance?.repositories ?? []) {
    if (typeof entry === 'string') {
      const slug = cleanRepoPath(entry)
      if (slug.includes('/')) {
        mergeSpec({ platform: 'github', host: 'github.com', origin: 'https://github.com', apiBase: 'https://api.github.com', repo: slug })
      }
    } else if (entry && typeof entry === 'object') {
      const urlCandidate = entry.url ?? (entry.host && entry.repo ? `https://${entry.host}/${entry.repo}` : (entry.repo ? `https://${entry.platform === 'gitlab' ? 'gitlab.com' : 'github.com'}/${entry.repo}` : ''))
      const parsed = parseForgeRemoteUrl(urlCandidate, { platform: entry.platform, apiBase: entry.apiBase })
      if (parsed) {
        mergeSpec({
          ...parsed,
          ...(entry.defaultBranch ? { defaultBranch: entry.defaultBranch } : {}),
          ...(entry.devBranch ? { devBranch: entry.devBranch } : {}),
          ...(entry.localPath ? { localPath: entry.localPath } : {}),
          ...(entry.remote ? { remote: entry.remote } : {}),
        })
      }
    }
  }

  const rcw = rt.config?.remoteChangeWatch
  if (typeof rcw?.repository === 'string' && rcw.repository.includes('/')) {
    mergeSpec({
      platform: 'github',
      host: 'github.com',
      origin: 'https://github.com',
      apiBase: 'https://api.github.com',
      repo: cleanRepoPath(rcw.repository),
      ...(rcw.branch ? { defaultBranch: rcw.branch } : {}),
    })
  }

  for (const dir of candidateFoldersForMainBots(rt)) {
    for (const found of await inspectLocalGitRemotes(dir, runGit)) mergeSpec(found)
  }

  return [...byKey.values()]
}

const proxyAgents = new Map()

function proxyForUrl(targetUrl) {
  let parsed
  try { parsed = new URL(targetUrl) } catch { return undefined }
  const host = parsed.hostname.toLowerCase()
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return undefined
  const noProxy = process.env.NO_PROXY ?? process.env.no_proxy ?? ''
  for (const pattern of noProxy.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)) {
    if (pattern === '*' || host === pattern || host.endsWith(`.${pattern.replace(/^\./, '')}`)) return undefined
  }
  const rawProxy = parsed.protocol === 'https:'
    ? (process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy)
    : (process.env.HTTP_PROXY ?? process.env.http_proxy)
  if (!rawProxy) return undefined
  if (!proxyAgents.has(rawProxy)) proxyAgents.set(rawProxy, new ProxyAgent(rawProxy))
  return proxyAgents.get(rawProxy)
}

async function apiGetJson(url, headers, fetchImpl) {
  const signal = AbortSignal.timeout(HTTP_TIMEOUT_MS)
  const dispatcher = fetchImpl === undefined ? proxyForUrl(url) : undefined
  const response = await (fetchImpl ?? fetch)(url, {
    method: 'GET',
    headers,
    signal,
    ...(dispatcher ? { dispatcher } : {}),
  })
  const text = await response.text().catch(() => '')
  let body = null
  try { body = text ? JSON.parse(text) : null } catch { body = null }
  return { status: response.status, ok: response.ok, body, headers: response.headers }
}

async function gitMergedRemoteBranches(localPath, remote, baseBranches, runGit) {
  const mergedSet = new Set()
  const allRemoteBranches = new Map()
  const listRes = await runGit(localPath, ['for-each-ref', '--format=%(refname:short) %(objectname)', `refs/remotes/${remote}`])
  if (listRes.code === 0) {
    for (const line of listRes.stdout.split('\n')) {
      const m = /^(\S+)\s+([0-9a-f]+)$/i.exec(line.trim())
      if (!m) continue
      const short = m[1]
      if (!short.startsWith(`${remote}/`)) continue
      const name = short.slice(remote.length + 1)
      if (name === 'HEAD') continue
      allRemoteBranches.set(name, m[2])
    }
  }
  for (const base of baseBranches) {
    if (!allRemoteBranches.has(base)) continue
    const res = await runGit(localPath, ['branch', '-r', '--merged', `${remote}/${base}`])
    if (res.code !== 0) continue
    for (const line of res.stdout.split('\n')) {
      const trimmed = line.trim().replace(/^[*+]\s+/, '').split(/\s+/)[0]
      if (trimmed.startsWith(`${remote}/`) && !trimmed.includes('->')) {
        mergedSet.add(trimmed.slice(remote.length + 1))
      }
    }
  }
  return { mergedSet, allRemoteBranches }
}

/**
 * Fetch open issues, open PRs/MRs, and branch states for one GitHub or GitLab repository.
 */
export async function fetchRepositoryGovernance(repoSpec, {
  token,
  fetchImpl,
  runGit = defaultRunGit,
  botNames = [],
  includeLocalFetch = true,
} = {}) {
  const report = {
    platform: repoSpec.platform,
    host: repoSpec.host,
    repo: repoSpec.repo,
    ...(repoSpec.localPath ? { localPath: repoSpec.localPath } : {}),
    apiStatus: 'ok',
    issues: [],
    pullRequests: [],
    branches: [],
    branchAudit: null,
  }

  let localFetchNote
  if (repoSpec.localPath && repoSpec.remote && includeLocalFetch) {
    const fetchRes = await runGit(repoSpec.localPath, ['fetch', '--prune', '--no-tags', repoSpec.remote], 30_000)
    if (fetchRes.code !== 0) localFetchNote = 'local-fetch-failed'
  }

  if (repoSpec.platform === 'github') {
    const headers = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'ds-bot-git-governance',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    }
    const [repoMeta, issuesRes, prsRes] = await Promise.all([
      apiGetJson(`${repoSpec.apiBase}/repos/${repoSpec.repo}`, headers, fetchImpl).catch(error => ({ ok: false, status: 0, error: error?.message })),
      apiGetJson(`${repoSpec.apiBase}/repos/${repoSpec.repo}/issues?state=open&sort=updated&direction=desc&per_page=${MAX_ITEMS_PER_KIND}`, headers, fetchImpl).catch(error => ({ ok: false, status: 0, error: error?.message })),
      apiGetJson(`${repoSpec.apiBase}/repos/${repoSpec.repo}/pulls?state=open&sort=updated&direction=desc&per_page=${MAX_ITEMS_PER_KIND}`, headers, fetchImpl).catch(error => ({ ok: false, status: 0, error: error?.message })),
    ])

    if (!issuesRes.ok && [401, 403, 404].includes(issuesRes.status)) {
      report.apiStatus = token ? `http-${issuesRes.status}` : 'auth-unavailable'
    } else if (!issuesRes.ok || !prsRes.ok) {
      report.apiStatus = `http-${issuesRes.status || prsRes.status || 'network'}`
    }

    const defaultBranch = repoSpec.defaultBranch ?? repoMeta?.body?.default_branch ?? 'main'
    if (Array.isArray(issuesRes.body)) {
      report.issues = issuesRes.body
        .filter(item => item && !item.pull_request)
        .slice(0, MAX_ITEMS_PER_KIND)
        .map(item => ({
          number: item.number,
          title: item.title,
          author: item.user?.login ?? null,
          labels: (item.labels ?? []).map(l => typeof l === 'string' ? l : l?.name).filter(Boolean),
          updatedAt: item.updated_at,
          url: item.html_url,
        }))
    }
    if (Array.isArray(prsRes.body)) {
      report.pullRequests = prsRes.body.slice(0, MAX_ITEMS_PER_KIND).map(pr => ({
        number: pr.number,
        title: pr.title,
        draft: pr.draft === true,
        head: pr.head?.ref ?? null,
        base: pr.base?.ref ?? null,
        author: pr.user?.login ?? null,
        updatedAt: pr.updated_at,
        url: pr.html_url,
      }))
    }

    const apiBranches = []
    if (report.apiStatus === 'ok') {
      for (let page = 1; page <= MAX_BRANCH_PAGES; page++) {
        const res = await apiGetJson(`${repoSpec.apiBase}/repos/${repoSpec.repo}/branches?per_page=100&page=${page}`, headers, fetchImpl).catch(() => null)
        if (!res?.ok || !Array.isArray(res.body) || res.body.length === 0) break
        for (const b of res.body) {
          apiBranches.push({
            name: b.name,
            sha: b.commit?.sha ?? null,
            protected: b.protected === true,
            default: b.name === defaultBranch,
            merged: null,
          })
        }
        if (res.body.length < 100) break
      }
    }

    const hasDev = repoSpec.devBranch ?? (apiBranches.some(b => b.name === 'dev') ? 'dev' : undefined)
    if (repoSpec.localPath && repoSpec.remote) {
      const { mergedSet, allRemoteBranches } = await gitMergedRemoteBranches(repoSpec.localPath, repoSpec.remote, [defaultBranch, hasDev].filter(Boolean), runGit)
      if (apiBranches.length > 0) {
        for (const b of apiBranches) {
          if (allRemoteBranches.has(b.name)) b.merged = mergedSet.has(b.name)
        }
      } else {
        for (const [name, sha] of allRemoteBranches.entries()) {
          apiBranches.push({
            name,
            sha,
            protected: name === defaultBranch || name === hasDev,
            default: name === defaultBranch,
            merged: mergedSet.has(name),
          })
        }
      }
    } else if (apiBranches.length > 0) {
      const coreSet = new Set([defaultBranch, hasDev].filter(Boolean))
      let compares = 0
      for (const b of apiBranches) {
        if (coreSet.has(b.name) || b.protected) continue
        if (compares >= MAX_GITHUB_COMPARE_LOOKUPS) break
        compares++
        let isMerged = false
        for (const target of [defaultBranch, hasDev].filter(Boolean)) {
          const cmp = await apiGetJson(`${repoSpec.apiBase}/repos/${repoSpec.repo}/compare/${encodeURIComponent(target)}...${encodeURIComponent(b.name)}`, headers, fetchImpl).catch(() => null)
          if (cmp?.ok && (cmp.body?.status === 'identical' || cmp.body?.status === 'behind')) {
            isMerged = true
            break
          }
        }
        b.merged = isMerged
      }
    }

    report.branches = apiBranches
    report.branchAudit = auditBranches({ branches: apiBranches, defaultBranch, devBranch: hasDev, botNames })
    if (localFetchNote) report.localFetchNote = localFetchNote
    return report
  }

  // GitLab REST API v4
  const enc = encodeURIComponent(repoSpec.repo)
  const headers = {
    Accept: 'application/json',
    'User-Agent': 'ds-bot-git-governance',
    ...(token ? { 'PRIVATE-TOKEN': token } : {}),
  }
  const [projMeta, issuesRes, mrsRes] = await Promise.all([
    apiGetJson(`${repoSpec.apiBase}/projects/${enc}`, headers, fetchImpl).catch(error => ({ ok: false, status: 0, error: error?.message })),
    apiGetJson(`${repoSpec.apiBase}/projects/${enc}/issues?state=opened&order_by=updated_at&sort=desc&per_page=${MAX_ITEMS_PER_KIND}`, headers, fetchImpl).catch(error => ({ ok: false, status: 0, error: error?.message })),
    apiGetJson(`${repoSpec.apiBase}/projects/${enc}/merge_requests?state=opened&order_by=updated_at&sort=desc&per_page=${MAX_ITEMS_PER_KIND}`, headers, fetchImpl).catch(error => ({ ok: false, status: 0, error: error?.message })),
  ])

  if (!issuesRes.ok && [401, 403, 404].includes(issuesRes.status)) {
    report.apiStatus = token ? `http-${issuesRes.status}` : 'auth-unavailable'
  } else if (!issuesRes.ok || !mrsRes.ok) {
    report.apiStatus = `http-${issuesRes.status || mrsRes.status || 'network'}`
  }

  const defaultBranch = repoSpec.defaultBranch ?? projMeta?.body?.default_branch ?? 'main'
  if (Array.isArray(issuesRes.body)) {
    report.issues = issuesRes.body.slice(0, MAX_ITEMS_PER_KIND).map(item => ({
      iid: item.iid,
      title: item.title,
      author: item.author?.username ?? null,
      labels: item.labels ?? [],
      updatedAt: item.updated_at,
      url: item.web_url,
    }))
  }
  if (Array.isArray(mrsRes.body)) {
    report.pullRequests = mrsRes.body.slice(0, MAX_ITEMS_PER_KIND).map(mr => ({
      iid: mr.iid,
      title: mr.title,
      draft: mr.draft === true || mr.work_in_progress === true,
      head: mr.source_branch ?? null,
      base: mr.target_branch ?? null,
      mergeStatus: mr.detailed_merge_status ?? mr.merge_status ?? null,
      author: mr.author?.username ?? null,
      updatedAt: mr.updated_at,
      url: mr.web_url,
    }))
  }

  const glBranches = []
  if (report.apiStatus === 'ok') {
    for (let page = 1; page <= MAX_BRANCH_PAGES; page++) {
      const res = await apiGetJson(`${repoSpec.apiBase}/projects/${enc}/repository/branches?per_page=100&page=${page}`, headers, fetchImpl).catch(() => null)
      if (!res?.ok || !Array.isArray(res.body) || res.body.length === 0) break
      for (const b of res.body) {
        glBranches.push({
          name: b.name,
          sha: b.commit?.id ?? null,
          protected: b.protected === true,
          default: b.default === true || b.name === defaultBranch,
          merged: b.merged === true,
        })
      }
      if (res.body.length < 100) break
    }
  } else if (repoSpec.localPath && repoSpec.remote) {
    const devCandidate = repoSpec.devBranch ?? 'dev'
    const { mergedSet, allRemoteBranches } = await gitMergedRemoteBranches(repoSpec.localPath, repoSpec.remote, [defaultBranch, devCandidate], runGit)
    for (const [name, sha] of allRemoteBranches.entries()) {
      glBranches.push({
        name,
        sha,
        protected: name === defaultBranch || name === devCandidate,
        default: name === defaultBranch,
        merged: mergedSet.has(name),
      })
    }
  }

  const resolvedDev = repoSpec.devBranch ?? (glBranches.some(b => b.name === 'dev') ? 'dev' : undefined)
  report.branches = glBranches
  report.branchAudit = auditBranches({ branches: glBranches, defaultBranch, devBranch: resolvedDev, botNames })
  if (localFetchNote) report.localFetchNote = localFetchNote
  return report
}

async function credentialFillToken(spec, runGit) {
  if (!spec.localPath) return undefined
  const protocol = spec.origin.startsWith('http://') ? 'http' : 'https'
  const res = await runGit(spec.localPath, ['credential', 'fill'], 5000, { input: `protocol=${protocol}\nhost=${spec.host}\n\n` })
  if (res.code !== 0) return undefined
  const m = /^password=(.+)$/m.exec(res.stdout)
  return m?.[1]?.trim() || undefined
}

export function install(rt) {
  rt.hasGitGovernanceTargets = () => hasGitGovernanceTargets(rt)

  const tool = defineTool({
    name: 'git_governance_snapshot',
    description: 'Main Bot only: read-only governance snapshot of configured or workspace GitHub/GitLab repositories (open issues, open pull/merge requests, merged closable branches, and per-Bot development branch quota). Never mutates remotes.',
    parameters: {
      repo: { type: 'string', description: 'Optional filter substring (owner/repo, host, or path) to inspect one repository' },
      include_local_fetch: { type: 'boolean', description: 'Run read-only git fetch --prune on discovered local checkouts before auditing merged branches (default true)' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(args, exec) {
      const botId = rt.selfOf?.(exec?.agent?.id)
      const main = rt.isMainForTurn?.(exec?.agent?.id) ?? rt.isMain?.(botId)
      if (main !== true) throw new Error('Only a Main Bot can run git_governance_snapshot.')

      await rt.load?.()
      await rt.loadSecrets?.()

      const repos = await discoverGovernanceRepositories(rt)
      const filter = typeof args?.repo === 'string' ? args.repo.trim().toLowerCase() : ''
      const selected = filter
        ? repos.filter(r => r.repo.toLowerCase().includes(filter) || r.host.includes(filter) || (r.localPath ?? '').toLowerCase().includes(filter))
        : repos

      const secretFor = name => rt.canUseSecret?.(name, botId) === true ? rt.secretValue?.(name) : undefined
      const botNames = Object.values(rt.state?.bots ?? {})
      const includeLocalFetch = args?.include_local_fetch !== false

      const reports = await Promise.all(selected.map(async spec => {
        let token = spec.platform === 'github'
          ? secretFor('GITHUB_TOKEN')
          : (secretFor('GITLAB_TOKEN') ?? secretFor('CONNECTOR_GITLAB_TOKEN'))
        if (!token) token = await credentialFillToken(spec, defaultRunGit)
        return fetchRepositoryGovernance(spec, { token, botNames, includeLocalFetch })
      }))

      return JSON.stringify({
        checkedAt: new Date().toISOString(),
        repositoryCount: reports.length,
        repositories: reports,
      }, null, 2)
    },
  })

  rt.teamTools.push(tool)
}
