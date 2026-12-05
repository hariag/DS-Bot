import { createHash, randomUUID } from 'node:crypto'
import { checkShownView } from 'deep-view/core'
import { SOURCE_KIND } from './constants.js'
import { chineseRolePrompt } from './prompt-language.mjs'
import { selectPlanePatrolBatch } from './plane-patrol-rotation.js'

const maxDecisions = 6
const openStates = new Set(['backlog', 'unstarted', 'started', 'in_review'])
const terminalStates = new Set(['completed', 'cancelled'])
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const text = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : ''
const normalized = value => typeof value === 'string' ? value.trim().replace(/\s+/gu, ' ') : ''
const clocks = value => [...String(value ?? '').matchAll(/(?<![\d:])([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?(?![\d:])/g)]
  .map(([, hours, minutes, seconds]) => `${hours.padStart(2, '0')}:${minutes}${seconds && seconds !== '00' ? ':' + seconds : ''}`)
const calendarDate = /(?<![\d/-])(?:(?<isoYear>\d{4})[-/](?<isoMonth>\d{1,2})[-/](?<isoDay>\d{1,2})(?![\d/-])|(?:(?<zhYear>\d{4})年)?(?<zhMonth>\d{1,2})月(?<zhDay>\d{1,2})(?!\d)日?)/gu
const clockAfterDate = /^[T\s]*(?:北京时间|凌晨|上午|下午|晚间|晚)?\s*((?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?)(?![\d:])/u

function dates(value, aliases = false) {
  const source = String(value ?? '')
  return [...source.matchAll(calendarDate)].flatMap(match => {
    const { isoYear, isoMonth, isoDay, zhYear, zhMonth, zhDay } = match.groups
    const month = isoMonth ?? zhMonth
    const day = isoDay ?? zhDay
    if (Number(month) < 1 || Number(month) > 12 || Number(day) < 1 || Number(day) > 31) return []
    const shortDate = `${month.padStart(2, '0')}-${day.padStart(2, '0')}`
    const year = isoYear ?? zhYear
    const date = year ? `${year}-${shortDate}` : shortDate
    const [clock] = clocks(clockAfterDate.exec(source.slice(match.index + match[0].length))?.[1])
    const stamped = clock ? `${date} ${clock}` : date
    if (!aliases) return [stamped]
    return year ? [date, shortDate, stamped, clock ? `${shortDate} ${clock}` : shortDate] : [date, stamped]
  })
}
const replyLimit = /\b(?:reply|respond|confirm|approve|answer|decide)\s+(?:by|before|no later than)\b|\b(?:reply|response|decision|approval)\s+(?:deadline|due)\b|(?:答复|回复|反馈|确认|拍板|决定)(?:的)?(?:期限|时限|截止)|(?:最迟|截至|截止|请于|须于)[^。！？\n]{0,30}前[^。！？\n]{0,12}(?:答复|回复|确认|反馈|拍板)/iu

function explicitDeadline(value, source) {
  const deadline = text(value, 80)
  if (!deadline) return ''
  const times = clocks(deadline)
  const calendar = dates(deadline)
  const documented = String(source ?? '').split(/[。！？\n;；]+|[.!?](?=\s|$)/u).some(line => {
    const marker = replyLimit.exec(line)
    if (!marker) return false
    const after = line.slice(marker.index + marker[0].length, marker.index + marker[0].length + 48).split(/[,，]/u)[0]
    const clause = marker[0] + after
    if (calendar.length > 0 && !calendar.every(date => dates(clause, true).includes(date))) return false
    return times.length ? times.length === 1 && clocks(clause)[0] === times[0] : calendar.length > 0 || clause.includes(deadline)
  })
  return documented ? deadline : ''
}

function refuse(message) {
  throw Object.assign(new Error(message), { code: 'bot/refused' })
}

function decisionView(room, decisions, zh) {
  const title = `${text(room.name, 80)} · ${zh ? '需要你决定' : 'Decisions for you'}`
  const descriptions = decisions.map(decision => ({ type: 'text', text: [
    `${decision.identifier} — ${decision.action}`,
    decision.reason,
    ...(decision.deadline && decision.deadlineVerified === true ? [`${zh ? '答复截止' : 'Reply by'}  ${decision.deadline}`] : []),
    ...(decision.condition ? [`${zh ? '执行前提' : 'Before execution'}  ${decision.condition}`] : []),
  ].join('\n') }))
  const links = decisions.filter(record => /^https?:\/\/[^\s]+$/i.test(record.url ?? ''))
    .map(record => ({ label: record.identifier, url: record.url }))
  const view = { type: 'stack', children: [
    ...descriptions,
    ...(links.length ? [{ type: 'sources', items: links }] : []),
    { type: 'form', id: 'plane_decisions', submitLabel: zh ? '发送给主 Bot' : 'Send to Main Bot', fields: decisions.map((decision, index) => ({
      id: `answer_${index + 1}`, label: decision.identifier, placeholder: zh ? '填写你的决定或下一步' : 'Your decision or next step',
    })) },
  ] }
  const checked = checkShownView(title, view)
  if (checked.error) refuse('The reported decisions do not fit a single Inbox card. Report fewer decisions.')
  return { title: checked.title, view: checked.view }
}

export function installPlanePatrol(rt) {
  const evidence = new Map()
  const coverages = new Map()
  const scopeOf = roomId => {
    const scope = rt.planeRoomReviewScope?.(roomId)
    return scope === undefined ? undefined : digest(scope)
  }
  const mainOf = (room, reporter) => {
    const allowed = botId => room.members.includes(botId) && rt.botOf(botId) !== undefined && rt.botOf(botId).private !== true
    if (rt.isMain(reporter) && allowed(reporter)) return reporter
    return rt.state.mainBotIds.find(allowed)
  }
  const reportLog = (sessionId, room, status, counts = '') => rt.noteFailure?.({
    level: 'info', where: 'plane-patrol', sessionId,
    text: `Plane patrol room=${room.id} decision-report=${status}${counts ? ' ' + counts : ''}`,
  })
  const languageOf = (mainId, decisions) => chineseRolePrompt(rt.botOf(mainId)?.instructions) || decisions.some(item => /\p{Script=Han}/u.test(item.action))
  const makeCard = (room, scope, mainId, decisions) => ({
    ...decisionView(room, decisions, languageOf(mainId, decisions)),
    id: randomUUID(), askedAt: Date.now(),
    planePatrol: { version: 1, roomId: room.id, scope, mainId, decisions },
  })
  const activeCoverage = (exec, roomId) => {
    const id = exec?.agent?.id
    const coverage = coverages.get(id)
    return coverage !== undefined && coverage.roomId === roomId && scopeOf(roomId) === coverage.scope
      && rt.live.get(id)?.info?.exchangeId === coverage.exchangeId ? coverage : undefined
  }
  const readInTurn = (sessionId, turn, roomId, taskId) => {
    const reviewed = evidence.get(sessionId)
    const entry = reviewed?.tasks.get(`${roomId}:${taskId}`)
    if (entry && reviewed.turn === turn && entry.scope === scopeOf(roomId)) return entry.task
  }
  const readEvidence = (exec, roomId, taskId) => readInTurn(exec?.agent?.id, rt.live.get(exec?.agent?.id)?.turn, roomId, taskId)

  rt.ctx.on('session/event', function trackPlanePatrolTurn(session, event) {
    const id = session?.id
    const coverage = coverages.get(id)
    if (!coverage) return
    if (event.type === 'user/message') {
      const source = event.data?.source
      if (source?.kind === SOURCE_KIND && source.exchangeId === coverage.exchangeId && source.roomId === coverage.roomId) {
        coverage.turn = rt.live.get(id)?.turn
      }
      return
    }
    if (event.type !== 'turn/end' || !Number.isSafeInteger(coverage.turn) || event.data?.turn !== coverage.turn) return
    coverages.delete(id)
    const room = rt.roomOf(coverage.roomId)
    if (!room || coverage.scope !== scopeOf(room.id)) return
    const checked = coverage.items?.filter(item => readInTurn(id, coverage.turn, room.id, item.id)).length
    const missing = checked === undefined ? 'unknown' : coverage.items.length - checked
    reportLog(id, room, 'review-finished', `exchange=${coverage.exchangeId} report=${coverage.report ?? 'missing'} checked=${checked ?? 0} remaining=${missing}`)
  })

  async function reconcileTerminal(room, scope, terminal, sessionId) {
    if (terminal.size === 0 || rt.readOnly?.() !== undefined) return 0
    const changes = []
    for (const [target, previous] of Object.entries(rt.state.views)) {
      const report = previous.planePatrol
      if (report?.roomId !== room.id || report.scope !== scope || !rt.planePatrolViewCurrent(target, previous)) continue
      const remaining = report.decisions.filter(item => !terminal.has(item.id))
      if (remaining.length === report.decisions.length) continue
      const next = remaining.length ? { ...makeCard(room, scope, report.mainId, remaining), askedAt: previous.askedAt } : undefined
      changes.push({ target, previous, next, removed: report.decisions.length - remaining.length })
      if (next) rt.state.views[target] = next
      else delete rt.state.views[target]
    }
    if (changes.length === 0) return 0
    try { await rt.save({ required: true }) } catch (error) {
      for (const { target, previous, next } of changes) if (rt.state.views[target] === next) rt.state.views[target] = previous
      throw error
    }
    const count = changes.reduce((sum, change) => sum + change.removed, 0)
    reportLog(sessionId, room, 'terminal-reconciled', `items=${count}`)
    return count
  }

  const planBatch = (room, scope, exchangeId, snapshot) => {
    const previous = room.planePatrolRotation?.scope === scope ? room.planePatrolRotation : undefined
    const offset = previous?.exchangeId === exchangeId ? previous.offset : (previous?.nextOffset ?? 0)
    return { previous, offset, ...selectPlanePatrolBatch(snapshot, offset) }
  }
  rt.previewPlanePatrolCoverage = (roomId, exchangeId, snapshot) => {
    const room = rt.roomOf(roomId)
    const scope = scopeOf(roomId)
    if (room && scope !== undefined) {
      const { items, outside } = planBatch(room, scope, exchangeId, snapshot)
      return { items, outside }
    }
  }

  async function applySnapshot(sessionId, room, coverage, snapshot) {
    const { scope, exchangeId } = coverage
    const { previous, offset, items, outside, nextOffset } = planBatch(room, scope, exchangeId, snapshot)
    Object.assign(coverage, { items, inventory: snapshot.inventory, outside })
    const writable = rt.readOnly?.() === undefined
    const rotate = writable && (outside > 0 || room.planePatrolRotation) && previous?.exchangeId !== exchangeId
    if (rotate) room.planePatrolRotation = { scope, exchangeId, offset, nextOffset }
    const terminal = snapshot.inventory?.terminalWorkItemIds
    const reconciled = terminal instanceof Set ? await reconcileTerminal(room, scope, terminal, sessionId) : 0
    if (rotate && !reconciled) await rt.save({ required: true })
    if (outside) reportLog(sessionId, room, 'coverage-batch', `items=${items.length} outside=${outside} offset=${offset} next=${nextOffset}`)
  }

  rt.beginPlanePatrolCoverage = async (sessionId, roomId, exchangeId, snapshot, { rateLimited = false } = {}) => {
    const scope = scopeOf(roomId)
    const room = rt.roomOf(roomId)
    if (scope === undefined || !room) return
    if (!coverages.has(sessionId) && coverages.size >= 128) coverages.delete(coverages.keys().next().value)
    const coverage = { roomId, scope, exchangeId, rateLimited }
    coverages.set(sessionId, coverage)
    if (Array.isArray(snapshot?.items)) await applySnapshot(sessionId, room, coverage, snapshot)
  }

  rt.planePatrolInventoryStatus = (exec, roomId) => {
    const coverage = activeCoverage(exec, roomId)
    if (coverage && !coverage.items) return coverage.rateLimited ? 'rate-limited' : 'unavailable'
  }

  rt.acceptPlanePatrolInventory = async (exec, room, snapshot) => {
    const coverage = activeCoverage(exec, room.id)
    if (!coverage || coverage.items || coverage.rateLimited) return
    const id = exec.agent.id
    await applySnapshot(id, room, coverage, snapshot)
    reportLog(id, room, 'inventory-recovered', `items=${coverage.items.length} outside=${coverage.outside}`)
  }

  rt.planePatrolInventory = (exec, roomId) => activeCoverage(exec, roomId)?.inventory
  rt.planePatrolCachedEvidence = (exec, roomId, taskId) => {
    if (activeCoverage(exec, roomId)) return readEvidence(exec, roomId, taskId)
  }
  rt.planePatrolRemaining = (exec, roomId) => {
    const coverage = activeCoverage(exec, roomId)
    if (coverage?.items) return { total: coverage.items.length, outside: coverage.outside,
      remaining: coverage.items.filter(item => !readEvidence(exec, roomId, item.id)) }
  }

  rt.notePlaneReviewEvidence = (exec, room, task) => {
    const id = exec?.agent?.id
    const turn = rt.live.get(id)?.turn
    const scope = scopeOf(room.id)
    const comments = task.commentEvidence
    if (!Number.isSafeInteger(turn) || scope === undefined || comments?.source !== 'plane'
      || comments.workItemId !== task.id || comments.workItemRevision !== task.revision
      || comments.projectId !== rt.planeRoomProjectId?.(room.id) || !Array.isArray(comments.comments)) return
    const previous = evidence.get(id)
    if (previous?.turn !== turn) {
      evidence.delete(id)
      if (evidence.size >= 128) evidence.delete(evidence.keys().next().value)
      evidence.set(id, { turn, tasks: new Map() })
    }
    evidence.get(id).tasks.set(`${room.id}:${task.id}`, { roomId: room.id, scope, task })
    rt.noteFailure?.({ level: 'info', where: 'plane-patrol', sessionId: id,
      text: `Plane patrol room=${room.id} task=${task.identifier ?? task.id} evidence=read comments=${comments.comments.length} older-omitted=${comments.olderOmitted === true}` })
  }

  rt.planePatrolViewCurrent = (sessionId, view) => {
    const report = view?.planePatrol
    if (report === undefined) return true
    const room = rt.roomOf(report.roomId)
    return Boolean(report.version === 1 && room && scopeOf(room.id) === report.scope
      && mainOf(room, report.mainId) === report.mainId && rt.chatOf(report.mainId) === sessionId)
  }

  rt.planePatrolDisplayCard = card => {
    const report = card?.planePatrol
    if (!report?.decisions?.some(item => item.deadline && item.deadlineVerified !== true)) return
    const room = rt.roomOf(report.roomId)
    if (room) return decisionView(room, report.decisions, languageOf(report.mainId, report.decisions))
  }

  rt.recordPlanePatrolAnswer = (view, values) => {
    const report = view?.planePatrol
    if (report === undefined) return
    const room = rt.roomOf(report.roomId)
    if (!room || scopeOf(room.id) !== report.scope) return
    const answered = report.decisions.filter((_record, index) => values?.canceled === true || text(values?.fields?.[`answer_${index + 1}`], 1))
    if (answered.length === 0) return
    const answeredKeys = new Set(answered.map(record => record.key))
    room.planePatrolReceipts = [...new Set([...(room.planePatrolReceipts ?? []), ...answeredKeys])].slice(-128)
    const target = rt.chatOf(report.mainId)
    const current = rt.state.views[target]
    if (values?.canceled !== true && rt.planePatrolViewCurrent(target, view)
      && (!current || (current.planePatrol?.roomId === room.id && current.planePatrol.scope === report.scope))) {
      const records = current?.planePatrol.decisions ?? report.decisions
      const remaining = records.filter(record => !answeredKeys.has(record.key))
      if (remaining.length > 0 && (!current || remaining.length !== records.length)) {
        rt.state.views[target] = makeCard(room, report.scope, report.mainId, remaining)
      } else if (current && remaining.length === 0) delete rt.state.views[target]
    }
    reportLog(target, room, 'answered', `view=${view.id} items=${answered.length}`)
  }

  rt.reportPlaneUserDecisions = async (exec, args) => {
    const sessionId = exec?.agent?.id
    const member = rt.groupOwners?.get(sessionId)
    const actor = rt.botOf(rt.selfOf(sessionId))
    const room = rt.roomOf(member?.roomId ?? args.roomId)
    if (rt.readOnly?.() !== undefined || !room || !actor || actor.private === true || !room.members.includes(actor.id)
      || (member && (room.admin !== actor.id || room.sessions?.[actor.id] !== sessionId || (args.roomId !== undefined && args.roomId !== room.id)))
      || (!member && (!rt.isMain(actor.id) || rt.chatOf(actor.id) !== sessionId))) {
      refuse('Only the current group administrator or a Main Bot in the bound group can report decisions for it.')
    }
    const scope = scopeOf(room.id)
    const current = evidence.get(sessionId)
    const turn = rt.live.get(sessionId)?.turn
    if (scope === undefined || !Number.isSafeInteger(turn)) refuse('The current review is not bound to a Plane project and live turn.')
    const checked = current?.turn === turn ? [...current.tasks.values()].filter(entry => entry.roomId === room.id && entry.scope === scope) : []
    const proposed = rt.redactGroupVault?.(sessionId, args.decisions) ?? args.decisions
    if (!Array.isArray(proposed) || proposed.length > maxDecisions || new Set(proposed.map(item => item?.task_id)).size !== proposed.length) {
      refuse('Report at most six decisions, one per work item.')
    }
    const active = activeCoverage(exec, room.id)
    const outcome = result => {
      if (active) active.report = result.status
      return result
    }
    const missingInventory = rt.planePatrolInventoryStatus(exec, room.id)
    if (missingInventory) {
      reportLog(sessionId, room, 'inventory-unavailable', `reason=${missingInventory} details=${checked.length}`)
      return outcome({ status: 'inventory-unavailable', reason: missingInventory, checked: checked.length,
        instruction: missingInventory === 'rate-limited' ? 'Plane rate-limited this review. Leave the project unverified until a later review.'
          : 'Read the scoped Plane work-item list before submitting any decision report for this scheduled review.' })
    }
    const coverage = rt.planePatrolRemaining(exec, room.id)
    if (coverage?.remaining.length > 0) {
      reportLog(sessionId, room, 'incomplete', `details=${checked.length} remaining=${coverage.remaining.length}`)
      return outcome({ status: 'incomplete', checked: checked.length, remaining: coverage.remaining,
        instruction: 'Read each remaining work item with board_task show and include_comments:true, then submit the full decision report again.' })
    }
    const terminal = new Set(checked.filter(entry => terminalStates.has(entry.task.statusGroup)).map(entry => entry.task.id))
    if (terminal.size) {
      await reconcileTerminal(room, scope, terminal, sessionId)
      if (room !== rt.roomOf(room.id) || scope !== scopeOf(room.id) || rt.live.get(sessionId)?.turn !== turn) {
        refuse('This Plane review changed while closing terminal decisions. Read the current project again.')
      }
    }
    if (proposed.length === 0) {
      const verified = checked.length > 0 || coverage?.total === 0
      reportLog(sessionId, room, verified ? 'no-decisions' : 'unverified', `details=${checked.length}`)
      return outcome({ status: verified ? 'no-decisions' : 'unverified', checked: checked.length, ...(coverage ? { outside: coverage.outside } : {}) })
    }
    const receipts = new Set(room.planePatrolReceipts ?? [])
    const decisions = []
    const legacyKeys = new Map()
    for (const decision of proposed) {
      const reviewed = current?.turn === turn ? current.tasks.get(`${room.id}:${decision?.task_id}`) : undefined
      const task = reviewed?.task
      const supplied = decision?.evidence_comment_id
      const comment = task?.commentEvidence.comments.find(item => item.id === supplied)
      const action = text(decision?.action, 180)
      const reason = text(decision?.reason, 220)
      if (!task || reviewed.scope !== scope || !openStates.has(task.statusGroup) || decision.revision !== task.revision
        || (supplied !== undefined && !comment) || !action || !reason) {
        reportLog(sessionId, room, 'evidence-rejected', `details=${checked.length}`)
        refuse('Read this open Plane card and its latest comments in this turn. Copy the exact task revision and any cited comment ID.')
      }
      const timingSource = comment?.text ?? task.description
      if (coverage) {
        const sourceTimes = new Set(clocks(timingSource))
        const sourceDates = new Set(dates(timingSource, true))
        const unsupportedClocks = [decision.action, decision.deadline, decision.condition].flatMap(clocks)
          .filter(clock => !sourceTimes.has(clock))
        const unsupportedDates = [...dates(decision.action), ...dates(decision.condition), ...dates(decision.deadline).filter(date => date.includes(' '))]
          .filter(date => !sourceDates.has(date))
        const unsupported = [...new Set([...unsupportedClocks, ...unsupportedDates])]
        if (unsupported.length > 0) {
          reportLog(sessionId, room, 'unsupported-time', `task=${task.identifier ?? task.id} clocks=${unsupported.length}`)
          return outcome({ status: 'unsupported-time', taskId: task.id, identifier: task.identifier, unsupported,
            instruction: 'Exact dates and times in action, deadline and condition must match the cited Plane comment, or the original card description when no comment is cited. Correct or omit unsupported dates and times, then submit the full report again.' })
        }
      }
      const deadline = explicitDeadline(decision.deadline, timingSource)
      if (decision.deadline && !deadline) reportLog(sessionId, room, 'reply-deadline-omitted', `task=${task.identifier ?? task.id}`)
      const legacyKey = digest([scope, task.id, comment?.id ?? task.revision, comment?.updatedAt ?? comment?.createdAt])
      const key = comment ? digest([
        scope, task.id, comment.id, comment.truncated !== true && typeof comment.text === 'string' ? normalized(comment.text) : legacyKey,
        normalized(task.title), normalized(task.description), task.stateId, task.statusGroup, task.priority,
        task.startDate, task.targetDate, task.cycleId, [...(task.dependencies ?? [])].sort(),
      ]) : legacyKey
      legacyKeys.set(task.id, legacyKey)
      if (!receipts.has(key) && !receipts.has(legacyKey)) decisions.push({ key, id: task.id, identifier: task.identifier ?? task.id, url: task.url,
        action, reason, deadline, deadlineVerified: Boolean(deadline), condition: text(decision.condition, 150) })
    }
    if (decisions.length === 0) {
      reportLog(sessionId, room, 'already-answered', `details=${checked.length}`)
      return outcome({ status: 'unchanged', checked: checked.length })
    }
    const mainId = mainOf(room, actor.id)
    const target = mainId === undefined ? undefined : rt.chatOf(mainId)
    const previousView = target === undefined ? undefined : rt.state.views[target]
    const existing = rt.planePatrolViewCurrent(target, previousView) ? previousView : undefined
    const oldReport = existing?.planePatrol
    if (target === undefined || rt.state.questions[target]
      || (existing && (!oldReport || oldReport.roomId !== room.id || oldReport.scope !== scope))) {
      const reason = target === undefined ? 'main-chat-unavailable' : 'main-chat-has-pending-card'
      reportLog(sessionId, room, reason, `details=${checked.length} items=${decisions.length}`)
      return outcome({ status: 'deferred', reason, checked: checked.length })
    }
    const records = new Map((oldReport?.decisions ?? []).map(item => [item.id, item]))
    for (const decision of decisions) {
      const prior = records.get(decision.id)
      const sameLegacyDecision = prior?.key === legacyKeys.get(decision.id)
        && normalized(prior.action) === normalized(decision.action) && normalized(prior.condition) === normalized(decision.condition)
        && normalized(prior.deadline) === normalized(decision.deadline)
      if (prior?.key !== decision.key && !sameLegacyDecision) records.set(decision.id, decision)
    }
    const pending = [...records.values()].slice(0, maxDecisions)
    if (existing && pending.every((item, index) => item.key === oldReport.decisions[index]?.key)) {
      reportLog(sessionId, room, 'already-in-inbox', `view=${existing.id} items=${pending.length}`)
      return outcome({ status: 'unchanged', viewId: existing.id, checked: checked.length })
    }
    const card = makeCard(room, scope, mainId, pending)
    rt.state.views[target] = card
    try { await rt.save({ required: true }) } catch (error) {
      if (rt.state.views[target] === card) {
        if (previousView) rt.state.views[target] = previousView
        else delete rt.state.views[target]
      }
      throw error
    }
    reportLog(sessionId, room, 'inbox-published', `view=${card.id} main=${mainId} details=${checked.length} items=${pending.length}`)
    return outcome({ status: 'published', viewId: card.id, checked: checked.length, items: pending.length, ...(coverage ? { outside: coverage.outside } : {}) })
  }
}

export { installPlanePatrol as install }
