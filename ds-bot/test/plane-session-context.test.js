import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const alpha = { id: 'alpha-id', name: 'Alpha', identifier: 'ALPHA', workspace: 'team' }
const beta = { id: 'beta-id', name: 'Beta', identifier: 'BETA', workspace: 'team' }

function start(home) {
  const ctx = fakeContext()
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = options => {
    if (options.path === '/api/bot') route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return response.json()
  }
  const session = (sessionId, input = {}) => call('plane-session-context', { sessionId, ...input })
  const projectPrompt = id => ctx.sections.get('bot-plane-project').text({ agent: { id } })
  return { call, session, projectPrompt, rt, stop: () => ctx.dispose() }
}

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-plane-context-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['bot'],
    bots: { bot: { id: 'bot', name: 'Builder', sessionId: 'chat-1', createdAt: 1 } },
    rooms: { room: { id: 'room', name: 'Team', sessionId: 'room-1', members: ['bot'], sessions: { bot: 'group-member' } } },
    agents: { classic: { id: 'classic', name: 'DSH Agent', sessions: ['classic-1', 'classic-2'] } },
  }))
  const dir = join(home, 'plane-dispatcher')
  mkdirSync(dir)
  const settings = (boundProjects, baseUrl = 'https://plane.example.test') => writeFileSync(join(dir, 'settings.json'), JSON.stringify({
    version: 1, baseUrl, workspace: 'team', enabled: true, tokenName: 'UNSET_TEST_VAULT_NAME', boundProjects,
  }))
  settings([alpha, beta])
  return { home, settings }
}

test('Plane project selection is durable and is scoped to the visible conversation', async t => {
  const { home, settings } = fixture(t)
  const first = start(home)
  try {
    assert.deepEqual((await first.session('bot')).value, { projectId: null, projects: [alpha, beta] })
    assert.equal((await first.session('chat-1', { projectId: alpha.id })).value.projectId, alpha.id)
    assert.equal((await first.session('room-1', { projectId: beta.id })).value.projectId, beta.id)
    assert.equal(first.rt.planeRoomProjectId('room'), beta.id)
    assert.equal((await first.session('classic-1', { projectId: beta.id })).value.projectId, beta.id)
    assert.equal((await first.session('classic-2')).value.projectId, null)
    assert.equal((await first.session('group-member')).error?.code, 'bot/not-found')
    assert.equal((await first.session('bot', { projectId: 'unbound' })).error?.code, 'bot/invalid')
    assert.match(first.projectPrompt('chat-1'), /ALPHA.*alpha-id.*team/)
    assert.match(first.projectPrompt('group-member'), /BETA/)
    assert.match(first.projectPrompt('classic-1'), /BETA/)
    assert.equal(first.projectPrompt('classic-2'), '')
    assert.deepEqual(first.rt.resolvePlaneDispatchTarget({ projectId: beta.id }, { target: 'Builder' }), { reason: 'session-project-mismatch' })
    assert.equal(first.rt.resolvePlaneDispatchTarget({ projectId: alpha.id }, { target: 'Builder' }).sessionId, 'chat-1')
    first.rt.state.bots.bot.sessionId = 'chat-2'
    await first.rt.save({ required: true })
    assert.equal((await first.session('chat-2')).value.projectId, alpha.id)
  } finally { await first.stop() }

  const second = start(home)
  try {
    assert.equal((await second.session('chat-2')).value.projectId, alpha.id)
    assert.equal((await second.session('room')).value.projectId, beta.id)
    settings([alpha, beta], 'https://other.example.test')
    assert.equal((await second.session('chat-2')).value.projectId, null)
    assert.equal(second.projectPrompt('group-member'), '')
    settings([alpha])
    assert.equal((await second.session('room')).value.projectId, null)
    assert.equal(second.rt.planeRoomProjectId('room'), undefined)
    assert.equal((await second.session('chat-2', { projectId: null })).value.projectId, null)
    assert.equal(second.projectPrompt('chat-2'), '')
  } finally { await second.stop() }
})

test('Plane settings are restricted to the owner route and unexpected errors redact credentials', async t => {
  const { home } = fixture(t)
  const app = start(home)
  try {
    const { value } = await app.call('plane-settings', {})
    assert.equal(value.hasApiKey, false)
    assert.equal(value.tokenName, undefined)
    assert.equal((await app.rt.channelCall('plane-projects', {})).error?.code, 'bot/refused')
    assert.equal((await app.rt.channelCall('plane-session-context', { sessionId: 'bot' })).error?.code, 'bot/refused')
    const failures = []
    app.rt.noteFailure = value => failures.push(value)
    app.rt.planeSettings.discover = async () => { throw new TypeError('sensitive mock provider data') }
    const result = await app.call('plane-projects', { apiKey: 'mock-value' })
    assert.equal(result.error?.code, 'bot/internal')
    assert.doesNotMatch(JSON.stringify({ result, failures }), /sensitive|mock-value/)
  } finally { await app.stop() }
})
