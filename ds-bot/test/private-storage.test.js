import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isPrivateDirectory, isPrivateFile, isPrivatePath } from '../src/host/private-storage.mjs'
import { syncDirectory, syncDirectorySync } from '../src/host/directory-sync.mjs'
import { grantSharedTempAccessForTest, privateTempDir } from './private-temp.mjs'

const stat = ({ directory = false, file = false, symlink = false, mode = 0o100600, uid = 1000, dev = 1, ino = 1 } = {}) => ({
  isDirectory: () => directory, isFile: () => file, isSymbolicLink: () => symlink, mode, uid, dev, ino,
})

test('POSIX private storage checks owner, mode, type and absolute path', () => {
  assert.equal(isPrivatePath('/tmp/private', stat({ directory: true, mode: 0o40700, uid: 42 }), 'directory', { platform: 'linux', uid: 42 }), true)
  assert.equal(isPrivatePath('/tmp/private', stat({ directory: true, mode: 0o40750, uid: 42 }), 'directory', { platform: 'linux', uid: 42 }), false)
  assert.equal(isPrivatePath('/tmp/private', stat({ directory: true, mode: 0o40700, uid: 43 }), 'directory', { platform: 'linux', uid: 42 }), false)
  assert.equal(isPrivatePath('relative', stat({ directory: true, mode: 0o40700, uid: 42 }), 'directory', { platform: 'linux', uid: 42 }), false)
  assert.equal(isPrivatePath('/tmp/private', stat({ directory: true, mode: 0o40700, uid: 42, symlink: true }), 'directory', { platform: 'linux', uid: 42 }), false)
})

test('Windows privacy comes from the ACL verifier, not POSIX uid or group mode bits', () => {
  const path = 'C:\\Users\\runner\\AppData\\Local\\Temp\\private'
  const file = stat({ file: true, mode: 0o100666, uid: undefined })
  const dir = stat({ directory: true, mode: 0o40777, uid: undefined })
  let observed = file
  const inspectPath = candidate => candidate === path ? observed : undefined
  assert.equal(isPrivateFile(path, file, { platform: 'win32', checkWindowsAcl: candidate => candidate === path, inspectPath }), true)
  assert.equal(isPrivateFile(path, file, { platform: 'win32', checkWindowsAcl: () => false }), false)
  observed = dir
  assert.equal(isPrivatePath(path, dir, 'directory', { platform: 'win32', checkWindowsAcl: () => true, inspectPath }), true)
  assert.equal(isPrivatePath(path, stat({ directory: true, symlink: true }), 'directory', { platform: 'win32', checkWindowsAcl: () => true, inspectPath }), false)
})

test('Windows directory flushes are skipped while POSIX directory flushes remain', async t => {
  const path = mkdtempSync(join(tmpdir(), 'ds-bot-sync-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  assert.equal(syncDirectorySync('C:\\temp\\directory', 'win32'), false)
  assert.equal(await syncDirectory('C:\\temp\\directory', 'win32'), false)
  if (process.platform !== 'win32') {
    assert.equal(syncDirectorySync(path), true)
    assert.equal(await syncDirectory(path), true)
  }
})

test('exported storage helpers inspect real POSIX temporary directories and files', t => {
  if (process.platform === 'win32') return t.skip('This test checks POSIX mode bits')
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-private-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.equal(isPrivateDirectory(root), true)
  const file = join(root, 'private')
  const fd = openSync(file, 'wx', 0o600)
  closeSync(fd)
  assert.equal(isPrivateFile(file), true)
})

test('Windows private ACL checks accept an isolated temp directory and reject shared access', t => {
  if (process.platform !== 'win32') return t.skip('This test inspects Windows ACLs')
  const root = privateTempDir(join(tmpdir(), 'ds-bot-private-acl-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.equal(isPrivateDirectory(root), true)
  try { grantSharedTempAccessForTest(root) } catch (error) {
    if (/PrivilegeNotHeld|SeSecurityPrivilege/.test(String(error?.message))) {
      return t.skip('granting shared access needs SeSecurityPrivilege, which this account does not hold')
    }
    throw error
  }
  assert.equal(isPrivateDirectory(root), false)
})

test('Windows ACL checks use the native Security module with an incompatible module path', t => {
  if (process.platform !== 'win32') return t.skip('This test inspects Windows ACLs')
  const root = privateTempDir(join(tmpdir(), 'ds-bot-private-module-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const moduleName = 'Microsoft.PowerShell.Security'
  const conflictingModule = join(root, moduleName)
  mkdirSync(conflictingModule)
  writeFileSync(join(conflictingModule, `${moduleName}.psd1`), "@{ ModuleVersion='99.0'; PowerShellVersion='99.0'; RootModule='Security.psm1'; FunctionsToExport=@('Get-Acl'); CmdletsToExport=@(); AliasesToExport=@(); VariablesToExport=@() }")
  writeFileSync(join(conflictingModule, 'Security.psm1'), "function Get-Acl { throw 'Incompatible Security module loaded' }")
  const windowsModules = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'))
  env.PSModulePath = `${root};${windowsModules}`
  env.DSBOT_TEST_PRIVATE_PATH = root
  const storageModule = new URL('../src/host/private-storage.mjs', import.meta.url).href
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { isPrivateDirectory } from ${JSON.stringify(storageModule)}
    if (!isPrivateDirectory(process.env.DSBOT_TEST_PRIVATE_PATH)) process.exitCode = 1
  `], { encoding: 'utf8', env, timeout: 15_000, windowsHide: true })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
})
