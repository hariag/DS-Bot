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
