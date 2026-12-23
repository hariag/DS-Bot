import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { collectForkPackageReceipt, forkPackageFiles } from '../scripts/fork-package-receipt.mjs'

const version = '0.4.15'
const sourceSha = 'a'.repeat(40)
const pluginVersion = '0.4.15+aios.20261223.1'

for (const platform of ['win32', 'linux']) {
  test(`fork package receipt identifies the exact ${platform} assets and only original build files`, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'fork-receipt-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const names = forkPackageFiles(platform, version)
    for (const name of names) await writeFile(join(directory, name), name)
    await writeFile(join(directory, 'DS-Bot-0.4.16-win-x64.exe'), 'synthetic update')
    const input = { directory, platform, version, pluginVersion, sourceSha }
    const receipt = await collectForkPackageReceipt(input)
    assert.equal(receipt.sourceSha, sourceSha)
    assert.equal(receipt.pluginVersion, pluginVersion)
    assert.deepEqual(receipt.files.map(file => file.name), names)
    for (const file of receipt.files) {
      assert.equal(file.bytes, Buffer.byteLength(file.name))
      assert.equal(file.sha256, createHash('sha256').update(file.name).digest('hex'))
      assert.equal(file.sha512, createHash('sha512').update(file.name).digest('base64'))
    }
    await rm(join(directory, names[1]))
    await assert.rejects(collectForkPackageReceipt(input))
    await writeFile(join(directory, names[1]), '')
    await assert.rejects(collectForkPackageReceipt(input), /Invalid package asset/u)
    await assert.rejects(collectForkPackageReceipt({ ...input, sourceSha: 'short' }), /checkout SHA/u)
  })
}

test('fork receipt does not accept unsupported platforms or traversal in versions', () => {
  assert.throws(() => forkPackageFiles('darwin', version), /Unsupported/u)
  assert.throws(() => forkPackageFiles('linux', '../outside'), /Invalid/u)
})
