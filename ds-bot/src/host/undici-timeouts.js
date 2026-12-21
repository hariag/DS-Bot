// Guard undici's global dispatcher so Node's built-in 300s headers/body timeouts
// and 10s TCP connect timeout do not cut off long-running LLM prefill or slow gateways.
// Zero imports from other ds-bot modules to guarantee zero host module cycles.

export const DEFAULT_HEADERS_TIMEOUT_MS = 660_000
export const DEFAULT_BODY_TIMEOUT_MS = 660_000
export const DEFAULT_CONNECT_TIMEOUT_MS = 30_000

const GLOBAL_DISPATCHER_KEY = Symbol.for('undici.globalDispatcher.1')
const DISPATCH_WRAPPER_STATE = Symbol.for('ds-bot.undiciTimeouts.wrapped')

function normalizeTimeoutMs(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

function findOptionsSymbol(dispatcher) {
  return Object.getOwnPropertySymbols(dispatcher).find(sym => sym.description === 'options')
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

/**
 * Raise undici global dispatcher `headersTimeout`, `bodyTimeout`, and `connect.timeout`
 * without overriding explicit `0` disables or larger configured budgets.
 * @param {{ headersTimeoutMs?: number, bodyTimeoutMs?: number, connectTimeoutMs?: number, globalObject?: typeof globalThis }} [options]
 * @returns {() => void} idempotent disposer restoring previous dispatcher state
 */
export function installUndiciTimeoutGuard(options = {}) {
  const globalObject = options.globalObject ?? globalThis
  const dispatcher = globalObject?.[GLOBAL_DISPATCHER_KEY]
  if (dispatcher === null || typeof dispatcher !== 'object') return () => {}

  const headersTimeoutMs = normalizeTimeoutMs(options.headersTimeoutMs, DEFAULT_HEADERS_TIMEOUT_MS)
  const bodyTimeoutMs = normalizeTimeoutMs(options.bodyTimeoutMs, DEFAULT_BODY_TIMEOUT_MS)
  const connectTimeoutMs = normalizeTimeoutMs(options.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS)

  const optSym = findOptionsSymbol(dispatcher)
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
    const nextConnect = typeof cur.connect !== 'function'
      ? {
          ...(cur.connect !== null && typeof cur.connect === 'object' ? cur.connect : {}),
          timeout: Math.max(Number.isFinite(cur.connect?.timeout) ? cur.connect.timeout : 0, connectTimeoutMs),
        }
      : undefined

    dispatcher[optSym] = {
      ...cur,
      headersTimeout: nextHeaders,
      bodyTimeout: nextBody,
      ...(nextConnect !== undefined ? { connect: nextConnect } : {}),
    }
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
