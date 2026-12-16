// Exercise the built renderer and real pointer/scroll behavior without a live account.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const requirePlugin = createRequire(new URL('../../ds-bot/package.json', import.meta.url))
const { chromium } = requirePlugin('playwright-core')
const dist = fileURLToPath(new URL('../ui/dist/', import.meta.url))
const origin = 'http://ds-bot-turn-fixture.test'

test('the built turn rail jumps beyond the mounted tail and stays scoped after switching and reload', async t => {
  const executablePath = process.env.DSB_TEST_CHROMIUM
  assert.ok(executablePath && existsSync(resolve(dist, 'index.html')), 'Set DSB_TEST_CHROMIUM and build the production renderer')
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1320, height: 760 }, locale: 'en-US' })
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const bot = { id: 'chief', name: 'Chief', sessionId: 'home', parts: [], avatar: { shape: 'whale', color: 'blue' } }
  const rooms = [
    { id: 'group-a', name: 'Long history fixture A', sessionId: 'group-a', ownParts: ['part-a-old', 'part-a-live'], members: ['chief'], admin: 'chief' },
    { id: 'group-b', name: 'Switch history fixture B', sessionId: 'group-b', ownParts: ['part-b-live'], members: ['chief'], admin: 'chief' },
  ]
  const state = {
    revision: 1, modelsKey: 'fixture', mainBotId: 'chief', mainBotIds: ['chief'], browser: false, agents: [],
    workspaceId: 'fixture-ws', model: 'fixture/demo', defaultModel: 'fixture/demo',
    questions: {}, views: {}, closedCards: {}, sideChats: {}, api: null,
    exchangeTurns: {}, privateArchives: [], secretRequests: {}, connectorRequests: {}, mailRequests: {},
    approvalReviews: [], im: { connections: [], platforms: [] }, computer: { enabled: false },
    secretStore: { mode: 'plain', locked: false }, secrets: [], capabilities: [],
    bots: [bot], rooms, models: [], sections: [], prefs: { theme: 'deepseek' },
  }
  const item = (sessionId, seq, iid) => ({
    kind: 'user', id: String(seq), seq, turn: seq, sessionId, durable: true, time: 1700000000000 + iid,
    text: sessionId + ' turn ' + seq,
  })
  const histories = new Map([
    ['group-a', [
      ...Array.from({ length: 8 }, (_, i) => item('part-a-old', i + 1, i)),
      ...Array.from({ length: 130 }, (_, i) => item('part-a-live', i + 1, 8 + i)),
      { ...item('part-a-live', 131, 139), pendingClaimed: true },
    ]],
    ['group-b', Array.from({ length: 3 }, (_, i) => item('part-b-live', i + 1, i))],
  ])
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    if (url.pathname === '/api/ui-plugins/manifest') return route.fulfill({ json: { plugins: [] } })
    if (url.pathname === '/api/bot') {
      const { endpoint, payload } = route.request().postDataJSON()
      let value = {}
      if (endpoint === 'state') value = state
      if (endpoint === 'plane-session-context') value = { projects: [], projectId: null }
      if (endpoint === 'room-chat') {
        const items = histories.get(payload.roomId)
        assert.ok(items, 'unexpected room requested')
        value = { items, cursor: null, tip: { sessionId: items.at(-1).sessionId, seq: items.at(-1).seq } }
      }
      return route.fulfill({ json: { ok: true, value } })
    }
    if (url.pathname.startsWith('/api/bot/')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' })
    const file = resolve(dist, url.pathname.slice(1) || 'index.html')
    const rel = relative(dist, file)
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep) || !existsSync(file)) return route.fulfill({ status: 404 })
    return route.fulfill({ path: file })
  })

  const rail = page.getByRole('navigation', { name: 'Turn navigation' })
  const row = (part, seq) => page.locator('[data-bt-message-session="' + part + '"][data-bt-message-id="event:' + seq + '"][data-bt-message-role="prompt"]')
  const selected = mark => mark.getAttribute('aria-current')
  const choose = key => page.getByText(key, { exact: true }).first().click()
  const checkJump = async (mark, part, seq) => {
    await mark.click()
    await row(part, seq).and(page.locator('.bt-message-jump')).waitFor({ state: 'visible' })
    await page.waitForFunction(([part, seq]) => {
      const hit = document.querySelector('.bt-message-jump[data-bt-message-session="' + part + '"][data-bt-message-id="event:' + seq + '"]')
      const bounds = hit?.getBoundingClientRect()
      return bounds && bounds.top >= 60 && bounds.bottom <= window.innerHeight
    }, [part, seq])
    await mark.evaluate(node => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { observer.disconnect(); reject(new Error('clicked turn did not become current')) }, 3000)
      const observe = () => {
        if (node.getAttribute('aria-current') !== 'true') return
        clearTimeout(timeout)
        observer.disconnect()
        resolve()
      }
      const observer = new MutationObserver(observe)
      observer.observe(node, { attributes: true, attributeFilter: ['aria-current'] })
      observe()
    }))
    assert.equal(await selected(mark), 'true')
    assert.equal(await page.locator('.bt-message-jump').count(), 1, 'the previous part is no longer highlighted')
  }
  await page.goto(origin, { waitUntil: 'domcontentloaded' })
  await choose('Long history fixture A')
  await rail.waitFor()
  assert.equal(await rail.getByRole('button').count(), 138)
  assert.equal(await rail.locator('[data-turn="131"]').count(), 0, 'uncommitted prompt does not create a navigation target')
  assert.equal(await row('part-a-old', 1).count(), 0, 'the first part is outside the mounted transcript tail')
  await checkJump(rail.locator('[data-turn="1"]').first(), 'part-a-old', 1)
  await checkJump(rail.locator('[data-turn="1"]').last(), 'part-a-live', 1)
  await checkJump(rail.locator('[data-turn="130"]'), 'part-a-live', 130)

  await choose('Switch history fixture B')
  await rail.locator('[data-turn="3"]').waitFor()
  await page.waitForFunction(() => document.querySelectorAll('nav[aria-label="Turn navigation"] button').length === 3)
  assert.equal(await row('part-a-live', 130).count(), 0, 'last room does not leak mounted message content')
  await checkJump(rail.locator('[data-turn="1"]'), 'part-b-live', 1)

  await page.reload({ waitUntil: 'domcontentloaded' })
  await choose('Switch history fixture B')
  await rail.locator('[data-turn="3"]').waitFor()
  assert.equal(await rail.getByRole('button').count(), 3)
  assert.equal(await page.locator('.bt-message-jump').count(), 0, 'stale jump state is not replayed on reload')
  await checkJump(rail.locator('[data-turn="2"]'), 'part-b-live', 2)
  assert.deepEqual(errors, [])
})
