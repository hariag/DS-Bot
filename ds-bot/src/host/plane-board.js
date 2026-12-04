import { createHash } from 'node:crypto'
import { createPlaneBoardClient } from './plane-board-client.js'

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
const keyOf = binding => JSON.stringify([binding.baseUrl, binding.workspace, binding.id])
const recordId = value => typeof value === 'string' && /^[a-z\d][a-z\d_-]{0,127}$/i.test(value)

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

function projectsUrl(project) {
  const root = project.baseUrl === 'https://api.plane.so' ? 'https://app.plane.so' : project.baseUrl
  return `${root}/${encodeURIComponent(project.workspace)}/projects/${encodeURIComponent(project.id)}`
}

function publicProject(binding) {
  return { id: binding.id, name: binding.name, identifier: binding.identifier, workspace: binding.workspace, url: projectsUrl(binding) }
}

function taskRevision(item, dependencies) {
  return revision([item.id, item.updated_at, item.name, item.description_html ?? item.description, stateId(item), item.priority, [...dependencies].sort()])
}

function taskView(item, states, project, dependencies) {
  const state = stateId(item)
  const description = item.description_stripped ?? (typeof item.description_html === 'string' ? plainText(item.description_html) : item.description)
  return {
    id: item.id, identifier: item.identifier ?? (item.sequence_id == null ? item.id : `${project.identifier}-${item.sequence_id}`),
    title: item.name, description: typeof description === 'string' ? description : '',
    stateId: state, statusGroup: states.get(state)?.group ?? 'unknown', priority: item.priority ?? 'none',
    ...(dependencies === undefined ? {} : { revision: taskRevision(item, dependencies), dependencies }),
    url: `${project.url}/issues/${encodeURIComponent(item.id)}`,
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
    const key = JSON.stringify([keyOf(binding), tokenName, legacy])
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

  async function view(binding, signal, summary = false) {
    const api = clients(binding)
    const project = publicProject(binding)
    const options = { signal }
    const [items, states, modules] = await Promise.all([api.listWorkItems(undefined, options), api.listStates(options), api.listModules(undefined, options)])
    const stateById = new Map(states.map(item => [item.id, item]))
    const publicStates = states.map(({ id, name, group }) => ({ id, name, group }))
    if (summary) return {
      project, states: publicStates,
      tasks: items.map(item => taskView(item, stateById, project)),
      releases: modules.map(module => releaseView(module, undefined, project)),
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

  async function detail(binding, { type, id }, signal) {
    if (!recordId(id) || (type !== 'tasks' && type !== 'releases')) throw boardError('Choose a valid Plane record.')
    const api = clients(binding)
    const project = publicProject(binding)
    const options = { signal }
    if (type === 'tasks') {
      const [items, states, item] = await Promise.all([api.listWorkItems(undefined, options), api.listStates(options), api.getWorkItem(id, options)])
      const projectItemIds = new Set(items.map(record => record.id))
      if (!projectItemIds.has(id)) throw boardError('This work item is unavailable in the bound Plane project.', 'bot/not-found')
      const dependencies = await dependenciesOf(api, id, { ...options, projectItemIds })
      return taskView(item, new Map(states.map(state => [state.id, state])), project, dependencies)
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
      if (item === undefined) item = await update(api.createWorkItem, { ...fields, external_source: source, external_id: operationId })
      const remove = !create && body.dependencies !== undefined ? previous.filter(id => !dependencies.includes(id)) : []
      for (const old of remove) await update(api.removeWorkItemRelation, item.id, old)
      const add = dependencies.filter(id => !previous.includes(id))
      if (add.length > 0) await update(api.addWorkItemRelations, item.id, 'blocked_by', add)
      if (!create && Object.keys(fields).length > 0) item = await update(api.updateWorkItem, item.id, fields)
      else if (add.length > 0 || remove.length > 0) item = await api.getWorkItem(item.id)
      return taskView(item, states, project, dependencies)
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
    if (endpoint === 'plane-board-detail') {
      if (body.expectedProjectId !== binding.id) throw boardError('Reopen the Plane board to read this record.', 'bot/refused')
      const result = await detail(binding, body, signal)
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

  rt.planeBoardTool = async (exec, args) => {
    const sessionId = exec?.agent?.id
    const member = rt.groupOwners?.get(sessionId)
    const roomId = member?.roomId ?? args.roomId
    if (!rt.hasPlaneBoardAssociation(roomId)) return undefined
    const room = rt.roomOf(roomId)
    const actor = rt.botOf(rt.selfOf(sessionId))
    if (actor === undefined || !room?.members?.includes(actor.id) || actor.private === true
      || (member !== undefined && args.roomId !== undefined && args.roomId !== roomId)
      || (member === undefined && rt.chatOf(actor.id) !== sessionId)) {
      throw boardError('Task board is unavailable in this conversation.', 'bot/refused')
    }
    const binding = requireBinding({ kind: 'room', id: roomId })
    if (args.action === 'show') return detail(binding, { type: 'tasks', id: args.taskId })
    if (args.action !== 'list') throw boardError('Use the group’s Plane board to confirm edits to Plane work items.', 'bot/refused')
    const { project, tasks, releases } = await view(binding, undefined, true)
    const selectedRelease = args.kind === 'release' ? undefined : releases.find(record => record.id === args.releaseId)
    const members = selectedRelease === undefined ? undefined : await detail(binding, { type: 'releases', id: selectedRelease.id })
    const records = args.kind === 'release' ? releases : tasks.filter(item => args.releaseId === undefined || members?.taskIds.includes(item.id))
    const query = typeof args.query === 'string' ? args.query.toLowerCase() : ''
    return { source: 'plane', project, items: records.filter(item => [item.id, item.identifier, item.name, item.title].some(part => part?.toLowerCase().includes(query))).slice(0, 100) }
  }
}
