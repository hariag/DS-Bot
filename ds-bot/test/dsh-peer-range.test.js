import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertHarnessSymbol, requiredPeerFloor } from './fixtures/dsh-peer-contract.js'

// Older releases fail at plugin activation because they don't export RemoteError (#3246).
test('the pinned typert-protocol package actually supplies RemoteError', async () => {
  await assertHarnessSymbol('@deepseek-ai/dsh-typert-protocol', 'RemoteError', '0.1.2-alpha.2')
})

test('a prerelease Harness admits only the tested peer pin', () => {
  for (const pin of ['0.3.0-rc.2', '0.3.0-rc.4']) {
    assert.equal(requiredPeerFloor(pin, pin), pin)
    const wrongPin = pin === '0.3.0-rc.4' ? '0.3.0-rc.3' : '0.3.0-rc.4'
    for (const range of ['*', `>=${pin}`, `^${pin}`, '0.3.0-rc.1', wrongPin, '0.3.0']) {
      assert.equal(requiredPeerFloor(range, pin), null, `unexpected prerelease peer range for ${pin}: ${range}`)
    }
  }
})

test('a stable Harness requires a lower bound at the tested version', () => {
  const pin = '0.3.0'
  assert.equal(requiredPeerFloor('>=0.3.0', pin), pin)
  for (const range of ['*', '>=0.2.0', '>=0.3.1', '0.3.0']) {
    assert.equal(requiredPeerFloor(range, pin), null, `unexpected stable peer range: ${range}`)
  }
})
