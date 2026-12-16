import { isEligibleUpdate, isNewer, summarizeReleaseNotes, UPDATE_REPO } from './updates.mjs'

const RELEASES = `https://github.com/${UPDATE_REPO}/releases`
const API = `https://api.github.com/repos/${UPDATE_REPO}/releases`
export const FORK_RELEASE_PAGE = `${RELEASES}/latest`

// SemVer does not order build metadata. Only the fork's explicit date/serial format
// supplies a same-version order; an unsuffixed 0.4.6 cannot be dated reliably.
function forkVersion(version) {
  if (typeof version !== 'string' || version !== version.trim()) return null
  const parts = /^v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:-(alpha\.(?:0|[1-9]\d*)))?(?:\+aios\.([1-9]\d{7})\.([1-9]\d*))?$/u.exec(version)
  if (!parts) return null
  const [, core, pre, date, serial] = parts
  if (date) {
    const iso = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`
    const day = new Date(iso)
    if (!Number.isFinite(day.valueOf()) || !day.toISOString().startsWith(iso)) return null
  }
  return { base: pre ? `${core}-${pre}` : core, pre, stamp: date ? [date, BigInt(serial)] : null }
}

// Packaging keeps the desktop version suitable for native installers; the exact fork
// revision travels with the bundled ds-bot plugin, and is usable only for the same base.
export function installedForkVersion(appVersion, bundledVersion) {
  const app = forkVersion(appVersion)
  const bundled = forkVersion(bundledVersion)
  return app?.stamp === null && bundled?.stamp && app.base === bundled.base ? bundledVersion : appVersion
}

function laterStamp(a, b) {
  return a[0] > b[0] || (a[0] === b[0] && a[1] > b[1])
}

function preferred(a, b) {
  if (a.base !== b.base) return isNewer(a.base, b.base)
  return a.stamp !== null && (b.stamp === null || laterStamp(a.stamp, b.stamp))
}

function installSuffix({ platform, arch, appImage }) {
  if (platform === 'win32' && arch === 'x64') return 'win-x64.exe'
  if (platform === 'darwin' && (arch === 'x64' || arch === 'arm64')) return `mac-${arch}.zip`
  if (platform === 'linux' && arch === 'x64') return appImage ? 'linux-x86_64.AppImage' : 'linux-amd64.deb'
  return null
}

function isForkAsset(url, tag, name) {
  try {
    const u = new URL(url)
    if (u.origin !== 'https://github.com' || u.username || u.password || u.search || u.hash) return false
    const path = u.pathname.split('/').map(part => decodeURIComponent(part))
    const repo = `${path[1]}/${path[2]}`
    return path.length === 7 && repo.toLowerCase() === UPDATE_REPO.toLowerCase()
      && path[3] === 'releases' && path[4] === 'download' && path[5] === tag && path[6] === name
  } catch {
    return false
  }
}

// Asset metadata is used only to determine whether this platform is supported by a release.
// Deliberately hand off the canonical fork release page, never a URL from the response,
// and never have the app fetch, follow redirects for, or execute a release installer.
export function forkReleaseResolver({ current, platform, arch, appImage, fetch }) {
  const installed = forkVersion(current)
  const suffix = installSuffix({ platform, arch, appImage })
  return async (channel) => {
    if (suffix === null) return { unavailable: true }
    if (installed === null) throw new Error('unrecognized installed version')
    const headers = { accept: 'application/vnd.github+json', 'user-agent': `DS-Bot/${current}` }
    let best
    let unavailable = false
    const signal = AbortSignal.timeout(20_000)
    for (let page = 1; ; page += 1) {
      const response = await fetch(`${API}?per_page=100&page=${page}`, { headers, signal, redirect: 'error' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const releases = await response.json()
      if (!Array.isArray(releases)) throw new Error('releases response is not an array')
      for (const release of releases) {
        if (release?.draft !== false || (release.prerelease !== false && !(channel === 'alpha' && release.prerelease === true))) continue
        const tag = release.tag_name
        const candidate = forkVersion(tag)
        if (candidate === null || !tag.startsWith('v') || (candidate.pre && channel !== 'alpha')) continue
        if (candidate.base === installed.base && candidate.stamp !== null && installed.stamp === null) unavailable = true
        const newer = candidate.base === installed.base
          ? candidate.stamp !== null && installed.stamp !== null && laterStamp(candidate.stamp, installed.stamp)
          // The fork does not switch an installed alpha to a bare build of the same core.
          : !(installed.pre && !candidate.pre && installed.base.split('-')[0] === candidate.base)
            && isEligibleUpdate(candidate.base, installed.base, channel)
        if (!newer) continue
        const version = tag.slice(1)
        const names = new Set([candidate.base, version].map(v => `DS-Bot-${v}-${suffix}`))
        if (!Array.isArray(release.assets) || !release.assets.some(asset => names.has(asset?.name)
          && asset.state === 'uploaded' && Number.isSafeInteger(asset.size) && asset.size > 0 && isForkAsset(asset.browser_download_url, tag, asset.name))) {
          unavailable = true
          continue
        }
        if (!best || preferred(candidate, best.candidate)) best = { release, candidate, version }
      }
      if (releases.length < 100) break
      if (page === 10) throw new Error('release listing exceeds the update check limit')
    }
    if (!best) return unavailable ? { unavailable: true } : null
    const notes = summarizeReleaseNotes(best.release.body)
    return { version: best.version, page: `${RELEASES}/tag/${encodeURIComponent(best.release.tag_name)}`, ...(notes ? { notes } : {}) }
  }
}
