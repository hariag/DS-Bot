// Plane source adapter: turns dispatchable Plane work items into coordination works
// and lets the existing durable scheduler deliver them to idle Bots.
//
// Modes: shadow (observe), dry-run (plan), live (queue work and post follow-ups).
import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fenceQuotedText, inlineUntrusted } from '../shared/quoted-text-fence.js'
import { maskSecrets } from '../shared/secret-mask.js'

export const DEFAULTS = Object.freeze({
  enabled: false,
  mode: 'shadow',
  tickMs: 10_000,
  planePollMs: 30_000,
  baseUrl: 'https://ops.fanttec.com',
  workspace: 'fanttec',
  projectId: 'd3478691-78fe-4943-98e8-aedcf5425b44',
  projectIdentifier: 'VOINSIGHT',
  tokenName: 'PLANE_API_TOKEN',
  maxDispatchPerMin: 3,
  busySkipTtlMs: 5 * 60_000,
  roles: {},
  gates: { skipText: ['需用户', '授权', '决策', 'release'], blockedCards: ['VOINSIGHT-43', 'VOINSIGHT-58'] },
  followup: {
    enabled: true,
    idleMinutes: 10,
    cooldownMinutes: 120,
    roomName: 'VoiceInsight 项目组',
    sender: '项目经理',
    maxPerTick: 2,
  },
})

const TERMINAL = new Set(['d86a865e-12e4-4528-b91c-c42c176872c4', 'da027204-9bfc-40d3-ad28-bfb00fdb12cf'])
const MODES = new Set(['shadow', 'dry-run', 'live'])
const PRIORITY_WEIGHT = { urgent: 400, high: 300, medium: 200, low: 100, none: 0 }

export function parseRole(html) {
  const text = String(html ?? '').replace(/<[^>]+>/g, ' ')
  const m = /负责人\s*[：:]\s*([^，,；;、。<\n]+)/.exec(text)
  if (!m) return ''
  let role = m[1].trim().split(/依赖|\s{2,}/)[0].trim()
  for (const sep of ['/', '（', '(']) role = role.split(sep)[0].trim()
  return role
}

// Dependencies are written in card descriptions as "依赖 35、41" or "依赖 VOINSIGHT-35".
// Only the clause after 依赖 is parsed; unknown numbers are ignored.
export function dependencyRefs(html) {
  const text = String(html ?? '').replace(/<[^>]+>/g, ' ')
  const m = /依赖\s*[：:]?\s*([^\n。；;]+)/.exec(text)
  if (!m) return []
  const refs = new Set()
  for (const hit of m[1].matchAll(/VOINSIGHT-(\d+)/gi)) refs.add(Number(hit[1]))
  for (const hit of m[1].matchAll(/(?<![\dA-Za-z])(\d{1,4})(?![\dA-Za-z])/g)) refs.add(Number(hit[1]))
  return [...refs]
}

export function gateReason(item, config, ref = item.identifier) {
  const text = String(item.description_html ?? '').replace(/<[^>]+>/g, ' ')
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
export function computeReady(items, states, config, today = new Date()) {
  const parentIds = new Set(items.map(i => i.parent).filter(Boolean))
  const bySeq = new Map()
  for (const item of items) {
    if (item.sequence_id != null) bySeq.set(Number(item.sequence_id), item)
  }
  const skipped = []
  const ready = []
  const active = []
  const excluded = []
  let terminal = 0
  for (const item of items) {
    const state = states[item.state]
    const group = String(state?.group ?? '').toLowerCase()
    const id = item.identifier ?? (item.sequence_id != null ? (config.projectIdentifier ?? 'VOINSIGHT') + '-' + item.sequence_id : String(item.id).slice(0, 8))
    if (group === 'completed' || group === 'cancelled' || TERMINAL.has(item.state)) { terminal++; continue }
    if (item.id && parentIds.has(item.id)) { excluded.push({ id, reason: 'parent-card' }); continue }
    if (group !== 'backlog' && group !== 'unstarted') {
      if (group === 'started' || group === 'in_review') {
        active.push({ id, role: parseRole(item.description_html), state: group, updatedAt: item.updated_at, name: item.name, sequence: item.sequence_id, gate: gateReason(item, config, id) })
      } else {
        excluded.push({ id, reason: state ? 'ineligible-state-group' : 'state-not-found' })
      }
      continue
    }
    const role = parseRole(item.description_html)
    if (!role) { skipped.push({ id, reason: 'no-role' }); continue }
    const target = config.roles?.[role]
    if (!target) { skipped.push({ id, reason: 'role-unmapped:' + role }); continue }
    const gate = gateReason(item, config) || ((config.gates?.blockedCards ?? []).includes(id) ? 'blocked:list' : '')
    if (gate) { skipped.push({ id, reason: gate }); continue }
    const deps = dependencyRefs(item.description_html)
    const pending = deps.filter(dep => {
      const other = bySeq.get(dep)
      if (other === undefined) return false
      const otherGroup = String(states[other.state]?.group ?? '').toLowerCase()
      return otherGroup !== 'completed'
    })
    if (pending.length > 0) {
      const refs = pending.map(d => bySeq.get(d)?.identifier ?? `${config.projectIdentifier ?? 'VOINSIGHT'}-${d}`)
      skipped.push({ id, reason: 'deps-pending:' + refs.join(',') })
      continue
    }
    ready.push({ item, id, role, target, score: score(item, today) })
  }
  ready.sort((a, b) => b.score - a.score)
  return { ready, skipped, active, excluded, terminal }
}

function todayUtc() {
  const now = new Date()
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
}

function planeWorkText(card, revision, title) {
  const item = card.item
  const plainDescription = String(item.description_stripped ?? '').trim()
    || String(item.description_html ?? '').replace(/<br\s*\/?>|<\/(?:p|li|h[1-6])>/gi, '\n').replace(/<[^>]*>/g, '').replace(/&nbsp;/gi, ' ').trim()
  const description = maskSecrets(plainDescription)
  const details = [title, `Revision ${revision}`]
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

function admitPlaneWork(db, { card, bot, workId, revision, sessionId, executionKind, workspaceDir }) {
  const item = card.item
  const apiIdempotencyKey = `plane:${item.id}:${revision}`
  const dedupKey = `${apiIdempotencyKey}:request`
  const title = `${inlineUntrusted(card.id, 80)} ${inlineUntrusted(maskSecrets(String(item.name ?? '')), 120)}`.trim()
  const privacyScoped = bot.private === true
  const plane = { cardId: item.id, identifier: card.id, revision, role: card.role }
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
      if (work.workId !== workId || work.apiIdempotencyKey !== apiIdempotencyKey || work.kind !== 'task'
        || work.botId !== bot.id || work.meta?.plane?.cardId !== item.id || work.meta.plane.revision !== revision) {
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
    }
    const text = planeWorkText(card, revision, title)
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

export function install(rt) {
  const dir = join(rt.home, 'plane-dispatcher')
  const configPath = join(dir, 'config.json')
  const logPath = join(dir, 'dispatcher.jsonl')
  const statusPath = join(dir, 'status.json')
  const nudgesPath = join(dir, 'nudges.json')
  let config = loadConfig(configPath)
  let configMtime = 0
  let lastNudge = {}
  try { if (existsSync(nudgesPath)) lastNudge = JSON.parse(readFileSync(nudgesPath, 'utf8')) } catch {}
  const status = { enabled: config.enabled, mode: MODES.has(config.mode) ? config.mode : 'invalid', lastTickAt: null, lastPlaneOkAt: null, lastError: null, lastErrorAt: null, lastErrorStage: null, open: 0, ready: 0, dispatched: 0, followups: 0, skipped: [] }
  let timer = null
  let inFlight = null
  let stopped = false
  let lastPollAt = 0
  let cache = { items: [], states: {}, fetchedAt: 0, pages: 0, truncated: false }
  let dispatches = []
  let logFailed = false

  rt.planeDispatcherStatus = () => ({ ...status, config: { enabled: config.enabled, mode: status.mode, tickMs: config.tickMs, planePollMs: config.planePollMs, followup: config.followup } })

  const log = entry => {
    try {
      mkdirSync(dir, { recursive: true })
      appendFileSync(logPath, JSON.stringify(entry) + '\n')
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
  if (!config.enabled) {
    if (existsSync(configPath)) {
      log({ at: new Date().toISOString(), decision: 'disabled' })
      saveStatus()
    }
    return
  }
  const saveNudges = () => {
    try { writeFileSync(nudgesPath, JSON.stringify(lastNudge)) } catch {}
  }

  async function plane(path, stage) {
    const failure = message => Object.assign(new Error(message), { planeStage: stage })
    const token = typeof rt.secretValue === 'function' ? rt.secretValue(config.tokenName) : undefined
    if (!token) throw failure('missing Plane credential')
    let res
    try {
      res = await fetch(config.baseUrl.replace(/\/$/, '') + path, { headers: { 'X-API-Key': token, Accept: 'application/json' } })
    } catch (error) {
      const code = error?.cause?.code ?? error?.code
      const networkCode = ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET'].includes(code)
      throw failure(networkCode ? `fetch failed (${code})` : 'fetch failed')
    }
    if (!res.ok) throw failure(Number.isInteger(res.status) ? `Plane HTTP ${res.status}` : 'Plane HTTP error')
    try { return await res.json() } catch { throw failure('invalid Plane response JSON') }
  }

  async function refreshPlane() {
    const base = '/api/v1/workspaces/'
    const q = base + encodeURIComponent(config.workspace) + '/projects/' + encodeURIComponent(config.projectId)
    const statesOut = await plane(q + '/states/?per_page=100', 'plane-states')
    if (!Array.isArray(statesOut?.results)) throw Object.assign(new Error('invalid Plane states response'), { planeStage: 'plane-states' })
    const states = {}
    for (const s of statesOut.results) states[s.id] = s
    const items = []
    let cursor = null
    let pages = 0
    let truncated = false
    for (let page = 0; page < 10; page++) {
      const out = await plane(q + '/issues/?per_page=100' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''), 'plane-issues')
      if (!Array.isArray(out?.results)) throw Object.assign(new Error('invalid Plane issues response'), { planeStage: 'plane-issues' })
      items.push(...out.results)
      pages++
      cursor = out.next_cursor
      truncated = Boolean(out.next_page_results)
      if (!truncated) break
    }
    cache = { items, states, fetchedAt: Date.now(), pages, truncated }
    status.lastPlaneOkAt = new Date().toISOString()
  }

  function maybeReloadConfig() {
    try {
      const mtime = statSync(configPath).mtimeMs
      if (mtime !== configMtime) {
        configMtime = mtime
        config = loadConfig(configPath)
        status.enabled = config.enabled
        status.mode = MODES.has(config.mode) ? config.mode : 'invalid'
      }
    } catch {}
  }

  async function nudge(followups, outcomes) {
    if (followups.length === 0) return []
    const rooms = rt.state?.rooms ?? {}
    const room = Object.values(rooms).find(r => r?.name === config.followup.roomName)
    const sender = typeof rt.findBot === 'function' ? rt.findBot(config.followup.sender) : undefined
    const blocked = !room ? 'room-not-found' : !sender?.id ? 'sender-not-found' : typeof rt.postToRoom !== 'function' ? 'post-unavailable' : null
    if (blocked) {
      outcomes.push(...followups.map(f => ({ id: f.id, outcome: blocked })))
      return []
    }
    const sent = []
    for (const f of followups) {
      const text = '@' + f.target + ' ' + f.id + ' 在制但 ' + f.minutes + ' 分钟无更新，请回一行进展（下一步/阻塞）；不要重开工作。'
      try {
        const receipt = await rt.postToRoom(room, sender, text, { quiet: true })
        lastNudge[f.id] = Date.now()
        if (Number.isSafeInteger(receipt?.seq)) {
          sent.push(f.id)
          outcomes.push({ id: f.id, route: 'visible', outcome: 'posted', seq: receipt.seq })
        } else {
          outcomes.push({ id: f.id, route: 'visible', outcome: 'post-unconfirmed' })
        }
      } catch (error) {
        status.lastError = 'nudge post failed'
        status.lastErrorStage = 'nudge'
        status.lastErrorAt = new Date().toISOString()
        if (error?.delivered === true) lastNudge[f.id] = Date.now()
        outcomes.push({ id: f.id, route: 'visible', outcome: error?.delivered === true ? 'post-accepted-state-error' : 'post-failed' })
      }
    }
    if (outcomes.some(result => result.outcome !== 'post-failed')) saveNudges()
    return sent
  }

  function tick() {
    if (inFlight === null) inFlight = runTick().finally(() => { inFlight = null })
    return inFlight
  }

  async function runTick() {
    if (stopped) return
    const wasEnabled = status.enabled
    maybeReloadConfig()
    if (!config.enabled) {
      if (wasEnabled) {
        status.lastTickAt = new Date().toISOString()
        log({ at: status.lastTickAt, decision: 'disabled' })
        saveStatus()
      }
      return
    }
    status.lastTickAt = new Date().toISOString()
    if (status.mode === 'invalid') {
      status.lastError = 'invalid dispatcher mode'
      status.lastErrorStage = 'config'
      status.lastErrorAt = status.lastTickAt
      log({ at: status.lastTickAt, mode: status.mode, decision: 'invalid-mode', stage: 'config', error: status.lastError })
      saveStatus()
      return
    }
    let source = 'cache'
    let stage = 'plane-refresh'
    const inventory = () => ({
      source,
      lastOkAt: status.lastPlaneOkAt,
      ageMs: cache.fetchedAt > 0 ? Date.now() - cache.fetchedAt : null,
      pages: cache.pages,
      truncated: cache.truncated,
      fetched: cache.items.length,
    })
    try {
      if (Date.now() - lastPollAt >= config.planePollMs) {
        source = 'poll'
        lastPollAt = Date.now()
        await refreshPlane()
        status.lastError = null
        status.lastErrorStage = null
      }
      const pollFailed = status.lastErrorStage?.startsWith('plane-') === true
      if (cache.fetchedAt === 0 || pollFailed) {
        log({ at: status.lastTickAt, mode: config.mode, decision: cache.fetchedAt === 0 ? 'waiting-for-plane' : 'plane-data-stale', plane: inventory(), stage: status.lastErrorStage, error: status.lastError })
        saveStatus()
        return
      }
      if (status.lastError !== null) {
        status.lastError = null
        status.lastErrorStage = null
      }
      stage = 'plan'
      const { ready, skipped, active, excluded, terminal } = computeReady(cache.items, cache.states, config, todayUtc())
      status.open = cache.items.length - terminal
      status.ready = ready.length
      status.skipped = skipped.slice(0, 20)
      const busyView = typeof rt.workView === 'function' ? rt.workView() : {}
      const followups = []
      const followupChecks = []
      if (config.followup?.enabled) {
        const ignore = config.followup?.ignoreCards ?? []
        for (const a of active) {
          const check = { id: a.id, state: a.state }
          followupChecks.push(check)
          if (a.gate) { check.outcome = 'blocked'; check.reason = a.gate; continue }
          if (ignore.includes(a.id)) { check.outcome = 'ignored'; continue }
          if (!a.role) { check.outcome = 'no-role'; continue }
          const target = config.roles?.[a.role]
          if (!target) { check.outcome = 'role-unmapped'; continue }
          check.target = target
          const bot = typeof rt.findBot === 'function' ? rt.findBot(target) : undefined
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
          if (age < (config.followup.idleMinutes ?? 10) * 60_000) { check.outcome = 'below-idle-threshold'; continue }
          const last = lastNudge[a.id] ?? 0
          const cooldownLeft = (config.followup.cooldownMinutes ?? 120) * 60_000 - (Date.now() - last)
          if (cooldownLeft > 0) {
            check.outcome = 'cooldown'
            check.cooldownRemainingSeconds = Math.ceil(cooldownLeft / 1000)
            continue
          }
          check.outcome = 'candidate'
          followups.push({ id: a.id, target, minutes: check.idleMinutes })
        }
      }
      const picked = followups.slice(0, config.followup?.maxPerTick ?? 2)
      status.followups = picked.length
      const pickedIds = new Set(picked.map(card => card.id))
      for (const check of followupChecks) {
        if (check.outcome === 'candidate') check.outcome = pickedIds.has(check.id) ? 'selected' : 'per-tick-limit'
      }
      const decision = config.mode === 'shadow' ? 'observe-only' : config.mode === 'dry-run' ? 'plan-only' : 'live'
      const entry = {
        at: status.lastTickAt,
        mode: config.mode,
        decision,
        plane: inventory(),
        open: status.open,
        dispatchDecision: ready.length === 0 ? 'no-eligible-cards' : decision,
        ready: ready.map(r => ({ id: r.id, role: r.role, target: r.target, score: r.score, ...(decision === 'live' ? {} : { outcome: decision }) })),
        dispatchPolicy: { maxPerMinute: config.maxDispatchPerMin },
        eligibility: { terminal, active: active.length, excluded },
        followupDecision: !config.followup?.enabled ? 'disabled' : picked.length === 0 ? 'no-selected-cards' : decision,
        followups: picked,
        followupPolicy: { enabled: config.followup?.enabled === true, idleMinutes: config.followup?.idleMinutes ?? 10, cooldownMinutes: config.followup?.cooldownMinutes ?? 120, maxPerTick: config.followup?.maxPerTick ?? 2 },
        followupChecks,
        skipped,
      }
      if (config.mode === 'shadow') { log(entry); saveStatus(); return }
      if (config.mode === 'dry-run') { log({ ...entry, planned: true }); saveStatus(); return }
      // live
      stage = 'dispatch'
      const now = Date.now()
      dispatches = dispatches.filter(t => now - t < 60_000)
      entry.dispatchPolicy.usedAtTickStart = dispatches.length
      for (const [index, card] of ready.entries()) {
        const attempt = entry.ready[index]
        if (dispatches.length >= config.maxDispatchPerMin) {
          attempt.outcome = 'rate-limit'
          if (dispatches.length > 0) attempt.retryAfterSeconds = Math.ceil((dispatches[0] + 60_000 - now) / 1000)
          continue
        }
        const bot = rt.findBot?.(card.target)
        if (!bot?.id) { attempt.outcome = 'missing-bot'; continue }
        attempt.botId = bot.id
        if (busyView[bot.id] !== undefined) {
          attempt.outcome = 'busy-bot'
          attempt.busy = busyDetails(busyView[bot.id])
          continue
        }
        const sessionId = rt.chatOf?.(bot.id)
        if (!sessionId) { attempt.outcome = 'missing-session'; continue }
        if (typeof card.item.id !== 'string' || card.item.id === '') { attempt.outcome = 'invalid-card-id'; continue }
        const revision = card.item.revision ?? 1
        const workId = `plane-${card.item.id}-r${revision}`
        attempt.workId = workId
        let db
        try {
          db = rt.coordDb
          if (!db || db.readonly || db.isClosed()) { attempt.outcome = 'coordination-unavailable'; continue }
          const executionKind = rt.localAgentCapability?.(bot.id)?.executionKind ?? 'dsh'
          const workspaceDir = bot.workDir ?? rt.teamFolder?.()
          Object.assign(attempt, admitPlaneWork(db, { card, bot, workId, revision, sessionId, executionKind, workspaceDir }))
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
      stage = 'nudge'
      entry.nudgeAttempts = []
      const nudged = await nudge(picked, entry.nudgeAttempts)
      if (nudged.length > 0) entry.nudged = nudged
      log(entry)
      saveStatus()
    } catch (error) {
      status.lastErrorStage = error?.planeStage ?? stage
      status.lastError = error?.planeStage ? error.message : 'dispatcher stage failed'
      status.lastErrorAt = new Date().toISOString()
      log({ at: status.lastTickAt, mode: config.mode, decision: 'error', stage: status.lastErrorStage, error: status.lastError, plane: inventory() })
      saveStatus()
    }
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
