import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import { call } from './api.js'
import { noteClientError } from './diagnostics.js'
import { hostText, t } from './i18n.js'
import { subscribePlaneProjects } from './plane-session.js'
import { EmptyState, SearchInput, Segmented, SelectMenu, SettingRow, SettingSection, StatusAlert } from './ui/controls.js'
import { Dialog } from './ui/dialog.js'

const LOAD_TIMEOUT_MS = 15_000
const REFRESH_MS = 30_000
const LOCAL_SOURCE = Object.freeze({ kind: 'local' })
const PRIORITIES = [['none', 'None'], ['urgent', 'Urgent'], ['high', 'High'], ['medium', 'Medium'], ['low', 'Low']]
const RELEASE_STATES = [['backlog', 'Backlog'], ['planned', 'Planned'], ['in-progress', 'In progress'], ['paused', 'Paused'], ['completed', 'Completed'], ['cancelled', 'Cancelled']]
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
  const retry = useCallback(() => { setSnapshot(null); refresh() }, [refresh])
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
      if (current && (!controller.signal.aborted || error?.code === 'board/read-timeout')) setSnapshot({ roomId, error: hostText(error?.message) || t('Unable to load board') })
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
  return url ? h('a', { className: 'bt-soft bt-soft-sm', href: url, target: '_blank', rel: 'noopener noreferrer' }, t('Open in Plane')) : null
}

function TextField({ label, value, onChange, disabled, multiline = false, required = false }) {
  return h(SettingRow, { label, asLabel: true, stack: true }, h(multiline ? 'textarea' : 'input', {
    className: multiline ? 'bt-bs-input bt-bs-area' : 'bt-bs-input',
    value, disabled, required,
    onChange: event => onChange(event.target.value),
  }))
}

function TaskEditor({ item, states, tasks, busy, canWrite, save }) {
  const [initial] = useState(() => item)
  const [title, setTitle] = useState(item?.title ?? '')
  const [description, setDescription] = useState(item?.description ?? '')
  const [stateId, setState] = useState(item?.stateId ?? '')
  const [priority, setPriority] = useState(item?.priority ?? 'none')
  const [dependencies, setDependencies] = useState(item?.dependencies ?? [])
  const disabled = !canWrite || busy
  const submit = event => {
    event.preventDefault()
    if (disabled || title.trim() === '') return
    const previous = initial?.dependencies ?? []
    const changedDependencies = previous.length !== dependencies.length || dependencies.some(id => !previous.includes(id))
    const fields = { title: title.trim(), description, priority, ...(stateId ? { stateId } : {}), ...(changedDependencies ? { dependencies } : {}) }
    if (initial) void save({ type: 'task-update', taskId: initial.id, expectedRevision: initial.revision, ...fields })
    else void save({ type: 'task-create', ...fields })
  }
  return h('form', { onSubmit: submit },
    h(SettingSection, { title: initial ? t('Work item') : t('New work item'), action: initial ? h(PlaneLink, { href: initial.url }) : null },
      h(TextField, { label: t('Title'), value: title, onChange: setTitle, disabled, required: true }),
      h(TextField, { label: t('Description'), value: description, onChange: setDescription, disabled, multiline: true }),
      h(SettingRow, { label: t('Status') }, h(SelectMenu, { 'aria-label': t('Status'), value: stateId, disabled, onChange: setState,
        options: [...(!stateId ? [option('', t('Default'))] : []), ...states.map(state => option(state.id, state.name))] })),
      h(SettingRow, { label: t('Priority') }, h(SelectMenu, { 'aria-label': t('Priority'), value: priority, disabled, onChange: setPriority, options: choices(PRIORITIES) }))),
    h(SettingSection, { title: t('Dependencies') },
      h(WorkItemChecks, { tasks: tasks.filter(task => task.id !== initial?.id && (canWrite || dependencies.includes(task.id))), selected: dependencies, setSelected: setDependencies, disabled }),
      canWrite ? h(SettingRow, { label: null }, h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: disabled || title.trim() === '' }, t('Save'))) : null))
}

function WorkItemChecks({ tasks, selected, setSelected, disabled }) {
  return tasks.map(task => h(SettingRow, { key: task.id, label: task.title, hint: task.identifier, asLabel: true },
    h('input', {
      type: 'checkbox', disabled, checked: selected.includes(task.id),
      onChange: event => setSelected(event.target.checked ? [...selected, task.id] : selected.filter(id => id !== task.id)),
    })))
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
    h(SettingSection, { title: initial ? t('Release') : t('New release'), action: initial ? h(PlaneLink, { href: initial.url }) : null },
      h(TextField, { label: t('Name'), value: name, onChange: setName, disabled, required: true }),
      h(TextField, { label: t('Description'), value: description, onChange: setDescription, disabled, multiline: true }),
      initial ? h(SettingRow, { label: t('Status') }, h(SelectMenu, { 'aria-label': t('Status'), value: status, disabled, onChange: setStatus, options: choices(RELEASE_STATES) })) : null,
      canWrite && initial ? h(SettingRow, { label: null }, h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: disabled || name.trim() === '' }, t('Save'))) : null),
    h(SettingSection, { title: t('Work items') },
      h(WorkItemChecks, { tasks, selected, setSelected, disabled }),
      canWrite && initial ? h(SettingRow, { label: null }, h('button', {
        type: 'button', className: 'bt-send bt-soft-sm', disabled: disabled || add.length + remove.length === 0,
        onClick: () => void save({ type: 'release-members', releaseId: initial.id, expectedRevision: initial.revision, add, remove }),
      }, t('Save work items'))) : null,
      canWrite && !initial ? h(SettingRow, { label: null }, h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: disabled || name.trim() === '' }, t('Create release'))) : null))
}

function BoardRows({ rows, view, states, open }) {
  const stateNames = new Map(states.map(state => [state.id, state.name]))
  return rows.map(item => {
    const hint = view === 'tasks'
      ? [item.identifier, stateNames.get(item.stateId) ?? item.statusGroup, t(PRIORITIES.find(([key]) => key === item.priority)?.[1] ?? 'None')]
      : [releaseLabel(item.status), Array.isArray(item.taskIds) ? t('{count} work items', { count: item.taskIds.length }) : '']
    return h(SettingRow, { key: item.id, label: item.title ?? item.name, hint: hint.filter(Boolean).join(' · ') },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => open(item) }, t('Details')))
  })
}

export function PlaneBoardStatus({ title, close, error, retry }) {
  return h(Dialog, {
    title, label: title, ariaModal: false, autoFocus: false,
    closeOnBackdrop: false, maskClassName: 'bt-plane-board-status-mask', onClose: close,
  },
    h('div', { className: 'bt-plane-board-content' },
    h(StatusAlert, { error, notice: error ? '' : t('Loading…') }),
    error ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: retry }, t('Retry')) : null))
}

export function PlaneBoard({ scope, project, close, request = call, initialCardId, readOnly, sourceChanged }) {
  const [data, setData] = useState(null)
  const [view, setView] = useState('tasks')
  const [selected, setSelected] = useState(null)
  const [search, setSearch] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const reading = useRef(null)
  const readingDetail = useRef(null)
  const saving = useRef(false)
  const attempt = useRef(null)
  const active = useRef(false)
  const firstCard = useRef(initialCardId)
  const roomId = scope.id
  const openRecord = useCallback(async (type, id) => {
    readingDetail.current?.abort()
    const controller = new AbortController()
    readingDetail.current = controller
    setSelected({ type, loading: true })
    setError('')
    try {
      const item = await readBoard(request, 'plane-board-detail', {
        scope: { kind: 'room', id: roomId }, expectedProjectId: project.id, type, id,
      }, controller)
      if (!active.current || controller.signal.aborted) return
      const links = type === 'tasks' ? item?.dependencies : item?.taskIds
      if (item?.id !== id || typeof item.revision !== 'string' || !Array.isArray(links)) throw new Error(t('Invalid board response'))
      setSelected({ type, item })
    } catch (caught) {
      if (active.current && readingDetail.current === controller) {
        setSelected(null)
        setError(hostText(caught?.message) || t('Unable to load board'))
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
      setError('')
      const selectedItem = result.tasks.find(task => task.id === firstCard.current)
      if (selectedItem) void openRecord('tasks', selectedItem.id)
      firstCard.current = undefined
    } catch (caught) {
      if (active.current && reading.current === controller) setError(hostText(caught?.message) || t('Unable to load board'))
    } finally {
      if (reading.current === controller) { reading.current = null; if (active.current) setRefreshing(false) }
    }
  }, [request, roomId, project.id, sourceChanged, openRecord])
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
      clearInterval(timer)
      globalThis.window?.removeEventListener('focus', refresh)
    }
  }, [load])

  const canWrite = !readOnly && data?.readOnly !== true && typeof globalThis.crypto?.randomUUID === 'function'
  const save = async payload => {
    if (!canWrite || saving.current) return
    reading.current?.abort()
    reading.current = null
    setRefreshing(false)
    saving.current = true
    setBusy(true)
    setError('')
    const signature = JSON.stringify(payload)
    if (attempt.current?.signature !== signature) attempt.current = { signature, id: globalThis.crypto.randomUUID() }
    try {
      await request('plane-board-command', { scope, expectedProjectId: project.id, operationId: attempt.current.id, ...payload })
      attempt.current = null
      if (active.current) setSelected(null)
    } catch (caught) {
      if (active.current) setError(hostText(caught?.message) || t('The change could not be saved.'))
      return
    } finally {
      saving.current = false
      if (active.current) setBusy(false)
    }
    await load()
  }

  const title = `${t('Task board')} · ${project.name || project.identifier} · Plane`
  if (data === null) return h(PlaneBoardStatus, { title, close, error, retry: load })
  const allRows = view === 'tasks' ? data.tasks : data.releases
  const query = search.trim().toLowerCase()
  const rows = allRows.filter(item => [item.title, item.name, item.identifier].some(text => text?.toLowerCase().includes(query)))
  const newLabel = view === 'tasks' ? t('New work item') : t('New release')
  return h(Dialog, { title, label: title, size: 'lg', focusTrap: true, onClose: close },
    h('div', { className: 'bt-plane-board-content' },
    h(StatusAlert, { error }),
    selected ? h('div', null,
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: closeRecord }, t('Back')),
      selected.loading ? h(StatusAlert, { notice: t('Loading…') })
        : h(selected.type === 'tasks' ? TaskEditor : ReleaseEditor, { key: selected.item?.id ?? 'new', item: selected.item, tasks: data.tasks, states: data.states, busy, canWrite, save }))
      : h('div', null,
        h(SettingSection, null,
          h(SettingRow, { label: h(Segmented, { value: view, label: t('View') }, [['tasks', 'Work items'], ['releases', 'Releases']].map(([id, label]) =>
            h('button', { key: id, type: 'button', 'aria-pressed': view === id, onClick: () => { setView(id); setSearch('') } }, t(label)))) },
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: refreshing, onClick: () => void load() }, t('Refresh')),
          h(PlaneLink, { href: data.project.url ?? project.url })),
          h(SettingRow, { label: h(SearchInput, { value: search, onChange: setSearch }) }, canWrite ? h('button', { type: 'button', className: 'bt-send bt-soft-sm', onClick: () => setSelected({ type: view }) }, newLabel) : null)),
        h(SettingSection, null,
          rows.length === 0 ? h(EmptyState, null, t('No matching items.')) : h(BoardRows, { rows, view, states: data.states, open: item => void openRecord(view, item.id) })))))
}
