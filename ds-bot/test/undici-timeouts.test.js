import { strict as assert } from 'node:assert'
import { createRequire } from 'node:module'
import test from 'node:test'
import {
  DEFAULT_BODY_TIMEOUT_MS,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_HEADERS_TIMEOUT_MS,
  DEFAULT_KEEP_ALIVE_INITIAL_DELAY_MS,
  installUndiciTimeoutGuard,
} from '../src/host/undici-timeouts.js'

function loadUndici(spec = 'undici') {
  const harness = process.env.DSH_HARNESS
  if (harness) {
    try {
      const httpProxyPkg = `${harness}/packages/util/http-proxy/package.json`
      const req = spec === 'http-proxy'
        ? createRequire(httpProxyPkg)
        : createRequire(`${harness}/package.json`)
      return req('undici')
    } catch {}
  }
  const req = createRequire(import.meta.url)
  return req('undici')
}

test('installUndiciTimeoutGuard propagates timeouts and keepalive into Agent/Pool/ProxyAgent and restores cleanly', async () => {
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
    assert.equal(updated.connect?.keepAlive, true)
    assert.equal(updated.connect?.keepAliveInitialDelay, DEFAULT_KEEP_ALIVE_INITIAL_DELAY_MS)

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

test('installUndiciTimeoutGuard guards undici v2 dispatcher and evicts pre-cached origin pools', async () => {
  const { Agent, Pool } = loadUndici('http-proxy')
  const agent = new Agent({
    factory(origin, passedOptions) {
      return new Pool(origin, { ...passedOptions })
    },
  })

  const optSym = Object.getOwnPropertySymbols(agent).find(sym => sym.description === 'options')
  const clientsSym = Object.getOwnPropertySymbols(agent).find(sym => sym.description === 'clients')
  assert.ok(optSym)
  assert.ok(clientsSym)
  const originalOptions = agent[optSym]

  // Simulate an origin pool cached before the guard was installed.
  let closedCount = 0
  const stalePool = { close() { closedCount += 1; return Promise.resolve() } }
  agent[clientsSym].set('https://token.fanttec.com', stalePool)

  // Simulate undici@8 layout: real Agent on globalDispatcher.2, wrapper without options on .1.
  const originalWrapperDispatch = (opts, handler) => agent.dispatch(opts, handler)
  const wrapperV1 = { dispatch: originalWrapperDispatch }
  const fakeGlobal = {
    [Symbol.for('undici.globalDispatcher.1')]: wrapperV1,
    [Symbol.for('undici.globalDispatcher.2')]: agent,
  }

  const dispose = installUndiciTimeoutGuard({ globalObject: fakeGlobal })
  try {
    assert.equal(closedCount, 1)
    assert.equal(agent[clientsSym].size, 0)

    const updated = agent[optSym]
    assert.equal(updated.headersTimeout, DEFAULT_HEADERS_TIMEOUT_MS)
    assert.equal(updated.bodyTimeout, DEFAULT_BODY_TIMEOUT_MS)
    assert.equal(updated.connect?.timeout, DEFAULT_CONNECT_TIMEOUT_MS)
    assert.equal(updated.connect?.keepAlive, true)
    assert.equal(updated.connect?.keepAliveInitialDelay, DEFAULT_KEEP_ALIVE_INITIAL_DELAY_MS)

    assert.equal(Object.hasOwn(agent, 'dispatch'), true)
    assert.notEqual(wrapperV1.dispatch, originalWrapperDispatch)

    const factory = agent[Object.getOwnPropertySymbols(agent).find(sym => sym.description === 'factory')]
    const rebuilt = factory('https://token.fanttec.com', { ...updated })
    const poolOptSym = Object.getOwnPropertySymbols(rebuilt).find(sym => sym.description === 'options')
    assert.equal(rebuilt[poolOptSym].headersTimeout, DEFAULT_HEADERS_TIMEOUT_MS)
    assert.equal(rebuilt[poolOptSym].bodyTimeout, DEFAULT_BODY_TIMEOUT_MS)
    await rebuilt.close()
  } finally {
    dispose()
    dispose()
    assert.equal(agent[optSym], originalOptions)
    assert.equal(Object.hasOwn(agent, 'dispatch'), false)
    assert.equal(wrapperV1.dispatch, originalWrapperDispatch)
    await agent.close()
  }
})

test('installUndiciTimeoutGuard injects default dispatch timeouts while preserving explicit values (including 0 and keepAlive false)', () => {
  const seen = []
  class BaseDispatcher {
    dispatch(opts, handler) {
      seen.push({ opts, handler })
      return true
    }
  }
  const optSym = Symbol('options')
  const dispatcher = new BaseDispatcher()
  dispatcher[optSym] = {
    headersTimeout: 0,
    bodyTimeout: 120_000,
    connect: { timeout: 5_000, keepAlive: false, keepAliveInitialDelay: 5_000 },
  }

  const fakeGlobal = { [Symbol.for('undici.globalDispatcher.2')]: dispatcher }
  const dispose = installUndiciTimeoutGuard({
    globalObject: fakeGlobal,
    headersTimeoutMs: 700_000,
    bodyTimeoutMs: 700_000,
    connectTimeoutMs: 25_000,
    keepAliveInitialDelayMs: 12_000,
  })

  // Existing `0` disable on agent options stays 0; non-zero gets raised.
  assert.equal(dispatcher[optSym].headersTimeout, 0)
  assert.equal(dispatcher[optSym].bodyTimeout, 700_000)
  assert.equal(dispatcher[optSym].connect.timeout, 25_000)
  assert.equal(dispatcher[optSym].connect.keepAlive, false)
  assert.equal(dispatcher[optSym].connect.keepAliveInitialDelay, 5_000)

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
