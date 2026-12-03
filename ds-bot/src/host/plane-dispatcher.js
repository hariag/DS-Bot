// Plane source adapter: turns dispatchable Plane work items into coordination works
// and lets the existing durable scheduler deliver them to idle Bots.
//
// Design: plugins/plane-dispatcher/DESIGN.md
// Modes: shadow (log only), dry-run (plan only, no work), live (createWork + kickScheduler).
import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const DEFAULTS = Object.freeze({
  enabled: false,
  mode: 'shadow',
  tickMs: 10_000,
  planePollMs: 30_000,
  baseUrl: 'https://ops.fanttec.com',
  workspace: 'fanttec',
  projectId: 'd3478691-78fe-4943-98e8-aedcf5425b44',
  tokenName: 'PLANE_API_TOKEN',
  maxDispatchPerMin: 3,
  busySkipTtlMs: 5 * 60_000,
  roles: {},
  gates: { skipText: ['需用户', '授权', '决策', 'release'], blockedCards: [] },
})

const TERMINAL = new Set(['d86a865e-12e4-4528-b91c-c42c176872c4', 'da027204-9bfc-40d3-ad28-bfb00fdb12cf'])
const PRIORITY_WEIGHT = { urgent: 400, high: 300, medium: 200, low: 100, none: 0 }

export function parseRole(html) {
  const text = String(html ?? '').replace(/<[^>]+>/g, ' ')
  const m = /负责人\s*[：:]\s*([^，,；;、。<\n]+)/.exec(text)
  if (!m) return ''
  let role = m[1].trim()
  for (const sep of ['/', '（', '(']) role = role.split(sep)[0].trim()
  return role
}

export function gateReason(item, config) {
  const text = String(item.description_html ?? '').replace(/<[^>]+>/g, ' ')
  const blocked = config.gates?.blockedCards ?? []
  if (blocked.includes(item.identifier) || blocked.includes(item.id)) return 'blocked:list'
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

// Pure planner: returns { ready, skipped } from Plane items and a states map.
export function computeReady(items, states, config, today = new Date()) {
  const parentIds = new Set(items.map(i => i.parent).filter(Boolean))
  const skipped = []
  const ready = []
  const active = []
  for (const item of items) {
    const state = states[item.state]
    const group = String(state?.group ?? '').toLowerCase()
    const id = item.identifier ?? (item.sequence_id != null ? (config.projectIdentifier ?? 'VOINSIGHT') + '-' + item.sequence_id : String(item.id).slice(0, 8))
    if (group === 'completed' || group === 'cancelled' || TERMINAL.has(item.state)) { continue }
    if (item.id && parentIds.has(item.id)) continue
    if (group !== 'backlog' && group !== 'unstarted') {
      if (group === 'started' || group === 'in_review') active.push({ id, role: parseRole(item.description_html), state: group })
      continue
    }
    const start = item.start_date ? new Date(item.start_date + 'T00:00:00Z') : null
    if (start !== null && start > today) { skipped.push({ id, reason: 'not-started' }); continue }
    const role = parseRole(item.description_html)
    if (!role) { skipped.push({ id, reason: 'no-role' }); continue }
    const target = config.roles?.[role]
    if (!target) { skipped.push({ id, reason: 'role-unmapped:' + role }); continue }
    const gate = gateReason(item, config)
    if (gate) { skipped.push({ id, reason: gate }); continue }
    ready.push({ item, id, role, target, score: score(item, today) })
  }
  ready.sort((a, b) => b.score - a.score)
  return { ready, skipped, active }
}

function todayUtc() {
  const now = new Date()
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
}

export function install(rt) {
  const dir = join(rt.home, 'plane-dispatcher')
  const configPath = join(dir, 'config.json')
  const logPath = join(dir, 'dispatcher.jsonl')
  const statusPath = join(dir, 'status.json')
  let config = loadConfig(configPath)
  let configMtime = 0
  const status = { enabled: config.enabled, mode: config.mode, lastTickAt: null, lastPlaneOkAt: null, lastError: null, open: 0, ready: 0, dispatched: 0, skipped: [] }
  let timer = null
  let stopped = false
  let lastPollAt = 0
  let cache = { items: [], states: {}, fetchedAt: 0 }
  let dispatches = []

  rt.planeDispatcherStatus = () => ({ ...status, config: { enabled: config.enabled, mode: config.mode, tickMs: config.tickMs, planePollMs: config.planePollMs } })

  if (!config.enabled) return

  const log = entry => {
    try {
      mkdirSync(dir, { recursive: true })
      appendFileSync(logPath, JSON.stringify(entry) + '\n')
    } catch {}
  }
  const saveStatus = () => {
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(statusPath, JSON.stringify(status, null, 2))
    } catch {}
  }

  async function plane(path) {
    const token = typeof rt.secretValue === 'function' ? rt.secretValue(config.tokenName) : undefined
    if (!token) throw new Error('missing secret ' + config.tokenName)
    const res = await fetch(config.baseUrl.replace(/\/$/, '') + path, { headers: { 'X-API-Key': token, Accept: 'application/json' } })
    if (!res.ok) throw new Error('plane ' + res.status)
    return res.json()
  }

  async function refreshPlane() {
    const base = '/api/v1/workspaces/'
    const q = base + encodeURIComponent(config.workspace) + '/projects/' + encodeURIComponent(config.projectId)
    const statesOut = await plane(q + '/states/?per_page=100')
    const states = {}
    for (const s of statesOut.results ?? []) states[s.id] = s
    const items = []
    let cursor = null
    for (let page = 0; page < 10; page++) {
      const out = await plane(q + '/issues/?per_page=100' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''))
      items.push(...(out.results ?? []))
      cursor = out.next_cursor
      if (!out.next_page_results) break
    }
    cache = { items, states, fetchedAt: Date.now() }
    status.lastPlaneOkAt = new Date().toISOString()
    status.open = items.filter(i => !TERMINAL.has(i.state)).length
  }

  function maybeReloadConfig() {
    try {
      const mtime = statSync(configPath).mtimeMs
      if (mtime !== configMtime) { configMtime = mtime; config = loadConfig(configPath); status.enabled = config.enabled; status.mode = config.mode }
    } catch {}
  }

  async function tick() {
    if (stopped) return
    maybeReloadConfig()
    if (!config.enabled) { status.enabled = false; return }
    status.lastTickAt = new Date().toISOString()
    try {
      if (Date.now() - lastPollAt >= config.planePollMs) {
        lastPollAt = Date.now()
        await refreshPlane()
      }
      const { ready, skipped } = computeReady(cache.items, cache.states, config, todayUtc())
      status.ready = ready.length
      status.skipped = skipped.slice(0, 20)
      const entry = { at: status.lastTickAt, mode: config.mode, open: cache.items.length, ready: ready.map(r => ({ id: r.id, role: r.role, target: r.target, score: r.score })), skipped }
      if (config.mode === 'shadow') { log(entry); saveStatus(); return }
      if (config.mode === 'dry-run') { log({ ...entry, planned: true }); saveStatus(); return }
      // live
      const now = Date.now()
      dispatches = dispatches.filter(t => now - t < 60_000)
      let sent = 0
      const busyView = typeof rt.workView === 'function' ? rt.workView() : {}
      for (const r of ready) {
        if (sent >= config.maxDispatchPerMin || dispatches.length >= config.maxDispatchPerMin) break
        const bot = typeof rt.findBot === 'function' ? rt.findBot(r.target) : undefined
        if (!bot?.id) continue
        if (busyView[bot.id] !== undefined) { entry.skipped.push({ id: r.id, reason: 'busy-skip:' + r.target }); continue }
        const revision = r.item.revision ?? 1
        const workId = 'plane-' + r.item.id + '-r' + revision
        try {
          const created = rt.coordDb?.createWork?.({
            workId,
            botId: bot.id,
            kind: 'task',
            status: 'idle',
            priority: (r.item.priority === 'urgent' || r.item.priority === 'high') ? 'interactive' : 'background',
            title: r.id + ' ' + String(r.item.name ?? '').slice(0, 120),
            apiIdempotencyKey: 'plane:' + r.item.id + ':' + revision,
            meta: { plane: { cardId: r.item.id, identifier: r.id, revision, role: r.role } },
          })
          if (created?.created) {
            await rt.kickScheduler?.({ botId: bot.id, workId })
            dispatches.push(now)
            sent++
            entry.dispatched = (entry.dispatched ?? 0) + 1
            r.outcome = 'dispatched'
          } else { r.outcome = 'deduplicated' }
        } catch (error) {
          entry.skipped.push({ id: r.id, reason: 'error:' + (error?.message ?? 'unknown') })
        }
      }
      status.dispatched += sent
      log(entry)
      saveStatus()
    } catch (error) {
      status.lastError = error?.message ?? String(error)
      log({ at: status.lastTickAt, error: status.lastError })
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
    roles: { ...DEFAULTS.roles, ...(raw.roles ?? {}) },
    gates: { ...DEFAULTS.gates, ...(raw.gates ?? {}) },
  }
}
