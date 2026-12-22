import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { modelsFor } from '../../ds-bot/src/client/agent-routes.js'

const [previous, candidate] = process.argv.slice(2)
assert.equal(process.platform, 'win32')
assert.equal(process.env.GITHUB_ACTIONS, 'true')
assert.equal(process.env.GITHUB_REPOSITORY, 'hariag/DS-Bot')
const temp = realpathSync(process.env.RUNNER_TEMP)
const root = mkdtempSync(join(temp, 'dsb-release-upgrade-'))
const home = join(root, 'home')
const shell = join(root, 'shell')
mkdirSync(home)
mkdirSync(shell)
const executable = join(process.env.LOCALAPPDATA, 'Programs', 'DS Bot', 'DS Bot.exe')
const nonce = 'upgrade-' + randomUUID()
const marker = join(home, 'upgrade-marker.txt')
const children = new Set()
const mockPath = fileURLToPath(new URL('../../ds-bot/dev/mock-llm.mjs', import.meta.url))
const digest = b => createHash('sha256').update(b).digest('hex')
async function hashFile(path) {
  const h = createHash('sha256')
  for await (const b of createReadStream(path)) h.update(b)
  return h.digest('hex')
}

function launch(exe, args, env = process.env) {
  const child = spawn(exe, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  children.add(child)
  child.once('exit', () => children.delete(child))
  child.on('error', e => console.error(e.message))
  return child
}
const findLine = (child, regex, ms, label) => new Promise((resolveLine, reject) => {
  let data = ''
  const timer = setTimeout(() => { remove(); reject(new Error('Timeout: ' + label)) }, ms)
  const remove = () => { clearTimeout(timer); child.stdout.off('data', read); child.off('exit', exit) }
  const exit = code => { remove(); reject(new Error(label + ' quit ' + code)) }
  const read = chunk => {
    data += chunk
    const match = regex.exec(data)
    if (match) { remove(); resolveLine(match[0]) }
  }
  child.stdout.on('data', read)
  child.once('exit', exit)
})
async function until(check, label, budget = 75_000) {
  const deadline = Date.now() + budget
  let last
  while (Date.now() < deadline) {
    try { const value = await check(); if (value) return value } catch (e) { last = e }
    await sleep(250)
  }
  throw new Error('Timeout: ' + label + (last ? ': ' + last.message : ''))
}
async function port() {
  const srv = createServer()
  await new Promise((res, rej) => { srv.once('error', rej); srv.listen(0, '127.0.0.1', res) })
  const { port: p } = srv.address()
  await new Promise(r => srv.close(r))
  return p
}

class CDP {
  #calls = new Map()
  #id = 0
  constructor(url) {
    assert.match(url, /^ws:\/\/127\.0\.0\.1:\d+\//)
    this.socket = new WebSocket(url)
    this.ready = new Promise((res, rej) => {
      this.socket.addEventListener('open', res, { once: true })
      this.socket.addEventListener('error', rej, { once: true })
    })
    this.socket.addEventListener('message', e => {
      const value = JSON.parse(e.data)
      this.#calls.get(value.id)?.(value)
    })
  }
  async eval(expression) {
    await this.ready
    const id = ++this.#id
    const result = await new Promise((res, reject) => {
      const timer = setTimeout(() => { this.#calls.delete(id); reject(new Error('CDP evaluation timed out')) }, 10_000)
      this.#calls.set(id, value => { this.#calls.delete(id); clearTimeout(timer); res(value) })
      this.socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
    })
    if (result.error || result.result?.exceptionDetails) throw new Error(result.error?.message ?? result.result?.exceptionDetails?.exception?.description ?? 'Renderer evaluation failed')
    return result.result.result?.value
  }
  close() { this.socket.close() }
}
async function attach(p, predicate, label) {
  const v = await until(async () => {
    const targets = await (await fetch('http://127.0.0.1:' + p + '/json/list', { signal: AbortSignal.timeout(1500) })).json()
    return targets.find(predicate)
  }, label)
  return new CDP(v.webSocketDebuggerUrl)
}
// Use the packaged smoke test's browser-level graceful close. Release the
// main-process inspector first so it cannot keep the app alive during exit.
async function browserClose(port) {
  const version = await (await fetch('http://127.0.0.1:' + port + '/json/version', { signal: AbortSignal.timeout(5000) })).json()
  const url = new URL(version.webSocketDebuggerUrl)
  assert.equal(url.host, '127.0.0.1:' + port)
  assert.equal(url.protocol, 'ws:')
  const socket = new WebSocket(url)
  try {
    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('Browser close connection timed out')), 5000)
      socket.addEventListener('open', () => { clearTimeout(timer); res() }, { once: true })
      socket.addEventListener('error', () => { clearTimeout(timer); rej(new Error('Browser close connection failed')) }, { once: true })
    })
    socket.send(JSON.stringify({ id: 1, method: 'Browser.close' }))
  } finally {
    socket.close()
  }
}
function registryVersion() {
  const command = String.raw`
$ErrorActionPreference = 'Stop'
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Uninstall')
if ($null -eq $key) { exit 0 }
try {
  $versions = @(foreach ($name in $key.GetSubKeyNames()) {
    $entry = $key.OpenSubKey($name)
    if ($null -eq $entry) { continue }
    try {
      if ($entry.GetValue('DisplayName', '') -like 'DS Bot*') {
        $version = $entry.GetValue('DisplayVersion', '')
        if ([string]::IsNullOrWhiteSpace($version)) { throw 'DS Bot entry has no DisplayVersion' }
        $version
      }
    } finally { $entry.Dispose() }
  })
  if ($versions.Count -gt 1) { throw 'Multiple per-user DS Bot install entries' }
  if ($versions.Count -eq 1) { [Console]::WriteLine($versions[0]) }
} finally { $key.Dispose() }
  `
  const r = spawnSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], {
    encoding: 'utf8', windowsHide: true, timeout: 15_000,
  })
  if (r.status !== 0) throw new Error('Could not read registered install version: ' + (r.error?.message ?? r.stderr.trim()))
  return r.stdout.trim()
}
async function install(path, version) {
  const p = launch(resolve(path), ['/currentuser', '/S'])
  p.stdout.resume()
  p.stderr.resume()
  await new Promise((res, rej) => {
    const timeout = setTimeout(() => rej(new Error('Installer timed out')), 240_000)
    p.once('exit', code => { clearTimeout(timeout); code === 0 ? res() : rej(new Error('Installer exit ' + code)) })
    p.once('error', e => { clearTimeout(timeout); rej(e) })
  })
  await until(() => existsSync(executable) && registryVersion() === version, 'per-user Windows install ' + version, 240_000)
  console.log('Verified per-user installer and registration ' + version)
}
async function openApp(modelUrl, version) {
  const [debug, inspect] = [await port(), await port()]
  assert.notEqual(debug, inspect)
  const env = { ...process.env, DS_BOT_HOME: home, DS_BOT_SHELL_DATA: shell, DEEPSEEK_BASE_URL: modelUrl,
    DEEPSEEK_API_KEY: 'fixture-not-a-secret', DS_BOT_TELEMETRY_DISABLED: '1' }
  delete env.ELECTRON_RUN_AS_NODE
  const p = launch(executable, ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + debug, '--inspect=127.0.0.1:' + inspect], env)
  p.stdout.resume()
  p.stderr.resume()
  const main = await attach(inspect, t => t.type === 'node', 'isolated main process')
  assert.equal(await main.eval('process.pid'), p.pid)
  const electron = 'process.getBuiltinModule("module").createRequire(process.execPath)("electron")'
  assert.equal(await main.eval(electron + '.app.getVersion()'), version)
  const renderer = await attach(debug, t => t.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url), 'isolated application view')
  const rendererUrl = await renderer.eval('location.href')
  assert.match(rendererUrl, /^http:\/\/127\.0\.0\.1:\d+\//u)
  const connection = await main.eval(electron + '.BrowserWindow.getAllWindows().some(win => win.webContents.getURL() === ' + JSON.stringify(rendererUrl) + ')')
  assert.equal(connection, true, 'renderer URL belongs to the installed application process')
  // The inspector may answer before the Electron entry point applies its
  // synchronous profile overrides. Verify only after its own page exists.
  assert.equal(resolve(await main.eval(electron + '.app.getPath("userData")')), resolve(shell))
  assert.equal(resolve(await main.eval('process.env.DS_BOT_HOME')), resolve(home))
  console.log('Verified installed app ' + version + ': isolated home, main PID and renderer matched')
  const api = async (endpoint, payload = {}) => {
    const result = await renderer.eval(`fetch('/api/bot',{method:'POST',headers:{'content-type':'application/json'},body:${JSON.stringify(JSON.stringify({ endpoint, payload }))}}).then(r=>r.json())`)
    if (!result?.ok) throw new Error(endpoint + ': ' + (result?.error?.message ?? 'no response'))
    return result.value
  }
  await until(() => api('state'), 'application state')
  return {
    api, renderer, main, electron,
    async quit() {
      renderer.close()
      main.close()
      await browserClose(debug)
      await until(() => p.exitCode !== null || p.signalCode !== null, 'graceful desktop exit')
      assert.equal(p.exitCode, 0, 'installed app must exit normally')
      console.log('Verified graceful process exit ' + version)
    },
  }
}

async function showBot(app, id) {
  const selector = '[data-bot-id="' + id + '"]'
  await until(() => app.renderer.eval('Boolean(document.querySelector(' + JSON.stringify(selector) + '))'), 'existing bot in sidebar')
  await app.renderer.eval('document.querySelector(' + JSON.stringify(selector) + ').click(); true')
  await until(() => app.renderer.eval('document.querySelector(' + JSON.stringify(selector) + ')?.getAttribute("aria-current") === "page"'), 'existing bot conversation')
}
async function messageVisible(app, text) {
  await until(() => app.renderer.eval('document.body.innerText.includes(' + JSON.stringify(text) + ')'), 'chat/response ' + text.slice(0, 65))
}
async function quiet(app) {
  await until(async () => Object.keys((await app.api('state')).activity ?? {}).length === 0, 'idle worker')
}
function records(path) {
  const list = []
  const visit = dir => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, ent.name)
      if (ent.isDirectory()) visit(p)
      else if (ent.isFile() && /\.(?:json|jsonl)$/i.test(ent.name)) {
        const b = readFileSync(p)
        if (b.includes(nonce)) list.push({ path: relative(path, p), bytes: b, sha: digest(b) })
      }
    }
  }
  visit(path)
  return list
}
async function checkForkUpdater(app) {
  const archive = join(dirname(executable), 'resources', 'app.asar')
  const bundled = await app.main.eval(`(async () => {
    const load = process.getBuiltinModule('module').createRequire(process.execPath);
    const mod = load(${JSON.stringify(join(archive, 'src', 'fork-updates.mjs'))});
    const urls = [];
    const fetch = async (url, options) => {
      urls.push({ url, redirect: options.redirect });
      return {ok:true,json:async()=>[{
        draft:false,prerelease:false,tag_name:'v0.4.16+aios.20261222.1',name:'upgrade fixture',body:'observer only',
        assets:[{name:'DS-Bot-0.4.16-win-x64.exe',state:'uploaded',size:1,browser_download_url:'https://github.com/hariag/DS-Bot/releases/download/v0.4.16%2Baios.20261222.1/DS-Bot-0.4.16-win-x64.exe'}],
      }]};
    };
    return {page:mod.FORK_RELEASE_PAGE,urls, result:await mod.forkReleaseResolver({
      current:${app.electron}.app.getVersion(), platform:process.platform, arch:process.arch, fetch,
    })('stable')};
  })()`)
  assert.equal(bundled.page, 'https://github.com/hariag/DS-Bot/releases/latest')
  assert.deepEqual(bundled.urls, [{ url: 'https://api.github.com/repos/hariag/DS-Bot/releases?per_page=100&page=1', redirect: 'error' }])
  assert.equal(bundled.result?.version, '0.4.16+aios.20261222.1')
  assert.equal(bundled.result?.page, 'https://github.com/hariag/DS-Bot/releases/tag/v0.4.16%2Baios.20261222.1')
  console.log('Verified installed ASAR updater checks the fork API and returns the canonical fork release page')
}

try {
  assert.ok(previous && candidate)
  assert.equal(await hashFile(previous), '6bda2de72a12d8fdfad595c76e25a2b92d18b93532fe3a258bcf8bfaf6c9017d')
  console.log('Candidate installer sha256 ' + await hashFile(candidate))
  assert.ok(!existsSync(executable) && registryVersion() === '', 'Hosted runner is not clean')
  const m = launch(process.execPath, [mockPath], { ...process.env, MOCK_PORT: '0', MOCK_LOG: join(root, 'mock.jsonl'), MOCK_DELAY_MS: '8000' })
  m.stderr.resume()
  const modelUrl = await findLine(m, /http:\/\/127\.0\.0\.1:\d+\/v1/u, 15_000, 'loopback mock model')
  m.stdout.resume()
  await install(previous, '0.4.6')
  const old = await openApp(modelUrl, '0.4.6')
  const oldState = await old.api('state')
  const id = oldState.mainBotId ?? oldState.bots?.[0]?.id
  assert.match(id, /^[A-Za-z0-9_-]+$/u)
  const defaultModel = await until(async () => modelsFor((await old.api('state')).models).at(-1)?.ref, 'loopback model catalog')
  await old.api('update-bot', { id, model: defaultModel })
  await showBot(old, id)
  const turns = [1, 2, 3].map(i => nonce + '-old-' + i)
  for (const text of turns) {
    await old.api('send', { sessionId: id, text: text + ' ' + 'fixture '.repeat(135) })
    await messageVisible(old, '收到：' + text)
    await quiet(old)
  }
  console.log('Verified three completed responses in actual 0.4.6 renderer')
  await old.quit()
  writeFileSync(marker, nonce)
  const before = records(home)
  assert.ok(before.some(x => turns.every(turn => x.bytes.includes(turn))), 'Previous app must have persisted all three actual turns')
  console.log('Old installer created persistent fixture session and three mock turns')
  await install(candidate, '0.4.15') // No uninstall/reset in between.
  const next = await openApp(modelUrl, '0.4.15')
  const state = await next.api('state')
  assert.ok(state.bots.some(bot => bot.id === id), 'same bot id survived installation')
  await showBot(next, id)
  for (const text of turns) await messageVisible(next, text)
  assert.equal(readFileSync(marker, 'utf8'), nonce)
  for (const oldFile of before) {
    const p = join(home, oldFile.path)
    assert.ok(p.startsWith(home + sep) && existsSync(p))
    const now = readFileSync(p)
    if (digest(now) !== oldFile.sha) assert.ok(turns.some(turn => oldFile.bytes.includes(turn) && now.includes(turn)), 'Changed persisted fixture lost its former turn: ' + oldFile.path)
  }
  console.log('Verified same-profile bot, all three old turns, and persisted-file retention after 0.4.15 upgrade')
  const marks = 'nav.dsb-turn-rail .dsb-turn-rail-marks button.dsb-turn-mark[data-turn]'
  await until(() => next.renderer.eval(`[...document.querySelectorAll(${JSON.stringify(marks)})].filter(button => button.getBoundingClientRect().width > 0 && getComputedStyle(button).visibility === 'visible').length >= 3`), 'three visible packaged turn navigation controls for upgraded data')
  await next.renderer.eval('document.querySelector(' + JSON.stringify(marks) + ').click(); true')
  await until(() => next.renderer.eval(`document.querySelector(${JSON.stringify(marks)})?.getAttribute('aria-current') === 'true' && [...document.querySelectorAll('[data-bt-message-id].bt-message-jump')].some(row => row.textContent.includes(${JSON.stringify(turns[0])}))`), 'click jump highlights the first retained turn')
  console.log('Verified packaged click navigates to and highlights the original first turn')
  const active = nonce + '-current-active'
  const queued = nonce + '-current-queued'
  await next.api('send', { sessionId: id, text: active })
  await messageVisible(next, active)
  await next.api('send', { sessionId: id, text: queued })
  await until(() => next.renderer.eval('Boolean(document.querySelector(".dsb-queue-dock")?.innerText.includes(' + JSON.stringify(queued) + '))'), 'actual bottom queue shows second pending turn', 30_000)
  await messageVisible(next, '收到：' + queued)
  await quiet(next)
  await until(() => next.renderer.eval('!document.querySelector(".dsb-queue-dock")?.innerText.includes(' + JSON.stringify(queued) + ')'), 'queue clears after completion')
  console.log('Verified real packaged bottom queue pending, completion response, idle and drain')
  await checkForkUpdater(next)
  await next.quit()
  console.log('WINDOWS_PUBLISHED_PROFILE_UPGRADE_OK same user, persistent profile, retained turns, click navigation, real queue lifecycle, and packaged fork resolver')
} finally {
  for (const p of children) {
    if (!Number.isSafeInteger(p.pid) || p.pid < 2) continue
    spawnSync('taskkill.exe', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  }
}
