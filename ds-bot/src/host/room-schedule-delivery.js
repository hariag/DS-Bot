// A managed occurrence is a clock tick for one room. DSH persists the reminder
// before its first step. Only the host can turn that tick into an admin review.
import { createHash } from 'node:crypto'
import { planeDecisionGuidance } from './room-schedule-registry.mjs'

const contextSources = new Set(['runtime-context', 'time-context', 'ds-bot-time-context',
  'ds-bot-group-memory', 'ds-bot-memory-update', 'ds-bot-memory-recall'])
const contextOnly = message => (message.source?.form === 'snapshot' && contextSources.has(message.source.kind))
  || (message.source?.form === 'catalog' && message.source.kind === 'skill-catalog')

// DSH injects this administrative notice into a session without waking it.
// Unlike a reminder, it can stay queued in an otherwise idle group indefinitely.
export function scheduleChangeId(message) {
  if (message?.source?.kind !== 'schedule' || message.content?.length !== 1 || message.content[0].type !== 'text') return
  const text = message.content[0].text
  if (!text.startsWith('[SCHEDULE CHANGE]\n') || !text.includes('This notice is not a delivery of the task and needs no action.')) return
  try {
    const id = JSON.parse(/^schedule_id_json: (.+)$/m.exec(text)?.[1])
    if (typeof id === 'string' && id) return id
  } catch { /* Treat an unfamiliar native message as possible work. */ }
}

function reminder(message) {
  if (message?.source?.kind !== 'schedule' || message.content?.length !== 1 || message.content[0].type !== 'text') return
  const text = message.content[0].text
  try {
    if (text.startsWith('[SCHEDULE REMINDER BATCH]\n')) {
      const line = /^reminders_json: (.+)$/m.exec(text)
      if (!line) return
      const entries = JSON.parse(line[1])
      if (Array.isArray(entries) && entries.length && entries.every(valid)) return { entries, line, text }
    } else if (text.startsWith('[SCHEDULE REMINDER]\n')) {
      const entry = { schedule_id: JSON.parse(/^schedule_id_json: (.+)$/m.exec(text)?.[1]),
        occurrence_at: /^occurrence_at: (.+)$/m.exec(text)?.[1], reminder_prompt: JSON.parse(/^reminder_prompt_json: (.+)$/m.exec(text)?.[1]) }
      if (valid(entry)) return { entries: [entry] }
    }
  } catch { /* DSH owns unfamiliar reminder formats. */ }
}
const valid = entry => typeof entry?.schedule_id === 'string' && typeof entry.occurrence_at === 'string'
  && Number.isFinite(Date.parse(entry.occurrence_at)) && typeof entry.reminder_prompt === 'string'
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function occurrenceOf(key) {
  try {
    const parts = JSON.parse(key)
    if (!Array.isArray(parts) || parts.length !== 2) return
    const [id, stamp] = parts
    const at = Date.parse(stamp)
    if (typeof id === 'string' && id && id.length <= 256 && typeof stamp === 'string'
      && stamp.length <= 64 && Number.isSafeInteger(at)) return { id, at }
  } catch { /* An invalid saved occurrence cannot authorize delivery. */ }
}

function keepEntries(message, frame, accept) {
  const kept = frame.entries.filter(accept)
  if (kept.length === frame.entries.length) return message
  if (!kept.length) return
  const { text, line } = frame
  const remaining = text.slice(0,line.index) + 'reminders_json: ' + JSON.stringify(kept) + text.slice(line.index + line[0].length)
  return { ...message, content: [{ ...message.content[0], text: remaining }] }
}

export function installRoomScheduleDelivery(rt) {
  const skippedTurns = new Map()
  const retriggers = new Map()
  const nativeCheckpoints = new WeakMap()
  let disposed = false
  const known = id => rt.isManagedRoomScheduleId?.(id) === true
  function bindingFor(entry, sessionId) {
    const binding = rt.managedRoomSchedule?.(entry.schedule_id, sessionId)
    if (binding && binding.prompt === entry.reminder_prompt
      && (!binding.actionWake || (Date.parse(entry.occurrence_at) === Date.parse(binding.actionWake.scheduledAt)
        && Date.now() >= binding.actionWake.notBefore))) return binding
  }
  const busy = (room, messageId, opening) => !room || rt.readOnly?.() !== undefined || rt.roomBusyForPatrol(room, messageId, opening)
  const planeLinkedFor = room => rt.hasPlaneBoardAssociation?.(room.id) === true
  const planeScopeOf = room => {
    const scope = rt.planeRoomReviewScope?.(room.id)
    if (scope !== undefined) return digest(scope)
  }
  const warnDeferred = (at, phase, reason) =>
    rt.warn?.('ds-bot: scheduled Plane review occurrence=%d phase=%s reason=%s', at, phase, reason)
  const boardPending = (room, key) => room.scheduledReviewOccurrence?.key === key
    && room.scheduledReviewOccurrence.outcome === 'no-goal'
  const replayable = (room, key, at) => {
    const previous = room.scheduledReviewOccurrence
    return !previous || previous.at < at
      || (previous.key === key && ['busy', 'pending', 'no-goal'].includes(previous.outcome))
  }
  function matchesDeferred(room, binding, key, sessionId, deferred = room.scheduledPlaneReview) {
    const scopeHash = planeScopeOf(room)
    return deferred?.key === key && deferred.adminId === binding.adminId && deferred.sessionId === sessionId
      && scopeHash !== undefined && deferred.promptHash === digest(binding.prompt) && deferred.scopeHash === scopeHash && planeLinkedFor(room)
  }
  async function saveDeferred(room, previous, next) {
    if (disposed || rt.readOnly?.() !== undefined || rt.roomOf(room.id) !== room || room.scheduledPlaneReview !== previous) return false
    room.scheduledPlaneReview = next
    try { await rt.save({ required: true }) }
    catch (error) {
      if (room.scheduledPlaneReview === next) room.scheduledPlaneReview = previous
      throw error
    }
    return !disposed && rt.roomOf(room.id) === room && room.scheduledPlaneReview === next
  }
  async function retainPlaneReview(room, binding, key, sessionId) {
    if (!room || rt.readOnly?.() !== undefined) return false
    if (!planeLinkedFor(room)) return true
    const occurrence = occurrenceOf(key)
    const scopeHash = planeScopeOf(room)
    if (!occurrence || !replayable(room, key, occurrence.at)) return false
    if (scopeHash === undefined) {
      warnDeferred(occurrence.at, 'skipped', 'scope-unavailable')
      return false
    }
    const previous = room.scheduledPlaneReview
    if (previous?.key === key) return previous.phase === 'pending' && matchesDeferred(room, binding, key, sessionId)
    if ((occurrenceOf(previous?.key)?.at ?? -Infinity) >= occurrence.at || boardPending(room, key)) return false
    return saveDeferred(room, previous, { key, phase:'pending', adminId:binding.adminId, sessionId,
      promptHash:digest(binding.prompt), scopeHash })
  }

  // The native scheduler flushes this exact Session before committing its
  // reminder receipt. Keep a deferred or board-only Plane reminder out of the
  // group root queue, and save the occurrence at that checkpoint.
  rt.ctx.on('session/flush', session => {
    const pending = nativeCheckpoints.get(session)
    if (!pending) return
    return pending.finally(() => {
      if (nativeCheckpoints.get(session) === pending) nativeCheckpoints.delete(session)
    })
  })
  function deferNativePlaneReview(session, room, binding, entry, reason) {
    const key = JSON.stringify([entry.schedule_id, entry.occurrence_at])
    const scope = planeScopeOf(room)
    const previous = nativeCheckpoints.get(session)
    const pending = Promise.resolve(previous).catch(() => {}).then(async () => {
      const currentRoom = rt.roomOf(room.id)
      // This runs inside the scheduler's delivery lease. Only consult the
      // already verified catalog here, since refreshing it may wait for the lease.
      const currentBinding = rt.managedRoomSchedule?.(entry.schedule_id, session.id)
      if (!currentRoom || !planeLinkedFor(currentRoom) || currentBinding?.roomId !== room.id
        || currentBinding.adminId !== binding.adminId || currentBinding.prompt !== binding.prompt
        || planeScopeOf(currentRoom) !== scope) return
      if (disposed || rt.readOnly?.() !== undefined) throw new Error('The deferred Plane occurrence cannot be saved by this host.')
      if (await retainPlaneReview(currentRoom, currentBinding, key, session.id)) {
        retryScheduledReview(currentRoom, currentBinding, key, { durable:true, reason })
      }
    })
    nativeCheckpoints.set(session, pending)
    // A later native flush receives the failure. A scheduler canceled before
    // requesting that flush must not leave an unhandled rejection.
    void pending.catch(() => {})
  }

  rt.ctx.on('schedule/resolve-agent', async (sessionId, next) => {
    const [agent] = await Promise.all([next(), rt.load()])
    // Catalog reads must not edit schedules while DSH owns its delivery lock.
    if (rt.roomOf(sessionId)) await rt.refreshRoomScheduleBindings?.()
    let skipped = false
    return new Proxy(agent, { get(target, property) {
      if (property === 'followup') return message => {
        const frame = reminder(message)
        const ordinary = frame?.entries.some(entry => !known(entry.schedule_id))
        const remaining = frame ? keepEntries(message, frame, entry => {
          if (!known(entry.schedule_id)) return true
          const binding = bindingFor(entry, sessionId)
          if (!binding) return false
          const room = rt.roomOf(binding.roomId)
          if (room) supersedeRetry(room.id, Date.parse(entry.occurrence_at))
          const occupied = ordinary || busy(room, message.id)
          if (room && planeLinkedFor(room) && rt.readOnly?.() === undefined && (binding.actionWake || occupied || !room.goal)) {
            // A board-only pre-step would open an empty root turn and could
            // leave later ordinary input parked while its Plane read waits.
            const reason = ordinary ? 'competing-traffic' : occupied ? 'room-busy' : binding.actionWake ? 'action-wake' : 'board-only'
            deferNativePlaneReview(target.session, room, binding, entry, reason)
            return false
          }
          if (occupied) retryScheduledReview(room, binding, JSON.stringify([entry.schedule_id, entry.occurrence_at]))
          return !occupied
        }) : message
        skipped = !remaining
        if (remaining) target.followup(remaining)
      }
      if (property === 'whenIdle' && skipped) return () => Promise.resolve()
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    } })
  }, { prepend: true })

  async function checkBoardWithoutGoal(room, binding, key, messageId, root) {
    const [scheduleId, occurrenceAt] = JSON.parse(key)
    const openingSessionId = messageId === undefined ? undefined : root.id
    const planeLinked = rt.hasPlaneBoardAssociation?.(room.id) === true
    let deferred = room.scheduledPlaneReview
    const projectId = planeLinked ? rt.planeRoomProjectId?.(room.id) : undefined
    const planeScope = planeLinked ? rt.planeRoomReviewScope?.(room.id) : undefined
    const blocker = target => {
      const active = rt.managedRoomSchedule?.(scheduleId, root.id)
      const occurrence = room.scheduledReviewOccurrence
      if (disposed || rt.readOnly?.() !== undefined || active?.roomId !== room.id
        || active.adminId !== binding.adminId || active.prompt !== binding.prompt
        || rt.roomOf(room.id) !== room || room.admin !== binding.adminId || room.goal
        || rt.sessionOfRoom(room) !== root.id || occurrence?.key !== key || occurrence.outcome !== 'no-goal'
        || (rt.hasPlaneBoardAssociation?.(room.id) === true) !== planeLinked
        || (planeLinked && rt.planeRoomReviewScope?.(room.id) !== planeScope)
        || (planeLinked && (room.scheduledPlaneReview !== deferred || !matchesDeferred(room, binding, key, root.id, deferred)))
        || (target !== undefined && room.sessions?.[binding.adminId] !== target)) return 'invalid'
      if (busy(room, messageId, openingSessionId)) return 'busy'
    }
    const beforeResolve = blocker()
    if (beforeResolve) return beforeResolve
    const target = await rt.ensureGroupTaskSession(room.id, binding.adminId)
    if (!target) return 'invalid'
    const beforeRead = blocker(target)
    if (beforeRead) return beforeRead
    let evidence = ''
    let boardResult
    let planeSnapshot
    const exchangeId = createHash('sha256').update(JSON.stringify([room.id,key])).digest('hex')
    if (planeLinked) {
      try {
        const snapshot = await rt.planeRoomReviewSnapshot(room.id, AbortSignal.timeout(45_000))
        if (snapshot.projectId !== projectId) return 'invalid'
        if (binding.actionWake && snapshot.inventory?.terminalWorkItemIds?.has(binding.actionWake.taskId)) return 'invalid'
        planeSnapshot = snapshot
        boardResult = `plane-read open=${snapshot.open} included=${snapshot.items.length}`
        const batch = rt.previewPlanePatrolCoverage?.(room.id, exchangeId, snapshot, { taskId:binding.actionWake?.taskId })
        evidence = '\n\n本轮由宿主只读拉取当前关联 Plane 的未结工作项。用 board_task show 核实本轮清单的原卡及最新评论。\n'
          + JSON.stringify({ open: snapshot.open, items: batch?.items ?? snapshot.items, ...(batch?.outside ? { nextRounds: batch.outside } : {}) })
      } catch (error) {
        const code = typeof error?.code === 'string' && /^[a-z/-]{1,40}$/.test(error.code) ? error.code : 'unavailable'
        boardResult = `plane-read-failed code=${code}`
        evidence = code === 'rate-limited'
          ? '\n\n本轮 Plane 限流。先核实已有交接及授权，保留看板状态未知；等下一轮再读取，不要立即重试。'
          : '\n\n本轮宿主没有取得当前 Plane 卡片。先用 board_task list 核对；若仍读不到，明确记录未能核对的内容及原因，不能判为没有未结工作。'
      }
    }
    const beforeSend = blocker(target)
    if (beforeSend) return beforeSend
    const unseen = rt.formatUnseenRoomMessages?.(room, binding.adminId)
    const unseenBlock = unseen?.text
      ? `\n\n自你上次查看以来群内的新消息（按时间，如有待落线、验收或交接请一并处理）：\n${unseen.text}`
      : ''
    const text = '本群尚无群目标。按已有任务看板和授权推进，记录结果或阻碍及负责人；没有可办事项时静默结束。\n' + (binding.instructions ?? binding.prompt)
      + (planeLinked ? `\n\n本轮 room_id=${room.id}。${planeDecisionGuidance(true)}` : '') + evidence + unseenBlock
    const rejected = new Error('The group or its administrator cannot receive the board check now')
    let rejection
    const checkAdmission = () => {
      rejection = blocker(target)
      if (rejection) throw rejected
    }
    // A crash after the fence may have occurred after native enqueue. Only a
    // definite pre-enqueue rejection may make this occurrence retryable again.
    if (planeLinked) {
      if (deferred?.phase !== 'pending') return 'invalid'
      const admitting = { ...deferred, phase:'admitting' }
      if (!await saveDeferred(room, deferred, admitting)) return 'invalid'
      deferred = admitting
    }
    let admitted = false
    try {
      await rt.deliver({ roomId:room.id, toId:binding.adminId, sessionId:target, role:'room', fromName:'DS Bot', text,
        exchangeId, note:'scheduled group board check', shouldEnqueue() { checkAdmission(); return true } }, {
        beforeAdmission: checkAdmission,
        afterAdmission() {
          admitted = true
          if (unseen?.seenSeq > 0) {
            room.seen ??= {}
            if (unseen.seenSeq > (room.seen[binding.adminId] ?? 0)) {
              room.seen[binding.adminId] = unseen.seenSeq
              rt.saveSoon?.()
            }
          }
          if (planeLinked) Promise.resolve(rt.beginPlanePatrolCoverage?.(target, room.id, exchangeId, planeSnapshot,
            { rateLimited:boardResult === 'plane-read-failed code=rate-limited', requireProgress:true,
              ...(binding.actionWake ? { taskId:binding.actionWake.taskId } : {}) }))
            .catch(error => rt.warn?.('ds-bot: Plane patrol state could not be saved for %s: %s', room.id, error?.message || error))
          if (boardResult) rt.noteFailure?.({ level:'info', where:'room-schedule', sessionId:target,
            text:`scheduled Plane board check queued room=${room.id} occurrence=${occurrenceAt} ${boardResult}` })
        },
      })
      if (planeLinked) {
        if (!admitted) {
          warnDeferred(Date.parse(occurrenceAt), 'admitting', 'delivery-outcome-unknown')
          return 'uncertain'
        }
        try { await saveDeferred(room, deferred, { ...deferred, phase:'admitted' }) }
        catch { warnDeferred(Date.parse(occurrenceAt), 'admitting', 'admitted-phase-save-failed') }
      }
      return 'delivered'
    } catch (error) {
      if (error !== rejected) {
        if (!planeLinked) throw error
        const uncertain = error?.delivered !== false
        warnDeferred(Date.parse(occurrenceAt), 'admitting', uncertain ? 'delivery-outcome-unknown' : 'delivery-refused-before-enqueue')
        return uncertain ? 'uncertain' : 'invalid'
      }
      rt.forgetDelivery?.(exchangeId)
      if (planeLinked && rejection === 'busy' && !await saveDeferred(room, deferred, { ...deferred, phase:'pending' })) return 'invalid'
      return rejection
    }
  }

  // A managed reminder that lands together with ordinary room traffic is stripped
  // from that turn. Retry once the room is quiet. Keep only the latest retry for
  // the room; a newer verified tick replaces it across busy periods.
  rt.ctx.effect?.(() => () => {
    disposed = true
    clearInterval(recoveryTimer)
    for (const retry of retriggers.values()) clearTimeout(retry.timer)
    retriggers.clear()
  }, 'ds-bot: managed room schedule retries')
  function supersedeRetry(roomId, at) {
    const pending = retriggers.get(roomId)
    if (pending && pending.at < at) {
      clearTimeout(pending.timer)
      retriggers.delete(roomId)
    }
  }
  function retryScheduledReview(room, binding, key, { tries = 0, boardOnly = false, durable = false, reason } = {}) {
    if (disposed || rt.readOnly?.() !== undefined || !room) return
    const [scheduleId, occurredAt] = JSON.parse(key)
    const at = Date.parse(occurredAt)
    supersedeRetry(room.id, at)
    const pending = retriggers.get(room.id)
    if (pending) {
      if (pending.key === key && boardOnly) pending.boardOnly = true
      return
    }
    if (durable && (reason || tries === 6)) warnDeferred(at, 'pending', reason ?? 'still-busy')
    if (!durable && tries === 6) rt.warn?.('ds-bot: scheduled room review still deferred in %s; rechecking every 90 seconds', room.id)
    const retry = { at, key, boardOnly }
    const current = () => !disposed && retriggers.get(room.id) === retry
    const finish = () => current() && retriggers.delete(room.id)
    retry.timer = setTimeout(() => {
      if (!current()) return
      void (async () => {
        // `load()` may adopt a newer state object between the schedule and this timer.
        // Reusing the captured room or agent would fail the review's object/session
        // identity checks and silently consume every delayed retry as invalid.
        await rt.load()
        await rt.refreshRoomScheduleBindings?.()
        const currentRoom = rt.roomOf(room.id)
        if (!current() || rt.readOnly?.() !== undefined || !currentRoom) return 'invalid'
        const sessionId = rt.sessionOfRoom(currentRoom)
        if (!sessionId) return 'invalid'
        const currentBinding = rt.managedRoomSchedule?.(scheduleId, sessionId)
        if (!currentBinding || currentBinding.roomId !== currentRoom.id
          || currentBinding.adminId !== binding.adminId || currentBinding.prompt !== binding.prompt) return 'invalid'
        const currentAgent = await rt.resolveAgent(sessionId)
        if (!current() || currentAgent?.session?.id !== sessionId) return 'invalid'
        if (durable) {
          if (currentRoom.scheduledPlaneReview?.phase !== 'pending' || !matchesDeferred(currentRoom, currentBinding, key, sessionId)
            || !replayable(currentRoom, key, at)) return 'invalid'
          if (busy(currentRoom)) return 'busy'
        }
        // A no-goal occurrence already owns the durable claim. If the room turns
        // busy before delivery, retry only its board check, never the claim.
        const outcome = retry.boardOnly || (durable && boardPending(currentRoom, key))
          ? 'no-goal' : await rt.runScheduledRoomReview(currentRoom, key, currentAgent, undefined,
            currentBinding.instructions ?? currentBinding.prompt, undefined,
            ...(currentBinding.actionWake ? [{ actionWake:currentBinding.actionWake }] : []))
        if (outcome === 'no-goal') retry.boardOnly = true
        return retry.boardOnly && current() ? checkBoardWithoutGoal(currentRoom, currentBinding, key, undefined, currentAgent) : outcome
      })()
        .then(outcome => {
          if (finish() && (outcome === 'busy' || outcome === 'pending')) {
            retryScheduledReview(room, binding, key, { tries:tries + 1, boardOnly:retry.boardOnly, durable })
          }
        })
        .catch(error => {
          if (!finish()) return
          if (durable) warnDeferred(at, 'pending', 'retry-failed')
          else rt.warn?.('ds-bot: deferred group check in %s failed: %s', room.id, error)
        })
    }, reason === 'action-wake' ? 0 : Math.min(90_000, 15_000 + tries * 15_000))
    retry.timer.unref?.()
    retriggers.set(room.id, retry)
  }

  let recovering = false
  async function recoverDeferredReviews() {
    if (disposed || recovering || rt.readOnly?.() !== undefined) return
    recovering = true
    try {
      await rt.load()
      const waiting = Object.values(rt.state?.rooms ?? {}).flatMap(room => {
        const deferred = room.scheduledPlaneReview
        if (deferred?.phase !== 'pending' || retriggers.has(room.id) || !planeLinkedFor(room)
          || deferred.scopeHash !== planeScopeOf(room)) return []
        const occurrence = occurrenceOf(deferred.key)
        if (!occurrence || !replayable(room, deferred.key, occurrence.at)) return []
        return [{ room, deferred, occurrence }]
      })
      if (!waiting.length) return
      await rt.refreshRoomScheduleBindings?.()
      for (const { room, deferred, occurrence } of waiting) {
        const sessionId = rt.sessionOfRoom(room)
        if (!sessionId || room.scheduledPlaneReview !== deferred || rt.roomOf(room.id) !== room
          || !replayable(room, deferred.key, occurrence.at)) continue
        const binding = rt.managedRoomSchedule?.(occurrence.id, sessionId)
        if (binding?.roomId === room.id && matchesDeferred(room, binding, deferred.key, sessionId)) {
          retryScheduledReview(room, binding, deferred.key, { durable:true, reason:'host-recovery' })
        }
      }
    } catch (error) {
      rt.warn?.('ds-bot: deferred Plane review recovery failed: %s', error)
    } finally { recovering = false }
  }
  const recoveryTimer = setInterval(recoverDeferredReviews, 30_000)
  recoveryTimer.unref?.()

  rt.ctx.on('agent/pre-step', async ({ agent, messages, step, turn }, next) => {
    if (!messages?.some(message => message.source?.kind === 'schedule')) return next()
    await rt.load()
    if (rt.roomOf(agent.id)) await rt.refreshRoomScheduleBindings?.()
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const claimed = new Set(messages.filter(m => m.source?.kind === 'schedule').map(m => m.id))
    const work = [], retained = []
    let changed = false
    for (const message of decision.messages) {
      const frame = claimed.has(message.id) && reminder(message)
      if (!frame) { retained.push(message); continue }
      const remaining = keepEntries(message, frame, entry => {
        if (!known(entry.schedule_id)) return true
        const binding = bindingFor(entry, agent.id)
        if (binding) work.push({ message, entry, binding })
        return false
      })
      if (remaining) retained.push(remaining)
      if (remaining !== message) changed = true
    }
    if (!changed) return decision
    // A native change notice is passive metadata. Preserve unrelated notices in
    // the ordinary turn, and consume the managed timer's own when both arrive.
    const ownChange = message => {
      const id = scheduleChangeId(message)
      return id && rt.managedRoomSchedule?.(id, agent.id)
    }
    if (step !== 1 || retained.some(message => !contextOnly(message) && !ownChange(message))) {
      for (const { entry, binding } of work) {
        const room = rt.roomOf(binding.roomId)
        const key = JSON.stringify([entry.schedule_id, entry.occurrence_at])
        if (await retainPlaneReview(room, binding, key, agent.id)) {
          retryScheduledReview(room, binding, key, { durable:planeLinkedFor(room), reason:'competing-traffic' })
        }
      }
      return { ...decision, messages: retained }
    }
    // All managed reminders in this turn are consumed. Even a recovered batch
    // of ticks for the same room may open at most one administrative check.
    const latest = work.sort((a,b) => Date.parse(b.entry.occurrence_at) - Date.parse(a.entry.occurrence_at))[0]
    if (latest) {
      const { message, entry, binding } = latest
      const room = rt.roomOf(binding.roomId)
      const key = JSON.stringify([entry.schedule_id,entry.occurrence_at])
      if (room) supersedeRetry(room.id, Date.parse(entry.occurrence_at))
      if (await retainPlaneReview(room, binding, key, agent.id)) {
        const durable = planeLinkedFor(room)
        if (!busy(room, message.id, agent.id)) {
          const result = durable && boardPending(room, key) ? 'no-goal'
            : await rt.runScheduledRoomReview(room, key, agent, message.id, binding.instructions ?? binding.prompt, message,
              ...(binding.actionWake ? [{ actionWake:binding.actionWake }] : []))
          // Use this claimed native step for the verified root relay. DSH can
          // park a new followup forever if the opening step returns empty.
          if (result?.outcome === 'admitted' && result.message) {
            return { ...decision, messages: [result.message, ...retained.filter(contextOnly)] }
          }
          if (result === 'busy' || result === 'pending') {
            retryScheduledReview(room, binding, key, { durable, reason:result === 'busy' ? 'room-busy' : 'review-pending' })
          }
          if (result === 'no-goal' && await checkBoardWithoutGoal(room, binding, key, message.id, agent) === 'busy') {
            retryScheduledReview(room, binding, key, { boardOnly:true, durable, reason:'board-admission-busy' })
          }
        } else retryScheduledReview(room, binding, key, { durable, reason:'room-busy' })
      }
    }
    skippedTurns.set(agent.id, turn)
    return { ...decision, messages: [] }
  }, { prepend: true })

  rt.consumeSkippedPatrolTurn = (sessionId, turn) => Number.isSafeInteger(turn) && skippedTurns.get(sessionId) === turn && skippedTurns.delete(sessionId)
  rt.hasPendingRoomReview = (roomId) => {
    if (typeof roomId !== 'string' || roomId === '') return false
    if (retriggers.has(roomId)) return true
    const room = rt.roomOf?.(roomId)
    const deferred = room?.scheduledPlaneReview
    if (deferred?.phase !== 'pending' || !planeLinkedFor(room) || deferred.scopeHash !== planeScopeOf(room)) return false
    const occurrence = occurrenceOf(deferred.key)
    return Boolean(occurrence && replayable(room, deferred.key, occurrence.at))
  }
}

// Plugin modules are installed through the shared `install(rt)` contract.
export { installRoomScheduleDelivery as install }
