import { createElement as h } from 'react'
import { t } from './i18n.js'
import { SelectMenu, StatusAlert } from './ui/controls.js'
import { usePlaneSessionState } from './plane-session-state.js'

export { planeSettingsChanged, subscribePlaneProjects } from './plane-session-state.js'

export function PlaneSessionPicker({ sessionId, ...props }) {
  return sessionId ? h(SessionPicker, { key: sessionId, sessionId, ...props }) : null
}

function SessionPicker({ sessionId, readOnly, ...props }) {
  const state = usePlaneSessionState(sessionId, readOnly)
  return h(PlaneSessionPickerView, { state, readOnly, ...props })
}

export function PlaneSessionPickerView({ state, readOnly, label = t('Plane project'), openSettings }) {
  const { context, saving, error, choose } = state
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
