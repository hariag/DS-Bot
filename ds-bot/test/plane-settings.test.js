import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install } from '../src/host/plane-settings.js'

const PROJECTS = [
  { id: 'project-1', name: 'First', identifier: 'FIRST' },
  { id: 'project-2', name: 'Second', identifier: 'SECOND' },
]
const CONNECT = { baseUrl: 'https://plane.example.test', workspace: 'team' }

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-plane-settings-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dir = join(home, 'plane-dispatcher')
  const path = join(dir, 'settings.json')
  const credentials = new Map()
  const requests = []
  const writes = []
  let reply = () => Response.json({ results: PROJECTS })
  let onKeySaved = () => {}
  const rt = {
    home,
    secretValue: name => credentials.get(name),
    async secretEndpoint(endpoint, input) {
      writes.push({ endpoint, name: input.name, scope: input.scope })
      if (endpoint === 'secret-set') {
        credentials.set(input.name, input.value)
        onKeySaved()
      }
      if (endpoint === 'secret-delete') credentials.delete(input.name)
    },
  }
  install(rt, { fetchProjects: async (url, options) => {
    requests.push({ url, options })
    return reply(url, options)
  } })
  return { rt, dir, path, credentials, requests, writes, settings: rt.planeSettings,
    setReply: next => { reply = next }, afterKeySave: next => { onKeySaved = next } }
}

test('new settings are on by default but only selected projects are active', async t => {
  const { settings, requests, writes, path, credentials } = fixture(t)
  assert.deepEqual(settings.read(), { baseUrl: '', workspace: '', hasApiKey: false, enabled: true, boundProjects: [] })
  assert.deepEqual(settings.runtimeConfig(), { enabled: true, mode: 'live', projects: [] })
  const saved = await settings.save({ ...CONNECT, apiKey: 'mock-value-1', projectIds: ['project-2', 'project-2'] })
  assert.deepEqual(saved, { ...CONNECT, hasApiKey: true, enabled: true, boundProjects: [{ ...PROJECTS[1], workspace: 'team' }] })
  assert.equal(writes[0].endpoint, 'secret-set')
  assert.deepEqual(writes[0].scope, [])
  assert.equal(credentials.get(writes[0].name), 'mock-value-1')
  assert.equal(readFileSync(path, 'utf8').includes('mock-value-1'), false)
  assert.equal(requests[0].options.redirect, 'error')
  assert.equal(settings.runtimeConfig().enabled, true)
  assert.deepEqual(settings.runtimeConfig().projects.map(project => project.id), ['project-2'])
  assert.equal(settings.runtimeConfig().projects[0].tokenName, writes[0].name)
  assert.equal(settings.runtimeConfig().projects[0].legacy, undefined)
})

test('workspace URLs normalize to the API origin and discovery uses paginated results', async t => {
  const { settings, requests, setReply, writes } = fixture(t)
  setReply(url => url.searchParams.has('cursor')
    ? Response.json({ results: [PROJECTS[1], { id: '../invalid' }], next_page_results: false })
    : Response.json({ results: [PROJECTS[0]], next_page_results: true, next_cursor: '100:1:0' }))
  const found = await settings.discover({ baseUrl: 'https://app.plane.so/team/projects/', apiKey: 'mock-value-1' })
  assert.deepEqual(found.projects, PROJECTS.map(project => ({ ...project, workspace: 'team' })))
  assert.equal(requests[0].url.href, 'https://api.plane.so/api/v1/workspaces/team/projects/?per_page=100')
  assert.equal(requests[1].url.searchParams.get('cursor'), '100:1:0')
  assert.equal(writes.length, 0)
  await settings.discover({ baseUrl: 'https://plane.example.test/board/api/v2/workspaces/team/projects/', apiKey: 'mock-value-1' })
  assert.equal(requests[2].url.href, 'https://plane.example.test/board/api/v1/workspaces/team/projects/?per_page=100')
  await assert.rejects(settings.discover({ baseUrl: 'https://plane.example.test', apiKey: 'mock-value-1' }), { code: 'bot/invalid', message: /workspace slug/ })
})

test('a server path equal to the workspace slug survives save, reload, and credential reuse', async t => {
  const { settings, requests } = fixture(t)
  const baseUrl = 'https://plane.example.test/team'
  await settings.save({ baseUrl: `${baseUrl}/api/v1/workspaces/team/projects`, apiKey: 'mock-value-1', projectIds: ['project-1'] })
  assert.equal(settings.read().baseUrl, baseUrl)
  assert.equal(settings.runtimeConfig().projects[0].baseUrl, baseUrl)
  await settings.discover({ baseUrl, workspace: 'team' })
  assert.equal(requests[1].url.pathname, '/team/api/v1/workspaces/team/projects/')
  assert.equal(requests[1].options.headers['X-API-Key'], 'mock-value-1')
})

test('unverified projects and origins cannot use or change the stored credential', async t => {
  const { settings, requests, writes, setReply } = fixture(t)
  await settings.save({ ...CONNECT, apiKey: 'mock-value-1', projectIds: ['project-1'] })
  await assert.rejects(settings.discover({ ...CONNECT, baseUrl: 'https://elsewhere.example.test' }), /API key for this server/)
  assert.equal(requests.length, 1)
  await assert.rejects(settings.save({ ...CONNECT, apiKey: 'mock-value-2', projectIds: ['missing-project'] }), /no longer accessible/)
  await assert.rejects(settings.save({ ...CONNECT, projectIds: ['../invalid'] }), /valid Plane projects/)
  assert.equal(writes.length, 1)
  setReply(() => { throw new Error('Remote generated mock-value-1 exception') })
  await assert.rejects(settings.discover(CONNECT), error => {
    assert.equal(error.message, 'Could not reach the Plane projects API.')
    assert.equal(error.code, 'bot/refused')
    return true
  })
  const disabled = await settings.save({ ...CONNECT, enabled: false, projectIds: [] })
  assert.equal(disabled.enabled, false)
  assert.equal(settings.runtimeConfig().enabled, false)
  assert.equal(requests.length, 3)
})

test('legacy work stays bound to the same project and old gates do not spread', async t => {
  const { settings, dir, credentials } = fixture(t)
  mkdirSync(dir)
  const legacyPath = join(dir, 'config.json')
  const legacy = {
    ...CONNECT,
    enabled: true,
    mode: 'shadow',
    tokenName: 'PLANE_API_TOKEN',
    projectId: 'project-1',
    projectIdentifier: 'FIRST',
    roles: { Maintainer: 'Bot' },
    gates: { blockedCards: ['FIRST-44'] },
    followup: { enabled: false },
  }
  const putLegacy = values => writeFileSync(legacyPath, JSON.stringify({ ...legacy, ...values }))
  putLegacy()
  credentials.set(legacy.tokenName, 'mock-legacy-value')
  let config = settings.runtimeConfig()
  assert.equal(config.mode, 'live')
  assert.equal(config.projects[0].legacy, true)
  assert.deepEqual(config.projects[0].roles, legacy.roles)
  assert.equal(config.projects[0].followup.enabled, false)
  putLegacy({ mode: 'dry-run' })
  assert.equal(settings.runtimeConfig().mode, 'dry-run')
  putLegacy({ enabled: false })
  assert.equal(settings.runtimeConfig().enabled, false)
  await settings.save({ ...CONNECT, enabled: true, projectIds: ['project-2'] })
  config = settings.runtimeConfig()
  assert.equal(config.mode, 'live')
  assert.deepEqual(config.projects.map(project => project.id), ['project-2'])
  assert.equal(config.projects[0].roles, undefined)
})

test('rotation is validated before replacing the binding and staged credentials are removed after a write failure', async t => {
  const { settings, credentials, writes, path, afterKeySave } = fixture(t)
  await settings.save({ ...CONNECT, apiKey: 'mock-value-1', projectIds: ['project-1'] })
  await settings.save({ ...CONNECT, apiKey: 'mock-value-2', projectIds: ['project-1'] })
  assert.deepEqual(writes.map(write => write.endpoint), ['secret-set', 'secret-set', 'secret-delete'])
  assert.equal(writes[0].name, writes[2].name)
  assert.equal(credentials.get(writes[1].name), 'mock-value-2')
  assert.equal(credentials.size, 1)

  const snapshot = readFileSync(path)
  afterKeySave(() => {
    rmSync(path)
    mkdirSync(path)
  })
  await assert.rejects(settings.save({ ...CONNECT, apiKey: 'mock-value-3', projectIds: ['project-2'] }), { code: 'bot/refused', message: /could not be saved/ })
  assert.equal(credentials.size, 1)
  assert.equal(credentials.get(writes[1].name), 'mock-value-2')
  rmSync(path, { recursive: true })
  writeFileSync(path, snapshot)
  assert.equal(settings.runtimeConfig().projects[0].id, 'project-1')
})

test('an existing binding can be disabled while Plane and the vault are unavailable', async t => {
  const { rt, settings, requests, writes, setReply } = fixture(t)
  await settings.save({ ...CONNECT, apiKey: 'mock-value-1', projectIds: ['project-1'] })
  setReply(() => { throw new Error('The network must not be used') })
  rt.loadSecrets = () => { throw new Error('The vault must not be loaded') }
  rt.secretValue = () => undefined
  const disabled = await settings.save({ enabled: false })
  assert.equal(disabled.enabled, false)
  assert.equal(disabled.hasApiKey, false)
  assert.equal(disabled.boundProjects[0].id, 'project-1')
  assert.equal(settings.runtimeConfig().enabled, false)
  assert.equal(requests.length, 1)
  assert.equal(writes.length, 1)
})

test('cancelled discovery stops before asking Plane for another page', async t => {
  const { settings, requests, setReply } = fixture(t)
  const controller = new AbortController()
  setReply((_url, options) => {
    controller.abort()
    assert.equal(options.signal.aborted, true)
    return Response.json({ results: [PROJECTS[0]], next_page_results: true, next_cursor: '100:1:0' })
  })
  await assert.rejects(settings.discover({ ...CONNECT, apiKey: 'mock-value-1' }, controller.signal), { code: 'bot/refused' })
  assert.equal(requests.length, 1)
})
