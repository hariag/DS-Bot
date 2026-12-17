import { createHash } from 'node:crypto'
import { createPlaneBoardClient, PlaneBoardError } from './plane-board-client.js'
import { checkPlaneReadiness, planeOwnerRoles } from './plane-readiness.js'

const source = 'ds-bot-board'
const revision = values => createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 24)
const statuses = new Set(['backlog', 'planned', 'in-progress', 'paused', 'completed', 'cancelled'])
const priorities = new Set(['none', 'low', 'medium', 'high', 'urgent'])
const historicalMembership = /(?:^|\n\n)\[DS Bot cancelled release work items: ([a-z\d_,\-]+)\]$/i
const escapeHtml = value => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])
const asHtml = value => `<p>${escapeHtml(value).replaceAll('\n', '<br>')}</p>`
const plainText = value => value.replace(/<br\s*\/?\s*>|<\/p>/gi, '\n').replace(/<[^>]*>/g, '')
  .replace(/&(nbsp|amp|lt|gt|quot|#39);/gi, (_, code) => ({ nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[code.toLowerCase()]).trim()
const stateId = item => typeof item.state === 'string' ? item.state : item.state_id ?? item.state?.id
const cycleId = item => item.cycle_id ?? (typeof item.cycle === 'string' ? item.cycle : item.cycle?.id)
const keyOf = binding => JSON.stringify([binding.baseUrl, binding.workspace, binding.id])
const connectionKeyOf = binding => JSON.stringify([keyOf(binding), binding.tokenName, binding.legacy === true])
const recordId = value => typeof value === 'string' && /^[a-z\d][a-z\d_-]{0,127}$/i.test(value)
const datePattern = /^\d{4}-\d{2}-\d{2}$/u
const count = value => Number.isSafeInteger(value) && value >= 0
const maximumCommentBody = 16_000
const maximumCommentText = 1_200

function commentTimestamp(value) {
  const timestamp = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : undefined
}

function commentView(comment) {
  const { id, comment_html: html, comment_stripped: stripped } = comment
  const fromHtml = typeof html === 'string' && html.trim() !== ''
  const content = (fromHtml ? html : stripped) ?? ''
  const snippet = content.slice(0, maximumCommentBody)
  const text = fromHtml ? plainText(snippet
    .replace(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu, '')
    .replace(/<\/?[^<>]*$/u, '')
    .replace(/<\/(?:div|li|blockquote|h[1-6])>/giu, '\n')) : snippet
  const characters = Array.from(text.replace(/[\p{Cc}\p{Bidi_Control}]/gu, char => char === '\n' || char === '\t' ? char : '').trim())
  const author = comment.actor_id ?? comment.actor ?? comment.created_by_id ?? comment.created_by
  const authorId = typeof author === 'string' ? author : author?.id
  const updatedAt = commentTimestamp(comment.edited_at ?? comment.updated_at)
  return {
    id, createdAt: commentTimestamp(comment.created_at),
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(recordId(authorId) ? { authorId } : {}),
    text: characters.slice(0, maximumCommentText).join(''),
    ...(content.length > maximumCommentBody || characters.length > maximumCommentText ? { truncated: true } : {}),
  }
}

function boardError(message, code = 'bot/invalid') {
  return Object.assign(new Error(message), { code })
}

function textField(value, name, maximum, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && value.trim() === '') || value.length > maximum) {
    throw boardError(`Enter a valid ${name}.`)
  }
  return value.trim()
}

function ids(value = []) {
  if (!Array.isArray(value) || value.length > 100 || !value.every(recordId)) throw boardError('Choose valid work items from this project.')
  return [...new Set(value)]
}

function civilDate(value) {
  if (typeof value !== 'string' || !datePattern.test(value) || value.startsWith('0000-')) return null
  const date = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value) ? value : null
}

function readDate(value, dateFormat) {
  const day = civilDate(typeof value === 'string' ? value.slice(0, 10) : value)
  if (day === null || value.length === 10 || dateFormat === undefined) return day
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) return day
  const parts = Object.fromEntries(dateFormat.formatToParts(timestamp).map(({ type, value: part }) => [type, part]))
  return `${parts.year.padStart(4, '0')}-${parts.month}-${parts.day}`
}

function dateField(value, name) {
  if (value === null || value === '') return null
  const day = civilDate(value)
  if (day === null) throw boardError(`Enter a valid ${name} (YYYY-MM-DD).`)
  return day
}

function dateFields(fields, body, current, { endField, endKey, paired = false }) {
  if (body.startDate === undefined && body[endField] === undefined) return
  const start = body.startDate === undefined ? current?.startDate ?? null : dateField(body.startDate, 'start date')
  const endName = paired ? 'end date' : 'target date'
  const end = body[endField] === undefined ? current?.[endField] ?? null : dateField(body[endField], endName)
  if (paired && (start === null) !== (end === null)) throw boardError('Enter both cycle dates or leave both blank for a draft.')
  if (start !== null && end !== null && start > end) throw boardError(`The start date must be on or before the ${endName}.`)
  if (paired) {
    if (current?.startDate === start && current[endField] === end) return
    // Plane normalizes dated cycles to project-local boundaries when both dates are supplied.
    fields.start_date = start === null ? null : `${start}T00:00:00Z`
    fields[endKey] = end === null ? null : `${end}T00:00:00Z`
    return
  }
  if (body.startDate !== undefined) fields.start_date = start
  if (body[endField] !== undefined) fields[endKey] = end
}

function projectsUrl(project) {
  const root = project.baseUrl === 'https://api.plane.so' ? 'https://app.plane.so' : project.baseUrl
  return `${root}/${encodeURIComponent(project.workspace)}/projects/${encodeURIComponent(project.id)}`
}

function publicProject(binding) {
  return { id: binding.id, name: binding.name, identifier: binding.identifier, workspace: binding.workspace, url: projectsUrl(binding) }
}

function taskRevision(item, dependencies) {
  return revision([item.id, item.updated_at, item.name, item.description_html ?? item.description, stateId(item), item.priority,
    item.start_date, item.target_date, cycleId(item), [...dependencies].sort()])
}

function taskView(item, states, project, dependencies) {
  const state = stateId(item)
  const description = item.description_stripped ?? (typeof item.description_html === 'string' ? plainText(item.description_html) : item.description)
  return {
    id: item.id, identifier: item.identifier ?? (item.sequence_id == null ? item.id : `${project.identifier}-${item.sequence_id}`),
    title: item.name, description: typeof description === 'string' ? description : '',
    stateId: state, statusGroup: states.get(state)?.group ?? 'unknown', priority: item.priority ?? 'none',
    startDate: readDate(item.start_date), targetDate: readDate(item.target_date),
    ...(recordId(cycleId(item)) ? { cycleId: cycleId(item) } : {}),
    ...(dependencies === undefined ? {} : { revision: taskRevision(item, dependencies), dependencies }),
    url: `${project.url}/issues/${encodeURIComponent(item.id)}`,
  }
}

function cycleView(cycle, project, dateFormat, members) {
  const taskIds = members?.map(item => item.id).sort()
  return {
    id: cycle.id, name: cycle.name, description: typeof cycle.description === 'string' ? cycle.description : '',
    startDate: readDate(cycle.start_date, dateFormat), endDate: readDate(cycle.end_date, dateFormat),
    url: `${project.url}/cycles/${encodeURIComponent(cycle.id)}`,
    ...(count(cycle.total_issues) ? { totalItems: cycle.total_issues } : {}),
    ...(count(cycle.completed_issues) ? { completedItems: cycle.completed_issues } : {}),
    ...(taskIds === undefined ? {} : {
      revision: revision([cycle.id, cycle.updated_at, cycle.name, cycle.description, cycle.start_date, cycle.end_date, taskIds]), taskIds,
    }),
  }
}

function releaseView(module, items, project) {
  const description = typeof module.description === 'string' ? module.description : ''
  const saved = module.status === 'cancelled' ? description.match(historicalMembership) : null
  const taskIds = items === undefined ? undefined : [...new Set([...items.map(item => item.id), ...(saved?.[1].split(',') ?? [])])].sort()
  return {
    id: module.id, name: module.name, description: saved === null ? description : description.slice(0, saved.index),
    status: module.status,
    ...(taskIds === undefined ? {} : { revision: revision([module.id, module.updated_at, module.name, description, module.status, taskIds]), taskIds }),
    url: `${project.url}/modules/${encodeURIComponent(module.id)}`,
  }
}

async function mapBatches(rows, callback) {
  const result = []
  for (let cursor = 0; cursor < rows.length; cursor += 8) {
    result.push(...await Promise.all(rows.slice(cursor, cursor + 8).map(callback)))
  }
  return result
}

function checkRevision(expected, observed) {
  if (expected !== observed) throw boardError('This Plane record changed. Refresh the board before saving.', 'bot/refused')
}

export function install(rt, { createClient = createPlaneBoardClient } = {}) {
  const writes = new Map()
  const remoteClients = new Map()

  function bindingOf(scope) {
    if (scope?.kind !== 'room' || !recordId(scope.id) || !rt.roomOf(scope.id)) {
      throw boardError('Open an active project group to use its Plane board.', 'bot/not-found')
    }
    return rt.planeBoardBinding(scope.id)
  }

  function clients(binding) {
    const { baseUrl, workspace, id: projectId, tokenName, legacy } = binding
    const key = connectionKeyOf(binding)
    let client = remoteClients.get(key)
    if (client === undefined) {
      client = createClient({ baseUrl, workspace, projectId, legacy, getToken: () => rt.secretValue(tokenName) })
      if (remoteClients.size >= 16) remoteClients.delete(remoteClients.keys().next().value)
      remoteClients.set(key, client)
    }
    return client
  }

  async function dependenciesOf(api, id, options) {
    try { return (await api.listWorkItemRelations(id, options)).blocked_by ?? [] } catch (error) {
      if (error?.status === 404 || error?.status === 405) return []
      throw error
    }
  }

  function requireBinding(scope, projectId, key) {
    const binding = bindingOf(scope)
    if (binding === undefined || (projectId !== undefined && binding.id !== projectId) || (key !== undefined && keyOf(binding) !== key)) {
      throw boardError('This group’s Plane project changed. Reopen the board before saving.', 'bot/refused')
    }
    return binding
  }

  async function listCycles(api, options) {
    try { return await api.listCycles(undefined, options) } catch (error) {
      if (error?.status !== 404 && error?.status !== 405) throw error
      throw new PlaneBoardError('feature-unavailable', 'Cycles are unavailable for this Plane project.')
    }
  }

  async function cycleDateFormat(api, options) {
    let project
    try { project = await api.getProject(options) } catch (error) {
      if (error?.status !== 404 && error?.status !== 405) throw error
    }
    if (project?.cycle_view === false) throw new PlaneBoardError('feature-unavailable', 'Cycles are disabled for this Plane project.')
    if (typeof project?.timezone !== 'string' || project.timezone.length === 0) return undefined
    try {
      return new Intl.DateTimeFormat('en-US', { timeZone: project.timezone, year: 'numeric', month: '2-digit', day: '2-digit' })
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
    }
  }

  async function readCycle(api, binding, id, options) {
    const cycle = await api.getCycle(id, options)
    if (binding.legacy && !(await listCycles(api, options)).some(record => record.id === id)) {
      throw boardError('This cycle is unavailable in the bound Plane project.', 'bot/not-found')
    }
    return cycle
  }

  async function view(binding, signal, summary = false, includePatrolSnapshot = false) {
    const api = clients(binding)
    const project = publicProject(binding)
    const options = { signal }
    const [items, states, modules] = await Promise.all([
      api.listWorkItems(undefined, options), api.listStates(options), includePatrolSnapshot ? [] : api.listModules(undefined, options),
    ])
    const stateById = new Map(states.map(item => [item.id, item]))
    const publicStates = states.map(({ id, name, group }) => ({ id, name, group }))
    if (summary) return {
      project, states: publicStates,
      tasks: items.map(item => taskView(item, stateById, project)),
      releases: modules.map(module => releaseView(module, undefined, project)),
      ...(includePatrolSnapshot ? { patrolSnapshot: reviewSnapshot(binding, items, stateById) } : {}),
    }
    const projectItemIds = new Set(items.map(item => item.id))
    const [tasks, releases] = await Promise.all([
      mapBatches(items, async item => {
        const dependencies = await dependenciesOf(api, item.id, { ...options, projectItemIds })
        return taskView(item, stateById, project, dependencies)
      }),
      mapBatches(modules, async module => releaseView(module, await api.listModuleWorkItems(module.id, options), project)),
    ])
    return { project, tasks, releases, states: publicStates }
  }

  async function detail(binding, { type, id }, signal, { assertCommentScope, inventory } = {}) {
    if (!recordId(id) || !['tasks', 'releases', 'cycles'].includes(type)) throw boardError('Choose a valid Plane record.')
    const api = clients(binding)
    const project = publicProject(binding)
    const options = { signal }
    if (type === 'tasks') {
      const scoped = inventory?.projectItemIds instanceof Set && inventory.states instanceof Map ? inventory : undefined
      const unavailable = () => boardError('This work item is unavailable in the bound Plane project.', 'bot/not-found')
      if (scoped !== undefined && !scoped.projectItemIds.has(id)) throw unavailable()
      const [projectItemIds, stateById, item] = await Promise.all([
        scoped?.projectItemIds ?? api.listWorkItems(undefined, options).then(items => new Set(items.map(record => record.id))),
        scoped?.states ?? api.listStates(options).then(states => new Map(states.map(state => [state.id, state]))),
        api.getWorkItem(id, options),
      ])
      if (!projectItemIds.has(id)) throw unavailable()
      if (scoped !== undefined && (item?.id !== id
        || [item.project_id, item.project].some(owner => owner != null && (typeof owner === 'string' ? owner : owner.id) !== binding.id))) {
        throw new PlaneBoardError('scope-mismatch', 'Plane returned a work item outside the bound project.')
      }
      assertCommentScope?.()
      const dependencies = await dependenciesOf(api, id, { ...options, projectItemIds })
      const task = taskView(item, stateById, project, dependencies)
      if (assertCommentScope === undefined) return task
      assertCommentScope()
      const { comments, olderOmitted } = await api.listWorkItemComments(id, { signal, assertScope: assertCommentScope })
      return { ...task, commentEvidence: {
        source: 'plane', projectId: binding.id, workItemId: id, workItemRevision: task.revision,
        readAt: new Date().toISOString(), comments: comments.map(commentView), olderOmitted,
      } }
    }
    if (type === 'cycles') {
      const [cycle, dateFormat] = await Promise.all([readCycle(api, binding, id, options), cycleDateFormat(api, options)])
      return cycleView(cycle, project, dateFormat, await api.listCycleWorkItems(id, options))
    }
    const module = await api.getModule(id, options)
    if (binding.legacy && !(await api.listModules(undefined, options)).some(record => record.id === id)) {
      throw boardError('This release is unavailable in the bound Plane project.', 'bot/not-found')
    }
    return releaseView(module, await api.listModuleWorkItems(id, options), project)
  }

  async function command(body, binding, guard) {
    const api = clients(binding)
    const project = publicProject(binding)
    const operationId = textField(body.operationId, 'operation ID', 180)
    const update = async (write, ...args) => { guard(); return write(...args) }

    async function taskFields(states, item, dependencies) {
      const fields = {}
      if (body.title !== undefined || item === undefined) fields.name = textField(body.title, 'work item title', 255)
      if (body.description !== undefined) fields.description_html = asHtml(textField(body.description, 'work item description', 16000, true))
      dateFields(fields, body, item === undefined ? undefined : {
        startDate: readDate(item.start_date), targetDate: readDate(item.target_date),
      }, { endField: 'targetDate', endKey: 'target_date' })
      if (body.priority !== undefined) {
        if (!priorities.has(body.priority)) throw boardError('Choose a valid Plane priority.')
        fields.priority = body.priority
      }
      if (body.stateId !== undefined) {
        const state = states.get(body.stateId)
        if (!state) throw boardError('Choose a state from this Plane project.')
        if (state.group === 'completed') {
          const blockers = await mapBatches(dependencies, id => api.getWorkItem(id))
          if (blockers.some(blocker => states.get(stateId(blocker))?.group !== 'completed')) {
            throw boardError('Finish the blocking Plane work items first.', 'bot/refused')
          }
        }
        fields.state = state.id
      }
      return fields
    }

    async function validateDependencies(itemId, dependencies) {
      const checked = new Set()
      const pending = [...dependencies]
      while (pending.length > 0) {
        const id = pending.pop()
        if (id === itemId) throw boardError('This would create a circular dependency.')
        if (checked.has(id)) continue
        if (checked.size >= 2000) throw boardError('The Plane dependency graph is too large to verify.', 'bot/refused')
        checked.add(id)
        await api.getWorkItem(id)
        if (itemId !== undefined) pending.push(...await dependenciesOf(api, id))
      }
    }

    async function modifyTask() {
      const states = new Map((await api.listStates()).map(item => [item.id, item]))
      const create = body.type === 'task-create'
      let item = create ? await api.findWorkItemByExternalId(source, operationId) : await api.getWorkItem(body.taskId)
      const previous = item === undefined ? [] : await dependenciesOf(api, item.id)
      if (!create) checkRevision(body.expectedRevision, taskRevision(item, previous))
      const dependencies = body.dependencies === undefined ? previous : ids(body.dependencies)
      if (body.dependencies !== undefined) await validateDependencies(item?.id, dependencies)
      const fields = await taskFields(states, create ? undefined : item, dependencies)
      const remove = !create && body.dependencies !== undefined ? previous.filter(id => !dependencies.includes(id)) : []
      const add = dependencies.filter(id => !previous.includes(id))
      const fieldsChanged = Object.keys(fields).length > 0
      let acknowledged = false
      const writeTask = async (write, ...args) => {
        const result = await update(write, ...args)
        acknowledged = true
        return result
      }
      try {
        if (item === undefined) item = await writeTask(api.createWorkItem, { ...fields, external_source: source, external_id: operationId })
        for (const old of remove) await writeTask(api.removeWorkItemRelation, item.id, old)
        if (add.length > 0) await writeTask(api.addWorkItemRelations, item.id, 'blocked_by', add)
        if (!create && fieldsChanged) await writeTask(api.updateWorkItem, item.id, fields)
      } catch (error) {
        // A lost response can hide a successful first write, even before any acknowledgement.
        if (!acknowledged && error?.uncertain !== true) throw error
        // These are separate provider writes. A compensating write could undo someone else's change.
        throw new PlaneBoardError('partial-write', 'Some work item changes may already be saved. Review the updated board, then reopen the item before saving again.', {
          status: error?.status, uncertain: true,
        })
      }
      if (fieldsChanged || add.length > 0 || remove.length > 0) {
        // Plane's write serializer can omit fields that the board hashes for edits.
        guard()
        try { item = await api.getWorkItem(item.id) } catch (error) {
          throw new PlaneBoardError('readback-failed', 'Plane did not confirm the saved work item. Refresh the board before retrying.', {
            status: error?.status, uncertain: true,
          })
        }
      }
      return taskView(item, states, project, dependencies)
    }

    async function modifyCycle() {
      const dateFormat = await cycleDateFormat(api)
      const create = body.type === 'cycle-create'
      const fields = {}
      if (create || body.name !== undefined) fields.name = textField(body.name, 'cycle name', 255)
      if (body.description !== undefined) fields.description = textField(body.description, 'cycle description', 16000, true)
      const dateOptions = { endField: 'endDate', endKey: 'end_date', paired: true }
      if (create) {
        dateFields(fields, body, undefined, dateOptions)
        let cycle = await api.findCycleByExternalId(source, operationId)
        if (cycle === undefined) {
          try {
            cycle = await update(api.createCycle, { ...fields, external_source: source, external_id: operationId })
            return cycleView(cycle, project, dateFormat, [])
          } catch (error) {
            if (error?.status !== 409 && error?.uncertain !== true) throw error
            cycle = await api.findCycleByExternalId(source, operationId)
            if (cycle === undefined) throw error
          }
        }
        return cycleView(cycle, project, dateFormat, await api.listCycleWorkItems(cycle.id))
      }

      const id = body.cycleId
      if (!recordId(id)) throw boardError('Choose a valid Plane cycle.')
      const cycle = await readCycle(api, binding, id)
      const members = await api.listCycleWorkItems(id)
      const current = cycleView(cycle, project, dateFormat, members)
      checkRevision(body.expectedRevision, current.revision)
      if (body.type === 'cycle-update') {
        dateFields(fields, body, current, dateOptions)
        if (Object.keys(fields).length === 0) return current
        const saved = await update(api.updateCycle, id, fields)
        return cycleView(saved, project, dateFormat, members)
      }

      const add = ids(body.add)
      const remove = ids(body.remove)
      if (remove.some(itemId => add.includes(itemId))) throw boardError('A work item cannot be both added and removed.')
      const present = new Set(current.taskIds)
      const attach = add.filter(itemId => !present.has(itemId))
      const detach = remove.filter(itemId => present.has(itemId))
      if (attach.length === 0 && detach.length === 0) return current
      const projectItemIds = new Set((await api.listWorkItems()).map(item => item.id))
      if ([...attach, ...detach].some(itemId => !projectItemIds.has(itemId))) {
        throw boardError('Choose valid work items from this project.')
      }
      if (attach.length > 0) await update(api.addCycleWorkItems, id, attach)
      for (const itemId of detach) await update(api.removeCycleWorkItem, id, itemId)
      const [saved, savedMembers] = await Promise.all([api.getCycle(id), api.listCycleWorkItems(id)])
      return cycleView(saved, project, dateFormat, savedMembers)
    }

    async function addMembers(module, add) {
      if (add.length === 0) return
      try { await update(api.addModuleWorkItems, module.id, add) } catch (error) {
        if (error?.code !== 'additive-membership-unavailable') throw error
        const modules = await api.listModules()
        for (const other of modules.filter(record => record.id !== module.id)) {
          const existing = await api.listModuleWorkItems(other.id)
          if (!existing.some(item => add.includes(item.id))) continue
          if (other.status !== 'cancelled') throw boardError('This Plane server cannot share a work item with another active or published release.', 'bot/refused')
          const history = releaseView(other, existing, project)
          const marker = `[DS Bot cancelled release work items: ${history.taskIds.join(',')}]`
          const description = [history.description, marker].filter(Boolean).join('\n\n')
          if (other.description !== description) await update(api.updateModule, other.id, { description })
        }
        await update(api.addModuleWorkItems, module.id, add, { preserveExisting: false })
      }
    }

    async function requireComplete(items) {
      if (items.length === 0) throw boardError('Add completed Plane work items before publishing this release.', 'bot/refused')
      const states = new Map((await api.listStates()).map(item => [item.id, item.group]))
      const work = await mapBatches(items, item => api.getWorkItem(item.id))
      if (work.some(item => states.get(stateId(item)) !== 'completed')) {
        throw boardError('Complete every Plane work item before publishing this release.', 'bot/refused')
      }
    }

    if (body.type === 'task-create' || body.type === 'task-update') return modifyTask()
    if (['cycle-create', 'cycle-update', 'cycle-members'].includes(body.type)) return modifyCycle()
    if (body.type === 'release-create') {
      const name = textField(body.name, 'release name', 255)
      const description = textField(body.description ?? '', 'release description', 16000, true)
      const add = ids(body.taskIds)
      await mapBatches(add, id => api.getWorkItem(id))
      let module = await api.findModuleByExternalId(source, operationId)
      if (module === undefined) module = await update(api.createModule, { name, description, status: 'planned', external_source: source, external_id: operationId })
      if (module.status !== 'planned' && module.status !== 'backlog') {
        const existing = releaseView(module, await api.listModuleWorkItems(module.id), project)
        if (add.every(id => existing.taskIds.includes(id))) return existing
        throw boardError('This Plane release has already left planning.', 'bot/refused')
      }
      await addMembers(module, add)
      return releaseView(await api.getModule(module.id), await api.listModuleWorkItems(module.id), project)
    }
    if (body.type !== 'release-update' && body.type !== 'release-members') throw boardError('Choose a supported Plane board action.')
    let module = await api.getModule(body.releaseId)
    const members = await api.listModuleWorkItems(module.id)
    checkRevision(body.expectedRevision, releaseView(module, members, project).revision)
    if (module.status === 'completed' || module.status === 'cancelled') throw boardError('This release is closed. Create a new release to continue.', 'bot/refused')
    if (body.type === 'release-members') {
      const add = ids(body.add)
      const remove = ids(body.remove)
      if (remove.some(id => add.includes(id))) throw boardError('A work item cannot be both added and removed.')
      await mapBatches(add, id => api.getWorkItem(id))
      await addMembers(module, add)
      const present = new Set(members.map(item => item.id))
      for (const id of remove.filter(id => present.has(id))) await update(api.removeModuleWorkItem, module.id, id)
      module = await api.getModule(module.id)
    } else {
      const fields = {}
      if (body.name !== undefined) fields.name = textField(body.name, 'release name', 255)
      if (body.description !== undefined) fields.description = textField(body.description, 'release description', 16000, true)
      if (body.status !== undefined) {
        if (!statuses.has(body.status)) throw boardError('Choose a valid Plane release status.')
        if (body.status === 'completed') await requireComplete(members)
        fields.status = body.status
      }
      if (Object.keys(fields).length > 0) module = await update(api.updateModule, module.id, fields)
    }
    return releaseView(module, await api.listModuleWorkItems(module.id), project)
  }

  rt.planeBoardEndpoint = async (endpoint, body, signal) => {
    const { scope } = body
    if (endpoint === 'plane-board-source') {
      const binding = bindingOf(scope)
      return binding === undefined ? { kind: 'local' } : { kind: 'plane', project: publicProject(binding) }
    }
    const binding = requireBinding(scope, body.expectedProjectId)
    if (endpoint === 'plane-board-view') return view(binding, signal, body.summary === true)
    if (endpoint === 'plane-board-detail' || endpoint === 'plane-board-cycles') {
      if (body.expectedProjectId !== binding.id) throw boardError('Reopen the Plane board to read this record.', 'bot/refused')
      let result
      if (endpoint === 'plane-board-cycles') {
        const api = clients(binding)
        const options = { signal }
        const [cycles, dateFormat] = await Promise.all([listCycles(api, options), cycleDateFormat(api, options)])
        const project = publicProject(binding)
        result = { cycles: cycles.map(cycle => cycleView(cycle, project, dateFormat)) }
      } else result = await detail(binding, body, signal)
      requireBinding(scope, binding.id, keyOf(binding))
      return result
    }
    if (body.expectedProjectId !== binding.id) throw boardError('Reopen the Plane board before saving.', 'bot/refused')
    const key = keyOf(binding)
    const guard = () => {
      if (rt.readOnly() !== undefined) throw boardError('This DS Bot host is read-only.', 'bot/refused')
      requireBinding(scope, binding.id, key)
    }
    const job = (writes.get(key) ?? Promise.resolve()).catch(() => {}).then(() => { guard(); return command(body, binding, guard) })
    writes.set(key, job)
    try { return await job } finally { if (writes.get(key) === job) writes.delete(key) }
  }

  rt.planeRoomReviewScope = roomId => {
    try {
      const binding = bindingOf({ kind: 'room', id: roomId })
      if (binding) return connectionKeyOf(binding)
    } catch { /* The saved project may be unavailable. */ }
  }

  rt.resolvePlaneBlockerWaitScope = ({ roomId, projectKey }) => {
    const room = rt.roomOf(roomId)
    if (!room || room.goal?.status === 'paused' || rt.readOnly?.() !== undefined) return undefined
    try {
      const binding = bindingOf({ kind: 'room', id: roomId })
      if (binding && connectionKeyOf(binding) === projectKey) {
        return { baseUrl: binding.baseUrl, workspace: binding.workspace, projectId: binding.id }
      }
    } catch { /* A rebound or unavailable project cannot wake the old review. */ }
  }

  rt.planeRoomReviewSnapshot = async (roomId, signal) => {
    const scope = { kind: 'room', id: roomId }
    const binding = requireBinding(scope)
    const api = clients(binding)
    const [items, states] = await Promise.all([api.listWorkItems(undefined, { signal }), api.listStates({ signal })])
    const current = requireBinding(scope, binding.id, keyOf(binding))
    if (connectionKeyOf(current) !== connectionKeyOf(binding)) throw boardError('This group’s Plane connection changed.', 'bot/refused')
    return reviewSnapshot(binding, items, new Map(states.map(state => [state.id, state])))
  }

  function reviewSnapshot(binding, items, stateById) {
    const knownGroups = new Set(['backlog', 'unstarted', 'started', 'in_review', 'completed', 'cancelled'])
    const terminalWorkItemIds = new Set()
    const idByIdentifier = new Map()
    for (const item of items) {
      if (!recordId(item?.id)) continue
      const ident = item.identifier ?? (recordId(binding.identifier) && Number.isSafeInteger(item.sequence_id) ? `${binding.identifier}-${item.sequence_id}` : undefined)
      if (typeof ident === 'string' && ident !== '') idByIdentifier.set(ident.toUpperCase(), item.id)
    }
    const open = items.flatMap(item => {
      const group = stateById.get(stateId(item))?.group
      const state = knownGroups.has(group) ? group : 'unknown'
      if (state === 'completed' || state === 'cancelled') {
        terminalWorkItemIds.add(item.id)
        return []
      }
      const identifier = item.identifier ?? (recordId(binding.identifier) && Number.isSafeInteger(item.sequence_id) ? `${binding.identifier}-${item.sequence_id}` : undefined)
      return [{
        id: recordId(item.id) ? item.id : undefined,
        identifier: recordId(identifier) ? identifier : undefined,
        state,
        priority: priorities.has(item.priority) ? item.priority : 'none',
        due: readDate(item.target_date),
      }]
    })
    return Object.defineProperty({ projectId: binding.id, open: open.length, items: open.slice(0, 40) }, 'inventory', {
      value: { projectItemIds: new Set(items.map(item => item.id)), idByIdentifier, states: stateById, reviewItems: open, terminalWorkItemIds },
    })
  }

  async function resolveTaskId(binding, rawId, { signal, inventory } = {}) {
    if (typeof rawId !== 'string' || rawId.trim() === '' || rawId.trim().length > 128 || !recordId(binding.identifier)) return rawId
    const trimmed = rawId.trim()
    const escaped = binding.identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const match = new RegExp(`^(?:${escaped}-|#)(\\d+)$`, 'i').exec(trimmed)
    if (!match) return rawId
    const targetIdent = `${binding.identifier.toUpperCase()}-${match[1]}`
    const cached = inventory?.idByIdentifier?.get(targetIdent)
    if (cached) return cached
    const items = await clients(binding).listWorkItems(undefined, { signal })
    const found = items.find(item => {
      const ident = item?.identifier ?? (Number.isSafeInteger(item?.sequence_id) ? `${binding.identifier}-${item.sequence_id}` : '')
      return typeof ident === 'string' && ident.toUpperCase() === targetIdent
    })
    if (!found?.id) throw boardError('This work item is unavailable in the bound Plane project.', 'bot/not-found')
    return found.id
  }

  rt.isPlanePreparationOwner = (roomId, task, owner) => {
    const binding = bindingOf({ kind: 'room', id: roomId })
    if (!binding || task.commentEvidence?.projectId !== binding.id) return false
    return planeOwnerRoles(task.description).some(role => {
      const target = Object.hasOwn(binding.roles ?? {}, role) ? binding.roles[role] : role
      return target === owner || rt.findBot?.(target)?.name === owner
    })
  }

  rt.planeProgressReadiness = async (exec, roomId, task, comment) => {
    const scope = { kind: 'room', id: roomId }
    const binding = requireBinding(scope)
    if (!recordId(task.id) || task.commentEvidence?.projectId !== binding.id) return { status: 'out-of-project' }
    const api = clients(binding)
    const timeout = AbortSignal.timeout(45_000)
    const signal = exec?.signal ? AbortSignal.any([timeout, exec.signal]) : timeout
    const options = { signal }
    const stillBound = () => connectionKeyOf(requireBinding(scope, binding.id, keyOf(binding))) === connectionKeyOf(binding)
    try {
      const [items, states, item] = await Promise.all([api.listWorkItems(undefined, options), api.listStates(options), api.getWorkItem(task.id, options)])
      const itemById = new Map(items.map(record => [record.id, record]))
      const stateById = new Map(states.map(state => [state.id, state]))
      if (!stillBound() || !itemById.has(task.id) || item.id !== task.id
        || [item.project_id, item.project].some(owner => owner != null && (typeof owner === 'string' ? owner : owner.id) !== binding.id)) {
        return { status: 'out-of-project' }
      }
      let blockers
      const readiness = await checkPlaneReadiness(task.id, {
        projectId: binding.id, itemById, stateGroupOf: record => stateById.get(stateId(record))?.group, signal,
        readBlockedBy: async (id, request) => (blockers = await api.listWorkItemBlockers(id, request)),
      })
      if (readiness.status !== 'ready') return readiness
      if (!stillBound() || taskRevision(item, blockers.map(blocker => blocker.id)) !== task.revision) return { status: 'revision-changed' }
      if (comment !== undefined) {
        const { comments } = await api.listWorkItemComments(task.id, options)
        const same = comments.find(entry => entry.id === comment.id)
        if (!same || commentView(same).text !== comment.text) return { status: 'evidence-changed' }
      }
      return stillBound() ? readiness : { status: 'out-of-project' }
    } catch {
      return { status: 'unavailable' }
    }
  }

  rt.planeBoardTool = async (exec, args) => {
    const sessionId = exec?.agent?.id
    const roomId = rt.groupOwners?.get(sessionId)?.roomId ?? args.roomId
    if (!rt.hasPlaneBoardAssociation(roomId)) return undefined
    const includeComments = args.action === 'show' && args.includeComments === true
    const requireRoomAccess = () => {
      const member = rt.groupOwners?.get(sessionId)
      const room = rt.roomOf(roomId)
      const actor = rt.botOf(rt.selfOf(sessionId))
      if (actor === undefined || !room?.members?.includes(actor.id) || actor.private === true
        || (member?.roomId ?? args.roomId) !== roomId
        || (args.roomId !== undefined && args.roomId !== roomId)
        || (includeComments && member !== undefined && room.sessions?.[actor.id] !== sessionId)
        || (member === undefined && rt.chatOf(actor.id) !== sessionId)) {
        throw boardError('Task board is unavailable in this conversation.', 'bot/refused')
      }
      return room
    }
    requireRoomAccess()
    const scope = { kind: 'room', id: roomId }
    const binding = requireBinding(scope)
    const inventoryStatus = rt.planePatrolInventoryStatus?.(exec, roomId)
    if (inventoryStatus === 'rate-limited' && (args.action === 'list' || args.action === 'show')) {
      throw new PlaneBoardError('rate-limited', 'Plane rate-limited this scheduled review. Read the project in a later review.')
    }
    if (args.action === 'show') {
      const inventory = includeComments ? rt.planePatrolInventory?.(exec, roomId) : undefined
      const resolvedId = await resolveTaskId(binding, args.taskId, { signal: exec?.signal, inventory })
      const selection = { type: 'tasks', id: resolvedId }
      if (!includeComments) return detail(binding, selection)
      const assertCommentScope = () => {
        const room = requireRoomAccess()
        const current = requireBinding(scope, binding.id, keyOf(binding))
        if (connectionKeyOf(current) !== connectionKeyOf(binding)) throw boardError('This group’s Plane connection changed.', 'bot/refused')
        return room
      }
      if (!recordId(selection.id)) throw boardError('Choose a valid Plane record.')
      assertCommentScope()
      let result = rt.planePatrolCachedEvidence?.(exec, roomId, selection.id)
      const evidence = result?.commentEvidence
      if (result?.id !== selection.id || evidence?.source !== 'plane' || evidence.projectId !== binding.id
        || evidence.workItemId !== selection.id || typeof result.revision !== 'string'
        || evidence.workItemRevision !== result.revision || !Array.isArray(evidence.comments)) {
        const showInventory = inventory ?? rt.planePatrolInventory?.(exec, roomId)
        assertCommentScope()
        result = await detail(binding, selection, undefined, { assertCommentScope, inventory: showInventory })
        rt.notePlaneReviewEvidence?.(exec, assertCommentScope(), result)
      }
      assertCommentScope()
      const patrolCoverage = rt.planePatrolRemaining?.(exec, roomId)
      return patrolCoverage === undefined ? result : { ...result, patrolCoverage }
    }
    if (args.action !== 'list') throw boardError('Use the group’s Plane board to confirm edits to Plane work items.', 'bot/refused')
    const recoverInventory = inventoryStatus === 'unavailable' && args.kind !== 'release' && args.releaseId === undefined
    const { project, tasks, releases, patrolSnapshot } = await view(binding, recoverInventory ? exec?.signal : undefined, true, recoverInventory)
    if (patrolSnapshot) {
      const room = requireRoomAccess()
      const current = requireBinding(scope, binding.id, keyOf(binding))
      if (connectionKeyOf(current) !== connectionKeyOf(binding)) throw boardError('This group’s Plane connection changed.', 'bot/refused')
      await rt.acceptPlanePatrolInventory?.(exec, room, patrolSnapshot)
    }
    const selectedRelease = args.kind === 'release' ? undefined : releases.find(record => record.id === args.releaseId)
    const members = selectedRelease === undefined ? undefined : await detail(binding, { type: 'releases', id: selectedRelease.id })
    const records = args.kind === 'release' ? releases : tasks.filter(item => args.releaseId === undefined || members?.taskIds.includes(item.id))
    const query = typeof args.query === 'string' ? args.query.toLowerCase() : ''
    const patrolCoverage = recoverInventory ? rt.planePatrolRemaining?.(exec, roomId) : undefined
    return { source: 'plane', project,
      items: records.filter(item => [item.id, item.identifier, item.name, item.title].some(part => part?.toLowerCase().includes(query))).slice(0, 100),
      ...(patrolCoverage === undefined ? {} : { patrolCoverage }) }
  }
}
