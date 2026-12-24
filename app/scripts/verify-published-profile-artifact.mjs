import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { load } from 'js-yaml'
import { collectForkPackageReceipt } from './fork-package-receipt.mjs'

const [directoryArg, expectedSource] = process.argv.slice(2)
assert.equal(process.env.GITHUB_ACTIONS, 'true')
assert.equal(process.env.GITHUB_REPOSITORY, 'hariag/DS-Bot')
assert.equal(process.platform, 'win32')
assert.match(expectedSource, /^[0-9a-f]{40}$/u)
const directory = resolve(directoryArg)
const { version } = JSON.parse(await readFile('package.json', 'utf8'))
const { version: pluginVersion } = JSON.parse(await readFile('../ds-bot/package.json', 'utf8'))
const receipt = JSON.parse(await readFile(join(directory, 'fork-package-receipt.json'), 'utf8'))
const recomputed = await collectForkPackageReceipt({
  directory, platform: 'win32', version, pluginVersion, sourceSha: expectedSource,
})
assert.deepEqual(receipt, recomputed)
const checksum = await readFile(join(directory, 'SHA256SUMS.txt'), 'utf8')
assert.equal(checksum.replaceAll('\r\n','\n'), recomputed.files.map(file => `${file.sha256}  ${file.name}\n`).join(''))
const installer = recomputed.files.find(file => file.name.endsWith('.exe'))
assert.ok(installer)
const metadata = load(await readFile(join(directory, 'latest.yml'), 'utf8'))
assert.equal(metadata.version, version)
assert.equal(metadata.path, installer.name)
assert.equal(metadata.sha512, installer.sha512)
const entry = metadata.files.find(file => file.url === installer.name)
assert.ok(entry)
assert.equal(entry.sha512, installer.sha512)
assert.equal(entry.size, installer.bytes)
console.log('EXACT_FORK_WIN32_ARTIFACT_OK', expectedSource, version, installer.sha256)
