import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { compareSemver, parseSemver } from '../../src/shared/semver.js'

const readJson = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'))
const peers = readJson('../../package.json').peerDependencies
const manifest = readJson('../../dev/harness/package.json')
const lock = readJson('../../dev/harness/package-lock.json')
const harnessPin = manifest.dependencies['@deepseek-ai/dsh']
const parsedPin = parseSemver(harnessPin)

export function requiredPeerFloor(range, pin) {
  const parsed = parseSemver(pin)
  if (parsed === null || parsed.clean !== pin) return null
  // This fork releases prerelease integrations only against the exact tested
  // host. Stable hosts retain the upstream lower-bound contract.
  return range === (parsed.pre === null ? `>=${pin}` : pin) ? pin : null
}

export function versionedHarnessPeer(pkg) {
  const floor = requiredPeerFloor(peers[pkg], harnessPin)
  assert.ok(parsedPin, 'test Harness version must be a canonical semver')
  assert.notEqual(floor, null, `${pkg} must use the declared Harness contract, not a looser range`)
  return floor
}

export async function assertHarnessSymbol(pkg, symbol, first) {
  const floor = versionedHarnessPeer(pkg)
  assert.ok(compareSemver(floor, first) >= 0, `${pkg} ${floor} is too old to ship ${symbol}`)
  assert.equal(lock.packages[`node_modules/${pkg}`]?.version, harnessPin, `${pkg} lock must match the Harness pin`)
  assert.match(lock.packages[`node_modules/${pkg}`].integrity, /^sha512-/u)
  const namespace = await import(pkg)
  assert.equal(typeof namespace[symbol], 'function', `${symbol} must exist in the installed Harness package`)
}
