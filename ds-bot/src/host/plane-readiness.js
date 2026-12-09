// The inventory comes from the linked project. A missing entry cannot establish
// the blocker’s state or project, and must never trigger an unscoped lookup.
const KNOWN_STATES = new Set(['backlog', 'unstarted', 'started', 'in_review', 'completed', 'cancelled'])
const READ_ERRORS = new Set(['cancelled', 'credential-unavailable', 'forbidden', 'http-error',
  'invalid-response', 'rate-limited', 'relation-route-unavailable', 'request-failed', 'unauthorized'])
const MAX_BLOCKERS = 100
const unavailable = (reason, blockers = []) => ({ status: 'unavailable', reason, blockers })
const referenceId = value => typeof value === 'string' ? value : value?.id
const projectOf = value => referenceId(value?.projectId ?? value?.project_id ?? value?.project)

export function planeOwnerRoles(description) {
  const plain = String(description ?? '').replace(/<[^>]+>/g, ' ')
  const field = /负责人\s*[：:]\s*([^，,；;。<\n]+)/u.exec(plain)?.[1]
    ?? /主责(?:为|\s*[：:]|\s+)(?!\s*(?:与复核|与归档|模块))([^，,；;。<\n]+)/u.exec(plain)?.[1]
    ?? ''
  return field.trim().split(/依赖|\s{2,}/u)[0].split(/[/／、]/u)
    .map(role => role.split(/[（(]/u)[0].trim()).filter(Boolean)
}

export function assessPlaneBlockers(blockers, { projectId, itemById, stateGroupOf }) {
  if (!Array.isArray(blockers) || blockers.length > MAX_BLOCKERS) return unavailable('invalid-blockers')
  const pending = new Set()
  const missing = new Set()
  for (const link of blockers) {
    const id = link?.id
    if (typeof id !== 'string' || id === '') return unavailable('invalid-blockers')
    const item = itemById.get(id)
    const source = projectOf(link)
    const owner = projectOf(item)
    if ((source !== undefined && source !== projectId) || (owner !== undefined && owner !== projectId)) {
      return { status: 'out-of-project', blockers: [] }
    }
    const group = item === undefined ? undefined : stateGroupOf(item)
    if (!KNOWN_STATES.has(group)) missing.add(id)
    else if (group !== 'completed') pending.add(id)
  }
  if (missing.size > 0) return unavailable('unverified-blockers', [...missing])
  if (pending.size > 0) return { status: 'incomplete', blockers: [...pending] }
  return { status: 'ready', blockers: [] }
}

export async function checkPlaneReadiness(id, { readBlockedBy, signal, ...scope }) {
  if (!scope.itemById.has(id)) return unavailable('unverified-work-item')
  if (signal?.aborted) return unavailable('cancelled')
  try {
    const blockers = await readBlockedBy(id, { signal })
    return signal?.aborted ? unavailable('cancelled') : assessPlaneBlockers(blockers, scope)
  } catch (error) {
    if (error?.code === 'scope-mismatch') return { status: 'out-of-project', blockers: [] }
    const reason = READ_ERRORS.has(error?.code) ? error.code : 'request-failed'
    const result = unavailable(reason)
    if (reason === 'rate-limited' && Number.isFinite(error.retryAfter) && error.retryAfter >= 0) result.retryAfter = error.retryAfter
    return result
  }
}
