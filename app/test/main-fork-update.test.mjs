import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { app, paths, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { state as updaterState } from './helpers/fake-updater.mjs'
import { handOff, startApp, waitFor, window, windowCards } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()
Object.defineProperty(process, 'platform', { value: 'win32' })
Object.defineProperty(process, 'arch', { value: 'x64' })

const seen = []
const api = 'https://api.github.com/repos/hariag/DS-Bot/releases?per_page=100&page=1'
const site = 'https://github.com/hariag/DS-Bot/releases'
const tag = 'v0.4.6+aios.20261204.1'
const asset = 'DS-Bot-0.4.6-win-x64.exe'
const release = {
  tag_name: tag, draft: false, prerelease: false, html_url: 'https://other.example',
  assets: [{ name: asset, browser_download_url: `${site}/download/${encodeURIComponent(tag)}/${asset}`, state: 'uploaded', size: 1 }],
}
// Keep the real bridge setup and lifecycle; replace only its wire fetch in this test.
const bridgeUrl = new URL('../src/proxy-bridge.mjs', import.meta.url).href
const mockBridge = `
  import { createProxyBridge as realBridge } from ${JSON.stringify(bridgeUrl)}
  export async function createProxyBridge(options) {
    const bridge = await realBridge(options)
    return { ...bridge, createFetch: () => globalThis.testForkUpdateFetch }
  }
`
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './proxy-bridge.mjs' && context.parentURL?.endsWith('/app/src/main.mjs')) {
      return { url: `data:text/javascript,${encodeURIComponent(mockBridge)}`, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})
globalThis.testForkUpdateFetch = async (url, init) => {
  seen.push(url)
  assert.equal(url, api)
  assert.equal(init.redirect, 'error')
  return Response.json([release])
}

test('packaged About update IPC checks the fork and opens its exact tag, without installing', async (t) => {
  mkdirSync(paths.userData, { recursive: true })
  writeFileSync(join(paths.userData, 'update-prefs.json'), JSON.stringify({ autoUpdate: false }))
  // A remote feed override must not reactivate the old installer path.
  process.env.DS_BOT_UPDATE_URL = 'https://github.com/Fei-Craft/DS-Bot/releases'
  t.after(() => { delete globalThis.testForkUpdateFetch; delete process.env.DS_BOT_UPDATE_URL; app.emit('will-quit') })
  await startApp({ forkUpdates: true })
  await waitFor(() => window() !== undefined, 'open team window')
  hostState.release()
  await handOff()
  const win = window()
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame }
  const call = (name) => state.ipc.get(`ds-bot:app-update-${name}`)(event)

  assert.equal((await call('state')).phase, 'idle')
  assert.deepEqual(seen, [])
  await call('check')
  await waitFor(() => state.ipc.get('ds-bot:app-update-state')(event)?.phase === 'available', 'offer fork update')
  const info = await call('state')
  assert.equal(info.version, tag.slice(1))
  assert.equal(info.manualInstall, true)
  assert.equal(info.canDownload, undefined)
  assert.deepEqual(windowCards(win), [])
  assert.equal(updaterState.checks, 0)
  await call('download')
  await call('install')
  assert.equal(updaterState.downloads, 0)
  assert.deepEqual(updaterState.quitAndInstall, [])
  await call('open')
  assert.deepEqual(state.opened, [`${site}/tag/${encodeURIComponent(tag)}`])
  assert.deepEqual(seen, [api])
})
