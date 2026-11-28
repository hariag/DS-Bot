import { isUnassignedItemDraft } from './board-intake.mjs'
import { boardList } from './board-query.js'
import { legacyGoalCards, linkGoalCards } from './legacy-goal.js'
import { canConfigureReleaseTeam, RELEASE_ROLES, roleForBot } from './release-team.mjs'
import { assertTaskDefinitionEdit } from './task-store.mjs'

const has = (obj, key) => obj != null && Object.hasOwn(obj, key)
const nonempty = value => typeof value === 'string' && value.trim() !== '' && value.length <= 256
const canClearUserBlock = task => task?.blocked?.owner === 'user' && !task.stale && !task.archivedAt
  && !['done','cancelled'].includes(task.status)
const string = (value, max) => typeof value === 'string' && value.trim() !== '' && value.length <= max
const fail = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const liveAction = action => ['pending','claimed','accepted','uncertain'].includes(action.state)
const workflowStatuses = new Set(['ready','working','reported'])
const isRetiredTask = (task, rooms) => task?.scope?.startsWith('room:') && !has(rooms, task.scope.slice(5))
const openAction = action => ['claimed','accepted','uncertain'].includes(action.state)
const validCustomValue = (property, value) => {
  if (value === null || value === undefined || value === '') return true
  if (property.type === 'number') return typeof value === 'number' && Number.isFinite(value)
  if (property.type === 'boolean') return typeof value === 'boolean'
  if (property.type === 'date') return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  if (property.type === 'select') return typeof value === 'string' && (property.options ?? []).includes(value)
  if (property.type === 'multiselect') return Array.isArray(value) && value.every(entry => typeof entry === 'string' && (property.options ?? []).includes(entry))
  return typeof value === 'string' && value.length <= 2000
}
const missingRequiredCustom = (properties, custom = {}) => (properties ?? []).filter(property => property.required
  && (custom[property.id] === undefined || custom[property.id] === null || custom[property.id] === ''
    || (Array.isArray(custom[property.id]) && custom[property.id].length === 0))).map(property => property.name)
const retiredCommands = new Set(['card-comment', 'card-comment-edit', 'card-comment-delete', 'card-details', 'cancel', 'close-held-delivery', 'archive', 'unarchive', 'restore', 'recover-to-room', 'release-assign'])
const canDetachRetiredRelease = (task, release) => !task.parentTaskId && task.releaseId && release?.scope === task.scope
  && ['draft','queued'].includes(release.status)

// `principal` comes from the authenticated route, never from a request body.
// The current browser principal represents the instance owner, not a Bot.
export function createBoardApi({ store, roster, assertWritable, images, goalImageReference, goalCardSnapshot, verifyShare = () => false, verifyDependency = () => false, shareTargets = () => [], canVerifyOriginal = () => true, canInspectClosedDelivery = () => false, reviewProposal = proposal => store.proposalReview?.(proposal) }) {
  const current = () => {
    const value = roster()
    if (!value || !value.rooms || !value.bots) throw fail('Team is unavailable')
    return value
  }
  const view = (scope, principal) => {
    const state = current()
    const tasks = store.list()
    const key = `${scope?.kind}:${scope?.id}`
    const releaseOnly = principal?.kind === 'user' && scope?.kind === 'room' && nonempty(scope.id)
      && !has(state.rooms, scope.id) && !tasks.some(task => task.scope === key)
    const hasRetiredRelease = releaseOnly && (store.listReleases?.(key, { summary:true })?.length ?? 0) > 0
    const board = boardList({ scope, principal, rooms: state.rooms, bots: state.bots, tasks, revision: state.revision ?? null, hasRetiredRelease, verifyShare, verifyDependency })
    const addLegacy = () => {
      const ids = new Set(board.tasks.map(task => task.id))
      const visibleParents = new Set(board.tasks.filter(task => !task.shared).map(task => task.id))
      const goals = legacyGoalCards({ scope, principal, rooms:state.rooms, bots:state.bots, pendingCard:goalCardSnapshot })
      for (const task of linkGoalCards(goals, tasks.filter(task => visibleParents.has(task.id)))) {
        if(!ids.has(task.id)){ids.add(task.id);board.tasks.push(task)}
      }
      return board
    }
    if (!board.retired) addLegacy()
    if (principal?.kind !== 'user') return board
    const byId = new Map(tasks.map(task => [task.id, task]))
    const isPublic = id => has(state.bots, id) && state.bots[id]?.private !== true
    const publicBots = Object.keys(state.bots).filter(isPublic)
    const ids = scope.kind === 'room' && !board.retired
      ? ['user', ...(state.rooms[scope.id]?.members ?? []).filter(isPublic)]
      : ['user', ...publicBots]
    const actors = [...new Set(ids)].map(id => id === 'user'
      ? { id, name: 'You' }
      : { id, name: state.bots[id]?.name ?? id, ...(state.bots[id]?.role ? { role: state.bots[id].role } : {}), ...(state.bots[id]?.color ? { color: state.bots[id].color } : {}) })
    let writable = false
    try { assertWritable(); writable = true } catch { /* read-only host still shows its board */ }
    const availableTargets = Object.create(null)
    const recoveryTargets = Object.create(null)
    const releases = store.listReleases?.(key, { tasks }) ?? []
    const cycles = store.listBoardObjects?.('cycle', key) ?? []
    const modules = store.listBoardObjects?.('module', key) ?? []
    board.cycles = cycles.map(cycle => ({ ...cycle, itemCount:tasks.filter(task => task.cycleId === cycle.id && !task.parentTaskId && !task.archivedAt).length,
      doneCount:tasks.filter(task => task.cycleId === cycle.id && !task.parentTaskId && !task.archivedAt && task.status === 'done').length }))
    board.modules = modules.map(module => ({ ...module, itemCount:tasks.filter(task => (task.moduleIds ?? []).includes(module.id) && !task.parentTaskId && !task.archivedAt).length,
      doneCount:tasks.filter(task => (task.moduleIds ?? []).includes(module.id) && !task.parentTaskId && !task.archivedAt && task.status === 'done').length }))
    board.views = store.listViews?.(key) ?? []
    board.intake = store.listIntake?.(key) ?? []
    board.properties = store.listProperties?.(key) ?? []
    board.states = store.listStates?.(key) ?? []
    const releasesInScope = new Map(releases.map(release => [release.id, release]))
    const releaseById = new Map(releases.map(release => [release.id, release]))
    const editableReleaseExists = releases.some(release => ['draft','queued'].includes(release.status))
    const actionTaskIds = board.tasks.filter(task => {
      if (task.shared || task.legacy) return false
      const status = byId.get(task.id)?.status
      return workflowStatuses.has(status) || writable && ['proposed','waiting'].includes(status)
    }).map(task => task.id)
    const actionsByTask = store.listBoardActions?.(actionTaskIds)
      ?? new Map(actionTaskIds.map(id => [id, store.listActions?.(id) ?? []]))
    const commands = Object.fromEntries(board.tasks.map(task => {
      const source = byId.get(task.id)
      const actions = actionsByTask.get(task.id) ?? []
      const hasOpenAction = actions.some(openAction)
      let canVerifyDelivery = false
      if (!task.shared && !task.legacy && workflowStatuses.has(source?.status)) {
        const kind = source.status === 'reported' ? 'review' : 'execute'
        const action = actions.find(item => item.kind === kind && item.revision === source.actionRevision)
        if (action && liveAction(action)) task.dispatchState = action.state
        canVerifyDelivery = writable && action?.state === 'uncertain' && (source.status === 'ready' || source.status === 'reported') && canVerifyOriginal(action)
        // Item dispatch also waits on its parent card's release. Personal views
        // can include room tasks even though they list only personal releases.
        const releaseId = source.releaseId ?? byId.get(source.parentTaskId)?.releaseId
        if (action?.state === 'pending' && releaseId) {
          if (!releaseById.has(releaseId) && store.getRelease) releaseById.set(releaseId, store.getRelease(releaseId))
          if (releaseById.has(releaseId) && releaseById.get(releaseId)?.status !== 'running') task.dispatchHold = 'release-not-running'
        }
      }
      if (!writable || task.shared) return [task.id, []]
      if (task.legacy) return [task.id, !task.legacy.retired && !task.legacy.ambiguous && !task.legacy.pending && Number.isSafeInteger(task.revision)
        ? [...(task.legacy.current?[{type:'goal-task-edit',label:'Edit goal task'}]:[]),
          ...(scope.kind === 'room' && task.parentTaskId ? [{type:'move-goal-item',label:'Move to card'}] : []),
          ...(task.legacy.useOverlay?[{type:'goal-history-title',label:'Correct card title'}]:[]),
          {type:'goal-card-details',label:'Edit card details'},{type:'goal-card-comment',label:'Add comment'}, ...(images ? [{type:'upload',label:'Add images'},{type:'goal-image-remove',label:'Remove image'}] : [])] : []]
      const cancelCommand = !hasOpenAction && !['done','cancelled'].includes(source?.status)
        ? [{type:'cancel',label:'Cancel card'}] : []
      const closeDelivery = hasOpenAction && canInspectClosedDelivery(source)
        ? [{type:'close-held-delivery',label:'Close old delivery and cancel'}] : []
      if (isRetiredTask(source, state.rooms)) {
        const release = source.releaseId ? (releaseById.get(source.releaseId) ?? store.getRelease?.(source.releaseId)) : undefined
        const canArchive = !source.archivedAt && !['ready','working','reported'].includes(source.status)
          && (!release || ['published','cancelled'].includes(release.status))
        const targets = board.retired && !source.parentTaskId ? store.recoveryTargetRooms?.(source.id, state.rooms, state.bots, tasks) ?? [] : []
        if (targets.length) recoveryTargets[task.id] = targets
        return [task.id, [
          { type:'card-details', label:'Edit card details' }, { type:'card-comment', label:'Add comment' },
          ...(source.comments?.length ? [{ type:'card-comment-edit', label:'Edit comment' }, { type:'card-comment-delete', label:'Delete comment' }] : []),
          ...(source.status === 'cancelled' ? [{ type:'restore', label:'Restore card' }] : cancelCommand), ...closeDelivery,
          ...(source.archivedAt ? [{ type:'unarchive', label:'Restore from archive' }] : canArchive ? [{ type:'archive', label:'Archive card' }] : []),
          ...(targets.length ? [{ type:'recover-to-room', label:'Move to active group' }] : []),
          ...(board.retired && canDetachRetiredRelease(source, release) ? [{ type:'release-assign', label:'Remove from release' }] : []),
        ]]
      }
      const grants = source?.shares?.filter(grant => !grant.revoked) ?? []
      const targets = (source?.scope?.startsWith('room:') ? shareTargets(source) : []).filter(target => !grants.some(grant => grant.targetRoomId === target.id))
      if (targets.length) availableTargets[task.id] = targets
      const canSchedule = !source?.change && !source?.archivedAt && ['proposed','waiting'].includes(source?.status) && source.owner !== 'user' && source.reviewer !== 'user'
        && !source.blocked && !source.stale && actors.some(actor => actor.id === source.owner) && actors.some(actor => actor.id === source.reviewer)
        && !actions.some(action => action.revision === source.actionRevision && liveAction(action))
      const canUnschedule = !hasOpenAction && !source?.change && !source?.blocked && !source?.stale
        && (source?.status === 'ready' || source?.status === 'waiting' && !!source?.authority)
      const archiveRelease = source?.releaseId ? releasesInScope.get(source.releaseId) : undefined
      const canArchive = !source?.archivedAt && !['ready','working','reported'].includes(source?.status)
        && (!source?.releaseId || !archiveRelease || ['published','cancelled'].includes(archiveRelease.status))
      return [task.id, [...(!source?.change ? [{ type: 'edit', label: 'Edit' }, { type:'card-details', label:'Edit card details' }, {type:'reorder',label:'Reorder card'}] : []),
        ...(source?.status === 'draft' && !isUnassignedItemDraft(source) ? [{type:'submit',label:'Submit'}] : []),
        ...(source?.status === 'cancelled' ? [{type:'restore',label:'Restore card'}] : cancelCommand), ...closeDelivery,
        ...(source?.archivedAt ? [{type:'unarchive',label:'Restore from archive'}] : canArchive ? [{type:'archive',label:'Archive card'}] : []),
        ...(scope.kind === 'room' && source?.parentTaskId && !source.archivedAt && !source.authority && ['draft','proposed'].includes(source.status) ? [{type:'move-item',label:'Move to card'}] : []),
        ...(editableReleaseExists && !source?.parentTaskId && !source?.change && !['done','cancelled'].includes(source?.status) ? [{type:'release-assign',label:'Assign release'}] : []),
        ...(canSchedule ? [{type:'schedule',label:'Schedule Bot'}] : []),
        ...(canVerifyDelivery ? [{type:'confirm-delivery',label:'Verify original delivery'}] : []),
        ...(canClearUserBlock(source) ? [{type:'unblock',label:'Clear blocker'}] : []),
        ...(canUnschedule ? [{type:'unschedule',label:'Unschedule'}] : []), {type:'card-comment',label:'Add comment'},{type:'participants',label:'Manage participants'},
        ...(Array.isArray(source?.comments) && source.comments.length ? [{type:'card-comment-edit',label:'Edit comment'},{type:'card-comment-delete',label:'Delete comment'}] : []),
        ...(images ? [{ type: 'upload', label: 'Add images' }, { type: 'remove-image', label: 'Remove image' }] : []),
        ...(scope.kind === 'personal' && scope.id === 'user' && source?.scope === 'personal:user' && source.owner === 'user'
          && source.status === 'proposed' && source.actionRevision == null && !source.evidence && !source.blocked && !source.stale
          ? [{ type:'personal-progress', label:'Move personal task' }] : []),
        ...(targets.length ? [{ type:'share', label:'Share' }] : []), ...(grants.length ? [{ type:'unshare', label:'Unshare' }] : [])]]
    }))
    const taskLimit = store.limits?.().tasks
    const taskLimitReached = Number.isSafeInteger(taskLimit) && tasks.length >= taskLimit
    board.capabilities = { commands, create: writable && !board.retired && !taskLimitReached, upload: writable && !board.retired && !!images, actors, shareTargets:availableTargets,
      ...(board.retired ? { recoveryTargets } : {}),
      ...(Number.isSafeInteger(taskLimit) ? { taskCount:tasks.length, taskLimit, taskLimitReached } : {}) }
    if (principal?.kind === 'user') {
      board.releases = releases.map(({ items, ...release }) => ({ ...release, canConfigureTeam:writable && !board.retired && scope.kind === 'room' && canConfigureReleaseTeam(release, scope.id), itemCount:items.length, doneCount:items.filter(item => item.status === 'done').length }))
      if (scope.kind === 'personal' && scope.id === 'user') {
        const counts = new Map()
        const entryFor = id => {
          if (!counts.has(id)) counts.set(id, { id, taskCount:0, openCount:0 })
          return counts.get(id)
        }
        for (const task of tasks) {
          if (!isRetiredTask(task, state.rooms)) continue
          const entry = entryFor(task.scope.slice(5))
          entry.taskCount++
          if (!task.archivedAt && !['done','cancelled'].includes(task.status)) entry.openCount++
        }
        for (const roomScope of store.listRoomReleaseScopes?.() ?? []) {
          if (roomScope.startsWith('room:') && !has(state.rooms, roomScope.slice(5))) entryFor(roomScope.slice(5))
        }
        board.retiredBoards = [...counts.values()].sort((a,b) => a.id.localeCompare(b.id))
      }
      board.proposals = (store.listProposals?.(`${scope.kind}:${scope.id}`) ?? []).filter(proposal => proposal.status === 'pending')
        .map(proposal => ({ ...proposal, taskTitle: byId.get(proposal.taskId)?.title ?? proposal.after?.title, review:reviewProposal(proposal) }))
      board.releaseRoles = RELEASE_ROLES
      board.releaseCandidates = Object.fromEntries(RELEASE_ROLES.map(role => [role.key,
        (scope.kind === 'room' ? ids.filter(id => id !== 'user') : publicBots).map(id => state.bots[id]).filter(bot => roleForBot(bot)?.key === role.key)
          .map(bot => ({ id:bot.id, name:bot.name, role:bot.role ?? '' }))]))
      const now = Date.now()
      const activeTasks = board.tasks.filter(task => !task.archivedAt)
      // The status lanes render root cards only; items hang under their parent in the
      // same lane, and goal cards (legacy) and personal reminders have their own
      // sections. The summary line must count the same population as the lanes, or it
      // reports work (and done cards) that no lane shows.
      const laneTasks = activeTasks.filter(task => !task.legacy && !task.parentTaskId && !task.personalProgress)
      board.summary = {
        total: activeTasks.length,
        archived: board.tasks.length - activeTasks.length,
        lanes: laneTasks.length,
        statuses: Object.fromEntries(['draft','proposed','waiting','ready','working','reported','done','cancelled'].map(status => [status, laneTasks.filter(task => task.status === status).length])),
        types: Object.fromEntries((laneTasks.reduce((map, task) => { const type = task.type ?? 'other'; map.set(type, (map.get(type) ?? 0) + 1); return map }, new Map()))),
        overdue: laneTasks.filter(task => task.dueDate && task.dueComplete !== true && new Date(task.dueDate).getTime() < now).length,
        blocked: laneTasks.filter(task => task.blocked || task.stale).length,
        unassigned: laneTasks.filter(task => !task.owner || task.owner === 'user').length,
        releases: releases.length,
      }
      board.activity = board.tasks.flatMap(task => (Array.isArray(task.boardActivity) ? task.boardActivity : [])
        .map(entry => ({ id:entry.id, actor:entry.actor, type:entry.type, at:entry.at, taskId:task.id, taskTitle:task.title, status:task.status })))
        .filter(entry => Number.isFinite(entry.at)).sort((left, right) => right.at - left.at).slice(0, 60)
    }
    return board
  }
  const visibleTask = (scope, principal, taskId) => {
    if (!nonempty(taskId)) throw fail('Invalid task ID')
    const board = view(scope, principal)
    const shown = board.tasks.find(task => task.id === taskId)
    if (!shown || shown.shared || shown.legacy) throw fail('Task is not available in this board')
    const task = store.get(taskId)
    if (!task) throw fail('Task is no longer available')
    return { board, task }
  }
  const taskScope = task => {
    const at = task.scope?.indexOf(':') ?? -1
    if (at < 1) throw fail('Task scope is unavailable')
    return { kind: task.scope.slice(0, at), id: task.scope.slice(at + 1) }
  }
  const bindingsFor = (scope, principal, candidate, dependencies) => {
    const bindings = []
    for (const id of dependencies) {
      const dependency = store.get(id)
      if (!dependency) throw fail('Dependency is unavailable in this board')
      if (dependency.scope === candidate.scope) continue
      if (scope.kind !== 'room') throw fail('Dependency grant is unavailable')
      const grants = (dependency.shares ?? []).filter(grant => !grant.revoked && grant.targetRoomId === scope.id && verifyShare(dependency, grant, scope, principal) === true && verifyDependency(candidate, dependency, grant) === true)
      if (grants.length !== 1) throw fail('Dependency grant is unavailable')
      bindings.push({ taskId:id, grantId:grants[0].id })
    }
    return bindings
  }
  return {
    list(scope, principal) {
      return view(scope, principal)
    },
    history(scope, principal, taskId) {
      if (principal?.kind !== 'user') throw fail('Task history is unavailable')
      visibleTask(scope, principal, taskId)
      const history=store.history(taskId)
      const events=scope.kind==='room' ? store.projectCoordination?.taskHistory(scope.id,taskId) : undefined
      return events?.length ? {...history, projectEvents:events, projectRooms:[...new Set(events.flatMap(e=>e.audience))].map(id=>({id,name:roster().rooms[id]?.name || id}))} : history
    },
    operation(scope, principal, operationId) {
      if (!nonempty(operationId)) throw fail('Invalid operation ID')
      const record = store.operation(operationId)
      if (principal?.kind === 'user' && scope?.kind === 'room' && nonempty(scope.id)
        && record?.status === 'committed' && record.result?.recoveredFromRoomId === scope.id && !has(current().rooms, scope.id)) {
        return { state:'committed', result:record.result }
      }
      const board = view(scope, principal)
      if (!record || (principal?.kind !== 'user' && !board.tasks.some(task => task.id === record.taskId))) return { state: 'unknown' }
      if (record.status === 'rejected') return { state: 'rejected', message: record.message || 'Task change rejected' }
      if (record.status !== 'committed' && record.status !== undefined) return { state: 'unknown' }
      return { state: 'committed', result: record.result }
    },
    create(scope, principal, input) {
      if (principal?.kind !== 'user') throw fail('Only the instance user can create a proposal here')
      assertWritable()
      const board = view(scope, principal)
      const state = current()
      if (board.capabilities.taskLimitReached) throw fail('Task limit reached')
      if (board.capabilities.create !== true) throw fail('Board is read only')
      if (!input || !nonempty(input.operationId) || !nonempty(input.taskId) || input.taskId.startsWith('legacy-') || !string(input.title, 200)) throw fail('Invalid task proposal')
      const request = { ...input }
      const draft = request.draft === true
      const unassigned = scope.kind === 'room' && isUnassignedItemDraft(request)
      if (!draft) {
        if (!string(request.acceptance, 8192) || !nonempty(request.owner) || !nonempty(request.reviewer) || request.owner === request.reviewer) throw fail('Invalid task proposal')
      } else if (!unassigned) {
        const actorIds = board.capabilities.actors.map(actor => actor.id)
        const bots = actorIds.filter(id => id !== 'user')
        if (!nonempty(request.owner)) request.owner = scope.kind === 'personal' ? scope.id : (bots[0] ?? 'user')
        if (!nonempty(request.reviewer) || request.reviewer === request.owner) request.reviewer = bots.find(id => id !== request.owner) ?? (request.owner === 'user' ? bots[0] : 'user')
        if (!nonempty(request.owner) || !nonempty(request.reviewer) || request.owner === request.reviewer) throw fail('A draft needs one available Bot reviewer')
      }
      if (draft) {
        if (!string(request.acceptance, 8192)) request.acceptance = 'To be defined.'
        if (!nonempty(request.type)) request.type = 'feature'
      }
      if (!Array.isArray(request.dependencies) || request.dependencies.length > 100 || request.dependencies.some(id => !nonempty(id))) throw fail('Invalid task dependencies')
      const visibleIds = new Set(board.tasks.filter(task => !task.legacy).map(task => task.id))
      if (request.dependencies.some(id => !visibleIds.has(id))) throw fail('Dependency is unavailable in this board')
      const actors = new Set(board.capabilities.actors.map(actor => actor.id))
      if (!unassigned && (!actors.has(request.owner) || !actors.has(request.reviewer))) throw fail('Unknown task participant')
      if (scope.kind === 'room') {
        const room = state.rooms[scope.id]
        const allowed = id => id === 'user' || (room.members?.includes(id) && state.bots[id]?.private !== true)
        if (!unassigned && (!allowed(request.owner) || !allowed(request.reviewer))) throw fail('Task participant is not available in this group')
      } else if (scope.kind === 'personal' && request.owner !== scope.id) {
        throw fail('Personal task must belong to this board owner')
      }
      if (request.personalProgress !== undefined && (scope.kind !== 'personal' || scope.id !== 'user' || request.owner !== 'user' || !['todo','doing','finished'].includes(request.personalProgress))) throw fail('Invalid personal progress')
      if (request.cycleId !== undefined && request.cycleId !== null && !board.cycles.some(cycle => cycle.id === request.cycleId)) throw fail('Cycle is unavailable')
      if (request.moduleIds !== undefined && (!Array.isArray(request.moduleIds) || request.moduleIds.some(id => !board.modules.some(module => module.id === id)))) throw fail('Module is unavailable')
      if (request.relations !== undefined && (!Array.isArray(request.relations) || request.relations.some(relation => relation?.taskId === request.taskId || !board.tasks.some(item => item.id === relation?.taskId)))) throw fail('Related task is unavailable')
      if (request.subscribers !== undefined && (!Array.isArray(request.subscribers) || request.subscribers.some(id => !board.capabilities.actors.some(actor => actor.id === id)))) throw fail('Subscriber is unavailable')
      if (request.custom !== undefined) {
        if (!request.custom || typeof request.custom !== 'object' || Array.isArray(request.custom)) throw fail('Invalid custom properties')
        for (const [key, item] of Object.entries(request.custom)) {
          const property = (board.properties ?? []).find(entry => entry.id === key)
          if (!property || !validCustomValue(property, item)) throw fail('Invalid custom property value')
        }
      }
      const candidate = { scope:`${scope.kind}:${scope.id}`, owner:request.owner, reviewer:request.reviewer }
      const dependencyGrants = bindingsFor(scope, principal, candidate, request.dependencies)
      return store.create({ operationId: request.operationId, actor: 'user', task: {
        id: request.taskId, title: request.title.trim(), owner: request.owner,
        ...(request.parentTaskId !== undefined ? {parentTaskId:request.parentTaskId} : {}),
        reviewer: request.reviewer, scope: `${scope.kind}:${scope.id}`,
        acceptance: request.acceptance.trim(), dependencies: request.dependencies, dependencyGrants,
        ...(request.description !== undefined ? {description:request.description} : {}),
        ...(request.dueDate !== undefined ? {dueDate:request.dueDate} : {}),
        ...(request.dueComplete !== undefined ? {dueComplete:request.dueComplete} : {}),
        ...(request.priority !== undefined ? {priority:request.priority} : {}),
        ...(request.startDate !== undefined ? {startDate:request.startDate} : {}),
        ...(request.estimate !== undefined ? {estimate:request.estimate} : {}),
        ...(request.cycleId !== undefined ? {cycleId:request.cycleId} : {}),
        ...(request.moduleIds !== undefined ? {moduleIds:request.moduleIds} : {}),
        ...(request.relations !== undefined ? {relations:request.relations} : {}),
        ...(request.subscribers !== undefined ? {subscribers:request.subscribers} : {}),
        ...(request.custom !== undefined ? {custom:request.custom} : {}),
        ...(request.labels !== undefined ? {labels:request.labels} : {}),
        ...(request.checklist !== undefined ? {checklist:request.checklist} : {}),
        ...(request.type !== undefined ? {type:request.type} : {}),
        ...(request.draft === true ? {draft:true} : {}),
        ...(request.personalProgress !== undefined ? {personalProgress:request.personalProgress} : {}),
      } })
    },
    command(scope, principal, input, closedDelivery) {
      if (principal?.kind !== 'user') throw fail('Only the instance user can change a task here')
      assertWritable()
      if (!input || !nonempty(input.operationId) || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) throw fail('Invalid task command')
      const { board, task } = visibleTask(scope, principal, input.taskId)
      const retired = isRetiredTask(task, current().rooms)
      if (retired && !retiredCommands.has(input.type)) throw fail('This action is unavailable without an active group')
      let value = input.value
      if (input.type === 'recover-to-room') {
        if (!retired || !board.retired || !value || !nonempty(value.roomId) || Object.keys(value).length !== 1) throw fail('Choose an active group for this orphaned task')
      } else if (input.type === 'edit') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('Invalid task edit')
        const original = view(taskScope(task), principal)
        const allowed = new Set(original.capabilities.actors.map(actor => actor.id))
        if (!isUnassignedItemDraft({...task, owner:value.owner, reviewer:value.reviewer}) && (!allowed.has(value.owner) || !allowed.has(value.reviewer) || value.owner === value.reviewer)) throw fail('Task participants are unavailable')
        if (task.scope.startsWith('personal:') && value.owner !== task.scope.slice(9)) throw fail('Personal task must belong to its board owner')
        if (!string(value.title, 200) || !string(value.acceptance, 8192) || !Array.isArray(value.dependencies)) throw fail('Invalid task edit')
        const visible = new Set(original.tasks.filter(item => !item.legacy).map(item => item.id))
        if (value.dependencies.length > 100 || value.dependencies.some(id => !nonempty(id) || !visible.has(id))) throw fail('Dependency is unavailable in this board')
        const hidden = (task.dependencies ?? []).filter(id => !visible.has(id))
        const dependencies = [...new Set([...value.dependencies, ...hidden])]
        const dependencyGrants = bindingsFor(taskScope(task), principal, { ...task, owner:value.owner, reviewer:value.reviewer }, dependencies)
        value = { title: value.title, owner: value.owner, reviewer: value.reviewer, acceptance: value.acceptance, dependencies, dependencyGrants }
        if (['working','reported','done'].includes(task.status)) return store.proposeChange({ operationId:input.operationId, taskId:task.id,
          expectedRevision:input.expectedRevision, actor:'user', value:{...value,description:task.description??''} })
      } else if (input.type === 'schedule') {
        if (task.owner === 'user' || task.reviewer === 'user') throw fail('Assign a Bot owner and independent Bot reviewer before scheduling')
        if (!['proposed','waiting'].includes(task.status) || task.blocked || task.stale || task.change) throw fail('Task is not ready to schedule')
        value = { kind:'personal', reference:`board:${task.id}:${task.revision}` }
      } else if (input.type === 'unschedule') {
        if (task.blocked || task.stale || task.change || !(task.status === 'ready' || task.status === 'waiting' && task.authority)) throw fail('Task is not scheduled')
      } else if (input.type === 'unblock') {
        if (!canClearUserBlock(task)) throw fail('This blocker is not assigned to the user')
        value = undefined
      } else if (input.type === 'card-details' || input.type === 'card-comment') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('Invalid card details')
        if (input.type === 'card-details') {
          if (Object.hasOwn(value, 'cycleId') && value.cycleId !== null && !board.cycles.some(cycle => cycle.id === value.cycleId)) throw fail('Cycle is unavailable')
          if (Object.hasOwn(value, 'moduleIds') && (!Array.isArray(value.moduleIds) || value.moduleIds.some(id => !board.modules.some(module => module.id === id)))) throw fail('Module is unavailable')
          if (Object.hasOwn(value, 'relations') && (!Array.isArray(value.relations) || value.relations.some(relation => relation?.taskId === task.id || !board.tasks.some(item => item.id === relation?.taskId)))) throw fail('Related task is unavailable')
          if (Object.hasOwn(value, 'subscribers') && (!Array.isArray(value.subscribers) || value.subscribers.some(id => !board.capabilities.actors.some(actor => actor.id === id)))) throw fail('Subscriber is unavailable')
          if (Object.hasOwn(value, 'custom')) {
            if (!value.custom || typeof value.custom !== 'object' || Array.isArray(value.custom)) throw fail('Invalid custom properties')
            for (const [key, item] of Object.entries(value.custom)) {
              const property = (board.properties ?? []).find(entry => entry.id === key)
              if (!property || !validCustomValue(property, item)) throw fail('Invalid custom property value')
            }
          }
          assertTaskDefinitionEdit(task, value)
        }
        if (input.type === 'card-details' && (
          (Object.hasOwn(value,'description') && value.description !== (task.description??''))
          || (Object.hasOwn(value,'type') && value.type !== (task.type ?? 'other')))
          && ['working','reported','done'].includes(task.status)) {
          if (retired) throw fail('Recover this task before proposing a change to its definition')
          const proposal=store.proposeChange({operationId:input.operationId,taskId:task.id,expectedRevision:input.expectedRevision,actor:'user',value:{
            title:task.title,owner:task.owner,reviewer:task.reviewer,acceptance:task.acceptance,dependencies:task.dependencies,
            dependencyGrants:task.dependencyGrants??[],description:value.description ?? task.description ?? '',type:value.type ?? task.type ?? 'other',
          }})
          const details=Object.fromEntries(Object.entries(value).filter(([key])=>key!=='description' && key!=='type'))
          if(Object.keys(details).length)store.command({operationId:`${input.operationId}:details`,taskId:task.id,expectedRevision:input.expectedRevision,actor:'user',type:'card-details',value:details})
          return proposal
        }
      } else if (input.type === 'submit' || input.type === 'restore') {
        if (input.type === 'submit' ? task.status !== 'draft' : task.status !== 'cancelled') throw fail('Task status does not allow this action')
        if (input.type === 'submit') {
          const missing = missingRequiredCustom(board.properties, task.custom)
          if (missing.length) throw fail(`Complete required custom properties: ${missing.join(', ')}`)
        }
      } else if (input.type === 'cancel') {
        if (task.status === 'done' || task.status === 'cancelled') throw fail('Task status does not allow this action')
        if (value !== undefined && value !== null && (typeof value !== 'object' || Array.isArray(value) || (value.reason !== undefined && (typeof value.reason !== 'string' || value.reason.length > 500)))) throw fail('Invalid cancellation reason')
      } else if (input.type === 'close-held-delivery') {
        if (value !== undefined) throw fail('Invalid cancellation reason')
      } else if (input.type === 'archive' || input.type === 'unarchive') {
        if (input.type === 'archive' ? task.archivedAt : !task.archivedAt) throw fail('Task archive state does not allow this action')
      } else if (input.type === 'release-assign') {
        if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'releaseId')
          || (value.releaseId !== null && !nonempty(value.releaseId))
          || (value.releasePosition !== undefined && value.releasePosition !== null && !nonempty(value.releasePosition))) throw fail('Invalid release assignment')
        if (retired && (!board.retired || !task.releaseId || value.releaseId !== null || value.releasePosition != null
          || !canDetachRetiredRelease(task, store.getRelease?.(task.releaseId)))) throw fail('This action is unavailable without an active group')
        value = { releaseId:value.releaseId, ...(Object.hasOwn(value, 'releasePosition') ? { releasePosition:value.releasePosition } : {}) }
      } else if (input.type === 'participants') {
        if (!value || typeof value !== 'object' || Array.isArray(value)
          || Object.keys(value).some(key => !['add','remove'].includes(key))
          || (value.add !== undefined && (!Array.isArray(value.add) || value.add.some(id => !nonempty(id))))
          || (value.remove !== undefined && (!Array.isArray(value.remove) || value.remove.some(id => !nonempty(id))))
          || !((value.add?.length ?? 0) + (value.remove?.length ?? 0))) throw fail('Invalid participant change')
      } else if (input.type === 'card-comment-edit' || input.type === 'card-comment-delete') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('Invalid card comment')
      } else if (input.type === 'reorder') {
        if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'afterId')
          || (value.afterId !== null && !nonempty(value.afterId))) throw fail('Invalid reorder request')
        value = { afterId:value.afterId }
      } else if (input.type === 'personal-progress') {
        if (scope.kind !== 'personal' || scope.id !== 'user' || task.scope !== 'personal:user' || task.owner !== 'user'
          || !value || !['todo', 'doing', 'finished'].includes(value.progress)) throw fail('Personal progress is unavailable')
        if (Object.hasOwn(value, 'afterId') && value.afterId !== null && !nonempty(value.afterId)) throw fail('Personal progress is unavailable')
        value = { progress:value.progress, ...(Object.hasOwn(value, 'afterId') ? {afterId:value.afterId} : {}) }
      } else if (input.type === 'move-item' || input.type === 'move-goal-item') {
        if (scope.kind !== 'room' || task.scope !== `room:${scope.id}` || !nonempty(value?.parentTaskId)) throw fail('Invalid item move')
        if (input.type === 'move-goal-item' && !board.tasks.some(row => row.id === value.itemId && row.parentTaskId === task.id
          && row.legacy && !row.legacy.ambiguous && !row.legacy.pending)) throw fail('Goal item unavailable')
      } else if (input.type === 'link-goal-items') {
        if (scope.kind !== 'room' || task.scope !== `room:${scope.id}` || !Array.isArray(value?.itemIds) || !value.itemIds.length) throw fail('Invalid goal item links')
        const visible = new Set(board.tasks.filter(row => row.legacy && row.originRoomId === scope.id && !row.legacy.ambiguous && !row.legacy.pending).map(row => row.id))
        if (value.itemIds.some(id => !visible.has(id))) throw fail('Goal item unavailable')
      } else if (input.type === 'share') {
        if (!value || !nonempty(value.targetRoomId) || !Array.isArray(value.fields)) throw fail('Invalid share request')
        value = { targetRoomId:value.targetRoomId, fields:value.fields }
      } else if (input.type === 'unshare') {
        if (!value || !nonempty(value.shareId)) throw fail('Invalid share request')
        value = { shareId:value.shareId }
      } else if (input.type === 'remove-image') {
        if (!images || !value || !nonempty(value.imageId)) throw fail('Invalid image command')
        value = { imageId: value.imageId }
      } else throw fail('Unsupported task command')
      return store.command({ operationId: input.operationId, taskId: task.id, expectedRevision: input.expectedRevision,
        actor: 'user', type: input.type, value, closedDelivery })
    },
    upload(scope, principal, input) {
      if (principal?.kind !== 'user' || !images) throw fail('Image upload is unavailable')
      assertWritable()
      if (!input || !nonempty(input.operationId) || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) throw fail('Invalid image request')
      const { task } = visibleTask(scope, principal, input.taskId)
      if (isRetiredTask(task, current().rooms)) throw fail('This action is unavailable without an active group')
      // Reject a stale edit before writing any content; the journal checks again.
      if (!store.operation(input.operationId) && task.revision !== input.expectedRevision) throw fail('Task changed; refresh the board')
      const references = images.stage(task.id, input.images)
      return store.command({ operationId: input.operationId, taskId: task.id, expectedRevision: input.expectedRevision,
        actor: 'user', type: 'attach', value: { images: references } })
    },
    uploadPrepared(scope, principal, input, references) {
      if (principal?.kind !== 'user' || !images) throw fail('Image upload is unavailable')
      assertWritable()
      if (!input || !nonempty(input.operationId) || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1 || !Array.isArray(references)) throw fail('Invalid image request')
      const { task } = visibleTask(scope, principal, input.taskId)
      if (isRetiredTask(task, current().rooms)) throw fail('This action is unavailable without an active group')
      if (task.revision !== input.expectedRevision) throw fail('Task changed; refresh the board')
      return store.command({ operationId: input.operationId, taskId: task.id, expectedRevision: input.expectedRevision,
        actor: 'user', type: 'attach', value: { images: references } })
    },
    image(scope, principal, taskId, imageId) {
      if (!images || !nonempty(imageId)) throw fail('Image is unavailable')
      const shown=view(scope,principal).tasks.find(item=>item.id===taskId)
      if(shown?.legacy && typeof goalImageReference==='function') {
        const item=goalImageReference(scope,taskId,imageId)
        return images.read(item.taskId,item.reference)
      }
      const { task } = visibleTask(scope, principal, taskId)
      const reference = task.attachments?.find(item => item.id === imageId)
      if (!reference) throw fail('Image is unavailable')
      return images.read(task.id, reference)
    },
    imageReference(scope, principal, taskId, imageId) {
      if (!images || !nonempty(imageId)) throw fail('Image is unavailable')
      const shown=view(scope,principal).tasks.find(item=>item.id===taskId)
      if(shown?.legacy && typeof goalImageReference==='function')return goalImageReference(scope,taskId,imageId)
      const { task } = visibleTask(scope, principal, taskId)
      const reference = task.attachments?.find(item => item.id === imageId)
      if (!reference) throw fail('Image is unavailable')
      return { taskId:task.id, reference }
    },
  }
}
