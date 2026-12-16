import { installedForkVersion } from '../src/fork-updates.mjs'

const stableForkTag = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))\+aios\.([1-9]\d{7})\.([1-9]\d*)$/u

export function readForkPackageIdentity(tag, app, bot) {
  const parts = typeof tag === 'string' && tag === tag.trim() && stableForkTag.exec(tag)
  if (!parts) throw new Error('packed fork identity requires an exact stable AIOS release tag')
  const [, appVersion, date, serial] = parts
  const botVersion = tag.slice(1)
  if (installedForkVersion(appVersion, botVersion) !== botVersion) {
    throw new Error('packed fork identity tag does not describe a valid calendar build')
  }
  if (app?.name !== 'dsbot' || app.version !== appVersion) {
    throw new Error('packed desktop manifest does not match the release base version')
  }
  if (bot?.name !== 'ds-bot' || bot.version !== botVersion) {
    throw new Error('packed plugin manifest does not match the exact fork tag')
  }
  const build = 'aios-' + date + '.' + serial
  if (bot.dsBot?.fork !== 'hariag/DS-Bot' || bot.dsBot.build !== build) {
    throw new Error('packed plugin provenance disagrees with the fork tag')
  }
  return { tag, appVersion, botVersion, build, fork: bot.dsBot.fork }
}
