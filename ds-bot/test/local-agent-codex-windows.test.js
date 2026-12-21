import assert from 'node:assert/strict'
import { win32 } from 'node:path'
import { test } from 'node:test'
import { brokenCodexShim } from '../src/host/local-agents/discover.js'

const env = { AppData: 'C:\\Users\\Test\\AppData\\Roaming', ProgramFiles: 'C:\\Program Files' }
const shim = win32.join(env.AppData, 'npm', 'codex.cmd')
const bin = win32.join(env.AppData, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
const store = win32.join(env.ProgramFiles, 'WindowsApps', 'OpenAI.Codex_26.1215.5372.0_x64__2p2nqsd0c76g0', 'app', 'resources', 'codex.exe')
const node = 'C:\\Program Files\\nodejs\\node.exe'
const missing = { code: 1, stderr: 'Error: Missing optional dependency @openai/codex-win32-x64. Reinstall Codex.' }
const working = { ok: true, code: 0, stdout: 'codex-cli 0.179.0\r\n' }

function probes(primary = missing, fallback = working) {
  const calls = []
  const options = {
    env, arch: 'x64',
    find: () => shim,
    realPath: path => path,
    launch: (_path, args) => ({ file: node, args: [bin, ...args] }),
    run: async (file, args) => {
      calls.push([file, ...args])
      return file === node ? primary : fallback
    },
  }
  return { calls, options }
}

test('Windows Codex discovery uses the verified Store CLI only for the built-in broken npm command', async () => {
  const discovery = await import('../src/host/local-agents/discover.js?codex-default')
  const { options, calls } = probes()
  const spec = { kind: 'codex', command: 'codex' }
  const scan = () => discovery.refreshSearchDirs({
    platform: 'win32', force: true, scanBundled: () => ({ codex: store }),
    checkCodex: path => brokenCodexShim(path, options),
  })
  await scan()
  assert.deepEqual(calls, [[node, bin, '--version'], [store, '--version']])
  assert.equal(discovery.findEngineExecutable(spec, options.find), store)
  assert.equal(discovery.findEngineExecutableForLaunch(spec, options.find, { platform: 'win32', isFile: () => true }), store)
  assert.equal(discovery.findEngineExecutable({ ...spec, profile: true }, options.find), store)
  assert.equal(discovery.findEngineExecutable({ ...spec, command: shim }, options.find), shim)
  assert.equal(discovery.findEngineExecutable({ ...spec, commands: ['codex'] }, options.find), shim)
  assert.equal(discovery.findEngineExecutable({ ...spec, kind: 'acp' }, options.find), shim)
  assert.equal(discovery.findEngineExecutable(spec, () => 'D:\\User\\codex.exe'), 'D:\\User\\codex.exe')
  options.run = async () => working
  assert.equal(await discovery.findEngineExecutableForLaunch(spec, options.find, {
    platform: 'win32', isFile: () => false, refresh: scan,
  }), shim)
  assert.equal(discovery.findEngineExecutable(spec, options.find), shim)
})

test('a working shim or a different failure never starts the Store CLI', async () => {
  for (const result of [working, { ...missing, code: 2 }, { ...missing, timedOut: true },
    { ...missing, overflowed: true }, { ...missing, aborted: true }, { code: 1, stderr: 'Access denied' },
    { code: 1, stderr: missing.stderr.replace('win32-x64', 'win32-arm64') }]) {
    const { options, calls } = probes(result)
    assert.equal(await brokenCodexShim(store, options), undefined)
    assert.deepEqual(calls, [[node, bin, '--version']])
  }
})

test('unrecognized shims and untrusted Store paths are never probed', async () => {
  const { options, calls } = probes()
  for (const candidate of [undefined, store.replace('Program Files', 'Downloads'),
    store.replace('2p2nqsd0c76g0', 'different'), store.replace('codex.exe', 'another.exe')]) {
    assert.equal(await brokenCodexShim(candidate, options), undefined)
  }
  for (const override of [
    { realPath: () => 'D:\\User\\codex.exe' },
    { find: () => 'D:\\User\\codex.cmd' },
    { launch: () => ({ file: node, args: [bin.replace('codex.js', 'other.js'), '--version'] }) },
  ]) {
    assert.equal(await brokenCodexShim(store, { ...options, ...override }), undefined)
  }
  assert.deepEqual(calls, [])
})

test('an unavailable Store CLI or an unexpected version banner cannot override PATH', async () => {
  for (const native of [{ ok: false }, { ...working, stdout: 'Different app 1.2.3' }]) {
    const { options } = probes(missing, native)
    assert.equal(await brokenCodexShim(store, options), undefined)
  }
})
