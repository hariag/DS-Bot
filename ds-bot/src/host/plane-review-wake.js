import { createHash, randomUUID } from 'node:crypto'
import { planeBoardReviewGuidance, planeDecisionGuidance } from './room-schedule-registry.mjs'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const bounded = value => typeof value === 'string' && value.length > 0 && value.length <= 512
const taskIdValid = value => typeof value === 'string' && /^[a-z\d][a-z\d_-]{0,127}$/i.test(value)
const title = 'DSBOT-PLANE-RECHECK'
const promptOf = record => `[DS-Bot Plane review wake ${record.token}]`
const ownsRow = (row, record) => row?.title === title && row.prompt === promptOf(record)
  && row.kind === 'at' && row.target?.kind === 'session' && row.target.sessionId === record.sessionId
  && row.scheduledAt === record.scheduledAt

export function createPlaneReviewWakes(rt, service, { now = Date.now } = {}) {
  let snapshot = new Map(), refreshVersion = 0, serial = Promise.resolve(), timer, stopped = false
  const records = () => rt.state.planeReviewWakes ?? []
  const host = () => {
    const source = service()
    return !stopped && typeof source?.create === 'function' && typeof source?.edit === 'function'
      && typeof source?.catalog === 'function' ? source : undefined
  }
  const roomOf = id => rt.state.rooms[id]
  const scopeOf = id => rt.planeRoomReviewScope?.(id)
  const writeable = () => !stopped && rt.readOnly?.() === undefined
  const currentRoom = record => {
    const room = roomOf(record.roomId)
    const admin = room && rt.botOf(room.admin)
    const scope = scopeOf(record.roomId)
    return room && admin?.id === record.adminId && admin.private !== true && room.members.includes(record.adminId)
      && rt.sessionOfRoom(room) === record.sessionId && typeof scope === 'string' && digest(scope) === record.scopeHash
  }
  const mutate = operation => {
    const result = serial.then(operation)
    serial = result.catch(() => {})
    return result
  }

  async function save(check, replace, ...next) {
    check()
    const before = records()
    const after = [...before.filter(record => record !== replace), ...next]
    rt.state.planeReviewWakes = after
    try { await rt.save({ required: true }) }
    catch (error) {
      if (rt.state.planeReviewWakes === after) rt.state.planeReviewWakes = before
      throw error
    }
    check()
  }

  async function refresh() {
    const source = host()
    if (!source) return
    const version = ++refreshVersion
    const rows = await source.catalog()
    if (source === host() && version === refreshVersion) snapshot = new Map(rows.map(row => [row.id, row]))
    return rows
  }

  function recordFor(id, row = snapshot.get(id)) {
    if (!id) return
    return records().find(record => record.scheduleId === id || (!record.scheduleId && ownsRow(row, record)))
  }
  const known = (id, row) => recordFor(id, row) !== undefined
  function lookup(id, sessionId) {
    const row = snapshot.get(id)
    const record = recordFor(id, row)
    if (!writeable() || !host() || !record || record.retired || record.sessionId !== sessionId
      || !currentRoom(record) || !ownsRow(row, record) || !['active', 'ended'].includes(row.status)) return
    return { roomId:record.roomId, adminId:record.adminId, scheduleId:id, sessionId, prompt:row.prompt, actionWake:record,
      instructions: [
        `复查工作项 ${record.taskId}。从当前 Plane 读取原卡和最新评论，重新核实该动作的授权、依赖、执行条件与现有回执。定时触发只请求复查，不能证明条件已经满足或授权执行。使用 board_task review_plane_work 核对本群可独立推进的工作。`,
        planeBoardReviewGuidance(true), planeDecisionGuidance(true),
      ].join('\n') }
  }

  async function reconcile(source, check) {
    const rows = await refresh()
    check()
    for (let record of records()) {
      check()
      if (!records().includes(record)) continue
      const matches = rows.filter(row => record.scheduleId ? row.id === record.scheduleId : ownsRow(row, record))
      if (matches.length > 1) throw new Error('Ambiguous native Plane review wake')
      let row = matches[0]
      if (row && !record.scheduleId) {
        const bound = { ...record, scheduleId:row.id }
        await save(check, record, bound)
        record = bound
      }
      if (!record.retired && (!currentRoom(record) || (record.scheduleId && !row))) {
        const retired = { ...record, retired:true }
        await save(check, record, retired)
        record = retired
      }
      if (record.retired) {
        // DSH retains receipts and can still deliver a queued event after deletion.
        // Retain the binding for suppression, and only remove an exact owned row.
        if (row && ownsRow(row, record) && row.status === 'active') {
          await source.edit({ id:row.id, expectedUpdatedAt:row.updatedAt ?? null, action:'delete' })
          check()
        }
        continue
      }
      if (!row) {
        const scheduledAt = new Date(Math.max(now() + 1000, record.notBefore)).toISOString()
        if (scheduledAt !== record.scheduledAt) {
          const updated = { ...record, scheduledAt }
          await save(check, record, updated)
          record = updated
        }
        if (!currentRoom(record)) continue
        row = await source.create({ title, prompt:promptOf(record), timing:{ kind:'at', at:record.scheduledAt },
          target:{ kind:'session', sessionId:record.sessionId } })
        check()
        if (!ownsRow(row, record) || !bounded(row.id)) throw new Error('Native Plane review wake could not be confirmed')
      }
      if (!record.scheduleId) await save(check, record, { ...record, scheduleId:row.id })
    }
    await refresh()
  }

  const withWriter = operation => mutate(async () => {
    await rt.load()
    const source = host()
    if (!source || !writeable()) return { status:'unavailable' }
    const lease = rt.homeLockVersion()
    const check = () => {
      if (!writeable() || host() !== source || rt.homeLockVersion() !== lease) throw new Error('The Plane review wake writer changed')
    }
    check()
    return operation(source, check)
  })
  function schedule(delay = 0) {
    if (!host() || !records().length || timer) return
    timer = setTimeout(() => {
      timer = undefined
      withWriter(reconcile).catch(() => {
        if (!stopped) { rt.warn?.('ds-bot: Plane review wake reconciliation will retry'); schedule(30_000) }
      })
    }, delay)
    timer.unref?.()
  }

  async function request({ roomId, projectKey, taskId, actionKey, taskRevision, evidenceKey, notBefore } = {}) {
    if (![roomId, projectKey, actionKey, taskRevision, evidenceKey].every(bounded) || !taskIdValid(taskId)
      || !Number.isSafeInteger(notBefore) || notBefore <= now() || notBefore > 253402300798000) return { status:'unavailable' }
    let intentSaved = false
    return withWriter(async (source, check) => {
      const room = roomOf(roomId)
      const sessionId = room && rt.sessionOfRoom(room)
      if (scopeOf(roomId) !== projectKey || !sessionId || !room?.admin) return { status:'unavailable' }
      const scopeHash = digest(projectKey)
      const action = digest([roomId, scopeHash, taskId, actionKey])
      const evidence = digest([taskRevision, evidenceKey, notBefore])
      const existing = records().find(record => !record.retired && record.action === action)
      const saved = records().find(record => record.action === action && record.evidence === evidence
        && record.sessionId === sessionId && record.adminId === room.admin)
      if (saved?.retired) return { status:'superseded' }
      if (saved?.scheduleId) return { status:'unchanged' }
      if (!saved) {
        const record = { token:randomUUID(), roomId, scopeHash, adminId:room.admin, sessionId, taskId, action, evidence, taskRevision,
          evidenceKey:digest(evidenceKey), notBefore }
        if (!currentRoom(record)) return { status:'unavailable' }
        if (existing) await save(check, existing, { ...existing, retired:true }, record)
        else await save(check, undefined, record)
      }
      intentSaved = true
      await reconcile(source, check)
      const accepted = records().find(record => !record.retired && record.action === action && record.evidence === evidence)
      return { status:accepted?.scheduleId ? 'scheduled' : 'unavailable' }
    }).catch(() => {
      if (!intentSaved) return { status:'unavailable' }
      schedule(30_000)
      return { status:'pending' }
    })
  }

  async function cancel({ roomId, taskId, actionKey, evidenceKey } = {}) {
    if (![roomId, actionKey].every(bounded) || !taskIdValid(taskId)) return { status:'unavailable' }
    return withWriter(async (source, check) => {
      const scope = scopeOf(roomId)
      const action = typeof scope === 'string' && digest([roomId, digest(scope), taskId, actionKey])
      const record = records().find(entry => !entry.retired && entry.action === action
        && (evidenceKey === undefined || entry.evidenceKey === digest(evidenceKey)))
      if (!record) return { status:'unchanged' }
      await save(check, record, { ...record, retired:true })
      await reconcile(source, check)
      return { status:'cancelled' }
    }).catch(() => { schedule(30_000); return { status:'pending' } })
  }

  const off = rt.onSaved?.(() => {
    if (records().some(record => !record.retired && !currentRoom(record))) schedule()
  })
  rt.onHomeDrain?.(() => { stopped = true; clearTimeout(timer); off?.(); return serial })
  return { refresh, known, lookup, request, cancel, schedule }
}
