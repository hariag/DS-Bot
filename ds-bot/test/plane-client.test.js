import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { act, createElement as h, useState } from 'react'
import { planeAddress, PlaneSettingsPage } from '../src/client/plane-settings.js'
import { PlaneSessionPicker } from '../src/client/plane-session.js'
import { PlaneBoardEntry } from '../src/client/plane-board-entry.js'

function GroupBoardFixture({ scope, title, ...props }) {
  return h(PlaneBoardEntry, { roomId: scope.id, rooms: [{ id: scope.id, name: title }], ...props })
}

const require = createRequire(new URL('../dev/harness/package.json', import.meta.url))
const { JSDOM } = require('jsdom')
const project = (id, name) => ({ id, name, identifier: id.toUpperCase(), workspace: 'team' })
const reply = value => Response.json({ ok: true, value })

async function fixture(t, respond) {
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true, url: 'https://bot.example.test/' })
  const previous = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT }
  const requests = []
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (_url, options) => {
      const request = JSON.parse(options.body)
      requests.push(request)
      return respond(request, options.signal)
    },
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  t.after(() => {
    act(() => root.unmount())
    dom.window.close()
    Object.assign(globalThis, previous)
  })
  const edit = (selector, text) => act(() => {
    const input = document.querySelector(selector)
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, text)
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
  return {
    requests, edit,
    render: element => act(async () => root.render(element)),
    tick: () => act(async () => sleep(450)),
    click: selector => act(async () => document.querySelector(selector).click()),
    clickText: text => act(async () => [...document.querySelectorAll('button')].find(button => button.textContent === text).click()),
  }
}

test('Plane URL keeps a workspace link, accepts a server URL, and rejects credentials in the URL', () => {
  assert.deepEqual(planeAddress(' https://plane.example.test/team/ '), { url: 'https://plane.example.test/team', server: 'https://plane.example.test', fromUrl: 'team', workspace: 'team' })
  assert.deepEqual(planeAddress('https://plane.example.test/plane/api/v1/workspaces/team/projects/'), { url: 'https://plane.example.test/plane/api/v1/workspaces/team/projects', server: 'https://plane.example.test/plane', fromUrl: 'team', workspace: 'team' })
  assert.deepEqual(planeAddress('https://plane.example.test/plane/', 'team'), { url: 'https://plane.example.test/plane', server: 'https://plane.example.test/plane', fromUrl: 'plane', workspace: 'team' })
  assert.equal(planeAddress('https://app.plane.so/team/projects').server, 'https://api.plane.so')
  assert.equal(planeAddress('https://plane.example.test/').workspace, '')
  assert.equal(planeAddress('https://user@plane.example.test/team'), null)
  assert.equal(planeAddress('file:///private/'), null)
})

test('Plane settings can disable dispatch while the vault is locked', async (t) => {
  const settings = { baseUrl: 'https://plane.example.test/plane', workspace: 'team', hasApiKey: false, enabled: true, boundProjects: [project('plan', 'Plan')] }
  const view = await fixture(t, ({ endpoint }) => reply(endpoint === 'plane-settings' ? settings : { ...settings, enabled: false }))
  await view.render(h(PlaneSettingsPage))
  assert.equal(document.querySelector('button[type=submit]').disabled, true)
  await view.click('[role=switch]')
  assert.equal(document.querySelector('button[type=submit]').disabled, false)
  await view.click('button[type=submit]')
  assert.deepEqual(view.requests, [
    { endpoint: 'plane-settings', payload: {} },
    { endpoint: 'plane-settings-save', payload: { baseUrl: settings.baseUrl, workspace: 'team', enabled: false, projectIds: ['plan'] } },
  ])
})

test('saved Plane key is write-only and discovery ignores stale results when the server changes', async (t) => {
  const oldSettings = { baseUrl: 'https://old.example.test/plane', workspace: 'team', hasApiKey: true, boundProjects: [project('old', 'Previous project')] }
  let resolveOld
  let oldSignal
  const fresh = project('fresh', 'Current project')
  const view = await fixture(t, (request, signal) => {
    if (request.endpoint === 'plane-settings') return reply(oldSettings)
    if (request.endpoint === 'plane-settings-save') return reply({ baseUrl: request.payload.baseUrl, workspace: 'team', hasApiKey: true, enabled: request.payload.enabled, boundProjects: [fresh] })
    if (request.payload.baseUrl === oldSettings.baseUrl) {
      oldSignal = signal
      return new Promise(resolve => { resolveOld = resolve })
    }
    return reply({ projects: [fresh] })
  })
  await view.render(h(PlaneSettingsPage))
  assert.equal(document.querySelector('input[type=password]').value, '')
  assert.equal(document.querySelector('[role=switch]').getAttribute('aria-checked'), 'true')
  await view.tick()
  assert.deepEqual(view.requests[1].payload, { baseUrl: oldSettings.baseUrl, workspace: 'team' })

  view.edit('input[type=url]', 'https://new.example.test/team')
  await view.tick()
  assert.equal(view.requests.length, 2, 'saved credentials are not reused with a different server')
  assert.equal(oldSignal.aborted, true)
  view.edit('input[type=password]', 'sample-key-b')
  await view.tick()
  assert.deepEqual(view.requests[2].payload, { baseUrl: 'https://new.example.test/team', workspace: 'team', apiKey: 'sample-key-b' })
  await act(async () => resolveOld(reply({ projects: [project('late', 'Stale project')] })))
  assert.match(document.body.textContent, /Current project/)
  assert.doesNotMatch(document.body.textContent, /Stale project|Previous project/)

  await view.click('[role=switch]')
  await view.click('input[type=checkbox]')
  await view.click('button[type=submit]')
  assert.deepEqual(view.requests[3], { endpoint: 'plane-settings-save', payload: {
    baseUrl: 'https://new.example.test/team', workspace: 'team', enabled: false, projectIds: ['fresh'], apiKey: 'sample-key-b',
  } })
  assert.equal(document.querySelector('input[type=password]').value, '')
})

test('Plane chooser saves and clears the project for the visible session', async (t) => {
  const projects = [project('plan', 'Plan')]
  const chosen = new Map()
  const view = await fixture(t, ({ payload }) => {
    if (Object.hasOwn(payload, 'projectId')) chosen.set(payload.sessionId, payload.projectId)
    return reply({ projectId: chosen.get(payload.sessionId) ?? null, projects })
  })
  await view.render(h(PlaneSessionPicker, { sessionId: 'session-one' }))
  const button = 'button[aria-label="Plane project"]'
  await view.click(button)
  await act(async () => [...document.querySelectorAll('[role=option]')].find(option => option.textContent.includes('PLAN')).click())
  assert.deepEqual(view.requests[1], { endpoint: 'plane-session-context', payload: { sessionId: 'session-one', projectId: 'plan' } })
  assert.match(document.querySelector(button).textContent, /PLAN/)
  await view.click(button)
  await act(async () => [...document.querySelectorAll('[role=option]')].find(option => option.textContent.includes('No Plane project')).click())
  assert.deepEqual(view.requests.find(({ payload }) => payload.projectId === null), { endpoint: 'plane-session-context', payload: { sessionId: 'session-one', projectId: null } })
  await view.render(h(PlaneSessionPicker, { sessionId: 'session-two', readOnly: true }))
  assert.deepEqual(view.requests.at(-1).payload, { sessionId: 'session-two' })
  assert.equal(document.querySelector(button).disabled, true)
})

test('group project settings and the current group header share the association', async (t) => {
  let projectId = null
  const projects = [project('board', 'Work board')]
  const opened = []
  const view = await fixture(t, ({ payload }) => {
    if (payload.sessionId === 'unconfigured') return reply({ projectId: null, projects: [] })
    if (Object.hasOwn(payload, 'projectId')) projectId = payload.projectId
    return reply({ projectId, projects })
  })
  await view.render(h('div', null,
    h(PlaneSessionPicker, { sessionId: 'group-current-part' }),
    h(PlaneSessionPicker, { sessionId: 'group', label: 'Associate a Plane project', openSettings: page => opened.push(page) })))
  await view.click('button[aria-label="Associate a Plane project"]')
  await act(async () => [...document.querySelectorAll('[role=option]')].find(option => option.textContent.includes('BOARD')).click())
  assert.match(document.querySelector('button[aria-label="Plane project"]').textContent, /BOARD/)
  assert.deepEqual(view.requests.find(({ payload }) => payload.projectId === 'board')?.payload, { sessionId: 'group', projectId: 'board' })
  await view.click('button[aria-label="Plane project"]')
  await act(async () => [...document.querySelectorAll('[role=option]')].find(option => option.textContent.includes('No Plane project')).click())
  assert.match(document.querySelector('button[aria-label="Associate a Plane project"]').textContent, /No Plane project/)

  await view.render(h(PlaneSessionPicker, { sessionId: 'unconfigured', label: 'Associate a Plane project', openSettings: page => opened.push(page) }))
  await view.click('button')
  assert.deepEqual(opened, ['plane'])
})

test('linked groups open only the authoritative Plane board and fence stale writes to its project', async (t) => {
  const scope = { kind: 'room', id: 'linked-group' }
  const linked = { ...project('board', 'Team board'), url: 'https://plane.example.test/team/projects/board' }
  const states = [
    { id: 'todo', name: 'To do', group: 'unstarted' },
    { id: 'review', name: 'Waiting for peer review', group: 'started' },
    { id: 'cancelled', name: 'Cancelled', group: 'cancelled' },
  ]
  let task = { id: 'task', identifier: 'TEAM-1', title: 'From Plane', description: '', stateId: 'todo', statusGroup: 'unstarted', priority: 'high', revision: 'first', dependencies: [] }
  let prerequisite = { ...task, id: 'prerequisite', identifier: 'TEAM-2', title: 'Required work', stateId: 'review', statusGroup: 'started', priority: 'low' }
  const completed = { ...task, id: 'completed', identifier: 'TEAM-3', title: 'Completed work', stateId: 'retired', statusGroup: 'completed', priority: undefined }
  const dependencyHints = () => Array.from(document.querySelectorAll('label.bt-set-row .bt-set-hint'), hint => hint.textContent)
  const view = await fixture(t, ({ endpoint, payload }) => {
    if (endpoint === 'plane-board-source') return reply({ kind: 'plane', project: linked })
    if (endpoint === 'plane-board-view') {
      assert.equal(payload.summary, true)
      return reply({ project: linked, tasks: [task, prerequisite, completed].map(({ revision, dependencies, ...item }) => item), releases: [], states })
    }
    if (endpoint === 'plane-board-detail') {
      assert.deepEqual(payload, { scope, expectedProjectId: 'board', type: 'tasks', id: task.id })
      return reply(task)
    }
    assert.equal(endpoint, 'plane-board-command')
    return Response.json({ ok: false, error: { code: 'bot/refused', message: payload.expectedRevision === task.revision ? 'Unexpected revision' : 'Plane work item changed.' } })
  })
  await view.render(h(GroupBoardFixture, { scope, title: 'Group', close() {} }))
  assert.deepEqual(view.requests.map(request => request.endpoint), ['plane-board-source', 'plane-board-view'])
  assert.match(document.body.textContent, /Plane board · Team board.*From Plane/u)
  assert.equal(window.localStorage.length, 0)
  await view.clickText('Details')
  assert.deepEqual(dependencyHints(), ['TEAM-2 · Waiting for peer review · Low', 'TEAM-3 · Completed · None'])
  task = { ...task, title: 'Edited remotely', revision: 'second' }
  prerequisite = { ...prerequisite, stateId: 'cancelled', statusGroup: 'cancelled', priority: 'urgent' }
  await act(async () => window.dispatchEvent(new window.Event('focus')))
  assert.deepEqual(dependencyHints(), ['TEAM-2 · Cancelled · Urgent', 'TEAM-3 · Completed · None'])
  assert.equal(document.querySelector('input[required]').value, 'From Plane')
  view.edit('input[required]', 'Local draft')
  await view.click('input[type=checkbox]')
  await view.clickText('Save')
  const command = view.requests.at(-1)
  assert.equal(command.endpoint, 'plane-board-command')
  assert.equal(command.payload.expectedProjectId, 'board')
  assert.equal(command.payload.expectedRevision, 'first')
  assert.deepEqual(command.payload.dependencies, ['prerequisite'])
  assert.match(document.body.textContent, /Plane work item changed/u)
  await view.clickText('Save')
  assert.equal(view.requests.at(-1).payload.operationId, command.payload.operationId)
})

test('a linked Plane board keeps its frame and controls through loading and refresh', async (t) => {
  const linked = project('board', 'Team board')
  let finishSource
  let finishRead
  const view = await fixture(t, ({ endpoint }) => {
    if (endpoint === 'plane-board-source') return new Promise(resolve => { finishSource = resolve })
    assert.equal(endpoint, 'plane-board-view')
    return new Promise(resolve => { finishRead = resolve })
  })
  const summary = (...titles) => reply({
    project: linked, tasks: titles.map((title, i) => ({ id: String(i), title })), releases: [], states: [],
  })
  await view.render(h(GroupBoardFixture, { scope: { kind: 'room', id: 'refresh-test' }, title: 'Group', close() {} }))
  const dialog = document.querySelector('[role=dialog]')
  assert.ok(dialog.classList.contains('bt-plane-board-dialog'))
  assert.equal(dialog.getAttribute('aria-modal'), 'true')
  assert.match(dialog.textContent, /Loading/u)

  await act(async () => finishSource(reply({ kind: 'plane', project: linked })))
  assert.equal(document.querySelector('[role=dialog]'), dialog)
  assert.match(dialog.textContent, /Plane board · Team board.*Loading/u)

  await act(async () => finishRead(summary('First work item', 'Second work item')))
  assert.equal(document.querySelector('[role=dialog]'), dialog)
  assert.equal(dialog.getAttribute('aria-modal'), 'true')
  const refresh = dialog.querySelector('.bt-plane-board-refresh')
  refresh.focus()
  await view.clickText('Refresh')
  await view.clickText('Refresh')
  assert.equal(view.requests.filter(request => request.endpoint === 'plane-board-view').length, 2)
  assert.equal(dialog.querySelector('.bt-plane-board-refresh'), refresh)
  assert.equal(document.activeElement, refresh)
  assert.equal(refresh.getAttribute('aria-busy'), 'true')
  assert.match(dialog.textContent, /Second work item/u)

  await act(async () => finishRead(Response.json({ ok: false, error: { code: 'bot/refused', message: 'Plane refresh failed.' } })))
  assert.equal(document.querySelector('[role=dialog]'), dialog)
  assert.equal(refresh.hasAttribute('aria-busy'), false)
  assert.match(dialog.querySelector('[role=alert]').textContent, /Plane refresh failed/u)
  assert.match(dialog.textContent, /Second work item/u)

  await view.clickText('Refresh')
  await act(async () => finishRead(summary('New work item title')))
  assert.equal(document.querySelector('[role=dialog]'), dialog)
  assert.equal(dialog.querySelector('[role=alert]'), null)
  assert.match(dialog.textContent, /New work item title/u)
  assert.doesNotMatch(dialog.textContent, /Second work item/u)
})

test('partial Plane save refreshes the server snapshot, preserves the draft and blocks replay', async t => {
  const linked = project('board', 'Login')
  const scope = { kind: 'room', id: 'login' }
  const original = { id: 'item-a', identifier: 'LOGIN-1', title: 'Original title', stateId: 'todo', revision: 'r0', dependencies: [] }
  const changed = { ...original, revision: 'r1', dependencies: ['item-b'] }
  const states = [{ id: 'todo', name: 'To do', group: 'unstarted' }]
  let wrote = false
  const message = 'Some work item changes may already be saved. Review the updated board, then reopen the item before saving again.'
  const view = await fixture(t, ({ endpoint }) => {
    if (endpoint === 'plane-board-source') return reply({ kind: 'plane', project: linked })
    if (endpoint === 'plane-board-view') return reply({ project: linked, tasks: [wrote ? changed : original], releases: [], states })
    if (endpoint === 'plane-board-detail') return reply(wrote ? changed : original)
    assert.equal(endpoint, 'plane-board-command')
    assert.equal(wrote, false, 'the compound write must not be replayed')
    wrote = true
    return Response.json({ ok: false, error: { code: 'bot/refused', message, details: { planeCode: 'partial-write' } } })
  })
  await view.render(h(GroupBoardFixture, { scope, title: 'Login', close() {} }))
  await view.click('.bt-plane-work-list-item button')
  view.edit('.bt-plane-board-detail input[required]', 'Still my draft')
  await view.clickText('Save')
  assert.match(document.querySelector('.bt-plane-board-detail').textContent, /Some work item changes may already be saved/)
  assert.equal(document.querySelector('.bt-plane-board-detail input[required]').value, 'Still my draft')
  assert.equal(document.querySelector('.bt-plane-board-detail button[type=submit]').disabled, true)
  assert.equal(view.requests.filter(({ endpoint }) => endpoint === 'plane-board-view').length, 2)
  assert.equal(view.requests.filter(({ endpoint }) => endpoint === 'plane-board-detail').length, 2)
  await act(async () => document.querySelector('.bt-plane-board-detail form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })))
  assert.equal(view.requests.filter(({ endpoint }) => endpoint === 'plane-board-command').length, 1)
  await view.clickText('Back')
  await view.click('.bt-plane-work-list-item button')
  assert.equal(document.querySelector('.bt-plane-board-detail input[required]').value, 'Original title')
  assert.equal(document.querySelector('.bt-plane-board-detail button[type=submit]').disabled, false)
})

test('Plane work item layouts reuse the same data and date edits write to the opened item', async (t) => {
  const linked = project('board', 'Login')
  const scope = { kind: 'room', id: 'login' }
  const today = new Date().toISOString().slice(0, 10)
  const states = [{ id: 'todo', name: 'To do', group: 'unstarted' }]
  const task = { id: 'login', identifier: 'LOGIN-1', title: 'Login API', stateId: 'todo', startDate: today, targetDate: today, revision: 'task-1', dependencies: [] }
  const view = await fixture(t, ({ endpoint, payload }) => {
    if (endpoint === 'plane-board-source') return reply({ kind: 'plane', project: linked })
    if (endpoint === 'plane-board-view') return reply({ project: linked, tasks: [task], releases: [], states })
    if (endpoint === 'plane-board-detail') {
      assert.deepEqual(payload, { scope, expectedProjectId: 'board', type: 'tasks', id: task.id })
      return reply(task)
    }
    assert.equal(endpoint, 'plane-board-command')
    return reply({})
  })
  await view.render(h(GroupBoardFixture, { scope, title: 'Login', close() {} }))
  const options = { List: '.bt-plane-work-list-item button', Board: '.bt-plane-work-card', Calendar: '.bt-plane-work-calendar-event', Table: 'table tbody button', Timeline: '.bt-plane-work-timeline-event' }
  for (const [name, selector] of Object.entries(options)) {
    const content = document.querySelector('.bt-plane-board-content')
    if (name !== 'List') {
      content.scrollTop = 260
      await view.click('button[aria-label="Layout"]')
      await view.clickText(name)
    }
    assert.equal(content.scrollTop, 0, 'a new layout starts at the top')
    assert.ok(document.querySelector(selector), name)
    await view.click(selector)
    assert.equal(document.querySelector('input[required]').value, task.title)
    await view.clickText('Back')
  }
  assert.equal(view.requests.filter(({ endpoint }) => endpoint === 'plane-board-view').length, 1)
  assert.equal(view.requests.filter(({ endpoint }) => endpoint === 'plane-board-detail').length, 5)
  assert.equal(view.requests.some(({ endpoint }) => endpoint === 'plane-board-cycles'), false)

  await view.click(options.Timeline)
  view.edit('input[type=date]', '')
  await view.clickText('Save')
  const command = view.requests.find(({ endpoint }) => endpoint === 'plane-board-command')?.payload
  assert.equal(command?.type, 'task-update')
  assert.equal(command.expectedRevision, 'task-1')
  assert.equal(command.startDate, null)
  assert.equal(Object.hasOwn(command, 'targetDate'), false)
  assert.equal(window.localStorage.length, 0)
})

test('Plane cycle list loads on demand and updates dates and membership using the current revision', async (t) => {
  const linked = project('board', 'Login')
  const scope = { kind: 'room', id: 'login' }
  const tasks = [{ id: 'api', title: 'Login API' }, { id: 'ui', title: 'Login page' }]
  let cycle = { id: 'week', name: 'Week one', description: '', startDate: '2026-12-07', endDate: '2026-12-11', revision: 'cycle-1', taskIds: ['api'], totalItems: 1, completedItems: 0 }
  const view = await fixture(t, ({ endpoint, payload }) => {
    if (endpoint === 'plane-board-source') return reply({ kind: 'plane', project: linked })
    if (endpoint === 'plane-board-view') return reply({ project: linked, tasks, releases: [], states: [] })
    if (endpoint === 'plane-board-cycles') {
      assert.deepEqual(payload, { scope, expectedProjectId: linked.id })
      const { revision, taskIds, ...summary } = cycle
      return reply({ cycles: [summary] })
    }
    if (endpoint === 'plane-board-detail') {
      assert.deepEqual(payload, { scope, expectedProjectId: linked.id, type: 'cycles', id: cycle.id })
      return reply(cycle)
    }
    assert.equal(endpoint, 'plane-board-command')
    assert.equal(payload.expectedProjectId, linked.id)
    if (payload.type === 'cycle-update') {
      assert.equal(payload.expectedRevision, 'cycle-1')
      assert.deepEqual([payload.startDate, payload.endDate], [null, null])
      cycle = { ...cycle, startDate: null, endDate: null, revision: 'cycle-2' }
    } else if (payload.type === 'cycle-members') {
      assert.equal(payload.expectedRevision, 'cycle-2')
      assert.deepEqual(payload.add, ['ui'])
      assert.deepEqual(payload.remove, ['api'])
      cycle = { ...cycle, revision: 'cycle-3', taskIds: ['ui'] }
    } else {
      assert.equal(payload.type, 'cycle-create')
      assert.equal(payload.name, 'Week two')
      cycle = { id: 'week-two', name: payload.name, revision: 'new-cycle', taskIds: [] }
    }
    return reply(cycle)
  })
  await view.render(h(GroupBoardFixture, { scope, title: 'Login', close() {} }))
  assert.deepEqual(view.requests.map(({ endpoint }) => endpoint), ['plane-board-source', 'plane-board-view'])
  await view.clickText('Cycles')
  assert.match(document.body.textContent, /Week one.*0 of 1 completed/u)
  await view.clickText('Details')
  view.edit('input[type=date][value="2026-12-07"]', '')
  assert.equal(document.querySelector('button[type=submit]').disabled, true)
  view.edit('input[type=date][value="2026-12-11"]', '')
  await view.clickText('Save')
  await view.click('label:has(input[type=checkbox]:checked) input')
  await view.click('.bt-set-card > label:has(input[type=checkbox]):nth-of-type(2) input')
  await view.clickText('Save work items')
  assert.equal([...document.querySelectorAll('label:has(input:checked)')].at(-1)?.textContent, 'Login page')
  await view.clickText('Back')
  assert.match(document.body.textContent, /Week one.*Unscheduled/u)
  await view.clickText('New cycle')
  view.edit('input[required]', 'Week two')
  await view.clickText('Create cycle')
  assert.equal(document.querySelector('input[required]').value, 'Week two')
  assert.equal(document.querySelectorAll('input[type=checkbox]').length, 2)
  assert.equal(window.localStorage.length, 0)
})

test('a failed Plane cycle request leaves work item views available', async (t) => {
  const linked = project('board', 'Login')
  const view = await fixture(t, ({ endpoint }) => {
    if (endpoint === 'plane-board-source') return reply({ kind: 'plane', project: linked })
    if (endpoint === 'plane-board-cycles') {
      return Response.json({ ok: false, error: { code: 'bot/refused', message: 'Plane cycles unavailable.' } })
    }
    return reply({ project: linked, tasks: [{ id: 'api', title: 'Login API' }], releases: [], states: [] })
  })
  await view.render(h(GroupBoardFixture, { scope: { kind: 'room', id: 'login' }, title: 'Login', close() {} }))
  await view.clickText('Cycles')
  assert.match(document.querySelector('[role=alert]').textContent, /Plane cycles unavailable/u)
  await view.clickText('Work items')
  assert.match(document.body.textContent, /Login API/u)
  assert.equal(document.querySelector('[role=alert]'), null)
})

test('group settings can explicitly clear an unavailable association with no bound Plane projects', async (t) => {
  let unavailable = true
  const view = await fixture(t, ({ payload }) => {
    if (payload.projectId === null) unavailable = false
    return reply({ projectId: null, projects: [], unavailable })
  })
  await view.render(h(PlaneSessionPicker, { sessionId: 'group', label: 'Associate a Plane project', openSettings() {} }))
  assert.match(document.body.textContent, /Unavailable Plane project/u)
  await view.clickText('Clear Plane association')
  assert.deepEqual(view.requests.find(({ payload }) => Object.hasOwn(payload, 'projectId'))?.payload, { sessionId: 'group', projectId: null })
  assert.doesNotMatch(document.body.textContent, /Unavailable Plane project/u)
})

test('unresolved group board source never opens the local board', async (t) => {
  const view = await fixture(t, () => Response.json({ ok: false, error: { code: 'bot/refused', message: 'Plane source unavailable.' } }))
  await view.render(h(GroupBoardFixture, { scope: { kind: 'room', id: 'unknown' }, title: 'Unknown source', close() {} }))
  assert.deepEqual(view.requests.map(request => request.endpoint), ['plane-board-source'])
  assert.match(document.body.textContent, /Plane source unavailable/u)
  assert.equal(window.localStorage.length, 0)
})

test('the global Plane entry chooses a group before reading its project binding', async (t) => {
  const linked = project('board', 'Team board')
  const rooms = [{ id: 'first', name: 'First group' }, { id: 'second', name: 'Second group' }]
  const view = await fixture(t, ({ endpoint }) => reply(endpoint === 'plane-board-source'
    ? { kind: 'plane', project: linked }
    : { project: linked, tasks: [], releases: [], states: [] }))
  function Workspace() {
    const [roomId, pick] = useState(null)
    return h(PlaneBoardEntry, { roomId, rooms, pick, close() {} })
  }
  await view.render(h(Workspace))
  assert.deepEqual(view.requests, [])
  await view.click('button[aria-label="Choose a group"]')
  await view.clickText('Second group')
  assert.deepEqual(view.requests.map(({ endpoint, payload }) => [endpoint, payload.scope]), [
    ['plane-board-source', { kind: 'room', id: 'second' }],
    ['plane-board-view', { kind: 'room', id: 'second' }],
  ])
  assert.match(document.querySelector('[role=dialog]').textContent, /Plane board · Team board/u)
})

test('an unbound group offers its settings without opening the retired local board', async (t) => {
  const scope = { kind: 'room', id: 'without-project' }
  const configured = []
  const view = await fixture(t, () => reply({ kind: 'local' }))
  await view.render(h(GroupBoardFixture, { scope, title: 'Group', close() {}, configure: id => configured.push(id) }))
  assert.deepEqual(view.requests.map(request => request.endpoint), ['plane-board-source'])
  assert.match(document.querySelector('[role=dialog]').textContent, /Associate a Plane project/u)
  await view.clickText('Group settings')
  assert.deepEqual(configured, ['without-project'])
  await view.render(h(GroupBoardFixture, { scope, title: 'Group', close() {}, readOnly: true, configure: id => configured.push(id) }))
  assert.equal([...document.querySelectorAll('button')].some(node => node.textContent === 'Group settings'), false)
})

test('a pending group board stays dismissible and cancels its source request on close', async (t) => {
  let pendingSignal
  const view = await fixture(t, (request, signal) => {
    assert.equal(request.endpoint, 'plane-board-source')
    pendingSignal = signal
    return new Promise(() => {})
  })
  function Workspace() {
    const [open, setOpen] = useState(true)
    return h('div', null,
      h('button', { type: 'button' }, 'Open another conversation'),
      open ? h(GroupBoardFixture, { scope: { kind: 'room', id: 'slow-group' }, title: 'Group', close: () => setOpen(false) }) : null)
  }
  await view.render(h(Workspace))
  const dialog = document.querySelector('[role=dialog]')
  assert.match(dialog.textContent, /Loading/u)
  assert.equal(dialog.getAttribute('aria-modal'), 'true')
  await view.click('[role=dialog] button[aria-label="Close"]')
  assert.equal(document.querySelector('[role=dialog]'), null)
  assert.equal(pendingSignal.aborted, true)
})

test('a conversation change leaves no detached board portal behind', async (t) => {
  let pendingSignal
  const view = await fixture(t, (_request, signal) => {
    pendingSignal = signal
    return new Promise(() => {})
  })
  await view.render(h(GroupBoardFixture, { scope: { kind: 'room', id: 'previous-group' }, title: 'Group', close() {} }))
  const live = document.querySelector('[data-bt-dialog-mask]')
  assert.equal(live?.parentNode, document.body)

  await view.render(h('main', null, 'Another conversation'))
  assert.equal(pendingSignal.aborted, true)
  assert.equal(document.querySelector('[data-bt-dialog-mask]'), null)
})

test('closing a populated Plane board dismisses it even while its parent stays mounted', async (t) => {
  const linked = project('board', 'Team board')
  let closed = 0
  const view = await fixture(t, ({ endpoint }) => reply(endpoint === 'plane-board-source'
    ? { kind: 'plane', project: linked }
    : { project: linked, tasks: [], releases: [], states: [] }))
  function Workspace() {
    const [open, setOpen] = useState(true)
    return open ? h(GroupBoardFixture, { scope: { kind: 'room', id: 'linked-group' }, title: 'Group', close() { closed++; setOpen(false) } }) : h('main', null, 'Group')
  }
  await view.render(h(Workspace))
  assert.match(document.querySelector('[role=dialog]').textContent, /Plane board · Team board/u)
  await view.click('[role=dialog] button[aria-label="Close"]')
  assert.equal(closed, 1)
  assert.equal(document.querySelector('[data-bt-dialog-mask]'), null)
  assert.equal(document.querySelector('[role=dialog]'), null)
})

test('Plane board restores the same cancelled work item and assigns it to a later release', async (t) => {
  const linked = project('board', 'Login')
  const states = [{ id: 'todo', name: 'To do', group: 'unstarted' }, { id: 'cancelled', name: 'Cancelled', group: 'cancelled' }]
  let task = { id: 'captcha', identifier: 'LOGIN-3', title: 'Graphical captcha', description: '', stateId: 'cancelled', statusGroup: 'cancelled', priority: 'high', revision: 'task-1', dependencies: [] }
  let release = { id: 'v4', name: 'v4', description: '', status: 'planned', taskIds: [], revision: 'release-1' }
  const view = await fixture(t, ({ endpoint, payload }) => {
    if (endpoint === 'plane-board-source') return reply({ kind: 'plane', project: linked })
    if (endpoint === 'plane-board-view') {
      assert.equal(payload.summary, true)
      const { revision: taskRevision, dependencies, ...taskSummary } = task
      const { revision: releaseRevision, taskIds, ...releaseSummary } = release
      return reply({ project: linked, tasks: [taskSummary], releases: [releaseSummary], states })
    }
    if (endpoint === 'plane-board-detail') return reply(payload.type === 'tasks' ? task : release)
    assert.equal(endpoint, 'plane-board-command')
    if (payload.type === 'task-update') task = { ...task, stateId: payload.stateId, revision: 'task-2' }
    if (payload.type === 'release-members') release = { ...release, taskIds: payload.add, revision: 'release-2' }
    return reply({})
  })
  await view.render(h(GroupBoardFixture, { scope: { kind: 'room', id: 'login' }, title: 'Login', close() {} }))
  await view.clickText('Details')
  await view.click('button[aria-label="Status"]')
  await view.clickText('To do')
  await view.clickText('Save')
  await view.clickText('Releases')
  await view.clickText('Details')
  await view.click('input[type=checkbox]')
  await view.clickText('Save work items')
  const commands = view.requests.filter(({ endpoint }) => endpoint === 'plane-board-command').map(({ payload }) => payload)
  assert.deepEqual(commands.map(entry => [entry.type, entry.expectedProjectId]), [['task-update', 'board'], ['release-members', 'board']])
  assert.equal(commands[0].taskId, 'captcha')
  assert.equal(commands[0].stateId, 'todo')
  assert.equal(commands[1].releaseId, 'v4')
  assert.deepEqual(commands[1].add, ['captcha'])
})

test('a late Plane summary for the previous group cannot replace the selected group or its detail scope', async t => {
  const rooms = [{ id: 'room-a', name: 'Group A' }, { id: 'room-b', name: 'Group B' }]
  const projects = { 'room-a': project('a', 'Project A'), 'room-b': project('b', 'Project B') }
  const task = title => ({ id: 'same-id', identifier: 'TASK-1', title, revision: 'rev-1', dependencies: [] })
  const summary = (linked, title) => reply({ project: linked, tasks: [task(title)], states: [], releases: [] })
  let pending
  let pendingSignal
  const view = await fixture(t, ({ endpoint, payload }, signal) => {
    const linked = projects[payload.scope.id]
    if (endpoint === 'plane-board-source') return reply({ kind: 'plane', project: linked })
    if (endpoint === 'plane-board-detail') {
      assert.equal(payload.expectedProjectId, linked.id)
      return reply(task('Detail from B'))
    }
    assert.equal(endpoint, 'plane-board-view')
    assert.equal(payload.summary, true)
    if (linked.id === 'b') return summary(linked, 'Current B work')
    pendingSignal = signal
    return new Promise(resolve => { pending = resolve })
  })
  await view.render(h(PlaneBoardEntry, { rooms, roomId: 'room-a', close() {} }))
  assert.ok(pending)
  await view.render(h(PlaneBoardEntry, { rooms, roomId: 'room-b', close() {} }))
  const dialog = () => document.querySelector('[role=dialog]')
  assert.match(dialog().textContent, /Project B.*Current B work/u)
  assert.equal(pendingSignal.aborted, true)
  // The fixture intentionally returns a valid old response even after its signal aborted.
  await act(async () => pending(summary(projects['room-a'], 'Late A work')))
  assert.match(dialog().textContent, /Project B.*Current B work/u)
  assert.doesNotMatch(dialog().textContent, /Late A work/u)
  await view.clickText('Details')
  assert.deepEqual(view.requests.at(-1), {
    endpoint: 'plane-board-detail',
    payload: { scope: { kind: 'room', id: 'room-b' }, expectedProjectId: 'b', type: 'tasks', id: 'same-id' },
  })
  assert.equal(document.querySelector('input[required]').value, 'Detail from B')
})
