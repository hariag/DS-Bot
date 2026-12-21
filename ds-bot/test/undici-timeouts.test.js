import { strict as assert } from 'node:assert'
import { createRequire } from 'node:module'
import test from 'node:test'
import {
  DEFAULT_BODY_TIMEOUT_MS,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_HEADERS_TIMEOUT_MS,
  installUndiciTimeoutGuard,
} from '../src/host/undici-timeouts.js'

function loadUndici() {
  const harness = process.env.DSH_HARNESS
  if (harness) {
    try {
      const req = createRequire(`${harness}/package.json`)
      return req('undici')
    } catch {}
  }
  const req = createRequire(import.meta.url)
  return req('undici')
}

test('installUndiciTimeoutGuard propagates timeouts into Agent/Pool/ProxyAgent and restores cleanly', async () => {
  const { Agent, Pool, ProxyAgent } = loadUndici()
  const constructed = []
  const agent = new Agent({
    factory(origin, passedOptions) {
      if (String(origin).includes('proxied.example')) {
        const proxy = new ProxyAgent({ ...passedOptions, uri: 'http://127.0.0.1:8888' })
        constructed.push(proxy)
        return proxy
      }
      const pool = new Pool(origin, { ...passedOptions })
      constructed.push(pool)
      return pool
    },
  })

  const optSym = Object.getOwnPropertySymbols(agent).find(sym => sym.description === 'options')
  assert.ok(optSym)
  const originalOptions = agent[optSym]

  const fakeGlobal = { [Symbol.for('undici.globalDispatcher.1')]: agent }
  const dispose = installUndiciTimeoutGuard({ globalObject: fakeGlobal })

  try {
    const updated = agent[optSym]
    assert.equal(updated.headersTimeout, DEFAULT_HEADERS_TIMEOUT_MS)
    assert.equal(updated.bodyTimeout, DEFAULT_BODY_TIMEOUT_MS)
    assert.equal(updated.connect?.timeout, DEFAULT_CONNECT_TIMEOUT_MS)

    const factory = agent[Object.getOwnPropertySymbols(agent).find(sym => sym.description === 'factory')]
    const directPool = factory('https://direct.example', { ...updated })
    const proxyPool = factory('https://proxied.example', { ...updated })
    const poolOptSym = Object.getOwnPropertySymbols(directPool).find(sym => sym.description === 'options')
    assert.equal(directPool[poolOptSym].headersTimeout, DEFAULT_HEADERS_TIMEOUT_MS)
    assert.equal(directPool[poolOptSym].bodyTimeout, DEFAULT_BODY_TIMEOUT_MS)
    await directPool.close()
    await proxyPool.close()
  } finally {
    dispose()
    dispose() // idempotent
    assert.equal(agent[optSym], originalOptions)
    await agent.close()
  }
})

test('installUndiciTimeoutGuard injects default dispatch timeouts while preserving explicit values (including 0)', () => {
  const seen = []
  class BaseDispatcher {
    dispatch(opts, handler) {
      seen.push({ opts, handler })
      return true
    }
  }
  const optSym = Symbol('options')
  const dispatcher = new BaseDispatcher()
  dispatcher[optSym] = { headersTimeout: 0, bodyTimeout: 120_000, connect: { timeout: 5_000 } }

  const fakeGlobal = { [Symbol.for('undici.globalDispatcher.1')]: dispatcher }
  const dispose = installUndiciTimeoutGuard({
    globalObject: fakeGlobal,
    headersTimeoutMs: 700_000,
    bodyTimeoutMs: 700_000,
    connectTimeoutMs: 25_000,
  })

  // Existing `0` disable on agent options stays 0; non-zero gets raised.
  assert.equal(dispatcher[optSym].headersTimeout, 0)
  assert.equal(dispatcher[optSym].bodyTimeout, 700_000)
  assert.equal(dispatcher[optSym].connect.timeout, 25_000)

  const handler = {}
  dispatcher.dispatch({ origin: 'https://example.com', path: '/v1/responses' }, handler)
  dispatcher.dispatch({ origin: 'https://example.com', path: '/v1/responses', headersTimeout: 0, bodyTimeout: 12_345 }, handler)
  dispatcher.dispatch({ origin: 'https://example.com', path: '/v1/responses', headersTimeout: 900_000 }, handler)

  assert.equal(seen.length, 3)
  assert.equal(seen[0].opts.headersTimeout, 700_000)
  assert.equal(seen[0].opts.bodyTimeout, 700_000)
  assert.equal(seen[1].opts.headersTimeout, 0)
  assert.equal(seen[1].opts.bodyTimeout, 12_345)
  assert.equal(seen[2].opts.headersTimeout, 900_000)
  assert.equal(seen[2].opts.bodyTimeout, 700_000)

  dispose()
  assert.equal(Object.hasOwn(dispatcher, 'dispatch'), false)
  assert.equal(dispatcher[optSym].bodyTimeout, 120_000)
})
