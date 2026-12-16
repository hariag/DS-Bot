// The roster request can overlap locale loading. The mounted chat opens its own
// session follow once it knows which conversation to display.
import { call } from '../../../ds-bot/src/client/api.js'
import { SESSION_STORAGE, STORAGE } from '../../../ds-bot/src/client/storage.js'
import { currentPart } from '../../../ds-bot/src/client/text.js'

let pendingState = null

// Pure initial selection remains available after the roster has loaded; it never opens a session.
function readStorageSafe(key, area = 'local') {
  if (typeof key !== 'string' || !key) return null
  try {
    const store = area === 'session' ? globalThis.sessionStorage : globalThis.localStorage
    return store ? store.getItem(key) : null
  } catch {
    return null
  }
}

export function predictInitialDmSession(state) {
  if (!state || typeof state !== 'object') return null
  if (readStorageSafe(STORAGE.surface, 'local') === 'agent') return null
  const bots = Array.isArray(state.bots) ? state.bots : []
  if (bots.length === 0) return null
  const saved = readStorageSafe(SESSION_STORAGE.desktopSession, 'session')
  if (saved) {
    const savedBot = bots.find(b => b?.id === saved || b?.sessionId === saved || (Array.isArray(b?.parts) && b.parts.includes(saved)))
    if (savedBot) return currentPart(savedBot)
    // If the user last had a group room or agent open, skip DM session prefetch.
    const rooms = Array.isArray(state.rooms) ? state.rooms : []
    if (rooms.some(r => r?.id === saved || r?.sessionId === saved || (Array.isArray(r?.ownParts) && r.ownParts.includes(saved)))) return null
  }
  const main = (state.mainBotId ? bots.find(b => b?.id === state.mainBotId) : null) ?? bots[0]
  return main ? currentPart(main) : null
}

export function startInitialStatePrefetch(locale) {
  if (pendingState !== null) return pendingState.promise
  const lang = locale || 'en'
  const promise = call('state', { since: -1, models: '', locale: lang, avatars: 'ref' })
  void promise.catch(() => {})
  pendingState = { locale: lang, promise }
  return promise
}

export function consumeInitialStatePrefetch(locale) {
  const entry = pendingState
  pendingState = null
  return entry?.locale === (locale || 'en') ? entry.promise : null
}
