import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { appearanceCss } from '../../src/client/appearance.js'
import { parseColor } from '../../src/client/skin.js'
import { DSH_SHELL_CSS } from '../../src/client/styles-dsh.js'
import { SHELL_CSS } from '../../src/client/styles.js'
import { allThemes, themeCss } from '../../src/client/themes.js'

// Use the visible shell contract. Compiled stylesheet names and how a DSH
// release registers CSS are private. The host consumes the inherited base
// colour, while only DS Bot supplies the fullscreen override under test.
const hostCss = `
[data-rightbar-col], [data-sidebar-right-panel] { background: transparent }
[data-dockkit-host="dock"] [data-dockkit-pane], [data-dockkit-empty],
[data-dockkit-float], .code-banner { background-color: var(--dsw-alias-bg-base) }
.code-banner { position: sticky; top: 0 }
`

const hexToRgb = (hex) => {
  const { r, g, b } = parseColor(hex)
  return `rgb(${r}, ${g}, ${b})`
}

async function launchBrowser() {
  const options = { headless: true, ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}) }
  try {
    return await chromium.launch(options)
  } catch (error) {
    if (process.env.BROWSER_EXECUTABLE_PATH) throw error
    return chromium.launch({ channel: 'chrome', headless: true }).catch(() => { throw error })
  }
}

test('fullscreen DSH rightbar preview renders strictly opaque over custom background and translucent skins in light and dark themes (#3917)', async (t) => {
  let browser
  try {
    browser = await launchBrowser()
  } catch (error) {
    if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) {
      t.skip('Chromium or Chrome is required for the fullscreen rightbar check')
      return
    }
    throw error
  }
  t.after(() => browser.close())

  const theme = allThemes().deepseek
  const customAppearance = { background: { kind: 'color', color: '#224488', surface: 80 } }
  const dsBotCss = [
    SHELL_CSS,
    DSH_SHELL_CSS,
    themeCss(theme),
    appearanceCss({ appearance: customAppearance, theme }),
  ].join('\n')

  const tab = await browser.newPage({ viewport: { width: 1280, height: 800 } })

  for (const [label, dshAfterDsBot] of [['DSH before DS Bot', false], ['DSH after DS Bot', true]]) {
    const styleTags = (dshAfterDsBot ? [dsBotCss, hostCss] : [hostCss, dsBotCss])
      .map(css => `<style>${css}</style>`).join('')

    await tab.setContent(`<!doctype html><html><head>${styleTags}</head>
      <body style="--dsw-alias-bg-base: transparent">
        <div id="frame">
          <div id="center">Chat message underneath</div>
          <div data-rightbar-col id="col">
            <div data-sidebar-right-panel="push" data-sidebar-right-open="true" id="panel">
              <div data-dockkit-surface="true">
                <div data-dockkit-host="dock" data-dockkit-column="0">
                  <section data-dockkit-pane="p1" id="pane">
                    <div class="code-banner" id="banner">js</div>
                  </section>
                </div>
                <div data-dockkit-empty id="empty"></div>
                <div data-dockkit-host="float">
                  <section data-dockkit-float="f1" id="float"></section>
                </div>
              </div>
            </div>
          </div>
        </div>
      </body></html>`)

    const inspect = () => tab.evaluate(() => {
      const bg = id => getComputedStyle(document.getElementById(id)).backgroundColor
      const base = id => getComputedStyle(document.getElementById(id)).getPropertyValue('--dsw-alias-bg-base').trim()
      return {
        frameBg: bg('frame'),
        colBg: bg('col'),
        panelBg: bg('panel'),
        paneBg: bg('pane'),
        emptyBg: bg('empty'),
        bannerBg: bg('banner'),
        floatBg: bg('float'),
        centerBase: base('center'),
        paneBase: base('pane'),
      }
    })

    for (const [modeName, dark, expectedHex] of [
      ['light', false, theme.light.bg],
      ['dark', true, theme.dark.bg],
    ]) {
      const expectedRgb = hexToRgb(expectedHex)
      await tab.evaluate((isDark) => {
        document.body.toggleAttribute('data-ds-dark-theme', isDark)
        document.body.style.setProperty('--dsw-alias-bg-base', 'transparent')
        document.body.style.removeProperty('--bt-skin-main')
        const frame = document.getElementById('frame')
        const panel = document.getElementById('panel')
        frame.removeAttribute('data-rightbar-fullscreen')
        frame.removeAttribute('data-rightbar-collapsed')
        panel.setAttribute('data-sidebar-right-panel', 'push')
        panel.setAttribute('data-sidebar-right-open', 'true')
      }, dark)

      // 1. Push mode: main frame and side-by-side rightbar keep transparent base for custom background wash.
      const push = await inspect()
      assert.equal(push.frameBg, 'rgba(0, 0, 0, 0)', `${label} ${modeName} push: frame stays transparent`)
      assert.equal(push.paneBg, 'rgba(0, 0, 0, 0)', `${label} ${modeName} push: side-by-side pane stays transparent`)

      // 2. Fullscreen slide-in (panel switches to fullscreen before AppFrame sets data-rightbar-fullscreen).
      await tab.evaluate(() => {
        document.getElementById('panel').setAttribute('data-sidebar-right-panel', 'fullscreen')
      })
      const entering = await inspect()
      assert.equal(entering.frameBg, 'rgba(0, 0, 0, 0)', `${label} ${modeName} entering: main frame stays transparent`)
      assert.equal(entering.paneBg, expectedRgb, `${label} ${modeName} entering: docked pane is strictly opaque`)
      assert.equal(entering.emptyBg, expectedRgb, `${label} ${modeName} entering: empty host is strictly opaque`)
      assert.equal(entering.bannerBg, expectedRgb, `${label} ${modeName} entering: sticky code banner is strictly opaque`)
      assert.equal(entering.panelBg, 'rgba(0, 0, 0, 0)', `${label} ${modeName} entering: .panel wrapper stays transparent`)

      // 3. Settled fullscreen (AppFrame sets data-rightbar-fullscreen="true").
      await tab.evaluate(() => {
        document.getElementById('frame').setAttribute('data-rightbar-fullscreen', 'true')
      })
      const settled = await inspect()
      assert.equal(settled.frameBg, 'rgba(0, 0, 0, 0)', `${label} ${modeName} settled: main frame keeps transparent base`)
      assert.equal(settled.centerBase, 'transparent', `${label} ${modeName} settled: chat base is unchanged`)
      assert.equal(settled.paneBase, expectedHex, `${label} ${modeName} settled: descendants inherit the theme base`)
      assert.equal(settled.colBg, expectedRgb, `${label} ${modeName} settled: rightbarCol is strictly opaque`)
      assert.equal(settled.paneBg, expectedRgb, `${label} ${modeName} settled: docked pane is strictly opaque`)
      assert.equal(settled.emptyBg, expectedRgb, `${label} ${modeName} settled: empty host is strictly opaque`)
      assert.equal(settled.bannerBg, expectedRgb, `${label} ${modeName} settled: sticky code banner is strictly opaque`)
      assert.equal(settled.panelBg, 'rgba(0, 0, 0, 0)', `${label} ${modeName} settled: .panel wrapper stays transparent`)
      assert.equal(parseColor(settled.floatBg)?.a, 1, `${label} ${modeName} settled: floating pane stays opaque`)

      // 4. Translucent third-party skin (--dsw-alias-bg-base rgba 0.4 + --bt-skin-main 0.7): fullscreen still alpha = 1.
      await tab.evaluate((isDark) => {
        document.body.style.setProperty('--dsw-alias-bg-base', isDark ? 'rgba(20, 20, 20, 0.4)' : 'rgba(252, 252, 252, 0.4)')
        document.body.style.setProperty('--bt-skin-main', isDark ? '#141414b3' : '#fcfcfcb3')
      }, dark)
      const skinned = await inspect()
      assert.equal(skinned.paneBg, expectedRgb, `${label} ${modeName} skin: fullscreen pane stays alpha=1`)
      assert.equal(skinned.bannerBg, expectedRgb, `${label} ${modeName} skin: sticky banner stays alpha=1`)

      // 5. Collapsed narrow auto-fullscreen: .panel wrapper must never paint an opaque wall over the chat.
      await tab.evaluate(() => {
        const frame = document.getElementById('frame')
        const panel = document.getElementById('panel')
        frame.removeAttribute('data-rightbar-fullscreen')
        frame.setAttribute('data-rightbar-collapsed', 'true')
        panel.setAttribute('data-sidebar-right-panel', 'fullscreen')
        panel.removeAttribute('data-sidebar-right-open')
      })
      const collapsed = await inspect()
      assert.equal(collapsed.panelBg, 'rgba(0, 0, 0, 0)', `${label} ${modeName} collapsed: .panel wrapper stays transparent`)
      assert.equal(collapsed.colBg, 'rgba(0, 0, 0, 0)', `${label} ${modeName} collapsed: rightbarCol stays transparent`)
    }
  }

  // Non-default theme (Paper): themeCss overrides SHELL_CSS's base --bt-solid-main in both modes.
  const paper = allThemes().paper
  await tab.setContent(`<!doctype html><html><head>
    <style>${hostCss}</style>
    <style>${[SHELL_CSS, DSH_SHELL_CSS, themeCss(paper), appearanceCss({ appearance: customAppearance, theme: paper })].join('\n')}</style>
  </head>
  <body style="--dsw-alias-bg-base: transparent">
    <div data-rightbar-fullscreen="true" id="frame">
      <div data-rightbar-col id="col">
        <div data-sidebar-right-panel="fullscreen" data-sidebar-right-open="true" id="panel">
          <div data-dockkit-host="dock"><section data-dockkit-pane="p1" id="pane"></section></div>
        </div>
      </div>
    </div>
  </body></html>`)
  for (const [modeName, dark, expectedHex] of [['light', false, paper.light.bg], ['dark', true, paper.dark.bg]]) {
    await tab.evaluate((isDark) => { document.body.toggleAttribute('data-ds-dark-theme', isDark) }, dark)
    const paneBg = await tab.evaluate(() => getComputedStyle(document.getElementById('pane')).backgroundColor)
    assert.equal(paneBg, hexToRgb(expectedHex), `paper ${modeName}: fullscreen pane follows active theme's solid main`)
  }
})
