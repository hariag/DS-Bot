import { projectJournal } from './project-coordination.mjs'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { lstatSync, openSync, closeSync, readSync, fsyncSync, constants } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isPrivateDirectory, isPrivateFile } from './private-storage.mjs'
import { syncDirectorySync } from './directory-sync.mjs'
import { canConfigureReleaseTeam, invalidReleaseTeam, lifecyclePlan, resolveReleaseTeam } from './release-team.mjs'
import { isFeatureCard, isManualBoardTask, isUnassignedItemDraft } from './board-intake.mjs'
import { isCurrentReviewReceipt, recordReviewReceipt, requireReviewReceipts, reviewReceiptError } from './board-review-receipts.mjs'

// The caller must authenticate actors and authorize every command and query.
// This module is an isolated task journal: it does not send messages or prove
// that a DSH inbox or an external side effect has been durably committed.
const validId = x => typeof x === 'string' && x.length > 0 && x.length <= 256 && !/[\x00-\x1f]/.test(x)
const requireId = (x, field) => { if (!validId(x)) throw new Error(`invalid ${field}`); return x }
const checkAcceptor = (acceptor, owner, reviewer) => {
  if (acceptor === undefined) return
  requireId(acceptor, 'acceptor')
  if (['user', 'scheduler', owner, reviewer].includes(acceptor)) {
    throw reviewReceiptError('The business acceptor must be a Bot distinct from the owner and reviewer')
  }
}
const requireNewReport = (task) => {
  task.status = 'waiting'
  task.actionRevision = null
  task.evidence = null
  delete task.review
  delete task.reviewReceipts
}
const string = (x, field) => { if (typeof x !== 'string' || !x.trim() || Buffer.byteLength(x) > 8192) throw new Error(`invalid ${field}`); return x }
export const taskDefinitionFields = ['title', 'acceptance']
export function assertTaskDefinitionEdit(task, value) {
  if (!taskDefinitionFields.some(field => Object.hasOwn(value, field))) return
  const invalid = message => Object.assign(new Error(message), { code:'bot/invalid' })
  if (!['draft','proposed'].includes(task.status) || task.authority || task.actionRevision != null
    || task.evidence || task.change || task.archivedAt || task.stale || task.blocked) {
    throw invalid('Title and acceptance can be revised on an unblocked draft or proposed card before scheduling work.')
  }
  if (Object.hasOwn(value, 'title') && (typeof value.title !== 'string' || !value.title.trim() || value.title.length > 200)) {
    throw invalid('A title is required and must have no more than 200 characters.')
  }
  if (Object.hasOwn(value, 'acceptance') && (typeof value.acceptance !== 'string' || !value.acceptance.trim() || Buffer.byteLength(value.acceptance) > 8192)) {
    throw invalid('Acceptance criteria are required and must have no more than 8192 UTF-8 bytes.')
  }
  if (Object.hasOwn(value, 'description') && (typeof value.description !== 'string' || Buffer.byteLength(value.description) > 8192)) {
    throw invalid('The description must be text of no more than 8192 UTF-8 bytes.')
  }
}
const stable = value => {
  const seen = new Set(); let count = 0
  const visit = (x, depth) => {
    if (++count > 3000 || depth > 12) throw new Error('payload too complex')
    if (x === null || typeof x === 'boolean') return JSON.stringify(x)
    if (typeof x === 'string') { if (Buffer.byteLength(x) > 8192) throw new Error('payload string too long'); return JSON.stringify(x) }
    if (typeof x === 'number' && Number.isFinite(x)) return JSON.stringify(x)
    if (!x || typeof x !== 'object' || seen.has(x)) throw new Error('invalid JSON payload')
    const array = Array.isArray(x), proto = Object.getPrototypeOf(x)
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) throw new Error('invalid payload prototype')
    seen.add(x); const descriptors = Object.getOwnPropertyDescriptors(x), keys = Object.keys(descriptors)
    if (array && (keys.length !== x.length + 1 || keys.at(-1) !== 'length')) throw new Error('invalid array')
    const names = array ? Array.from({ length: x.length }, (_, i) => String(i)) : keys.sort()
    const parts = names.map(k => {
      const d = descriptors[k]
      if (!d || !d.enumerable || !Object.hasOwn(d, 'value') || ['__proto__', 'constructor', 'prototype'].includes(k)) throw new Error('invalid payload property')
      return array ? visit(d.value, depth + 1) : `${JSON.stringify(k)}:${visit(d.value, depth + 1)}`
    })
    seen.delete(x); return array ? `[${parts.join(',')}]` : `{${parts.join(',')}}`
  }
  const result = visit(value, 0)
  if (Buffer.byteLength(result) > 65536) throw new Error('payload too large')
  return result
}
const digest = x => createHash('sha256').update(stable(x)).digest('hex')
const read = row => row ? JSON.parse(row.body) : undefined
const actionId = (id, rev, kind) => digest([id, rev, kind])
export const boardRegistrationReference = task => `board:${task.id}:${task.revision}`
export const TASK_TYPES = ['requirement','design','feature','development','test','deployment','operations','bugfix','ui','ux','other']
const MAX_TASKS = 1000
const schema = [
  { type:'index', name:'actions_task', tbl_name:'actions', sql:'CREATE INDEX actions_task ON actions(task_id,state)' },
  { type:'index', name:'task_dependencies_reverse', tbl_name:'task_dependencies', sql:'CREATE INDEX task_dependencies_reverse ON task_dependencies(dependency_id,task_id)' },
  { type:'table', name:'actions', tbl_name:'actions', sql:'CREATE TABLE actions (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, revision INTEGER NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT, FOREIGN KEY(task_id) REFERENCES tasks(id))' },
  { type:'table', name:'admission_decisions', tbl_name:'admission_decisions', sql:'CREATE TABLE admission_decisions (operation_id TEXT PRIMARY KEY, action_id TEXT NOT NULL, admission_id TEXT, actor TEXT NOT NULL, task_revision INTEGER NOT NULL, previous_state TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL, FOREIGN KEY(action_id) REFERENCES actions(id))' },
  { type:'table', name:'admission_intents', tbl_name:'admission_intents', sql:'CREATE TABLE admission_intents (action_id TEXT PRIMARY KEY, admission_id TEXT NOT NULL UNIQUE, message_id TEXT NOT NULL UNIQUE, target_bot_id TEXT NOT NULL, target_session_id TEXT NOT NULL, task_revision INTEGER NOT NULL, action_revision INTEGER NOT NULL, payload_hash TEXT NOT NULL, payload TEXT NOT NULL, FOREIGN KEY(action_id) REFERENCES actions(id))' },
  { type:'table', name:'board_objects', tbl_name:'board_objects', sql:'CREATE TABLE board_objects (kind TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(kind,id))' },
  { type:'table', name:'board_requests', tbl_name:'board_requests', sql:'CREATE TABLE board_requests (operation_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, task_id TEXT NOT NULL, status TEXT NOT NULL, result TEXT, message TEXT)' },
  { type:'table', name:'events', tbl_name:'events', sql:'CREATE TABLE events (operation_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, task_id TEXT NOT NULL, result TEXT NOT NULL, FOREIGN KEY(task_id) REFERENCES tasks(id))' },
  { type:'table', name:'history', tbl_name:'history', sql:'CREATE TABLE history (sequence INTEGER PRIMARY KEY, operation_id TEXT NOT NULL, actor TEXT NOT NULL, task_id TEXT NOT NULL, before TEXT, after TEXT NOT NULL)' },
  { type:'table', name:'operations', tbl_name:'operations', sql:'CREATE TABLE operations (operation_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, subject_id TEXT NOT NULL, result TEXT NOT NULL)' },
  { type:'table', name:'proposals', tbl_name:'proposals', sql:'CREATE TABLE proposals (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, body TEXT NOT NULL)' },
  { type:'table', name:'releases', tbl_name:'releases', sql:'CREATE TABLE releases (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, body TEXT NOT NULL)' },
  { type:'table', name:'task_dependencies', tbl_name:'task_dependencies', sql:'CREATE TABLE task_dependencies (task_id TEXT NOT NULL, dependency_id TEXT NOT NULL, grant_id TEXT, PRIMARY KEY(task_id,dependency_id), FOREIGN KEY(task_id) REFERENCES tasks(id), FOREIGN KEY(dependency_id) REFERENCES tasks(id))' },
  { type:'table', name:'tasks', tbl_name:'tasks', sql:'CREATE TABLE tasks (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, body TEXT NOT NULL)' },
]
const keysOnly = (value, allowed) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k))) throw new Error('invalid fields')
}
const POSITION_DIGITS = '0123456789abcdefghijklmnopqrstuvwxyz'
const positionDigit = value => POSITION_DIGITS.indexOf(value)
const validPosition = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && value.at(-1) !== '0'
  && [...value].every(digit => positionDigit(digit) !== -1)
const positionMidpoint = (lower, upper) => {
  let prefix = ''
  for (let index = 0; ; index += 1) {
    if (prefix.length >= 256) throw new Error('invalid position')
    const left = index < lower.length ? positionDigit(lower[index]) : 0
    const right = upper !== null && index < upper.length ? positionDigit(upper[index]) : POSITION_DIGITS.length
    if (left === right) { prefix += POSITION_DIGITS[left]; continue }
    if (right - left > 1) return prefix + POSITION_DIGITS[Math.floor((left + right) / 2)]
    return prefix + POSITION_DIGITS[left] + positionMidpoint(lower.slice(index + 1), null)
  }
}
// Keys are base-36 fractions compared as strings: no trailing zero keeps
// lexicographic order equal to numeric order so a card can always be placed
// between two existing neighbours.
const positionBetween = (lower, upper) => {
  if (lower !== null && !validPosition(lower)) throw new Error('invalid position')
  if (upper !== null && !validPosition(upper)) throw new Error('invalid position')
  if (lower !== null && upper !== null && lower >= upper) throw new Error('invalid position order')
  return positionMidpoint(lower ?? '', upper)
}
const positionOf = task => task && typeof task.position === 'string' ? task.position : undefined
const compareCards = (left, right) => {
  const a = positionOf(left), b = positionOf(right)
  if (a === undefined && b !== undefined) return -1
  if (a !== undefined && b === undefined) return 1
  if (a !== undefined && a !== b) return a < b ? -1 : 1
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}
const cardLane = task => task.personalProgress ?? task.status
const sameCardLane = (left, right) => left.scope === right.scope && cardLane(left) === cardLane(right)
const TASK_TYPE_SET = new Set(TASK_TYPES)
const validTaskType = value => typeof value === 'string' && TASK_TYPE_SET.has(value)
const TASK_PRIORITIES = ['urgent', 'high', 'medium', 'low', 'none']
const CYCLE_STATUSES = new Set(['draft', 'upcoming', 'active', 'completed'])
const MODULE_STATUSES = new Set(['backlog', 'planned', 'in-progress', 'paused', 'completed', 'cancelled'])
const BOARD_OBJECT_KINDS = new Set(['cycle', 'module', 'intake', 'property'])
const PROPERTY_TYPES = new Set(['text', 'number', 'select', 'multiselect', 'date', 'boolean', 'url'])
const STATE_DEFAULTS = {
  draft: { label:'Draft', color:'#94a3b8', group:'backlog' },
  proposed: { label:'Preparing', color:'#a78bfa', group:'unstarted' },
  waiting: { label:'Waiting', color:'#60a5fa', group:'unstarted' },
  ready: { label:'Ready', color:'#38bdf8', group:'started' },
  working: { label:'In progress', color:'#22c55e', group:'started' },
  reported: { label:'Awaiting review', color:'#f59e0b', group:'started' },
  done: { label:'Done', color:'#16a34a', group:'completed' },
  cancelled: { label:'Cancelled', color:'#ef4444', group:'cancelled' },
}
const CUSTOM_VALUE_LIMIT = 2000
const INTAKE_STATUSES = new Set(['pending', 'accepted', 'declined', 'snoozed', 'duplicate'])
const RELATION_TYPES = new Set(['relates_to', 'duplicate_of', 'blocks', 'blocked_by'])
const VIEW_LAYOUTS = new Set(['board', 'list', 'table', 'calendar', 'timeline'])
const VIEW_GROUPS = new Set(['status', 'priority', 'assignee', 'type', 'none'])
const VIEW_ORDERS = new Set(['manual', 'due', 'priority', 'title'])
const VIEW_ACCESS = new Set(['public', 'private'])
const TASK_PRIORITY_SET = new Set(TASK_PRIORITIES)
const validPriority = value => typeof value === 'string' && TASK_PRIORITY_SET.has(value)
const validEstimate = value => value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1000)
const dateOrder = (startDate, dueDate) => !startDate || !dueDate || startDate <= dueDate
const dueDateIsValid = value => {
  if (typeof value !== 'string') return false
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(value)
  if (!match) return false
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3])
  if (month < 1 || month > 12 || day < 1) return false
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  if (day > days[month - 1]) return false
  return match[4] === undefined || (Number(match[4]) <= 23 && Number(match[5]) <= 59)
}
const applyCardDetails = (target, value) => {
  keysOnly(value, ['description', 'stage', 'dueDate', 'dueComplete', 'labels', 'checklist', 'coverImageId', 'type', 'priority', 'startDate', 'estimate', 'cycleId', 'moduleIds', 'relations', 'subscribers', 'custom', ...taskDefinitionFields])
  for (const field of taskDefinitionFields) if (Object.hasOwn(value, field)) target[field] = value[field].trim()
  if (Object.hasOwn(value, 'type')) {
    if (!validTaskType(value.type)) throw new Error('invalid card details')
    target.type = value.type
  }
  if (Object.hasOwn(value, 'stage')) {
    if (typeof value.stage !== 'string' || /[\r\n]/.test(value.stage) || Buffer.byteLength(value.stage.trim()) > 120) throw new Error('invalid task stage')
    if (value.stage.trim()) target.stage = value.stage.trim()
    else delete target.stage
  }
  if (Object.hasOwn(value, 'description')) {
    if (typeof value.description !== 'string' || Buffer.byteLength(value.description) > 8192) throw new Error('invalid card details')
    target.description = value.description
  }
  if (Object.hasOwn(value, 'dueDate')) {
    if (value.dueDate !== null && !dueDateIsValid(value.dueDate)) throw new Error('invalid card details')
    target.dueDate = value.dueDate
    if (!dateOrder(target.startDate, target.dueDate)) throw new Error('invalid card details')
  }
  if (Object.hasOwn(value, 'startDate')) {
    if (value.startDate !== null && !dueDateIsValid(value.startDate)) throw new Error('invalid card details')
    target.startDate = value.startDate
    if (!dateOrder(target.startDate, target.dueDate)) throw new Error('invalid card details')
  }
  if (Object.hasOwn(value, 'priority')) {
    if (!validPriority(value.priority)) throw new Error('invalid card details')
    target.priority = value.priority
  }
  if (Object.hasOwn(value, 'estimate')) {
    if (!validEstimate(value.estimate)) throw new Error('invalid card details')
    target.estimate = value.estimate
  }
  if (Object.hasOwn(value, 'cycleId')) {
    if (value.cycleId !== null && !validId(value.cycleId)) throw new Error('invalid card details')
    target.cycleId = value.cycleId
  }
  if (Object.hasOwn(value, 'moduleIds')) {
    if (!Array.isArray(value.moduleIds) || value.moduleIds.length > 20 || new Set(value.moduleIds).size !== value.moduleIds.length || value.moduleIds.some(id => !validId(id))) throw new Error('invalid card details')
    target.moduleIds = [...value.moduleIds]
  }
  if (Object.hasOwn(value, 'relations')) {
    if (!Array.isArray(value.relations) || value.relations.length > 50) throw new Error('invalid card details')
    const seen = new Set()
    target.relations = value.relations.map(relation => {
      keysOnly(relation, ['type', 'taskId'])
      if (!RELATION_TYPES.has(relation.type) || !validId(relation.taskId) || relation.taskId === target.id) throw new Error('invalid card details')
      const key = `${relation.type}:${relation.taskId}`
      if (seen.has(key)) throw new Error('invalid card details')
      seen.add(key)
      return { type:relation.type, taskId:relation.taskId }
    })
  }
  if (Object.hasOwn(value, 'subscribers')) {
    if (!Array.isArray(value.subscribers) || value.subscribers.length > 50 || new Set(value.subscribers).size !== value.subscribers.length || value.subscribers.some(id => !validId(id))) throw new Error('invalid card details')
    target.subscribers = [...value.subscribers]
  }
  if (Object.hasOwn(value, 'custom')) {
    if (!value.custom || typeof value.custom !== 'object' || Array.isArray(value.custom) || Object.keys(value.custom).length > 50) throw new Error('invalid card details')
    const custom = {}
    for (const [key, item] of Object.entries(value.custom)) {
      if (!validId(key)) throw new Error('invalid card details')
      if (item === null) { custom[key] = null; continue }
      if (typeof item === 'string') { if (Buffer.byteLength(item) > CUSTOM_VALUE_LIMIT) throw new Error('invalid card details'); custom[key] = item; continue }
      if (typeof item === 'number') { if (!Number.isFinite(item)) throw new Error('invalid card details'); custom[key] = item; continue }
      if (typeof item === 'boolean') { custom[key] = item; continue }
      if (Array.isArray(item) && item.length <= 50 && item.every(entry => typeof entry === 'string' && Buffer.byteLength(entry) <= 200)) { custom[key] = [...item]; continue }
      throw new Error('invalid card details')
    }
    target.custom = custom
  }
  if (Object.hasOwn(value, 'dueComplete')) {
    if (typeof value.dueComplete !== 'boolean') throw new Error('invalid card details')
    target.dueComplete = value.dueComplete
  }
  if (Object.hasOwn(value, 'labels')) {
    if (!Array.isArray(value.labels) || value.labels.length > 20 || value.labels.some(label => typeof label !== 'string' || !label.trim() || Buffer.byteLength(label) > 40)) throw new Error('invalid card details')
    const labels = value.labels.map(label => label.trim())
    if (new Set(labels).size !== labels.length) throw new Error('invalid card details')
    target.labels = labels
  }
  if (Object.hasOwn(value, 'checklist')) {
    if (!Array.isArray(value.checklist) || value.checklist.length > 100) throw new Error('invalid card details')
    const ids = new Set()
    target.checklist = value.checklist.map(item => {
      keysOnly(item, ['id', 'text', 'checked'])
      if (!validId(item.id) || ids.has(item.id) || typeof item.text !== 'string' || !item.text.trim() || Buffer.byteLength(item.text) > 512 || typeof item.checked !== 'boolean') throw new Error('invalid card details')
      ids.add(item.id)
      return { id: item.id, text: item.text.trim(), checked: item.checked }
    })
  }
  if (Object.hasOwn(value, 'coverImageId')) {
    // A cover names an image already on the card; a new card has no
    // attachments, so it can only be chosen after an upload.
    if (value.coverImageId !== null && (typeof value.coverImageId !== 'string' || !(target.attachments ?? []).some(item => item.id === value.coverImageId))) throw new Error('invalid card details')
    target.coverImageId = value.coverImageId
  }
}

const VIEW_FILTER_KEYS = ['search', 'member', 'label', 'due', 'type', 'priority', 'conditions']
const VIEW_FILTER_FIELDS = new Set(['title', 'status', 'priority', 'type', 'assignee', 'label', 'dueDate', 'startDate', 'estimate'])
const VIEW_FILTER_OPERATORS = new Set(['is', 'is_not', 'any_of', 'contains', 'is_empty', 'is_not_empty', 'before', 'after', 'between'])
const VIEW_DISPLAY_KEYS = ['type', 'priority', 'estimate', 'startDate', 'dueDate', 'assignee', 'labels', 'checklist', 'comments', 'attachments']
const normalizeViewFilters = value => {
  if (value === undefined) return undefined
  keysOnly(value, VIEW_FILTER_KEYS)
  for (const [key, item] of Object.entries(value)) {
    if (key === 'conditions') {
      if (!Array.isArray(item) || item.length > 20) throw new Error('invalid view filters')
      for (const condition of item) {
        keysOnly(condition, ['field', 'operator', 'value'])
        if (!VIEW_FILTER_FIELDS.has(condition.field) || !VIEW_FILTER_OPERATORS.has(condition.operator)) throw new Error('invalid view filters')
        if (condition.value !== undefined && (typeof condition.value !== 'string' || Buffer.byteLength(condition.value) > 512)) throw new Error('invalid view filters')
      }
    } else if (typeof item !== 'string' || Buffer.byteLength(item) > 512) throw new Error('invalid view filters')
  }
  return { ...value, ...(Array.isArray(value.conditions) ? { conditions:value.conditions.map(condition => ({ ...condition })) } : {}) }
}
const normalizeViewDisplay = value => {
  if (value === undefined) return undefined
  keysOnly(value, VIEW_DISPLAY_KEYS)
  for (const item of Object.values(value)) if (typeof item !== 'boolean') throw new Error('invalid view display')
  return { ...value }
}

/** Open a private task journal. The containing directory must be private. */
export function openTaskStore(path, { conversationKind = () => 'group', onProjectEvent, onTaskCommit, authorize = () => false, verifyRegistration = () => false, verifyEvidence = () => false, verifyGoalItems = () => false, verifyReceipt = () => false, verifyReviewRecovery = () => false, verifyClosedDelivery = () => undefined, verifyInvalidation = () => false, verifyAttachment = () => false, verifyShare = () => false, verifyDependency = () => false, verifyAdmission = () => false, recoveryRoster = () => undefined, assertWriteLock = () => { throw new Error('write lock required') } } = {}) {
  if (!isAbsolute(path)) throw new Error('database path must be absolute')
  const dir = lstatSync(dirname(path))
  if (!isPrivateDirectory(dirname(path), dir)) throw new Error('database directory must be private')
  let created = false
  try {
    if (!lstatSync(path)) throw new Error('unreachable')
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
    assertWriteLock()
    const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600)
    fsyncSync(fd); closeSync(fd); created = true
  }
  const file = lstatSync(path)
  if (!isPrivateFile(path, file)) throw new Error('database must be a private file')
  if (!created) {
    // Refuse an unknown file before sqlite opens it: a failed constructor can
    // leave the handle to be reclaimed only by GC, which keeps the file locked.
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const header = Buffer.alloc(16), bytes = readSync(fd, header, 0, header.length, 0)
      if (bytes !== header.length || header.toString('latin1') !== 'SQLite format 3\u0000') throw new Error('unknown or damaged task database')
    } finally { closeSync(fd) }
  }
  const db = new DatabaseSync(path)
  db.exec('PRAGMA busy_timeout=0; PRAGMA synchronous=EXTRA; PRAGMA foreign_keys=ON')
  if (created) db.exec('PRAGMA journal_mode=DELETE')
  if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete') { db.close(); throw new Error('invalid task journal mode') }
  const version = db.prepare('PRAGMA user_version').get().user_version
  if (!created && (db.prepare('PRAGMA application_id').get().application_id !== 0x44534254 || ![5, 6, 7].includes(version) || db.prepare('PRAGMA quick_check').get().quick_check !== 'ok')) { db.close(); throw new Error('unknown or damaged task database') }
  if (created) {
    db.exec('BEGIN IMMEDIATE')
    for (const item of schema.filter(item => item.type === 'table')) db.exec(item.sql)
    for (const item of schema.filter(item => item.type === 'index')) db.exec(item.sql)
    db.exec('PRAGMA application_id=1146307156; PRAGMA user_version=7')
    try { assertWriteLock(); db.exec('COMMIT') } catch (e) { try { db.exec('ROLLBACK') } finally { db.close() }; throw e }
    syncDirectorySync(dirname(path))
  } else if (version < 7) {
    // Older schemas lack the objects added since their version. Create only the
    // missing objects after proving every existing object still matches its
    // declared SQL.
    const existing = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all()
    const expected = new Map(schema.map(item => [`${item.type}:${item.name}`, item]))
    if (existing.some(item => expected.get(`${item.type}:${item.name}`)?.sql !== item.sql)) { db.close(); throw new Error('unknown or damaged task database schema') }
    const missing = schema.filter(item => !existing.some(row => row.type === item.type && row.name === item.name))
    assertWriteLock()
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const item of missing) db.exec(item.sql)
      db.exec('PRAGMA user_version=7')
      db.exec('COMMIT')
    } catch (error) { try { db.exec('ROLLBACK') } finally { db.close() }; throw error }
    syncDirectorySync(dirname(path))
  }
  const objects = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all().map(row => ({ ...row }))
  if (JSON.stringify(objects) !== JSON.stringify(schema) || db.prepare('PRAGMA foreign_key_check').all().length) { db.close(); throw new Error('unknown or damaged task database schema') }
  try {
    const rows = db.prepare('SELECT id,revision,body FROM tasks').all(), expected = new Map()
    if (rows.length > MAX_TASKS) throw new Error('task limit exceeded')
    for (const row of rows) {
      const task = JSON.parse(row.body), dependencies = task.dependencies, bindings = task.dependencyGrants ?? []
      if (task.id !== row.id || task.revision !== row.revision || !Array.isArray(dependencies) || dependencies.length > 100 || new Set(dependencies).size !== dependencies.length || !Array.isArray(bindings)) throw new Error('invalid task record')
      const grants = new Map()
      for (const binding of bindings) { if (!validId(binding?.taskId) || !validId(binding?.grantId) || grants.has(binding.taskId) || !dependencies.includes(binding.taskId)) throw new Error('invalid dependency binding'); grants.set(binding.taskId, binding.grantId) }
      for (const id of dependencies) { if (!validId(id)) throw new Error('invalid dependency'); expected.set(JSON.stringify([row.id,id]), grants.get(id) ?? null) }
    }
    const edges = db.prepare('SELECT task_id,dependency_id,grant_id FROM task_dependencies').all()
    if (edges.length !== expected.size || edges.some(edge => !expected.has(JSON.stringify([edge.task_id,edge.dependency_id])) || expected.get(JSON.stringify([edge.task_id,edge.dependency_id])) !== edge.grant_id)) throw new Error('dependency index mismatch')
  } catch { db.close(); throw new Error('unknown or damaged task dependency index') }
  const getRow = db.prepare('SELECT * FROM tasks WHERE id=?')
  const getTask = id => read(getRow.get(id))
  const taskRows = db.prepare('SELECT body FROM tasks ORDER BY id')
  const getAll = () => taskRows.all().map(read)
  const boardActionRows = db.prepare(`SELECT id,task_id AS taskId,revision,kind,actor,state,receipt FROM actions
    WHERE task_id IN (SELECT value FROM json_each(?)) AND state IN ('pending','claimed','accepted','uncertain') ORDER BY rowid`)
  const getReleaseRow = db.prepare('SELECT * FROM releases WHERE id=?')
  const getRelease = id => read(getReleaseRow.get(id))
  const releaseRows = db.prepare('SELECT body FROM releases ORDER BY id')
  const getAllReleases = () => releaseRows.all().map(read)
  const getBoardObjectRow = db.prepare('SELECT body FROM board_objects WHERE kind=? AND id=?')
  const getBoardObject = (kind, id) => { const row = getBoardObjectRow.get(kind, id); return row ? read(row) : undefined }
  const boardObjectRows = db.prepare('SELECT body FROM board_objects WHERE kind=? ORDER BY id')
  const getAllBoardObjects = kind => boardObjectRows.all(kind).map(read)
  const saveBoardObject = (before, after) => {
    if (before) {
      if (db.prepare('UPDATE board_objects SET revision=?,body=? WHERE kind=? AND id=? AND revision=?').run(after.revision, JSON.stringify(after), after.kind, after.id, before.revision).changes !== 1) throw new Error('cycle or module revision conflict')
    } else db.prepare('INSERT INTO board_objects(kind,id,revision,body) VALUES(?,?,?,?)').run(after.kind, after.id, after.revision, JSON.stringify(after))
  }
  const deleteBoardObject = before => db.prepare('DELETE FROM board_objects WHERE kind=? AND id=? AND revision=?').run(before.kind, before.id, before.revision).changes === 1
  const saveRelease = (before, after) => {
    if (before) {
      if (db.prepare('UPDATE releases SET revision=?,body=? WHERE id=? AND revision=?').run(after.revision, JSON.stringify(after), before.id, before.revision).changes !== 1) throw new Error('release revision conflict')
    } else db.prepare('INSERT INTO releases(id,revision,body) VALUES(?,?,?)').run(after.id, after.revision, JSON.stringify(after))
    coordination.releaseChanged(before,after,audit)
  }
  const compareReleaseItems = (left, right) => {
    const a = typeof left.releasePosition === 'string' ? left.releasePosition : undefined
    const b = typeof right.releasePosition === 'string' ? right.releasePosition : undefined
    if (a === undefined && b !== undefined) return -1
    if (a !== undefined && b === undefined) return 1
    if (a !== undefined && a !== b) return a < b ? -1 : 1
    return compareCards(left, right)
  }
  const releaseItems = id => getAll().filter(task => task.releaseId === id).sort(compareReleaseItems)
  const releaseMembershipEditable = task => !task?.releaseId || ['draft','queued'].includes(getRelease(task.releaseId)?.status)
  const releaseOrder = scope => getAllReleases().filter(release => release.scope === scope).sort((left, right) => left.position < right.position ? -1 : left.position > right.position ? 1 : 0)
  const releasePositionAfter = (releaseId, afterId, exceptId) => {
    const items = releaseItems(releaseId).filter(task => task.id !== exceptId)
    let index = -1
    if (afterId === null) {
      // Release assignment appends by default; item reordering passes an explicit afterId.
      const last = items.at(-1)
      return positionBetween(typeof last?.releasePosition === 'string' ? last.releasePosition : null, null)
    }
    if (afterId !== null) {
      index = items.findIndex(task => task.id === afterId)
      if (index === -1) throw new Error('release item target unavailable')
    }
    const previous = index >= 0 ? items[index] : undefined
    const next = items[index + 1]
    const before = typeof previous?.releasePosition === 'string' ? previous.releasePosition : undefined
    const after = typeof next?.releasePosition === 'string' ? next.releasePosition : undefined
    if (before !== undefined && after !== undefined) return positionBetween(before, after)
    if (after !== undefined) return positionBetween(null, after)
    if (before !== undefined) return positionBetween(before, null)
    return positionBetween(null, null)
  }
  const RELEASE_GATES = ['docs', 'artifacts', 'environment', 'summary']
const RELEASE_GATE_STATUSES = new Set(['pending', 'passed', 'failed'])
const defaultReleaseGates = () => Object.fromEntries(RELEASE_GATES.map(gate => [gate, { status:'pending' }]))
const gatesPassed = release => {
  const gates = release?.gates
  return !!gates && RELEASE_GATES.every(gate => gates[gate]?.status === 'passed')
}
const releaseIsDone = release => {
    if (!release || release.status !== 'running' || !gatesPassed(release)) return false
    const items = releaseItems(release.id)
    return items.length > 0 && items.every(task => task.status === 'done' && task.stale !== true && !unfinishedItems.get(task.id) && (!task.goalItemIds?.length || verifyGoalItems(task) === true))
  }
  const startReleaseTx = release => {
    if (!release || !['draft','queued'].includes(release.status)) throw new Error('release is not startable')
    if (getAllReleases().some(item => item.scope === release.scope && item.status === 'running' && item.id !== release.id)) throw new Error('another release is running in this scope')
    const items = releaseItems(release.id)
    if (!items.length) throw new Error('release has no items')
    const nextRelease = { ...release, revision: release.revision + 1, status:'running', startedAt: Date.now(), updatedAt: Date.now() }
    saveRelease(release, nextRelease)
    const parents = new Set(items.map(task => task.id))
    // Human-planned items enter the normal receipt-based workflow when this release
    // is explicitly started. Chat-tracked items continue in their existing sessions.
    const executableItems = getAll().filter(task => parents.has(task.parentTaskId) && !isManualBoardTask(task))
    for (const task of [...items, ...executableItems]) {
      if (isUnassignedItemDraft(task) || !['draft','proposed','waiting','ready'].includes(task.status) || task.blocked || task.stale) continue
      let next = { ...task, revision: task.revision + 1, authority: { kind:'personal', reference:boardRegistrationReference({ id:task.id, revision:task.revision + 1 }) } }
      if (next.status === 'draft' || next.status === 'proposed') next.status = 'waiting'
      save(task, next)
      if (dependenciesDone(next)) ready(next)
    }
    return nextRelease
  }
  const reconcileRelease = releaseId => {
    const release = getRelease(releaseId)
    if (!releaseIsDone(release)) return release
    const published = { ...release, revision: release.revision + 1, status:'published', publishedAt: Date.now(), updatedAt: Date.now() }
    saveRelease(release, published)
    const next = releaseOrder(release.scope).find(item => item.status === 'queued')
    if (next) {
      db.exec('SAVEPOINT next_release')
      try { startReleaseTx(next); db.exec('RELEASE next_release') }
      catch { db.exec('ROLLBACK TO next_release'); db.exec('RELEASE next_release') }
    }
    return published
  }
  const getProposalRow = db.prepare('SELECT * FROM proposals WHERE id=?')
  const getProposal = id => read(getProposalRow.get(id))
  const getAllProposals = () => db.prepare('SELECT body FROM proposals ORDER BY id').all().map(read)
  const saveProposal = (before, after) => {
    if (before) {
      if (db.prepare('UPDATE proposals SET revision=?,body=? WHERE id=? AND revision=?').run(after.revision, JSON.stringify(after), before.id, before.revision).changes !== 1) throw new Error('proposal revision conflict')
    } else db.prepare('INSERT INTO proposals(id,revision,body) VALUES(?,?,?)').run(after.id, after.revision, JSON.stringify(after))
  }
  const appendPosition = scope => {
    let last
    for (const task of getAll()) {
      if (task.scope !== scope) continue
      const value = positionOf(task)
      if (value !== undefined && (last === undefined || value > last)) last = value
    }
    return positionBetween(last ?? null, null)
  }
  const laneOrder = (scope, lane, exceptId) => getAll()
    .filter(task => task.scope === scope && cardLane(task) === lane && task.id !== exceptId)
    .sort(compareCards)
  const positionAfter = (scope, lane, afterId, exceptId) => {
    const list = laneOrder(scope, lane, exceptId)
    let index = -1
    if (afterId !== null) {
      if (afterId === exceptId) throw new Error('invalid reorder')
      index = list.findIndex(task => task.id === afterId)
      if (index === -1) throw new Error('reorder target unavailable')
    }
    const previous = index >= 0 ? list[index] : undefined
    const next = list[index + 1]
    const before = positionOf(previous), after = positionOf(next)
    if (before !== undefined && after !== undefined) return positionBetween(before, after)
    if (after !== undefined) return positionBetween(null, after)
    if (before !== undefined) return positionBetween(before, null)
    return positionBetween(null, null)
  }
  const getOp = db.prepare('SELECT * FROM events WHERE operation_id=?')
  const addOp = db.prepare('INSERT INTO events(operation_id,fingerprint,task_id,result) VALUES(?,?,?,?)')
  const update = db.prepare('UPDATE tasks SET revision=?,body=? WHERE id=? AND revision=?')
  const insertEdge = db.prepare('INSERT INTO task_dependencies(task_id,dependency_id,grant_id) VALUES(?,?,?)')
  const insertEdges = task => { const grants = new Map((task.dependencyGrants ?? []).map(entry => [entry.taskId, entry.grantId])); for (const id of task.dependencies) insertEdge.run(task.id, id, grants.get(id) ?? null) }
  const reverseEdges = db.prepare('SELECT task_id FROM task_dependencies WHERE dependency_id=? ORDER BY task_id')
  const dependents = id => reverseEdges.all(id).map(row => row.task_id)
  const recoveryHasDelivery = db.prepare(`SELECT 1 FROM actions a WHERE a.task_id=? AND
    (a.state IN ('claimed','accepted','uncertain') OR (a.state='pending' AND
      (a.receipt IS NOT NULL OR EXISTS (SELECT 1 FROM admission_intents i WHERE i.action_id=a.id)))) LIMIT 1`)
  const cancelRecoveryActions = db.prepare("UPDATE actions SET state='cancelled' WHERE task_id=? AND state='pending'")

  function recoveryCards(taskId, rooms, tasks) {
    const task = tasks.find(card => card.id === taskId)
    if (!task?.scope.startsWith('room:') || Object.hasOwn(rooms, task.scope.slice(5)) || task.parentTaskId) return
    const cards = [task]
    const included = new Set([taskId])
    for (let i = 0; i < cards.length; i++) {
      for (const child of tasks.filter(card => card.parentTaskId === cards[i].id)) {
        if (included.has(child.id)) return
        cards.push(child)
        included.add(child.id)
      }
    }
    if (cards.some(card => card.scope !== task.scope || !['draft','proposed','waiting','ready'].includes(card.status)
      || card.archivedAt || card.evidence || card.workSessionId || card.review || card.change || card.stale || card.blocked
      || card.releaseId || card.goalItemIds?.length || card.shares?.some(share => !share.revoked)
      || card.dependencyGrants?.length || card.dependencies.some(id => !included.has(id))
      || dependents(card.id).some(id => !included.has(id)) || recoveryHasDelivery.get(card.id))) return
    return cards
  }

  function recoveryDestination(cards, room, bots) {
    if (!Array.isArray(room?.members)) return false
    const eligible = id => id === 'user' || (Object.hasOwn(bots, id) && bots[id]?.private !== true && room.members.includes(id))
    return cards.every(card => (isUnassignedItemDraft(card) || (eligible(card.owner) && eligible(card.reviewer)))
      && (card.acceptor === undefined || eligible(card.acceptor)) && (card.participants ?? []).every(eligible))
  }
  let audit
  const addHistory = db.prepare('INSERT INTO history(operation_id,actor,task_id,before,after) VALUES(?,?,?,?,?)')
  const historyHead = db.prepare('SELECT COALESCE(MAX(sequence), 0) AS sequence FROM history')
  const proposalTaskHistory = db.prepare(`SELECT before,after FROM history
    WHERE task_id=? AND json_extract(after,'$.id')=?
      AND json_extract(after,'$.revision')>? AND json_extract(after,'$.revision')<=?
    ORDER BY sequence LIMIT 101`)
  const commentMetadata = new Set(['revision', 'comments', 'boardActivity'])
  const proposalReview = proposal => {
    if (!validId(proposal.taskId)) return { state:'unavailable' }
    const task = getTask(proposal.taskId)
    if (proposal.kind === 'create') return { state:task ? 'unavailable' : 'ready' }
    if (!task || task.scope !== proposal.scope || task.archivedAt) return { state:'unavailable' }
    const current = { currentRevision:task.revision, currentStatus:task.status }
    const result = state => ({ state, ...current })
    const base = proposal.baseRevision
    if (task.revision === base) return result('ready')
    if (proposal.kind !== 'update' || proposal.command?.type !== 'card-details'
      || !Number.isSafeInteger(base) || base < 1 || task.revision < base || task.revision - base > 100) return result('conflict')
    // Verify every intervening revision. Comparing endpoints alone would miss a
    // semantic change followed by a reversal, or a comment recording a review.
    let last, revision = base
    for (const row of proposalTaskHistory.all(task.id, task.id, base, task.revision)) {
      const before = row.before && JSON.parse(row.before), after = JSON.parse(row.after)
      if (before?.id !== task.id || before.revision !== revision || after.revision !== revision + 1
        || (last && !isDeepStrictEqual(before, last))) return result('conflict')
      revision = after.revision
      const keys = new Set([...Object.keys(before), ...Object.keys(after)])
      if ([...keys].some(key => !commentMetadata.has(key) && !isDeepStrictEqual(before[key], after[key]))) return result('conflict')
      last = after
    }
    return result(isDeepStrictEqual(last, task) ? 'comments-only' : 'conflict')
  }
  const roomTaskChanges = db.prepare(`SELECT sequence,operation_id,before,after FROM history
    WHERE sequence>? AND sequence<=? AND json_extract(after,'$.scope')=?
      AND json_extract(after,'$.type') IN ('feature','bugfix') AND json_extract(after,'$.parentTaskId') IS NULL
    ORDER BY sequence LIMIT ?`)
  const snapshot = row => row ? JSON.parse(JSON.stringify(row)) : null
  const recordCommit = (before, after, info) => {
    const id = after?.id ?? before?.id
    if (!id) return
    const existing = committed.get(id)
    committed.set(id, {
      before: existing ? existing.before : snapshot(before),
      after: snapshot(after),
      operationId: info?.operationId,
      actor: info?.actor,
    })
  }
  const save = (before, after) => {
    if (update.run(after.revision, JSON.stringify(after), before.id, before.revision).changes !== 1) throw new Error('revision conflict')
    if (stable(before.dependencies) !== stable(after.dependencies) || stable(before.dependencyGrants ?? []) !== stable(after.dependencyGrants ?? [])) {
      db.prepare('DELETE FROM task_dependencies WHERE task_id=?').run(after.id); insertEdges(after)
    }
    if (!audit) throw new Error('missing audit context')
    addHistory.run(audit.operationId, audit.actor, before.id, JSON.stringify(before), JSON.stringify(after))
    recordCommit(before, after, audit)
    coordination.taskChanged(before,after,audit)
    if (after.parentTaskId && before.status === 'done' && !before.stale && !before.blocked
      && (after.status !== 'done' || after.stale || after.blocked)) {
      const parent = getTask(after.parentTaskId)
      if (parent && !parent.stale && ['reported','done'].includes(parent.status)) {
        db.prepare("UPDATE actions SET state='cancelled' WHERE task_id=? AND state='pending'").run(parent.id)
        db.prepare("UPDATE actions SET state='uncertain',receipt=COALESCE(receipt,'item acceptance changed') WHERE task_id=? AND state IN ('claimed','accepted')").run(parent.id)
        const priorItems = parent.blocked?.reason === 'item acceptance changed' && Array.isArray(parent.blocked.itemTaskIds) ? parent.blocked.itemTaskIds : []
        save(parent, { ...parent, revision:parent.revision + 1, stale:true,
          blocked:{ reason:'item acceptance changed', condition:'revalidate items and card', owner:parent.reviewer,
            itemTaskIds:[...new Set([...priorItems, after.id])] } })
      }
    }
    if (after.parentTaskId) {
      const parent = getTask(after.parentTaskId)
      if (parent) reconcileItemAcceptanceBlock(parent)
    }
    if (before.parentTaskId && before.parentTaskId !== after.parentTaskId) {
      const oldParent = getTask(before.parentTaskId)
      if (oldParent) reconcileItemAcceptanceBlock(oldParent)
    }
    reconcileItemAcceptanceBlock(after)
  }
  const addAction = db.prepare("INSERT OR IGNORE INTO actions(id,task_id,revision,kind,actor,state) VALUES(?,?,?,?,?,'pending')")
  const action = (task, kind, actor) => {
    if (!isManualBoardTask(task)) addAction.run(actionId(task.id, task.actionRevision, kind), task.id, task.actionRevision, kind, actor)
  }
  let poisoned = false, inTransaction = false, committed = new Map()
  const tx = fn => {
    if (poisoned) throw new Error('task store requires reconciliation')
    if (inTransaction) return fn()
    assertWriteLock()
    const dirNow = lstatSync(dirname(path)), fileNow = lstatSync(path)
    if (dirNow.dev !== dir.dev || dirNow.ino !== dir.ino || fileNow.dev !== file.dev || fileNow.ino !== file.ino) throw new Error('task database identity changed')
    coordination.assertIdentity()
    committed = new Map()
    db.exec('BEGIN IMMEDIATE'); let committing = false; inTransaction = true
    coordination.begin()
    let value
    try { value = fn(); assertWriteLock(); committing = true; db.exec('COMMIT') } catch (e) { committed = new Map(); try { db.exec('ROLLBACK') } catch { poisoned = true }; if (committing) poisoned = true; throw e } finally { inTransaction = false }
    coordination.committed()
    if (committed.size && typeof onTaskCommit === 'function') {
      const batch = [...committed.values()]
      committed = new Map()
      try { onTaskCommit(batch) } catch {}
    } else {
      committed = new Map()
    }
    return value
  }
  let coordination
  try { coordination = projectJournal(db, path, {tx,assertWriteLock,getTask,getRelease,conversationKind,onCommit:onProjectEvent}) }
  catch (error) { db.close(); throw error }
  const transact = (op, actor, payload, permission, work) => tx(() => {
    const subject = permission()
    if (authorize(subject) !== true) throw new Error('not authorized')
    requireId(op, 'operation id'); const fingerprint = digest(payload); const existing = getOp.get(op)
    if (existing) { if (existing.fingerprint !== fingerprint) throw new Error('operation id conflict'); return JSON.parse(existing.result) }
    if (actor !== 'user' && actor !== 'scheduler') coordination.requireAcknowledged(subject.parentTaskId ? {...subject.task,parentTaskId:subject.parentTaskId} : subject.task,actor)
    audit = { operationId: op, actor }; try { const result = work(); addOp.run(op, fingerprint, result.id, JSON.stringify(result)); return result } finally { audit = undefined }
  })
  const getRequest = db.prepare('SELECT * FROM board_requests WHERE operation_id=?')
  const getSubjectOp = db.prepare('SELECT * FROM operations WHERE operation_id=?')
  const addSubjectOp = db.prepare('INSERT INTO operations(operation_id,fingerprint,subject_id,result) VALUES(?,?,?,?)')
  // Releases and proposals are not task rows, so their durable operation
  // receipt uses the FK-free operations table instead of events.
  const transactSubject = (op, actor, payload, permission, work) => tx(() => {
    if (authorize(permission()) !== true) throw new Error('not authorized')
    requireId(op, 'operation id'); const fingerprint = digest(payload); const existing = getSubjectOp.get(op)
    if (existing) { if (existing.fingerprint !== fingerprint) throw new Error('operation id conflict'); return JSON.parse(existing.result) }
    audit = { operationId: op, actor }
    try { const result = work(); addSubjectOp.run(op, fingerprint, result.id, JSON.stringify(result)); return result } finally { audit = undefined }
  })
  const checkGraph = (id, depends) => {
    if (!Array.isArray(depends) || depends.length > 100 || new Set(depends).size !== depends.length) throw new Error('invalid dependencies')
    for (const dep of depends) requireId(dep, 'dependency')
    const seen = new Set()
    const pending = [...depends]
    while (pending.length) { const taskId = pending.pop(); if (taskId === id) throw new Error('dependency cycle'); if (seen.has(taskId)) continue; seen.add(taskId); if (seen.size > 10000) throw new Error('dependency graph too large'); const t = getTask(taskId); if (!t) throw new Error('unknown dependency'); pending.push(...t.dependencies) }
  }
  const validDependency = (task, dep) => {
    if (!dep) return false
    if (dep.scope === task.scope) return true
    const binding = (task.dependencyGrants ?? []).find(entry => entry.taskId === dep.id)
    const grant = dep.shares?.find(entry => entry.id === binding?.grantId && !entry.revoked && entry.taskId === dep.id && entry.targetRoomId === task.scope.slice(5))
    return !!grant && task.scope.startsWith('room:') && verifyDependency(task, dep, grant) === true
  }
  const checkBindings = (task, dependencies, bindings) => {
    if (!Array.isArray(bindings) || bindings.length > 100) throw new Error('invalid dependency grants')
    const ids = new Set()
    for (const binding of bindings) { keysOnly(binding, ['taskId','grantId']); requireId(binding.taskId, 'dependency'); requireId(binding.grantId, 'grant id'); if (ids.has(binding.taskId) || !dependencies.includes(binding.taskId)) throw new Error('invalid dependency grants'); ids.add(binding.taskId) }
    const candidate = { ...task, dependencies, dependencyGrants:bindings }
    for (const id of dependencies) {
      const dep = getTask(id)
      if (!dep || !validDependency(candidate, dep) || (dep.scope === task.scope && ids.has(id))) throw new Error('dependency grant unavailable')
    }
  }
  const dependenciesDone = task => task.dependencies.every(id => { const dep = getTask(id); return dep?.status === 'done' && dep.stale !== true && validDependency(task, dep) })
  const unfinishedItems = db.prepare("SELECT 1 FROM tasks WHERE json_extract(body,'$.parentTaskId')=? AND (json_extract(body,'$.status')!='done' OR json_extract(body,'$.stale')=1 OR json_type(body,'$.blocked')='object') LIMIT 1")
  const hasItems = db.prepare("SELECT 1 FROM tasks WHERE json_extract(body,'$.parentTaskId')=? LIMIT 1")
  const mentionsItemId = (text, id) => {
    let at = -1
    while ((at = text.indexOf(id, at + 1)) >= 0) {
      const before = text[at - 1], after = text[at + id.length]
      if ((!before || !/[A-Za-z0-9_-]/.test(before)) && (!after || !/[A-Za-z0-9_-]/.test(after))) return true
    }
    const numbered = /^(.*?)(\d+)$/.exec(id)
    if (!numbered) return false
    const [, prefix, suffix] = numbered
    at = -1
    while ((at = text.indexOf(prefix, at + 1)) >= 0) {
      const before = text[at - 1]
      if (before && /[A-Za-z0-9_-]/.test(before)) continue
      const shorthand = /^(\d+(?:\/\d+)+)/.exec(text.slice(at + prefix.length))?.[1]
      if (shorthand?.split('/').includes(suffix)) return true
    }
    return false
  }
  const blockedItemIds = parent => {
    if (!parent?.blocked) return []
    if (Array.isArray(parent.blocked.itemTaskIds)) return parent.blocked.itemTaskIds
    const text = [parent.blocked.reason, parent.blocked.condition].filter(value => typeof value === 'string').join('\n')
    if (!text) return []
    const children = getAll().filter(task => task.parentTaskId === parent.id)
    if (/(?:子任务|任务项|任务列表|全部任务|所有任务|child\s*(?:tasks?|items?)|item\s*tasks?|all\s+(?:children|child\s+tasks?|items?))/i.test(text)) {
      return children.map(task => task.id)
    }
    return children.filter(task => mentionsItemId(text, task.id)
      || (typeof task.title === 'string' && task.title.length >= 2 && text.includes(task.title))).map(task => task.id)
  }
  // A parent is blocked automatically when one of its accepted items regresses.
  // Re-check that machine-managed block whenever the parent or any item changes:
  // once every item is done again, reopen the parent for independent review
  // instead of leaving it blocked forever.
  function reconcileItemAcceptanceBlock(task) {
    if (!task || !task.blocked || task.stale !== true || task.blocked.reason !== 'item acceptance changed') return task
    if (!['reported', 'done'].includes(task.status) || unfinishedItems.get(task.id)) return task
    const next = { ...task, revision: task.revision + 1, status: 'reported', actionRevision: task.revision + 1, blocked: null, stale: false }
    if (task.acceptor !== undefined) {
      if (unresolved(task.id)) return task
      requireNewReport(next)
      save(task, next)
      return ready(next)
    }
    save(task, next)
    action(next, 'review', next.reviewer)
    return next
  }
  const parentOpen = parent => !!parent && !parent.archivedAt && !parent.blocked && !parent.stale && !['reported','done','cancelled'].includes(parent.status)
  const itemContextOpen = task => {
    if (!task.parentTaskId) return true
    const parent = getTask(task.parentTaskId)
    const parentCanRunItem = !!parent && !parent.archivedAt && !parent.stale && !['reported','done','cancelled'].includes(parent.status)
      && (!parent.blocked || blockedItemIds(parent).includes(task.id))
    return parentCanRunItem && (!parent.releaseId || getRelease(parent.releaseId)?.status === 'running')
  }
  const ready = task => {
    if (isManualBoardTask(task) || task.archivedAt || task.status !== 'waiting' || task.blocked || task.stale || !dependenciesDone(task)) return task
    const next = { ...task, revision: task.revision + 1, actionRevision: task.revision + 1, status: 'ready' }; save(task, next); action(next, 'execute', next.owner); return next
  }
  const unresolved = id => db.prepare("SELECT 1 FROM actions WHERE task_id=? AND state IN ('claimed','accepted','uncertain') LIMIT 1").get(id)
  const unblockParentAfterItems = task => {
    if (!task.parentTaskId || task.status !== 'done' || task.stale || task.blocked) return
    const parent = getTask(task.parentTaskId)
    if (!parent?.blocked || parent.stale) return
    const itemIds = blockedItemIds(parent)
    if (!itemIds.includes(task.id) || itemIds.length === 0) return
    if (itemIds.some(id => {
      const item = getTask(id)
      return !item || item.parentTaskId !== parent.id || item.status !== 'done' || item.stale || item.blocked
    })) return
    const next = { ...parent, revision:parent.revision + 1 }
    delete next.blocked
    if (next.status === 'reported') {
      next.actionRevision = next.revision
      save(parent, next)
      action(next, 'review', next.reviewer)
    } else if (next.status === 'working' && parent.acceptor === undefined && !unfinishedItems.get(parent.id)) {
      reportParentForItems(next)
    } else {
      save(parent, next)
      ready(next)
    }
  }
  const finishAction = (id, kind) => {
    const changes = db.prepare("UPDATE actions SET state='done' WHERE task_id=? AND kind=? AND state='accepted'").run(id, kind).changes
    if (changes !== 1) throw new Error('verified action receipt required')
  }
  // A feature card whose items are all done has no work of its own left; leaving it
  // in Working forever hides it from its reviewer. The item set becomes the report
  // evidence and the reviewer still checks it independently.
  const itemEvidence = parent => {
    const items = getAll().filter(task => task.parentTaskId === parent.id)
    return { kind:'personal', environment:'group task board: every item is done',
      evidence:`All ${items.length} item(s) are done: ${items.map(task => `${task.id} (revision ${task.revision})`).join(', ')}` }
  }
  const reportParentForItems = parent => {
    if (!parent || parent.archivedAt || parent.stale || parent.blocked || parent.acceptor !== undefined) return parent
    const reportable = parent.status === 'working'
      || ((parent.status === 'ready' || (parent.status === 'waiting' && (parent.authority || isManualBoardTask(parent)))) && !unresolved(parent.id) && dependenciesDone(parent))
    if (!reportable || !hasItems.get(parent.id) || unfinishedItems.get(parent.id)) return parent
    if (parent.status !== 'working') db.prepare("UPDATE actions SET state='cancelled' WHERE task_id=? AND kind='execute' AND state='pending'").run(parent.id)
    else if (db.prepare("SELECT 1 FROM actions WHERE task_id=? AND kind='execute' AND state='accepted'").get(parent.id)) finishAction(parent.id, 'execute')
    const next = { ...parent, revision:parent.revision + 1, status:'reported', actionRevision:parent.revision + 1,
      blocked:null, stale:false, evidence:itemEvidence(parent) }
    save(parent, next)
    action(next, 'review', next.reviewer)
    return next
  }
  const syncParentForItemChange = (child, { parentBlockedBefore = false } = {}) => {
    if (!child?.parentTaskId) return
    unblockParentAfterItems(child)
    if (parentBlockedBefore) return
    const parent = getTask(child.parentTaskId)
    if (!parent || parent.archivedAt || parent.stale || parent.blocked) return
    if (!unfinishedItems.get(parent.id)) {
      reportParentForItems(parent)
      return
    }
    if (['working', 'reported', 'done'].includes(child.status)
      && ['ready', 'waiting'].includes(parent.status)
      && (parent.authority || isManualBoardTask(parent))
      && !unresolved(parent.id)
      && dependenciesDone(parent)) {
      db.prepare("UPDATE actions SET state='cancelled' WHERE task_id=? AND kind='execute' AND state='pending'").run(parent.id)
      const next = { ...parent, revision: parent.revision + 1, status: 'working' }
      save(parent, next)
    }
  }
  // A committed owner start acknowledges this execution even if DSH has since rotated
  // the Session. Preserve the current card and its workflow gates; never re-admit input.
  const ownerStart = db.prepare(`SELECT operation_id, after FROM history
    WHERE task_id=? AND actor=? AND json_extract(before,'$.status')='ready'
      AND json_extract(after,'$.status')='working' AND json_extract(after,'$.actionRevision')=?
    ORDER BY sequence DESC LIMIT 1`)
  const acknowledgedStart = (row, intent, task) => {
    if (row.kind !== 'execute' || task?.status !== 'working' || task.owner !== row.actor || task.actionRevision !== row.revision
      || !intent || intent.target_bot_id !== row.actor || intent.action_revision !== row.revision) return undefined
    const start = ownerStart.get(row.task_id, row.actor, row.revision)
    if (!start) return undefined
    const original = JSON.parse(start.after)
    if (original.id !== task.id || original.owner !== task.owner || original.reviewer !== task.reviewer || original.scope !== task.scope
      || original.releaseId !== task.releaseId || original.parentTaskId !== task.parentTaskId) return undefined
    return start.operation_id
  }
  const restartReason = 'process restarted; delivery outcome unknown'
  const getAdmission = db.prepare('SELECT i.*,a.state FROM admission_intents i JOIN actions a ON a.id=i.action_id WHERE i.action_id=?')
  const admission = id => {
    const row = getAdmission.get(id)
    return row ? { actionId:row.action_id, admissionId:row.admission_id, messageId:row.message_id, targetBotId:row.target_bot_id, targetSessionId:row.target_session_id, taskRevision:row.task_revision, actionRevision:row.action_revision, payloadHash:row.payload_hash, payload:JSON.parse(row.payload), state:row.state } : undefined
  }
  const getOpenActions = db.prepare("SELECT * FROM actions WHERE task_id=? AND state IN ('claimed','accepted','uncertain')")
  const latestDecision = db.prepare('SELECT * FROM admission_decisions WHERE action_id=? ORDER BY rowid DESC LIMIT 1')
  const acceptedReceipt = db.prepare(`SELECT 1 FROM history
    WHERE operation_id=? AND task_id=? AND actor='scheduler' AND json_extract(after,'$.id')=?
      AND json_extract(after,'$.state')='accepted' AND json_extract(after,'$.receipt')=?`)
  const heldDelivery = task => {
    if (!task || task.archivedAt || !['ready','working','reported'].includes(task.status)) return
    const [action, other] = getOpenActions.all(task.id)
    const kind = task.status === 'reported' ? 'review' : 'execute'
    const actor = kind === 'review' ? task.reviewer : task.owner
    if (!action || other || action.kind !== kind || action.actor !== actor || action.revision !== task.actionRevision
      || !['accepted','uncertain'].includes(action.state)) return
    const intent = admission(action.id)
    if (!intent || intent.targetBotId !== actor || intent.actionRevision !== action.revision
      || intent.payload?.id !== intent.messageId || intent.payload.source?.taskAction?.id !== action.id
      || digest(intent.payload) !== intent.payloadHash) return
    const receipt = `dsh-message:${intent.messageId}`
    if (action.state === 'accepted' && action.receipt !== receipt) return
    if (action.state === 'uncertain') {
      const decision = latestDecision.get(action.id)
      if (action.receipt !== restartReason || !decision || decision.actor !== 'scheduler' || decision.admission_id !== intent.admissionId
        || decision.previous_state !== 'accepted' || decision.outcome !== 'uncertain' || decision.reason !== restartReason) return
    }
    if (!acceptedReceipt.get(`action:${action.id}:accepted`, task.id, action.id, receipt)) return
    return { action, intent, receipt }
  }
  const uncertainDeliveries = db.prepare(`SELECT a.id, a.actor, a.task_id AS taskId,
      json_extract(t.body,'$.scope') AS scope, (SELECT d.created_at FROM admission_decisions d
        WHERE d.action_id=a.id ORDER BY d.rowid DESC LIMIT 1) AS heldAt
    FROM actions a JOIN tasks t ON t.id=a.task_id
    WHERE a.state='uncertain' AND a.revision=json_extract(t.body,'$.actionRevision')
      AND json_extract(t.body,'$.archivedAt') IS NULL AND (
        (a.kind='review' AND json_extract(t.body,'$.status')='reported' AND a.actor=json_extract(t.body,'$.reviewer')) OR
        (a.kind='execute' AND json_extract(t.body,'$.status') IN ('ready','working') AND a.actor=json_extract(t.body,'$.owner')))
    ORDER BY a.rowid`)
  const recoverySource = `SELECT a.id AS action_id, a.kind, i.admission_id, i.message_id, i.payload, i.payload_hash,
      i.task_revision AS intent_revision, received.sequence AS receipt_sequence,
      r.operation_id AS hold_operation, r.task_revision AS hold_revision, held.sequence AS hold_sequence,
      json_extract(received.after,'$.receipt') AS receipt
    FROM actions a JOIN admission_intents i ON i.action_id=a.id
    JOIN admission_decisions r ON r.action_id=a.id AND r.admission_id=i.admission_id
    JOIN admission_decisions latest ON latest.rowid=(SELECT MAX(rowid) FROM admission_decisions WHERE action_id=a.id)
    JOIN history received ON received.operation_id='action:'||a.id||':accepted'
      AND received.task_id=a.task_id AND received.actor='scheduler'
    JOIN history held ON held.operation_id=r.operation_id AND held.task_id=a.task_id AND held.actor='scheduler'
    WHERE a.task_id=? AND a.revision=? AND a.kind=? AND a.actor=? AND i.target_session_id=?
      AND i.action_revision=a.revision AND i.target_bot_id=a.actor
      AND r.reason=? AND a.revision<=i.task_revision AND i.task_revision<=r.task_revision AND r.task_revision<=?
      AND r.actor='scheduler' AND r.previous_state='accepted' AND r.outcome='uncertain'
      AND r.operation_id IN ('recovery:'||a.id, 'recovery-hold:'||a.id||':'||r.task_revision,
        'recovery-hold:'||a.id||':'||r.task_revision||':'||
          (SELECT MAX(older.rowid) FROM admission_decisions older WHERE older.action_id=a.id AND older.rowid<r.rowid))
      AND received.sequence<held.sequence AND json_extract(received.after,'$.id')=a.id
      AND json_extract(received.after,'$.state')='accepted' AND json_extract(received.after,'$.receipt')='dsh-message:'||i.message_id
      AND json_extract(held.before,'$.id')=a.id AND json_extract(held.before,'$.receipt')=json_extract(received.after,'$.receipt')
      AND json_extract(held.before,'$.state')='accepted'
      AND json_extract(held.after,'$.id')=a.id AND json_extract(held.after,'$.state')='uncertain'
      AND json_extract(held.after,'$.receipt')=r.reason`
  const interruptedAdmission = db.prepare(`${recoverySource}
    AND a.state='uncertain' AND a.receipt=r.reason AND latest.rowid=r.rowid`)
  const confirmedAdmission = db.prepare(`${recoverySource}
    AND a.state='accepted' AND a.receipt=json_extract(received.after,'$.receipt')
    AND latest.actor='scheduler' AND latest.admission_id=i.admission_id
    AND latest.previous_state='uncertain' AND latest.outcome='accepted'
    AND latest.reason='verified original '||a.kind||' input was consumed'
    AND latest.operation_id=a.kind||'-consumed:'||r.operation_id AND latest.rowid>r.rowid
    AND latest.task_revision BETWEEN r.task_revision AND ?
    AND EXISTS (SELECT 1 FROM history proof WHERE proof.operation_id=latest.operation_id
      AND proof.task_id=a.task_id AND proof.actor='scheduler' AND proof.sequence>held.sequence
      AND json_extract(proof.before,'$.id')=a.id AND json_extract(proof.before,'$.state')='uncertain'
      AND json_extract(proof.before,'$.receipt')=r.reason
      AND json_extract(proof.after,'$.id')=a.id AND json_extract(proof.after,'$.state')='accepted'
      AND json_extract(proof.after,'$.receipt')=a.receipt)`)
  const latestAdmissionDecision = db.prepare('SELECT MAX(rowid) AS sequence FROM admission_decisions WHERE action_id=?')
  const historicalTask = db.prepare(`SELECT after FROM history WHERE task_id=? AND sequence<?
    AND json_extract(after,'$.revision')=? AND json_extract(after,'$.scope') IS NOT NULL ORDER BY sequence DESC LIMIT 1`)
  const admissionBinding = task => {
    const binding = { ...task }
    for (const field of ['revision','comments','boardActivity']) delete binding[field]
    return binding
  }
  const admissionKind = (task, actor, sessionId) => {
    if (!task?.authority || task.archivedAt || task.stale || task.blocked || actor === 'user' || actor === 'scheduler'
      || !validId(actor) || !validId(sessionId) || !Number.isSafeInteger(task.actionRevision)
      || !itemContextOpen(task) || !dependenciesDone(task)) return undefined
    if (task.status === 'reported' && task.reviewer === actor && task.owner !== actor) return 'review'
    if (task.status === 'ready' && task.owner === actor) return 'execute'
  }
  const matchRecovery = (task, row) => {
    if (!row) return undefined
    // A comment can advance the card revision without changing the authorized work.
    for (const [revision, sequence] of [[row.intent_revision, row.receipt_sequence], [row.hold_revision, row.hold_sequence]]) {
      if (revision === task.revision) continue
      const version = historicalTask.get(task.id, sequence, revision)
      if (!version || !isDeepStrictEqual(admissionBinding(JSON.parse(version.after)), admissionBinding(task))) return undefined
    }
    const payload = JSON.parse(row.payload)
    if (payload?.id !== row.message_id || payload.role !== 'user' || !Array.isArray(payload.content)
      || typeof payload.source?.kind !== 'string' || !payload.source.kind || digest(payload) !== row.payload_hash) return undefined
    return payload
  }
  const restartHeldAdmission = (task, actor, sessionId) => {
    const kind = admissionKind(task, actor, sessionId)
    if (!kind) return undefined
    const row = interruptedAdmission.get(task.id, task.actionRevision, kind, actor, sessionId, restartReason, task.revision)
    const payload = matchRecovery(task, row)
    if (!payload || authorize({ type:'claim', actor:'scheduler', task,
      action:{id:row.action_id, task_id:task.id, revision:task.actionRevision, kind, actor, state:'uncertain', receipt:restartReason} }) !== true) return undefined
    return { actionId:row.action_id, admissionId:row.admission_id, messageId:row.message_id, holdOperation:row.hold_operation,
      taskId:task.id, taskRevision:task.revision, actionRevision:task.actionRevision, actor, sessionId, kind,
      receipt:row.receipt, payload, payloadHash:row.payload_hash, intentTaskRevision:row.intent_revision }
  }
  const expectedHeldAdmission = (taskId, expectedRevision, actor, sessionId) => {
    const task = getTask(taskId)
    return task?.revision === expectedRevision ? restartHeldAdmission(task, actor, sessionId) : undefined
  }
  const confirmConsumedAdmission = (held, proof) => {
    if (!held || !proof || !validId(held.taskId)) return undefined
    const task = getTask(held.taskId)
    if (task?.revision !== held.taskRevision) return undefined
    const current = restartHeldAdmission(task, held.actor, held.sessionId)
    if (!current || !isDeepStrictEqual(current, held) || verifyReviewRecovery(current, proof) !== true) return undefined
    const restored = db.prepare("UPDATE actions SET state='accepted',receipt=? WHERE id=? AND task_id=? AND revision=? AND kind=? AND actor=? AND state='uncertain' AND receipt=?")
      .run(current.receipt, current.actionId, task.id, current.actionRevision, current.kind, current.actor, restartReason)
    if (restored.changes !== 1) throw new Error('admission recovery conflict')
    const operationId = `${current.kind}-consumed:${current.holdOperation}`
    const before = { id:current.actionId, state:'uncertain', receipt:restartReason }
    addHistory.run(operationId, 'scheduler', task.id, JSON.stringify(before), JSON.stringify({ ...before, state:'accepted', receipt:current.receipt }))
    db.prepare('INSERT INTO admission_decisions(operation_id,action_id,admission_id,actor,task_revision,previous_state,outcome,reason,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(operationId, current.actionId, current.admissionId, 'scheduler', task.revision, 'uncertain', 'accepted',
        `verified original ${current.kind} input was consumed`, new Date().toISOString())
    return { id:current.actionId, state:'accepted', receipt:current.receipt }
  }
  return {
    projectCoordination:coordination,
    close() { db.close() },
    holdInterruptedAdmissions() {
      return tx(() => {
        const reason = restartReason
        const rows = db.prepare("SELECT * FROM actions WHERE state IN ('claimed','accepted') OR (state='uncertain' AND receipt=?) ORDER BY rowid").all(reason)
        let held = 0
        for (const row of rows) {
          const intent = db.prepare('SELECT admission_id,target_bot_id,target_session_id,action_revision FROM admission_intents WHERE action_id=?').get(row.id)
          const task = getTask(row.task_id)
          const start = row.state !== 'claimed' && acknowledgedStart(row, intent, task)
          if (row.state === 'accepted' && start) continue
          if (row.state === 'accepted' && intent && task?.actionRevision === row.revision
            && admissionKind(task, row.actor, intent.target_session_id) === row.kind) {
            const confirmed = confirmedAdmission.get(task.id, row.revision, row.kind, row.actor, intent.target_session_id, reason, task.revision, task.revision)
            if (matchRecovery(task, confirmed)) continue
          }
          let operationId, outcome, receipt, decision
          if (row.state === 'uncertain') {
            if (!start || task.blocked || task.stale || task.archivedAt) continue
            // Only the old startup handler discarded a receipt under this exact decision.
            // User cancellations, invalidations and failed admissions keep their holds.
            const previous = db.prepare(`SELECT h.before FROM admission_decisions d JOIN history h
              ON h.operation_id=d.operation_id AND h.task_id=? AND h.actor=d.actor
              JOIN history received ON received.task_id=h.task_id AND received.operation_id='action:'||d.action_id||':accepted'
                AND received.sequence<h.sequence AND json_extract(received.after,'$.receipt')=json_extract(h.before,'$.receipt')
              WHERE d.operation_id=? AND d.action_id=? AND d.admission_id=? AND d.task_revision=? AND d.actor='scheduler'
                AND d.previous_state='accepted' AND d.outcome='uncertain' AND d.reason=?
                AND NOT EXISTS (SELECT 1 FROM admission_decisions newer WHERE newer.action_id=d.action_id AND newer.rowid>d.rowid)
                AND json_extract(h.before,'$.id')=d.action_id AND json_extract(h.before,'$.state')='accepted'`)
              .get(row.task_id, `recovery:${row.id}`, row.id, intent.admission_id, row.revision, reason)
            if (!previous) continue
            receipt = JSON.parse(previous.before).receipt
            if (typeof receipt !== 'string' || !receipt) continue
            operationId = `owner-start-confirmed:${row.id}`
            outcome = 'accepted'
            decision = `Delivery confirmed by owner start ${start}`
          } else {
            const previous = latestAdmissionDecision.get(row.id).sequence
            operationId = `recovery-hold:${row.id}:${task.revision}${previous ? `:${previous}` : ''}`
            outcome = 'uncertain'
            receipt = decision = reason
            held++
          }
          const changed = db.prepare('UPDATE actions SET state=?,receipt=? WHERE id=? AND state=?').run(outcome, receipt, row.id, row.state).changes
          if (changed !== 1) throw new Error('action recovery conflict')
          db.prepare('INSERT INTO admission_decisions(operation_id,action_id,admission_id,actor,task_revision,previous_state,outcome,reason,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
            .run(operationId, row.id, intent?.admission_id ?? null, 'scheduler', task.revision, row.state, outcome, decision, new Date().toISOString())
          addHistory.run(operationId, 'scheduler', row.task_id, JSON.stringify(row), JSON.stringify({ ...row, state:outcome, receipt }))
        }
        return held
      })
    },
    limits() { return { tasks:MAX_TASKS, dependencies:100 } },
    reconcileItemParents() {
      return tx(() => {
        let changed = 0
        for (const task of getAll()) {
          if (task.parentTaskId || task.status !== 'working' || task.blocked || task.stale
            || !hasItems.get(task.id) || unfinishedItems.get(task.id)) continue
          audit = { operationId:`auto-report-parent:${task.id}:${task.revision}`, actor:'scheduler' }
          try { if (reportParentForItems(task)) changed += 1 } finally { audit = undefined }
        }
        return changed
      })
    },
    // A Bot that accepted a card and then went silent used to leave the card
    // working for ever (observed 28 h on T-VER-02). Return such a card to ready
    // with a fresh execute action once no live turn exists for its delivery.
    recoverStalledExecute({ now = Date.now(), maxAgeMs = 2 * 3600e3, liveSession = () => false } = {}) {
      return tx(() => {
        const recovered = []
        for (const task of getAll()) {
          if (task.status !== 'working' || task.blocked || task.stale || task.archivedAt) continue
          const accepted = db.prepare("SELECT id,task_id AS taskId,revision,kind,actor,state,receipt FROM actions WHERE task_id=? AND kind='execute' AND state='accepted'").get(task.id)
          if (!accepted) continue
          const intent = db.prepare('SELECT target_session_id FROM admission_intents WHERE action_id=?').get(accepted.id)
          if (intent?.target_session_id && liveSession(intent.target_session_id)) continue
          const last = Math.max(0,
            ...(task.comments ?? []).filter(item => Number.isFinite(item.at)).map(item => item.at),
            ...(task.boardActivity ?? []).filter(entry => Number.isFinite(entry.at)).map(entry => entry.at))
          if (!last || now - last < maxAgeMs) continue
          const operationId = `stalled-execute:${task.id}:${task.revision}`
          const receipt = 'stalled: no progress'
          const changed = db.prepare("UPDATE actions SET state='cancelled',receipt=? WHERE id=? AND state='accepted'").run(receipt, accepted.id).changes
          if (changed !== 1) throw new Error('stalled action recovery conflict')
          addHistory.run(operationId, 'scheduler', task.id, JSON.stringify(accepted), JSON.stringify({ ...accepted, state:'cancelled', receipt }))
          audit = { operationId, actor:'scheduler' }
          try {
            const next = { ...task, revision: task.revision + 1, actionRevision: task.revision + 1, status:'ready' }
            next.comments = [...(task.comments ?? []), { id:operationId, author:'scheduler', at:now, workflowAction:'progress',
              text:`The accepted execution made no progress for ${Math.round((now - last) / 3600e3)} hours with no live turn; the card returned to ready for dispatch.` }].slice(-50)
            save(task, next)
            action(next, 'execute', next.owner)
            recovered.push(task.id)
          } finally { audit = undefined }
        }
        return recovered
      })
    },
    // Internal refresh cursor only; callers must not expose global changes to
    // actors who cannot view every task in this database.
    version() {
      const dirNow = lstatSync(dirname(path)), fileNow = lstatSync(path)
      if (dirNow.dev !== dir.dev || dirNow.ino !== dir.ino || fileNow.dev !== file.dev || fileNow.ino !== file.ino) throw new Error('task database identity changed')
      const version = db.prepare('SELECT COALESCE(MAX(sequence),0) AS version FROM history').get().version
      if (!Number.isSafeInteger(version) || version < 0) throw new Error('invalid task version')
      return version
    },
    get(id) { return getTask(requireId(id, 'task id')) },
    list() { return getAll() },
    listRoomReleaseScopes() {
      return [...new Set(getAllReleases().map(release => release.scope).filter(scope => scope.startsWith('room:')))]
    },
    recoveryTargetRooms(taskId, rooms, bots, tasks = getAll()) {
      const cards = recoveryCards(taskId, rooms, tasks)
      return cards ? Object.entries(rooms).filter(([, room]) => recoveryDestination(cards, room, bots))
        .map(([id, room]) => ({ id, name:room.name ?? id })) : []
    },
    listUncertainDeliveries() { return uncertainDeliveries.all() },
    listSchedule() {
      const releases = new Map(getAllReleases().map(release => [release.id, release]))
      return getAll().filter(task => !task.archivedAt && itemContextOpen(task) && (!task.releaseId || releases.get(task.releaseId)?.status === 'running')).sort((left, right) => {
        const a = left.releaseId ? releases.get(left.releaseId) : undefined
        const b = right.releaseId ? releases.get(right.releaseId) : undefined
        const priority = item => item?.status === 'running' ? 0 : 1
        if (priority(a) !== priority(b)) return priority(a) - priority(b)
        if (priority(a) === 0) {
          const ap = typeof left.releasePosition === 'string' ? left.releasePosition : undefined
          const bp = typeof right.releasePosition === 'string' ? right.releasePosition : undefined
          if (ap !== undefined && bp !== undefined && ap !== bp) return ap < bp ? -1 : 1
          if (ap !== undefined && bp === undefined) return -1
          if (ap === undefined && bp !== undefined) return 1
        }
        return compareCards(left, right)
      })
    },
    listReleases(scope, {summary = false, tasks} = {}) {
      if (typeof scope !== 'string' || !scope) throw new Error('invalid release scope')
      const releases = releaseOrder(scope)
      if (summary) return releases.map(({id, name, version, status}) => ({id, name, version, status}))
      if (releases.length === 0) return releases
      const itemsByRelease = new Map(releases.map(release => [release.id, []]))
      for (const task of tasks ?? getAll()) itemsByRelease.get(task.releaseId)?.push(task)
      return releases.map(release => ({ ...release, items: itemsByRelease.get(release.id).sort(compareReleaseItems)
        .map(({id, title, status, owner, revision}) => ({id, title, status, owner, revision})) }))
    },
    getRelease(id) { return getRelease(requireId(id, 'release id')) },
    listBoardObjects(kind, scope) {
      if (!BOARD_OBJECT_KINDS.has(kind)) throw new Error('invalid board object kind')
      if (!validId(scope)) throw new Error('invalid scope')
      return getAllBoardObjects(kind).filter(object => object.scope === scope)
    },
    getBoardObject(kind, id) {
      if (!BOARD_OBJECT_KINDS.has(kind)) throw new Error('invalid board object kind')
      return getBoardObject(requireId(id, 'object id'))
    },
    createBoardObject({ operationId, actor, kind, object }) {
      if (!BOARD_OBJECT_KINDS.has(kind)) throw new Error('invalid board object kind')
      requireId(actor, 'actor')
      if (!object || typeof object !== 'object' || Array.isArray(object)) throw new Error(`invalid ${kind}`)
      const id = requireId(object.id, 'object id'), scope = requireId(object.scope, 'scope')
      const allowed = kind === 'cycle' ? ['id','scope','name','description','startDate','endDate','status']
        : ['id','scope','name','description','status','lead','members','startDate','targetDate']
      keysOnly(object, allowed)
      if (typeof object.name !== 'string' || !object.name.trim() || Buffer.byteLength(object.name) > 200) throw new Error(`invalid ${kind} name`)
      if (object.description !== undefined && (typeof object.description !== 'string' || Buffer.byteLength(object.description) > 4096)) throw new Error(`invalid ${kind} description`)
      const startKey = kind === 'cycle' ? 'startDate' : 'startDate'
      const endKey = kind === 'cycle' ? 'endDate' : 'targetDate'
      const start = object[startKey], end = object[endKey]
      if ((start === undefined) !== (end === undefined)) throw new Error(`invalid ${kind} dates`)
      if (start !== undefined && (!dueDateIsValid(start) || !dueDateIsValid(end) || start > end)) throw new Error(`invalid ${kind} dates`)
      const statuses = kind === 'cycle' ? CYCLE_STATUSES : MODULE_STATUSES
      const status = object.status ?? (kind === 'cycle' ? 'draft' : 'backlog')
      if (!statuses.has(status)) throw new Error(`invalid ${kind} status`)
      let lead, members
      if (kind === 'module') {
        if (object.lead !== undefined) { lead = requireId(object.lead, 'module lead') }
        if (object.members !== undefined) {
          if (!Array.isArray(object.members) || object.members.length > 50 || new Set(object.members).size !== object.members.length || object.members.some(member => !validId(member))) throw new Error('invalid module members')
          members = [...object.members]
        }
      }
      const payload = { type:`${kind}-create`, actor, kind, object }
      return transactSubject(operationId, actor, payload, () => ({ type:kind, actor }), () => {
        if (actor !== 'user') throw new Error(`${kind} creation is not authorized`)
        if (getBoardObject(kind, id)) throw new Error(`${kind} id exists`)
        const now = Date.now()
        const record = { kind, id, scope, revision:1, name:object.name.trim(), status, createdAt:now, updatedAt:now, createdBy:actor,
          ...(object.description ? { description:object.description } : {}),
          ...(start !== undefined ? { [startKey]:start, [endKey]:end } : {}),
          ...(lead ? { lead } : {}), ...(members ? { members } : {}) }
        saveBoardObject(null, record); return record
      })
    },
    updateBoardObject({ operationId, actor, kind, id, expectedRevision, value }) {
      if (!BOARD_OBJECT_KINDS.has(kind)) throw new Error('invalid board object kind')
      requireId(actor, 'actor'); requireId(id, 'object id')
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`invalid ${kind} update`)
      const allowed = kind === 'cycle' ? ['name','description','startDate','endDate','status']
        : ['name','description','status','lead','members','startDate','targetDate']
      keysOnly(value, allowed)
      if (!Object.keys(value).length) throw new Error(`empty ${kind} update`)
      const payload = { type:`${kind}-update`, actor, kind, id, expectedRevision, value }
      return transactSubject(operationId, actor, payload, () => ({ type:kind, actor }), () => {
        if (actor !== 'user') throw new Error(`${kind} update is not authorized`)
        const old = getBoardObject(kind, id)
        if (!old || old.revision !== expectedRevision) throw new Error(`${kind} revision conflict`)
        const next = { ...old, revision:old.revision + 1, updatedAt:Date.now() }
        if (Object.hasOwn(value, 'name')) { if (typeof value.name !== 'string' || !value.name.trim() || Buffer.byteLength(value.name) > 200) throw new Error(`invalid ${kind} name`); next.name = value.name.trim() }
        if (Object.hasOwn(value, 'description')) { if (typeof value.description !== 'string' || Buffer.byteLength(value.description) > 4096) throw new Error(`invalid ${kind} description`); next.description = value.description }
        const startKey = 'startDate', endKey = kind === 'cycle' ? 'endDate' : 'targetDate'
        if (Object.hasOwn(value, startKey) || Object.hasOwn(value, endKey)) {
          const start = Object.hasOwn(value, startKey) ? value[startKey] : old[startKey]
          const end = Object.hasOwn(value, endKey) ? value[endKey] : old[endKey]
          if ((start === undefined) !== (end === undefined)) throw new Error(`invalid ${kind} dates`)
          if (start !== undefined && (!dueDateIsValid(start) || !dueDateIsValid(end) || start > end)) throw new Error(`invalid ${kind} dates`)
          if (start === undefined) { delete next[startKey]; delete next[endKey] } else { next[startKey] = start; next[endKey] = end }
        }
        if (Object.hasOwn(value, 'status')) { const statuses = kind === 'cycle' ? CYCLE_STATUSES : MODULE_STATUSES; if (!statuses.has(value.status)) throw new Error(`invalid ${kind} status`); next.status = value.status }
        if (kind === 'module' && Object.hasOwn(value, 'lead')) { if (value.lead === null) delete next.lead; else next.lead = requireId(value.lead, 'module lead') }
        if (kind === 'module' && Object.hasOwn(value, 'members')) {
          if (!Array.isArray(value.members) || value.members.length > 50 || new Set(value.members).size !== value.members.length || value.members.some(member => !validId(member))) throw new Error('invalid module members')
          next.members = [...value.members]
        }
        saveBoardObject(old, next); return next
      })
    },
    listStates(scope) {
      if (!validId(scope)) throw new Error('invalid scope')
      const saved = new Map(getAllBoardObjects('state').filter(state => state.scope === scope).map(state => [state.status, state]))
      return Object.entries(STATE_DEFAULTS).map(([status, fallback]) => ({ kind:'state', id:status, scope, status, revision:0, ...fallback, ...(saved.get(status) ?? {}) }))
    },
    updateState({ operationId, actor, scope, stateId, expectedRevision, value }) {
      requireId(actor, 'actor')
      if (!validId(scope)) throw new Error('invalid scope')
      if (!Object.hasOwn(STATE_DEFAULTS, stateId)) throw new Error('unknown state')
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid state update')
      keysOnly(value, ['label','color'])
      if (!Object.keys(value).length) throw new Error('empty state update')
      if (value.label !== undefined && (typeof value.label !== 'string' || !value.label.trim() || Buffer.byteLength(value.label) > 100)) throw new Error('invalid state label')
      if (value.color !== undefined && (typeof value.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(value.color))) throw new Error('invalid state color')
      const payload = { type:'state-update', actor, stateId, expectedRevision, value }
      return transactSubject(operationId, actor, payload, () => ({ type:'state', actor }), () => {
        if (actor !== 'user') throw new Error('state update is not authorized')
        const old = getBoardObject('state', stateId)
        const current = old ?? { kind:'state', id:stateId, scope, status:stateId, revision:0, ...STATE_DEFAULTS[stateId] }
        if (expectedRevision === 0 && old) throw new Error('state revision conflict')
        if (expectedRevision !== 0 && (!old || old.revision !== expectedRevision)) throw new Error('state revision conflict')
        const next = { ...current, scope, revision:(old?.revision ?? 0) + 1, updatedAt:Date.now(), ...(value.label !== undefined ? { label:value.label.trim() } : {}), ...(value.color !== undefined ? { color:value.color } : {}) }
        saveBoardObject(old, next); return next
      })
    },
    listViews(scope) {
      if (!validId(scope)) throw new Error('invalid scope')
      return getAllBoardObjects('view').filter(view => view.scope === scope)
    },
    listProperties(scope) {
      if (!validId(scope)) throw new Error('invalid scope')
      return getAllBoardObjects('property').filter(property => property.scope === scope)
    },
    createProperty({ operationId, actor, property }) {
      requireId(actor, 'actor')
      if (!property || typeof property !== 'object' || Array.isArray(property)) throw new Error('invalid property')
      keysOnly(property, ['id','scope','name','type','options','required'])
      const id = requireId(property.id, 'property id'), scope = requireId(property.scope, 'scope')
      if (typeof property.name !== 'string' || !property.name.trim() || Buffer.byteLength(property.name) > 200) throw new Error('invalid property name')
      if (!PROPERTY_TYPES.has(property.type)) throw new Error('invalid property type')
      let options
      if (property.type === 'select' || property.type === 'multiselect') {
        if (!Array.isArray(property.options) || !property.options.length || property.options.length > 50) throw new Error('invalid property options')
        if (new Set(property.options).size !== property.options.length || property.options.some(option => typeof option !== 'string' || !option.trim() || Buffer.byteLength(option) > 100)) throw new Error('invalid property options')
        options = property.options.map(option => option.trim())
      }
      if (property.required !== undefined && typeof property.required !== 'boolean') throw new Error('invalid property required')
      const payload = { type:'property-create', actor, property }
      return transactSubject(operationId, actor, payload, () => ({ type:'property', actor }), () => {
        if (actor !== 'user') throw new Error('property creation is not authorized')
        if (getBoardObject('property', id)) throw new Error('property id exists')
        const now = Date.now()
        const record = { kind:'property', id, scope, revision:1, name:property.name.trim(), type:property.type, required:property.required === true, createdAt:now, updatedAt:now, createdBy:actor,
          ...(options ? { options } : {}) }
        saveBoardObject(null, record); return record
      })
    },
    updateProperty({ operationId, actor, propertyId, expectedRevision, value }) {
      requireId(actor, 'actor'); requireId(propertyId, 'property id')
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid property update')
      keysOnly(value, ['name','options','required'])
      if (!Object.keys(value).length) throw new Error('empty property update')
      const payload = { type:'property-update', actor, propertyId, expectedRevision, value }
      return transactSubject(operationId, actor, payload, () => ({ type:'property', actor }), () => {
        if (actor !== 'user') throw new Error('property update is not authorized')
        const old = getBoardObject('property', propertyId)
        if (!old || old.revision !== expectedRevision) throw new Error('property revision conflict')
        const next = { ...old, revision:old.revision + 1, updatedAt:Date.now() }
        if (Object.hasOwn(value, 'name')) { if (typeof value.name !== 'string' || !value.name.trim() || Buffer.byteLength(value.name) > 200) throw new Error('invalid property name'); next.name = value.name.trim() }
        if (Object.hasOwn(value, 'required')) { if (typeof value.required !== 'boolean') throw new Error('invalid property required'); next.required = value.required }
        if (Object.hasOwn(value, 'options')) {
          if (!Array.isArray(value.options) || !value.options.length || value.options.length > 50 || new Set(value.options).size !== value.options.length || value.options.some(option => typeof option !== 'string' || !option.trim() || Buffer.byteLength(option) > 100)) throw new Error('invalid property options')
          next.options = value.options.map(option => option.trim())
        }
        saveBoardObject(old, next); return next
      })
    },
    listIntake(scope) {
      if (!validId(scope)) throw new Error('invalid scope')
      return getAllBoardObjects('intake').filter(item => item.scope === scope).sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0))
    },
    createIntake({ operationId, actor, item }) {
      requireId(actor, 'actor')
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('invalid intake')
      keysOnly(item, ['id','scope','title','description','source','status'])
      const id = requireId(item.id, 'intake id'), scope = requireId(item.scope, 'scope')
      if (typeof item.title !== 'string' || !item.title.trim() || Buffer.byteLength(item.title) > 200) throw new Error('invalid intake title')
      if (item.description !== undefined && (typeof item.description !== 'string' || Buffer.byteLength(item.description) > 4096)) throw new Error('invalid intake description')
      if (item.source !== undefined && (typeof item.source !== 'string' || Buffer.byteLength(item.source) > 200)) throw new Error('invalid intake source')
      const status = item.status ?? 'pending'
      if (!INTAKE_STATUSES.has(status)) throw new Error('invalid intake status')
      const payload = { type:'intake-create', actor, item }
      return transactSubject(operationId, actor, payload, () => ({ type:'intake', actor }), () => {
        if (actor !== 'user') throw new Error('intake creation is not authorized')
        if (getBoardObject('intake', id)) throw new Error('intake id exists')
        const now = Date.now()
        const record = { kind:'intake', id, scope, revision:1, title:item.title.trim(), status, createdAt:now, updatedAt:now, createdBy:actor,
          ...(item.description ? { description:item.description } : {}), ...(item.source ? { source:item.source } : {}) }
        saveBoardObject(null, record); return record
      })
    },
    updateIntake({ operationId, actor, intakeId, expectedRevision, value }) {
      requireId(actor, 'actor'); requireId(intakeId, 'intake id')
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid intake update')
      keysOnly(value, ['title','description','source','status'])
      if (!Object.keys(value).length) throw new Error('empty intake update')
      const payload = { type:'intake-update', actor, intakeId, expectedRevision, value }
      return transactSubject(operationId, actor, payload, () => ({ type:'intake', actor }), () => {
        if (actor !== 'user') throw new Error('intake update is not authorized')
        const old = getBoardObject('intake', intakeId)
        if (!old || old.revision !== expectedRevision) throw new Error('intake revision conflict')
        const next = { ...old, revision:old.revision + 1, updatedAt:Date.now() }
        if (Object.hasOwn(value, 'title')) { if (typeof value.title !== 'string' || !value.title.trim() || Buffer.byteLength(value.title) > 200) throw new Error('invalid intake title'); next.title = value.title.trim() }
        if (Object.hasOwn(value, 'description')) { if (typeof value.description !== 'string' || Buffer.byteLength(value.description) > 4096) throw new Error('invalid intake description'); next.description = value.description }
        if (Object.hasOwn(value, 'source')) { if (typeof value.source !== 'string' || Buffer.byteLength(value.source) > 200) throw new Error('invalid intake source'); next.source = value.source }
        if (Object.hasOwn(value, 'status')) { if (!INTAKE_STATUSES.has(value.status)) throw new Error('invalid intake status'); next.status = value.status }
        saveBoardObject(old, next); return next
      })
    },
    createView({ operationId, actor, view }) {
      requireId(actor, 'actor')
      if (!view || typeof view !== 'object' || Array.isArray(view)) throw new Error('invalid view')
      keysOnly(view, ['id','scope','name','description','layout','groupBy','order','access','filters','display'])
      const id = requireId(view.id, 'view id'), scope = requireId(view.scope, 'scope')
      if (typeof view.name !== 'string' || !view.name.trim() || Buffer.byteLength(view.name) > 200) throw new Error('invalid view name')
      if (view.description !== undefined && (typeof view.description !== 'string' || Buffer.byteLength(view.description) > 4096)) throw new Error('invalid view description')
      const layout = view.layout ?? 'board', groupBy = view.groupBy ?? 'status', order = view.order ?? 'manual', access = view.access ?? 'public'
      if (!VIEW_LAYOUTS.has(layout) || !VIEW_GROUPS.has(groupBy) || !VIEW_ORDERS.has(order) || !VIEW_ACCESS.has(access)) throw new Error('invalid view configuration')
      const filters = normalizeViewFilters(view.filters), display = normalizeViewDisplay(view.display)
      const payload = { type:'view-create', actor, view }
      return transactSubject(operationId, actor, payload, () => ({ type:'view', actor }), () => {
        if (actor !== 'user') throw new Error('view creation is not authorized')
        if (getBoardObject('view', id)) throw new Error('view id exists')
        const now = Date.now()
        const record = { kind:'view', id, scope, revision:1, name:view.name.trim(), layout, groupBy, order, access, status:'saved',
          createdAt:now, updatedAt:now, createdBy:actor, ...(view.description ? { description:view.description } : {}),
          ...(filters !== undefined ? { filters } : {}), ...(display !== undefined ? { display } : {}) }
        saveBoardObject(null, record); return record
      })
    },
    updateView({ operationId, actor, viewId, expectedRevision, value }) {
      requireId(actor, 'actor'); requireId(viewId, 'view id')
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid view update')
      keysOnly(value, ['name','description','layout','groupBy','order','access','filters','display'])
      if (!Object.keys(value).length) throw new Error('empty view update')
      const payload = { type:'view-update', actor, viewId, expectedRevision, value }
      return transactSubject(operationId, actor, payload, () => ({ type:'view', actor }), () => {
        if (actor !== 'user') throw new Error('view update is not authorized')
        const old = getBoardObject('view', viewId)
        if (!old || old.revision !== expectedRevision) throw new Error('view revision conflict')
        const next = { ...old, revision:old.revision + 1, updatedAt:Date.now() }
        if (Object.hasOwn(value, 'name')) { if (typeof value.name !== 'string' || !value.name.trim() || Buffer.byteLength(value.name) > 200) throw new Error('invalid view name'); next.name = value.name.trim() }
        if (Object.hasOwn(value, 'description')) { if (typeof value.description !== 'string' || Buffer.byteLength(value.description) > 4096) throw new Error('invalid view description'); next.description = value.description }
        if (Object.hasOwn(value, 'layout')) { if (!VIEW_LAYOUTS.has(value.layout)) throw new Error('invalid view configuration'); next.layout = value.layout }
        if (Object.hasOwn(value, 'groupBy')) { if (!VIEW_GROUPS.has(value.groupBy)) throw new Error('invalid view configuration'); next.groupBy = value.groupBy }
        if (Object.hasOwn(value, 'order')) { if (!VIEW_ORDERS.has(value.order)) throw new Error('invalid view configuration'); next.order = value.order }
        if (Object.hasOwn(value, 'access')) { if (!VIEW_ACCESS.has(value.access)) throw new Error('invalid view configuration'); next.access = value.access }
        if (Object.hasOwn(value, 'filters')) next.filters = normalizeViewFilters(value.filters)
        if (Object.hasOwn(value, 'display')) next.display = normalizeViewDisplay(value.display)
        saveBoardObject(old, next); return next
      })
    },
    deleteView({ operationId, actor, viewId, expectedRevision }) {
      requireId(actor, 'actor'); requireId(viewId, 'view id')
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error('invalid view delete')
      const payload = { type:'view-delete', actor, viewId, expectedRevision }
      return transactSubject(operationId, actor, payload, () => ({ type:'view', actor }), () => {
        if (actor !== 'user') throw new Error('view delete is not authorized')
        const old = getBoardObject('view', viewId)
        if (!old || old.revision !== expectedRevision) throw new Error('view revision conflict')
        if (!deleteBoardObject(old)) throw new Error('view revision conflict')
        return { id:old.id, deleted:true }
      })
    },
    createRelease({ operationId, actor, release }) {
      requireId(actor, 'actor')
      if (!release || typeof release !== 'object' || Array.isArray(release)) throw new Error('invalid release')
      keysOnly(release, ['id','scope','name','version','position','note','groupId','projectManagerId','roles','gates'])
      const id = requireId(release.id, 'release id'), scope = requireId(release.scope, 'scope')
      string(release.name, 'release name'); string(release.version, 'release version')
      if (release.groupId !== undefined) requireId(release.groupId, 'release group id')
      if (release.projectManagerId !== undefined) requireId(release.projectManagerId, 'project manager id')
      if (release.roles !== undefined) {
        if (!release.roles || typeof release.roles !== 'object' || Array.isArray(release.roles) || Object.values(release.roles).some(value => !validId(value))) throw new Error('invalid release roles')
      }
      if (release.gates !== undefined) {
        if (!release.gates || typeof release.gates !== 'object' || Array.isArray(release.gates) || Object.keys(release.gates).some(key => !RELEASE_GATES.includes(key))
          || Object.values(release.gates).some(gate => !gate || typeof gate !== 'object' || Array.isArray(gate) || !RELEASE_GATE_STATUSES.has(gate.status))) throw new Error('invalid release gates')
      }
      if (release.note !== undefined && (typeof release.note !== 'string' || Buffer.byteLength(release.note) > 4096)) throw new Error('invalid release note')
      const payload = { type:'release-create', actor, release }
      return transactSubject(operationId, actor, payload, () => ({ type:'release', actor }), () => {
        if (actor !== 'user') throw new Error('release creation is not authorized')
        if (getRelease(id)) throw new Error('release id exists')
        let position = release.position
        if (position !== undefined && !validPosition(position)) throw new Error('invalid release position')
        if (position === undefined) {
          const last = releaseOrder(scope).at(-1)
          position = positionBetween(typeof last?.position === 'string' ? last.position : null, null)
        }
        const now = Date.now()
        const record = { id, scope, revision:1, name:release.name.trim(), version:release.version.trim(), position, status:'draft', createdAt:now, updatedAt:now, createdBy:actor,
          gates: release.gates ?? defaultReleaseGates(), ...(release.groupId ? { groupId:release.groupId } : {}),
          ...(release.projectManagerId ? { projectManagerId:release.projectManagerId } : {}),
          ...(release.roles ? { roles:release.roles } : {}), ...(release.note ? { note:release.note } : {}) }
        saveRelease(null, record)
        return record
      })
    },
    configureReleaseTeam({ operationId, actor, roomId, releaseId, expectedRevision, team, bots }) {
      requireId(roomId, 'room id'); requireId(releaseId, 'release id')
      if (actor !== 'user') throw new Error('release team configuration is not authorized')
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || !team || typeof team !== 'object' || Array.isArray(team)) throw invalidReleaseTeam('Invalid release team request')
      keysOnly(team, ['projectManagerId','roles'])
      const payload = { type:'release-configure-team', actor, roomId, releaseId, expectedRevision, team }
      return transactSubject(operationId, actor, payload, () => ({ type:'release', actor }), () => {
        const release = getRelease(releaseId)
        if (!canConfigureReleaseTeam(release, roomId)) throw invalidReleaseTeam('Only an unconfigured draft release in this group can receive a team')
        if (release.revision !== expectedRevision) throw new Error('release revision conflict')
        const { projectManagerId, roles } = resolveReleaseTeam({ bots, projectManagerId:team.projectManagerId, roles:team.roles, explicitOnly:true })
        // Configuration is one-time. Check every planned owner/reviewer pair before saving it.
        lifecyclePlan({ release, requirement:release.name, roles })
        const next = { ...release, projectManagerId, roles, revision:release.revision + 1, updatedAt:Date.now() }
        saveRelease(release, next)
        return next
      })
    },
    updateRelease({ operationId, actor, releaseId, expectedRevision, value }) {
      requireId(actor, 'actor'); requireId(releaseId, 'release id')
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid release update')
      keysOnly(value, ['name','version','position','note'])
      if (!Object.keys(value).length) throw new Error('empty release update')
      const payload = { type:'release-update', actor, releaseId, expectedRevision, value }
      return transactSubject(operationId, actor, payload, () => ({ type:'release', actor }), () => {
        if (actor !== 'user') throw new Error('release update is not authorized')
        const old = getRelease(releaseId)
        if (!old || old.revision !== expectedRevision) throw new Error('release revision conflict')
        if (!['draft','queued'].includes(old.status)) throw new Error('release is not editable')
        const next = { ...old, revision: old.revision + 1, updatedAt: Date.now() }
        if (Object.hasOwn(value, 'name')) next.name = string(value.name, 'release name').trim()
        if (Object.hasOwn(value, 'version')) next.version = string(value.version, 'release version').trim()
        if (Object.hasOwn(value, 'position')) { if (!validPosition(value.position)) throw new Error('invalid release position'); next.position = value.position }
        if (Object.hasOwn(value, 'note')) { if (typeof value.note !== 'string' || Buffer.byteLength(value.note) > 4096) throw new Error('invalid release note'); next.note = value.note }
        saveRelease(old, next); return next
      })
    },
    assignRelease({ operationId, actor, releaseId, expectedReleaseRevision, taskId, expectedTaskRevision, afterId = null }) {
      requireId(actor, 'actor'); requireId(releaseId, 'release id'); requireId(taskId, 'task id')
      if (!Number.isSafeInteger(expectedReleaseRevision) || expectedReleaseRevision < 1 || !Number.isSafeInteger(expectedTaskRevision) || expectedTaskRevision < 1) throw new Error('invalid release assignment')
      if (afterId !== null && !validId(afterId)) throw new Error('invalid release position')
      const payload = { type:'release-assign', actor, releaseId, expectedReleaseRevision, taskId, expectedTaskRevision, afterId }
      return transactSubject(operationId, actor, payload, () => ({ type:'release', actor }), () => {
        if (actor !== 'user') throw new Error('release assignment is not authorized')
        const release = getRelease(releaseId)
        if (!release) throw new Error('release unavailable')
        if (release.revision !== expectedReleaseRevision) throw new Error('release revision conflict')
        if (!['draft','queued'].includes(release.status)) throw new Error('release is not editable')
        const task = getTask(taskId)
        if (!task || task.revision !== expectedTaskRevision) throw new Error('task revision conflict')
        if (task.parentTaskId || task.scope !== release.scope || ['done','cancelled'].includes(task.status)) throw new Error('release task unavailable')
        if (!releaseMembershipEditable(task)) throw new Error('release is not editable')
        const next = { ...task, revision: task.revision + 1, releaseId, releasePosition: releasePositionAfter(releaseId, afterId, taskId) }
        save(task, next); return next
      })
    },
    removeFromRelease({ operationId, actor, releaseId, expectedReleaseRevision, taskId, expectedTaskRevision }) {
      requireId(actor, 'actor'); requireId(releaseId, 'release id'); requireId(taskId, 'task id')
      if (!Number.isSafeInteger(expectedReleaseRevision) || expectedReleaseRevision < 1 || !Number.isSafeInteger(expectedTaskRevision) || expectedTaskRevision < 1) throw new Error('invalid release removal')
      const payload = { type:'release-remove', actor, releaseId, expectedReleaseRevision, taskId, expectedTaskRevision }
      return transactSubject(operationId, actor, payload, () => ({ type:'release', actor }), () => {
        if (actor !== 'user') throw new Error('release removal is not authorized')
        const release = getRelease(releaseId)
        if (!release || release.revision !== expectedReleaseRevision) throw new Error('release revision conflict')
        if (!['draft','queued'].includes(release.status)) throw new Error('release is not editable')
        const task = getTask(taskId)
        if (!task || task.revision !== expectedTaskRevision || task.releaseId !== releaseId) throw new Error('release task unavailable')
        const next = { ...task, revision: task.revision + 1, releaseId: null, releasePosition: null }
        save(task, next); return next
      })
    },
    startRelease({ operationId, actor, releaseId, expectedRevision }) {
      requireId(actor, 'actor'); requireId(releaseId, 'release id')
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error('invalid release start')
      const payload = { type:'release-start', actor, releaseId, expectedRevision }
      return transactSubject(operationId, actor, payload, () => ({ type:'release', actor }), () => {
        if (actor !== 'user') throw new Error('release start is not authorized')
        const release = getRelease(releaseId)
        if (!release || release.revision !== expectedRevision) throw new Error('release revision conflict')
        return startReleaseTx(release)
      })
    },
    queueRelease({ operationId, actor, releaseId, expectedRevision }) {
      requireId(actor, 'actor'); requireId(releaseId, 'release id')
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error('invalid release queue')
      const payload = { type:'release-queue', actor, releaseId, expectedRevision }
      return transactSubject(operationId, actor, payload, () => ({ type:'release', actor }), () => {
        if (actor !== 'user') throw new Error('release queue is not authorized')
        const release = getRelease(releaseId)
        if (!release || release.revision !== expectedRevision) throw new Error('release revision conflict')
        if (release.status !== 'draft') throw new Error('release is not queueable')
        const next = { ...release, revision: release.revision + 1, status:'queued', updatedAt: Date.now() }
        saveRelease(release, next); return next
      })
    },
    cancelRelease({ operationId, actor, releaseId, expectedRevision }) {
      requireId(actor, 'actor'); requireId(releaseId, 'release id')
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error('invalid release cancellation')
      const payload = { type:'release-cancel', actor, releaseId, expectedRevision }
      return transactSubject(operationId, actor, payload, () => ({ type:'release', actor }), () => {
        if (actor !== 'user') throw new Error('release cancellation is not authorized')
        const release = getRelease(releaseId)
        if (!release || release.revision !== expectedRevision) throw new Error('release revision conflict')
        if (!['draft','queued','running'].includes(release.status)) throw new Error('release is not cancellable')
        const items = releaseItems(release.id)
        const itemIds = new Set(items.map(task => task.id))
        const childItems = getAll().filter(task => itemIds.has(task.parentTaskId))
        const affected = [...new Map([...items, ...childItems].map(task => [task.id, task])).values()]
        if (release.status === 'running' && affected.some(task => ['working','reported'].includes(task.status) || unresolved(task.id))) throw new Error('release has active work')
        const next = { ...release, revision: release.revision + 1, status:'cancelled', updatedAt: Date.now() }
        saveRelease(release, next)
        for (const task of affected) {
          if (['done','cancelled'].includes(task.status)) continue
          db.prepare("UPDATE actions SET state='cancelled' WHERE task_id=? AND state='pending'").run(task.id)
          save(task, { ...task, revision: task.revision + 1, status:'proposed', actionRevision:null, authority:null, blocked:null, stale:false, evidence:null,
            ...(task.releaseId === release.id ? { releaseId:null, releasePosition:null } : {}) })
        }
        return next
      })
    },
    setReleaseGate({ operationId, actor, releaseId, expectedRevision, gate, status, evidence }) {
      requireId(actor, 'actor'); requireId(releaseId, 'release id')
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || !RELEASE_GATES.includes(gate)
        || !RELEASE_GATE_STATUSES.has(status) || (evidence !== undefined && (typeof evidence !== 'string' || Buffer.byteLength(evidence) > 16384))) throw new Error('invalid release gate')
      const payload = { type:'release-gate', actor, releaseId, expectedRevision, gate, status, evidence }
      return transactSubject(operationId, actor, payload, () => ({ type:'release', actor }), () => {
        if (actor !== 'user') throw new Error('release gate is not authorized')
        const old = getRelease(releaseId)
        if (!old || old.revision !== expectedRevision) throw new Error('release revision conflict')
        if (!['draft','queued','running'].includes(old.status)) throw new Error('release is not editable')
        const gates = { ...(old.gates ?? defaultReleaseGates()), [gate]: { status, updatedAt: Date.now(), ...(evidence ? { evidence } : {}) } }
        const next = { ...old, revision: old.revision + 1, updatedAt: Date.now(), gates }
        saveRelease(old, next); return next
      })
    },
    checkRelease({ operationId, actor, releaseId, expectedRevision }) {
      requireId(actor, 'actor'); requireId(releaseId, 'release id')
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error('invalid release check')
      const payload = { type:'release-check', actor, releaseId, expectedRevision }
      return transactSubject(operationId, actor, payload, () => ({ type:'release', actor }), () => {
        if (actor !== 'user') throw new Error('release check is not authorized')
        const old = getRelease(releaseId)
        if (!old || old.revision !== expectedRevision) throw new Error('release revision conflict')
        if (old.status !== 'running') throw new Error('release is not running')
        const items = releaseItems(old.id)
        const failedGate = RELEASE_GATES.find(gate => old.gates?.[gate]?.status === 'failed')
        if (!items.length || items.some(task => task.status === 'cancelled') || failedGate) {
          const reason = failedGate ? `Release gate ${failedGate} failed` : !items.length ? 'Release has no items' : 'A release item was cancelled'
          const next = { ...old, revision: old.revision + 1, status:'failed', failure:reason, updatedAt: Date.now() }
          saveRelease(old, next); return next
        }
        if (!releaseIsDone(old)) return old
        const published = { ...old, revision: old.revision + 1, status:'published', publishedAt: Date.now(), updatedAt: Date.now() }
        saveRelease(old, published)
        const nextQueued = releaseOrder(old.scope).find(item => item.status === 'queued')
        if (nextQueued) {
          db.exec('SAVEPOINT next_release')
          try { startReleaseTx(nextQueued); db.exec('RELEASE next_release') }
          catch { db.exec('ROLLBACK TO next_release'); db.exec('RELEASE next_release') }
        }
        return published
      })
    },
    listRunningReleases() {
      return getAllReleases().filter(release => release.status === 'running')
    },
    // Publishing can happen inside a task transaction (the last review), outside the
    // release monitor; the service sweeps these to write the report and notify the group.
    listPublishedWithoutReport() {
      return getAllReleases().filter(release => release.status === 'published' && !release.report)
    },
    setReleaseReport({ releaseId, report }) {
      requireId(releaseId, 'release id')
      if (!report || typeof report !== 'object' || Array.isArray(report) || typeof report.markdownPath !== 'string' || typeof report.htmlPath !== 'string' || !Number.isSafeInteger(report.generatedAt)) throw new Error('invalid release report')
      return tx(() => {
        const old = getRelease(releaseId)
        if (!old) throw new Error('release unavailable')
        const next = { ...old, revision: old.revision + 1, updatedAt: Date.now(), report }
        saveRelease(old, next); return next
      })
    },
    listProposals(scope) {
      if (typeof scope !== 'string' || !scope) throw new Error('invalid proposal scope')
      return getAllProposals().filter(proposal => proposal.scope === scope).sort((left, right) => {
        if (left.status === 'pending' && right.status !== 'pending') return -1
        if (left.status !== 'pending' && right.status === 'pending') return 1
        return (right.createdAt ?? 0) - (left.createdAt ?? 0)
      })
    },
    createProposal({ operationId, actor, proposal }) {
      requireId(actor, 'actor')
      if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) throw new Error('invalid proposal')
      const id = requireId(proposal.id, 'proposal id'), scope = requireId(proposal.scope, 'scope')
      if (!['create','update','status','release'].includes(proposal.kind)) throw new Error('invalid proposal kind')
      if (!['pending','confirmed','rejected'].includes(proposal.status ?? 'pending')) throw new Error('invalid proposal status')
      const payload = { type:'proposal-create', actor, proposal }
      const target = getTask(proposal.taskId) ?? (proposal.kind === 'create' ? {
        id: proposal.taskId, scope: proposal.scope, owner: proposal.command?.value?.owner, reviewer: proposal.command?.value?.reviewer,
      } : undefined)
      return transactSubject(operationId, actor, payload, () => ({ type:'proposal', actor, task:target }), () => {
        if (getProposal(id)) throw new Error('proposal id exists')
        if (getAllProposals().filter(item => item.status === 'pending').length >= 200) throw new Error('proposal limit reached')
        const now = Date.now()
        const record = { ...proposal, id, scope, revision:1, status:'pending', proposer:actor, createdAt:now }
        saveProposal(null, record); return record
      })
    },
    proposalReview,
    decideProposal({ operationId, actor, proposalId, expectedRevision, decision, note, apply }) {
      requireId(operationId, 'operation id'); requireId(actor, 'actor'); requireId(proposalId, 'proposal id')
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || !['confirm','reject'].includes(decision) || typeof apply !== 'function') throw new Error('invalid proposal decision')
      if (note !== undefined && (typeof note !== 'string' || Buffer.byteLength(note) > 2000)) throw new Error('invalid proposal note')
      return tx(() => {
        if (actor !== 'user') throw new Error('proposal decision is not authorized')
        const old = getProposal(proposalId)
        if (!old || old.revision !== expectedRevision || old.status !== 'pending') throw new Error('proposal revision conflict')
        const review = decision === 'confirm' ? proposalReview(old) : undefined
        if (review?.state === 'unavailable') throw new Error('Proposal target is unavailable')
        if (review?.state === 'conflict') throw new Error('Task changed after this proposal was made')
        const applied = decision === 'confirm' ? apply(old, review) : undefined
        const next = { ...old, revision:old.revision + 1, status:decision === 'confirm' ? 'confirmed' : 'rejected',
          decidedAt:Date.now(), decidedBy:actor, decisionOperationId:operationId, ...(note ? { decisionNote:note } : {}),
          ...(review?.currentRevision === undefined ? {} : { reviewedTaskRevision:review.currentRevision }) }
        saveProposal(old, next)
        return { proposal:next, ...(applied === undefined ? {} : { applied }) }
      })
    },
    admission(id) { return admission(requireId(id, 'action id')) },
    heldDelivery,
    restartHeldAdmission:expectedHeldAdmission,
    restartHeldReview(taskId, expectedRevision, actor, sessionId) {
      const held = expectedHeldAdmission(taskId, expectedRevision, actor, sessionId)
      return held?.kind === 'review' ? held : undefined
    },
    confirmConsumedAdmission(held, proof) {
      return tx(() => confirmConsumedAdmission(held, proof))
    },
    inspectAdmission({ admissionId, messageId, targetSessionId, payloadHash } = {}) {
      if (![admissionId, messageId, targetSessionId].every(validId) || typeof payloadHash !== 'string' || !/^[0-9a-f]{64}$/.test(payloadHash)) return { decision:'unknown' }
      try {
        const row = db.prepare('SELECT i.*,a.state,a.task_id FROM admission_intents i JOIN actions a ON a.id=i.action_id WHERE i.admission_id=?').get(admissionId)
        if (!row || row.message_id !== messageId || row.target_session_id !== targetSessionId || row.payload_hash !== payloadHash) return { decision:'unknown' }
        // A matching record is only an identity clue, not permission to resume.
        return { decision:'unknown', actionId:row.action_id, actionRevision:row.action_revision, state:row.state }
      } catch { return { decision:'unknown' } }
    },
    cancelAction({ operationId, actor, actionId:id, expectedTaskRevision, expectedActionState, expectedAdmissionId, reason }) {
      requireId(actor, 'actor'); requireId(id, 'action id'); string(reason, 'reason')
      if (!Number.isSafeInteger(expectedTaskRevision) || expectedTaskRevision < 1 || !['pending','claimed','accepted'].includes(expectedActionState) || (expectedAdmissionId !== null && !validId(expectedAdmissionId))) throw new Error('invalid cancellation')
      const payload = { type:'cancel-action', actor, actionId:id, expectedTaskRevision, expectedActionState, expectedAdmissionId, reason }
      return transact(operationId, actor, payload, () => ({ type:'cancel-action', actor, action:db.prepare('SELECT * FROM actions WHERE id=?').get(id) }), () => {
        const action = db.prepare('SELECT * FROM actions WHERE id=?').get(id)
        if (!action) throw new Error('action unavailable')
        const task = getTask(action.task_id), intent = db.prepare('SELECT * FROM admission_intents WHERE action_id=?').get(id)
        if (!task || task.revision !== expectedTaskRevision || action.state !== expectedActionState || (intent?.admission_id ?? null) !== expectedAdmissionId) throw new Error('cancellation conflict')
        const state = action.state === 'pending' ? 'cancelled' : 'uncertain'
        const changed = db.prepare('UPDATE actions SET state=? WHERE id=? AND state=?').run(state, id, expectedActionState).changes
        if (changed !== 1) throw new Error('cancellation conflict')
        db.prepare('INSERT INTO admission_decisions(operation_id,action_id,admission_id,actor,task_revision,previous_state,outcome,reason,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
          .run(operationId, id, intent?.admission_id ?? null, actor, task.revision, action.state, state, reason, new Date().toISOString())
        const next = { ...task, revision:task.revision + 1, blocked:{ reason, condition:state === 'cancelled' ? 'user resumes or revises this task' : 'reconcile the prior action outcome', owner:actor } }
        save(task, next)
        addHistory.run(operationId, actor, task.id, JSON.stringify(action), JSON.stringify({ ...action, state }))
        return next
      })
    },
    operation(id) {
      requireId(id, 'operation id')
      const request = getRequest.get(id)
      if (request) return { taskId: request.task_id, fingerprint: request.fingerprint, status: request.status, ...(request.status === 'committed' ? { result: JSON.parse(request.result) } : { message: request.message }) }
      const subject = getSubjectOp.get(id)
      if (subject) return { taskId: subject.subject_id, fingerprint: subject.fingerprint, status: 'committed', result: JSON.parse(subject.result) }
      const row = getOp.get(id); return row ? { taskId: row.task_id, fingerprint: row.fingerprint, status: 'committed', result: JSON.parse(row.result) } : undefined
    },
    request({ operationId, actor, taskId, payload, isRejection }, execute) {
      requireId(operationId, 'operation id'); requireId(actor, 'actor'); requireId(taskId, 'task id')
      if (typeof execute !== 'function' || typeof isRejection !== 'function') throw new Error('invalid request handler')
      const fingerprint = digest(payload)
      return tx(() => {
        const found = getRequest.get(operationId)
        if (found) {
          if (found.fingerprint === '!cancelled') return { state: 'rejected', message: found.message }
          if (found.fingerprint !== fingerprint || found.task_id !== taskId) throw new Error('operation id conflict')
          return found.status === 'committed' ? { state: 'committed', value: JSON.parse(found.result) } : { state: 'rejected', message: found.message }
        }
        const previousCommits = new Map(committed)
        db.exec('SAVEPOINT board_request')
        let outcome
        try {
          const value = execute()
          if (value && typeof value.then === 'function') throw new Error('async request handler unsupported')
          db.exec('RELEASE board_request'); outcome = { state: 'committed', value }
        } catch (error) {
          db.exec('ROLLBACK TO board_request'); db.exec('RELEASE board_request')
          committed = previousCommits
          if (isRejection(error) !== true) throw error
          outcome = { state: 'rejected', message: String(error.message).slice(0, 500) }
        }
        db.prepare('INSERT INTO board_requests(operation_id,fingerprint,task_id,status,result,message) VALUES(?,?,?,?,?,?)').run(operationId, fingerprint, taskId, outcome.state, outcome.state === 'committed' ? JSON.stringify(outcome.value) : null, outcome.message ?? null)
        return outcome
      })
    },
    cancelRequest({ operationId, actor }) {
      requireId(operationId, 'operation id'); requireId(actor, 'actor')
      return tx(() => {
        if (authorize({ type: 'cancel', actor }) !== true) throw new Error('not authorized')
        const found = getRequest.get(operationId)
        if (found) return found.status === 'committed' ? { state:'committed', result:JSON.parse(found.result) } : { state:'rejected', message:found.message }
        const existing = getOp.get(operationId)
        if (existing) return { state:'committed', result:JSON.parse(existing.result) }
        const message = 'Request cancelled before commit'
        db.prepare('INSERT INTO board_requests(operation_id,fingerprint,task_id,status,result,message) VALUES(?,?,?,\'rejected\',NULL,?)').run(operationId, '!cancelled', '', message)
        return { state:'rejected', message }
      })
    },
    listActions(id) { return db.prepare('SELECT id,task_id AS taskId,revision,kind,actor,state,receipt FROM actions WHERE task_id=? ORDER BY rowid').all(requireId(id, 'task id')) },
    listBoardActions(taskIds) {
      if (!Array.isArray(taskIds) || taskIds.length > MAX_TASKS) throw new Error('invalid board task ids')
      const actionsByTask = new Map()
      if (taskIds.length === 0) return actionsByTask
      const ids = JSON.stringify(taskIds.map(id => requireId(id, 'task id')))
      for (const action of boardActionRows.all(ids)) {
        if (!actionsByTask.has(action.taskId)) actionsByTask.set(action.taskId, [])
        actionsByTask.get(action.taskId).push(action)
      }
      return actionsByTask
    },
    roomTaskChanges(roomId, after, count = 100) {
      requireId(roomId, 'room id')
      const { sequence:head } = historyHead.get()
      if (after === null) return { cursor:head, entries:[] }
      if (!Number.isSafeInteger(after) || after < 0 || after > head
        || !Number.isSafeInteger(count) || count < 1 || count > 500) throw new Error('invalid room task history cursor')
      const rows = roomTaskChanges.all(after, head, `room:${roomId}`, count)
      return {
        cursor: rows.length === count ? rows.at(-1).sequence : head,
        entries: rows.map(row => ({ operationId:row.operation_id, before:row.before && JSON.parse(row.before), after:JSON.parse(row.after) })),
      }
    },
    history(id) {
      const rows = db.prepare(`SELECT h.operation_id,h.before,h.after,
          CASE WHEN d.operation_id='owner-start-confirmed:'||d.action_id THEN d.created_at END AS confirmed_at,
          CASE WHEN d.operation_id!='owner-start-confirmed:'||d.action_id THEN d.created_at END AS consumed_at
        FROM history h LEFT JOIN admission_decisions d
        ON d.operation_id=h.operation_id AND d.actor=h.actor
          AND d.previous_state='uncertain' AND d.outcome='accepted' AND d.actor='scheduler'
          AND (d.operation_id='owner-start-confirmed:'||d.action_id
            OR (d.operation_id LIKE 'review-consumed:%' AND d.reason='verified original review input was consumed')
            OR (d.operation_id LIKE 'execute-consumed:%' AND d.reason='verified original execute input was consumed'))
        WHERE h.task_id=? ORDER BY h.sequence DESC LIMIT 51`).all(requireId(id, 'task id'))
      const fields = ['title', 'owner', 'reviewer', 'acceptance', 'dependencies', 'description', 'stage', 'dueDate', 'dueComplete', 'labels', 'checklist', 'coverImageId', 'progress']
      const project = (record, moved) => {
        if (!record) return null
        const result = { revision:record.revision }
        for (const field of fields) if (Object.hasOwn(record, field)) result[field] = record[field]
        if (moved) result.scope = record.scope
        return result
      }
      return { truncated:rows.length > 50, entries:rows.slice(0, 50).map(row => {
        const before = row.before && JSON.parse(row.before), after = JSON.parse(row.after)
        const origin = after.recoveredFromRoomId
        const moved = typeof origin === 'string' && before?.scope === `room:${origin}` && before.scope !== after.scope
        return { before:project(before,moved), after:project(after,moved),
          ...(moved ? { recoveredFromRoomId:origin } : {}),
          ...(after.deliveryEvidence ? { operationId:row.operation_id, deliveryClosed:after.deliveryEvidence } : {}),
          ...(row.confirmed_at ? { deliveryConfirmedAt:Date.parse(row.confirmed_at) } : {}),
          ...(row.consumed_at ? { deliveryConsumedAt:Date.parse(row.consumed_at) } : {}) }
      }) }
    },
    create({ operationId, actor, task, intake }) {
      if (!task || typeof task !== 'object') throw new Error('invalid task')
      requireId(actor, 'actor'); stable(task); keysOnly(task, ['id','title','owner','reviewer','acceptor','scope','acceptance','dependencies','dependencyGrants','personalProgress','description','stage','dueDate','dueComplete','labels','checklist','coverImageId','type','draft','parentTaskId'])
      const payload = { type: 'create', actor, task }
      if (intake !== undefined) {
        stable(intake); keysOnly(intake, ['parentTaskId','releaseId'])
        if (actor === 'user' || actor === 'scheduler' || !task.scope?.startsWith('room:') || task.scope.length <= 5) throw new Error('invalid task intake')
        keysOnly(task, ['id','title','owner','reviewer','acceptor','scope','acceptance','description','type'])
        if (Object.hasOwn(intake, 'parentTaskId')) requireId(intake.parentTaskId, 'parent task id')
        else if (!isFeatureCard(task)) throw new Error('top-level card must be a feature or bugfix')
        payload.type = 'intake-create'
        payload.intake = intake
      }
      if (task.acceptor !== undefined && !intake) throw new Error('Choose a business acceptor when registering a group card')
      if (task.parentTaskId !== undefined && actor !== 'user') throw new Error('invalid parent task')
      const parentTaskId = intake?.parentTaskId ?? task.parentTaskId
      const releaseId = intake?.releaseId
      if (parentTaskId !== undefined) requireId(parentTaskId, 'parent task id')
      if (releaseId !== undefined) requireId(releaseId, 'release id')
      return transact(operationId, actor, payload, () => ({ type:payload.type, actor, task, ...(parentTaskId ? { parentTaskId } : {}), ...(releaseId ? { releaseId } : {}) }), () => {
        const id = requireId(task.id, 'task id'), {owner,reviewer} = task
        if (!(actor === 'user' && isUnassignedItemDraft(task))) {
          requireId(owner, 'owner'); requireId(reviewer, 'reviewer')
          if (owner === reviewer) throw new Error('reviewer must be independent')
        }
        checkAcceptor(task.acceptor, owner, reviewer)
        if (task.personalProgress !== undefined && (actor !== 'user' || task.scope !== 'personal:user' || owner !== 'user' || !['todo','doing','finished'].includes(task.personalProgress))) throw new Error('invalid personal progress')
        string(task.title, 'title'); string(task.acceptance, 'acceptance'); requireId(task.scope, 'scope')
        if (getTask(id) || db.prepare('SELECT 1 FROM tasks WHERE lower(id) = lower(?) LIMIT 1').get(id)) throw new Error('task id exists')
        if (parentTaskId) {
          const parent = getTask(parentTaskId)
          if (!task.scope.startsWith('room:') || !isFeatureCard(parent) || parent.scope !== task.scope || !parentOpen(parent)) throw new Error('parent card unavailable')
          if (releaseId && parent.releaseId !== releaseId) throw new Error('item inherits its parent release')
          if (parent.releaseId && !['draft','queued','running'].includes(getRelease(parent.releaseId)?.status)) throw new Error('release unavailable')
        } else if (releaseId) {
          const release = getRelease(releaseId)
          if (release?.scope !== task.scope || !['draft','queued'].includes(release.status)) throw new Error('release unavailable')
        }
        if (db.prepare('SELECT count(*) AS n FROM tasks').get().n >= MAX_TASKS) throw new Error('task limit reached')
        const dependencies = task.dependencies ?? [], dependencyGrants = task.dependencyGrants ?? []; checkGraph(id, dependencies)
        checkBindings({ scope:task.scope, owner, reviewer }, dependencies, dependencyGrants)
        const card = {}
        applyCardDetails(card, Object.fromEntries(['description','stage','dueDate','dueComplete','labels','checklist','coverImageId','type','priority','startDate','estimate','cycleId','moduleIds','relations','subscribers','custom']
          .filter(key => Object.hasOwn(task, key)).map(key => [key, task[key]])))
        if (task.draft !== undefined && typeof task.draft !== 'boolean') throw new Error('invalid draft state')
        const record = { id, title: task.title, owner, reviewer, scope: task.scope, acceptance: task.acceptance, dependencies, dependencyGrants, attachments: [], shares: [], revision: 1, actionRevision: null, status: task.draft === true ? 'draft' : 'proposed', type: 'other', authority: null, evidence: null, blocked: null, stale: false, position: appendPosition(task.scope),
          ...card, ...(task.acceptor === undefined ? {} : { acceptor:task.acceptor }),
          ...(task.personalProgress !== undefined ? {personalProgress:task.personalProgress} : {}),
          ...(intake !== undefined ? { intake:{ kind:'chat', actor, at:Date.now() } } : {}), ...(parentTaskId ? { parentTaskId } : {}),
          ...(releaseId && !parentTaskId ? { releaseId, releasePosition:releasePositionAfter(releaseId, null, id) } : {}) }
        db.prepare('INSERT INTO tasks(id,revision,body) VALUES(?,?,?)').run(id, 1, JSON.stringify(record)); insertEdges(record)
        addHistory.run(operationId, actor, id, null, JSON.stringify(record)); recordCommit(null, record, { operationId, actor }); coordination.taskChanged(null,record,{operationId,actor}); return record
      })
    },
    proposeChange({ operationId, actor, taskId, expectedRevision, value }) {
      requireId(actor, 'actor'); requireId(taskId, 'task id')
      if (actor !== 'user' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error('invalid revision')
      keysOnly(value, ['title','owner','reviewer','acceptance','dependencies','dependencyGrants','description','type'])
      const payload = { type:'propose-change', actor, taskId, expectedRevision, value }; stable(payload)
      return transact(operationId, actor, payload, () => ({type:'edit', actor, task:getTask(taskId)}), () => {
        const old = getTask(taskId)
        if (!old) throw new Error('unknown task')
        if (old.revision !== expectedRevision) throw new Error('revision conflict')
        if (!['working','reported','done'].includes(old.status)) throw new Error('change proposal unavailable')
        if (db.prepare('SELECT count(*) AS n FROM tasks').get().n >= MAX_TASKS) throw new Error('task limit reached')
        const fields = ['title','owner','reviewer','acceptance','dependencies','description','type']
        const before = Object.fromEntries(fields.map(field => [field, old[field]]))
        const after = Object.fromEntries(fields.map(field => [field, value[field]]))
        before.description ??= ''
        before.type ??= 'other'
        after.type ??= before.type
        string(after.title, 'title'); string(after.acceptance, 'acceptance')
        if (after.type !== undefined && !validTaskType(after.type)) throw new Error('invalid card details')
        if (typeof after.description !== 'string' || Buffer.byteLength(after.description) > 8192) throw new Error('invalid card details')
        requireId(after.owner, 'owner'); requireId(after.reviewer, 'reviewer')
        if (after.owner === after.reviewer) throw new Error('reviewer must be independent')
        checkAcceptor(old.acceptor, after.owner, after.reviewer)
        if (!Array.isArray(after.dependencies)) throw new Error('invalid dependencies')
        if (stable(before) === stable(after)) throw new Error('empty edit')
        const dependencies = [...new Set([taskId, ...after.dependencies])], grants = value.dependencyGrants ?? []
        const id = `change-${digest([operationId, taskId])}`
        checkGraph(id, dependencies); checkBindings({scope:old.scope, owner:after.owner, reviewer:after.reviewer}, dependencies, grants)
        const change = { sourceTaskId:taskId, sourceRevision:old.revision, before, after }
        const duplicate = getAll().some(item => item.change?.sourceTaskId === taskId && item.change?.sourceRevision === old.revision && stable(item.change.after) === stable(after))
        if (duplicate) throw new Error('change proposal already exists')
        // Keep an active feature's change request with its source item. For a
        // closed feature, follow-up work gets its own card and retains the source link.
        const parent = old.parentTaskId && getTask(old.parentTaskId)
        const attachToParent = parent && parentOpen(parent)
        const record = { id, ...(attachToParent ? {parentTaskId:parent.id} : {}), title:after.title, owner:after.owner, reviewer:after.reviewer, scope:old.scope,
          acceptance:after.acceptance, description:after.description, dependencies, dependencyGrants:grants, attachments:[], shares:[], revision:1,
          actionRevision:null, status:'waiting', type:parent && !attachToParent ? parent.type : after.type ?? old.type ?? 'other', authority:{kind:'personal',reference:boardRegistrationReference({id,revision:1})}, evidence:null, blocked:null, stale:false,
          position:appendPosition(old.scope), change, ...(old.acceptor === undefined ? {} : { acceptor:old.acceptor }) }
        db.prepare('INSERT INTO tasks(id,revision,body) VALUES(?,?,?)').run(id, 1, JSON.stringify(record)); insertEdges(record)
        addHistory.run(operationId, actor, id, null, JSON.stringify(record)); recordCommit(null, record, { operationId, actor }); coordination.taskChanged(null,record,{operationId,actor}); return ready(record)
      })
    },
    command({ operationId, taskId, expectedRevision, actor, type, value, sessionId, reviewRecovery, closedDelivery }) {
      requireId(taskId, 'task id'); requireId(actor, 'actor')
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error('invalid revision')
      const payload = { type, taskId, expectedRevision, actor, ...(value !== undefined ? { value } : {}) }; stable(payload)
      return transact(operationId, actor, payload, () => ({ type, actor, task: getTask(taskId) }), () => {
        const old = getTask(taskId); if (!old) throw new Error('unknown task')
        if (old.revision !== expectedRevision) throw new Error('revision conflict')
        if (type === 'recover-to-room') {
          keysOnly(value, ['roomId']); requireId(value.roomId, 'target room id')
          const roster = recoveryRoster()
          const cards = actor === 'user' && roster?.rooms && roster?.bots && recoveryCards(taskId, roster.rooms, getAll())
          if (!cards || !Object.hasOwn(roster.rooms, value.roomId) || !recoveryDestination(cards, roster.rooms[value.roomId], roster.bots)) {
            throw new Error('Task cannot move to this group. Check participants, links and original delivery.')
          }
          const scope = `room:${value.roomId}`
          let recovered
          for (const card of cards) {
            cancelRecoveryActions.run(card.id)
            const activity = [...(card.boardActivity ?? []), { id:operationId, actor, type, at:Date.now() }].slice(-50)
            const next = { ...card, scope, recoveredFromRoomId:old.scope.slice(5), revision:card.revision + 1, authority:null, actionRevision:null,
              status:card.status === 'draft' ? 'draft' : 'proposed', position:appendPosition(scope), boardActivity:activity }
            save(card, next)
            recovered ??= next
          }
          return recovered
        }
        if (old.change && ['edit','card-details'].includes(type)) throw new Error('change proposal is immutable')
        const manual = isManualBoardTask(old)
        if (['start','progress','report','review'].includes(type)) {
          if (old.archivedAt) throw new Error('card is archived')
          if (!itemContextOpen(old)) throw new Error('parent card or release unavailable')
          if (manual && old.releaseId && getRelease(old.releaseId)?.status !== 'running') throw new Error('release is not running')
          if ((type === 'report' || type === 'review' && value?.result === 'pass') && !old.parentTaskId && (unfinishedItems.get(old.id) || (old.goalItemIds?.length && verifyGoalItems(old) !== true))) throw new Error('finish and review all items before completing the card')
        }
        let next = { ...old, revision: old.revision + 1 }
        let reply
        switch (type) {
          case 'personal-progress':
            // A personal reminder is separate from the verified workflow and
            // cannot complete a dependency or grant an Agent an action.
            if (actor !== 'user' || old.owner !== 'user' || old.scope !== 'personal:user'
              || old.status !== 'proposed' || old.actionRevision != null || old.evidence || old.blocked || old.stale) throw new Error('personal progress unavailable')
            keysOnly(value, ['progress', 'afterId'])
            if (!['todo', 'doing', 'finished'].includes(value.progress)) throw new Error('invalid personal progress')
            if (Object.hasOwn(value, 'afterId')) {
              const afterId = value.afterId
              if (afterId !== null && (!validId(afterId) || afterId === taskId)) throw new Error('invalid personal progress')
              if (afterId !== null) {
                const after = getTask(afterId)
                if (!after) throw new Error('reorder target unavailable')
                if (!sameCardLane({ ...old, personalProgress: value.progress }, after)) throw new Error('cards must be in the same lane')
              }
              next.position = positionAfter(old.scope, value.progress, afterId, old.id)
            }
            next.personalProgress = value.progress; break
          case 'card-details': {
            // Card presentation is distinct from acceptance and workflow.
            // An item ticked here never completes a task or a dependency.
            if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) throw new Error('invalid card details')
            assertTaskDefinitionEdit(old, value)
            if (value.type !== undefined && !old.parentTaskId && (old.intake || old.goalItemIds?.length || hasItems.get(old.id)) && !isFeatureCard({ type:value.type })) throw new Error('top-level card must be a feature or bugfix')
            applyCardDetails(next, value)
            break
          }
          case 'reorder': {
            keysOnly(value, ['afterId'])
            if (!Object.hasOwn(value, 'afterId')) throw new Error('invalid reorder')
            const afterId = value.afterId
            if (afterId !== null && (!validId(afterId) || afterId === taskId)) throw new Error('invalid reorder')
            if (afterId !== null) {
              const after = getTask(afterId)
              if (!after) throw new Error('reorder target unavailable')
              if (!sameCardLane(old, after)) throw new Error('cards must be in the same lane')
            }
            next.position = positionAfter(old.scope, cardLane(old), afterId, old.id)
            break
          }
          case 'card-comment': {
            keysOnly(value,['text'])
            if(!actor||actor==='scheduler'||typeof value.text!=='string'||!value.text.trim()||Buffer.byteLength(value.text)>2048)throw new Error('invalid card comment')
            // The instance user writes from the board UI; a Bot participates from
            // the card it owns, reviews, or was explicitly added to.
            if(actor!=='user'&&actor!==old.owner&&actor!==old.reviewer&&actor!==old.acceptor&&!(old.participants??[]).includes(actor)&&old.scope!=='personal:user')throw new Error('not a card participant')
            const comments=Array.isArray(old.comments)?old.comments:[]
            if(comments.filter(comment => !comment.workflowAction).length>=100)throw new Error('card comment limit reached')
            const comment = { id:operationId, author:actor, text:value.text.trim(), at:Date.now() }
            const receipts = recordReviewReceipt(old, comment)
            if (receipts !== undefined) next.reviewReceipts = receipts
            next.comments = [...comments, comment]
            break
          }
          case 'participants': {
            keysOnly(value,['add','remove'])
            if(actor!=='user'&&actor!==old.owner&&actor!==old.reviewer)throw new Error('not a card participant')
            const list = current => Array.isArray(value[current]) ? value[current] : []
            for (const id of [...list('add'), ...list('remove')]) requireId(id, 'participant id')
            const people = new Set(old.participants ?? [])
            for (const id of list('remove')) people.delete(id)
            for (const id of list('add')) if (id !== old.owner && id !== old.reviewer) people.add(id)
            if (people.size > 20) throw new Error('too many participants')
            next.participants = [...people]
            break
          }
          case 'card-comment-edit': {
            keysOnly(value, ['commentId', 'text'])
            if (actor !== 'user' || typeof value.text !== 'string' || !value.text.trim() || Buffer.byteLength(value.text) > 2048) throw new Error('invalid card comment')
            requireId(value.commentId, 'comment id')
            if (isCurrentReviewReceipt(old, value.commentId)) throw reviewReceiptError('The original review or acceptance receipt is retained for audit')
            const comments = Array.isArray(old.comments) ? old.comments : []
            const index = comments.findIndex(comment => comment?.id === value.commentId && !comment.workflowAction)
            if (index === -1) throw new Error('unknown card comment')
            next.comments = comments.map((comment, at) => at === index ? { ...comment, text: value.text.trim() } : comment)
            break
          }
          case 'card-comment-delete': {
            keysOnly(value, ['commentId'])
            if (actor !== 'user') throw new Error('invalid card comment')
            requireId(value.commentId, 'comment id')
            if (isCurrentReviewReceipt(old, value.commentId)) throw reviewReceiptError('The original review or acceptance receipt is retained for audit')
            const comments = Array.isArray(old.comments) ? old.comments : []
            if (!comments.some(comment => comment?.id === value.commentId && !comment.workflowAction)) throw new Error('unknown card comment')
            next.comments = comments.filter(comment => comment?.id !== value.commentId)
            break
          }
          case 'submit':
            if (actor !== 'user' || old.status !== 'draft' || isUnassignedItemDraft(old)) throw new Error('invalid state')
            next.status = 'proposed'; break
          case 'cancel':
          case 'close-held-delivery': {
            if (actor !== 'user' || old.status === 'done' || old.status === 'cancelled') throw new Error('invalid state')
            let reason = value === undefined ? 'Cancelled by the user' : (typeof value?.reason === 'string' && value.reason.trim() ? value.reason.trim().slice(0, 500) : '')
            if (!reason) throw new Error('invalid cancellation reason')
            if (type === 'close-held-delivery') {
              const held = heldDelivery(old)
              const evidence = held && verifyClosedDelivery(held, closedDelivery)
              if (!evidence) throw Object.assign(new Error('The original delivery could not be shown to have stopped. The card was not changed.'), { code:'bot/invalid' })
              reason = 'Cancelled by the user after verifying the original Bot turn had ended'
              const { action, intent, receipt } = held
              const changed = db.prepare("UPDATE actions SET state='cancelled',receipt=? WHERE id=? AND state=?").run(receipt, action.id, action.state).changes
              if (changed !== 1) throw new Error('revision conflict')
              db.prepare('INSERT INTO admission_decisions(operation_id,action_id,admission_id,actor,task_revision,previous_state,outcome,reason,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
                .run(operationId, action.id, intent.admissionId, actor, old.revision, action.state, 'cancelled', reason, new Date().toISOString())
              addHistory.run(operationId, actor, old.id, JSON.stringify(action), JSON.stringify({ ...action, state:'cancelled', receipt, deliveryEvidence:evidence }))
            } else if (unresolved(old.id)) throw new Error('task action unresolved')
            db.prepare("UPDATE actions SET state='cancelled' WHERE task_id=? AND state='pending'").run(old.id)
            next.status = 'cancelled'; next.actionRevision = null
            next.blocked = { reason, condition: 'user restores the task', owner: 'user' }
            break
          }
          case 'restore':
            if (actor !== 'user' || old.status !== 'cancelled') throw new Error('invalid state')
            next.status = old.owner === null ? 'draft' : 'proposed'; next.actionRevision = null; next.authority = null; next.blocked = null; next.stale = false; next.evidence = null; break
          case 'release-assign': {
            if (old.parentTaskId) throw new Error('item inherits its parent release')
            if (actor !== 'user' || !value || typeof value !== 'object' || !Object.hasOwn(value, 'releaseId')) throw new Error('invalid release assignment')
            keysOnly(value, ['releaseId', 'releasePosition'])
            const releaseId = value.releaseId
            if (releaseId !== null && !validId(releaseId)) throw new Error('invalid release assignment')
            if (!releaseMembershipEditable(old)) throw new Error('release is not editable')
            if (releaseId !== null) {
              const release = getRelease(releaseId)
              if (!release || release.scope !== old.scope || !['draft','queued'].includes(release.status) || old.status === 'done' || old.status === 'cancelled') throw new Error('release unavailable')
            }
            next.releaseId = releaseId
            next.releasePosition = releaseId === null ? null : (value.releasePosition ?? null)
            if (next.releasePosition !== null && !validPosition(next.releasePosition)) throw new Error('invalid release position')
            break
          }
          case 'register':
            if (old.status !== 'proposed') throw new Error('invalid state')
            keysOnly(value, ['kind','commit','blob','reference'])
            if (value.kind === 'git') {
              if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value.commit) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value.blob)) throw new Error('invalid authority evidence')
            } else if (value.kind === 'personal') { string(value.reference, 'personal authority') } else throw new Error('invalid authority kind')
            if (verifyRegistration(old, value, actor) !== true) throw new Error('authority evidence unverified')
            next.authority = JSON.parse(JSON.stringify(value)); next.status = 'waiting'; break
          case 'schedule':
            // An archived card is outside the workflow: scheduling it would create an
            // action the scheduler never lists, leaving the card ready but undeliverable.
            if (actor !== 'user' || old.archivedAt || old.blocked || old.stale || old.evidence || unresolved(old.id)) throw new Error('task is not schedulable')
            if (old.status === 'proposed') {
              keysOnly(value, ['kind','reference'])
              if (value.kind !== 'personal' || verifyRegistration(old, value, actor) !== true) throw new Error('authority evidence unverified')
              next.authority = JSON.parse(JSON.stringify(value)); next.status = 'waiting'
            } else if (['waiting','ready'].includes(old.status)) {
              if (!old.authority || verifyRegistration(old, old.authority, actor) !== true) throw new Error('task authority unavailable')
              if (old.status === 'waiting' && !dependenciesDone(old)) return old
              const existing = db.prepare('SELECT state FROM actions WHERE task_id=? AND revision=? AND kind=?').get(old.id, old.actionRevision, old.status === 'reported' ? 'review' : 'execute')
              if (old.status === 'ready' && ['pending','claimed','accepted','uncertain'].includes(existing?.state)) return old
              if (old.status === 'ready') throw new Error('task action unavailable')
            } else throw new Error('task is not schedulable')
            break
          case 'unschedule':
            if (actor !== 'user' || old.blocked || old.stale || old.change) throw new Error('task is not scheduled')
            if (old.status === 'ready') {
              const pending = db.prepare("SELECT 1 FROM actions WHERE task_id=? AND state='pending' AND kind='execute'").get(old.id)
              if (!pending) throw new Error('task action unavailable')
              db.prepare("UPDATE actions SET state='cancelled' WHERE task_id=? AND state='pending'").run(old.id)
              next.status = 'waiting'; next.actionRevision = null
            } else if (old.status === 'waiting' && old.authority) {
              next.status = 'proposed'; next.authority = null; next.actionRevision = null
            } else throw new Error('task is not scheduled')
            break
          case 'move-item':
          case 'move-goal-item': {
            const legacy = type === 'move-goal-item'
            keysOnly(value, legacy ? ['itemId','parentTaskId'] : ['parentTaskId'])
            const source = legacy ? old : getTask(requireId(old.parentTaskId,'parent task id'))
            const target = getTask(requireId(value.parentTaskId,'parent task id'))
            const draftCard = card => isFeatureCard(card) && parentOpen(card) && ['draft','proposed'].includes(card.status) && !card.authority
            if (actor !== 'user' || !old.scope.startsWith('room:') || !draftCard(source) || !draftCard(target)
              || source.id === target.id || source.scope !== old.scope || target.scope !== old.scope
              || (source.releaseId ?? null) !== (target.releaseId ?? null)
              || (source.releaseId && !['draft','queued'].includes(getRelease(source.releaseId)?.status))) throw new Error('item cannot move between these cards')
            if (legacy) {
              if (!source.goalItemIds?.includes(value.itemId) || target.goalItemIds?.includes(value.itemId)
                || (target.goalItemIds?.length ?? 0) >= 100) throw new Error('item cannot move between these cards')
              next.goalItemIds = source.goalItemIds.filter(id => id !== value.itemId)
              save(target, {...target, revision:target.revision + 1, goalItemIds:[...(target.goalItemIds ?? []),value.itemId]})
            } else {
              if (!parentOpen(old) || !['draft','proposed'].includes(old.status) || old.authority || unresolved(old.id)) throw new Error('item cannot move between these cards')
              next.parentTaskId = target.id
            }
            break
          }
          case 'link-goal-items': {
            keysOnly(value, ['itemIds'])
            if (actor !== 'user' || !old.scope.startsWith('room:') || !isFeatureCard(old) || !parentOpen(old)
              || !Array.isArray(value.itemIds) || !value.itemIds.length || value.itemIds.length > 100
              || value.itemIds.some(id => typeof id !== 'string' || !/^legacy-[a-f0-9]{64}$/.test(id))) throw new Error('invalid goal item links')
            const requested = new Set(value.itemIds)
            if (getAll().some(row => row.id !== old.id && row.goalItemIds?.some(id => requested.has(id)))) throw new Error('goal item already belongs to a card')
            next.goalItemIds = [...new Set([...(old.goalItemIds ?? []), ...requested])]
            break
          }
          case 'reply':
            keysOnly(value, ['text'])
            if (actor === 'user' || actor === 'scheduler' || old.status !== 'draft' || old.authority || old.archivedAt || old.stale
              || !old.scope.startsWith('room:') || (actor !== old.owner && actor !== old.reviewer)
              || typeof value.text !== 'string' || !value.text.trim() || Buffer.byteLength(value.text) > 2048) throw new Error('invalid card reply')
            reply = {text:value.text.trim()}; break
          case 'start':
            if (!(manual ? ['proposed','waiting'].includes(old.status) : old.status === 'ready') || old.stale || old.blocked || actor !== old.owner || !dependenciesDone(old)) throw new Error('cannot start')
            if (!manual && !db.prepare("SELECT 1 FROM actions WHERE task_id=? AND revision=? AND kind='execute' AND state='accepted'").get(old.id, old.actionRevision)) throw new Error('verified action receipt required')
            if (sessionId !== undefined) next.workSessionId = requireId(sessionId, 'work session')
            next.status = 'working'; delete next.progress; reply = {}; break
          case 'progress': {
            if ((!old.authority && !manual) || old.status !== 'working' || old.stale || old.blocked || old.archivedAt || actor !== old.owner || !dependenciesDone(old)) throw new Error('cannot update task progress')
            keysOnly(value, ['summary','next'])
            const summary = string(value.summary, 'progress summary').trim()
            const nextStep = string(value.next, 'next step').trim()
            if (Buffer.byteLength(summary) > 1024 || Buffer.byteLength(nextStep) > 1024) throw new Error('task progress too long')
            if (old.progress?.summary === summary && old.progress?.next === nextStep) return old
            reply = { text:summary, next:nextStep }
            break
          }
          case 'report':
            if (old.status !== 'working' || old.stale || old.blocked || actor !== old.owner || !dependenciesDone(old)) throw new Error('cannot report')
            keysOnly(value, ['kind','evidence','targetCommit','targetBlob','acceptanceBlob','environment'])
            string(value.evidence, 'evidence'); string(value.environment, 'environment')
            if (value.kind === 'git') {
              for (const key of ['targetCommit','targetBlob','acceptanceBlob']) if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value[key])) throw new Error('invalid evidence identity')
            } else if (value.kind === 'personal') {
              if (['targetCommit','targetBlob','acceptanceBlob'].some(key => Object.hasOwn(value, key))) throw new Error('invalid personal evidence')
            } else throw new Error('invalid evidence kind')
            next.evidence = JSON.parse(JSON.stringify(value))
            if (verifyEvidence(old, value, actor, 'report') !== true) throw new Error('report evidence unverified')
            if (old.acceptor !== undefined) {
              if (/\s/.test(operationId)) throw reviewReceiptError('Use a report operation ID without whitespace')
              next.reviewReceipts = { reportOperationId:operationId, reportRevision:next.revision }
            }
            if (!manual) { finishAction(old.id, 'execute'); next.actionRevision = next.revision }
            next.status = 'reported'
            reply = { text:value.evidence, environment:value.environment }; break
          case 'archive':
            if (actor !== 'user') throw new Error('archive is not authorized')
            if (old.archivedAt) throw new Error('task is already archived')
            if (['ready', 'working', 'reported'].includes(old.status)) throw new Error('finish or cancel active work before archiving')
            if (old.releaseId) {
              const release = getRelease(old.releaseId)
              if (release && !['published', 'cancelled'].includes(release.status)) throw new Error('remove the card from its release before archiving')
            }
            next = { ...next, archivedAt: Date.now() }
            break
          case 'unarchive':
            if (actor !== 'user') throw new Error('unarchive is not authorized')
            if (!old.archivedAt) throw new Error('task is not archived')
            next = { ...next }
            delete next.archivedAt
            break
          case 'review':
            if (old.status !== 'reported' || old.stale || old.blocked || actor !== old.reviewer || actor === old.owner || !dependenciesDone(old)) throw new Error('cannot review')
            keysOnly(value, ['evidence','result']); string(value.evidence, 'review evidence'); if (!['pass', 'rework'].includes(value.result)) throw new Error('invalid review')
            if (verifyEvidence(old, value, actor, 'review') !== true) throw new Error('review evidence unverified')
            if (value.result === 'pass') requireReviewReceipts(old, value.evidence)
            if (!manual) {
              if (reviewRecovery) {
                const held = restartHeldAdmission(old, actor, reviewRecovery.sessionId)
                confirmConsumedAdmission(held, reviewRecovery)
              }
              finishAction(old.id, 'review')
            }
            next.review = { result: value.result, evidence: value.evidence, actor }; next.status = value.result === 'pass' ? 'done' : 'waiting'
            reply = { text:value.evidence, result:value.result }; break
          case 'block':
            if (old.status === 'done' || (old.status === 'proposed' && !manual) || (manual && (old.status === 'cancelled' || old.archivedAt))) throw new Error('cannot block')
            // The working owner may block the execution they already accepted. An
            // unknown delivery or any other in-flight action still needs reconciliation.
            if (unresolved(old.id)) {
              const acceptedExecution = old.status === 'working' && actor === old.owner ? actionId(old.id, old.actionRevision, 'execute') : ''
              if (db.prepare("SELECT 1 FROM actions WHERE task_id=? AND state IN ('claimed','accepted','uncertain') AND NOT (id=? AND state='accepted') LIMIT 1").get(old.id, acceptedExecution)) throw new Error('action outcome unresolved')
            }
            keysOnly(value, ['reason','condition','owner','itemTaskIds'])
            db.prepare("UPDATE actions SET state='cancelled' WHERE task_id=? AND state='pending'").run(old.id)
            if (old.status === 'ready') next.status = 'waiting'
            next.blocked = { reason: string(value?.reason, 'reason'), condition: string(value?.condition, 'condition'), owner: requireId(value?.owner, 'block owner') }
            if (value.itemTaskIds !== undefined) {
              if (!Array.isArray(value.itemTaskIds) || !value.itemTaskIds.length || value.itemTaskIds.length > 100
                || new Set(value.itemTaskIds).size !== value.itemTaskIds.length) throw new Error('invalid blocked items')
              for (const id of value.itemTaskIds) {
                requireId(id, 'blocked item id')
                if (getTask(id)?.parentTaskId !== old.id) throw new Error('invalid blocked items')
              }
              next.blocked.itemTaskIds = [...value.itemTaskIds]
            } else {
              const referencedItems = blockedItemIds({ ...old, blocked:next.blocked })
              if (referencedItems.length) next.blocked.itemTaskIds = referencedItems
            }
            if (stable(old.blocked ?? null) === stable(next.blocked)) return old
            reply = { text:next.blocked.reason, condition:next.blocked.condition, blockOwner:next.blocked.owner }; break
          case 'unblock':
            if (actor === 'user' && (old.blocked?.owner !== 'user' || old.status === 'reported' && unresolved(old.id))) {
              throw Object.assign(new Error('This blocker cannot be cleared while the original review delivery is unresolved.'), { code:'bot/invalid' })
            }
            if (!old.blocked || old.stale) throw new Error('not blocked or evidence stale'); next.blocked = null; if (!manual && old.status === 'reported') next.actionRevision = next.revision
            reply = {}; break
          case 'dependencies':
            if (!['proposed', 'waiting'].includes(old.status)) throw new Error('cannot change dependencies in active task')
            checkGraph(taskId, value); checkBindings(old, value, []); next.dependencies = value; next.dependencyGrants = []; break
          case 'invalidate':
            keysOnly(value, ['reason','evidence']); string(value.reason, 'reason'); string(value.evidence, 'invalidation evidence')
            if (old.stale || !old.evidence || verifyInvalidation(old, value, actor) !== true) throw new Error('invalidation unverified')
            next.stale = true; next.blocked = { reason: value.reason, condition: 'independent evidence revalidation', owner: old.reviewer }
            if (old.status === 'reported' && old.reviewReceipts) {
              const { reportOperationId, reportRevision } = old.reviewReceipts
              next.reviewReceipts = { reportOperationId, reportRevision }
            }
            break
          case 'revalidate':
            keysOnly(value, ['evidence']); string(value.evidence, 'revalidation evidence')
            if (!old.stale || actor !== old.reviewer || unresolved(old.id) || !dependenciesDone(old) || unfinishedItems.get(old.id) || verifyEvidence(old, value, actor, 'revalidate') !== true) throw new Error('cannot revalidate')
            next.stale = false; next.blocked = null
            if (old.acceptor !== undefined && ['reported','done'].includes(old.status)) requireNewReport(next)
            else if (!manual && old.status === 'reported') next.actionRevision = next.revision
            break
          case 'edit': {
            keysOnly(value, ['title','owner','reviewer','acceptance','dependencies','dependencyGrants'])
            const fields = Object.keys(value)
            if (!fields.length) throw new Error('empty edit')
            const significant = fields.some(k => k !== 'title' && stable(value[k]) !== stable(old[k]))
            if (significant && (!['draft','proposed','waiting','ready'].includes(old.status) || old.evidence || (old.stale && old.status !== 'waiting') || unresolved(old.id))) throw new Error('responsibility or acceptance change requires separate reconciliation')
            if (Object.hasOwn(value, 'title')) next.title = string(value.title, 'title')
            if (!isUnassignedItemDraft({...next,...value})) {
              if (Object.hasOwn(value, 'owner')) next.owner = requireId(value.owner, 'owner')
              if (Object.hasOwn(value, 'reviewer')) next.reviewer = requireId(value.reviewer, 'reviewer')
              if (next.owner === next.reviewer) throw new Error('reviewer must be independent')
            } else { next.owner = null; next.reviewer = null }
            checkAcceptor(next.acceptor, next.owner, next.reviewer)
            if (Object.hasOwn(value, 'acceptance')) next.acceptance = string(value.acceptance, 'acceptance')
            if (Object.hasOwn(value, 'dependencies') || Object.hasOwn(value, 'dependencyGrants')) {
              const dependencies = value.dependencies ?? old.dependencies, grants = value.dependencyGrants ?? old.dependencyGrants ?? []
              checkGraph(taskId, dependencies); checkBindings(next, dependencies, grants); next.dependencies = dependencies; next.dependencyGrants = grants
            }
            if (significant && !['draft','proposed'].includes(old.status)) {
              db.prepare("UPDATE actions SET state='cancelled' WHERE task_id=? AND state='pending'").run(old.id)
              next.status = 'proposed'; next.authority = null; next.actionRevision = null; next.blocked = null; next.stale = false
            }
            break
          }
          case 'attach': {
            keysOnly(value, ['images'])
            if (!Array.isArray(value.images) || !value.images.length || value.images.length > 20) throw new Error('invalid attachments')
            const items = [...old.attachments], seen = new Map(items.map(item => [item.id, item]))
            for (const item of value.images) {
              keysOnly(item, ['id','sha256','mediaType','size','name']); requireId(item.id, 'attachment id')
              if (!/^[0-9a-f]{64}$/.test(item.sha256) || !['image/png','image/jpeg','image/webp','image/gif','application/pdf','application/zip','text/plain','text/markdown','application/json'].includes(item.mediaType) || !Number.isSafeInteger(item.size) || item.size < 1 || item.size > 20 * 1024 * 1024 || typeof item.name !== 'string' || !item.name.trim() || Buffer.byteLength(item.name) > 255 || /[\\/\x00-\x1f]/.test(item.name)) throw new Error('invalid attachment reference')
              if (verifyAttachment(old, item, actor) !== true) throw new Error('attachment unverified')
              const prior = seen.get(item.id)
              if (prior && stable(prior) !== stable(item)) throw new Error('attachment id conflict')
              if (!prior) { const saved = { id: item.id, sha256: item.sha256, mediaType: item.mediaType, size: item.size, name: item.name }; items.push(saved); seen.set(item.id, saved) }
            }
            if (items.length > 20) throw new Error('too many attachments')
            next.attachments = items; break
          }
          case 'detach': {
            keysOnly(value, ['ids'])
            if (!Array.isArray(value.ids) || !value.ids.length || value.ids.length > 20 || new Set(value.ids).size !== value.ids.length) throw new Error('invalid attachments')
            for (const id of value.ids) if (!validId(id) || !old.attachments.some(item => item.id === id)) throw new Error('unknown attachment')
            next.attachments = old.attachments.filter(item => !value.ids.includes(item.id)); if (value.ids.includes(next.coverImageId)) next.coverImageId = null; break
          }
          case 'remove-image': {
            keysOnly(value, ['imageId']); requireId(value.imageId, 'image id')
            if (!old.attachments.some(item => item.id === value.imageId)) throw new Error('unknown attachment')
            next.attachments = old.attachments.filter(item => item.id !== value.imageId); if (next.coverImageId === value.imageId) next.coverImageId = null; break
          }
          case 'share': {
            keysOnly(value, ['targetRoomId','fields']); requireId(value.targetRoomId, 'target room id')
            if (actor !== 'user' || !old.scope.startsWith('room:') || !Array.isArray(value.fields) || !value.fields.includes('status') || value.fields.length > 2 || new Set(value.fields).size !== value.fields.length || value.fields.some(field => !['status','title'].includes(field)) || verifyShare(old, value, actor) !== true) throw new Error('share not authorized')
            const shares = old.shares ?? []
            if (shares.length >= 100 || shares.some(share => !share.revoked && share.targetRoomId === value.targetRoomId)) throw new Error('share already exists or limit reached')
            const fields = [...value.fields].sort()
            const entry = { id:digest(['share', old.id, value.targetRoomId, old.revision]), taskId:old.id, targetRoomId:value.targetRoomId, revoked:false, grantedBy:'user', fields, ...(fields.includes('title') ? { titleSnapshot:old.title } : {}) }
            next.shares = [...shares, entry]; break
          }
          case 'unshare': {
            keysOnly(value, ['shareId']); requireId(value.shareId, 'share id')
            if (actor !== 'user') throw new Error('share not authorized')
            const shares = old.shares ?? [], found = shares.find(share => share.id === value.shareId && !share.revoked)
            if (!found) throw new Error('share unavailable')
            next.shares = shares.map(share => share.id === value.shareId ? { ...share, revoked:true } : share); break
          }
          default: throw new Error('unknown command')
        }
        if (reply) {
          const at = Date.now()
          if (type === 'progress') next.progress = { summary:reply.text, next:reply.next, actor, at }
          // Keep the latest workflow replies on the card without using the human comment quota.
          const comments = [...(old.comments ?? [])]
          if (comments.filter(item => item.workflowAction).length >= 50) {
            const oldestMilestone = comments.findIndex(item => item.workflowAction === 'progress')
            comments.splice(oldestMilestone >= 0 ? oldestMilestone : comments.findIndex(item => item.workflowAction), 1)
          }
          comments.push({ id:operationId, author:actor, at, workflowAction:type, ...reply })
          next.comments = comments
        }
        if(['edit','card-details','card-comment','card-comment-edit','card-comment-delete','move-item','move-goal-item','reorder','personal-progress','attach','remove-image','share','unshare','submit','cancel','close-held-delivery','restore','release-assign'].includes(type)) {
          const activity=Array.isArray(old.boardActivity)?old.boardActivity:[]
          next.boardActivity=[...activity,{id:operationId,actor,type,at:Date.now()}].slice(-50)
        }
        const parentBlockedBefore = !!(old.parentTaskId && getTask(old.parentTaskId)?.blocked)
        save(old, next)
        if (type === 'report') action(next, 'review', next.reviewer)
        if (type === 'revalidate' && old.acceptor !== undefined && next.status === 'waiting') next = ready(next)
        if (type === 'register' || type === 'schedule' || type === 'review' && value.result === 'rework' || type === 'unblock' || type === 'dependencies') next = ready(next)
        if (type === 'unblock' && next.status === 'reported') action(next, 'review', next.reviewer)
        if (type === 'review' && value.result === 'pass') for (const id of dependents(taskId)) { const task = getTask(id); if (task) ready(task) }
        syncParentForItemChange(next, { parentBlockedBefore })
        if (next.status === 'done' && next.releaseId) reconcileRelease(next.releaseId)
        if (type === 'invalidate') {
          db.prepare("UPDATE actions SET state='cancelled' WHERE task_id=? AND state='pending'").run(taskId)
          db.prepare("UPDATE actions SET state='uncertain',receipt=COALESCE(receipt,'evidence invalidated; outcome unknown') WHERE task_id=? AND state IN ('claimed','accepted')").run(taskId)
          const queue = [taskId], seen = new Set(queue)
          for (let cursor = 0; cursor < queue.length; cursor += 1) {
            for (const id of dependents(queue[cursor])) {
              if (seen.has(id)) continue
              seen.add(id); queue.push(id)
              const child = getTask(id)
              if (!child) continue
              db.prepare("UPDATE actions SET state='cancelled' WHERE task_id=? AND state='pending'").run(child.id)
              db.prepare("UPDATE actions SET state='uncertain',receipt=COALESCE(receipt,'dependency evidence invalidated; outcome unknown') WHERE task_id=? AND state IN ('claimed','accepted')").run(child.id)
              if (['proposed', 'waiting'].includes(child.status) || child.stale) continue
              const blocked = { reason: 'dependency evidence invalidated', condition: 'independent evidence revalidation', owner: child.reviewer }
              const changed = { ...child, revision: child.revision + 1, stale: true, blocked, ...(child.status === 'ready' ? { status: 'waiting' } : {}) }
              save(child, changed)
            }
          }
        }
        if (type === 'unshare') {
          const queue = db.prepare('SELECT task_id FROM task_dependencies WHERE dependency_id=? AND grant_id=? ORDER BY task_id').all(taskId, value.shareId).map(row => row.task_id), seen = new Set()
          for (let cursor = 0; cursor < queue.length; cursor += 1) {
            const id = queue[cursor]
            if (seen.has(id)) continue
            seen.add(id)
            const child = getTask(id)
            if (!child) continue
            queue.push(...dependents(id))
            const blocked = { reason:'dependency grant revoked', condition:'restore an authorized dependency and reconcile prior work', owner:child.reviewer }
            const changed = { ...child, revision:child.revision + 1, stale:true, blocked, ...(child.status === 'ready' ? { status:'waiting' } : {}) }
            db.prepare("UPDATE actions SET state='cancelled' WHERE task_id=? AND state='pending'").run(child.id)
            db.prepare("UPDATE actions SET state='uncertain',receipt=COALESCE(receipt,'dependency grant revoked; outcome unknown') WHERE task_id=? AND state IN ('claimed','accepted')").run(child.id)
            save(child, changed)
          }
        }
        if (type === 'revalidate') {
          next = ready(next)
          if (next.status === 'reported') action(next, 'review', next.reviewer)
          if (next.status === 'done') for (const id of dependents(taskId)) { const task = getTask(id); if (task) ready(task) }
        }
        return next
      })
    },
    claimAction({ actionId: id, actor, intent }) {
      requireId(id, 'action id'); requireId(actor, 'actor')
      stable(intent); keysOnly(intent, ['admissionId','messageId','targetBotId','targetSessionId','payload'])
      for (const key of ['admissionId','messageId','targetBotId','targetSessionId']) requireId(intent[key], key)
      if (!intent.payload || typeof intent.payload !== 'object' || Array.isArray(intent.payload) || intent.payload.id !== intent.messageId || intent.payload.role !== 'user' || !Array.isArray(intent.payload.content) || !intent.payload.source || typeof intent.payload.source.kind !== 'string' || !intent.payload.source.kind) throw new Error('invalid admission payload')
      const payload = stable(intent.payload), payloadHash = createHash('sha256').update(payload).digest('hex')
      return tx(() => {
        const row = db.prepare('SELECT * FROM actions WHERE id=?').get(id)
        if (!row) throw new Error('action unavailable')
        const task = getTask(row.task_id)
        if (authorize({ type: 'claim', actor, task, action: row }) !== true) throw new Error('not authorized')
        const existing = db.prepare('SELECT * FROM admission_intents WHERE action_id=?').get(id)
        if (existing) {
          if (existing.admission_id !== intent.admissionId || existing.message_id !== intent.messageId || existing.target_bot_id !== intent.targetBotId || existing.target_session_id !== intent.targetSessionId || existing.payload_hash !== payloadHash || existing.payload !== payload) throw new Error('admission intent conflict')
          return { ...row, targetId:row.actor, claimedNow:false }
        }
        if (row.state !== 'pending') throw new Error('action unavailable')
        if (!itemContextOpen(task) || task.actionRevision !== row.revision || task.blocked || task.stale || (row.kind === 'execute' && (task.status !== 'ready' || !dependenciesDone(task))) || (row.kind === 'review' && task.status !== 'reported')) throw new Error('action stale or blocked')
        if (intent.targetBotId !== row.actor || verifyAdmission(task, row, intent) !== true) throw new Error('admission intent unverified')
        db.prepare('INSERT INTO admission_intents(action_id,admission_id,message_id,target_bot_id,target_session_id,task_revision,action_revision,payload_hash,payload) VALUES(?,?,?,?,?,?,?,?,?)').run(id, intent.admissionId, intent.messageId, intent.targetBotId, intent.targetSessionId, task.revision, row.revision, payloadHash, payload)
        db.prepare("UPDATE actions SET state='claimed' WHERE id=? AND state='pending'").run(id)
        addHistory.run(`action:${id}:claimed`, actor, task.id, JSON.stringify(row), JSON.stringify({ ...row, state: 'claimed' }))
        return { ...row, targetId:row.actor, state:'claimed', claimedNow:true }
      })
    },
    markAction({ actionId: id, actor, expectedState, state, receipt }) {
      requireId(id, 'action id'); requireId(actor, 'actor')
      const transitions = { claimed: ['accepted', 'uncertain'], accepted: ['uncertain'] }
      if (!transitions[expectedState]?.includes(state)) throw new Error('invalid action transition')
      string(receipt, 'receipt')
      return tx(() => {
        const row = db.prepare('SELECT * FROM actions WHERE id=?').get(id)
        const intent = row && db.prepare('SELECT * FROM admission_intents WHERE action_id=?').get(id)
        if (!row || !intent || authorize({ type: 'receipt', actor, task: getTask(row.task_id), action: row }) !== true || verifyReceipt(row, state, receipt, intent) !== true) throw new Error('action receipt unverified')
        const changes = db.prepare('UPDATE actions SET state=?,receipt=? WHERE id=? AND state=?').run(state, receipt, id, expectedState).changes
        if (changes !== 1) throw new Error('action state conflict')
        addHistory.run(`action:${id}:${state}`, actor, row.task_id, JSON.stringify(row), JSON.stringify({ ...row, state, receipt }))
        return { id, state, receipt }
      })
    },
  }
}
