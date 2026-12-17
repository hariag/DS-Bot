// Plane source adapter: turns dispatchable Plane work items into coordination works
// and lets the existing durable scheduler deliver them to idle Bots.
//
// Modes: shadow (observe), dry-run (plan), live (queue work and post follow-ups).
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, appendFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fenceQuotedText, inlineUntrusted } from '../shared/quoted-text-fence.js'
import { maskSecrets } from '../shared/secret-mask.js'
import { roomInvite } from './room-message.js'
import { createPlaneBoardClient } from './plane-board-client.js'
import { checkPlaneReadiness, planeOwnerRoles } from './plane-readiness.js'
import { installPlaneBlockerWaits } from './plane-blocker-waits.js'

export const DEFAULTS = Object.freeze({
  enabled: true,
  mode: 'live',
  tickMs: 10_000,
  planePollMs: 30_000,
  tokenName: 'PLANE_API_TOKEN',
  maxDispatchPerMin: 3,
  busySkipTtlMs: 5 * 60_000,
  roles: {},
  gates: { skipText: ['需用户', '等用户授权', '待用户授权', '需用户授权', '等用户决策', '待用户决策', '需用户决策', '未获用户授权'], blockedCards: [] },
  followup: {
    enabled: true,
    idleMinutes: 10,
    cooldownMinutes: 120,
    maxPerTick: 2,
  },
})

const MODES = new Set(['shadow', 'dry-run', 'live'])
const PRIORITY_WEIGHT = { urgent: 400, high: 300, medium: 200, low: 100, none: 0 }
const DEFAULT_ROLE_CODES = Object.freeze({
  BE: '后端开发',
  BACKEND: '后端开发',
  FE: '前端开发',
  FRONTEND: '前端开发',
  DATA: '数据库管理员',
  DBA: '数据库管理员',
  QA: '测试工程师',
  SRE: '运维工程师',
  INF: '运维工程师',
  OPS: '运维工程师',
  ARCH: '架构师',
  SEC: '架构师',
  DES: 'UX设计师',
  UX: 'UX设计师',
  UI: 'UI设计师',
  API: 'API中间件工程师',
  PROD: '产品经理',
  PO: '产品经理',
  PMO: '项目经理',
  PM: '项目经理',
  CLIENT: '客户',
  BOSS: 'BOSS老板',
  推理负责人: '运维工程师',
})
const MODULE_POLL_MS = 5 * 60_000
const MODULE_RETRY_MS = 60_000
const MODULE_REFRESH_MS = 180_000
const REDISPATCH_GRACE_MS = 60_000
const FAILED_REDISPATCH_COOLDOWN_MS = 15 * 60_000
const MAX_FAILED_REDISPATCH_ATTEMPTS = 2
const STALLED_BLOCKER_COOLDOWN_MS = 4 * 60 * 60_000
const STALLED_ACTIVE_BLOCKER_MIN_IDLE_MS = 120 * 60_000
const MAX_PLANE_PAGES = 10
const MAX_DEPENDENCY_CHECKS = 12
const DEPENDENCY_SCAN_MS = 18_000
const DEPENDENCY_MIN_REMAINING_MS = 3_000
const REFRESH_PLANE_TIMEOUT_MS = 90_000
const DISPATCH_LOG_LIMIT = 32 * 1024 * 1024
const DISPATCH_LOG_HEARTBEAT_MS = 5 * 60_000
const FETCH_ERROR_LIMIT = 16
const FETCH_LABEL_LIMIT = 4
const FETCH_ERROR_NAMES = new Set(['AbortError', 'TimeoutError'])
const FETCH_ERROR_CODES = new Set([
  'EAI_AGAIN', 'ENOTFOUND',
  'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'EPIPE', 'ETIMEDOUT',
  'UND_ERR_ABORTED', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_UNTRUSTED', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_TLS_HANDSHAKE_TIMEOUT', 'ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_SSL_CERTIFICATE_VERIFY_FAILED',
])
const TRANSIENT_RETRY_CODES = new Set(['ECONNRESET', 'ECONNABORTED', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT'])
const PERMANENT_TLS_CODES = new Set([
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_UNTRUSTED', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_SSL_CERTIFICATE_VERIFY_FAILED',
])

function isTransientRetryError(error) {
  const pending = new Set()
  const enqueue = candidate => {
    if (pending.size < FETCH_ERROR_LIMIT && candidate !== null && typeof candidate === 'object') pending.add(candidate)
  }
  enqueue(error)
  let retryable = false
  for (const candidate of pending) {
    try {
      if (PERMANENT_TLS_CODES.has(candidate.code)) return false
      if (TRANSIENT_RETRY_CODES.has(candidate.code)) retryable = true
      enqueue(candidate.cause)
      if (Array.isArray(candidate.errors)) {
        for (let index = 0; index < Math.min(candidate.errors.length, FETCH_ERROR_LIMIT) && pending.size < FETCH_ERROR_LIMIT; index++) {
          enqueue(candidate.errors[index])
        }
      }
    } catch { /* ignore unreadable foreign error wrappers */ }
  }
  return retryable
}

function waitRetry(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(); return }
    const onAbort = () => { clearTimeout(timer); resolve() }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    // Keep an in-flight read alive through backoff, unlike the periodic tick.
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

function fetchFailureMessage(error) {
  const labels = new Set()
  const pending = new Set()
  const enqueue = candidate => {
    if (pending.size < FETCH_ERROR_LIMIT && candidate !== null && typeof candidate === 'object') pending.add(candidate)
  }
  enqueue(error)
  for (const candidate of pending) {
    try {
      const { code, name, cause, errors } = candidate
      if (FETCH_ERROR_CODES.has(code)) labels.add(code)
      else if (FETCH_ERROR_NAMES.has(name)) labels.add(name)
      if (labels.size >= FETCH_LABEL_LIMIT) break
      enqueue(cause)
      if (Array.isArray(errors)) {
        for (let index = 0; index < Math.min(errors.length, FETCH_ERROR_LIMIT) && pending.size < FETCH_ERROR_LIMIT; index++) enqueue(errors[index])
      }
    } catch { /* A foreign error wrapper might not expose readable properties. */ }
  }
  return labels.size > 0 ? 'fetch failed (' + [...labels].join(', ') + ')' : 'fetch failed'
}

function projectConfig(binding, fallback) {
  if (typeof binding?.baseUrl !== 'string' || typeof binding.workspace !== 'string' || !binding.workspace.trim()
    || typeof binding.projectId !== 'string' || !binding.projectId.trim()) return undefined
  let url
  try { url = new URL(binding.baseUrl) } catch { return undefined }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return undefined
  const baseUrl = url.href.replace(/\/+$/, '')
  const workspace = binding.workspace.trim()
  const projectId = binding.projectId.trim()
  const projectKey = createHash('sha256').update(JSON.stringify([baseUrl, workspace, projectId])).digest('hex').slice(0, 24)
  return {
    ...binding, baseUrl, workspace, projectId, projectKey, legacy: binding.legacy === true,
    projectIdentifier: typeof binding.projectIdentifier === 'string' && binding.projectIdentifier.trim() !== '' ? binding.projectIdentifier.trim() : undefined,
    tokenName: binding.tokenName ?? fallback.tokenName ?? DEFAULTS.tokenName,
    roles: { ...binding.roles },
    gates: { ...DEFAULTS.gates, ...binding.gates },
    followup: { ...DEFAULTS.followup, ...binding.followup },
  }
}

function projectTrace(project) {
  return { bindingId: project.id ?? project.projectId, projectId: project.projectId, projectIdentifier: project.projectIdentifier, workspace: project.workspace }
}

const credentialHash = token => typeof token === 'string' && token.trim() !== '' ? createHash('sha256').update(token).digest('hex') : null
const referenceId = value => typeof value === 'string' ? value : value?.id
const stateGroup = (states, item) => String(states[referenceId(item?.state)]?.group ?? '').toLowerCase()
const descriptionOf = item => [item.description_html, item.description_stripped, item.description]
  .find(value => typeof value === 'string' && value.trim() !== '') ?? ''

export function parseRole(html) {
  return planeOwnerRoles(html)[0] ?? ''
}

const ROLE_LABEL = /^角色\s*[：:]\s*(.+)$/u

// Fallback for cards without an explicit owner clause: read the role from a
// "角色：<name>" label. Labels arrive as ids; labelNames maps id -> label name.
export function roleFromLabels(item, labelNames = {}) {
  const list = Array.isArray(item?.labels) ? item.labels : []
  for (const entry of list) {
    const name = typeof entry === 'string' ? labelNames[entry] : (entry?.name ?? labelNames?.[entry?.id])
    const role = typeof name === 'string' ? ROLE_LABEL.exec(name.trim())?.[1]?.trim() : ''
    if (role) return role
  }
  return ''
}

// Fallback for cards without an explicit owner clause or role label: read the cached role resolved
// from Plane module membership (`moduleRoles[item.id]`).
export function roleFromModules(item, moduleRoles = {}) {
  return typeof item?.id === 'string' && item.id !== '' ? (moduleRoles?.[item.id] ?? '') : ''
}

// Resolve a Bot role from a Plane project member entry (display_name / first_name / email local-part / name).
export function roleFromMemberRecord(entry) {
  const u = entry?.member ?? entry
  if (!u || typeof u !== 'object') return ''
  const emailLocal = typeof u.email === 'string' && u.email.includes('@') ? u.email.split('@')[0] : ''
  for (const raw of [u.display_name, u.first_name, emailLocal, u.name]) {
    const candidate = String(raw ?? '').trim()
    if (!candidate) continue
    if (Object.hasOwn(DEFAULT_ROLE_CODES, candidate)) return DEFAULT_ROLE_CODES[candidate]
    const upper = candidate.toUpperCase()
    if (Object.hasOwn(DEFAULT_ROLE_CODES, upper)) return DEFAULT_ROLE_CODES[upper]
  }
  return ''
}

// The card selects user IDs; the independently read project roster supplies routing hints.
export function roleFromAssignees(item, memberRoles = {}) {
  const list = Array.isArray(item?.assignees) ? item.assignees : []
  const roles = new Set()
  for (const entry of list) {
    const id = referenceId(entry)
    if (id && Object.hasOwn(memberRoles, id) && memberRoles[id]) roles.add(memberRoles[id])
  }
  return roles.size === 1 ? roles.values().next().value : ''
}

function roleFromModuleName(name) {
  const trimmed = String(name ?? '').trim()
  if (!trimmed) return ''
  const labelRole = ROLE_LABEL.exec(trimmed)?.[1]?.trim()
  if (labelRole) return labelRole
  const code = trimmed.split(/[｜|]/u)[0].trim()
  if (Object.hasOwn(DEFAULT_ROLE_CODES, code)) return DEFAULT_ROLE_CODES[code]
  const upper = code.toUpperCase()
  return Object.hasOwn(DEFAULT_ROLE_CODES, upper) ? DEFAULT_ROLE_CODES[upper] : ''
}

function mapRoleTarget(role, config) {
  if (!role) return undefined
  const roles = config?.roles ?? {}
  if (Object.hasOwn(roles, role)) return roles[role]
  if (Object.hasOwn(DEFAULT_ROLE_CODES, role)) return DEFAULT_ROLE_CODES[role]
  const upper = role.toUpperCase()
  if (Object.hasOwn(DEFAULT_ROLE_CODES, upper)) return DEFAULT_ROLE_CODES[upper]
  return config?.legacy === false ? role : undefined
}

// Owner clause wins; a role label beats Plane assignees and module fallback when the description names no owner.
export function resolveRole(item, labelNames = {}, moduleRoles = {}, memberRoles = {}) {
  return parseRole(descriptionOf(item)) || roleFromLabels(item, labelNames) || roleFromAssignees(item, memberRoles) || roleFromModules(item, moduleRoles)
}

function dependencyClause(html) {
  const text = String(html ?? '').replace(/<\/?(?:p|div|li|br|h[1-6])\b[^>]*>/gi, '\n').replace(/<[^>]+>/g, ' ')
  return (/(?:^|[\s。；;])依赖\s*[：:]?\s*([^\n。；;]+)/u.exec(text)?.[1] ?? '')
    .replace(/(?<![\w#-])(?:\d{4}(?:[-/.]\d{1,2}[-/.]\d{1,2}|年\s*\d{1,2}月\s*\d{1,2}日?)|(?:1[0-2]|0?[1-9])[/ 月](?:3[01]|[12]\d|0?[1-9])日?|\d{1,2}[:：]\d{2}(?:[:：]\d{2})?)(?![\w-])/gu, ' ')
}

function projectDependencies(html, projectIdentifier) {
  const prefix = String(projectIdentifier).toUpperCase()
  const clause = dependencyClause(html)
  const bareList = /^\s*\d{1,4}(?![\w:.\-/])(?:\s*[,，、]\s*\d{1,4}(?![\w:.\-/]))*/u.exec(clause)?.[0]
  const refs = new Set((bareList?.match(/\d+/g) ?? []).map(Number))
  let external = false
  for (const hit of clause.matchAll(/\b([a-z][a-z0-9_-]*)-(\d+)\b|[#＃](\d+)\b/giu)) {
    if (hit[1] === undefined || hit[1].toUpperCase() === prefix) refs.add(Number(hit[2] ?? hit[3]))
    else external = true
  }
  return { refs: [...refs], external }
}

// Numeric dependencies are scoped to the card's own project.
export function dependencyRefs(html, projectIdentifier = '') {
  return projectDependencies(html, projectIdentifier).refs
}

export function gateReason(item, config, ref = item.identifier) {
  const text = descriptionOf(item).replace(/<[^>]+>/g, ' ')
  const blocked = config.gates?.blockedCards ?? []
  if (blocked.includes(ref) || blocked.includes(item.identifier) || blocked.includes(item.id)) return 'blocked:list'
  for (const word of config.gates?.skipText ?? []) {
    if (text.includes(word)) return 'blocked:text:' + word
  }
  return ''
}

export function score(item, today = new Date()) {
  const start = item.start_date ? new Date(item.start_date + 'T00:00:00Z') : null
  const target = item.target_date ? new Date(item.target_date + 'T00:00:00Z') : null
  const overdue = target !== null && target < today ? Math.floor((today - target) / 86_400_000) : 0
  const age = start !== null && start < today ? Math.floor((today - start) / 86_400_000) : 0
  return overdue * 1000 + (PRIORITY_WEIGHT[item.priority] ?? 0) + Math.min(age, 90)
}

// ready = unstarted cards whose role maps and dependencies are satisfied (no due-date gate).
// active = In Progress / In Review cards, used only for owner-idle follow-ups, never re-dispatched.
export function computeReady(items, states, config, today = new Date(), labelNames = {}, moduleRoles = {}, memberRoles = {}) {
  const parentIds = new Set(items.map(i => referenceId(i.parent)).filter(Boolean))
  const bySeq = new Map()
  for (const item of items) {
    if (item.sequence_id != null) bySeq.set(Number(item.sequence_id), item)
  }
  const skipped = []
  const ready = []
  const active = []
  const excluded = []
  const roleViolations = []
  let terminal = 0
  for (const item of items) {
    const state = states[referenceId(item.state)]
    const description = descriptionOf(item)
    const ownerRole = parseRole(description)
    const labelRole = ownerRole !== '' ? '' : roleFromLabels(item, labelNames)
    const assigneeRole = ownerRole !== '' || labelRole !== '' ? '' : roleFromAssignees(item, memberRoles)
    const moduleRole = ownerRole !== '' || labelRole !== '' || assigneeRole !== '' ? '' : roleFromModules(item, moduleRoles)
    const role = ownerRole || labelRole || assigneeRole || moduleRole
    const roleSource = ownerRole !== '' ? 'owner' : labelRole !== '' ? 'label' : assigneeRole !== '' ? 'assignee' : moduleRole !== '' ? 'module' : undefined
    const group = stateGroup(states, item)
    const projectIdentifier = config.projectIdentifier ?? 'PLANE'
    const id = item.identifier ?? (item.sequence_id != null ? `${projectIdentifier}-${item.sequence_id}` : String(item.id).slice(0, 8))
    if (group === 'completed' || group === 'cancelled') { terminal++; continue }
    // Every open work item, parents included, must name a role owner that maps to a Bot.
    const isParent = Boolean(item.id && parentIds.has(item.id))
    if (!role) roleViolations.push({ id, state: group, parent: isParent, reason: 'no-role' })
    else if (!mapRoleTarget(role, config)) roleViolations.push({ id, state: group, parent: isParent, reason: 'role-unmapped:' + role })
    if (isParent) { excluded.push({ id, reason: 'parent-card' }); continue }
    if (group !== 'backlog' && group !== 'unstarted') {
      if (group === 'started' || group === 'in_review') {
        active.push({ id, cardId: item.id, role, roleSource, state: group, updatedAt: item.updated_at, name: item.name, sequence: item.sequence_id, gate: gateReason(item, config, id) })
      } else {
        excluded.push({ id, reason: state ? 'ineligible-state-group' : 'state-not-found' })
      }
      continue
    }
    if (!role) { skipped.push({ id, reason: 'no-role' }); continue }
    const target = mapRoleTarget(role, config)
    if (!target) { skipped.push({ id, reason: 'role-unmapped:' + role }); continue }
    const gate = gateReason(item, config, id)
    if (gate) { skipped.push({ id, reason: gate }); continue }
    if (config.legacy !== false) {
      const dependencies = projectDependencies(description, projectIdentifier)
      if (dependencies.external) { skipped.push({ id, reason: 'external-dependency' }); continue }
      const unknown = []
      const pending = []
      for (const dep of dependencies.refs) {
        const other = bySeq.get(dep)
        const group = stateGroup(states, other)
        const ref = other?.identifier ?? projectIdentifier + '-' + dep
        if (!group) unknown.push(ref)
        else if (group !== 'completed') pending.push(ref)
      }
      if (unknown.length > 0) { skipped.push({ id, reason: 'dependency-lookup-unavailable', blockers: unknown }); continue }
      if (pending.length > 0) { skipped.push({ id, reason: 'deps-pending:' + pending.join(',') }); continue }
    }
    ready.push({ item, id, role, roleSource, target, score: score(item, today) })
  }
  ready.sort((a, b) => b.score - a.score)
  return { ready, skipped, active, excluded, terminal, roleViolations }
}

function todayUtc() {
  const now = new Date()
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
}

function planeWorkText(card, revision, title, project) {
  const item = card.item
  const plainDescription = String(item.description_stripped ?? '').trim()
    || descriptionOf(item).replace(/<br\s*\/?>|<\/(?:p|li|h[1-6])>/gi, '\n').replace(/<[^>]*>/g, '').replace(/&nbsp;/gi, ' ').trim()
  const description = maskSecrets(plainDescription)
  const details = [title, `Project ${inlineUntrusted(project.projectIdentifier ?? project.projectId, 80)} in workspace ${inlineUntrusted(project.workspace, 80)}`, `Revision ${revision}`]
  if (item.priority) details.push(`Priority ${inlineUntrusted(item.priority, 30)}`)
  if (item.target_date) details.push(`Target date ${inlineUntrusted(item.target_date, 30)}`)
  if (description) details.push(description.length > 12_000 ? `${description.slice(0, 12_000)}\n[Open the Plane work item for the full description.]` : description)
  return 'Handle the assigned Plane work item. Check the current card and its acceptance criteria before acting, and record progress and evidence on that same card. Respect the project’s approval boundaries and report any blocker with its owner.\n\n'
    + fenceQuotedText(details.join('\n'), 'Plane work item details')
}

function workProgress(work, inboxSeq) {
  return {
    workStatus: work.status,
    deliveryAttempt: work.deliveryAttempt,
    // This watermark advances when an attempt is reserved, before DSH receives it.
    attemptedThroughSeq: work.lastDeliveredSeq,
    lastConsumedSeq: work.lastConsumedSeq,
    ...(inboxSeq !== undefined ? { consumed: work.lastConsumedSeq >= inboxSeq } : {}),
  }
}

const DISPATCH_ERROR_CODES = new Set([
  'request-not-ready', 'ERR_SQLITE_ERROR', 'ERR_SQLITE_CONSTRAINT',
  'coordination/claim_mismatch', 'coordination/closed', 'coordination/invalid_argument',
  'coordination/not_found', 'coordination/open_failed', 'coordination/privacy_escalation',
  'coordination/readonly', 'coordination/work_paused', 'coordination/work_terminal',
  'bot/unknown', 'plugin/disposed', 'session/not_found',
])

const dispatchErrorCode = error => DISPATCH_ERROR_CODES.has(error?.code) ? error.code : 'unexpected'

function busyDetails(work) {
  return {
    kind: work?.switching ? 'session-switch' : work?.roomId ? 'group-work' : 'foreground-work',
    ...(Number.isFinite(work?.since) ? { since: work.since } : {}),
  }
}

function dispatchIdentity(project, item) {
  const revision = item.revision ?? 1
  const workId = `plane-${project.legacy ? '' : `${project.projectKey}-`}${item.id}-r${revision}`
  const apiIdempotencyKey = project.legacy ? `plane:${item.id}:${revision}` : `plane:${project.projectKey}:${item.id}:${revision}`
  return { workId, revision, apiIdempotencyKey, dedupKey: `${apiIdempotencyKey}:request` }
}

function botScopedBase(base, bot) {
  const tag = createHash('sha256').update(String(bot.id)).digest('hex').slice(0, 8)
  const workId = `${base.workId}-b${tag}`
  const apiIdempotencyKey = `${base.apiIdempotencyKey}:b${tag}`
  return { workId, revision: base.revision, apiIdempotencyKey, dedupKey: `${apiIdempotencyKey}:request` }
}

function matchesPlaneDispatch(work, bot, project, item, { workId, apiIdempotencyKey, revision }) {
  const plane = work?.meta?.plane
  return work?.workId === workId && work.apiIdempotencyKey === apiIdempotencyKey && work.kind === 'task'
    && work.botId === bot.id && plane?.cardId === item.id && plane.revision === revision
    && (plane.projectKey === undefined || plane.projectKey === project.projectKey)
}

function admittedPlaneRequest(db, project, card, bot, identity) {
  const work = db?.getWork(identity.workId)
  if (!matchesPlaneDispatch(work, bot, project, card.item, identity)) return undefined
  const [opening] = db.listInbox(identity.workId, { limit: 1 })
  if (opening?.kind !== 'request' || opening.dedupKey !== identity.dedupKey) return undefined
  return { workId: identity.workId, inboxSeq: opening.seq, ...workProgress(work, opening.seq) }
}

function workIdentityFor(base, workId) {
  if (workId === base.workId) return base
  const prefix = `${base.workId}-`
  if (!workId.startsWith(prefix)) return undefined
  const m = /^(?:u(\d+)(?:-f(\d+))?|f(\d+))$/.exec(workId.slice(prefix.length))
  if (!m) return undefined
  const keySuffix = m[1] ? (m[2] ? `u${m[1]}:f${m[2]}` : `u${m[1]}`) : `f${m[3]}`
  return {
    workId,
    revision: base.revision,
    apiIdempotencyKey: `${base.apiIdempotencyKey}:${keySuffix}`,
    dedupKey: `${base.apiIdempotencyKey}:${keySuffix}:request`,
  }
}

function groupPlaneWorksByBase(db, bot, botWorksCache) {
  if (!botWorksCache || typeof db?.listWorks !== 'function') return undefined
  let byBase = botWorksCache.get(bot.id)
  if (byBase !== undefined) return byBase
  byBase = new Map()
  for (const w of db.listWorks({ botId: bot.id, kind: 'task', limit: null })) {
    if (typeof w?.workId !== 'string' || !w.workId.startsWith('plane-')) continue
    const key = w.workId.replace(/(?:-u\d+)?(?:-f\d+)?$/, '')
    let list = byBase.get(key)
    if (list === undefined) {
      list = []
      byBase.set(key, list)
    }
    list.push(w)
  }
  botWorksCache.set(bot.id, byBase)
  return byBase
}

function resolveDispatchIdentity(db, project, card, bot, base, botWorksCache) {
  const baseWork = db?.getWork(base.workId)
  let effectiveBase = base
  let effectiveBaseWork = baseWork
  if (baseWork && baseWork.botId !== bot.id) {
    const samePlaneCard = baseWork.kind === 'task'
      && baseWork.meta?.plane?.cardId === card.item.id
      && (baseWork.meta?.plane?.projectKey === undefined || baseWork.meta.plane.projectKey === project.projectKey)
    const oldRows = groupPlaneWorksByBase(db, { id: baseWork.botId }, botWorksCache)?.get(base.workId) ?? [baseWork]
    const activeOldWork = oldRows.some(w => ['queued', 'running', 'waiting', 'paused'].includes(w.status))
    if (!samePlaneCard || activeOldWork) return { identity: base, admitted: undefined }
    effectiveBase = botScopedBase(base, bot)
    effectiveBaseWork = db?.getWork(effectiveBase.workId)
  }
  if (!matchesPlaneDispatch(effectiveBaseWork, bot, project, card.item, effectiveBase)) return { identity: effectiveBase, admitted: undefined }
  const baseAdmitted = admittedPlaneRequest(db, project, card, bot, effectiveBase)
  if (!baseAdmitted) return { identity: effectiveBase, admitted: undefined }
  if (!['done', 'failed', 'stopped'].includes(baseAdmitted.workStatus)) return { identity: effectiveBase, admitted: baseAdmitted }
  const byBase = groupPlaneWorksByBase(db, bot, botWorksCache)
  const rows = byBase?.get(effectiveBase.workId) ?? [effectiveBaseWork]
  const candidates = []
  for (const w of rows) {
    const id = workIdentityFor(effectiveBase, w.workId)
    if (!id || !matchesPlaneDispatch(w, bot, project, card.item, id)) continue
    const admitted = admittedPlaneRequest(db, project, card, bot, id)
    if (!admitted) continue
    if (!['done', 'failed', 'stopped'].includes(admitted.workStatus)) {
      return { identity: id, admitted }
    }
    const uMatch = /-u(\d+)(?:-f\d+)?$/.exec(w.workId)
    const fMatch = /-f(\d+)$/.exec(w.workId)
    candidates.push({
      work: w,
      identity: id,
      admitted,
      endScore: Math.max(w.finishedAt ?? 0, w.createdAt ?? 0),
      createdAt: w.createdAt ?? 0,
      stamp: uMatch ? Number(uMatch[1]) : 0,
      retryNum: fMatch ? Number(fMatch[1]) : 0,
    })
  }
  if (candidates.length === 0) return { identity: effectiveBase, admitted: baseAdmitted }
  candidates.sort((a, b) => (a.endScore - b.endScore) || (a.createdAt - b.createdAt) || (a.stamp - b.stamp) || (a.retryNum - b.retryNum))
  const latest = candidates[candidates.length - 1]
  const cardUpdatedAt = Date.parse(card.item?.updated_at ?? '')
  const endedAt = Math.max(latest.work?.finishedAt ?? 0, latest.work?.updatedAt ?? 0, latest.work?.createdAt ?? 0)
  if (Number.isFinite(cardUpdatedAt) && endedAt > 0 && cardUpdatedAt > endedAt + REDISPATCH_GRACE_MS) {
    const stamp = Math.floor(cardUpdatedAt / 1000)
    const revised = workIdentityFor(effectiveBase, `${effectiveBase.workId}-u${stamp}`)
    return { identity: revised, admitted: admittedPlaneRequest(db, project, card, bot, revised) }
  }
  if (latest.admitted.workStatus === 'failed' && endedAt > 0 && Date.now() >= endedAt + FAILED_REDISPATCH_COOLDOWN_MS) {
    const retryBaseId = latest.identity.workId.replace(/-f\d+$/, '')
    const failedForBase = candidates.filter(c =>
      (c.work.workId === retryBaseId || c.work.workId.startsWith(`${retryBaseId}-f`))
      && c.admitted.workStatus === 'failed'
    ).length
    if (failedForBase <= MAX_FAILED_REDISPATCH_ATTEMPTS) {
      const retried = workIdentityFor(effectiveBase, `${retryBaseId}-f${failedForBase}`)
      if (retried) return { identity: retried, admitted: admittedPlaneRequest(db, project, card, bot, retried) }
    }
  }
  return { identity: latest.identity, admitted: latest.admitted }
}

function admitPlaneWork(db, { card, bot, project, identity, sessionId, executionKind, workspaceDir }) {
  const item = card.item
  const { workId, revision, apiIdempotencyKey, dedupKey } = identity
  const title = `${inlineUntrusted(card.id, 80)} ${inlineUntrusted(maskSecrets(String(item.name ?? '')), 120)}`.trim()
  const privacyScoped = bot.private === true
  const plane = { ...projectTrace(project), projectKey: project.projectKey, cardId: item.id, identifier: card.id, revision, role: card.role }
  return db.transaction(() => {
    const { created, work } = db.createWork({
      workId,
      botId: bot.id,
      kind: 'task',
      status: 'idle',
      priority: item.priority === 'urgent' || item.priority === 'high' ? 'interactive' : 'background',
      title,
      originKind: 'plane',
      apiIdempotencyKey,
      sessionId,
      executionKind,
      workspaceDir,
      workspaceMode: workspaceDir ? 'write' : 'isolated',
      privacyScoped,
      meta: { plane },
    })
    if (!created) {
      if (!matchesPlaneDispatch(work, bot, project, item, identity)) {
        return { outcome: 'work-conflict', workStatus: work.status }
      }
      const [firstMessage] = db.listInbox(workId, { limit: 1 })
      // Only recover the empty rows written by the old dispatcher. Leave previously bound,
      // delivered, or otherwise modified work in the hands of the normal scheduler.
      if (work.status !== 'idle' || work.sessionId || work.originKind || work.parentWorkId || work.meta.pendingSessionBind
        || work.claimToken || work.activeDeliveryKey || work.deliveryAttempt !== 0 || work.lastDeliveredSeq !== 0
        || work.lastConsumedSeq !== 0 || work.revision !== 1 || work.privacyScoped !== privacyScoped || firstMessage
        || db.listWaits({ workId, limit: 1 }).length !== 0
        || db.listCalls({ parentWorkId: workId, limit: 1 }).length !== 0 || db.listCalls({ childWorkId: workId, limit: 1 }).length !== 0) {
        const inboxSeq = firstMessage?.dedupKey === dedupKey ? firstMessage.seq : undefined
        return { outcome: 'deduplicated', inboxSeq, ...workProgress(work, inboxSeq) }
      }
      db.rebindSession(workId, sessionId, { executionKind, workspaceDir })
      db.updateWorkMeta(workId, { plane })
    }
    const text = planeWorkText(card, revision, title, project)
    const received = db.receiveMessage({
      workId,
      kind: 'request',
      dedupKey,
      senderAddress: 'system:plane',
      bodyPreview: text.slice(0, 400),
      payload: { text, senderName: 'Plane' },
    })
    if (!received.accepted || !received.readyEnqueued) {
      throw Object.assign(new Error('Plane request did not enter the ready queue'), { code: 'request-not-ready' })
    }
    return {
      outcome: created ? 'queued' : 'recovered',
      workStatus: received.work.status,
      inboxSeq: received.message.seq,
      readyEnqueued: true,
    }
  })
}

const MAX_UNCHANGED_FOLLOWUP_COOLDOWN_MS = 8 * 60 * 60_000

function readNudgeRecord(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return { at: raw, updatedAt: null, count: 1 }
  if (raw && typeof raw === 'object' && Number.isFinite(raw.at)) {
    return { at: raw.at, updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null, count: Number.isInteger(raw.count) && raw.count > 0 ? raw.count : 1 }
  }
  return { at: 0, updatedAt: null, count: 0 }
}

function effectiveFollowupCooldownMs(baseMinutes, prev, cardUpdatedAt) {
  const baseMs = baseMinutes * 60_000
  if (prev.at <= 0) return baseMs
  if (prev.updatedAt && cardUpdatedAt && prev.updatedAt !== cardUpdatedAt) return baseMs
  const streak = prev.updatedAt && cardUpdatedAt && prev.updatedAt === cardUpdatedAt ? Math.max(1, prev.count) : 1
  const factor = Math.min(12, 2 ** Math.min(streak - 1, 4))
  return Math.min(Math.max(baseMs, MAX_UNCHANGED_FOLLOWUP_COOLDOWN_MS), baseMs * factor)
}

export function install(rt) {
  const observeBlockerInventory = installPlaneBlockerWaits(rt)
  const dir = join(rt.home, 'plane-dispatcher')
  const configPath = join(dir, 'config.json')
  const logPath = join(dir, 'dispatcher.jsonl')
  const statusPath = join(dir, 'status.json')
  const nudgesPath = join(dir, 'nudges.json')
  let config
  try { config = currentConfig() } catch { config = { ...DEFAULTS, enabled: false, projects: [] } }
  let lastNudge = {}
  try { if (existsSync(nudgesPath)) lastNudge = { ...JSON.parse(readFileSync(nudgesPath, 'utf8')) } } catch {}
  const status = { enabled: config.enabled, mode: MODES.has(config.mode) ? config.mode : 'invalid', lastTickAt: null, lastPlaneOkAt: null, lastError: null, lastErrorAt: null, lastErrorStage: null, open: 0, ready: 0, dispatched: 0, followups: 0, skipped: [], projects: [] }
  let timer = null
  let inFlight = null
  let stopped = false
  const projectStates = new Map()
  let dispatches = []
  let logFailed = false
  let rotationFailed = false
  let idleDecision

  rt.planeDispatcherStatus = () => ({ ...status, config: { enabled: config.enabled, mode: status.mode, tickMs: config.tickMs, planePollMs: config.planePollMs, followup: config.followup } })

  const log = entry => {
    try {
      mkdirSync(dir, { recursive: true })
      const line = JSON.stringify(entry) + '\n'
      const size = statSync(logPath, { throwIfNoEntry: false })?.size ?? 0
      if (size > 0 && size + Buffer.byteLength(line) > DISPATCH_LOG_LIMIT) {
        try {
          if (existsSync(`${logPath}.1`)) renameSync(`${logPath}.1`, `${logPath}.2`)
          renameSync(logPath, `${logPath}.1`)
          rotationFailed = false
        } catch {
          if (!rotationFailed) rt.warn?.('ds-bot: could not rotate the Plane dispatcher decision log')
          rotationFailed = true
        }
      }
      appendFileSync(logPath, line, { mode: 0o600 })
      logFailed = false
    } catch {
      if (!logFailed) rt.warn?.('ds-bot: could not write the Plane dispatcher decision log')
      logFailed = true
    }
  }
  const saveStatus = () => {
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(statusPath, JSON.stringify(status, null, 2))
    } catch {}
  }
  const saveNudges = () => {
    try { writeFileSync(nudgesPath, JSON.stringify(lastNudge)) } catch {}
  }
  const recordCardNudge = (key, updatedAt) => {
    const prev = readNudgeRecord(lastNudge[key])
    const sameCardUpdate = Boolean(updatedAt && prev.updatedAt && prev.updatedAt === updatedAt)
    lastNudge[key] = { at: Date.now(), updatedAt: typeof updatedAt === 'string' ? updatedAt : null, count: sameCardUpdate ? prev.count + 1 : 1 }
  }

  async function plane(project, path, stage, token, signal) {
    const failure = (message, status) => Object.assign(new Error(message), { planeStage: stage, planeStatus: status })
    let res
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        res = await fetch(project.baseUrl + path, { headers: { 'X-API-Key': token, Accept: 'application/json' }, signal, redirect: 'error' })
        break
      } catch (error) {
        if (attempt === 0 && !signal?.aborted && isTransientRetryError(error)) {
          await waitRetry(250, signal)
          if (!signal?.aborted) continue
        }
        throw failure(fetchFailureMessage(error))
      }
    }
    if (!res.ok) throw failure(Number.isInteger(res.status) ? `Plane HTTP ${res.status}` : 'Plane HTTP error', res.status)
    try { return await res.json() } catch (error) {
      if (signal?.aborted || FETCH_ERROR_NAMES.has(error?.name)) throw failure(fetchFailureMessage(error))
      throw failure('invalid Plane response JSON')
    }
  }

  async function readPages(project, path, stage, token, signal) {
    const failure = message => Object.assign(new Error(message), { planeStage: stage })
    const results = new Map()
    const cursors = new Set()
    let cursor
    for (let page = 1; page <= MAX_PLANE_PAGES; page++) {
      const out = await plane(project, `${path}?per_page=100${cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`}`, stage, token, signal)
      if (!Array.isArray(out?.results)) throw failure(`invalid Plane ${stage.slice(6)} response`)
      for (const row of out.results) {
        if (typeof row?.id !== 'string' || row.id === '') throw failure(`invalid Plane ${stage.slice(6)} record`)
        const owner = row.project_id ?? row.project
        if (owner != null && referenceId(owner) !== project.projectId) throw failure('Plane returned a record outside the bound project')
        results.set(row.id, row)
      }
      if (!out.next_page_results) return { items: [...results.values()], pages: page, truncated: false }
      if (page === MAX_PLANE_PAGES) return { items: [...results.values()], pages: page, truncated: true }
      cursor = out.next_cursor
      if (typeof cursor !== 'string' || cursor === '' || cursors.has(cursor)) throw failure('invalid Plane pagination cursor')
      cursors.add(cursor)
    }
  }

  async function refreshPlane(project, token, issueRoute = project.legacy ? 'issues' : 'work-items') {
    const path = `/api/v1/workspaces/${encodeURIComponent(project.workspace)}/projects/${encodeURIComponent(project.projectId)}`
    const signal = AbortSignal.timeout(REFRESH_PLANE_TIMEOUT_MS)
    const statePage = await readPages(project, `${path}/states/`, 'plane-states', token, signal)
    let issuePage
    try {
      issuePage = await readPages(project, `${path}/${issueRoute}/`, 'plane-issues', token, signal)
    } catch (error) {
      if (error?.planeStatus !== 404 && error?.planeStatus !== 405) throw error
      issueRoute = issueRoute === 'issues' ? 'work-items' : 'issues'
      issuePage = await readPages(project, `${path}/${issueRoute}/`, 'plane-issues', token, signal)
    }
    let labelPage = { items: [], pages: 0, truncated: false }
    try {
      labelPage = await readPages(project, `${path}/labels/`, 'plane-labels', token, AbortSignal.timeout(20_000))
    } catch { /* Labels are optional: without them the role comes from the owner clause only. */ }
    return {
      ...issuePage,
      issueRoute,
      states: Object.fromEntries(statePage.items.map(state => [state.id, state])),
      statePages: statePage.pages,
      labels: Object.fromEntries(labelPage.items.map(label => [label.id, label.name])),
      labelPages: labelPage.pages,
      truncated: statePage.truncated || issuePage.truncated,
      fetchedAt: Date.now(),
    }
  }

  function currentConfig() {
    const managed = rt.planeSettings?.runtimeConfig?.()
    const raw = managed ?? loadConfig(configPath)
    const selected = { ...DEFAULTS, ...Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined)) }
    const projects = new Map()
    const bindings = Array.isArray(selected.projects) ? selected.projects : [{ ...selected, legacy: true }]
    for (const binding of bindings) {
      const project = projectConfig(binding, selected)
      if (project && binding.enabled !== false) projects.set(project.projectKey, project)
    }
    return { ...selected, projects: [...projects.values()] }
  }

  function mayDispatch(project, tokenHash) {
    if (stopped || rt.readOnly?.() !== undefined) return false
    try {
      const active = currentConfig()
      const binding = active.projects.find(candidate => candidate.projectKey === project.projectKey)
      return active.enabled === true && active.mode === 'live' && JSON.stringify(binding) === JSON.stringify(project)
        && credentialHash(rt.secretValue?.(project.tokenName)) === tokenHash
    } catch { return false }
  }

  function followupDestination(project) {
    const rooms = rt.state?.rooms ?? {}
    let room = project.followup.roomId ? rooms[project.followup.roomId]
      : project.followup.roomName ? Object.values(rooms).find(r => r?.name === project.followup.roomName) : undefined
    if (!room && !project.followup.roomId && !project.followup.roomName && typeof rt.planeRoomProjectId === 'function') {
      const bound = Object.values(rooms).filter(r => r?.id && rt.planeRoomProjectId(r.id) === project.projectId)
      if (bound.length === 1) room = bound[0]
    }
    let sender = project.followup.sender ? rt.findBot?.(project.followup.sender) : undefined
    if (!sender && !project.followup.sender && room) {
      const candidateId = typeof room.admin === 'string' && (!Array.isArray(room.members) || room.members.includes(room.admin))
        ? room.admin
        : (rt.state?.mainBotIds ?? []).find(id => !Array.isArray(room.members) || room.members.includes(id))
      if (candidateId) sender = rt.botOf?.(candidateId) ?? { id: candidateId }
    }
    const blocked = !room ? 'room-not-found' : !sender?.id ? 'sender-not-found'
      : Array.isArray(room.members) && !room.members.includes(sender.id) ? 'sender-not-in-room'
        : typeof rt.postToRoom !== 'function' ? 'post-unavailable' : null
    return { room, sender, blocked }
  }

  function followupSenderFor(project, destination, targetBotId) {
    const base = destination?.sender
    if (!project.followup?.sender && destination?.room && base?.id === targetBotId) {
      const candidates = [...(rt.state?.mainBotIds ?? []), destination.room.admin]
      for (const id of candidates) {
        if (typeof id !== 'string' || id === targetBotId) continue
        if (Array.isArray(destination.room.members) && !destination.room.members.includes(id)) continue
        return rt.botOf?.(id) ?? { id }
      }
    }
    return base
  }

  function followupOwnerBlock(room, sender, botId) {
    if (Array.isArray(room.members) && !room.members.includes(botId)) return 'owner-not-in-room'
    if (sender.id === botId) return 'sender-is-owner'
  }

  function roomBusyForDispatcher(room, onBlocked) {
    const reviewPending = typeof rt.hasPendingRoomReview === 'function'
      ? rt.hasPendingRoomReview(room.id) === true
      : room?.scheduledPlaneReview?.phase === 'pending'
    if (reviewPending) {
      onBlocked?.('scheduled-review-pending')
      return true
    }
    return Boolean(rt.roomBusyForPatrol?.(room, undefined, undefined, onBlocked))
  }

  async function nudge(project, followups, outcomes, projectStatus, tokenHash) {
    if (followups.length === 0) return []
    const { room, sender, blocked } = followupDestination(project)
    if (blocked) {
      outcomes.push(...followups.map(f => ({ id: f.id, outcome: blocked })))
      return []
    }
    const sent = []
    for (const f of followups) {
      if (!mayDispatch(project, tokenHash)) { outcomes.push({ id: f.id, outcome: 'binding-changed' }); continue }
      const selected = rt.planeRoomProjectId?.(room.id)
      if (selected != null && selected !== project.projectId) { outcomes.push({ id: f.id, outcome: 'session-project-mismatch' }); continue }
      const cardSender = followupSenderFor(project, { room, sender }, f.botId)
      const ownerBlock = followupOwnerBlock(room, cardSender, f.botId)
      if (ownerBlock) { outcomes.push({ id: f.id, outcome: ownerBlock }); continue }
      let busyReason
      if (roomBusyForDispatcher(room, reason => { busyReason = reason })) {
        outcomes.push({ id: f.id, outcome: 'room-busy', busyReason })
        continue
      }
      const text = `@${inlineUntrusted(f.target, 80)} 请为 ${inlineUntrusted(f.id, 80)} 回一行进展（下一步或阻塞）。不要重开工作或更改任务状态。`
      const key = `${project.projectKey}:${f.id}`
      const route = roomInvite([f.botId], { reason: 'plane_followup' })
      const attempt = { id: f.id, route: route.kind, botId: f.botId }
      try {
        const receipt = await rt.postToRoom(room, cardSender, text, { route })
        recordCardNudge(key, f.updatedAt)
        const seq = Number.isSafeInteger(receipt?.seq) ? receipt.seq : undefined
        const outcome = receipt?.duplicate ? 'duplicate' : seq !== undefined ? 'posted' : 'post-unconfirmed'
        if (outcome === 'posted') sent.push(f.id)
        outcomes.push({ ...attempt, outcome, ...(seq !== undefined ? { seq } : {}) })
      } catch (error) {
        projectStatus.lastError = 'nudge post failed'
        projectStatus.lastErrorStage = 'nudge'
        projectStatus.lastErrorAt = new Date().toISOString()
        if (error?.delivered === true) recordCardNudge(key, f.updatedAt)
        outcomes.push({ ...attempt, outcome: error?.delivered === true ? 'post-accepted-state-error' : 'post-failed' })
      }
    }
    if (outcomes.some(result => result.outcome !== 'post-failed')) saveNudges()
    return sent
  }

  async function stalledBlockerNotice(project, blockers, tokenHash) {
    if (blockers.length === 0 || !project.followup?.enabled) return undefined
    const key = `${project.projectKey}:stalled-blockers`
    if (Date.now() - readNudgeRecord(lastNudge[key]).at < STALLED_BLOCKER_COOLDOWN_MS) return { outcome: 'cooldown' }
    const destination = followupDestination(project)
    if (destination.blocked) return { outcome: destination.blocked }
    if (!mayDispatch(project, tokenHash)) return { outcome: 'binding-changed' }
    const { room } = destination
    const selected = rt.planeRoomProjectId?.(room.id)
    if (selected != null && selected !== project.projectId) return { outcome: 'session-project-mismatch' }
    let busyReason
    if (roomBusyForDispatcher(room, reason => { busyReason = reason })) return { outcome: 'room-busy', busyReason }
    const targetId = typeof room.admin === 'string' && (!Array.isArray(room.members) || room.members.includes(room.admin))
      ? room.admin
      : undefined
    const noticeSender = targetId ? followupSenderFor(project, destination, targetId) : destination.sender
    const targetBot = targetId ? rt.botOf?.(targetId) : undefined
    const canInvite = Boolean(targetId && noticeSender?.id && noticeSender.id !== targetId)
    const mention = canInvite ? `@${inlineUntrusted(targetBot?.name ?? '项目经理', 80)} ` : ''
    const summary = blockers
      .map(b => `${inlineUntrusted(b.id, 40)}（阻塞${b.blockedCount}项｜${b.statusLabel}｜${inlineUntrusted(b.target, 40)}）`)
      .join('；')
    const text = `${mention}【Plane 上游阻塞收口】当前无可派发就绪卡，以下上游卡已阻塞下游任务，请推动下一步（独立复核/回登改态关单/或整理待用户决断项）：${summary}`
    const options = canInvite ? { route: roomInvite([targetId], { reason: 'plane_blocker_escalation' }) } : { quiet: true }
    try {
      const receipt = await rt.postToRoom(room, noticeSender, text, options)
      lastNudge[key] = Date.now()
      saveNudges()
      return { outcome: receipt?.duplicate ? 'duplicate' : 'posted', count: blockers.length }
    } catch (error) {
      if (error?.delivered === true) { lastNudge[key] = Date.now(); saveNudges() }
      return { outcome: error?.delivered === true ? 'post-accepted-state-error' : 'post-failed' }
    }
  }

  // Work items without a mapped role owner break dispatch, so ask the user (once per cooldown) to fix them
  // in Plane. The notice is quiet: it never wakes a Bot and never edits Plane.
  async function roleGapNotice(project, violations, tokenHash) {
    if (violations.length === 0 || !project.followup?.enabled) return undefined
    const key = `${project.projectKey}:role-gap`
    const cooldown = (project.followup.cooldownMinutes ?? 120) * 60_000
    if (Date.now() - readNudgeRecord(lastNudge[key]).at < cooldown) return { outcome: 'cooldown' }
    const { room, sender, blocked } = followupDestination(project)
    if (blocked) return { outcome: blocked }
    if (!mayDispatch(project, tokenHash)) return { outcome: 'binding-changed' }
    const selected = rt.planeRoomProjectId?.(room.id)
    if (selected != null && selected !== project.projectId) return { outcome: 'session-project-mismatch' }
    let busyReason
    if (roomBusyForDispatcher(room, reason => { busyReason = reason })) return { outcome: 'room-busy', busyReason }
    const ids = violations.slice(0, 20).map(v => inlineUntrusted(v.id, 40)).join('、')
    const more = violations.length > 20 ? ` 等 ${violations.length} 项` : ''
    const text = `【Plane 角色缺失】以下工作项没有可用的负责人角色（含父卡）：${ids}${more}。每个工作项都必须指定负责角色：在描述中写「负责人：<角色>」，或加标签「角色：<角色>」，或归入对应角色模块；父卡同样需要。补齐前这些卡不会被派发。`
    try {
      const receipt = await rt.postToRoom(room, sender, text, { quiet: true })
      lastNudge[key] = Date.now()
      saveNudges()
      return { outcome: receipt?.duplicate ? 'duplicate' : 'posted', count: violations.length }
    } catch (error) {
      if (error?.delivered === true) { lastNudge[key] = Date.now(); saveNudges() }
      return { outcome: error?.delivered === true ? 'post-accepted-state-error' : 'post-failed' }
    }
  }

  function tick() {
    if (inFlight === null) inFlight = runTick().finally(() => { inFlight = null })
    return inFlight
  }

  async function pollProject(project, interval) {
    let state = projectStates.get(project.projectKey)
    if (state === undefined) {
      state = { cache: { items: [], states: {}, labels: {}, fetchedAt: 0, pages: 0, statePages: 0, labelPages: 0, truncated: false }, lastPollAt: 0, tokenHash: null, lastError: null, lastErrorStage: null, lastErrorAt: null }
      projectStates.set(project.projectKey, state)
    }
    let source = 'cache'
    let token
    try { token = rt.secretValue?.(project.tokenName) } catch { /* Credential unavailable, including a locked vault. */ }
    const tokenHash = credentialHash(token)
    if (state.tokenHash !== tokenHash) {
      state.lastPollAt = 0
      state.lastModulePollAt = 0
      state.moduleRetryAt = 0
      state.moduleRoles = undefined
      state.memberRoles = undefined
      state.memberRosterEpoch = {}
      state.lastMemberPollAt = 0
      state.memberRetryAt = 0
      state.memberRolesError = undefined
      state.relationRetryAt = undefined
      state.relationsClient = undefined
    }
    state.tokenHash = tokenHash
    if (tokenHash === null) {
      state.lastError = 'missing Plane credential'
      state.lastErrorStage = 'plane-credential'
      state.lastErrorAt = status.lastTickAt
    } else if (!(state.relationRetryAt > Date.now()) && Date.now() - state.lastPollAt >= interval) {
      source = 'poll'
      state.lastPollAt = Date.now()
      try {
        state.cache = await refreshPlane(project, token, state.cache.issueRoute)
        state.lastError = null
        state.lastErrorStage = null
      } catch (error) {
        state.lastError = error?.planeStage ? error.message : 'dispatcher stage failed'
        state.lastErrorStage = error?.planeStage ?? 'plane-refresh'
        state.lastErrorAt = status.lastTickAt
      }
    }
    return { state, source }
  }

  function relationsClientOf(project, state) {
    if (state.relationsClient?.tokenName !== project.tokenName) {
      const client = createPlaneBoardClient({ ...project, getToken: () => {
        const token = rt.secretValue?.(project.tokenName)
        return credentialHash(token) === state.tokenHash ? token : undefined
      } })
      state.relationsClient = { tokenName: project.tokenName, client }
    }
    return state.relationsClient.client
  }

  // Runs in the background: reading every module's members takes about a minute on a large project,
  // far longer than a dispatcher tick. The tick only reads the last successful `state.moduleRoles`.
  function startModuleRolesRefresh(project, state) {
    if (state.moduleRefresh) return
    const tokenHash = state.tokenHash
    state.moduleRefresh = (async () => {
      try {
        const client = relationsClientOf(project, state)
        const signal = AbortSignal.timeout(MODULE_REFRESH_MS)
        const modules = await client.listModules({}, { signal })
        const next = {}
        for (const mod of modules) {
          const role = roleFromModuleName(mod?.name)
          if (!role || !mod?.id) continue
          const items = await client.listModuleWorkItems(mod.id, { signal })
          for (const row of items) {
            const id = referenceId(row?.issue_id ?? row?.issue ?? row?.work_item_id ?? row?.work_item ?? row?.id)
            if (id && !Object.hasOwn(next, id)) next[id] = role
          }
        }
        if (state.tokenHash !== tokenHash) return
        state.moduleRoles = next
        state.lastModulePollAt = Date.now()
        state.moduleRolesError = null
      } catch (error) {
        state.moduleRetryAt = Date.now() + (error?.code === 'rate-limited'
          ? Math.max(MODULE_RETRY_MS, (Number.isFinite(error.retryAfter) ? error.retryAfter : 0) * 1000) : MODULE_RETRY_MS)
        state.moduleRolesError = String(error?.code ?? error?.name ?? 'error').slice(0, 60)
      } finally {
        state.moduleRefresh = undefined
      }
    })()
  }

  // Project membership is a different read from module/work-item membership. In particular,
  // a deployment without modules can still route by a current, explicitly assigned user.
  function startMemberRolesRefresh(project, state) {
    if (state.memberRefresh) return
    const tokenHash = state.tokenHash
    const epoch = state.memberRosterEpoch
    const isCurrent = () => {
      try {
        return !stopped && projectStates.get(project.projectKey) === state && state.memberRosterEpoch === epoch
          && state.tokenHash === tokenHash && credentialHash(rt.secretValue?.(project.tokenName)) === tokenHash
      } catch {
        return false
      }
    }
    state.memberRefresh = Promise.resolve().then(async () => {
      try {
        const token = rt.secretValue?.(project.tokenName)
        if (credentialHash(token) !== tokenHash) return
        const path = `/api/v1/workspaces/${encodeURIComponent(project.workspace)}/projects/${encodeURIComponent(project.projectId)}/project-members/`
        const roster = await plane(project, path, 'plane-members', token, AbortSignal.timeout(8_000))
        const rows = Array.isArray(roster) ? roster : roster?.next_page_results === true ? undefined : roster?.results
        if (!Array.isArray(rows)) throw new Error('member-roster-format')
        const roles = Object.create(null)
        for (const row of rows) {
          const id = referenceId(row?.member_id ?? row?.member ?? row)
          if (typeof id !== 'string' || !id) throw new Error('member-roster-format')
          const role = roleFromMemberRecord(row)
          if (Object.hasOwn(roles, id) && roles[id] !== role) throw new Error('member-roster-format')
          roles[id] = role
        }
        if (!isCurrent()) return
        state.memberRoles = Object.fromEntries(Object.entries(roles).filter(([, role]) => role))
        state.lastMemberPollAt = Date.now()
        state.memberRolesError = undefined
      } catch {
        if (!isCurrent()) return
        state.memberRoles = undefined
        state.lastMemberPollAt = 0
        state.memberRetryAt = Date.now() + MODULE_RETRY_MS
        state.memberRolesError = 'unavailable'
      } finally {
        state.memberRefresh = undefined
      }
    })
  }

  function startDependencyScan(project, state) {
    if (project.legacy) return undefined
    const client = relationsClientOf(project, state)
    const itemById = new Map(state.cache.items.map(item => [item.id, item]))
    const scanDeadline = Date.now() + DEPENDENCY_SCAN_MS
    const signal = AbortSignal.timeout(DEPENDENCY_SCAN_MS)
    let checks = 0
    let deferred
    return {
      startId: state.relationNextId,
      identifier: id => itemById.get(id)?.identifier ?? id,
      async check(card) {
        const now = Date.now()
        if (state.relationRetryAt > now) return { status: 'unavailable', reason: 'rate-limited', blockers: [],
          retryAfter: Math.ceil((state.relationRetryAt - now) / 1000) }
        if (checks >= MAX_DEPENDENCY_CHECKS || signal.aborted || scanDeadline - now < DEPENDENCY_MIN_REMAINING_MS) {
          deferred ??= card.item.id
          return { status: 'unavailable', reason: 'check-deferred', blockers: [] }
        }
        checks++
        const result = await checkPlaneReadiness(card.item.id, {
          projectId: project.projectId, itemById, stateGroupOf: item => stateGroup(state.cache.states, item),
          readBlockedBy: client.listWorkItemBlockers, signal,
        })
        if ((result.reason === 'cancelled' && signal.aborted) || result.reason === 'request-failed') deferred ??= card.item.id
        if (result.reason === 'rate-limited') {
          state.relationRetryAt = Date.now() + Math.max(1_000, (result.retryAfter ?? config.planePollMs / 1000) * 1000)
        }
        return result
      },
      finish() { state.relationNextId = deferred },
    }
  }

  async function runProject(project, { state, source }) {
    const cache = state.cache
    const trace = projectTrace(project)
    const projectStatus = {
      ...trace, lastPlaneOkAt: cache.fetchedAt > 0 ? new Date(cache.fetchedAt).toISOString() : null,
      lastError: state.lastError, lastErrorStage: state.lastErrorStage, lastErrorAt: state.lastErrorAt,
      open: 0, ready: 0, followups: 0, skipped: [],
    }
    status.projects.push(projectStatus)
    let stage = 'plan'
    const inventory = () => ({
      source,
      lastOkAt: projectStatus.lastPlaneOkAt,
      ageMs: cache.fetchedAt > 0 ? Date.now() - cache.fetchedAt : null,
      pages: cache.pages,
      statePages: cache.statePages,
      labelPages: cache.labelPages,
      issueRoute: cache.issueRoute,
      truncated: cache.truncated,
      fetched: cache.items.length,
    })
    const logProject = entry => {
      projectStatus.decision = entry.decision
      if (entry.decision !== 'live') {
        state.lastLoggedFingerprint = undefined
        state.sameFingerprintLogged = 0
        state.suppressedLogTicks = 0
      }
      log({ at: status.lastTickAt, mode: config.mode, project: trace, ...entry })
    }
    if (source === 'poll' && state.lastErrorStage) {
      logProject({ decision: 'error', plane: inventory(), stage: state.lastErrorStage, error: state.lastError })
      return
    }
    if (state.lastErrorStage || cache.fetchedAt === 0) {
      logProject({ decision: cache.fetchedAt === 0 ? 'waiting-for-plane' : 'plane-data-stale', plane: inventory(), stage: state.lastErrorStage, error: state.lastError })
      return
    }
    if (cache.truncated) {
      projectStatus.lastError = 'Plane pagination limit reached'
      projectStatus.lastErrorStage = 'plane-pagination'
      projectStatus.lastErrorAt = status.lastTickAt
      logProject({ decision: 'plane-data-incomplete', plane: inventory(), stage: projectStatus.lastErrorStage, error: projectStatus.lastError })
      return
    }
    if (source === 'poll' && config.mode === 'live') {
      const tokenHash = state.tokenHash
      const bound = () => state.tokenHash === tokenHash && mayDispatch(project, tokenHash)
      const current = () => state.cache === cache && bound()
      if (current()) void observeBlockerInventory({ baseUrl: project.baseUrl, workspace: project.workspace,
        projectId: project.projectId, items: cache.items, states: cache.states }, current, bound).catch(() => {
        rt.warn?.('ds-bot: Plane blocker review observation failed')
      })
    }
    try {
      if (!project.legacy && state.tokenHash !== null && !state.moduleRefresh
        && Date.now() >= (state.moduleRetryAt ?? 0) && Date.now() - (state.lastModulePollAt ?? 0) >= MODULE_POLL_MS) {
        startModuleRolesRefresh(project, state)
      }
      const memberRosterFresh = (state.lastMemberPollAt ?? 0) > 0 && Date.now() - state.lastMemberPollAt < MODULE_POLL_MS
      if (!project.legacy && state.tokenHash !== null && !state.memberRefresh && !memberRosterFresh
        && Date.now() >= (state.memberRetryAt ?? 0)) startMemberRolesRefresh(project, state)
      const memberRoles = memberRosterFresh ? state.memberRoles ?? {} : {}
      const { ready, skipped, active, excluded, terminal, roleViolations } = computeReady(cache.items, cache.states, project, todayUtc(),
        cache.labels, state.moduleRoles ?? {}, memberRoles)
      projectStatus.open = cache.items.length - terminal
      projectStatus.ready = ready.length
      projectStatus.skipped = skipped.slice(0, 20)
      projectStatus.roleViolations = roleViolations.length
      projectStatus.roleViolationCards = roleViolations.slice(0, 20).map(v => v.id)
      projectStatus.moduleRoles = Object.keys(state.moduleRoles ?? {}).length
      projectStatus.memberRoles = Object.keys(memberRoles).length
      if (state.memberRolesError) projectStatus.memberRolesError = state.memberRolesError
      if (state.moduleRolesError) projectStatus.moduleRolesError = state.moduleRolesError
      const busyView = typeof rt.workView === 'function' ? rt.workView() : {}
      const followups = []
      const followupChecks = []
      if (project.followup?.enabled) {
        const ignore = project.followup?.ignoreCards ?? []
        for (const a of active) {
          const check = { id: a.id, state: a.state }
          followupChecks.push(check)
          if (a.gate) { check.outcome = 'blocked'; check.reason = a.gate; continue }
          if (ignore.includes(a.id)) { check.outcome = 'ignored'; continue }
          if (!a.role) { check.outcome = 'no-role'; continue }
          const target = mapRoleTarget(a.role, project)
          if (!target) { check.outcome = 'role-unmapped'; continue }
          check.target = target
          const { bot, reason } = resolveTarget(project, { ...a, target })
          if (reason) { check.outcome = reason; continue }
          if (!bot?.id) { check.outcome = 'missing-bot'; continue }
          if (busyView[bot.id] !== undefined) {
            check.outcome = 'busy-bot'
            check.busy = busyDetails(busyView[bot.id])
            continue
          }
          const updated = Date.parse(a.updatedAt)
          if (!Number.isFinite(updated)) { check.outcome = 'invalid-updated-at'; continue }
          const age = Date.now() - updated
          check.idleMinutes = Math.floor(age / 60_000)
          if (age < project.followup.idleMinutes * 60_000) { check.outcome = 'below-idle-threshold'; continue }
          const prevNudge = readNudgeRecord(lastNudge[`${project.projectKey}:${a.id}`] ?? (project.legacy ? lastNudge[a.id] : undefined))
          const cooldownMs = effectiveFollowupCooldownMs(project.followup.cooldownMinutes, prevNudge, a.updatedAt)
          const cooldownLeft = cooldownMs - (Date.now() - prevNudge.at)
          if (cooldownLeft > 0) {
            check.outcome = 'cooldown'
            check.cooldownRemainingSeconds = Math.ceil(cooldownLeft / 1000)
            continue
          }
          check.outcome = 'candidate'
          followups.push({ id: a.id, target, minutes: check.idleMinutes, botId: bot.id, updatedAt: a.updatedAt })
        }
      }
      const destination = followups.length > 0 ? followupDestination(project) : undefined
      const unavailableOwners = new Map()
      const picked = followups.filter(card => {
        if (destination.blocked) return true
        const cardSender = followupSenderFor(project, destination, card.botId)
        const reason = followupOwnerBlock(destination.room, cardSender, card.botId)
        if (reason) unavailableOwners.set(card.id, reason)
        return reason === undefined
      }).slice(0, project.followup.maxPerTick)
      projectStatus.followups = picked.length
      const pickedIds = new Set(picked.map(card => card.id))
      for (const check of followupChecks) {
        if (check.outcome === 'candidate') {
          check.outcome = unavailableOwners.get(check.id) ?? (pickedIds.has(check.id) ? 'selected' : 'per-tick-limit')
        }
      }
      const decision = config.mode === 'shadow' ? 'observe-only' : config.mode === 'dry-run' ? 'plan-only' : 'live'
      const entry = {
        decision,
        plane: inventory(),
        open: projectStatus.open,
        dispatchDecision: ready.length === 0 ? 'no-eligible-cards' : decision,
        ready: ready.map(r => ({ id: r.id, role: r.role, target: r.target, score: r.score, ...(decision === 'live' ? {} : { outcome: decision }) })),
        dispatchPolicy: { maxPerMinute: config.maxDispatchPerMin },
        eligibility: { terminal, active: active.length, excluded },
        followupDecision: !project.followup?.enabled ? 'disabled' : picked.length === 0 ? 'no-selected-cards' : decision,
        followups: picked.map(({ id, target, minutes }) => ({ id, target, minutes })),
        followupPolicy: { enabled: project.followup?.enabled === true, idleMinutes: project.followup.idleMinutes, cooldownMinutes: project.followup.cooldownMinutes, maxPerTick: project.followup.maxPerTick },
        followupChecks,
        skipped,
      }
      state.blockerCounts ??= new Map()
      if (source === 'poll') {
        const openCardIds = new Set()
        for (const it of cache.items) {
          const g = stateGroup(cache.states, it)
          if (g !== 'completed' && g !== 'cancelled') openCardIds.add(it.id)
        }
        const eligibleDownstreamIds = new Set(ready.map(card => card.id))
        for (const [blockerId, blockedIds] of state.blockerCounts.entries()) {
          if (!openCardIds.has(blockerId)) {
            state.blockerCounts.delete(blockerId)
            continue
          }
          // Only count a downstream card still eligible in this fresh snapshot.
          for (const blockedId of blockedIds) {
            if (!eligibleDownstreamIds.has(blockedId)) blockedIds.delete(blockedId)
          }
          if (blockedIds.size === 0) state.blockerCounts.delete(blockerId)
        }
      }
      const clearBlockedCard = (blockedId, keepSet) => {
        for (const [bId, set] of state.blockerCounts.entries()) {
          if (keepSet?.has(bId)) continue
          set.delete(blockedId)
          if (set.size === 0) state.blockerCounts.delete(bId)
        }
      }
      const scan = startDependencyScan(project, state)
      const first = scan?.startId ? ready.findIndex(card => card.item.id === scan.startId) : 0
      const indexes = [...ready.keys()]
      const order = first > 0 ? indexes.slice(first).concat(indexes.slice(0, first)) : indexes
      const checkDependency = async (card, attempt) => {
        if (scan === undefined) return true
        const result = await scan.check(card)
        attempt.dependencies = result.status
        if (result.status === 'ready') {
          clearBlockedCard(card.id)
          return true
        }
        if (result.status === 'incomplete') {
          const blockerSet = new Set(result.blockers)
          clearBlockedCard(card.id, blockerSet)
          for (const blockerId of blockerSet) {
            let blockedByIt = state.blockerCounts.get(blockerId)
            if (blockedByIt === undefined) {
              blockedByIt = new Set()
              state.blockerCounts.set(blockerId, blockedByIt)
            }
            blockedByIt.add(card.id)
          }
        }
        const blockers = result.blockers.map(scan.identifier)
        if (result.status === 'incomplete') attempt.outcome = 'deps-pending'
        else if (result.status === 'out-of-project') attempt.outcome = 'external-dependency'
        else attempt.outcome = 'dependency-lookup-unavailable'
        if (result.reason !== undefined) attempt.reason = result.reason
        if (result.retryAfter !== undefined) attempt.retryAfterSeconds = result.retryAfter
        skipped.push({ id: card.id, reason: attempt.outcome, ...(result.reason === undefined ? {} : { detail: result.reason }),
          ...(blockers.length === 0 ? {} : { blockers }) })
        return false
      }
      const finishReadiness = () => {
        if (scan === undefined) return
        scan.finish()
        projectStatus.skipped = skipped.slice(0, 20)
        projectStatus.ready = entry.ready.filter(attempt => attempt.dependencies === 'ready').length
        if (entry.ready.length > 0 && entry.ready.every(attempt => ['incomplete', 'out-of-project'].includes(attempt.dependencies))) {
          entry.dispatchDecision = 'no-eligible-cards'
        }
      }
      if (config.mode !== 'live') {
        if (scan) for (const index of order) await checkDependency(ready[index], entry.ready[index])
        finishReadiness()
        logProject(config.mode === 'dry-run' ? { ...entry, planned: true } : entry)
        return
      }
      // live
      stage = 'dispatch'
      const now = Date.now()
      dispatches = dispatches.filter(t => now - t < 60_000)
      entry.dispatchPolicy.usedAtTickStart = dispatches.length
      const botWorksCache = new Map()
      for (const index of order) {
        const card = ready[index]
        const attempt = entry.ready[index]
        if (!mayDispatch(project, state.tokenHash)) { attempt.outcome = 'binding-changed'; continue }
        if (dispatches.length >= config.maxDispatchPerMin) {
          attempt.outcome = 'rate-limit'
          if (dispatches.length > 0) attempt.retryAfterSeconds = Math.ceil((dispatches[0] + 60_000 - now) / 1000)
          continue
        }
        const { bot, sessionId, reason } = resolveTarget(project, card)
        if (reason) { attempt.outcome = reason; continue }
        if (!bot?.id) { attempt.outcome = 'missing-bot'; continue }
        attempt.botId = bot.id
        const validCardId = typeof card.item.id === 'string' && card.item.id !== ''
        let identity = validCardId ? dispatchIdentity(project, card.item) : undefined
        let preAdmitted
        let preReadUnavailable = false
        if (identity) {
          try {
            const db = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
            const resolved = resolveDispatchIdentity(db, project, card, bot, identity, botWorksCache)
            identity = resolved.identity
            preAdmitted = resolved.admitted
          } catch { preReadUnavailable = true }
        }
        const busy = rt.workView?.()?.[bot.id]
        if (busy !== undefined) {
          attempt.outcome = 'busy-bot'
          attempt.busy = busyDetails(busy)
          if (preReadUnavailable) attempt.readback = 'unavailable'
          else if (preAdmitted) Object.assign(attempt, { outcome: 'already-admitted', ...preAdmitted })
          continue
        }
        if (!sessionId) { attempt.outcome = 'missing-session'; continue }
        if (!identity) { attempt.outcome = 'invalid-card-id'; continue }
        const { workId } = identity
        if (scan !== undefined) {
          if (preReadUnavailable) attempt.readback = 'unavailable'
          else if (preAdmitted) {
            Object.assign(attempt, { outcome: 'deduplicated', ...preAdmitted })
            continue
          }
          if (!await checkDependency(card, attempt)) continue
          if (!mayDispatch(project, state.tokenHash)) { attempt.outcome = 'binding-changed'; continue }
          const target = resolveTarget(project, card)
          if (target.reason || target.bot?.id !== bot.id || target.sessionId !== sessionId) { attempt.outcome = 'target-changed'; continue }
          const currentBusy = rt.workView?.()?.[bot.id]
          if (currentBusy !== undefined) { attempt.outcome = 'busy-bot'; attempt.busy = busyDetails(currentBusy); continue }
        }
        attempt.workId = workId
        let db
        try {
          db = rt.coordDb
          if (!db || db.readonly || db.isClosed()) { attempt.outcome = 'coordination-unavailable'; continue }
          const executionKind = rt.localAgentCapability?.(bot.id)?.executionKind ?? 'dsh'
          const workspaceDir = bot.workDir ?? rt.teamFolder?.()
          Object.assign(attempt, admitPlaneWork(db, { card, project, bot, identity, sessionId, executionKind, workspaceDir }))
        } catch (error) {
          attempt.outcome = 'admission-error'
          attempt.errorCode = dispatchErrorCode(error)
          continue
        }
        if (!attempt.readyEnqueued) continue
        dispatches.push(now)
        // This historical counter tracks durable admissions. Delivery is reported separately.
        status.dispatched++
        entry.dispatched = (entry.dispatched ?? 0) + 1
        if (typeof rt.kickScheduler !== 'function') { attempt.scheduler = 'unavailable'; continue }
        try {
          await rt.kickScheduler({ botId: bot.id, workId, throwOnError: true })
          attempt.scheduler = 'kick-requested'
        } catch (error) {
          attempt.scheduler = 'kick-error'
          attempt.schedulerErrorCode = dispatchErrorCode(error)
          if (error?.delivered === true) attempt.enqueuedBeforeKickError = true
        }
        try {
          const work = db.getWork(workId)
          if (work) attempt.afterKick = workProgress(work, attempt.inboxSeq)
        } catch {
          attempt.readback = 'unavailable'
        }
      }
      finishReadiness()
      stage = 'nudge'
      entry.nudgeAttempts = [...unavailableOwners].map(([id, outcome]) => ({ id, outcome }))
      const nudged = await nudge(project, picked, entry.nudgeAttempts, projectStatus, state.tokenHash)
      if (nudged.length > 0) entry.nudged = nudged
      const nudgeSubmitted = nudged.length > 0 || (entry.nudgeAttempts ?? []).some(a =>
        a.outcome === 'posted' || a.outcome === 'post-unconfirmed' || a.outcome === 'post-accepted-state-error'
      )
      if (project.followup?.enabled && !(entry.dispatched > 0) && !nudgeSubmitted && state.blockerCounts.size > 0) {
        const readyByCardId = new Map()
        for (let i = 0; i < ready.length; i++) {
          readyByCardId.set(ready[i].item.id, { card: ready[i], attempt: entry.ready[i] })
        }
        const activeByCardId = new Map()
        for (const a of active) {
          if (a.cardId) activeByCardId.set(a.cardId, a)
        }
        const stalledBlockers = []
        for (const [blockerId, blockedSet] of state.blockerCounts.entries()) {
          if (blockedSet.size === 0) continue
          const readyMatch = readyByCardId.get(blockerId)
          if (readyMatch?.attempt?.outcome === 'deduplicated' && readyMatch.attempt.workStatus === 'done') {
            stalledBlockers.push({
              id: readyMatch.card.id,
              blockedCount: blockedSet.size,
              statusLabel: '未改态(首轮已完成)',
              target: readyMatch.card.target,
            })
            continue
          }
          const activeMatch = activeByCardId.get(blockerId)
          if (activeMatch) {
            const updatedAtMs = Date.parse(activeMatch.updatedAt)
            if (Number.isFinite(updatedAtMs) && (Date.now() - updatedAtMs) >= STALLED_ACTIVE_BLOCKER_MIN_IDLE_MS) {
              const idleHours = Math.floor((Date.now() - updatedAtMs) / 3_600_000)
              stalledBlockers.push({
                id: activeMatch.id,
                blockedCount: blockedSet.size,
                statusLabel: `started(停滞${idleHours}h)`,
                target: (activeMatch.role ? mapRoleTarget(activeMatch.role, project) : undefined) ?? activeMatch.role ?? '未分配',
              })
            }
          }
        }
        if (stalledBlockers.length > 0) {
          stalledBlockers.sort((a, b) => (b.blockedCount - a.blockedCount) || a.id.localeCompare(b.id))
          entry.stalledBlockerNotice = await stalledBlockerNotice(project, stalledBlockers.slice(0, 8), state.tokenHash)
        }
      }
      entry.roleViolations = roleViolations.slice(0, 50)
      const moduleRolesReady = (state.lastModulePollAt ?? 0) > 0 || state.moduleRolesError != null
      const memberRolesReady = memberRosterFresh || state.memberRolesError != null
      if (roleViolations.length > 0 && (project.legacy || (moduleRolesReady && memberRolesReady))) {
        entry.roleGapNotice = await roleGapNotice(project, roleViolations, state.tokenHash)
      }
      const countBy = (rows, keyFn) => {
        const counts = new Map()
        for (const row of rows ?? []) {
          const k = keyFn(row)
          counts.set(k, (counts.get(k) ?? 0) + 1)
        }
        return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]))
      }
      const fingerprint = JSON.stringify({
        open: entry.open,
        roleViolations: roleViolations.length,
        dispatchDecision: entry.dispatchDecision,
        followupDecision: entry.followupDecision,
        lastError: projectStatus.lastError,
        lastErrorStage: projectStatus.lastErrorStage,
        ready: countBy(entry.ready, r => `${r.outcome ?? ''}|${r.reason ?? ''}`),
        skipped: countBy(entry.skipped, s => `${s.reason ?? ''}|${s.detail ?? ''}`),
        followupChecks: (entry.followupChecks ?? []).map(c => `${c.id}|${c.outcome ?? ''}|${c.reason ?? ''}`).sort(),
        nudgeAttempts: countBy(entry.nudgeAttempts, a => `${a.id}|${a.outcome}`),
        roleGapNotice: entry.roleGapNotice?.outcome ?? null,
        stalledBlockerNotice: entry.stalledBlockerNotice?.outcome ?? null,
      })
      const nowMs = Date.now()
      const PASSIVE_NUDGE_OUTCOMES = new Set(['sender-is-owner', 'owner-not-in-room', 'room-busy'])
      const hasActionableNudgeAttempt = (entry.nudgeAttempts ?? []).some(a => !PASSIVE_NUDGE_OUTCOMES.has(a.outcome))
      const hasActionableRoleGapNotice = entry.roleGapNotice != null && !['cooldown', 'room-busy'].includes(entry.roleGapNotice.outcome)
      const hasActionableStalledBlockerNotice = entry.stalledBlockerNotice != null && !['cooldown', 'room-busy'].includes(entry.stalledBlockerNotice.outcome)
      const isNoOpLive = config.mode === 'live' && entry.decision === 'live'
        && !(entry.dispatched > 0) && !(entry.nudged?.length > 0)
        && !hasActionableNudgeAttempt && !hasActionableRoleGapNotice && !hasActionableStalledBlockerNotice
      if (isNoOpLive && state.lastLoggedFingerprint === fingerprint && (state.sameFingerprintLogged ?? 0) >= 2 && (nowMs - (state.lastLoggedAt ?? 0)) < DISPATCH_LOG_HEARTBEAT_MS) {
        state.suppressedLogTicks = (state.suppressedLogTicks ?? 0) + 1
        projectStatus.decision = entry.decision
      } else {
        if ((state.suppressedLogTicks ?? 0) > 0) entry.suppressedTicks = state.suppressedLogTicks
        const same = isNoOpLive && state.lastLoggedFingerprint === fingerprint
        state.suppressedLogTicks = 0
        state.lastLoggedFingerprint = isNoOpLive ? fingerprint : undefined
        state.sameFingerprintLogged = isNoOpLive ? (same ? Math.min(2, (state.sameFingerprintLogged ?? 0) + 1) : 1) : 0
        state.lastLoggedAt = nowMs
        logProject(entry)
      }
    } catch (error) {
      projectStatus.lastErrorStage = error?.planeStage ?? stage
      projectStatus.lastError = error?.planeStage ? error.message : 'dispatcher stage failed'
      projectStatus.lastErrorAt = status.lastTickAt
      logProject({ decision: 'error', stage: projectStatus.lastErrorStage, error: projectStatus.lastError, plane: inventory() })
    }
  }

  function resolveTarget(project, card) {
    if (typeof rt.resolvePlaneDispatchTarget === 'function') return rt.resolvePlaneDispatchTarget(project, card) ?? { reason: 'missing-session' }
    const bot = rt.findBot?.(card.target)
    return { bot, sessionId: bot?.id ? rt.chatOf?.(bot.id) : undefined }
  }

  async function runTick() {
    if (stopped || rt.readOnly?.() !== undefined) return
    status.lastTickAt = new Date().toISOString()
    let selected
    try { selected = currentConfig() } catch {
      status.lastError = 'invalid dispatcher configuration'
      status.lastErrorStage = 'config'
      status.lastErrorAt = status.lastTickAt
      saveStatus()
      return
    }
    config = selected
    status.enabled = config.enabled === true
    status.mode = MODES.has(config.mode) ? config.mode : 'invalid'
    status.lastPlaneOkAt = null
    status.projects = []
    status.open = 0
    status.ready = 0
    status.followups = 0
    status.skipped = []
    status.lastError = null
    status.lastErrorStage = null
    const activeKeys = new Set(config.projects.map(project => project.projectKey))
    for (const key of projectStates.keys()) if (!activeKeys.has(key)) projectStates.delete(key)
    const decision = status.mode === 'invalid' ? 'invalid-mode' : !status.enabled ? 'disabled' : config.projects.length === 0 ? 'waiting-for-bindings' : undefined
    if (decision !== undefined) {
      if (status.mode === 'invalid') {
        status.lastError = 'invalid dispatcher mode'
        status.lastErrorStage = 'config'
        status.lastErrorAt = status.lastTickAt
      }
      if (decision !== idleDecision) log({ at: status.lastTickAt, mode: status.mode, decision, stage: status.lastErrorStage, error: status.lastError })
      idleDecision = decision
      saveStatus()
      return
    }
    idleDecision = undefined
    const snapshots = await Promise.all(config.projects.map(project => pollProject(project, config.planePollMs)))
    if (stopped || rt.readOnly?.() !== undefined) return
    for (const [index, project] of config.projects.entries()) await runProject(project, snapshots[index])
    for (const project of status.projects) {
      status.open += project.open
      status.ready += project.ready
      status.followups += project.followups
      status.skipped.push(...project.skipped.map(row => ({ ...row, projectId: project.projectId })))
      if (project.lastPlaneOkAt > (status.lastPlaneOkAt ?? '')) status.lastPlaneOkAt = project.lastPlaneOkAt
      if (project.lastError && status.lastError === null) {
        status.lastError = project.lastError
        status.lastErrorStage = project.lastErrorStage
        status.lastErrorAt = project.lastErrorAt
      }
    }
    status.skipped = status.skipped.slice(0, 20)
    saveStatus()
  }

  const stop = () => { stopped = true; if (timer) clearInterval(timer); timer = null }
  timer = setInterval(() => void tick(), config.tickMs)
  timer.unref?.()
  rt.onHomeDrain?.(stop)
  rt.planeDispatcherTick = () => tick()
  setTimeout(() => void tick(), 1_000).unref?.()
}

export function loadConfig(configPath) {
  let raw = {}
  try { if (existsSync(configPath)) raw = JSON.parse(readFileSync(configPath, 'utf8')) } catch {}
  return {
    ...DEFAULTS,
    ...raw,
    roles: { ...DEFAULTS.roles, ...raw.roles },
    gates: { ...DEFAULTS.gates, ...raw.gates },
    followup: { ...DEFAULTS.followup, ...raw.followup },
  }
}
