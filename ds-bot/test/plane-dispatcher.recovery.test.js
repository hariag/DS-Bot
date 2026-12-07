import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { install } from '../src/host/plane-dispatcher.js'

test('lastError clears after a transient fetch failure recovers', async () => {
  const home = mkdtempSync(join(tmpdir(), 'plane-dispatcher-'))
  try {
    const dir = join(home, 'plane-dispatcher')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      enabled: true, mode: 'shadow', tickMs: 10_000_000, planePollMs: 1,
      baseUrl: 'https://fake', workspace: 'workspace', projectId: 'project', tokenName: 'TEST_TOKEN', roles: {},
    }))
    const states = { results: [{ id: 'done', group: 'completed' }] }
    const issues = { results: [], next_page_results: false }
    let calls = 0
    const originalFetch = globalThis.fetch
    globalThis.fetch = async url => {
      calls += 1
      if (calls === 1) throw new Error('fetch failed')
      return { ok: true, json: async () => (String(url).includes('/states/') ? states : issues) }
    }
    try {
      const rt = { home, secretValue: () => 'x', onHomeDrain: () => {}, workView: () => ({}), findBot: () => undefined, coordDb: {}, kickScheduler: async () => {} }
      install(rt)
      await rt.planeDispatcherTick()
      const first = JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'))
      assert.equal(first.lastError, 'fetch failed')
      await rt.planeDispatcherTick()
      const second = JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'))
      assert.equal(second.lastError, null)
      assert.ok(second.lastPlaneOkAt)
      assert.ok(second.lastErrorAt)
    } finally {
      globalThis.fetch = originalFetch
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('aborted response body read reports timeout error instead of invalid Plane response JSON', async () => {
  const home = mkdtempSync(join(tmpdir(), 'plane-dispatcher-'))
  try {
    const dir = join(home, 'plane-dispatcher')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      enabled: true, mode: 'shadow', tickMs: 10_000_000, planePollMs: 1,
      baseUrl: 'https://fake', workspace: 'workspace', projectId: 'project', tokenName: 'TEST_TOKEN', roles: {},
    }))
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError') },
    })
    try {
      const rt = { home, secretValue: () => 'x', onHomeDrain: () => {}, workView: () => ({}), findBot: () => undefined, coordDb: {}, kickScheduler: async () => {} }
      install(rt)
      await rt.planeDispatcherTick()
      const status = JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'))
      assert.equal(status.lastError, 'fetch failed (TimeoutError)')
    } finally {
      globalThis.fetch = originalFetch
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('malformed JSON body without abort still reports invalid Plane response JSON', async () => {
  const home = mkdtempSync(join(tmpdir(), 'plane-dispatcher-'))
  try {
    const dir = join(home, 'plane-dispatcher')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      enabled: true, mode: 'shadow', tickMs: 10_000_000, planePollMs: 1,
      baseUrl: 'https://fake', workspace: 'workspace', projectId: 'project', tokenName: 'TEST_TOKEN', roles: {},
    }))
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => { throw new SyntaxError('Unexpected token <') },
    })
    try {
      const rt = { home, secretValue: () => 'x', onHomeDrain: () => {}, workView: () => ({}), findBot: () => undefined, coordDb: {}, kickScheduler: async () => {} }
      install(rt)
      await rt.planeDispatcherTick()
      const status = JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'))
      assert.equal(status.lastError, 'invalid Plane response JSON')
    } finally {
      globalThis.fetch = originalFetch
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('plane-states GET retries once on transient ECONNRESET and clears lastError', async () => {
  const home = mkdtempSync(join(tmpdir(), 'plane-dispatcher-'))
  try {
    const dir = join(home, 'plane-dispatcher')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      enabled: true, mode: 'shadow', tickMs: 10_000_000, planePollMs: 1,
      baseUrl: 'https://fake', workspace: 'workspace', projectId: 'project', tokenName: 'TEST_TOKEN', roles: {},
    }))
    const states = { results: [{ id: 'done', group: 'completed' }] }
    const issues = { results: [], next_page_results: false }
    let stateCalls = 0
    const originalFetch = globalThis.fetch
    globalThis.fetch = async url => {
      if (String(url).includes('/states/')) {
        stateCalls += 1
        if (stateCalls === 1) {
          throw Object.assign(new Error('fetch failed'), {
            cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
          })
        }
        return { ok: true, json: async () => states }
      }
      return { ok: true, json: async () => issues }
    }
    try {
      const rt = { home, secretValue: () => 'x', onHomeDrain: () => {}, workView: () => ({}), findBot: () => undefined, coordDb: {}, kickScheduler: async () => {} }
      install(rt)
      await rt.planeDispatcherTick()
      const status = JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'))
      assert.equal(stateCalls, 2)
      assert.equal(status.lastError, null)
      assert.ok(status.lastPlaneOkAt)
    } finally {
      globalThis.fetch = originalFetch
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
