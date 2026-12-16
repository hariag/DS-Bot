import assert from 'node:assert/strict'
import { test } from 'node:test'
import { forkReleaseResolver, installedForkVersion } from '../src/fork-updates.mjs'
import { readForkPackageIdentity } from '../scripts/fork-package-identity.mjs'

const app = { name: 'dsbot', version: '0.4.12' }
const tag = 'v0.4.12+aios.20261214.2'
const fork = 'hariag/DS-Bot'
const bot = { name: 'ds-bot', version: tag.slice(1), dsBot: { fork, build: 'aios-20261214.2' } }

test('a stable fork requires an exact bundled serial while the native version stays plain', () => {
  assert.deepEqual(readForkPackageIdentity(tag, app, bot), {
    tag, appVersion: app.version, botVersion: bot.version, build: bot.dsBot.build, fork,
  })
})

for (const [description, tagInput, appInput, botInput, error] of [
  ['no tag', undefined, app, bot, /exact stable/],
  ['leading zero serial', tag.slice(0, -1) + '02', app, bot, /exact stable/],
  ['invalid calendar date', tag.replace('20261214', '20260230'), app, bot, /valid calendar/],
  ['unsupported alpha lane', 'v0.4.12-alpha.1+aios.20261214.2', app, bot, /exact stable/],
  ['other package', tag, { ...app, name: 'elsewhere' }, bot, /desktop manifest/],
  ['wrong base', tag, { ...app, version: '0.4.11' }, bot, /desktop manifest/],
  ['native metadata instead of native base', tag, { ...app, version: bot.version }, bot, /desktop manifest/],
  ['same-name older installer', tag, app, { ...bot, version: '0.4.12+aios.20261214.1' }, /exact fork tag/],
  ['unmarked bundle', tag, app, { ...bot, version: '0.4.12' }, /exact fork tag/],
  ['source-like serial with stale provenance', tag, app, { ...bot, dsBot: { fork, build: 'aios-20261214.1' } }, /provenance/],
  ['wrong fork', tag, app, { ...bot, dsBot: { ...bot.dsBot, fork: 'Fei-Craft/DS-Bot' } }, /provenance/],
]) {
  test('rejects ' + description, () => {
    assert.throws(() => readForkPackageIdentity(tagInput, appInput, botInput), error)
  })
}

test('the current About resolver offers the next exact tag from an older embedded serial only', async () => {
  const file = 'DS-Bot-0.4.12-win-x64.exe'
  const site = 'https://github.com/hariag/DS-Bot/releases'
  const release = {
    draft: false, prerelease: false, tag_name: tag,
    assets: [{ name: file, size: 100, state: 'uploaded', browser_download_url: site + '/download/' + encodeURIComponent(tag) + '/' + file }],
  }
  const check = version => forkReleaseResolver({
    current: installedForkVersion(app.version, version),
    platform: 'win32', arch: 'x64', fetch: async () => Response.json([release]),
  })('stable')
  assert.deepEqual(await check('0.4.12+aios.20261214.1'), { version: bot.version, page: site + '/tag/' + encodeURIComponent(tag) })
  assert.equal(await check(bot.version), null)
  assert.deepEqual(await check('0.4.12'), { unavailable: true })
})
