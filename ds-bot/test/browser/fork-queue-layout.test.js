import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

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

test('the styled bottom queue fits a narrow composer, drains, and hides only completed timeline activity', async t => {
  const executablePath = process.env.BROWSER_EXECUTABLE_PATH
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
