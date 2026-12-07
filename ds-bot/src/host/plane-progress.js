import { createHash } from 'node:crypto'
import { exactPlaneClause, hasPlaneTiming, verifiedExecutionWake, verifyPlaneTiming } from './plane-patrol-timing.js'

const activeStates = new Set(['started', 'in_review'])
const readyReceipts = new Set(['queued', 'already-queued'])
const settled = new Set(['reviewed', 'window-armed', ...readyReceipts])
const rejectedAttempts = new Set(['not-active', 'unsupported-window', 'invalid-preparation', 'progress-unverified'])
const clip = (value, limit) => typeof value === 'string' && value.length <= limit ? value.trim() : ''
const normalize = value => value.replace(/\s+/gu, ' ').trim()
const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex')
const preparation = /\b(?:prepar(?:e|ation)|collect|inspect|review|compare|dry[ -]run|preflight|read.only|isolated)\b|准备|预检|收集|只读|整理|回读|核对|复核|对照|隔离|预演/iu
const forbidden = /\b(?:do not|don't|never|forbidden|prohibited)\b[^,.]*\b(?:prepar(?:e|ation)|collect|inspect|review|compare|preflight)\b|(?:不得|禁止|不许|暂停|停止)[^。；，,]*(?:准备|预检|收集|只读|整理|核对|复核|预演)/iu

export function createPlaneProgress(rt, { reviewContext, readEvidence, coverageOf }) {
  return async function reportPlaneProgress(exec, args) {
    const { room, actor, sessionId, scope, turn } = reviewContext(exec, args.roomId)
    const coverage = coverageOf(exec, room.id)
    const data = args.progress
    const task = readEvidence(exec, room.id, data?.task_id)
    const step = clip(data?.step, 80)
    const reason = clip(data?.reason, 300)
    const clause = clip(data?.source_clause, 600)
    const comment = task?.commentEvidence?.comments.find(item => item.id === data?.evidence_comment_id)
    const source = comment?.text ?? task?.description
    const current = () => rt.roomOf(room.id) === room && rt.live.get(sessionId)?.turn === turn
      && coverageOf(exec, room.id) === coverage && rt.planeRoomReviewScope?.(room.id) === scope
      && readEvidence(exec, room.id, task?.id) === task
      && rt.readOnly?.() === undefined && rt.stopping !== true && !exec?.signal?.aborted
    if (!task || task.revision !== data?.revision || !step || !clause || typeof source !== 'string'
      || (data.evidence_comment_id !== undefined && !comment) || !normalize(source).includes(normalize(clause))) {
      return { status: 'evidence-rejected', instruction: 'Read the original Plane item and comments in this turn. Supply its exact revision and the relevant original clause.' }
    }
    if (coverage?.items && !coverage.items.some(item => item.id === task.id)) return { status: 'outside-review' }
    if (!current()) return { status: 'review-changed' }
    const actionKey = digest([scope, task.id, normalize(step).toLocaleLowerCase('en-US')])
    const evidenceKey = digest([task.revision, comment?.id, normalize(clause)])
    const record = (status, details = {}) => {
      if (coverage !== undefined && !rejectedAttempts.has(status)) {
        const actions = coverage.progress.get(task.id) ?? new Map()
        actions.set(actionKey, status)
        coverage.progress.set(task.id, actions)
      }
      rt.noteFailure?.({ where: 'plane-patrol', level: 'info', sessionId,
        text: `Plane patrol room=${room.id} task=${task.identifier ?? task.id} step=${actionKey.slice(0, 12)} progress=${status}${details.reasonCode ? ` reason=${details.reasonCode}` : ''}` })
      return { status, ...details }
    }
    if (data.state === 'window') {
      if (!activeStates.has(task.statusGroup)) return record('not-active')
      const wake = verifiedExecutionWake(source, clause, data.wake_at)
      if (!wake) return record('unsupported-window', { reasonCode: 'window-source-unverified',
        instruction: 'Cite the complete execution lower bound with its date and zone. If the source does not establish that bound, leave the wake unarmed and assess independent work separately.' })
      const notBefore = Date.parse(wake)
      if (notBefore <= Date.now()) return record('window-due', { instruction: 'Recheck the operation prerequisites, outcome and existing authority now.' })
      const result = await rt.requestPlaneReviewWake?.({ roomId: room.id, projectKey: scope, taskId: task.id,
        actionKey: digest([actionKey, 'window']), taskRevision: task.revision, evidenceKey, notBefore })
      if (!current()) return { status: 'review-changed' }
      return record(['scheduled', 'pending', 'unchanged'].includes(result?.status) ? 'window-armed' : 'wake-unavailable', { wakeAt: wake })
    }
    if (data.state === 'advance') {
      if (!activeStates.has(task.statusGroup)) return record('not-active')
      const action = exactPlaneClause(source, clause)
      const owner = clip(data.owner, 100)
      const invalid = reasonCode => record('invalid-preparation', { reasonCode,
        instruction: 'Use advance only for an independent read-only or isolated preparation authorized in a complete original clause, with its existing owner. Assess the current outcome separately if the work is already done or the source gives no such authorization.' })
      if (!action) return invalid('preparation-clause-inexact')
      if (!owner) return invalid('preparation-owner-missing')
      if (!preparation.test(action) || forbidden.test(action)) return invalid('preparation-not-authorized')
      if (verifyPlaneTiming([{ kind: 'execution_not_before', source_clause: action }], source).entries.length > 0) return invalid('preparation-execution-bound')
      if (!rt.isPlanePreparationOwner?.(room.id, task, owner)) return record('owner-unverified')
      const preparationKey = digest([scope, task.id, action])
      const readiness = await rt.planeProgressReadiness?.(exec, room.id, task, comment)
      if (!current()) return { status: 'review-changed' }
      if (readiness?.status !== 'ready') {
        if (readiness?.status === 'incomplete' && readiness.blockers?.length > 0) {
          rt.rememberPlaneBlockerWait?.({ roomId: room.id, projectKey: scope, taskId: task.id, actionKey: preparationKey,
            taskRevision: task.revision, evidenceKey, blockers: readiness.blockers })
        }
        return record('prerequisite-unverified', { reasonCode: readiness?.reason ?? readiness?.status ?? 'unavailable' })
      }
      const outcome = await rt.queuePlanePreparation?.(exec, { room, actor, owner, task, action, actionKey: preparationKey, current })
      if (!current()) return { status: 'review-changed' }
      const status = outcome?.status ?? 'handoff-unavailable'
      if (readyReceipts.has(status)) rt.forgetPlaneBlockerWait?.({ roomId: room.id, taskId: task.id, actionKey: preparationKey })
      return record(status, outcome?.receipt === undefined ? {} : { receipt: outcome.receipt })
    }
    if (data.state === 'reviewed') {
      if (reason && !hasPlaneTiming(reason)) return record('reviewed', { instruction: 'Record every independent ready step before concluding the review.' })
      const reasonCode = reason ? 'review-reason-timed' : typeof data.reason === 'string' && data.reason.length > 300
        ? 'review-reason-too-long' : 'review-reason-missing'
      return record('progress-unverified', { reasonCode,
        instruction: 'Give a short evidence-backed reason without dates, times or durations, such as completed preparation, an outstanding prerequisite or missing authorization. Keep timing in the original source clause. If its time is ambiguous, leave the wake unarmed and assess independent work separately.' })
    }
    return record('progress-unverified', { reasonCode: data.state === 'unknown' ? 'evidence-unknown' : 'state-unrecognized',
      instruction: 'Leave the step unverified when evidence is missing. Read the current card and latest comments before retrying.' })
  }
}

export function outstandingPlaneProgress(coverage, eligible) {
  if (!coverage?.items) return []
  return coverage.items.filter(item => {
    if (!eligible(item.id)) return false
    const outcomes = [...(coverage.progress.get(item.id)?.values() ?? [])]
    return outcomes.some(status => !settled.has(status)) || !outcomes.some(status => status === 'reviewed' || readyReceipts.has(status))
  })
}
