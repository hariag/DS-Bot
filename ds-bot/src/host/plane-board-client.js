const PAGE_LIMIT = 200
const COMMENT_LIMIT = 10
const COMMENT_PAGE_SIZE = 25
const COMMENT_PAGE_LIMIT = 5
const HTTP_CODES = new Map([[400, 'invalid-request'], [401, 'unauthorized'], [402, 'feature-unavailable'], [403, 'forbidden'], [404, 'not-found'], [405, 'method-not-allowed'], [409, 'conflict'], [429, 'rate-limited']])
const DEPENDENCY_TYPES = new Set(['blocking', 'blocked_by', 'start_before', 'start_after', 'finish_before', 'finish_after'])
const RELATION_TYPES = new Set([...DEPENDENCY_TYPES, 'duplicate', 'relates_to'])
const TRANSIENT_SOCKET_CODES = new Set([
  'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  'ETIMEDOUT', 'EAI_AGAIN',
])

function isTransientSocketError(error) {
  let cur = error
  for (let depth = 0; depth < 4 && cur !== null && typeof cur === 'object'; depth++) {
    if (TRANSIENT_SOCKET_CODES.has(cur.code) || cur.name === 'TimeoutError') return true
    cur = cur.cause
  }
  return false
}

function waitSocketRetry(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(); return }
    const onAbort = () => { clearTimeout(timer); resolve() }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    // The caller is awaiting this read. The backoff can be its last live handle.
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

export class PlaneBoardError extends Error {
  constructor(code, message, { status, uncertain = false, retryAfter } = {}) {
    super(message)
    this.name = 'PlaneBoardError'
    this.code = code
    this.status = status
    this.uncertain = uncertain
    this.retryAfter = retryAfter
  }
}

const invalid = message => new PlaneBoardError('invalid-request', message)
const malformed = (uncertain = false) => new PlaneBoardError('invalid-response', 'Plane returned an unexpected response.', { uncertain })
const routeMissing = error => error instanceof PlaneBoardError && (error.status === 404 || error.status === 405)
const recordId = value => typeof value === 'string' ? value : value?.id
const validSegment = value => typeof value === 'string' && /^[a-z\d][a-z\d_-]{0,127}$/iu.test(value)

function segment(value) {
  if (!validSegment(value)) throw invalid('Invalid Plane resource identifier.')
  return value
}

function requestBody(fields) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw invalid('Supply the fields to write to Plane.')
  if (['workspace', 'workspace_id', 'project', 'project_id'].some(name => Object.hasOwn(fields, name))) {
    throw invalid('A Plane write cannot change its project or workspace.')
  }
  return fields
}

function identifiers(values) {
  if (!Array.isArray(values)) throw invalid('Supply the Plane work item IDs.')
  return [...new Set(values.map(segment))]
}

function retryAfter(value) {
  if (typeof value !== 'string') return undefined
  if (/^\d+$/u.test(value)) return Number(value)
  const time = Date.parse(value)
  return Number.isFinite(time) ? Math.max(0, Math.ceil((time - Date.now()) / 1000)) : undefined
}

export function createPlaneBoardClient({ baseUrl, workspace, projectId, getToken, fetch: fetchPlane = globalThis.fetch, legacy = false } = {}) {
  let origin
  try { origin = new URL(baseUrl) } catch { throw invalid('Invalid Plane server URL.') }
  if (!['https:', 'http:'].includes(origin.protocol) || origin.username || origin.password || origin.search || origin.hash) {
    throw invalid('Invalid Plane server URL.')
  }
  const base = origin.href.replace(/\/+$/u, '')
  const project = segment(projectId)
  const root = `/workspaces/${segment(workspace)}/projects/${project}`
  let workItemRoute
  let routeCheck
  let dependencyRoute
  let blockerRoute

  async function request(parts, { method = 'GET', fields, query, signal, version = 'v1' } = {}) {
    const write = method !== 'GET'
    const path = [root, ...parts.map(segment)].join('/')
    const url = new URL(`${base}/api/${version}${path}/`)
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value != null && ['string', 'number', 'boolean'].includes(typeof value)) url.searchParams.set(key, value)
    }
    if (signal?.aborted) throw new PlaneBoardError('cancelled', 'The Plane request was cancelled.')
    let token
    try { token = await getToken?.() } catch { /* The current credential may be locked. */ }
    if (typeof token !== 'string' || token.trim() === '') throw new PlaneBoardError('credential-unavailable', 'The Plane credential is unavailable.')
    let body
    if (fields !== undefined) {
      try { body = JSON.stringify(fields) } catch { throw invalid('The Plane write fields are invalid.') }
    }
    if (signal?.aborted) throw new PlaneBoardError('cancelled', 'The Plane request was cancelled.')
    const headers = { Accept: 'application/json', 'X-API-Key': token }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    let response
    let timeout
    for (let attempt = 0; attempt < 3; attempt++) {
      timeout = AbortSignal.timeout(15_000)
      try {
        response = await fetchPlane(url, { method, headers, body, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
        break
      } catch (error) {
        if (!write && attempt < 2 && !signal?.aborted && !timeout.aborted && isTransientSocketError(error)) {
          await waitSocketRetry(attempt === 0 ? 200 : 500, signal)
          if (!signal?.aborted && !timeout.aborted) continue
        }
        const cancelled = signal?.aborted === true
        throw new PlaneBoardError(cancelled ? 'cancelled' : 'request-failed', cancelled ? 'The Plane request was cancelled.' : 'Could not reach Plane.', { uncertain: write })
      }
    }
    if (!response?.ok) {
      const status = Number.isInteger(response?.status) ? response.status : undefined
      throw new PlaneBoardError(HTTP_CODES.get(status) ?? 'http-error', status ? `Plane returned HTTP ${status}.` : 'Plane rejected the request.', {
        status, uncertain: write && (status === undefined || status === 408 || status >= 500), retryAfter: retryAfter(response?.headers?.get('Retry-After')),
      })
    }
    if (response.status === 204) return undefined
    try { return await response.json() } catch (error) {
      if (signal?.aborted) throw new PlaneBoardError('cancelled', 'The Plane request was cancelled.', { uncertain: write })
      if (timeout.aborted || error?.name === 'AbortError' || error?.name === 'TimeoutError') {
        throw new PlaneBoardError('request-failed', 'Could not reach Plane.', { uncertain: write })
      }
      throw malformed(write)
    }
  }

  function checkProject(value, write = false) {
    const owner = recordId(value.project_id ?? value.project)
    if (owner !== undefined && owner !== project) throw new PlaneBoardError('scope-mismatch', 'Plane returned a record outside the bound project.', { uncertain: write })
  }

  function record(value, { write = false, expectedId } = {}) {
    if (typeof value?.id !== 'string' || value.id === '' || (expectedId !== undefined && value.id !== expectedId)) throw malformed(write)
    checkProject(value, write)
    return value
  }

  function pageOf(value) {
    if (Array.isArray(value)) return { rows: value }
    if (!Array.isArray(value?.results)) throw malformed()
    if (!value.next_page_results) return { rows: value.results }
    if (typeof value.next_cursor !== 'string' || value.next_cursor === '') throw malformed()
    return { rows: value.results, cursor: value.next_cursor }
  }

  async function list(parts, { filters, signal } = {}, read = record) {
    const rows = new Map()
    const cursors = new Set()
    let cursor
    for (let index = 0; index < PAGE_LIMIT; index++) {
      const result = await request(parts, { query: { ...filters, per_page: 100, cursor }, signal })
      const page = pageOf(result)
      for (const value of page.rows) {
        const item = read(value)
        rows.set(item.id, item)
      }
      cursor = page.cursor
      if (cursor === undefined) return [...rows.values()]
      if (cursors.has(cursor)) throw malformed()
      cursors.add(cursor)
    }
    throw new PlaneBoardError('incomplete-list', 'Plane returned more pages than the task board can safely read.')
  }

  async function resolveWorkItemRoute(signal) {
    if (workItemRoute !== undefined) return workItemRoute
    if (routeCheck === undefined) {
      routeCheck = (async () => {
        const preferred = legacy ? 'issues' : 'work-items'
        for (const route of [preferred, preferred === 'issues' ? 'work-items' : 'issues']) {
          try {
            pageOf(await request([route], { query: { per_page: 1 }, signal }))
            workItemRoute = route
            return route
          } catch (error) {
            if (route !== preferred || !routeMissing(error)) throw error
          }
        }
      })().finally(() => { routeCheck = undefined })
    }
    return routeCheck
  }

  const get = async (parts, id, { signal } = {}) => record(await request([...parts, id], { signal }), { expectedId: id })
  const create = async (parts, fields, { signal } = {}) => record(await request(parts, { method: 'POST', fields: requestBody(fields), signal }), { write: true })
  const update = async (parts, id, fields, { signal } = {}) => record(await request([...parts, id], { method: 'PATCH', fields: requestBody(fields), signal }), { write: true, expectedId: id })

  async function updateModule(id, fields, options) {
    try { return await update(['modules'], id, fields, options) } catch (error) {
      if (error?.code !== 'invalid-response') throw error
      // Some self-hosted v1 versions acknowledge a module PATCH without returning the module.
      const saved = await get(['modules'], id, options)
      if (Object.entries(fields).some(([key, value]) => saved[key] !== value)) throw error
      return saved
    }
  }

  async function listWorkItems(filters, { signal } = {}) {
    return list([await resolveWorkItemRoute(signal)], { filters, signal })
  }

  async function getWorkItem(id, { signal } = {}) {
    segment(id)
    return get([await resolveWorkItemRoute(signal)], id, { signal })
  }

  async function listWorkItemComments(id, { signal, assertScope } = {}) {
    segment(id)
    const preferred = await resolveWorkItemRoute(signal)
    const readPage = (route, cursor) => {
      assertScope?.()
      return request([route, id, 'comments'], { query: { per_page: COMMENT_PAGE_SIZE, order_by: '-created_at', cursor }, signal })
    }
    let route = preferred
    let value
    try {
      value = await readPage(route)
    } catch (error) {
      if (!routeMissing(error)) throw error
      route = preferred === 'issues' ? 'work-items' : 'issues'
      value = await readPage(route)
    }

    const comments = new Map()
    const cursors = new Set()
    let previousCreated = Infinity
    for (let pageIndex = 0; pageIndex < COMMENT_PAGE_LIMIT; pageIndex++) {
      const page = pageOf(value)
      const ordered = !Array.isArray(value)
      if ((ordered ? typeof value.next_page_results !== 'boolean' : pageIndex !== 0)
        || page.rows.length > COMMENT_PAGE_LIMIT * COMMENT_PAGE_SIZE) throw malformed()
      for (const row of page.rows) {
        record(row)
        if (!validSegment(row.id)) throw malformed()
        const parents = [row.work_item_id, row.work_item, row.issue_id, row.issue].filter(parent => parent != null)
        if (parents.length === 0) throw malformed()
        if (parents.some(parent => recordId(parent) !== id) || [row.project_id, row.project].some(owner => owner != null && recordId(owner) !== project)) {
          throw new PlaneBoardError('scope-mismatch', 'Plane returned a comment outside the bound work item.')
        }
        if (row.deleted_at != null || row.hidden_at != null) continue
        const created = typeof row.created_at === 'string' ? Date.parse(row.created_at) : NaN
        if (!Number.isFinite(created) || (ordered && created > previousCreated)) throw malformed()
        if (typeof row.comment_html !== 'string' && row.comment_html !== null && typeof row.comment_stripped !== 'string') throw malformed()
        previousCreated = created
        if (!comments.has(row.id)) comments.set(row.id, { row, created })
      }
      if (page.cursor !== undefined) {
        if (cursors.has(page.cursor)) throw malformed()
        cursors.add(page.cursor)
      }
      if (page.cursor === undefined || comments.size > COMMENT_LIMIT) {
        const newest = [...comments.values()].sort((left, right) => right.created - left.created).slice(0, COMMENT_LIMIT)
        return { comments: newest.map(({ row }) => row), olderOmitted: comments.size > COMMENT_LIMIT }
      }
      if (pageIndex + 1 < COMMENT_PAGE_LIMIT) value = await readPage(route, page.cursor)
    }
    throw new PlaneBoardError('incomplete-list', 'Plane comment pagination exceeded the task board’s read limit.')
  }

  const listModules = (filters, { signal } = {}) => list(['modules'], { filters, signal })
  const listModuleWorkItems = (id, { signal } = {}) => list(['modules', id, 'module-issues'], { signal })
  const listCycles = (filters, { signal } = {}) => list(['cycles'], { filters: { cycle_view: 'all', ...filters }, signal })

  function listCycleWorkItems(id, { signal } = {}) {
    return list(['cycles', id, 'cycle-issues'], { signal }, value => {
      const row = record(value)
      // Some Plane v1 releases return the cycle relationship instead of its work item.
      const issue = row.issue_id ?? row.issue
      if (issue === undefined) return row
      if (row.cycle != null && recordId(row.cycle) !== id) throw malformed()
      if (row.cycle_id != null && row.cycle_id !== id) throw malformed()
      if (typeof issue === 'object' && issue !== null) checkProject(issue)
      return { id: segment(recordId(issue)) }
    })
  }

  async function findExternal(fetchList, externalSource, externalId, options) {
    if (typeof externalSource !== 'string' || !externalSource || typeof externalId !== 'string' || !externalId) throw invalid('Supply both Plane correlation fields.')
    let rows
    try {
      rows = await fetchList({ external_source: externalSource, external_id: externalId }, options)
    } catch (error) {
      if (error?.status !== 404 && error?.code !== 'invalid-response') throw error
      // Some v1 servers treat the query as a detail lookup and return 404 or a single record.
      rows = await fetchList(undefined, options)
    }
    const matching = rows.filter(row => row.external_source === externalSource && row.external_id === externalId)
    if (matching.length > 1) throw new PlaneBoardError('conflict', 'More than one Plane record has this correlation key.')
    return matching[0]
  }

  async function assertWorkItemsInProject(ids, options) {
    for (const id of ids) await getWorkItem(id, options)
  }

  async function addModuleWorkItems(moduleId, values, { preserveExisting = true, signal } = {}) {
    segment(moduleId)
    const ids = identifiers(values)
    if (ids.length === 0) return
    const present = new Set((await listModuleWorkItems(moduleId, { signal })).map(item => item.id))
    const add = ids.filter(id => !present.has(id))
    if (add.length === 0) return
    await assertWorkItemsInProject(add, { signal })
    if (!preserveExisting) return request(['modules', moduleId, 'module-issues'], { method: 'POST', fields: { issues: add }, signal })

    // A v1 module-issues POST may move existing links. Only the additive v2 endpoint preserves them.
    try {
      record(await request(['modules', moduleId], { version: 'v2', signal }), { expectedId: moduleId })
    } catch (error) {
      if (!routeMissing(error)) throw error
      throw new PlaneBoardError('additive-membership-unavailable', 'This Plane server cannot add membership while preserving other modules.')
    }
    return request(['modules', moduleId, 'work-items'], { version: 'v2', method: 'POST', fields: { add }, signal })
  }

  async function getRelations(id, signal, forBlockers = false) {
    segment(id)
    const routes = [
      { version: 'v2', endpoint: 'dependencies' },
      { version: 'v1', endpoint: 'dependencies' },
      { version: 'v1', endpoint: 'relations', deprecated: true },
    ]
    if (forBlockers) routes.push({ version: 'v1', resource: 'issues', endpoint: 'relations' })
    const lookup = async route => {
      const { version, endpoint, deprecated, resource = 'work-items' } = route
      const parts = [resource, id, endpoint]
      const value = await request(parts, { version, signal })
      if (forBlockers) {
        const blockers = blockingLinks(value)
        blockerRoute = route
        return blockers
      }
      dependencyRoute = route
      return { version, parts, deprecated, value }
    }
    const preferred = forBlockers ? blockerRoute : dependencyRoute
    if (preferred !== undefined) {
      try { return await lookup(preferred) } catch (error) {
        if (!forBlockers || !routeMissing(error)) throw error
        throw new PlaneBoardError('relation-route-unavailable', 'Plane could not verify work item dependencies.', { status: error.status })
      }
    }
    for (const route of routes.slice(0, -1)) {
      try { return await lookup(route) } catch (error) { if (!routeMissing(error)) throw error }
    }
    try { return await lookup(routes.at(-1)) } catch (error) {
      if (!forBlockers || !routeMissing(error)) throw error
      throw new PlaneBoardError('relation-route-unavailable', 'Plane could not verify work item dependencies.', { status: error.status })
    }
  }

  function blockingLinks(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.entries(value).some(([kind, links]) => !RELATION_TYPES.has(kind) || !Array.isArray(links))) throw malformed()
    return (value.blocked_by ?? []).map(link => {
      const id = link?.issue_id ?? recordId(link)
      const owner = link?.project_id ?? link?.project
      const projectId = owner == null ? undefined : recordId(owner)
      if (!validSegment(id) || (owner != null && !validSegment(projectId))) throw malformed()
      return { id, ...(projectId === undefined ? {} : { projectId }) }
    })
  }

  function relationMap(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw malformed()
    return Object.fromEntries(Object.entries(value).map(([kind, links]) => {
      if (!Array.isArray(links)) throw malformed()
      const sameProject = links.filter(link => link?.project_id == null || link.project_id === project)
      return [kind, sameProject.map(link => segment(link?.issue_id ?? recordId(link)))]
    }))
  }

  async function readScopedRelations(id, { signal, projectItemIds } = {}) {
    const current = await getRelations(id, signal)
    const relations = relationMap(current.value)
    if (current.version === 'v1' && projectItemIds === undefined) return relations
    const eligible = projectItemIds === undefined ? new Set() : new Set(projectItemIds)
    if (projectItemIds === undefined) {
      for (const relatedId of new Set(Object.values(relations).flat())) {
        try { await getWorkItem(relatedId, { signal }); eligible.add(relatedId) } catch (error) {
          if (error?.status !== 404) throw error
        }
      }
    }
    return Object.fromEntries(Object.entries(relations).map(([kind, ids]) => [kind, ids.filter(relatedId => eligible.has(relatedId))]))
  }

  return {
    getProject: async ({ signal } = {}) => record(await request([], { signal }), { expectedId: project }),
    listStates: ({ signal } = {}) => list(['states'], { signal }),
    listWorkItems,
    getWorkItem,
    listWorkItemComments,
    async createWorkItem(fields, options = {}) { return create([await resolveWorkItemRoute(options.signal)], fields, options) },
    async updateWorkItem(id, fields, options = {}) {
      segment(id)
      return update([await resolveWorkItemRoute(options.signal)], id, fields, options)
    },
    async deleteWorkItem(id, { signal } = {}) {
      segment(id)
      return request([await resolveWorkItemRoute(signal), id], { method: 'DELETE', signal })
    },
    findWorkItemByExternalId: (source, id, options) => findExternal(listWorkItems, source, id, options),
    listModules,
    getModule: (id, options) => get(['modules'], id, options),
    createModule: (fields, options) => create(['modules'], fields, options),
    updateModule,
    findModuleByExternalId: (source, id, options) => findExternal(listModules, source, id, options),
    listModuleWorkItems,
    addModuleWorkItems,
    async removeModuleWorkItem(moduleId, id, { signal } = {}) {
      return request(['modules', moduleId, 'module-issues', id], { method: 'DELETE', signal })
    },
    listCycles,
    getCycle: (id, options) => get(['cycles'], id, options),
    createCycle: (fields, options) => create(['cycles'], fields, options),
    updateCycle: (id, fields, options) => update(['cycles'], id, fields, options),
    findCycleByExternalId: (source, id, options) => findExternal(listCycles, source, id, options),
    listCycleWorkItems,
    async addCycleWorkItems(cycleId, values, { signal } = {}) {
      const issues = identifiers(values)
      if (issues.length === 0) return
      return request(['cycles', cycleId, 'cycle-issues'], { method: 'POST', fields: { issues }, signal })
    },
    async removeCycleWorkItem(cycleId, id, { signal } = {}) {
      return request(['cycles', cycleId, 'cycle-issues', id], { method: 'DELETE', signal })
    },
    listWorkItemRelations: readScopedRelations,
    listWorkItemBlockers: (id, { signal } = {}) => getRelations(id, signal, true),
    async addWorkItemRelations(id, type, values, { signal } = {}) {
      segment(id)
      if (!DEPENDENCY_TYPES.has(type)) throw invalid('Unsupported Plane dependency type.')
      const ids = identifiers(values)
      if (ids.includes(id)) throw invalid('A work item cannot depend on itself.')
      if (ids.length === 0) return
      await assertWorkItemsInProject(ids, { signal })
      const current = await getRelations(id, signal)
      const map = relationMap(current.value)
      const newIds = ids.filter(candidate => !map[type]?.includes(candidate))
      if (newIds.length === 0) return
      const fields = { relation_type: type, [current.deprecated ? 'issues' : 'work_item_ids']: newIds }
      return request(current.parts, { version: current.version, method: 'POST', fields, signal })
    },
    async removeWorkItemRelation(id, relatedId, { signal } = {}) {
      segment(id)
      await getWorkItem(relatedId, { signal })
      const current = await getRelations(id, signal)
      if (!(relationMap(current.value).blocked_by ?? []).includes(relatedId)) return
      if (current.deprecated) {
        return request([...current.parts, 'remove'], { method: 'POST', fields: { related_issue: relatedId }, signal })
      }
      return request([...current.parts, relatedId], { version: current.version, method: 'DELETE', signal })
    },
  }
}
