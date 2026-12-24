// Guard undici's global dispatchers (both v2 used by undici@8 / Node 24 fetch and
// legacy v1 used by undici@6/7) so built-in 300s headers/body timeouts, 10s TCP
// connect timeout, and 60s TCP keepalive initial delay do not cut off long-running
// LLM prefill or slow gateways.
// Zero imports from other ds-bot modules to guarantee zero host module cycles.

export const DEFAULT_HEADERS_TIMEOUT_MS = 660_000
export const DEFAULT_BODY_TIMEOUT_MS = 660_000
export const DEFAULT_CONNECT_TIMEOUT_MS = 30_000
export const DEFAULT_KEEP_ALIVE_INITIAL_DELAY_MS = 15_000

const GLOBAL_DISPATCHER_KEYS = [
  Symbol.for('undici.globalDispatcher.2'),
  Symbol.for('undici.globalDispatcher.1'),
]
const DISPATCH_WRAPPER_STATE = Symbol.for('ds-bot.undiciTimeouts.wrapped')

function normalizeTimeoutMs(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

function findSymbol(target, description) {
  return Object.getOwnPropertySymbols(target).find(sym => sym.description === description)
}

function evictCachedClients(dispatcher) {
  const clientsSym = findSymbol(dispatcher, 'clients')
  if (clientsSym === undefined) return
  const clients = dispatcher[clientsSym]
  if (!(clients instanceof Map) || clients.size === 0) return
  const stale = [...clients.values()]
  clients.clear()
  for (const client of stale) {
    try {
      Promise.resolve(client?.close?.()).catch(() => {})
    } catch {}
  }
}

function wrapDispatch(dispatcher, headersTimeoutMs, bodyTimeoutMs) {
  const currentDispatch = dispatcher.dispatch
  if (typeof currentDispatch !== 'function') return () => {}

  const existingState = currentDispatch[DISPATCH_WRAPPER_STATE]
  if (existingState !== undefined && existingState.dispatcher === dispatcher) {
    const prevHeaders = existingState.headersTimeoutMs
    const prevBody = existingState.bodyTimeoutMs
    existingState.headersTimeoutMs = Math.max(prevHeaders, headersTimeoutMs)
    existingState.bodyTimeoutMs = Math.max(prevBody, bodyTimeoutMs)
    existingState.refs += 1
    let released = false
    return () => {
      if (released) return
      released = true
      existingState.refs -= 1
      if (existingState.refs <= 0) {
        if (dispatcher.dispatch === existingState.wrapped) {
          if (existingState.hadOwnDispatch) {
            Object.defineProperty(dispatcher, 'dispatch', existingState.previousDescriptor)
          } else {
            delete dispatcher.dispatch
          }
        }
      } else {
        existingState.headersTimeoutMs = prevHeaders
        existingState.bodyTimeoutMs = prevBody
      }
    }
  }

  const hadOwnDispatch = Object.hasOwn(dispatcher, 'dispatch')
  const previousDescriptor = hadOwnDispatch ? Object.getOwnPropertyDescriptor(dispatcher, 'dispatch') : undefined
  const state = {
    dispatcher,
    headersTimeoutMs,
    bodyTimeoutMs,
    refs: 1,
    hadOwnDispatch,
    previousDescriptor,
    wrapped: null,
  }

  function guardedDispatch(opts, handler) {
    if (opts !== null && typeof opts === 'object' && (opts.headersTimeout === undefined || opts.bodyTimeout === undefined)) {
      const nextOpts = {
        ...opts,
        ...(opts.headersTimeout === undefined ? { headersTimeout: state.headersTimeoutMs } : {}),
        ...(opts.bodyTimeout === undefined ? { bodyTimeout: state.bodyTimeoutMs } : {}),
      }
      return currentDispatch.call(this, nextOpts, handler)
    }
    return currentDispatch.call(this, opts, handler)
  }

  guardedDispatch[DISPATCH_WRAPPER_STATE] = state
  state.wrapped = guardedDispatch
  Object.defineProperty(dispatcher, 'dispatch', {
    value: guardedDispatch,
    writable: true,
    configurable: true,
    enumerable: false,
  })

  let released = false
  return () => {
    if (released) return
    released = true
    state.refs -= 1
    if (state.refs <= 0 && dispatcher.dispatch === guardedDispatch) {
      if (hadOwnDispatch) {
        Object.defineProperty(dispatcher, 'dispatch', previousDescriptor)
      } else {
        delete dispatcher.dispatch
      }
    }
  }
}

function guardDispatcher(dispatcher, { headersTimeoutMs, bodyTimeoutMs, connectTimeoutMs, keepAliveInitialDelayMs }) {
  const optSym = findSymbol(dispatcher, 'options')
  const hadOptions = optSym !== undefined && dispatcher[optSym] !== null && typeof dispatcher[optSym] === 'object'
  const prevOptions = hadOptions ? dispatcher[optSym] : undefined

  if (hadOptions) {
    const cur = prevOptions
    const nextHeaders = cur.headersTimeout === 0
      ? 0
      : Math.max(Number.isFinite(cur.headersTimeout) ? cur.headersTimeout : 0, headersTimeoutMs)
    const nextBody = cur.bodyTimeout === 0
      ? 0
      : Math.max(Number.isFinite(cur.bodyTimeout) ? cur.bodyTimeout : 0, bodyTimeoutMs)
    let nextConnect
    if (typeof cur.connect !== 'function') {
      const existingConnect = cur.connect !== null && typeof cur.connect === 'object' ? cur.connect : {}
      const keepAlive = existingConnect.keepAlive === false ? false : true
      const existingDelay = existingConnect.keepAliveInitialDelay
      const keepAliveInitialDelay = Number.isFinite(existingDelay) && existingDelay > 0 && existingDelay < keepAliveInitialDelayMs
        ? existingDelay
        : keepAliveInitialDelayMs
      nextConnect = {
        ...existingConnect,
        timeout: Math.max(Number.isFinite(existingConnect.timeout) ? existingConnect.timeout : 0, connectTimeoutMs),
        keepAlive,
        keepAliveInitialDelay,
      }
    }

    dispatcher[optSym] = {
      ...cur,
      headersTimeout: nextHeaders,
      bodyTimeout: nextBody,
      ...(nextConnect !== undefined ? { connect: nextConnect } : {}),
    }

    // Evict origin pools created before this guard installed so future requests
    // pick up the guarded connect/timeout/keepAlive options.
    evictCachedClients(dispatcher)
  }

  const restoreDispatch = wrapDispatch(dispatcher, headersTimeoutMs, bodyTimeoutMs)

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    restoreDispatch()
    if (hadOptions) dispatcher[optSym] = prevOptions
  }
}

/**
 * Raise undici global dispatchers' `headersTimeout`, `bodyTimeout`, and `connect.timeout`,
 * and tighten `connect.keepAliveInitialDelay` without overriding explicit disables or
 * larger configured timeout budgets. Guards both `undici.globalDispatcher.2` and `.1`.
 * @param {{ headersTimeoutMs?: number, bodyTimeoutMs?: number, connectTimeoutMs?: number, keepAliveInitialDelayMs?: number, globalObject?: typeof globalThis }} [options]
 * @returns {() => void} idempotent disposer restoring previous dispatcher state
 */
export function installUndiciTimeoutGuard(options = {}) {
  const globalObject = options.globalObject ?? globalThis
  const seen = new Set()
  const targets = []
  for (const key of GLOBAL_DISPATCHER_KEYS) {
    const dispatcher = globalObject?.[key]
    if (dispatcher !== null && typeof dispatcher === 'object' && !seen.has(dispatcher)) {
      seen.add(dispatcher)
      targets.push(dispatcher)
    }
  }
  if (targets.length === 0) return () => {}

  const budgets = {
    headersTimeoutMs: normalizeTimeoutMs(options.headersTimeoutMs, DEFAULT_HEADERS_TIMEOUT_MS),
    bodyTimeoutMs: normalizeTimeoutMs(options.bodyTimeoutMs, DEFAULT_BODY_TIMEOUT_MS),
    connectTimeoutMs: normalizeTimeoutMs(options.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS),
    keepAliveInitialDelayMs: normalizeTimeoutMs(options.keepAliveInitialDelayMs, DEFAULT_KEEP_ALIVE_INITIAL_DELAY_MS),
  }

  const disposers = targets.map(dispatcher => guardDispatcher(dispatcher, budgets))
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (let i = disposers.length - 1; i >= 0; i--) disposers[i]()
  }
}
