import { createElement as h, Fragment, useCallback, useEffect, useId, useRef, useState } from 'react'
import { call } from './api.js'
import { noteClientError } from './diagnostics.js'
import { hostText, t } from './i18n.js'
import { GlobeIcon, RefreshIcon, SpinnerIcon } from './icons.js'
import { PlaneWorkItems, workItemMetadata } from './plane-board-layouts.js'
import { subscribePlaneProjects } from './plane-session-state.js'
import { Choice, EmptyState, SearchInput, SelectMenu, SettingRow, SettingSection, StatusAlert } from './ui/controls.js'
import { Dialog } from './ui/dialog.js'

const LOAD_TIMEOUT_MS = 15_000
const REFRESH_MS = 30_000
const LOCAL_SOURCE = Object.freeze({ kind: 'local' })
const PRIORITIES = [['none', 'None'], ['urgent', 'Urgent'], ['high', 'High'], ['medium', 'Medium'], ['low', 'Low']]
const RELEASE_STATES = [['backlog', 'Backlog'], ['planned', 'Planned'], ['in-progress', 'In progress'], ['paused', 'Paused'], ['completed', 'Completed'], ['cancelled', 'Cancelled']]
const VIEWS = [['tasks', 'Work items'], ['cycles', 'Cycles'], ['releases', 'Releases']]
const LAYOUTS = [['list', 'List'], ['board', 'Board'], ['calendar', 'Calendar'], ['table', 'Table'], ['timeline', 'Timeline']]
const NEW_LABELS = { tasks: 'New work item', cycles: 'New cycle', releases: 'New release' }
const EDITORS = { tasks: TaskEditor, cycles: CycleEditor, releases: ReleaseEditor }
const option = (value, label) => ({ value, label })
const choices = pairs => pairs.map(([key, label]) => option(key, t(label)))
const releaseLabel = status => t(RELEASE_STATES.find(([key]) => key === status)?.[1] ?? 'Unknown')

async function readBoard(request, endpoint, payload, controller) {
  const { signal } = controller
  signal.throwIfAborted()
  let timer
  let cancel
  const cancelled = new Promise((_, reject) => {
    cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
  })
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      noteClientError(endpoint, Object.assign(new Error('Board read timed out.'), { code: 'board/read-timeout' }))
      reject(Object.assign(new Error(t('Board unavailable')), { code: 'board/read-timeout' }))
      controller.abort()
    }, LOAD_TIMEOUT_MS)
  })
  try { return await Promise.race([request(endpoint, payload, signal), timeout, cancelled]) }
  finally { clearTimeout(timer); signal.removeEventListener('abort', cancel) }
}

export function usePlaneBoardSource(scope, request = call) {
  const roomId = scope?.kind === 'room' ? scope.id : undefined
  const [snapshot, setSnapshot] = useState(null)
  const [generation, setGeneration] = useState(0)
  const controllerRef = useRef(null)
  const refresh = useCallback(() => {
    controllerRef.current?.abort()
    setGeneration(value => value + 1)
  }, [])
  const retry = useCallback(() => {
    setSnapshot(null)
    refresh()
  }, [refresh])
  useEffect(() => roomId === undefined ? undefined : subscribePlaneProjects(refresh), [roomId, refresh])
  useEffect(() => {
    if (roomId === undefined) return undefined
    const controller = new AbortController()
    controllerRef.current = controller
    let current = true
    void readBoard(request, 'plane-board-source', { scope: { kind: 'room', id: roomId } }, controller).then(result => {
      if (!current || controller.signal.aborted) return
      if (result?.kind !== 'local' && result?.kind !== 'plane') throw new Error(t('Invalid board response'))
      if (result.kind === 'plane' && typeof result.project?.id !== 'string') throw new Error(t('Invalid board response'))
      setSnapshot({ roomId, source: result })
    }).catch(error => {
      if (current && (!controller.signal.aborted || error?.code === 'board/read-timeout')) {
        setSnapshot({ roomId, error: hostText(error?.message) || t('Unable to load board') })
      }
    })
    return () => { current = false; controller.abort() }
  }, [roomId, request, generation])
  if (roomId === undefined) return { source: LOCAL_SOURCE }
  return { ...(snapshot?.roomId === roomId ? snapshot : {}), retry }
}

function planeLink(href) {
  try {
    const url = new URL(href)
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : undefined
  } catch { return undefined }
}

function PlaneLink({ href }) {
  const url = planeLink(href)
  return url ? h('a', { className: 'bt-plane-board-link', href: url, target: '_blank', rel: 'noopener noreferrer' },
    h(GlobeIcon), t('Open in Plane')) : null
}

function TextField({ label, value, onChange, disabled, multiline = false, required = false, type = 'text', min, error }) {
  const id = useId()
  return h(Fragment, null,
    h(SettingRow, { label, asLabel: true, stack: true, className: 'bt-plane-board-field' }, h(multiline ? 'textarea' : 'input', {
      className: multiline ? 'bt-input bt-plane-board-input bt-plane-board-area' : 'bt-input bt-plane-board-input',
      ...(!multiline ? { type, min } : {}),
      value, disabled, required,
      'aria-invalid': error ? true : undefined,
      'aria-describedby': error ? id : undefined,
      onChange: event => onChange(event.target.value),
    })),
    error ? h('div', { id, className: 'bt-plane-board-field-error' }, h(StatusAlert, { error })) : null)
}

function TaskEditor({ item, states, tasks, busy, canWrite, reviewRequired, save }) {
  const [initial] = useState(() => item)
  const [title, setTitle] = useState(item?.title ?? '')
  const [description, setDescription] = useState(item?.description ?? '')
  const [stateId, setState] = useState(item?.stateId ?? '')
  const [priority, setPriority] = useState(item?.priority ?? 'none')
  const [startDate, setStartDate] = useState(item?.startDate ?? '')
  const [targetDate, setTargetDate] = useState(item?.targetDate ?? '')
  const [dependencies, setDependencies] = useState(item?.dependencies ?? [])
  const disabled = !canWrite || busy
  const dateInvalid = Boolean(startDate && targetDate && targetDate < startDate)
  const submit = event => {
    event.preventDefault()
    if (disabled || reviewRequired || dateInvalid || title.trim() === '') return
    const previous = initial?.dependencies ?? []
    const changedDependencies = previous.length !== dependencies.length || dependencies.some(id => !previous.includes(id))
    const fields = {
      title: title.trim(), description, priority,
      ...(stateId ? { stateId } : {}),
      ...(changedDependencies ? { dependencies } : {}),
      ...(startDate !== (initial?.startDate ?? '') ? { startDate: startDate || null } : {}),
      ...(targetDate !== (initial?.targetDate ?? '') ? { targetDate: targetDate || null } : {}),
    }
    if (initial) void save({ type: 'task-update', taskId: initial.id, expectedRevision: initial.revision, ...fields })
    else void save({ type: 'task-create', ...fields })
  }
  return h('form', { onSubmit: submit },
    h(SettingSection, { title: initial ? t('Work item') : t('New work item') },
      h(TextField, { label: t('Title'), value: title, onChange: setTitle, disabled, required: true }),
      h(TextField, { label: t('Description'), value: description, onChange: setDescription, disabled, multiline: true }),
      h(SettingRow, { label: t('Status') }, h(SelectMenu, { 'aria-label': t('Status'), value: stateId, disabled, onChange: setState, menuClassName: 'bt-plane-board-menu',
        options: [...(!stateId ? [option('', t('Default'))] : []), ...states.map(state => option(state.id, state.name))] })),
      h(SettingRow, { label: t('Priority') }, h(SelectMenu, { 'aria-label': t('Priority'), value: priority, disabled, onChange: setPriority,
        options: choices(PRIORITIES), menuClassName: 'bt-plane-board-menu' })),
      h(TextField, { label: t('Start date'), type: 'date', value: startDate, onChange: setStartDate, disabled }),
      h(TextField, { label: t('Target date'), type: 'date', value: targetDate, onChange: setTargetDate, disabled, min: startDate || undefined,
        error: dateInvalid ? t('End date must be on or after the start date.') : undefined })),
    h(SettingSection, { title: t('Dependencies') },
      h(WorkItemChecks, { tasks: tasks.filter(task => task.id !== initial?.id && (canWrite || dependencies.includes(task.id))), states, selected: dependencies, setSelected: setDependencies, disabled }),
      canWrite ? h(SettingRow, { label: null }, h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: disabled || reviewRequired || dateInvalid || title.trim() === '' }, t('Save'))) : null))
}

function WorkItemChecks({ tasks, states, selected, setSelected, disabled }) {
  const byId = states ? new Map(states.map(state => [state.id, state])) : null
  return tasks.map(task => {
    const hint = byId ? workItemMetadata(task, byId) : task.identifier
    return h(SettingRow, { key: task.id, label: task.title, hint, asLabel: true },
      h('input', {
        type: 'checkbox', className: 'bt-plane-board-check', disabled, checked: selected.includes(task.id),
        onChange: event => setSelected(event.target.checked ? [...selected, task.id] : selected.filter(id => id !== task.id)),
      }))
  })
}

function ReleaseEditor({ item, tasks, busy, canWrite, save }) {
  const [initial] = useState(() => item)
  const [name, setName] = useState(item?.name ?? '')
  const [description, setDescription] = useState(item?.description ?? '')
  const [status, setStatus] = useState(item?.status ?? 'backlog')
  const [selected, setSelected] = useState(item?.taskIds ?? [])
  const disabled = !canWrite || busy
  const submit = event => {
    event.preventDefault()
    if (disabled || name.trim() === '') return
    if (initial) void save({ type: 'release-update', releaseId: initial.id, expectedRevision: initial.revision, name: name.trim(), description, status })
    else void save({ type: 'release-create', name: name.trim(), description, taskIds: selected })
  }
  const existing = initial?.taskIds ?? []
  const add = selected.filter(id => !existing.includes(id))
  const remove = existing.filter(id => !selected.includes(id))
  return h('form', { onSubmit: submit },
    h(SettingSection, { title: initial ? t('Release') : t('New release') },
      h(TextField, { label: t('Name'), value: name, onChange: setName, disabled, required: true }),
      h(TextField, { label: t('Description'), value: description, onChange: setDescription, disabled, multiline: true }),
      initial ? h(SettingRow, { label: t('Status') }, h(SelectMenu, { 'aria-label': t('Status'), value: status, disabled, onChange: setStatus,
        options: choices(RELEASE_STATES), menuClassName: 'bt-plane-board-menu' })) : null,
      canWrite && initial ? h(SettingRow, { label: null }, h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: disabled || name.trim() === '' }, t('Save'))) : null),
    h(SettingSection, { title: t('Work items') },
      h(WorkItemChecks, { tasks, selected, setSelected, disabled }),
      canWrite && initial ? h(SettingRow, { label: null }, h('button', {
        type: 'button', className: 'bt-send bt-soft-sm', disabled: disabled || add.length + remove.length === 0,
        onClick: () => void save({ type: 'release-members', releaseId: initial.id, expectedRevision: initial.revision, add, remove }),
      }, t('Save work items'))) : null,
      canWrite && !initial ? h(SettingRow, { label: null }, h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: disabled || name.trim() === '' }, t('Create release'))) : null))
}

function CycleEditor({ item, tasks, busy, canWrite, save }) {
  const [name, setName] = useState(item?.name ?? '')
  const [description, setDescription] = useState(item?.description ?? '')
  const [startDate, setStartDate] = useState(item?.startDate ?? '')
  const [endDate, setEndDate] = useState(item?.endDate ?? '')
  const [selected, setSelected] = useState(item?.taskIds ?? [])
  const disabled = !canWrite || busy
  const paired = Boolean(startDate) === Boolean(endDate)
  const dateInvalid = !paired || endDate < startDate
  const existing = item?.taskIds ?? []
  const add = selected.filter(id => !existing.includes(id))
  const remove = existing.filter(id => !selected.includes(id))
  const submit = event => {
    event.preventDefault()
    if (disabled || dateInvalid || name.trim() === '') return
    const fields = { name: name.trim(), description }
    if (startDate !== (item?.startDate ?? '') || endDate !== (item?.endDate ?? '')) {
      Object.assign(fields, { startDate: startDate || null, endDate: endDate || null })
    }
    if (item) void save({ type: 'cycle-update', cycleId: item.id, expectedRevision: item.revision, ...fields })
    else void save({ type: 'cycle-create', ...fields })
  }
  return h('div', null,
    h('form', { onSubmit: submit },
      h(SettingSection, { title: item ? t('Cycle') : t('New cycle') },
        h(TextField, { label: t('Name'), value: name, onChange: setName, disabled, required: true }),
        h(TextField, { label: t('Description'), value: description, onChange: setDescription, disabled, multiline: true }),
        h(TextField, { label: t('Start date'), type: 'date', value: startDate, onChange: setStartDate, disabled }),
        h(TextField, { label: t('End date'), type: 'date', value: endDate, onChange: setEndDate, disabled, min: startDate || undefined,
          error: !paired ? t('Set both dates or leave both empty.') : dateInvalid ? t('End date must be on or after the start date.') : undefined }),
        canWrite ? h(SettingRow, { label: null }, h('button', {
          type: 'submit', className: 'bt-send bt-soft-sm', disabled: disabled || dateInvalid || name.trim() === '',
        }, t(item ? 'Save' : 'Create cycle'))) : null)),
    item ? h(SettingSection, { title: t('Work items') },
      canWrite ? h(SettingRow, { label: t('A work item can belong to one cycle at a time.') }) : null,
      h(WorkItemChecks, { tasks: tasks.filter(task => canWrite || selected.includes(task.id)), selected, setSelected, disabled }),
      canWrite ? h(SettingRow, { label: null }, h('button', {
        type: 'button', className: 'bt-send bt-soft-sm', disabled: disabled || add.length + remove.length === 0,
        onClick: () => void save({ type: 'cycle-members', cycleId: item.id, expectedRevision: item.revision, add, remove }),
      }, t('Save work items'))) : null) : null)
}

function BoardRows({ rows, view, open }) {
  return rows.map(item => {
    const dates = [item.startDate, item.endDate].filter(Boolean).join(' – ')
    const progress = Number.isInteger(item.completedItems) && Number.isInteger(item.totalItems)
      ? t('{completed} of {total} completed', { completed: item.completedItems, total: item.totalItems })
      : ''
    const hint = view === 'cycles'
      ? [dates || t('Unscheduled'), progress]
      : [releaseLabel(item.status), Array.isArray(item.taskIds) ? t('{count} work items', { count: item.taskIds.length }) : '']
    return h(SettingRow, { key: item.id, label: item.name, hint: hint.filter(Boolean).join(' · ') },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', 'aria-label': `${t('Details')} · ${item.name}`, onClick: () => open(item) }, t('Details')))
  })
}

function BoardLoadState({ error, retry, list = false }) {
  if (error) return h('div', { className: 'bt-plane-board-load' },
    h(StatusAlert, { error }),
    retry ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: retry }, t('Retry')) : null)
  return h('div', { className: list ? 'bt-plane-board-skeleton' : 'bt-plane-board-load', role: 'status' },
    h('span', { className: 'bt-sr' }, t('Loading…')),
    list ? h('div', { className: 'bt-plane-board-skeleton-rows', 'aria-hidden': true }, h('span'), h('span'), h('span'), h('span'))
      : h('span', { className: 'bt-plane-board-loading', 'aria-hidden': true }, h(SpinnerIcon)))
}

function BoardRefresh({ pending, run }) {
  return h('button', {
    type: 'button', className: 'bt-soft bt-soft-sm bt-plane-board-refresh',
    'aria-disabled': pending || undefined, 'aria-busy': pending || undefined,
    onClick: () => { if (!pending) void run() },
  }, h(RefreshIcon), t('Refresh'))
}

export function PlaneBoardFrame({ title, close, compact = false, children }) {
  return h(Dialog, {
    title, label: title, portal: true, focusTrap: true, onClose: close,
    variant: 'modal', scrim: 'dim',
    className: compact ? 'bt-plane-board-dialog bt-plane-board-picker' : 'bt-plane-board-dialog',
  }, children)
}

export function PlaneBoardStatus({ error, retry, notice, onConfigure, configureLabel }) {
  return h('div', { className: 'bt-plane-board-content bt-plane-board-initial' },
    notice && !error ? h(EmptyState, null, notice) : h(BoardLoadState, { error, retry }),
    onConfigure ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onConfigure }, configureLabel) : null)
}

export function PlaneBoard({ scope, project, request = call, initialCardId, readOnly, sourceChanged }) {
  const [data, setData] = useState(null)
  const [view, setView] = useState('tasks')
  const [layout, setLayout] = useState('list')
  const [cycles, setCycles] = useState({ items: null, error: '', pending: false })
  const [selected, setSelected] = useState(null)
  const [search, setSearch] = useState('')
  const [error, setError] = useState('')
  const [readError, setReadError] = useState('')
  const [busy, setBusy] = useState(false)
  const [reviewRequired, setReviewRequired] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const content = useRef(null)
  const listing = useRef(null)
  const backButton = useRef(null)
  const previousList = useRef(null)
  const wasDetailOpen = useRef(false)
  const reading = useRef(null)
  const readingDetail = useRef(null)
  const readingCycles = useRef(null)
  const saving = useRef(false)
  const attempt = useRef(null)
  const active = useRef(false)
  const firstCard = useRef(initialCardId)
  const roomId = scope.id
  const detailOpen = selected !== null
  useEffect(() => {
    if (detailOpen) {
      if (content.current) content.current.scrollTop = 0
      backButton.current?.focus({ preventScroll: true })
    } else if (wasDetailOpen.current) {
      const saved = previousList.current
      if (saved && content.current) content.current.scrollTop = saved.scrollTop
      const trigger = saved?.trigger?.isConnected ? saved.trigger : listing.current
      trigger?.focus({ preventScroll: true })
      previousList.current = null
    }
    wasDetailOpen.current = detailOpen
  }, [detailOpen])

  const rememberList = () => {
    const focused = globalThis.document?.activeElement
    previousList.current = { trigger: listing.current?.contains(focused) ? focused : null, scrollTop: content.current?.scrollTop ?? 0 }
  }
  const openRecord = useCallback(async (type, id, { preserveDraft = false } = {}) => {
    readingDetail.current?.abort()
    const controller = new AbortController()
    readingDetail.current = controller
    if (!preserveDraft) {
      setSelected({ type, id, loading: true })
      setReviewRequired(false)
      setError('')
    }
    try {
      const item = await readBoard(request, 'plane-board-detail', {
        scope: { kind: 'room', id: roomId }, expectedProjectId: project.id, type, id,
      }, controller)
      if (!active.current || controller.signal.aborted) return
      const links = type === 'tasks' ? item?.dependencies : item?.taskIds
      if (item?.id !== id || typeof item.revision !== 'string' || !Array.isArray(links)) throw new Error(t('Invalid board response'))
      if (preserveDraft) {
        setSelected(current => current?.type === type && current.id === id ? { type, id, item } : current)
      } else setSelected({ type, id, item })
    } catch (caught) {
      if (!preserveDraft && active.current && readingDetail.current === controller) {
        setSelected({ type, id, error: hostText(caught?.message) || t('Unable to load board') })
      }
    } finally {
      if (readingDetail.current === controller) readingDetail.current = null
    }
  }, [request, roomId, project.id])
  const closeRecord = () => {
    const detail = readingDetail.current
    readingDetail.current = null
    detail?.abort()
    setSelected(null)
    setReviewRequired(false)
    setError('')
  }
  const load = useCallback(async () => {
    if (reading.current || saving.current || !active.current) return
    const controller = new AbortController()
    reading.current = controller
    setRefreshing(true)
    try {
      const result = await readBoard(request, 'plane-board-view', { scope: { kind: 'room', id: roomId }, summary: true }, controller)
      if (!active.current || controller.signal.aborted) return
      if (result?.project?.id && result.project.id !== project.id) { sourceChanged?.(); return }
      if (!result?.project?.id || !Array.isArray(result.tasks) || !Array.isArray(result.releases) || !Array.isArray(result.states)) {
        throw new Error(t('Invalid board response'))
      }
      setData(result)
      setReadError('')
      const selectedItem = result.tasks.find(task => task.id === firstCard.current)
      if (selectedItem) void openRecord('tasks', selectedItem.id)
      firstCard.current = undefined
    } catch (caught) {
      if (active.current && reading.current === controller) setReadError(hostText(caught?.message) || t('Unable to load board'))
    } finally {
      if (reading.current === controller) { reading.current = null; if (active.current) setRefreshing(false) }
    }
  }, [request, roomId, project.id, sourceChanged, openRecord])
  const loadCycles = useCallback(async () => {
    if (readingCycles.current || saving.current || !active.current) return
    const controller = new AbortController()
    readingCycles.current = controller
    setCycles(previous => ({ ...previous, pending: true }))
    try {
      const result = await readBoard(request, 'plane-board-cycles', {
        scope: { kind: 'room', id: roomId }, expectedProjectId: project.id,
      }, controller)
      if (!active.current || controller.signal.aborted) return
      if (!Array.isArray(result?.cycles)) throw new Error(t('Invalid board response'))
      setCycles({ items: result.cycles, error: '', pending: false })
    } catch (caught) {
      if (active.current && readingCycles.current === controller) {
        setCycles(previous => ({ ...previous, error: hostText(caught?.message) || t('Unable to load board'), pending: false }))
      }
    } finally {
      if (readingCycles.current === controller) readingCycles.current = null
    }
  }, [request, roomId, project.id])
  useEffect(() => {
    active.current = true
    void load()
    const refresh = () => { if (!globalThis.document?.hidden) void load() }
    const timer = setInterval(refresh, REFRESH_MS)
    globalThis.window?.addEventListener('focus', refresh)
    return () => {
      active.current = false
      reading.current?.abort()
      reading.current = null
      readingDetail.current?.abort()
      readingDetail.current = null
      readingCycles.current?.abort()
      readingCycles.current = null
      clearInterval(timer)
      globalThis.window?.removeEventListener('focus', refresh)
    }
  }, [load])
  useEffect(() => {
    if (view !== 'cycles') return undefined
    void loadCycles()
    const refresh = () => { if (!globalThis.document?.hidden) void loadCycles() }
    const timer = setInterval(refresh, REFRESH_MS)
    globalThis.window?.addEventListener('focus', refresh)
    return () => {
      clearInterval(timer)
      globalThis.window?.removeEventListener('focus', refresh)
    }
  }, [view, loadCycles])

  const canWrite = !readOnly && data?.readOnly !== true && typeof globalThis.crypto?.randomUUID === 'function'
  const save = async payload => {
    if (!canWrite || reviewRequired || saving.current) return
    const cycleChange = payload.type.startsWith('cycle-')
    reading.current?.abort()
    reading.current = null
    setRefreshing(false)
    if (cycleChange && readingCycles.current) {
      readingCycles.current.abort()
      readingCycles.current = null
      setCycles(previous => ({ ...previous, pending: false }))
    }
    saving.current = true
    setBusy(true)
    setError('')
    const signature = JSON.stringify(payload)
    if (attempt.current?.signature !== signature) attempt.current = { signature, id: globalThis.crypto.randomUUID() }
    let recoverTask = false
    try {
      const result = await request('plane-board-command', { scope, expectedProjectId: project.id, operationId: attempt.current.id, ...payload })
      attempt.current = null
      if (active.current) {
        if (cycleChange && typeof result?.id === 'string' && typeof result.revision === 'string' && Array.isArray(result.taskIds)) {
          setSelected({ type: 'cycles', id: result.id, item: result })
        } else setSelected(null)
      }
    } catch (caught) {
      if (active.current) setError(hostText(caught?.message) || t('The change could not be saved.'))
      recoverTask = active.current && payload.type.startsWith('task-')
        && ['partial-write', 'readback-failed'].includes(caught?.details?.planeCode)
      if (!recoverTask) return
      setReviewRequired(true)
    } finally {
      saving.current = false
      if (active.current) setBusy(false)
    }
    if (recoverTask) {
      // Refresh the server snapshot without replacing the unsaved editor fields.
      await Promise.all([load(), payload.taskId ? openRecord('tasks', payload.taskId, { preserveDraft: true }) : undefined])
      return
    }
    if (cycleChange) await Promise.all([load(), loadCycles()])
    else await load()
  }

  const loaded = data !== null
  const cycleList = view === 'cycles'
  const allRows = cycleList ? cycles.items ?? [] : data?.[view] ?? []
  const query = search.trim().toLowerCase()
  const rows = allRows.filter(item => [item.title, item.name, item.identifier].some(text => text?.toLowerCase().includes(query)))
  const listError = cycleList ? cycles.items && cycles.error : readError
  const Editor = selected ? EDITORS[selected.type] : null
  const openFromList = item => { rememberList(); void openRecord(view, item.id) }
  const switchView = id => {
    setView(id)
    setSearch('')
    if (content.current) content.current.scrollTop = 0
  }
  const switchLayout = id => {
    setLayout(id)
    if (content.current) content.current.scrollTop = 0
  }
  const createRecord = () => { rememberList(); setSelected({ type: view }); setReviewRequired(false); setError('') }
  return h('div', { className: 'bt-plane-board-content', ref: content, 'data-initial': !loaded ? '' : undefined },
    !loaded ? h(BoardLoadState, { error: refreshing ? '' : readError, retry: load, list: true }) : null,
    loaded ? h('div', { className: 'bt-plane-board-list', ref: listing, tabIndex: -1, hidden: detailOpen },
      h('div', { className: 'bt-plane-board-controls' },
        h('div', { className: 'bt-plane-board-toolbar' },
          h(Choice, { value: view, label: t('View'), options: VIEWS, pick: switchView, className: 'bt-plane-board-views' }),
          h('div', { className: 'bt-plane-board-actions' },
            !cycleList || cycles.items ? h(BoardRefresh, { pending: cycleList ? cycles.pending : refreshing, run: cycleList ? loadCycles : load }) : null,
            h(PlaneLink, { href: data.project.url ?? project.url }))),
        h('div', { className: 'bt-plane-board-toolbar' },
          view === 'tasks' ? h(SelectMenu, { value: layout, label: t('Layout'), options: choices(LAYOUTS), onChange: switchLayout,
            className: 'bt-plane-board-layout-select', menuClassName: 'bt-plane-board-menu' }) : null,
          h(SearchInput, { value: search, onChange: setSearch, className: 'bt-plane-board-search' }),
          canWrite ? h('button', { type: 'button', className: 'bt-send bt-soft-sm', onClick: createRecord }, t(NEW_LABELS[view])) : null),
        listError ? h(StatusAlert, { error: listError, className: 'bt-plane-board-feedback' }) : null),
      view === 'tasks'
        ? h(PlaneWorkItems, { layout, items: rows, states: data.states, onOpen: openFromList })
        : cycleList && !cycles.items ? h(BoardLoadState, { error: cycles.pending ? '' : cycles.error, retry: loadCycles, list: true })
        : h(SettingSection, null, rows.length > 0
          ? h(BoardRows, { rows, view, open: openFromList })
          : h(EmptyState, null, t(cycleList && !query ? 'No cycles yet.' : 'No matching items.')))) : null,
    selected ? h('div', { className: 'bt-plane-board-detail', 'aria-busy': busy || undefined },
      h('div', { className: 'bt-plane-board-detail-nav' },
        h('button', { ref: backButton, type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: closeRecord }, t('Back')),
        h(PlaneLink, { href: selected.item?.url })),
      error ? h(StatusAlert, { error, className: 'bt-plane-board-feedback' }) : null,
      selected.loading || selected.error ? h(BoardLoadState, { error: selected.error, retry: () => void openRecord(selected.type, selected.id) })
        : h(Editor, { key: `${selected.type}:${selected.item?.id ?? 'new'}`, item: selected.item, tasks: data.tasks, states: data.states, busy, canWrite, reviewRequired, save })) : null)
}
