import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export function forkPackageFiles(platform, version) {
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(version)) {
    throw new Error('Invalid package version')
  }
  const base = `DS-Bot-${version}`
  if (platform === 'win32') return [`${base}-win-x64.exe`, `${base}-win-x64.exe.blockmap`, 'latest.yml']
  if (platform === 'linux') return [`${base}-linux-x86_64.AppImage`, `${base}-linux-amd64.deb`, 'latest-linux.yml']
  throw new Error('Unsupported fork package platform')
}

export async function collectForkPackageReceipt({ directory, platform, version, pluginVersion, sourceSha }) {
  if (!/^[0-9a-f]{40}$/u.test(sourceSha)) throw new Error('Invalid checkout SHA')
  if (typeof pluginVersion !== 'string' || !pluginVersion) throw new Error('Missing bundled plugin version')
  const files = []
  for (const name of forkPackageFiles(platform, version)) {
    const path = join(directory, name)
    const before = await lstat(path)
    if (!before.isFile() || !before.size) throw new Error(`Invalid package asset: ${name}`)
    const sha256 = createHash('sha256')
    const sha512 = createHash('sha512')
    let bytes = 0
    for await (const data of createReadStream(path)) {
      bytes += data.length
      sha256.update(data)
      sha512.update(data)
    }
    const after = await lstat(path)
    if (bytes !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      throw new Error(`Asset changed during receipt: ${name}`)
    }
    files.push({ name, bytes, sha256: sha256.digest('hex'), sha512: sha512.digest('base64') })
  }
  return { schema: 1, repository: 'hariag/DS-Bot', sourceSha, platform, arch: 'x64', version, pluginVersion, files }
}

async function main() {
  if (process.env.GITHUB_REPOSITORY !== 'hariag/DS-Bot') throw new Error('Not the fork packaging lane')
  const platform = process.argv[2]
  if (process.arch !== 'x64' || platform !== process.platform) throw new Error('Runner and package platform differ')
  const { version } = JSON.parse(await readFile('package.json', 'utf8'))
  const { version: pluginVersion } = JSON.parse(await readFile('../ds-bot/package.json', 'utf8'))
  const sourceSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const directory = resolve('dist-pack')
  const receipt = await collectForkPackageReceipt({ directory, platform, version, pluginVersion, sourceSha })
  await writeFile(join(directory, 'fork-package-receipt.json'), JSON.stringify(receipt, null, 2) + '\n')
  await writeFile(join(directory, 'SHA256SUMS.txt'), receipt.files.map(file => `${file.sha256}  ${file.name}\n`).join(''))
  if (!process.env.GITHUB_OUTPUT) throw new Error('Missing Actions output path')
  const { appendFile } = await import('node:fs/promises')
  await appendFile(process.env.GITHUB_OUTPUT, `source_sha=${sourceSha}\napp_version=${version}\n`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
