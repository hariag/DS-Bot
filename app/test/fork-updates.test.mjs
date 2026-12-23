import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { forkReleaseResolver, installedForkVersion } from '../src/fork-updates.mjs'
import { watchReleases } from '../src/updates.mjs'
import { PACKAGES, packageName } from '../scripts/release-notes.mjs'

const api = 'https://api.github.com/repos/hariag/DS-Bot/releases?per_page=100&page='
const site = 'https://github.com/hariag/DS-Bot/releases'
const current = '0.4.6+aios.20261204.1'
const release = (version, suffix = 'win-x64.exe', fileVersion = version.split('+')[0]) => {
  const tag = `v${version}`
  const name = `DS-Bot-${fileVersion}-${suffix}`
  return {
    tag_name: tag, draft: false, prerelease: version.includes('-alpha.'), html_url: 'https://wrong.example',
    assets: [{ name, browser_download_url: `${site}/download/${encodeURIComponent(tag)}/${name}`, state: 'uploaded', size: 123 }],
  }
}
const resolver = (releases, options = {}) => forkReleaseResolver({
  current, platform: 'win32', arch: 'x64',
  fetch: async (url, init) => {
    assert.equal(url, `${api}1`)
    assert.equal(init.redirect, 'error')
    return Response.json(releases)
  },
  ...options,
})

test('same-base AIOS builds stay monotonic even when dates and serials do not sort as text', async () => {
  const versions = ['0.4.5+aios.20261208.99', current, '0.4.6+aios.20261203.100', '0.4.6+aios.20261205.2',
    '0.4.6+aios.20261205.11', '0.4.6+aios.20261205.2', '0.4.6+aios.20261204.99', '0.4.6']
  const result = await resolver(versions.map(version => release(version)))('stable')
  assert.deepEqual(result, { version: '0.4.6+aios.20261205.11', page: `${site}/tag/v0.4.6%2Baios.20261205.11` })
  assert.equal(await resolver([release(current), release('0.4.5+aios.20261205.1')])('stable'), null)
  assert.equal(await resolver([release(current)], { current: '0.4.9+aios.20261211.1' })('stable'), null)
})

test('ambiguous bare version is not offered a same-base installer; bundled revision needs matching base', async () => {
  assert.deepEqual(await resolver([release(current)], { current: '0.4.6' })('stable'), { unavailable: true })
  assert.equal(installedForkVersion('0.4.6', current), current)
  assert.equal(installedForkVersion('0.4.7', current), '0.4.7')
  assert.equal(installedForkVersion('0.4.6-alpha.1', current), '0.4.6-alpha.1')
  assert.equal(installedForkVersion('0.4.6+aios.20261204.2', current), '0.4.6+aios.20261204.2')
  assert.equal(installedForkVersion('0.4.6', '0.4.6+other'), '0.4.6')
})

test('channels exclude drafts, unknown versions and same-core prerelease-to-stable rollbacks', async () => {
  const stable = release('0.4.8')
  const build = release('0.4.8+aios.20261205.12')
  const prerelease = release('0.4.8-alpha.9')
  const candidates = [prerelease, stable, { ...release('9.0.0'), draft: true }, release('5.0.0+other'), build]
  assert.equal((await resolver(candidates)('stable')).version, '0.4.8+aios.20261205.12')
  assert.equal((await resolver(candidates)('alpha')).version, '0.4.8+aios.20261205.12')
  assert.equal((await resolver([release('0.4.8-alpha.11'), prerelease, stable], { current: '0.4.8-alpha.8' })('alpha')).version, '0.4.8-alpha.11')
  assert.equal(await resolver([prerelease])('stable'), null)
})

test('only valid exact fork assets match the packaged format and architecture', async () => {
  const next = '0.4.7'
  const win = release(next)
  assert.deepEqual(await resolver([win], { platform: 'darwin', arch: 'arm64' })('stable'), { unavailable: true })
  assert.deepEqual(await resolver([win], { arch: 'ia32', fetch: () => assert.fail('unsupported platform queried') })('stable'), { unavailable: true })
  for (const [options, asset] of [
    [{ platform: 'darwin', arch: 'arm64' }, 'mac-arm64.zip'],
    [{ platform: 'darwin', arch: 'x64' }, 'mac-x64.zip'],
    [{ platform: 'linux', appImage: true }, 'linux-x86_64.AppImage'],
    [{ platform: 'linux' }, 'linux-amd64.deb'],
  ]) {
    assert.equal((await resolver([win, release(next, asset)], options)('stable')).version, next)
  }
  for (const url of [
    win.assets[0].browser_download_url.replace('hariag', 'Fei-Craft'),
    win.assets[0].browser_download_url.replace('github.com', 'github.com.other.example'),
    win.assets[0].browser_download_url.replace('https://', 'https://user@'),
    win.assets[0].browser_download_url.replace('v0.4.7', 'v0.4.6'),
    win.assets[0].browser_download_url.replace('https://', 'http://'),
    `${win.assets[0].browser_download_url}?redirect=1`,
  ]) {
    assert.deepEqual(await resolver([{ ...win, assets: [{ ...win.assets[0], browser_download_url: url }] }])('stable'), { unavailable: true })
  }
})

test('checks the actual desktop filenames produced by the release manifest', async t => {
  const build = '0.4.12'
  const next = `${build}+aios.20261213.1`
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-fork-manifest-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const input = join(root, 'built')
  const staged = join(root, 'staged')
  const manifest = join(root, 'manifest.json')
  mkdirSync(input)
  for (const entry of PACKAGES) {
    const name = packageName(build, entry)
    writeFileSync(join(input, name), `synthetic package bytes: ${name}`)
  }
  const script = fileURLToPath(new URL('../scripts/release-notes.mjs', import.meta.url))
  const generate = args => spawnSync(process.execPath, [script, build, input, staged, ...args], {
    encoding: 'utf8', env: { ...process.env, GITHUB_REPOSITORY: 'hariag/DS-Bot', MIRROR_BASE: '' },
  })
  const tag = `v${next}`
  const generated = generate(['--tag', tag, '--write-manifest', manifest])
  assert.equal(generated.status, 0, generated.stderr)
  const encodedTag = encodeURIComponent(tag)
  assert.ok(generated.stdout.includes(`/download/${encodedTag}/DS-Bot-${build}-linux-x86_64.AppImage`))
  assert.ok(generated.stdout.includes(`/download/${encodedTag}/SHA256SUMS.txt`))
  assert.ok(!generated.stdout.includes(`/download/v${build}/`))
  const saved = JSON.parse(readFileSync(manifest, 'utf8'))
  assert.equal(saved.tag, tag)
  const { sizes, hashes } = saved
  const other = generate(['--tag', `v${build}+aios.20261213.2`, '--merge-manifest', manifest])
  assert.equal(other.status, 1)
  assert.match(other.stderr, /different release tag/u)
  const invalid = generate(['--tag', 'v9.0.0+aios.20261213.1'])
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /does not match the packaged version/u)
  assert.deepEqual(Object.keys(sizes).sort(), Object.keys(hashes).sort())
  const candidate = {
    ...release(next),
    assets: Object.entries(sizes).map(([name, size]) => ({
      name, size, state: 'uploaded',
      browser_download_url: `${site}/download/${encodeURIComponent(`v${next}`)}/${name}`,
    })),
  }
  // These are Electron's actual runtime arch/platform values, not filename suffixes.
  for (const options of [
    { platform: 'win32', arch: 'x64' },
    { platform: 'darwin', arch: 'arm64' },
    { platform: 'darwin', arch: 'x64' },
    { platform: 'linux', arch: 'x64', appImage: true },
    { platform: 'linux', arch: 'x64', appImage: false },
  ]) {
    const key = [options.platform, options.arch, options.appImage].join('/')
    assert.deepEqual(await resolver([candidate], options)('stable'), {
      version: next, page: `${site}/tag/v0.4.12%2Baios.20261213.1`,
    }, key)
    assert.equal(await resolver([{ ...candidate, draft: true }], options)('stable'), null, key)
  }
})

test('AppImage checks do not accept a deb, noncanonical alias or staged asset', async () => {
  const version = '0.4.12'
  const options = { platform: 'linux', arch: 'x64', appImage: true }
  const canonical = release(version, 'linux-x86_64.AppImage')
  assert.deepEqual(await resolver([
    release(version, 'linux-amd64.deb'),
    release(version, 'linux-x64.AppImage'),
    { ...canonical, assets: canonical.assets.map(asset => ({ ...asset, state: 'starter' })) },
  ], options)('stable'), { unavailable: true })
})

test('an older pinned/nonmatching release does not mask a newer compatible one on another page', async () => {
  const seen = []
  const find = resolver([], { fetch: async url => {
    seen.push(url)
    return Response.json(seen.length === 1
      ? [release('0.4.7'), ...Array(99).fill(release('0.4.10', 'mac-arm64.zip'))]
      : [release('0.4.8')])
  } })
  assert.equal((await find('stable')).version, '0.4.8')
  assert.deepEqual(seen, [`${api}1`, `${api}2`])
})

test('network, quota and malformed responses settle failed; concurrent clicks coalesce', async () => {
  for (const response of [new Response('', { status: 403 }), Response.json({ message: 'bad' }), null]) {
    let requests = 0
    const resolveRelease = resolver([], { fetch: async () => {
      requests += 1
      if (response === null) throw new Error('redirect refused')
      return response
    } })
    const watcher = watchReleases({ current, resolveRelease, autoUpdate: false, log: { error() {} } })
    watcher.check()
    watcher.check()
    await watcher.latest()
    assert.equal(requests, 1)
    assert.equal(watcher.state().phase, 'failed')
  }
})

test('Windows-only fork release does not offer unsupported desktop packages', async () => {
  const next = '0.4.15+aios.20261222.1'
  const earlier = '0.4.14+aios.20261221.1'
  const windows = release(next)
  assert.deepEqual(await resolver([windows])('stable'), {
    version: next, page: `${site}/tag/v${encodeURIComponent(next)}`,
  })
  for (const [options, suffix] of [
    [{ platform: 'darwin', arch: 'arm64' }, 'mac-arm64.zip'],
    [{ platform: 'darwin', arch: 'x64' }, 'mac-x64.zip'],
    [{ platform: 'linux', arch: 'x64', appImage: true }, 'linux-x86_64.AppImage'],
    [{ platform: 'linux', arch: 'x64', appImage: false }, 'linux-amd64.deb'],
  ]) {
    const label = [options.platform, options.arch, options.appImage].join('/')
    assert.deepEqual(await resolver([windows], options)('stable'), { unavailable: true }, label)
    assert.deepEqual(await resolver([windows, release(earlier, suffix)], options)('stable'), {
      version: earlier, page: `${site}/tag/v${encodeURIComponent(earlier)}`,
    }, label)
    assert.deepEqual(await resolver([windows, release(earlier, suffix)], { ...options, current: earlier })('stable'),
      { unavailable: true }, label)
  }
  const preview = { ...windows, prerelease: true }
  assert.equal(await resolver([preview])('stable'), null)
  assert.deepEqual(await resolver([preview])('alpha'), {
    version: next, page: `${site}/tag/v${encodeURIComponent(next)}`,
  })
})

test('Linux and Windows fork release offers only matching installed desktop formats', async () => {
  const next = '0.4.15+aios.20261223.1'
  const earlier = '0.4.14+aios.20261221.1'
  const combined = release(next)
  combined.assets.push(
    ...release(next, 'linux-x86_64.AppImage').assets,
    ...release(next, 'linux-amd64.deb').assets,
  )
  const expected = { version: next, page: `${site}/tag/v${encodeURIComponent(next)}` }
  for (const options of [
    { platform: 'win32', arch: 'x64' },
    { platform: 'linux', arch: 'x64', appImage: true },
    { platform: 'linux', arch: 'x64', appImage: false },
  ]) {
    assert.deepEqual(await resolver([combined], options)('stable'), expected)
    assert.equal(await resolver([combined], { ...options, current: next })('stable'), null)
    assert.equal(await resolver([{ ...combined, prerelease: true }], options)('stable'), null)
  }
  for (const [arch, suffix] of [['arm64', 'mac-arm64.zip'], ['x64', 'mac-x64.zip']]) {
    const options = { platform: 'darwin', arch }
    assert.deepEqual(await resolver([combined], options)('stable'), { unavailable: true })
    assert.deepEqual(await resolver([combined, release(earlier, suffix)], options)('stable'), {
      version: earlier, page: `${site}/tag/v${encodeURIComponent(earlier)}`,
    })
    assert.deepEqual(await resolver([combined, release(earlier, suffix)], { ...options, current: earlier })('stable'),
      { unavailable: true })
  }
})
