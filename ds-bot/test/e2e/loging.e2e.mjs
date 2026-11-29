#!/usr/bin/env node
// End-to-end Loging login-system case on the isolated task-board bench.
//
// It creates the Loging project group, four releases (v1.0, v2.0, v3, v4),
// runs the real board lifecycle through the scripted mock Bots, cancels the v3
// upgrade and restores it into v4, then publishes v1.0/v2.0/v4.
//
//   node test/e2e/loging.e2e.mjs --fresh
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { REPO, boardApi, loginToken, startBench, stopBench } from './bench.mjs'

const HOME = process.env.BOARD_E2E_HOME || join(REPO, '.dsh-test-loging-e2e')
const WEB_PORT = Number(process.env.BOARD_E2E_WEB_PORT || 3099)
const MOCK_PORT = Number(process.env.BOARD_E2E_MOCK_PORT || 8799)
const FRESH = process.argv.includes('--fresh')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const RUN_ID = new Date().toISOString().replace(/[:.]/g, '-')

const ROLE_BOTS = [
  ['pm', 'Loging PM', 'Project Manager'],
  ['product', 'Loging Product', 'Product Manager'],
  ['architect', 'Loging Architect', 'Architect'],
  ['ui', 'Loging UI', 'UI Designer'],
  ['ux', 'Loging UX', 'UX Designer'],
  ['frontend', 'Loging Frontend', 'Frontend Developer'],
  ['backend', 'Loging Backend', 'Backend Developer'],
  ['tester', 'Loging Tester', 'Test Engineer'],
  ['reviewer', 'Loging Reviewer', 'Independent Reviewer'],
  ['ops', 'Loging Ops', 'Operations Engineer'],
]
const ROLE_MAP = { pm:'projectManager', product:'productManager', architect:'architect', ui:'uiDesigner', ux:'uxDesigner', frontend:'frontend', backend:'backend', tester:'tester', reviewer:'reviewer', ops:'ops' }

function log(line) { console.log(line) }
function fail(message, evidence) { throw Object.assign(new Error(message), { evidence }) }
async function waitFor(label, fn, timeout = 90_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await fn().catch(() => undefined)
    if (value) return value
    await sleep(400)
  }
  throw new Error('timed out waiting for ' + label)
}

async function main() {
  if (FRESH) {
    await stopBench({ home:HOME, webPort:WEB_PORT, mockPort:MOCK_PORT })
    rmSync(HOME, { recursive:true, force:true })
  }
  process.env.MOCK_BOARD_AUTORUN = '1'
  process.env.DS_BOT_RELEASE_MONITOR_MS = '1000'
  const bench = await startBench({ home:HOME, webPort:WEB_PORT, mockPort:MOCK_PORT })
  let cookie
  const api = async (endpoint, payload = {}) => boardApi(bench.base, cookie, endpoint, payload)
  const evidence = []
  const record = (step, detail) => { evidence.push({ step, at:new Date().toISOString(), ...detail }) }
  try {
    cookie = (await loginToken(bench.loginUrl)).cookie
    let state = await waitFor('bench state', async () => api('state'), 30_000)
    const bot = async (name, role) => {
      let found = Object.values(state.bots).find(item => item.name === name)
      if (!found) {
        await api('create-bot', { name, role, instructions:`You are the ${role} on the Loging release team. Work only on assigned board tasks and record evidence.` })
        state = await api('state')
        found = Object.values(state.bots).find(item => item.name === name)
      }
      if (!found) fail('bot was not created: ' + name)
      return found
    }
    const bots = {}
    for (const [key, name, role] of ROLE_BOTS) bots[key] = await bot(name, role)
    await waitFor('bot kickoff turns to settle', async () => {
      state = await api('state')
      return Object.keys(state.activity ?? {}).length === 0 ? true : undefined
    }, 90_000)

    let room = Object.values(state.rooms).find(item => item.name === 'Loging')
    if (!room) {
      room = await api('create-room', { name:'Loging', members:Object.values(bots).map(item => item.id), admin:bots.pm.id, greet:false })
      state = await api('state')
      room = Object.values(state.rooms).find(item => item.id === room.id) ?? room
    }
    const scope = { kind:'room', id:room.id }
    const team = { projectManagerId:bots.pm.id, roles:Object.fromEntries(Object.entries(bots).map(([key, item]) => [ROLE_MAP[key], item.id])) }
    record('project', { name:'Loging', roomId:room.id, members:Object.values(bots).map(item => item.name) })

    const list = async () => api('board-list', { scope })
    const releaseOf = async releaseId => (await list()).releases.find(item => item.id === releaseId)
    const taskOf = async taskId => (await list()).tasks.find(item => item.id === taskId)
    const createRelease = async (id, version) => {
      const release = await api('board-release-create', { scope, operationId:'loging-release-' + id, team,
        release:{ id, name:'Loging', version } })
      record('release-created', { releaseId:release.id, version, revision:release.revision, status:release.status })
      return release
    }
    const createTask = async (id, spec) => {
      const created = await api('board-command', { scope, operationId:'loging-create-' + id, taskId:id, type:'create', value:{
        title:spec.title, type:spec.type, owner:bots[spec.owner].id, reviewer:bots[spec.reviewer].id,
        acceptance:spec.acceptance, description:spec.description,
        dependencies:[],
      } })
      record('task-created', { taskId:created.id, title:created.title, type:created.type, status:created.status, owner:spec.owner, reviewer:spec.reviewer })
      return created
    }
    const assign = async (releaseId, task) => {
      for (let attempt = 0; attempt < 20; attempt++) {
        const current = await releaseOf(releaseId)
        const freshTask = await taskOf(task.id)
        if (!current || !freshTask) throw new Error('release/task disappeared before assignment')
        try {
          const assigned = await api('board-release-assign', { scope, operationId:`loging-assign-${releaseId}-${task.id}`, releaseId, expectedReleaseRevision:current.revision, taskId:task.id, expectedTaskRevision:freshTask.revision })
          record('task-assigned', { releaseId, taskId:task.id, title:task.title, releaseIdAfter:assigned.releaseId })
          return assigned
        } catch (error) {
          if (!/revision conflict/.test(error.message) || attempt === 19) throw error
          await sleep(150)
        }
      }
    }
    const start = async releaseId => {
      const release = await releaseOf(releaseId)
      const started = await api('board-release-start', { scope, operationId:'loging-start-' + releaseId, releaseId, expectedRevision:release.revision })
      record('release-started', { releaseId, status:started.status, revision:started.revision })
      return started
    }
    const waitDone = async (releaseId, label) => waitFor(label, async () => {
      const board = await list()
      const items = board.tasks.filter(task => task.releaseId === releaseId)
      if (!items.length) return undefined
      if (items.some(task => ['cancelled','failed'].includes(task.status))) fail(label + ': a release item failed', { items })
      return items.every(task => task.status === 'done') ? items : undefined
    }, 180_000)
    const passGates = async releaseId => {
      const gates = {
        docs: 'Loging design, API contract and acceptance reviewed',
        artifacts: 'Loging build and test artifacts archived',
        environment: 'Loging target environment health check passed',
        summary: 'Loging release summary meeting completed',
      }
      for (const [gate, text] of Object.entries(gates)) {
        const release = await releaseOf(releaseId)
        await api('board-release-gate', { scope, operationId:`loging-gate-${releaseId}-${gate}`, releaseId, expectedRevision:release.revision, gate, status:'passed', evidence:text })
      }
      record('gates-passed', { releaseId, gates:Object.keys(gates) })
    }
    const publish = async releaseId => {
      const published = await waitFor('release ' + releaseId + ' to publish', async () => {
        const release = await releaseOf(releaseId)
        return release?.status === 'published' ? release : undefined
      }, 30_000)
      record('release-published', { releaseId, version:published.version, status:published.status })
      return published
    }
    const finishRelease = async (releaseId, label) => {
      await start(releaseId)
      const tasks = await waitDone(releaseId, label + ' tasks')
      record(label + '-done', { releaseId, tasks:tasks.map(task => ({ id:task.id, title:task.title, status:task.status })) })
      await passGates(releaseId)
      return publish(releaseId)
    }

    // v1.0
    const v1 = await createRelease('loging-v1', 'v1.0')
    const apiTask = await createTask('loging-v1-api', { title:'v1 API: POST /api/login username/password', type:'development', owner:'backend', reviewer:'architect', acceptance:'Username and password login returns a session; invalid credentials fail; contract documented.', description:'Design and implement the login API /api/login.' })
    const uiTask = await createTask('loging-v1-ui', { title:'v1 UI: login page using /api/login', type:'ui', owner:'frontend', reviewer:'ui', acceptance:'Login page posts to /api/login and shows success/failure states.', description:'Implement the login screen against the API.' })
    const testTask = await createTask('loging-v1-test', { title:'v1 test: API and login UI', type:'test', owner:'tester', reviewer:'reviewer', acceptance:'Automated API and UI acceptance checks pass for v1.', description:'Test the v1 API and login UI.' })
    const deployTask = await createTask('loging-v1-deploy', { title:'v1 deploy: deploy tested version', type:'deployment', owner:'ops', reviewer:'pm', acceptance:'Tested v1 artifact is deployed and health check passes.', description:'Deploy the tested v1 build.' })
    for (const task of [apiTask, uiTask, testTask, deployTask]) await assign(v1.id, task)
    await finishRelease(v1.id, 'v1')

    // v2.0 SMS login.
    const v2 = await createRelease('loging-v2', 'v2.0')
    const smsApi = await createTask('loging-v2-api', { title:'v2 API: SMS login on /api/login', type:'development', owner:'backend', reviewer:'architect', acceptance:'SMS code login works with a mocked verification code; password login remains compatible.', description:'Upgrade /api/login with SMS login and mock code flow.' })
    const smsUi = await createTask('loging-v2-ui', { title:'v2 UI: SMS login adaptation', type:'ui', owner:'frontend', reviewer:'ui', acceptance:'Login page supports SMS code request and verification.', description:'Add SMS login to the login UI.' })
    const smsTest = await createTask('loging-v2-test', { title:'v2 test: SMS API and UI', type:'test', owner:'tester', reviewer:'reviewer', acceptance:'Automated SMS login API and UI checks pass for v2.', description:'Test v2 SMS login.' })
    const smsDeploy = await createTask('loging-v2-deploy', { title:'v2 deploy: deploy tested SMS build', type:'deployment', owner:'ops', reviewer:'pm', acceptance:'Tested v2 artifact is deployed and health check passes.', description:'Deploy the tested v2 build.' })
    for (const task of [smsApi, smsUi, smsTest, smsDeploy]) await assign(v2.id, task)
    await finishRelease(v2.id, 'v2')

    // v3 graphical captcha upgrade, cancelled before release.
    const v3 = await createRelease('loging-v3', 'v3')
    const captchaApi = await createTask('loging-v3-api', { title:'v3 API: graphical captcha on /api/login', type:'development', owner:'backend', reviewer:'architect', acceptance:'Graphical captcha challenge is issued and verified.', description:'Graphical captcha anti-bot upgrade for the login API.' })
    const captchaUi = await createTask('loging-v3-ui', { title:'v3 UI: graphical captcha adaptation', type:'ui', owner:'frontend', reviewer:'ui', acceptance:'Login page renders and submits a graphical captcha.', description:'Add graphical captcha to the login UI.' })
    for (const task of [captchaApi, captchaUi]) await assign(v3.id, task)
    const remove = async task => {
      for (let attempt = 0; attempt < 20; attempt++) {
        const current = await releaseOf(v3.id)
        const freshTask = await taskOf(task.id)
        if (!current || !freshTask) throw new Error('release/task disappeared before removal')
        try {
          const removed = await api('board-release-remove', { scope, operationId:`loging-remove-${task.id}`, releaseId:v3.id, expectedReleaseRevision:current.revision, taskId:task.id, expectedTaskRevision:freshTask.revision })
          record('task-removed-from-release', { releaseId:v3.id, taskId:task.id, releaseIdAfter:removed.releaseId })
          return removed
        } catch (error) {
          if (!/revision conflict/.test(error.message) || attempt === 19) throw error
          await sleep(150)
        }
      }
    }
    await remove(captchaApi)
    await remove(captchaUi)
    const cancelTask = async (task, reason) => {
      const current = await taskOf(task.id)
      const cancelled = await api('board-command', { scope, operationId:'loging-cancel-' + task.id, taskId:task.id, expectedRevision:current.revision, type:'cancel', value:{ reason } })
      record('task-cancelled', { taskId:task.id, title:task.title, reason, status:cancelled.status })
      return cancelled
    }
    await cancelTask(captchaApi, 'Cancel v3 graphical captcha API upgrade')
    await cancelTask(captchaUi, 'Cancel v3 graphical captcha UI adaptation')
    const v3BeforeCancel = await releaseOf(v3.id)
    const v3Cancelled = await api('board-release-cancel', { scope, operationId:'loging-cancel-release-v3', releaseId:v3.id, expectedRevision:v3BeforeCancel.revision })
    if (v3Cancelled.status !== 'cancelled') fail('v3 release did not cancel', { v3Cancelled })
    record('release-cancelled', { releaseId:v3.id, version:'v3', status:v3Cancelled.status })

    // v4: restore the cancelled captcha work and add test/deploy items.
    const restoreTask = async (task, title) => {
      let current = await taskOf(task.id)
      const restored = await api('board-command', { scope, operationId:'loging-restore-' + task.id, taskId:task.id, expectedRevision:current.revision, type:'restore' })
      const edited = await api('board-command', { scope, operationId:'loging-edit-' + task.id, taskId:task.id, expectedRevision:restored.revision, type:'edit', value:{ title, owner:restored.owner, reviewer:restored.reviewer, acceptance:restored.acceptance, dependencies:restored.dependencies ?? [] } })
      record('task-restored', { taskId:task.id, title:edited.title, status:edited.status })
      return edited
    }
    const v4Api = await restoreTask(captchaApi, 'v4 API: graphical captcha login')
    const v4Ui = await restoreTask(captchaUi, 'v4 UI: graphical captcha adaptation')
    const v4 = await createRelease('loging-v4', 'v4')
    for (const task of [v4Api, v4Ui]) await assign(v4.id, task)
    const v4Test = await createTask('loging-v4-test', { title:'v4 test: graphical captcha API and UI', type:'test', owner:'tester', reviewer:'reviewer', acceptance:'Automated graphical captcha API and UI checks pass for v4.', description:'Test the restored graphical captcha features.' })
    const v4Deploy = await createTask('loging-v4-deploy', { title:'v4 deploy: deploy final build', type:'deployment', owner:'ops', reviewer:'pm', acceptance:'Final v4 artifact is deployed and health check passes.', description:'Deploy the final v4 build.' })
    for (const task of [v4Test, v4Deploy]) await assign(v4.id, task)
    await finishRelease(v4.id, 'v4')

    const finalBoard = await list()
    const summary = {
      project: 'Loging',
      roomId: room.id,
      releases: finalBoard.releases.filter(item => item.id.startsWith('loging-')).map(item => ({ id:item.id, version:item.version, status:item.status, itemCount:item.itemCount, doneCount:item.doneCount })),
      tasks: finalBoard.tasks.filter(task => task.id.startsWith('loging-')).map(task => ({ id:task.id, title:task.title, status:task.status, releaseId:task.releaseId })),
    }
    log(JSON.stringify(summary, null, 2))
    const outDir = join(REPO, 'ds-bot', 'test', 'e2e', 'artifacts', 'loging-' + RUN_ID)
    mkdirSync(outDir, { recursive:true })
    writeFileSync(join(outDir, 'results.json'), JSON.stringify({ runId:RUN_ID, generatedAt:new Date().toISOString(), evidence, summary }, null, 2) + '\n')
    log('artifacts: ' + outDir)
    log('PASS Loging end-to-end: v1.0, v2.0, cancelled v3, restored and published v4')
  } finally {
    await stopBench({ home:HOME, webPort:WEB_PORT, mockPort:MOCK_PORT }).catch(() => {})
  }
}

main().catch(error => {
  console.error('FAIL Loging end-to-end: ' + error.message)
  if (error.evidence) console.error(JSON.stringify(error.evidence, null, 2).slice(0, 5000))
  process.exit(1)
})