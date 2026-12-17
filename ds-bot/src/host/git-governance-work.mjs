import { createHash } from 'node:crypto'
import { inlineUntrusted } from '../shared/quoted-text-fence.js'
import { maskSecrets } from '../shared/secret-mask.js'
import { roleFromMemberRecord } from './plane-dispatcher.js'
import { planeOwnerRoles } from './plane-readiness.js'

function required(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Issue work requires ' + field + '.')
  return value.trim()
}

function issueLink(issue, spec) {
  const url = URL.parse(issue.url)
  const path = '/' + spec.repo + (spec.platform === 'gitlab' ? '/-/issues/' : '/issues/') + issue.number
  if (!Number.isSafeInteger(issue.number) || issue.number < 1 || !url || !['https:', 'http:'].includes(url.protocol)
    || url.username || url.password || url.search || url.hash || url.host !== spec.host.toLowerCase()
    || url.pathname.toLowerCase() !== path.toLowerCase()) {
    throw new Error('The issue URL does not identify this repository and issue number.')
  }
  return url.href
}

function references(task, url) {
  // A report title or evidence can mention a different issue. For cards
  // registered here only the source line identifies the work.
  const source = /^Issue (https?:\/\/\S+)\nVerified findings\n/.exec(task.description)
  if (source) return source[1].toLowerCase() === url.toLowerCase()
  const escaped = url.replace(/[.*+?^{}$()|[\]\\]/g, '\\$&')
  return new RegExp('(?:^|[\\s(<"\\[：:])' + escaped + '(?=$|[\\s)>"\\]#?，。；,;]|\\.(?:\\s|$))', 'i')
    .test([task.title, task.description].join('\n'))
}

function member(rt, room, value, field) {
  const target = required(value, field)
  const members = room.members.map(id => rt.botOf(id)).filter(bot => bot && !bot.private)
  const byId = members.find(bot => bot.id === target)
  const matches = byId ? [byId] : members.filter(bot => bot.name === target)
  if (matches.length !== 1 || /^no-role$/i.test(target)) {
    throw new Error('Set ' + field + ' to one public Bot ID or unique Bot name in this group.')
  }
  return matches[0].id
}

// A Plane association routes all writes through the user’s board. Never fall
// back to a local card if the binding, permission check or read fails.
async function planeWork({ rt, board, room, owner, url, taskId }) {
  const binding = rt.planeBoardBinding?.(room.id)
  if (!binding?.id) throw new Error('Restore the group’s Plane project binding before confirming issue work.')
  if (!taskId) {
    const page = await board({ action: 'list' })
    if (page.source !== 'plane' || page.project?.id !== binding.id) throw new Error('The Plane project changed.')
    const matches = page.items.filter(task => references(task, url))
    if (matches.length !== 1) {
      throw new Error('Check the linked Plane project for the original issue card. If absent, the user must confirm creation on the group board with the issue URL, owner role and acceptance criteria. Retry with its task_id.')
    }
    taskId = matches[0].id
  }
  const task = await board({ action: 'show', task_id: taskId })
  const current = rt.planeBoardBinding(room.id)
  const identifier = /^#\d+$/.test(taskId) ? binding.identifier + '-' + taskId.slice(1) : taskId
  if (!current || ['id', 'workspace', 'baseUrl', 'legacy', 'tokenName'].some(key => current[key] !== binding[key])
    || !task.id || (task.id !== taskId && task.identifier?.toLowerCase() !== identifier.toLowerCase()) || !references(task, url)
    || !['backlog', 'unstarted', 'started', 'in_review'].includes(task.statusGroup)) {
    throw new Error('Verify an open Plane work item linked to this exact issue in the bound project.')
  }
  const role = planeOwnerRoles(task.description)[0]
  const target = Object.hasOwn(current.roles ?? {}, role) ? current.roles[role]
    : roleFromMemberRecord({ name: role }) || (current.legacy ? undefined : role)
  if (!role || /^no-role$/i.test(role) || member(rt, room, target, 'Plane owner') !== owner) {
    throw new Error('The Plane card needs a confirmed owner role matching the requested Bot.')
  }
  return { source: 'plane', roomId: room.id, projectId: current.id, taskId: task.id,
    identifier: task.identifier ?? task.id, owner, status: task.statusGroup, created: false }
}

async function existingCard(board, url, roomId) {
  const page = await board({ action: 'list', query: url.slice(0, 200) })
  if (page.scope !== 'room:' + roomId || !Array.isArray(page.items)) throw new Error('Could not verify the group board.')
  if (page.nextCursor) throw new Error('Too many potential matches. Check the original issue card and supply its task_id.')
  let existing
  for (const row of page.items) {
    if (!['card', 'item', 'group_goal'].includes(row.kind)) continue
    const { task } = await board({ action: 'show', task_id: row.id })
    if (task?.id !== row.id) throw new Error('The board returned a different card. Check the original task_id.')
    if (!references(task, url)) continue
    if (existing) throw new Error('Multiple cards reference this issue. Verify the original and supply its task_id.')
    existing = task
  }
  return existing
}

// Search includes archived cards and show omits the archive flag. Verify the
// live list for revisions that could have been archived by the user.
async function verifyActive(board, task) {
  if (!(task.revision > 1) || !['proposed', 'waiting'].includes(task.status)) return
  const kind = task.parentTaskId ? 'item' : 'card'
  let cursor
  do {
    const page = await board({ action: 'list', kind, ...(cursor ? { cursor } : {}) })
    if (page.scope !== task.scope) break
    if (page.items.some(row => row.id === task.id && row.revision === task.revision)) return
    cursor = page.nextCursor
  } while (cursor)
  throw new Error('The issue card changed or was archived. Verify the original before retrying.')
}

export async function ensureIssueWork(rt, exec, { issue, spec, args }) {
  const session = exec?.agent?.id
  const actor = rt.selfOf?.(session)
  const group = rt.groupOwners?.get(session)
  const roomId = required(args.room_id ?? group?.roomId ?? spec.roomId, 'the project room_id')
  const room = rt.roomOf?.(roomId)
  const tool = rt.teamTools?.find(item => item.name === 'board_task')
  const url = issueLink(issue, spec)
  const plane = rt.hasPlaneBoardAssociation?.(roomId) === true
  const checkAccess = () => {
    exec?.signal?.throwIfAborted()
    const current = rt.roomOf?.(roomId)
    const bot = rt.botOf?.(actor)
    const mainForTurn = rt.isMainForTurn?.(session)
    if (!(rt.isMain?.(actor) ?? mainForTurn) || mainForTurn === false
      || !tool || rt.hiddenSessionTools?.(session)?.has('board_task')
      || rt.pluginDeniedRules?.(actor)?.scopedDenied?.has('board_task')
      || !bot || bot.private || rt.selfOf(session) !== actor || current?.id !== roomId || !current.members?.includes(actor)
      || (group && group.roomId !== roomId) || (spec.roomId && spec.roomId !== roomId)) {
      throw new Error('Issue work requires a Main Bot with board_task access in the selected project group.')
    }
    if ((rt.hasPlaneBoardAssociation?.(roomId) === true) !== plane) throw new Error('The group board binding changed.')
  }
  checkAccess()
  const owner = member(rt, room, args.owner, 'owner')
  const board = async input => {
    checkAccess()
    const result = await tool.execute({ room_id: roomId, ...input }, exec)
    checkAccess()
    return JSON.parse(result)
  }
  let taskId = args.task_id === undefined ? undefined : required(args.task_id, 'task_id')
  if (plane) return planeWork({ rt, board, room, owner, url, taskId })

  let task = taskId ? (await board({ action: 'show', task_id: taskId })).task : await existingCard(board, url, roomId)
  const created = !task && !taskId
  if (created) {
    const reviewer = member(rt, room, args.reviewer, 'reviewer')
    if (reviewer === owner) throw new Error('Assign an independent reviewer for the issue fix.')
    if ([actor, owner, reviewer].some(id => rt.goalDispatchBlocked?.(room, id))) throw new Error('The group or a participant is paused. Do not schedule issue work.')
    // Stable across Main Bots, restarts and changed triage wording. The board
    // journal serializes concurrent registrations and rejects conflicting IDs.
    const key = [spec.platform, spec.host, spec.repo, issue.number].join(':').toLowerCase()
    const digest = createHash('sha256').update(key).digest('hex')
    taskId = 'T-GIT' + digest.slice(0, 12).toUpperCase() + '-' + String(issue.number).padStart(4, '0')
    const value = {
      type: 'bugfix', owner, reviewer, acceptance: maskSecrets(required(args.acceptance, 'acceptance criteria')),
      title: inlineUntrusted('Fix #' + issue.number + ' ' + maskSecrets(String(issue.title ?? ''))),
      description: 'Issue ' + url + '\nVerified findings\n' + maskSecrets(required(args.evidence, 'evidence')),
    }
    const receipt = await board({ action: 'register', task_id: taskId, operation_id: 'git-issue:' + digest, change: { kind: 'create', value } })
    if (receipt.alreadyRegistered) throw new Error('This issue was registered in another group. Use the original project card.')
    task = (await board({ action: 'show', task_id: taskId })).task
  }
  if (!task?.id || (taskId && task.id !== taskId) || task.scope !== 'room:' + roomId || !references(task, url)
    || task.owner !== owner || !task.reviewer || task.reviewer === owner || !task.acceptance?.trim()
    || task.stale || task.archivedAt || !['proposed', 'waiting', 'ready', 'working', 'reported'].includes(task.status)) {
    throw new Error('Verify an active group card with the exact issue URL, owner, independent reviewer and acceptance criteria.')
  }
  if (task.reviewer !== 'user') member(rt, room, task.reviewer, 'reviewer')
  await verifyActive(board, task)
  return { source: 'board', taskId: task.id, identifier: task.id, roomId, owner, status: task.status, created }
}
