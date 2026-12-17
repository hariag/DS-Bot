import { createElement as h, useEffect, useRef, useState } from 'react'
import { call } from './api.js'
import { t } from './i18n.js'
import { planeSettingsChanged } from './plane-session-state.js'
import { SettingRow, SettingSection, StatusAlert, SwitchRow } from './ui/controls.js'

const DISCOVERY_DELAY_MS = 400
const SLUG = /^[a-z0-9][a-z0-9_-]{0,127}$/iu

export function planeAddress(input, explicitWorkspace = '') {
  try {
    const url = new URL(input.trim())
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null
    const path = url.pathname.replace(/\/+$/u, '')
    const parts = path.split('/').filter(Boolean)
    const apiRoute = parts.findIndex((part, index) => part === 'api' && /^v[12]$/u.test(parts[index + 1]) && parts[index + 2] === 'workspaces')
    const fromUrl = (apiRoute < 0 ? parts[0] : parts[apiRoute + 3]) ?? ''
    const serverPath = apiRoute >= 0 ? parts.slice(0, apiRoute).map(part => `/${part}`).join('')
      : explicitWorkspace && explicitWorkspace !== fromUrl ? path : ''
    return {
      url: `${url.origin}${path}`,
      server: url.origin === 'https://app.plane.so' ? 'https://api.plane.so' : `${url.origin}${serverPath}`,
      workspace: explicitWorkspace || fromUrl,
      fromUrl,
    }
  } catch {
    return null
  }
}

const draftFor = settings => ({
  baseUrl: settings.baseUrl ?? '',
  workspace: settings.workspace ?? '',
  apiKey: '',
  enabled: settings.enabled !== false,
  projectIds: (settings.boundProjects ?? []).map(project => project.id),
})

export function PlaneSettingsPage({ readOnly }) {
  const [settings, setSettings] = useState(null)
  const [draft, setDraft] = useState(null)
  const [discovery, setDiscovery] = useState(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [loadRevision, reload] = useState(0)
  const [revision, refresh] = useState(0)
  const [saving, setSaving] = useState(false)
  const current = useRef(0)
  const connection = planeAddress(draft?.baseUrl ?? '', draft?.workspace.trim())
  const baseUrl = connection?.url ?? ''
  const fromUrl = connection?.fromUrl ?? ''
  const urlWorkspace = SLUG.test(fromUrl) ? fromUrl : ''
  const workspace = connection?.workspace ?? ''
  const apiKey = draft?.apiKey.trim() ?? ''
  const saved = planeAddress(settings?.baseUrl ?? '', settings?.workspace)
  const sameServer = connection !== null && connection.server === saved?.server
  const sameConnection = sameServer && workspace === saved.workspace
  const hasCredential = apiKey !== '' || (sameServer && settings?.hasApiKey === true)
  const canDiscover = baseUrl !== '' && SLUG.test(workspace) && hasCredential

  useEffect(() => {
    const controller = new AbortController()
    setError('')
    void call('plane-settings', {}, controller.signal).then(result => {
      if (controller.signal.aborted) return
      setSettings(result)
      setDraft(draftFor(result))
    }, () => { if (!controller.signal.aborted) setError(t('Could not load Plane settings.')) })
    return () => controller.abort()
  }, [loadRevision])

  useEffect(() => {
    if (!canDiscover) return undefined
    const controller = new AbortController()
    const request = current.current
    const timer = setTimeout(() => {
      const payload = { baseUrl, workspace, ...(apiKey ? { apiKey } : {}) }
      void call('plane-projects', payload, controller.signal).then(
        result => {
          if (request === current.current && !controller.signal.aborted) setDiscovery({ projects: result.projects ?? [] })
        },
        () => {
          if (request === current.current && !controller.signal.aborted) setDiscovery({ error: true })
        },
      )
    }, DISCOVERY_DELAY_MS)
    return () => { clearTimeout(timer); controller.abort() }
  }, [baseUrl, workspace, apiKey, canDiscover, revision])

  const refreshProjects = () => {
    current.current += 1
    setDiscovery(null)
    refresh(value => value + 1)
  }
  const change = (field, value) => {
    setDraft(previous => {
      const nextAddress = field === 'baseUrl' ? planeAddress(value) : null
      const replacedWorkspace = nextAddress?.fromUrl && nextAddress.url !== planeAddress(previous.baseUrl)?.url
      return { ...previous, ...(replacedWorkspace ? { workspace: '' } : {}), [field]: value }
    })
    setNotice('')
    setError('')
    if (field === 'baseUrl' || field === 'workspace' || field === 'apiKey') refreshProjects()
  }

  if (draft === null) return h(SettingSection, null,
    h(SettingRow, { label: error ? h(StatusAlert, { error }) : t('Loading…') },
      error ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => reload(value => value + 1) }, t('Retry')) : null))

  const disabled = Boolean(readOnly) || saving
  const discovered = discovery?.projects
  const bound = sameConnection ? settings.boundProjects ?? [] : []
  const projects = [...new Map([...bound, ...(discovered ?? [])].map(project => [project.id, project])).values()]
  const disableOffline = !draft.enabled && !apiKey && sameConnection && draft.projectIds.every(id => bound.some(project => project.id === id))
  const canSave = disableOffline || (canDiscover && (discovered !== undefined || (sameConnection && apiKey === '')))
  const save = (event) => {
    event.preventDefault()
    if (disabled || !canSave) return
    setSaving(true)
    setError('')
    setNotice('')
    const projectIds = projects.filter(project => draft.projectIds.includes(project.id)).map(project => project.id)
    void call('plane-settings-save', { baseUrl, workspace, enabled: draft.enabled, projectIds, ...(apiKey ? { apiKey } : {}) }).then(result => {
      refreshProjects()
      setSettings(result)
      setDraft(draftFor(result))
      setNotice(t('Plane settings saved.'))
      planeSettingsChanged()
    }, () => setError(t('Could not save Plane settings. Check the connection and try again.'))).finally(() => setSaving(false))
  }
  const input = (field, props = {}) => h('input', {
    className: 'bt-input',
    value: draft[field],
    disabled,
    spellCheck: false,
    onChange: event => change(field, event.target.value),
    ...props,
  })

  return h('form', { onSubmit: save },
    h(SettingSection, { title: t('Plane connection') },
      h(SettingRow, { label: t('Base URL'), hint: t('Enter the Plane server URL or paste a workspace URL.'), asLabel: true, stack: true },
        input('baseUrl', { type: 'url', autoComplete: 'off', placeholder: 'https://plane.example.com' })),
      h(SettingRow, { label: t('Workspace slug'), hint: urlWorkspace ? null : t('The workspace slug appears in its Plane URL.'), asLabel: true, stack: true },
        input('workspace', { type: 'text', autoComplete: 'off', placeholder: urlWorkspace })),
      h(SettingRow, { label: t('API key'), hint: settings.hasApiKey && sameServer ? t('An API key is saved. Leave blank to keep it.') : null, asLabel: true, stack: true },
        input('apiKey', { type: 'password', autoComplete: 'new-password' })),
      h(SwitchRow, { label: t('Automatic dispatch'), hint: t('Let DS Bot assign eligible work from bound projects.'), on: draft.enabled, disabled, onChange: value => change('enabled', value) })),
    h(SettingSection, {
      title: t('Plane projects'),
      action: canDiscover ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, onClick: refreshProjects }, t('Refresh')) : null,
    },
    projects.map(project => h(SettingRow, { key: project.id, label: project.name || project.identifier, hint: [project.identifier, project.workspace].filter(Boolean).join(' · '), asLabel: true },
      h('input', {
        type: 'checkbox',
        checked: draft.projectIds.includes(project.id),
        disabled,
        onChange: event => change('projectIds', event.target.checked ? [...draft.projectIds, project.id] : draft.projectIds.filter(id => id !== project.id)),
      }))),
    h(SettingRow, { label: h(StatusAlert, {
      error: discovery?.error ? t('Could not list Plane projects. Check the workspace and API key.') : '',
      notice: !canDiscover ? t('Enter the connection details to discover projects.') : discovery === null ? t('Discovering projects…') : projects.length === 0 && !discovery?.error ? t('No projects are available in this workspace.') : '',
    }) }, h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: disabled || !canSave }, saving ? t('Saving…') : t('Save')))),
    h(StatusAlert, { error, notice }))
}
