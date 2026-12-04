import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const LEGACY_PROJECT = {
  baseUrl: 'https://ops.fanttec.com',
  workspace: 'fanttec',
  projectId: 'd3478691-78fe-4943-98e8-aedcf5425b44',
  projectIdentifier: 'VOINSIGHT',
  tokenName: 'PLANE_API_TOKEN',
  gates: { skipText: ['需用户', '授权', '决策', 'release'], blockedCards: ['VOINSIGHT-43', 'VOINSIGHT-58'] },
  followup: { enabled: true, idleMinutes: 10, cooldownMinutes: 120, roomName: 'VoiceInsight 项目组', sender: '项目经理', maxPerTick: 2 },
}
const LEGACY_FILE = 'config.json'
const SETTINGS_FILE = 'settings.json'
const SERVICE_KEY = /^DS_BOT_PLANE_[A-F0-9]{32}$/
const WORKSPACE = /^[a-z0-9][a-z0-9_-]{0,127}$/i
const PROJECT_ID = /^[a-z0-9][a-z0-9_-]{0,127}$/i

function settingsError(message, code = 'bot/invalid') {
  return Object.assign(new Error(message), { code })
}

function connectionOf(input, current, { stored = false } = {}) {
  const address = input.baseUrl ?? current?.baseUrl
  if (typeof address !== 'string' || address.trim() === '') throw settingsError('Enter the Plane server or workspace URL.')
  let url
  try { url = new URL(address.trim()) } catch { throw settingsError('Enter a valid Plane URL.') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw settingsError('Enter an HTTP or HTTPS Plane URL without credentials, a query, or a fragment.')
  }
  const cloud = url.origin === 'https://app.plane.so'
  const path = url.pathname.replace(/\/+$/, '')
  const segments = path.split('/').filter(Boolean)
  const apiRoute = segments.findIndex((part, index) =>
    part === 'api' && /^v[12]$/.test(segments[index + 1]) && segments[index + 2] === 'workspaces')
  const workspaceInUrl = apiRoute < 0 ? segments[0] : segments[apiRoute + 3]
  const sameSavedServer = `${url.origin}${path}` === current?.baseUrl
  const savedWorkspace = sameSavedServer ? current.workspace : ''
  const explicitWorkspace = (typeof input.workspace === 'string' ? input.workspace.trim() : '') || savedWorkspace || ''
  const serverPath = stored || sameSavedServer ? path
    : apiRoute >= 0 ? segments.slice(0, apiRoute).map(part => `/${part}`).join('')
    : explicitWorkspace !== '' && explicitWorkspace !== workspaceInUrl ? path : ''
  const baseUrl = cloud ? 'https://api.plane.so' : `${url.origin}${serverPath}`
  const workspace = explicitWorkspace || workspaceInUrl || (baseUrl === current?.baseUrl ? current.workspace : '')
  if (!WORKSPACE.test(workspace)) throw settingsError('Enter the Plane workspace slug or paste its workspace URL.')
  return { baseUrl, workspace }
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw settingsError('Plane settings could not be read.', 'bot/refused')
  }
}

function projectRecord(raw, workspace) {
  if (typeof raw?.id !== 'string' || !PROJECT_ID.test(raw.id)) return undefined
  const identifier = typeof raw.identifier === 'string' ? raw.identifier.trim().slice(0, 80) : ''
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 200) : ''
  return { id: raw.id, name: name || identifier || raw.id, identifier, workspace }
}

async function listProjects(fetchProjects, { baseUrl, workspace }, key, callerSignal) {
  const projects = new Map()
  const cursors = new Set()
  let cursor
  const timeout = AbortSignal.timeout(20_000)
  const signal = callerSignal === undefined ? timeout : AbortSignal.any([callerSignal, timeout])
  for (let page = 0; page < 50; page++) {
    if (signal.aborted) throw settingsError('The Plane projects request ended before it completed.', 'bot/refused')
    const url = new URL(`${baseUrl}/api/v1/workspaces/${encodeURIComponent(workspace)}/projects/`)
    url.searchParams.set('per_page', '100')
    if (cursor !== undefined) url.searchParams.set('cursor', cursor)
    let response
    try {
      response = await fetchProjects(url, {
        headers: { 'X-API-Key': key, Accept: 'application/json' },
        redirect: 'error',
        signal,
      })
    } catch { throw settingsError('Could not reach the Plane projects API.', 'bot/refused') }
    if (response.status === 401 || response.status === 403) throw settingsError('Plane rejected the API key or workspace access.', 'bot/refused')
    if (response.status === 404) throw settingsError('Plane could not find that workspace or projects API.', 'bot/refused')
    if (!response.ok) throw settingsError('Plane could not list projects.', 'bot/refused')
    let body
    try { body = await response.json() } catch { throw settingsError('Plane returned an invalid projects response.', 'bot/refused') }
    const rows = Array.isArray(body) ? body : body?.results
    if (!Array.isArray(rows)) throw settingsError('Plane returned an invalid projects response.', 'bot/refused')
    for (const row of rows) {
      const record = projectRecord(row, workspace)
      if (record !== undefined) projects.set(record.id, record)
    }
    if (body.next_page_results !== true) return [...projects.values()]
    cursor = body.next_cursor
    if (typeof cursor !== 'string' || cursor === '' || cursors.has(cursor)) break
    cursors.add(cursor)
  }
  throw settingsError('Plane project pagination could not be completed.', 'bot/refused')
}

function writeSettings(dir, path, data) {
  mkdirSync(dir, { recursive: true })
  const pending = join(dir, `.settings-${randomUUID()}.tmp`)
  try {
    writeFileSync(pending, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    renameSync(pending, path)
  } finally {
    try { rmSync(pending, { force: true }) } catch { /* Preserve the original failure. */ }
  }
}

export function install(rt, { fetchProjects = fetch } = {}) {
  const dir = join(rt.home, 'plane-dispatcher')
  const settingsPath = join(dir, SETTINGS_FILE)
  const legacyPath = join(dir, LEGACY_FILE)
  let saving = Promise.resolve()

  function assertWritable() {
    if (rt.readOnly?.() !== undefined) throw settingsError('Plane settings cannot be changed while DS Bot is read-only.', 'bot/refused')
  }

  function legacyConfig() {
    try {
      const raw = readJson(legacyPath)
      if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
      // The old format allowed a configured dispatcher to inherit its project.
      if (!(raw.enabled === true || typeof raw.projectId === 'string')) return undefined
      const settings = { ...LEGACY_PROJECT, ...raw }
      const connection = connectionOf(settings, undefined, { stored: true })
      const project = projectRecord({ id: settings.projectId, identifier: settings.projectIdentifier, name: settings.projectName }, connection.workspace)
      if (project === undefined || typeof settings.tokenName !== 'string' || settings.tokenName === '') return undefined
      return {
        ...settings,
        ...connection,
        project,
        gates: { ...LEGACY_PROJECT.gates, ...settings.gates },
        followup: { ...LEGACY_PROJECT.followup, ...settings.followup },
      }
    } catch { return undefined }
  }

  function current(legacy) {
    const data = readJson(settingsPath)
    if (data === undefined) {
      return legacy === undefined ? undefined : {
        baseUrl: legacy.baseUrl,
        workspace: legacy.workspace,
        enabled: legacy.enabled === true,
        mode: legacy.mode === 'dry-run' ? 'dry-run' : 'live',
        tokenName: legacy.tokenName,
        boundProjects: [legacy.project],
      }
    }
    if (data?.version !== 1 || !Array.isArray(data.boundProjects) || typeof data.enabled !== 'boolean' || typeof data.tokenName !== 'string') {
      throw settingsError('Plane settings could not be read.', 'bot/refused')
    }
    const connection = connectionOf(data, undefined, { stored: true })
    const boundProjects = data.boundProjects.map(project => projectRecord(project, connection.workspace))
    if (boundProjects.some(project => project === undefined)) throw settingsError('Plane settings could not be read.', 'bot/refused')
    return { ...connection, enabled: data.enabled, mode: 'live', tokenName: data.tokenName, boundProjects }
  }

  function view(settings) {
    return {
      baseUrl: settings?.baseUrl ?? '',
      workspace: settings?.workspace ?? '',
      hasApiKey: Boolean(settings?.tokenName && rt.secretValue?.(settings.tokenName)),
      enabled: settings?.enabled ?? true,
      boundProjects: settings?.boundProjects ?? [],
    }
  }

  function submittedKey(input) {
    const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
    if (apiKey.length > 8192 || /[\r\n\0]/.test(apiKey)) throw settingsError('Enter a valid Plane API key.')
    return apiKey
  }

  function credentials(apiKey, connection, previous) {
    const tokenName = connection.baseUrl === previous?.baseUrl ? previous.tokenName : undefined
    const key = apiKey || (tokenName && rt.secretValue?.(tokenName))
    return { tokenName, key }
  }

  async function discover(input = {}, signal) {
    const apiKey = submittedKey(input)
    if (!apiKey) await rt.loadSecrets?.()
    const previous = current(legacyConfig())
    const connection = connectionOf(input, previous)
    const { key } = credentials(apiKey, connection, previous)
    if (!key) throw settingsError('Enter a Plane API key for this server or unlock the secrets store.')
    return { projects: await listProjects(fetchProjects, connection, key, signal) }
  }

  async function deleteManagedSecret(name) {
    if (typeof name !== 'string' || !SERVICE_KEY.test(name)) return
    try { await rt.secretEndpoint?.('secret-delete', { name }) } catch { /* The saved binding is still valid. */ }
  }

  async function saveSettings(input) {
    assertWritable()
    const previous = current(legacyConfig())
    const connection = connectionOf(input, previous)
    const apiKey = submittedKey(input)
    const ids = input.projectIds ?? previous?.boundProjects.map(project => project.id) ?? []
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string' && PROJECT_ID.test(id))) {
      throw settingsError('Select valid Plane projects.')
    }
    const selected = [...new Set(ids)]
    const enabled = typeof input.enabled === 'boolean' ? input.enabled : previous?.enabled ?? true
    const canDisableOffline = !enabled && !apiKey && connection.baseUrl === previous?.baseUrl && connection.workspace === previous.workspace
      && selected.every(id => previous.boundProjects.some(project => project.id === id))
    if (!canDisableOffline) await rt.loadSecrets?.()
    const { key, tokenName } = canDisableOffline ? { tokenName: previous.tokenName } : credentials(apiKey, connection, previous)
    if (!key && !canDisableOffline) throw settingsError('Enter a Plane API key for this server or unlock the secrets store.')
    const available = canDisableOffline ? previous.boundProjects : await listProjects(fetchProjects, connection, key)
    const byId = new Map(available.map(project => [project.id, project]))
    const boundProjects = selected.map(id => byId.get(id))
    if (boundProjects.some(project => project === undefined)) throw settingsError('A selected project is no longer accessible in this Plane workspace.', 'bot/refused')
    assertWritable()

    let savedToken = tokenName
    if (apiKey) {
      savedToken = `DS_BOT_PLANE_${randomUUID().replaceAll('-', '').toUpperCase()}`
      try {
        await rt.secretEndpoint('secret-set', {
          name: savedToken, value: apiKey, scope: [], purpose: 'Plane integration',
        })
      } catch { throw settingsError('Could not save the Plane API key. Check that the secrets store is unlocked.', 'bot/refused') }
    }
    const settings = { version: 1, ...connection, enabled, tokenName: savedToken ?? '', boundProjects }
    try {
      assertWritable()
      writeSettings(dir, settingsPath, settings)
    } catch {
      if (apiKey) await deleteManagedSecret(savedToken)
      throw settingsError('Plane settings could not be saved.', 'bot/refused')
    }
    if (previous?.tokenName !== savedToken) await deleteManagedSecret(previous?.tokenName)
    return view(settings)
  }

  function runtimeConfig() {
    const legacy = legacyConfig()
    let settings
    try { settings = current(legacy) } catch { return { enabled: false, mode: 'live', projects: [] } }
    if (settings === undefined) return { enabled: true, mode: 'live', projects: [] }
    const projects = settings.boundProjects.map(project => {
      const migrated = legacy !== undefined && settings.baseUrl === legacy.baseUrl && settings.workspace === legacy.workspace && project.id === legacy.project.id
      return {
        id: project.id,
        projectId: project.id,
        projectIdentifier: project.identifier,
        name: project.name,
        baseUrl: settings.baseUrl,
        workspace: project.workspace,
        tokenName: settings.tokenName,
        ...(migrated ? { legacy: true, roles: legacy.roles, gates: legacy.gates, followup: legacy.followup } : {}),
      }
    })
    return {
      enabled: settings.enabled,
      mode: settings.mode,
      tickMs: legacy?.tickMs,
      planePollMs: legacy?.planePollMs,
      maxDispatchPerMin: legacy?.maxDispatchPerMin,
      busySkipTtlMs: legacy?.busySkipTtlMs,
      projects,
    }
  }

  rt.planeSettings = {
    read: () => view(current(legacyConfig())),
    discover,
    save(input = {}) {
      const job = saving.then(() => saveSettings(input))
      saving = job.catch(() => {})
      return job
    },
    runtimeConfig,
  }
}
