const MAX_WAITS = 128
const MAX_BLOCKERS = 100
const MAX_REQUESTS_PER_POLL = 4
const TERMINAL = new Set(['completed', 'cancelled'])
const ACTIVE = new Set(['started', 'in_review'])
const ACCEPTED = new Set(['scheduled', 'pending', 'unchanged', 'superseded'])
const bounded = value => typeof value === 'string' && value.length > 0 && value.length <= 512
const itemId = value => typeof value === 'string' && /^[a-z\d][a-z\d_-]{0,127}$/iu.test(value)
const keyOf = ({ roomId, taskId, actionKey }) => JSON.stringify([roomId, taskId, actionKey])
const referenceId = value => typeof value === 'string' ? value : value?.id
const sameScope = (left, right) => left != null && left.projectId === right.projectId
  && left.workspace === right.workspace && left.baseUrl === right.baseUrl

export function installPlaneBlockerWaits(rt, { now = Date.now } = {}) {
  const waits = new Map()
  let stopped = false

  const resolveScope = wait => {
    try { return rt.resolvePlaneBlockerWaitScope?.({ roomId: wait.roomId, projectKey: wait.projectKey }) }
    catch { return undefined }
  }
  const writable = () => !stopped && rt.stopping !== true && rt.readOnly?.() === undefined

  rt.rememberPlaneBlockerWait = ({ roomId, projectKey, taskId, actionKey, taskRevision, evidenceKey, blockers } = {}) => {
    if (!writable() || ![roomId, projectKey, actionKey, taskRevision, evidenceKey].every(bounded) || !itemId(taskId)
      || !Array.isArray(blockers) || blockers.length === 0 || blockers.length > MAX_BLOCKERS
      || !blockers.every(id => itemId(id) && id !== taskId)) return
    const wait = { roomId, projectKey, taskId, actionKey, taskRevision, evidenceKey }
    if (!resolveScope(wait)) return
    const key = keyOf(wait)
    const previous = waits.get(key)
    const ids = [...new Set(blockers)].sort()
    if (previous?.projectKey === projectKey && previous.taskRevision === taskRevision && previous.evidenceKey === evidenceKey
      && ids.length === previous.blockers.length && ids.every((id, index) => id === previous.blockers[index])) return
    waits.delete(key)
    if (waits.size >= MAX_WAITS) {
      const completed = [...waits].find(([, entry]) => entry.sent)?.[0]
      if (completed === undefined) return
      waits.delete(completed)
    }
    waits.set(key, { ...wait, blockers: ids })
  }

  rt.forgetPlaneBlockerWait = (identity = {}) => waits.delete(keyOf(identity))
  rt.onHomeDrain?.(() => { stopped = true; waits.clear() })

  async function observe(inventory, current, bound = current) {
    if (waits.size === 0 || !writable() || !current()) return
    if (typeof rt.requestPlaneReviewWake !== 'function') return
    const items = new Map(inventory.items.map(item => [item.id, item]))
    const groupOf = id => {
      const item = items.get(id)
      const projectId = item?.project_id ?? item?.project
      if (projectId != null && referenceId(projectId) !== inventory.projectId) return undefined
      return String(inventory.states[referenceId(item?.state)]?.group ?? '').toLowerCase()
    }
    let requests = 0
    for (const [key, wait] of Array.from(waits)) {
      if (!writable() || !current()) return
      if (wait !== waits.get(key)) continue
      const scope = resolveScope(wait)
      if (!scope) { waits.delete(key); continue }
      if (!sameScope(scope, inventory)) continue
      const taskGroup = groupOf(wait.taskId)
      if (!items.has(wait.taskId) || TERMINAL.has(taskGroup)) { waits.delete(key); continue }
      if (wait.sent || wait.inFlight || requests >= MAX_REQUESTS_PER_POLL || !ACTIVE.has(taskGroup)
        || !wait.blockers.every(id => groupOf(id) === 'completed')) continue
      requests++
      wait.inFlight = true
      const { roomId, projectKey, taskId, actionKey, taskRevision, evidenceKey } = wait
      const request = { roomId, projectKey, taskId, actionKey, taskRevision, evidenceKey }
      try {
        const result = await rt.requestPlaneReviewWake({ ...request, notBefore: now() + 1_000 })
        // A pending request is already owned by the native scheduler's reconciliation.
        if (ACCEPTED.has(result?.status)) {
          if (wait === waits.get(key) && writable() && bound() && sameScope(resolveScope(wait), inventory)) wait.sent = true
          else await rt.cancelPlaneReviewWake?.(request)
        }
      } catch { /* The next fresh poll can retry a wake without a receipt. */ }
      finally { wait.inFlight = false }
      if (wait === waits.get(key) && !wait.sent) {
        if (resolveScope(wait)) { waits.delete(key); waits.set(key, wait) }
        else waits.delete(key)
      }
    }
  }

  return observe
}
