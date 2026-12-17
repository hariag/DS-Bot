import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const PLUGIN = fileURLToPath(new URL('../..', import.meta.url))

test('bottom queue stays above input, hides internal mail, and resets across group parts', async (t) => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: PLUGIN,
      contents: `
        import { createElement as h } from 'react'
        import { createRoot } from 'react-dom/client'
        import { QUEUE_CSS, SessionQueueDock } from './src/client/queue-dock.js'
        import { DSH_CONVERSATION_CSS } from './src/client/styles-dsh.js'
        const style = document.createElement('style')
        style.textContent = QUEUE_CSS + DSH_CONVERSATION_CSS
        document.head.append(style)
        const row = (id, kind, text) => ({ id, source: { kind }, content: [{ type: 'text', text }] })
        const queues = {
          first: [row('same', 'user', 'first-chat prompt'), row('internal', 'bot', 'internal handoff')],
          second: [row('same', 'user', 'second-chat prompt')],
          empty: [row('internal', 'bot', 'internal handoff')],
        }
        const root = createRoot(document.querySelector('main'))
        window.showSession = sessionId => root.render(h(SessionQueueDock, {
          sessionId,
          useRoster: pick => pick({ ready: true, rooms: [{ sessionId: 'first', parts: ['second', 'empty'] }] }),
          useSession: pick => pick({ subagent: null, running: true }),
          useSessionQueues: pick => pick(queues),
        }))
        showSession('first')
      `,
    },
    bundle: true, platform: 'browser', format: 'iife', write: false, logLevel: 'silent',
  })
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DSB_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 390, height: 640 } })
  await page.setContent(`<main></main><textarea aria-label="Composer"></textarea>
    <section class="timeline-dock" id="done"><div class="timeline-dock-bar" data-status="done">Finished</div></section>
    <section class="timeline-dock" id="active"><div class="timeline-dock-bar" data-status="active">Active</div></section>
    <section class="timeline-dock" id="blocked"><div class="timeline-dock-bar" data-status="blocked">Blocked</div></section>`)
  await page.addScriptTag({ content: outputFiles[0].text })

  const dock = page.locator('[data-queue-dock]')
  await dock.getByText('first-chat prompt').waitFor()
  assert.equal(await dock.getByText('internal handoff').count(), 0)
  assert.equal(await page.locator('#done').isVisible(), false)
  assert.equal(await page.locator('#active').isVisible(), true)
  assert.equal(await page.locator('#blocked').isVisible(), true)
  for (const width of [390, 1160]) {
    await page.setViewportSize({ width, height: 640 })
    const [queueBox, composerBox] = await Promise.all([dock.boundingBox(), page.getByRole('textbox', { name: 'Composer' }).boundingBox()])
    assert.ok(queueBox.y + queueBox.height <= composerBox.y + 12, 'queuing must not cover the composer')
    assert.ok(queueBox.x >= 0 && queueBox.x + queueBox.width <= width, 'queue stays inside viewport')
  }

  await dock.getByRole('button', { name: 'Edit queued message' }).click()
  await dock.locator('textarea').waitFor()
  await page.evaluate(() => window.showSession('second'))
  await dock.getByText('second-chat prompt').waitFor()
  assert.equal(await dock.locator('textarea').count(), 0)
  assert.equal(await dock.getByText('first-chat prompt').count(), 0)
  await page.evaluate(() => window.showSession('empty'))
  await dock.waitFor({ state: 'detached' })
})

test('the styled bottom queue fits a narrow composer, drains, and hides only completed timeline activity', async t => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import { createElement as h } from 'react'
        import { createRoot } from 'react-dom/client'
        import { QueueDock, QUEUE_CSS } from './src/client/queue-dock.js'
        import { DSH_CONVERSATION_CSS } from './src/client/styles-dsh.js'
        const style = document.createElement('style')
        style.textContent = QUEUE_CSS + DSH_CONVERSATION_CSS
        document.head.append(style)
        const root = createRoot(document.getElementById('queue'))
        globalThis.renderQueue = function (text) {
          root.render(h(QueueDock, {
            useSession: select => select({ running: true, pendingSubmissions: [] }),
            useProjection: () => ({ 'next-turn': text ? [{ id: 'q-1', source: { kind: 'user' }, content: [{ type: 'text', text }] }] : [] }),
            actions: { reportError() {} }, updateQueue: async () => ({ ok: true }),
          }))
        }
      `,
      resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
    },
    bundle: true, write: false, format: 'iife', platform: 'browser', logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const executablePath = process.env.DSB_TEST_CHROMIUM || process.env.BROWSER_EXECUTABLE_PATH
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent(`<!doctype html><style>
    body{margin:0}
    #composer{box-sizing:border-box;display:flex;flex-direction:column;gap:14px;margin:auto;max-width:748px;padding:12px}
    textarea{width:100%;box-sizing:border-box}
  </style><main id="composer"><div class="timeline-dock"><div class="timeline-dock-bar" data-status="running">Running task</div></div>
  <div id="queue"></div><textarea aria-label="Message"></textarea></main>`)
  await page.addScriptTag({ content: outputFiles[0].text })
  const dock = page.locator('.bt-queue-dock')
  const composer = page.locator('#composer')
  const input = page.getByRole('textbox', { name: 'Message' })
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 720 })
    await page.evaluate(() => globalThis.renderQueue('Waiting to send ' + 'a long queued message '.repeat(90)))
    await dock.waitFor({ state: 'visible' })
    const [outer, queued, textbox] = await Promise.all([composer.boundingBox(), dock.boundingBox(), input.boundingBox()])
    assert.ok(queued.x >= outer.x && queued.x + queued.width <= outer.x + outer.width, `queue must fit at ${width}px`)
    assert.ok(queued.y < textbox.y, 'queue remains immediately above the bottom input')
    await page.evaluate(() => globalThis.renderQueue(null))
    await dock.waitFor({ state: 'detached' })
    assert.ok(await input.isVisible())
  }
  assert.ok(await page.locator('.timeline-dock').isVisible())
  await page.locator('.timeline-dock-bar').evaluate(el => { el.dataset.status = 'done' })
  await page.locator('.timeline-dock').waitFor({ state: 'hidden' })
  assert.ok(await input.isVisible())
})
