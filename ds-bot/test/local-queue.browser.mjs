/** Isolated browser test for the actual ds-bot QueueDock bundle. No dsh server is contacted. */
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { ZH } from '../src/client/locales/zh.js'
import { harnessRequire, playwrightOf, reactDirOf } from './harness-root.mjs'

const plugin = resolve(import.meta.dirname, '..')
const req = harnessRequire()
const reactDir = reactDirOf(req)
if (!reactDir) throw new Error('Set BOARD_REACT_DIR to the react package directory (React 18 with UMD builds), or point DSH_HARNESS at an official DeepSeek Harness source checkout')
const { chromium } = playwrightOf(req)
const react = join(reactDir, 'umd/react.development.js')
const reactDom = join(reactDir, '../react-dom/umd/react-dom.development.js')
const bundlePath = process.argv[2] ?? join(plugin, 'client.js')
const bundle = await readFile(bundlePath, 'utf8')
const start = bundle.indexOf('var OWN_QUEUE_KINDS', bundle.indexOf('// src/client/queue-dock.js'))
const end = bundle.indexOf('// src/client/approval-notices.js', start)
assert.ok(start >= 0 && end > start, 'production QueueDock section not found')
const groupStart = bundle.indexOf('// src/client/inbox-groups.js')
const groupEnd = bundle.indexOf('\n// ', groupStart + 3)
assert.ok(groupStart >= 0 && groupEnd > groupStart && groupEnd <= start, 'production inbox grouping section not found')
const production = bundle.slice(groupStart, groupEnd) + '\n' + bundle.slice(start, end)
const reactBinding = production.match(/\bimport_react\d+\b/)?.[0]
assert.ok(reactBinding, 'production React binding not found')
// The packed slice is a Cordis module fragment; seed only its external platform
// modules and re-use the genuine source helpers that live outside the slice.
const { outputFiles: [helpers] } = await build({
  stdin: { resolveDir: plugin, contents: `
    import { maskSecrets } from './src/shared/secret-mask.js';
    import { isImeComposing } from './src/client/enter-key.js';
    import { useEscape } from './src/client/overlay-hooks.js';
    import * as icons from './src/client/icons.js';
    Object.assign(globalThis, { maskSecrets, isImeComposing, useEscape }, icons);
  ` },
  bundle: true, write: false, platform: 'browser', format: 'iife', external: ['react', 'react-dom'],
})
const work = await mkdtemp(join(tmpdir(), 'ds-bot-queue-test-'))
// Playwright and Chrome both create transient files; keep them under our owned directory.
const priorTmpDir = process.env.TMPDIR
process.env.TMPDIR = work
const keepScreenshots = process.env.DS_BOT_KEEP_SCREENSHOTS === '1'
let browser
const failures = []
try {
  browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}), headless: true, env: { ...process.env, TMPDIR: work }, args: ['--no-sandbox', '--disable-background-networking'] })
  const context = await browser.newContext({ viewport: { width: 1000, height: 720 }, locale: 'zh-CN' })
  await context.route('**/*', route => route.abort())
  const page = await context.newPage()
  page.on('pageerror', error => failures.push(error.message))
  await page.setContent('<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;font-family:Arial,sans-serif;--bt-main:#fff;--bt-ink:#222;--bt-ink-2:#444;--bt-ink-3:#777;--bt-line:#ddd;--bt-line-2:#ccc;--bt-hover:#f4f4f4;--bt-accent:#335cdd"><div id="root"></div></body></html>')
  await page.addScriptTag({ path: react })
  await page.addScriptTag({ path: reactDom })
  await page.addScriptTag({ content: `
    const require=(name)=>{
      if (name==='react') return window.React;
      if (name==='react-dom') return window.ReactDOM;
      throw Error('Unsupported fixture module '+name);
    };
    var ${reactBinding}=window.React;
    const queueZh=${JSON.stringify(ZH)};
    var t=(key,params={})=>(queueZh[key]??key).replace(/\\{(\\w+)\\}/g,(_,k)=>String(params[k]??''));
    ${helpers.text}
    ${production}
    const style=document.createElement('style');style.textContent=QUEUE_CSS;document.head.append(style);
    globalThis.fixtureInbox={'next-turn':[],'next-step':[]};
    globalThis.fixtureGroup=[];
    globalThis.fixtureSession='';
    globalThis.fixtureErrors=[];
    // The live-row tests exercise the immediate view while its passive read is in flight.
    // Later cases resolve or reject each captured request in a controlled order.
    globalThis.fixtureReads=[];
    globalThis.fixtureInspect=(cursor,signal)=>new Promise((resolve,reject)=>{
      globalThis.fixtureReads.push({cursor,signal,resolve,reject});
    });
    const props={
      useSession:select=>select({pendingSubmissions:[],running:true,subagent:null}),
      useProjection:()=>globalThis.fixtureInbox,
      useRoster:select=>select(globalThis.fixtureSession.startsWith('room-') ? {roomsById:{[globalThis.fixtureSession]:{id:'room',name:'开发群'}}} : {byId:{[globalThis.fixtureSession]:{id:'bot'}},rooms:[{id:'r1',name:'研发群',members:['bot']},{id:'r2',name:'开发群',members:['bot']}]}),
      useWork:select=>select({groupQueues:{bot:globalThis.fixtureGroup},earlierPrivateQueues:{bot:globalThis.fixtureEarlierPrivate??[]}}),
      updateQueue:()=>{throw Error('fixture must not mutate queue')},
      loadImage:async()=>'',renderFactorySlot:undefined,
      actions:{reportError:error=>globalThis.fixtureErrors.push(String(error))}
    };
    const root=ReactDOM.createRoot(document.getElementById('root'));
    globalThis.renderFixture=(inbox,sessionId,group=[])=>{globalThis.fixtureInbox=inbox;globalThis.fixtureSession=sessionId;globalThis.fixtureGroup=group;ReactDOM.flushSync(()=>root.render(React.createElement(QueueDock,{...props,sessionId,inspectQueue:globalThis.fixtureInspect})))};
  ` })
  assert.equal(await page.evaluate(() => typeof globalThis.renderFixture), 'function', failures.join('\n'))
  const bot = (id, text, role = 'reply') => ({ id, source: { kind: 'bot', form: 'relay', role, senderName: '测试 Bot', exchangeId: `exchange-${id}` }, content: [{ type: 'text', text }] })
  const user = { id: 'user-1', source: { kind: 'user', rpcId: 'fixture-request' }, content: [{ type: 'text', text: '用户消息测试' }] }
  const fixture = async (inbox, sessionId = 'fixture-session-a') => page.evaluate(({ inbox: value, sessionId: id }) => globalThis.renderFixture(value, id), { inbox, sessionId })
  const inspect = page.locator('[data-inbox-inspection]')
  const head = inspect.locator('button[aria-expanded]')
  async function expectHeader(count) {
    const title = 'Bot 收件箱 ' + count + ' 条'
    const visible = await head.evaluate(button => Array.from(button.children)
      .filter(part => part.getAttribute('aria-hidden') !== 'true').map(part => part.innerText).join(' '))
    assert.equal(visible.replace(/\s+/g, ' ').trim(), title)
    assert.equal(await inspect.getByRole('button', {name:title, exact:true}).count(), 1)
  }
  const list = inspect.locator('[data-bot-queue-list]').first()
  const rows = inspect.locator('[data-bot-queue-row]')
  const group = id => inspect.locator(`section[data-bot-inbox-group="${id}"]`)
  const countOf = async id => (await group(id).getByRole('heading', {level:3}).innerText()).replace(/\s+/g, ' ').trim()
  const sectionFor = text => inspect.locator('[data-bot-inbox-group]').filter({has:page.getByText(text, {exact:true})})
  const show = async () => {
    if (await head.getAttribute('aria-expanded') === 'false') await head.click()
  }

  // A single Bot entry must still present a collapsed, manually expandable section.
  await fixture({ 'next-turn': [bot('one', '第一条 Bot 消息')], 'next-step': [] })
  await head.waitFor({ state: 'visible' })
  assert.equal(await inspect.count(), 1)
  assert.equal(await page.locator('[data-bot-queue-dock]').count(), 0, 'one Bot inbox, with no separate private queue panel')
  assert.equal(await page.evaluate(() => globalThis.fixtureReads.length), 0, 'a collapsed inbox must not poll')
  assert.equal(await head.getAttribute('aria-expanded'), 'false', 'single Bot entry must default collapsed')
  assert.equal(await list.isVisible(), false)
  await expectHeader(1)
  await head.click()
  assert.equal(await head.getAttribute('aria-expanded'), 'true')
  assert.equal(await rows.count(), 1)
  await expectHeader(1)
  assert.match(await list.innerText(), /第一条 Bot 消息/)
  await head.click()
  assert.equal(await head.getAttribute('aria-expanded'), 'false')
  assert.equal(await list.isVisible(), false)

  await page.evaluate(() => globalThis.renderFixture({ 'next-turn': [], 'next-step': [] }, 'fixture-session-a', [{ id: 'g1', roomId: 'r1', roomName: '研发群', senderName: '架构师', text: '需要决策' }]))
  await expectHeader(1)
  await head.click()
  const development = sectionFor('需要决策')
  assert.equal(await development.count(), 1)
  assert.match(await development.innerText(), /研发群/)
  assert.match(await countOf('r1'), /研发群.*1\s*条/)
  await head.click()
  await page.evaluate(() => globalThis.renderFixture({ 'next-turn': [], 'next-step': [] }, 'fixture-session-a', [{ id: 'unknown', roomId: 'r1', roomName: '研发群', unavailable: true }]))
  await expectHeader(0)
  await show()
  assert.match(await countOf('r1'), /研发群.*已见 0 条/, 'unread does not establish positive mail')
  await head.click()
  await page.evaluate(() => globalThis.renderFixture({ 'next-turn': [{ id: 'known', source: { kind: 'bot', role: 'reply' }, content: [{ type: 'text', text: 'private' }] }], 'next-step': [] }, 'fixture-session-a', [{ id: 'unknown', roomId: 'r1', roomName: '研发群', unavailable: true }]))
  await head.click()
  assert.match(await sectionFor('private').innerText(), /私聊/)
  assert.doesNotMatch(await inspect.innerText(), /群收件箱暂不可读取|数量待确认|\+\?/)
  await head.click()

  // User and Bot queues must be independent. Show both Bot placements without tool context.
  const longText = '长消息内容。'.repeat(80)
  const file = { id: 'file', source: { kind: 'bot', role: 'request', senderName: '测试 Bot' }, content: [{ type: 'text', text: longText }, { type: 'file', attachment: { attachmentId: 'file-1', name: 'fixture.txt', bytes: 2048 } }] }
  await fixture({ 'next-turn': [user, file], 'next-step': [bot('step', '插入当前回合'), { id: 'tool', source: { kind: 'tool-jobs' }, content: [{ type: 'text', text: '工具内部上下文' }] }] })
  assert.match(await page.locator('.bt-queue-dock[data-queue-dock]').innerText(), /用户消息测试/)
  assert.equal(await head.getAttribute('aria-expanded'), 'false', 'user queue must not open Bot queue')
  await head.click()
  assert.equal(await rows.count(), 2)
  assert.equal(await rows.locator('[data-bot-queue-placement="next-step"]').count() + await page.locator('[data-bot-queue-row][data-bot-queue-placement="next-step"]').count(), 1)
  assert.equal(await rows.locator('[data-bot-queue-placement="next-turn"]').count() + await page.locator('[data-bot-queue-row][data-bot-queue-placement="next-turn"]').count(), 1)
  assert.doesNotMatch(await list.innerText(), /工具内部上下文/)
  assert.match(await list.innerText(), /长消息内容/)
  assert.match(await list.innerText(), /fixture\.txt/)
  assert.ok((await list.textContent()).includes(longText), 'long message must be available in full')
  assert.equal(await rows.locator('button').count(), 0, 'Bot rows must be read-only')
  assert.doesNotMatch(await inspect.innerText(), /用户消息测试/)
  assert.equal(await inspect.getByRole('button', {name:ZH['Edit queued message']}).count(), 0)

  // A long Bot message scrolls internally and does not prevent reaching later entries.
  await fixture({ 'next-step': [file], 'next-turn': [bot('after', '后续 Bot 消息')] })
  const longNode = rows.filter({ hasText: '长消息内容' }).locator('.bt-bot-queue-text')
  const metrics = await longNode.evaluate(el => ({ client: el.clientHeight, scroll: el.scrollHeight, overflow: getComputedStyle(el).overflowY }))
  assert.ok(metrics.scroll > metrics.client && metrics.client <= 160 && ['auto', 'scroll'].includes(metrics.overflow), 'long text must have a bounded, scrollable viewport')
  await longNode.evaluate(el => { el.scrollTop = el.scrollHeight })
  assert.ok(await longNode.evaluate(el => el.scrollTop) > 0, 'long message must allow vertical scrolling')
  const following = rows.filter({ hasText: '后续 Bot 消息' })
  await following.scrollIntoViewIfNeeded()
  assert.equal(await following.isVisible(), true, 'later messages must remain reachable')
  await page.screenshot({ path: join(work, 'queue-later-item.png'), fullPage: true })

  // Switching session binds expansion to that session and never retains other message content.
  await fixture({ 'next-turn': [bot('other', '另一会话内容')], 'next-step': [] }, 'fixture-session-b')
  assert.equal(await head.getAttribute('aria-expanded'), 'false', 'new session must default collapsed')
  await expectHeader(1)
  assert.equal(await list.isVisible(), false)
  await fixture({ 'next-turn': [user, file], 'next-step': [bot('step', '插入当前回合')] })
  assert.equal(await head.getAttribute('aria-expanded'), 'false', 'A → B → A must reset the original session expansion')
  await expectHeader(2)
  await fixture({ 'next-turn': [bot('other', '另一会话内容')], 'next-step': [] }, 'fixture-session-b')
  assert.equal(await head.getAttribute('aria-expanded'), 'false')
  await head.click()
  assert.equal(await rows.count(), 1)
  assert.match(await list.innerText(), /另一会话内容/)
  assert.doesNotMatch(await list.innerText(), /长消息内容|插入当前回合/)
  await fixture({ 'next-turn': [user, file], 'next-step': [bot('step', '插入当前回合')] })
  assert.equal(await head.getAttribute('aria-expanded'), 'false', 'another session expansion must not carry over')
  await head.click()

  // Existing user controls stay separate; real-time changes must update the count and rows.
  assert.equal(await page.locator('.bt-queue-dock[data-queue-dock]').getByRole('button', {name:ZH['Edit queued message']}).count(), 1)
  await fixture({ 'next-turn': [user, bot('new', '实时新增')], 'next-step': [] })
  assert.equal(await rows.count(), 1)
  assert.match(await list.innerText(), /实时新增/)
  await fixture({ 'next-turn': [user], 'next-step': [] })
  assert.equal(await head.count(), 1, 'the read action still opens an empty inbox')
  await expectHeader(0)
  assert.match(await page.locator('.bt-queue-dock[data-queue-dock]').innerText(), /用户消息测试/)

  // Bot text is untrusted and must remain literal, never create executable markup.
  await fixture({ 'next-turn': [bot('escaped', '<img src=x onerror=alert(1)>')], 'next-step': [] })
  await show()
  assert.match(await list.textContent(), /<img src=x onerror=alert\(1\)>/)
  assert.equal(await list.locator('img').count(), 0)

  // Legal 40-character Bot names remain fully readable on a narrow screen and at 200% zoom.
  await page.setViewportSize({ width: 360, height: 740 })
  const longSender = '项目经理'.repeat(10)
  for (const zoom of [1, 2]) {
    await page.evaluate(value => { document.body.style.zoom = String(value) }, zoom)
    const longNameMessage = bot('long-sender', '测试正文')
    longNameMessage.source.senderName = longSender
    await fixture({ 'next-turn': [longNameMessage], 'next-step': [] }, `sender-zoom-${zoom}`)
    if (await head.getAttribute('aria-expanded') === 'false') await head.click()
    const visibleName = await page.locator('.bt-bot-queue-sender').evaluate(el => ({
      text: el.textContent,
      clippedWidth: el.scrollWidth > el.clientWidth + 1,
      clippedHeight: el.scrollHeight > el.clientHeight + 1,
      pageOverflow: document.documentElement.scrollWidth > innerWidth,
    }))
    assert.equal(visibleName.text, longSender, `sender name content at ${zoom * 100}% zoom`)
    assert.equal(visibleName.clippedWidth, false, `sender name must not be clipped horizontally at ${zoom * 100}% zoom`)
    assert.equal(visibleName.clippedHeight, false, `sender name must not be clipped vertically at ${zoom * 100}% zoom`)
    assert.equal(visibleName.pageOverflow, false, `long sender must not cause horizontal overflow at ${zoom * 100}% zoom`)
  }
  await page.evaluate(() => { document.body.style.zoom = '' })

  // Narrow layout and rendered text are visually inspectable without real user data.
  await page.setViewportSize({ width: 360, height: 740 })
  await fixture({ 'next-turn': [user, file], 'next-step': [bot('step', '插入当前回合')] })
  if (await head.getAttribute('aria-expanded') === 'false') await head.click()
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)
  assert.equal(overflow, false, 'narrow layout must not overflow horizontally')
  const screenshot = join(work, 'queue-narrow.png')
  await page.screenshot({ path: screenshot, fullPage: true })
  // Use the bundle's real default dark tokens, including alpha in secondary text.
  await page.evaluate(() => {
    const body = document.body
    body.style.background = '#141414'
    for (const [key, value] of Object.entries({
      '--bt-main': '#141414', '--bt-ink': '#f2f2f2', '--bt-ink-2': 'rgba(242,242,242,.6)',
      '--bt-ink-3': 'rgba(242,242,242,.36)', '--bt-line': 'rgba(255,255,255,.08)',
      '--bt-line-2': 'rgba(255,255,255,.15)', '--bt-hover': 'rgba(160,160,160,.12)',
    })) body.style.setProperty(key, value)
  })
  await fixture({ 'next-turn': [user, bot('dark', '深色主题 Bot 文本')], 'next-step': [] })
  if (await head.getAttribute('aria-expanded') === 'false') await head.click()
  const darkContrast = await page.evaluate(() => {
    const panel = document.querySelector('[data-inbox-inspection]')
    const background = getComputedStyle(panel, '::before').backgroundColor
    function rgba(s) { const p = s.match(/[\d.]+/g)?.map(Number) ?? []; return [p[0], p[1], p[2], p[3] ?? 1] }
    const bg = rgba(background)
    function luminance(rgb) {
      const v = rgb.map(x => { x /= 255; return x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4 })
      return .2126 * v[0] + .7152 * v[1] + .0722 * v[2]
    }
    function contrast(selector) {
      const el = document.querySelector(selector)
      if (!el) throw Error(`missing dark theme selector ${selector}`)
      const fg = rgba(getComputedStyle(el).color)
      const mixed = [0, 1, 2].map(i => fg[i] * fg[3] + bg[i] * (1 - fg[3]))
      const a = luminance(mixed), b = luminance(bg.slice(0, 3))
      return (Math.max(a, b) + .05) / (Math.min(a, b) + .05)
    }
    return { background, sender: contrast('.bt-bot-queue-sender'), placement: contrast('.bt-bot-queue-placement'), botText: contrast('.bt-bot-queue-text'), userText: contrast('.bt-queue-preview') }
  })
  for (const key of ['sender', 'placement', 'botText', 'userText']) assert.ok(darkContrast[key] >= 4.5, `dark theme ${key} contrast ${darkContrast[key].toFixed(2)} is below 4.5`)
  console.log(`Dark contrast: ${['sender', 'placement', 'botText', 'userText'].map(key => `${key}=${darkContrast[key].toFixed(2)}:1`).join(', ')}`)
  await page.screenshot({ path: join(work, 'queue-dark.png'), fullPage: true })
  assert.deepEqual(failures, [], 'browser must not throw')
  assert.deepEqual(await page.evaluate(() => globalThis.fixtureErrors), [])
  // The real Chinese labels and passive transport are exercised without sending
  // a message to a Session. A placeholder alone must offer an actionable read.
  await page.evaluate(() => {
    globalThis.fixtureReads = []
    globalThis.fixtureEarlierPrivate = [{id:'unknown-private',unavailable:true}]
    globalThis.renderFixture({'next-turn':[], 'next-step':[]}, 'inspect-a',
      [{id:'unknown', roomId:'r1', roomName:'研发群', unavailable:true}, {id:'unknown', roomId:'r2', roomName:'开发群', unavailable:true}])
  })
  const readInbox = head
  await expectHeader(0)
  const completedAt = Date.UTC(2026, 10, 19, 0, 0)
  const known = {sessionId:'open-private', kind:'private', earlier:false, status:'ready',
    rows:[{id:'ack', messageId:'ack', exchangeId:'exchange-ack', senderName:'成员 A', text:'保留的收件信息'}]}
  const pending = {sessionId:'earlier-hidden', kind:'group', roomId:'r1', roomName:'研发群', earlier:true, status:'unavailable', rows:[]}
  const empty = {sessionId:'current-group', kind:'group', roomId:'r2', roomName:'开发群', earlier:false, status:'ready', rows:[]}
  const firstRead = {readAt:completedAt,total:5,nextCursor:'second',sources:[known,pending,empty]}
  const finishRead = value => page.evaluate(result => globalThis.fixtureReads.at(-1).resolve(result), value)
  assert.equal(await readInbox.count(), 1)
  assert.equal(await page.evaluate(() => globalThis.fixtureReads.length), 0)
  assert.doesNotMatch(await page.locator('body').innerText(), /群收件箱暂不可读取/)
  await readInbox.click()
  await finishRead(firstRead)
  await group('private').getByText('保留的收件信息', {exact:true}).waitFor()
  await expectHeader(1)
  assert.match(await countOf('private'), /Bot 私聊.*已见 1 条/)
  assert.match(await countOf('r1'), /研发群.*已见 0 条/)
  assert.match(await countOf('r2'), /开发群.*已见 0 条/)
  assert.match(await inspect.innerText(), /已检查 3 \/ 5 个收件箱/)
  assert.match(await inspect.innerText(), /历史会话/)
  assert.match(await inspect.innerText(), /当前会话/)
  assert.match(await inspect.innerText(), /读取时无 Bot 往来消息/)
  assert.match(await inspect.innerText(), /此次未能读取这个收件箱/)
  assert.ok(await group('private').locator(`time[datetime="${new Date(completedAt).toISOString()}"]`).count() > 0)
  await inspect.getByRole('button', {name:'继续读取'}).click()
  assert.equal(await page.evaluate(() => globalThis.fixtureReads.at(-1).cursor), 'second')
  await finishRead({readAt:completedAt+1000,total:5,nextCursor:null,sources:[
    {...pending,sessionId:'session-00000000-11112222',endedAt:completedAt-86400000,status:'missing'}, {...pending,sessionId:'session-00000000-33334444',status:'migration'}]})
  await inspect.getByText('找不到该会话').waitFor()
  assert.match(await inspect.innerText(), /已检查 5 \/ 5 个收件箱/)
  assert.match(await inspect.innerText(), /该会话需要迁移/)
  assert.ok(await group('r1').locator(`time[datetime="${new Date(completedAt+1000).toISOString()}"]`).count() > 0)
  assert.ok(await group('private').locator(`time[datetime="${new Date(completedAt).toISOString()}"]`).count() > 0)
  assert.match(await inspect.innerText(), /11112222/)
  assert.equal(await group('r1').locator(`time[datetime="${new Date(completedAt-86400000).toISOString()}"]`).count(), 1)
  assert.match(await inspect.innerText(), /33334444/)
  await inspect.locator('.bt-inbox-snapshot').filter({
    has:page.locator(`time[datetime="${new Date(completedAt).toISOString()}"]`),
  }).getByRole('button', {name:'重试本页'}).click()
  const newMail = {id:'ack-2', messageId:'ack-2', exchangeId:'exchange-ack-2', senderName:'成员 A', text:'新到的收件信息'}
  await finishRead({...firstRead, sources:[{...known, rows:[...known.rows,newMail]},{...pending,status:'ready'},empty]})
  await inspect.getByText('本次未发现 Bot 往来消息的历史收件箱：1 个').waitFor()
  await expectHeader(2)
  assert.equal(await group('r1').getByText('此次未能读取这个收件箱', {exact:true}).count(), 0)
  assert.ok(await group('r1').locator(`time[datetime="${new Date(completedAt+1000).toISOString()}"]`).count() > 0)
  assert.ok(await group('private').locator(`time[datetime="${new Date(completedAt).toISOString()}"]`).count() > 0)
  assert.match(await inspect.innerText(), /已检查 5 \/ 5 个收件箱/)
  assert.match(await inspect.innerText(), /该会话需要迁移/)
  await inspect.getByRole('button', {name:'重新读取收件箱'}).click()
  await page.evaluate(() => globalThis.fixtureReads.at(-1).reject(new Error('offline')))
  await inspect.getByText('此次读取失败，可以重试。').waitFor()
  assert.match(await inspect.innerText(), /保留的收件信息/)
  await expectHeader(2)
  await inspect.getByRole('button', {name:'重试本次读取'}).click()
  await finishRead({readAt:completedAt+2000,total:1,nextCursor:null,sources:[empty]})
  await inspect.getByText('已检查 1 / 1 个收件箱').waitFor()
  assert.doesNotMatch(await inspect.innerText(), /保留的收件信息/)
  assert.match(await countOf('r2'), /^开发群\s*0 条$/)
  await expectHeader(0)
  await inspect.getByRole('button', {name:'重新读取收件箱'}).click()
  await page.evaluate(() => globalThis.renderFixture({'next-turn':[], 'next-step':[]}, 'room-inspect-b', []))
  assert.equal(await page.evaluate(() => globalThis.fixtureReads.at(-1).signal.aborted), true)
  await finishRead(firstRead)
  assert.equal(await readInbox.getAttribute('aria-expanded'), 'false')
  await expectHeader(0)
  assert.doesNotMatch(await inspect.innerText(), /保留的收件信息/)
  await readInbox.click()
  await finishRead({readAt:completedAt,total:1,nextCursor:null,sources:[{...empty,roomId:'room',kind:'post'}]})
  await inspect.getByText('读取时无 Bot 往来消息').waitFor()

  // Live mail and passive samples describe the same underlying deliveries.
  // Render each original once, keeping the full live preview and strict group boundaries.
  const batch = {
    inbox:{'next-step':[], 'next-turn':[bot('m1','私聊原文')]},
    group:[{id:'m2',messageId:'m2',exchangeId:'x2',sessionId:'s-r1',roomId:'r1',roomName:'研发群',senderName:'成员 B',text:'群来源的消息'},
      {id:'unknown',roomId:'r1',roomName:'研发群',unavailable:true},{id:'unknown',roomId:'r2',roomName:'开发群',unavailable:true}],
  }
  const readCount = () => page.evaluate(() => globalThis.fixtureReads.length)
  const beforeJoined = await readCount()
  await page.evaluate(({inbox,group}) => globalThis.renderFixture(inbox,'joined-bot',group),batch)
  await expectHeader(2)
  assert.equal(await head.getAttribute('aria-expanded'),'false')
  assert.equal(await readCount(), beforeJoined)
  await show()
  const joinedFirst = {readAt:completedAt,total:4,nextCursor:'more',sources:[
    {...known,sessionId:'joined-bot',rows:[{id:'m1',messageId:'m1',exchangeId:'exchange-m1',senderName:'测试 Bot',text:'私聊原文'}]},
    {...empty,roomId:'r1',roomName:'研发群',sessionId:'s-r1',rows:[{id:'m2',messageId:'m2',exchangeId:'x2',senderName:'成员 B',text:'群来源的消息'}]},
    {...empty,sessionId:'s-r2',rows:[{id:'m3',messageId:'m3',exchangeId:'x3',senderName:'成员 C',text:'另一群的消息'}]},
  ]}
  await finishRead(joinedFirst)
  await group('r2').getByText('另一群的消息',{exact:true}).waitFor()
  await expectHeader(3)
  for (const [id,title,text] of [['private','Bot 私聊','私聊原文'],['r1','研发群','群来源的消息'],['r2','开发群','另一群的消息']]) {
    assert.equal(await group(id).getByText(text,{exact:true}).count(),1)
    assert.equal(await inspect.getByText(text,{exact:true}).count(),1)
    assert.match(await countOf(id),new RegExp(title+'\\s*已见 1 条$'))
  }
  await inspect.getByRole('button',{name:'继续读取'}).click()
  await finishRead({readAt:completedAt+1000,total:4,nextCursor:null,sources:[{
    ...empty,earlier:true,roomId:'r1',roomName:'研发群',sessionId:'s-r1-old',
    rows:[{id:'m4',messageId:'m4',exchangeId:'x4',senderName:'成员 B',text:'此前群内的任务'}],
  }]})
  await group('r1').getByText('此前群内的任务',{exact:true}).waitFor()
  await expectHeader(4)
  for (const [id,title,n] of [['private','Bot 私聊',1],['r1','研发群',2],['r2','开发群',1]]) {
    assert.match(await countOf(id),new RegExp(title+'\\s*'+n+' 条$'))
  }
  // The collapsed header keeps sampled groups and accepts a live private change.
  const afterPaging = await readCount()
  await head.click()
  await expectHeader(4)
  batch.inbox['next-turn'].push(bot('m5','折叠时到达的私聊'))
  await page.evaluate(({inbox,group}) => globalThis.renderFixture(inbox,'joined-bot',group),batch)
  await expectHeader(5)
  assert.equal(await list.isVisible(),false)
  assert.equal(await readCount(), afterPaging)
  await show()
  assert.equal(await group('private').locator('[data-bot-queue-row]').count(),2)
  assert.equal(await rows.count(),5)
  await expectHeader(5)
  assert.equal(await readCount(), afterPaging + 1, 'reopening refreshes only the first page')
  assert.equal(await page.evaluate(() => globalThis.fixtureReads.at(-1).cursor ?? null),null)
  await finishRead({...joinedFirst,readAt:completedAt+2000})
  await group('private').locator(`time[datetime="${new Date(completedAt+2000).toISOString()}"]`).waitFor()
  await expectHeader(5)
  assert.equal(await group('r1').getByText('此前群内的任务',{exact:true}).count(),1, 'a matching refreshed range keeps later pages')
  assert.equal(await readCount(), afterPaging + 1, 'later pages are not fetched on reopen')
  await head.click()
  await show()
  await finishRead({...joinedFirst,readAt:completedAt+3000,total:5,nextCursor:'rotated'})
  await group('private').locator(`time[datetime="${new Date(completedAt+3000).toISOString()}"]`).waitFor()
  await expectHeader(4)
  assert.equal(await group('r1').getByText('此前群内的任务',{exact:true}).count(),0, 'changed scope clears the previous tail')
  await inspect.getByRole('button',{name:'继续读取'}).click()
  assert.equal(await page.evaluate(() => globalThis.fixtureReads.at(-1).cursor),'rotated')
  assert.equal(await page.locator('[data-bot-queue-dock]').count(),0)
  assert.deepEqual(failures, [])
  console.log('PASS: production Chinese Bot inbox, collapsed and expanded header totals, private and group counts, live/snapshot deduplication, pagination, retries, session isolation, read-only messages, and narrow/dark queue layouts.')
  await context.close()
} finally {
  try {
    await browser?.close()
  } finally {
    if (priorTmpDir === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = priorTmpDir
    if (keepScreenshots) console.log(`Screenshots retained: ${work}`)
    else await rm(work, { recursive: true, force: true })
  }
}
