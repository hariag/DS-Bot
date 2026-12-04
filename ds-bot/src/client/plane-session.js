import { createElement as h, useEffect, useRef, useState } from 'react'
import { call } from './api.js'
import { t } from './i18n.js'
import { SelectMenu, StatusAlert } from './ui/controls.js'

const settingsListeners = new Set()

export function planeSettingsChanged() {
  for (const notify of settingsListeners) notify()
}

export function subscribePlaneProjects(notify) {
  settingsListeners.add(notify)
  return () => settingsListeners.delete(notify)
}

export function PlaneSessionPicker({ sessionId, readOnly, label, openSettings }) {
  if (!sessionId) return null
  return h(SessionPicker, { key: sessionId, sessionId, readOnly, label, openSettings })
}

function SessionPicker({ sessionId, readOnly, label = t('Plane project'), openSettings }) {
  const [context, setContext] = useState(undefined)
  const [revision, refresh] = useState(0)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const reading = useRef(null)
  const writing = useRef(false)
  useEffect(() => {
    const notify = () => {
      reading.current?.abort()
      refresh(value => value + 1)
    }
    return subscribePlaneProjects(notify)
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    reading.current = controller
    void call('plane-session-context', { sessionId }, controller.signal).then(
      result => { if (!controller.signal.aborted) setContext(result) },
      () => { if (!controller.signal.aborted) setContext(null) },
    )
    return () => controller.abort()
  }, [sessionId, revision])

  const choose = (projectId) => {
    if (writing.current || readOnly) return
    writing.current = true
    reading.current?.abort()
    setSaving(true)
    setError('')
    void call('plane-session-context', { sessionId, projectId: projectId || null }).then(
      result => { setContext(result); planeSettingsChanged() },
      () => setError(t('Could not change the Plane project. Try again.')),
    ).finally(() => { writing.current = false; setSaving(false) })
  }
  const projects = context?.projects ?? []
  const unavailable = context?.unavailable === true
  const settingsButton = typeof openSettings === 'function'
    ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => openSettings('plane') }, t('Open Plane settings'))
    : null
  if (projects.length === 0) {
    if (unavailable) return h('div', { className: 'bt-plane-session' },
      h(StatusAlert, { error, notice: t('Unavailable Plane project') }),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: Boolean(readOnly) || saving, onClick: () => choose(null) }, t('Clear Plane association')),
      settingsButton)
    if (context === undefined && settingsButton) return h(StatusAlert, { notice: t('Loading…') })
    return settingsButton
  }
  return h('div', { className: 'bt-plane-session' },
    h(SelectMenu, {
      'aria-label': label,
      title: label,
      value: unavailable ? null : (context.projectId ?? ''),
      placeholder: unavailable ? t('Unavailable Plane project') : '',
      onChange: choose,
      disabled: Boolean(readOnly) || saving,
      variant: 'compact',
      minMenuWidth: 225,
      options: [
        { value: '', label: t('No Plane project') },
        ...projects.map(project => ({ value: project.id, label: [project.identifier, project.name].filter(Boolean).join(' · ') })),
      ],
    }),
    h(StatusAlert, { error }))
}
